// AGENT-GENERATED — ORACLE REVIEW NEEDED
// The human check that replaces the old 12-message cap (Rahul Pasricha, Teams, 2026-11-26):
// a reply that comes back within a couple of seconds marks a likely bot, and a quick human check
// follows the first few messages. Nothing stops a verified visitor; the check repeats every
// HUMAN_PASS_TURNS turns.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  createHumanCheck, HUMAN_CHECK_AFTER, HUMAN_PASS_TURNS, FAST_REPLY_MS, POW_BITS,
} from '../api/lib/human-check.mjs';
import { solveChallenge } from '../src/features/sales-assistant/humanSession.mjs';
import { createChatHandler } from '../api/lib/chat-handler.mjs';
import { SESSION_HEADER } from '../api/shared/contract.mjs';

const SECRET = 'test-secret-0123456789abcdef0123456789abcdef';
const clock = (start = 1_000_000) => { let now = start; return { now: () => now, advance: (ms) => { now += ms; } }; };
const READ = FAST_REPLY_MS + 3000; // a visitor who reads the reply before answering

function walk(check, time, turns, { userCount = (n) => n } = {}) {
  let session;
  const results = [];
  for (let n = 1; n <= turns; n++) {
    const verdict = check.admit({ session, userCount: userCount(n) });
    results.push(verdict);
    if (!verdict.ok) break;
    session = check.issue(verdict);
    time.advance(READ);
  }
  return { results, session };
}

test('the first HUMAN_CHECK_AFTER messages are answered without a check, then a check is asked for', () => {
  const time = clock();
  const check = createHumanCheck({ secret: SECRET, now: time.now });
  const { results } = walk(check, time, HUMAN_CHECK_AFTER + 1);
  assert.equal(HUMAN_CHECK_AFTER, 4);
  assert.deepEqual(results.slice(0, HUMAN_CHECK_AFTER).map((r) => r.ok), Array(HUMAN_CHECK_AFTER).fill(true));
  const fifth = results.at(-1);
  assert.equal(fifth.ok, false);
  assert.equal(fifth.reason, 'count');
  assert.equal(typeof fifth.challenge, 'string');
  assert.equal(fifth.bits, POW_BITS);
});

test('a solved challenge lets the same message through and covers the next HUMAN_PASS_TURNS turns, then asks again (no hard stop)', async () => {
  const time = clock();
  const check = createHumanCheck({ secret: SECRET, now: time.now });
  let { results, session } = walk(check, time, HUMAN_CHECK_AFTER + 1);
  const asked = results.at(-1);
  const nonce = await solveChallenge(asked.challenge, asked.bits);
  const proven = await check.prove({ session, userCount: 5, proof: { challenge: asked.challenge, nonce } });
  assert.equal(proven.ok, true);
  assert.equal(proven.verified, true);
  session = check.issue(proven);
  let turn = HUMAN_CHECK_AFTER + 1;
  for (let n = 1; n < HUMAN_PASS_TURNS; n++) {
    time.advance(READ);
    const verdict = check.admit({ session, userCount: 12 });
    assert.equal(verdict.ok, true, `turn ${turn + n} is covered by the pass`);
    session = check.issue(verdict);
  }
  time.advance(READ);
  const again = check.admit({ session, userCount: 12 });
  assert.equal(again.ok, false, 'the check repeats after the pass is used up');
  assert.equal(again.reason, 'count');
});

test('a reply sent within FAST_REPLY_MS of the previous answer asks for a check, even early in the chat', () => {
  const time = clock();
  const check = createHumanCheck({ secret: SECRET, now: time.now });
  const first = check.admit({ userCount: 1 });
  const session = check.issue(first);
  time.advance(FAST_REPLY_MS - 1);
  const fast = check.admit({ session, userCount: 2 });
  assert.equal(fast.ok, false);
  assert.equal(fast.reason, 'fast');
  time.advance(1);
  assert.equal(check.admit({ session, userCount: 2 }).ok, true, 'exactly FAST_REPLY_MS is a normal pace');
});

