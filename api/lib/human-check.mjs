// The assistant's human check, in place of a hard per-visit message cap (Rahul Pasricha's method,
// Teams 2026-11-26): a reply sent within a couple of seconds of the previous answer marks a likely
// bot, and a quick human check follows the first few messages. A verified visitor keeps chatting;
// the check repeats every HUMAN_PASS_TURNS turns, so a script that passes once cannot run on.
//
// State is a signed session token the server returns with every answer and the page sends back
// with the next message (no server storage, so any worker can check it). The check is Google
// reCAPTCHA v2 when ASSISTANT_RECAPTCHA_SECRET is set (the page needs the matching site key), and
// otherwise a self-hosted click-to-verify step backed by a small proof of work that the page solves
// in about a second. The per-client and per-worker limits in chat-handler.mjs still apply.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** Messages answered before the first human check. */
export const HUMAN_CHECK_AFTER = 4;
/** Turns one check covers (the turn that asked for it included) before the next check. */
export const HUMAN_PASS_TURNS = 20;
/** A message this soon after the previous answer (server time) asks for a check. */
export const FAST_REPLY_MS = 2000;
/** Leading zero bits the proof-of-work digest needs (about 16k SHA-256 digests on average). */
export const POW_BITS = 14;
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const CHALLENGE_TTL_MS = 10 * 60 * 1000;
const MAX_TOKEN_LENGTH = 600;
const MAX_NONCE_LENGTH = 20;
const MAX_RECAPTCHA_LENGTH = 4000;
const RECAPTCHA_URL = 'https://www.google.com/recaptcha/api/siteverify';
const RECAPTCHA_TIMEOUT_MS = 5000;

const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** The number of leading zero bits in a digest. */
function leadingZeroBits(digest) {
  let bits = 0;
  for (const byte of digest) {
    if (byte === 0) { bits += 8; continue; }
    return bits + Math.clz32(byte) - 24;
  }
  return bits;
}

/**
 * The human check for one worker. `secret` signs the tokens; without it a per-process random key
 * is used, which only works while a single worker serves the site (local runs and tests), so
 * production sets ASSISTANT_SESSION_SECRET. `checkAfter`, `passTurns` and `fastReplyMs` exist so
 * browser tests of other behaviour are not slowed by the check; production uses the defaults.
 */
export function createHumanCheck({
  secret, recaptchaSecret = '', fetchImpl = fetch, now = Date.now,
  checkAfter = HUMAN_CHECK_AFTER, passTurns = HUMAN_PASS_TURNS, fastReplyMs = FAST_REPLY_MS,
} = {}) {
  const key = secret && String(secret).length >= 32 ? String(secret) : randomBytes(32).toString('hex');
  const method = recaptchaSecret ? 'recaptcha' : 'pow';
  const sign = (payload) => createHmac('sha256', key).update(payload).digest('base64url');
  const seal = (value) => { const payload = encode(value); return `${payload}.${sign(payload)}`; };
  const open = (token, kind, ttl) => {
    if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return null;
    const [payload, sig, extra] = token.split('.');
    if (!payload || !sig || extra !== undefined) return null;
    const expected = Buffer.from(sign(payload));
    const given = Buffer.from(sig);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
    let value;
    try { value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return null; }
    if (!value || value.v !== 1 || value.k !== kind || !Number.isSafeInteger(value.at) || !Number.isSafeInteger(value.turn)) return null;
    const age = now() - value.at;
    return age >= 0 && age < ttl ? value : null;
  };
  const ask = (reason, turn, sid, pass) => ({
    ok: false, reason, turn, sid, pass, method, bits: POW_BITS,
    challenge: seal({ v: 1, k: 'c', sid, turn, at: now(), salt: randomBytes(9).toString('base64url') }),
  });

  /**
   * Whether this message is answered without a check. `session` is the token from the previous
   * answer; `userCount` is the visitor messages in the request. The visit's turn count lives in the
   * session, so Start over (a fresh message list) keeps counting.
   */
  function admit({ session, userCount = 1 } = {}, { sid: givenSid } = {}) {
    const previous = open(session, 's', SESSION_TTL_MS);
    const turn = previous ? previous.turn + 1 : 1;
    const sid = previous?.sid ?? givenSid ?? randomBytes(9).toString('base64url');
    const pass = previous?.pass ?? 0;
    if (!previous && userCount >= 2) return ask('session', turn, sid, pass);
    if (pass >= turn) return { ok: true, turn, sid, pass };
    if (previous && now() - previous.at < fastReplyMs) return ask('fast', turn, sid, pass);
    if (turn > checkAfter) return ask('count', turn, sid, pass);
    return { ok: true, turn, sid, pass };
  }

  async function verifyRecaptcha(token) {
    if (typeof token !== 'string' || !token || token.length > MAX_RECAPTCHA_LENGTH) return false;
    try {
      const response = await fetchImpl(RECAPTCHA_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ secret: recaptchaSecret, response: token }).toString(),
        signal: AbortSignal.timeout(RECAPTCHA_TIMEOUT_MS),
      });
      if (!response.ok) return false;
      const result = await response.json();
      return result?.success === true;
    } catch { return false; }
  }

  function verifyWork(proof, verdict) {
    const challenge = open(proof?.challenge, 'c', CHALLENGE_TTL_MS);
    const nonce = proof?.nonce;
    if (!challenge || typeof nonce !== 'string' || !/^\d{1,20}$/.test(nonce) || nonce.length > MAX_NONCE_LENGTH) return false;
    if (challenge.sid !== verdict.sid || challenge.turn !== verdict.turn) return false;
    return leadingZeroBits(createHash('sha256').update(`${proof.challenge}:${nonce}`).digest()) >= POW_BITS;
  }

  /** Like admit, but a message that needs a check is let through when `proof` passes it. */
  async function prove({ session, userCount = 1, proof } = {}) {
    // With no session yet, the challenge names the visit the check was asked for.
    const asked = !open(session, 's', SESSION_TTL_MS) ? open(proof?.challenge, 'c', CHALLENGE_TTL_MS) : null;
    const verdict = admit({ session, userCount }, { sid: asked?.sid });
    if (verdict.ok) return verdict;
    const passed = method === 'recaptcha' ? await verifyRecaptcha(proof?.recaptcha) : verifyWork(proof, verdict);
    if (!passed) return ask('failed', verdict.turn, verdict.sid, verdict.pass);
    return { ok: true, verified: true, turn: verdict.turn, sid: verdict.sid, pass: verdict.turn + passTurns - 1 };
  }

  /** The session token to return with an answer that `verdict` admitted. */
  function issue(verdict) {
    return seal({ v: 1, k: 's', sid: verdict.sid, turn: verdict.turn, at: now(), pass: verdict.pass });
  }

  return { admit, prove, issue, method };
}
