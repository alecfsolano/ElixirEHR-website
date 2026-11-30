// The browser half of the assistant's human check (api/lib/human-check.mjs). The server returns a
// signed session token with every answer; the page keeps it for the visit (shared by the floating
// assistant and the Home-page funnel, kept across Start over) and sends it back with the next
// message. When the server asks for a check, the visitor clicks to verify and the page solves a
// small proof of work, or completes reCAPTCHA when the build has its site key.

export const SESSION_KEY = 'elixir-assistant-session';
const MAX_TOKEN_LENGTH = 600;
const MAX_NONCE = 2 ** 40;

/** A human check the server asked for before it answers the message. */
export class HumanCheckError extends Error {
  constructor({ challenge, bits, method, reason }) {
    super('Please confirm you’re a person to continue.');
    this.name = 'HumanCheckError';
    this.challenge = challenge;
    this.bits = bits;
    this.method = method;
    this.reason = reason;
  }
}

/**
 * Where the visit's session token lives. sessionStorage can be missing or throw (private windows,
 * blocked site data); the in-memory copy still carries the visit for the life of the page.
 */
export function createSessionStore({ storage = null, key = SESSION_KEY } = {}) {
  let memory = '';
  return {
    get() {
      try {
        const value = storage?.getItem(key);
        if (typeof value === 'string' && value && value.length <= MAX_TOKEN_LENGTH) return value;
      } catch { /* the in-memory copy still applies */ }
      return memory;
    },
    set(token) {
      if (typeof token !== 'string' || !token || token.length > MAX_TOKEN_LENGTH) return;
      memory = token;
      try { storage?.setItem(key, token); } catch { /* the in-memory copy still applies */ }
    },
  };
}

export function browserSessionStorage() {
  try { return typeof window === 'undefined' ? null : window.sessionStorage; } catch { return null; }
}

function leadingZeroBits(bytes) {
  let bits = 0;
  for (const byte of bytes) {
    if (byte === 0) { bits += 8; continue; }
    return bits + Math.clz32(byte) - 24;
  }
  return bits;
}

/**
 * The nonce whose SHA-256 of `${challenge}:${nonce}` starts with `bits` zero bits. Yields to the
 * page every few hundred tries so the panel stays responsive; an abort stops it.
 */
export async function solveChallenge(challenge, bits, { signal } = {}) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof challenge !== 'string' || !Number.isInteger(bits) || bits < 1 || bits > 24) throw new Error('This browser can’t complete the check.');
  const encoder = new TextEncoder();
  for (let nonce = 0; nonce < MAX_NONCE; nonce++) {
    if (nonce % 512 === 0) {
      signal?.throwIfAborted();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const digest = new Uint8Array(await subtle.digest('SHA-256', encoder.encode(`${challenge}:${nonce}`)));
    if (leadingZeroBits(digest) >= bits) return String(nonce);
  }
  throw new Error('This browser can’t complete the check.');
}

let shared = null;
/** The one session store the floating assistant and the Home-page funnel share for the visit. */
export function sharedSessionStore() {
  shared ??= createSessionStore({ storage: browserSessionStorage() });
  return shared;
}