test('a fast reply from a visitor who already passed the check is let through', async () => {
  const time = clock();
  const check = createHumanCheck({ secret: SECRET, now: time.now });
  let session = check.issue(check.admit({ userCount: 1 }));
  time.advance(100);
  const asked = check.admit({ session, userCount: 2 });
  const proven = await check.prove({ session, userCount: 2, proof: { challenge: asked.challenge, nonce: await solveChallenge(asked.challenge, asked.bits) } });
  assert.equal(proven.ok, true);
  session = check.issue(proven);
  time.advance(100);
  assert.equal(check.admit({ session, userCount: 3 }).ok, true);
});

test('a multi-turn request with no session or a forged, expired or foreign session asks for a check', () => {
  const time = clock();
  const check = createHumanCheck({ secret: SECRET, now: time.now });
  const other = createHumanCheck({ secret: 'a-different-secret-0123456789abcdef0123', now: time.now });
  assert.equal(check.admit({ userCount: 3 }).reason, 'session');
  const foreign = other.issue(other.admit({ userCount: 1 }));
  time.advance(READ);
  assert.equal(check.admit({ session: foreign, userCount: 2 }).reason, 'session');
  const good = check.issue(check.admit({ userCount: 1 }));
  const [payload, sig] = good.split('.');
  const forged = `${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url')), pass: 999 })).toString('base64url')}.${sig}`;
  assert.equal(check.admit({ session: forged, userCount: 2 }).reason, 'session');
  time.advance(3 * 3600 * 1000);
  assert.equal(check.admit({ session: good, userCount: 2 }).reason, 'session', 'an expired session');
});

test('a first message with a stale or garbage session is still answered (a reload or Start over)', () => {
  const time = clock();
  const check = createHumanCheck({ secret: SECRET, now: time.now });
  assert.equal(check.admit({ session: 'garbage', userCount: 1 }).ok, true);
  assert.equal(check.admit({ session: 'a'.repeat(5000), userCount: 1 }).ok, true);
});

test('Start over keeps counting from the session, so restarting does not reset the check', () => {
  const time = clock();
  const check = createHumanCheck({ secret: SECRET, now: time.now });
  const { results } = walk(check, time, HUMAN_CHECK_AFTER + 1, { userCount: () => 1 });
  assert.equal(results.at(-1).ok, false);
  assert.equal(results.at(-1).reason, 'count');
});

test('a wrong nonce, a challenge from another turn, another session or another secret, or a tampered challenge is refused', async () => {
  const time = clock();
  const check = createHumanCheck({ secret: SECRET, now: time.now });
  let { results, session } = walk(check, time, HUMAN_CHECK_AFTER + 1);
  const asked = results.at(-1);
  const nonce = await solveChallenge(asked.challenge, asked.bits);
  const wrong = await check.prove({ session, userCount: 5, proof: { challenge: asked.challenge, nonce: `${nonce}x` } });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.reason, 'failed');
  assert.equal(typeof wrong.challenge, 'string', 'a failed proof gets a fresh challenge');
  const other = createHumanCheck({ secret: 'a-different-secret-0123456789abcdef0123', now: time.now });
  const otherSession = walk(other, time, HUMAN_CHECK_AFTER + 1);
  const foreign = otherSession.results.at(-1);
  const foreignNonce = await solveChallenge(foreign.challenge, foreign.bits);
  assert.equal((await check.prove({ session, userCount: 5, proof: { challenge: foreign.challenge, nonce: foreignNonce } })).ok, false);
  // The same proof is useless once the session has moved on to a later check.
  session = check.issue(await check.prove({ session, userCount: 5, proof: { challenge: asked.challenge, nonce } }));
  for (let n = 1; n < HUMAN_PASS_TURNS; n++) { time.advance(READ); session = check.issue(check.admit({ session, userCount: 5 })); }
  time.advance(READ);
  assert.equal(check.admit({ session, userCount: 5 }).ok, false, 'the next check is due');
  const reuse = await check.prove({ session, userCount: 5, proof: { challenge: asked.challenge, nonce } });
  assert.equal(reuse.ok, false, 'a proof is bound to the session turn that asked for it');
});

test('an expired challenge is refused', async () => {
  const time = clock();
  const check = createHumanCheck({ secret: SECRET, now: time.now });
  const { results, session } = walk(check, time, HUMAN_CHECK_AFTER + 1);
  const asked = results.at(-1);
  const nonce = await solveChallenge(asked.challenge, asked.bits);
  time.advance(11 * 60 * 1000);
  const late = await check.prove({ session, userCount: 5, proof: { challenge: asked.challenge, nonce } });
  assert.equal(late.ok, false);
});

