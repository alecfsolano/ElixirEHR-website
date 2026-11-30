import { SESSION_HEADER, validateChatRequest } from '../shared/contract.mjs';
import { approvedKnowledge, fallbackKnowledge, retrieveKnowledge } from './knowledge.mjs';
import { reviewKnowledge } from './review-knowledge.mjs';
import { createHostedModel, ModelRateLimitError } from './hosted-model.mjs';
import { clientAddress, clientAddressSource, createClientLimiter } from './client-limit.mjs';
import { createHumanCheck } from './human-check.mjs';

const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const failure = (status, code, error) => ({ status, headers, body: { code, error } });

export const GROQ_DAILY_CAP = 100;
export const DEFAULT_DAILY_CAP = 300;
// Per-worker admission limits. Groq's are lower because its free allowance is shared with other
// demos; a rate-limited model hands the turn to a fallback model (hosted-model.mjs).
const GROQ_PER_MINUTE = 10;
const GROQ_CONCURRENT = 3;
const AZURE_PER_MINUTE = 30;
const AZURE_CONCURRENT = 4;
const CONCURRENT_RETRY_SECONDS = 3;

/** A positive whole-number Azure limit from the environment, or the default when unset or invalid. */
export function workerAzureLimit(env, name, fallback) {
  const configured = String(env[name] ?? '').trim();
  const value = /^\d+$/.test(configured) ? Number.parseInt(configured, 10) : NaN;
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/** The most model calls one worker admits per day for the configured provider. */
export function workerDailyCap(env = {}) {
  if (env.ASSISTANT_PROVIDER === 'groq') return GROQ_DAILY_CAP;
  const configured = String(env.ASSISTANT_AZURE_DAILY_CAP ?? '').trim();
  const value = /^\d+$/.test(configured) ? Number.parseInt(configured, 10) : NaN;
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_DAILY_CAP;
}

/** The visit's human check from the environment (see human-check.mjs). */
export function humanCheckFromEnv(env = {}, options = {}) {
  return createHumanCheck({ secret: env.ASSISTANT_SESSION_SECRET, recaptchaSecret: String(env.ASSISTANT_RECAPTCHA_SECRET ?? '').trim(), ...options });
}

export function createChatHandler({ env = process.env, fetchImpl = fetch, knowledge, clientLimiter = createClientLimiter(), humanCheck = humanCheckFromEnv(env) } = {}) {
  const review = env.ASSISTANT_KNOWLEDGE_MODE === 'review' && env.ASSISTANT_REVIEW_ENVIRONMENT === 'latest';
  const entries = knowledge ?? (review ? reviewKnowledge : approvedKnowledge);
  const addressSource = clientAddressSource(env.ASSISTANT_CLIENT_ADDRESS_SOURCE);
  // Every provider has a per-worker daily cap: Groq's free tier is fixed at 100; other providers
  // (Azure) use ASSISTANT_AZURE_DAILY_CAP, a positive whole number, default 300.
  const dailyCap = workerDailyCap(env);
  // Azure's per-minute and concurrent limits per worker: ASSISTANT_AZURE_PER_MINUTE and
  // ASSISTANT_AZURE_CONCURRENT, positive whole numbers, defaults 30 and 4.
  const perMinute = env.ASSISTANT_PROVIDER === 'groq' ? GROQ_PER_MINUTE : workerAzureLimit(env, 'ASSISTANT_AZURE_PER_MINUTE', AZURE_PER_MINUTE);
  const concurrent = env.ASSISTANT_PROVIDER === 'groq' ? GROQ_CONCURRENT : workerAzureLimit(env, 'ASSISTANT_AZURE_CONCURRENT', AZURE_CONCURRENT);
  let windowStart = Date.now();
  let dayStart = Date.now();
  let admissions = 0;
  let dailyAdmissions = 0;
  let inFlight = 0;
  // When Groq only backs up another provider, its turns still count against Groq's own budget.
  const groqBackup = env.ASSISTANT_PROVIDER !== 'groq';
  let groqWindowStart = Date.now();
  let groqDayStart = Date.now();
  let groqMinute = 0;
  let groqDay = 0;
  const allowProvider = (name) => {
    if (name !== 'groq' || !groqBackup) return true;
    if (Date.now() - groqWindowStart >= 60000) { groqWindowStart = Date.now(); groqMinute = 0; }
    if (Date.now() - groqDayStart >= 86400000) { groqDayStart = Date.now(); groqDay = 0; }
    return groqMinute < GROQ_PER_MINUTE && groqDay < GROQ_DAILY_CAP;
  };
  const onProviderUsed = (name) => { if (name === 'groq' && groqBackup) { groqMinute++; groqDay++; } };
  // `context.headers` carries the incoming request headers; visitor text is never logged.
  return async (body, context = {}) => {
    if (env.ASSISTANT_ENABLED !== 'true') return failure(503, 'ASSISTANT_UNAVAILABLE', 'The assistant is not available yet. You can still use Contact Us.');
    let request;
    try {
      if (JSON.stringify(body).length > 32000) return failure(413, 'MESSAGE_TOO_LARGE', 'Please shorten your message and try again.');
      request = validateChatRequest(body);
    } catch { return failure(400, 'INVALID_MESSAGE', 'Please shorten your message or start a new conversation.'); }
    // The human check that replaces a hard message cap: a reply within a couple of seconds of the last
    // answer, or a visit past its first few messages, is answered once the visitor confirms they are a person.
    // Checked before the limits below, so a message held for the check uses up no allowance.
    const userCount = request.messages.filter((message) => message.role === 'user').length;
    const verdict = request.humanProof ? await humanCheck.prove({ session: request.session, userCount, proof: request.humanProof }) : humanCheck.admit({ session: request.session, userCount });
    if (!verdict.ok) {
      const error = verdict.reason === 'failed' ? 'That check didn’t go through. Please try it again.' : 'Please confirm you’re a person to continue the chat.';
      return { status: 428, headers, body: { code: 'HUMAN_CHECK', error, reason: verdict.reason, method: verdict.method, challenge: verdict.challenge, bits: verdict.bits } };
    }
    // Every admitted message gets the next session, answered or not, so a model error never makes the next message look like a script.
    const withSession = (responseHeaders) => { const token = humanCheck.issue(verdict); return token ? { ...responseHeaders, [SESSION_HEADER]: token } : responseHeaders; };
    let model;
    try { model = createHostedModel({ env, fetchImpl }); }
    catch { return failure(503, 'ASSISTANT_UNAVAILABLE', 'The assistant is temporarily unavailable. Please try Contact Us.'); }
    if (!entries.some((entry) => entry.status === 'approved' || (review && entry.status === 'draft'))) return failure(503, 'KNOWLEDGE_NOT_READY', 'Reviewed product information is not available yet. Please use Contact Us.');
    const sources = retrieveKnowledge(request.messages, entries, { review, providerType: request.providerType });
    // A small grounded context keeps greetings and qualification-only turns conversational.
    if (!sources.length && knowledge === undefined) sources.push(...(review ? [reviewKnowledge[0]] : fallbackKnowledge(entries, { providerType: request.providerType })));
    if (!sources.length) return { status: 200, headers: withSession(headers), body: { answer: 'I don’t have reviewed information to answer that question. You can ask about another topic or request a conversation with our team.', citations: [], qualification: {}, nextField: null, intent: 'explore' } };
    // Coarse, per-worker protection only; deployment-level distributed abuse controls are a release gate.
    // Checked before the per-client limit, so a call the worker turns away does not use up the visitor's allowance.
    if (Date.now() - windowStart >= 60000) { windowStart = Date.now(); admissions = 0; }
    if (Date.now() - dayStart >= 86400000) { dayStart = Date.now(); dailyAdmissions = 0; }
    const dailyFull = dailyAdmissions >= dailyCap;
    const busy = dailyFull ? 'day' : inFlight >= concurrent ? 'concurrent' : admissions >= perMinute ? 'minute' : null;
    if (busy) {
      // A short, honest wait lets the page wait it out instead of showing an error.
      const retryAfter = busy === 'day' ? 3600 : busy === 'concurrent' ? CONCURRENT_RETRY_SECONDS : Math.max(1, Math.ceil((windowStart + 60000 - Date.now()) / 1000));
      return { ...failure(429, 'PLEASE_WAIT', 'The assistant is busy. Please wait a moment and try again.'), headers: withSession({ ...headers, 'Retry-After': String(retryAfter) }) };
    }
    const perClient = clientLimiter.take(clientAddress(context.headers, { source: addressSource }));
    if (!perClient.allowed) return { ...failure(429, 'PLEASE_WAIT', 'You have reached the assistant’s message limit for now. You can book a discovery call on our Contact Us page.'), headers: withSession({ ...headers, 'Retry-After': perClient.retryAfter }) };
    admissions++; dailyAdmissions++; inFlight++;
    // Safe reason codes only (see ModelAttemptError): the site keeps no server logs, so the response
    // says why a first attempt failed and whether the second one recovered it.
    const failedAttempts = [];
    const diagnostic = (name) => (failedAttempts.length ? { ...headers, [name]: failedAttempts.join(',') } : headers);
    let answeredBy = 'primary';
    try {
      const reply = await model.complete(request, sources, { onAttemptFailed: (reason) => failedAttempts.push(reason), onModel: (label) => { answeredBy = label; }, allowProvider, onProviderUsed });
      return { status: 200, headers: withSession({ ...diagnostic('X-Assistant-Recovered'), 'X-Assistant-Model': answeredBy }), body: reply };
    }
    catch (error) {
      if (error instanceof ModelRateLimitError) return { ...failure(429, 'PLEASE_WAIT', 'The assistant has reached its request limit. Please wait and try again.'), headers: withSession({ ...headers, 'Retry-After': error.retryAfter }) };
      return { ...failure(503, 'ASSISTANT_UNAVAILABLE', 'I couldn’t get a reply just now. Please try again or use Contact Us.'), headers: withSession(diagnostic('X-Assistant-Failed')) };
    }
    finally { inFlight--; }
  };
}
