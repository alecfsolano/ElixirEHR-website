import { normalizeChatReply, SESSION_HEADER, validateChatRequest } from '../../../api/shared/contract.mjs';
import { sampleReply } from './sample.mjs';
import { HumanCheckError } from './humanSession.mjs';

export function resolveAssistantMode({ requested, dev = false, preview = false, hostedPreview = false, hostname = '' } = {}) {
  if (requested === 'off') return 'off';
  if (preview && requested === 'hosted' && hostedPreview === true && hostname === 'thankful-mud-07aadb71e-latest.westus2.3.azurestaticapps.net') return 'hosted';
  if (preview) return dev || ['sample', 'hosted'].includes(requested) ? 'sample' : 'off';
  if (requested === 'hosted') return 'hosted';
  return dev && (!requested || requested === 'sample') ? 'sample' : 'off';
}

// The page waits out a short "busy" once instead of showing an error; longer waits are shown.
const MAX_BUSY_WAIT_SECONDS = 20;
const BUSY = 'The assistant is busy. Please wait a moment and try again.';

const abortableSleep = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason ?? new DOMException('Aborted', 'AbortError')); }, { once: true });
});

// `session` is the visit's session store (humanSession.mjs): its token goes out with the message and
// the token in the answer replaces it. A 428 is the server asking for the human check before it answers.
export async function requestReply(body, { mode, signal, fetchImpl = fetch, sleep = (ms) => abortableSleep(ms, signal), waited = false, session = null } = {}) {
  signal?.throwIfAborted();
  const token = session?.get();
  const request = validateChatRequest(token ? { ...body, session: token } : body);
  if (mode === 'sample') return sampleReply(request);
  if (mode !== 'hosted') throw new Error('The assistant is not available here.');
  let response;
  try {
    response = await fetchImpl('/api/chat', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request), signal });
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    throw new Error('I couldn’t get a reply. Please try again or use Contact Us.');
  }
  // An admitted message carries the visit's next session even when it is not answered.
  session?.set(response.headers?.get?.(SESSION_HEADER) ?? '');
  if (response.status === 429) {
    // The API's own sanitized message: the per-visitor limit points to the discovery call.
    const limit = await response.json().catch(() => null);
    const message = limit?.code === 'PLEASE_WAIT' && typeof limit.error === 'string' && limit.error.trim() && limit.error.length <= 300 ? limit.error : BUSY;
    const seconds = Number(response.headers?.get?.('Retry-After'));
    if (!waited && limit?.code === 'PLEASE_WAIT' && Number.isInteger(seconds) && seconds >= 1 && seconds <= MAX_BUSY_WAIT_SECONDS) {
      await sleep(seconds * 1000);
      signal?.throwIfAborted();
      return requestReply(body, { mode, signal, fetchImpl, sleep, waited: true, session });
    }
    throw new Error(message);
  }
  const unavailable = 'The assistant is temporarily unavailable. Please try again or use Contact Us.';
  if (response.status === 428) {
    const check = await response.json().catch(() => null);
    if (check?.code === 'HUMAN_CHECK' && typeof check.challenge === 'string') throw new HumanCheckError(check);
    throw new Error(unavailable);
  }
  if (!response.ok) throw new Error(unavailable);
  // A page or a cut-off body in place of JSON (for example a misrouted request) is "unavailable",
  // never the parser's own message.
  const value = await response.json().catch(() => { throw new Error(unavailable); });
  const citations = Array.isArray(value.citations) ? value.citations.filter((source) => source && typeof source.id === 'string' && typeof source.url === 'string') : [];
  return normalizeChatReply({ ...value, citationIds: citations.map((source) => source.id) }, citations);
}