test('the proof of work really needs POW_BITS leading zero bits', async () => {
  const time = clock();
  const check = createHumanCheck({ secret: SECRET, now: time.now });
  const { results } = walk(check, time, HUMAN_CHECK_AFTER + 1);
  const asked = results.at(-1);
  const nonce = await solveChallenge(asked.challenge, asked.bits);
  const digest = createHash('sha256').update(`${asked.challenge}:${nonce}`).digest();
  const zeroBits = [...digest].reduce((acc, byte) => (acc.done ? acc : byte === 0 ? { n: acc.n + 8, done: false } : { n: acc.n + Math.clz32(byte) - 24, done: true }), { n: 0, done: false }).n;
  assert.ok(zeroBits >= POW_BITS, `${zeroBits} >= ${POW_BITS}`);
});

test('reCAPTCHA is used instead of the proof of work when its secret is set; a failed or unreachable verify is refused', async () => {
  const time = clock();
  const calls = [];
  const verify = (success) => async (url, options) => { calls.push({ url, body: String(options.body) }); return new Response(JSON.stringify({ success }), { status: 200 }); };
  const check = createHumanCheck({ secret: SECRET, now: time.now, recaptchaSecret: 'rc-secret', fetchImpl: verify(true) });
  const { results, session } = walk(check, time, HUMAN_CHECK_AFTER + 1);
  assert.equal(results.at(-1).method, 'recaptcha');
  const passed = await check.prove({ session, userCount: 5, proof: { recaptcha: 'token-from-widget' } });
  assert.equal(passed.ok, true);
  assert.equal(calls[0].url, 'https://www.google.com/recaptcha/api/siteverify');
  assert.match(calls[0].body, /response=token-from-widget/);
  const refused = createHumanCheck({ secret: SECRET, now: time.now, recaptchaSecret: 'rc-secret', fetchImpl: verify(false) });
  const r = walk(refused, time, HUMAN_CHECK_AFTER + 1);
  assert.equal((await refused.prove({ session: r.session, userCount: 5, proof: { recaptcha: 'bad' } })).ok, false);
  const down = createHumanCheck({ secret: SECRET, now: time.now, recaptchaSecret: 'rc-secret', fetchImpl: async () => { throw new Error('network'); } });
  const d = walk(down, time, HUMAN_CHECK_AFTER + 1);
  assert.equal((await down.prove({ session: d.session, userCount: 5, proof: { recaptcha: 'any' } })).ok, false);
  assert.equal((await check.prove({ session, userCount: 5, proof: { challenge: 'x', nonce: '1' } })).ok, false, 'a proof of work is not accepted in reCAPTCHA mode');
});

test('a multi-turn request with no session passes once its check is solved (an expired visit carries on)', async () => {
  const time = clock();
  const check = createHumanCheck({ secret: SECRET, now: time.now });
  const asked = check.admit({ userCount: 3 });
  assert.equal(asked.reason, 'session');
  const proven = await check.prove({ userCount: 3, proof: { challenge: asked.challenge, nonce: await solveChallenge(asked.challenge, asked.bits) } });
  assert.equal(proven.ok, true);
  time.advance(READ);
  assert.equal(check.admit({ session: check.issue(proven), userCount: 4 }).ok, true);
});

// Through the real handler: what a script calling /api/chat directly meets.
const ENV = { ASSISTANT_ENABLED: 'true', AZURE_OPENAI_ENDPOINT: 'https://example.openai.azure.com', AZURE_OPENAI_DEPLOYMENT: 'test-deployment', AZURE_OPENAI_API_KEY: 'test-only-not-a-real-key', ASSISTANT_SESSION_SECRET: SECRET };
const KNOWLEDGE = [{ id: 'ehr', status: 'approved', owner: 'Test owner', reviewedAt: '2026-11-30', title: 'EHR overview', url: 'https://www.elixirehr.com/electronic-health-record/', content: 'Approved test fixture: the Elixir EHR supports scheduling, documentation and billing.' }];
const modelReply = async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ answer: 'The Elixir EHR supports scheduling, documentation and billing in one place.', citationIds: ['ehr'], qualification: {}, nextField: null, intent: 'explore' }) } }] }), { status: 200 });

test('the handler holds the fifth message for a check, spends no allowance on it, and answers it once proven', async () => {
  const time = clock(Date.now());
  let modelCalls = 0;
  let taken = 0;
  const handler = createChatHandler({
    env: ENV, knowledge: KNOWLEDGE, clientLimiter: { take: () => { taken++; return { allowed: true }; } },
    fetchImpl: async (...args) => { modelCalls++; return modelReply(...args); },
    humanCheck: createHumanCheck({ secret: SECRET, now: time.now }),
  });
  const messages = [];
  let session;
  for (let n = 1; n <= HUMAN_CHECK_AFTER; n++) {
    messages.push({ role: 'user', content: `Question ${n} about the EHR scheduling` });
    const result = await handler({ messages, qualification: {}, session });
    assert.equal(result.status, 200, `message ${n}`);
    session = result.headers[SESSION_HEADER];
    assert.equal(typeof session, 'string');
    messages.push({ role: 'assistant', content: result.body.answer });
    time.advance(READ);
  }
  messages.push({ role: 'user', content: 'Question 5 about the EHR scheduling' });
  const held = await handler({ messages, qualification: {}, session });
  assert.equal(held.status, 428);
  assert.equal(held.body.code, 'HUMAN_CHECK');
  assert.equal(held.body.reason, 'count');
  assert.equal(held.headers[SESSION_HEADER], undefined);
  assert.equal(modelCalls, HUMAN_CHECK_AFTER, 'no model call for a held message');
  assert.equal(taken, HUMAN_CHECK_AFTER, 'a held message uses up no per-visitor allowance');
  const nonce = await solveChallenge(held.body.challenge, held.body.bits);
  const answered = await handler({ messages, qualification: {}, session, humanProof: { challenge: held.body.challenge, nonce } });
  assert.equal(answered.status, 200);
  assert.equal(typeof answered.headers[SESSION_HEADER], 'string');
  const wrong = await handler({ messages, qualification: {}, session, humanProof: { challenge: held.body.challenge, nonce: '1' } });
  assert.equal(wrong.status, 428);
  assert.equal(wrong.body.reason, 'failed');
});

test('a script replaying a conversation without the session, or replying instantly, is held; a malformed proof is rejected', async () => {
  const time = clock(Date.now());
  const handler = createChatHandler({ env: ENV, knowledge: KNOWLEDGE, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: modelReply, humanCheck: createHumanCheck({ secret: SECRET, now: time.now }) });
  const history = [{ role: 'user', content: 'Tell me about the EHR' }, { role: 'assistant', content: 'It supports scheduling.' }, { role: 'user', content: 'And billing in the EHR?' }];
  assert.equal((await handler({ messages: history, qualification: {} })).body.reason, 'session');
  const first = await handler({ messages: history.slice(0, 1), qualification: {} });
  time.advance(300);
  assert.equal((await handler({ messages: history, qualification: {}, session: first.headers[SESSION_HEADER] })).body.reason, 'fast');
  assert.equal((await handler({ messages: history, qualification: {}, humanProof: { nonce: 'abc' } })).status, 400);
  assert.equal((await handler({ messages: history, qualification: {}, session: 42 })).status, 400);
});

test('a message the model fails to answer still gets the next session, so the visitor’s next message is not held', async () => {
  const time = clock(Date.now());
  const handler = createChatHandler({ env: ENV, knowledge: KNOWLEDGE, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response('upstream down', { status: 500 }), humanCheck: createHumanCheck({ secret: SECRET, now: time.now }) });
  const failed = await handler({ messages: [{ role: 'user', content: 'Tell me about the EHR' }], qualification: {} });
  assert.equal(failed.status, 503);
  assert.equal(typeof failed.headers[SESSION_HEADER], 'string');
  time.advance(READ);
  const next = await handler({ messages: [{ role: 'user', content: 'Tell me about the EHR' }, { role: 'user', content: 'And billing in the EHR?' }].slice(0, 1).concat([{ role: 'assistant', content: 'x' }, { role: 'user', content: 'And billing in the EHR?' }]), qualification: {}, session: failed.headers[SESSION_HEADER] });
  assert.notEqual(next.status, 428);
});
