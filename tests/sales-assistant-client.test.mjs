import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveAssistantMode, requestReply } from '../src/features/sales-assistant/transport.mjs';

const body = { messages: [{ role: 'user', content: 'I would like a demo' }], qualification: {}, skipped: [], sourcePath: '/' };
test('sample mode is explicit and never becomes a production fallback', () => {
  assert.equal(resolveAssistantMode({ dev: true }), 'sample');
  assert.equal(resolveAssistantMode({}), 'off');
  assert.equal(resolveAssistantMode({ preview: true }), 'off');
  assert.equal(resolveAssistantMode({ requested: 'sample' }), 'off');
  assert.equal(resolveAssistantMode({ requested: 'hosted' }), 'hosted');
  assert.equal(resolveAssistantMode({ requested: 'hosted', preview: true }), 'sample');
  assert.equal(resolveAssistantMode({ requested: 'hosted', preview: true, hostedPreview: true, hostname: 'thankful-mud-07aadb71e-latest.westus2.3.azurestaticapps.net' }), 'hosted');
  assert.equal(resolveAssistantMode({ requested: 'hosted', preview: true, hostedPreview: true, hostname: 'thankful-mud-07aadb71e.3.azurestaticapps.net' }), 'sample');
});
test('sample replies perform no network calls; hosted replies use same-origin endpoint', async () => {
  let calls = 0;
  const fetchImpl = async (url, options) => { calls++; assert.equal(url, '/api/chat'); assert.equal(options.credentials, 'same-origin'); return new Response(JSON.stringify({ answer: 'Hello', citationIds: [], qualification: {}, intent: 'explore' })); };
  assert.equal((await requestReply(body, { mode: 'sample', fetchImpl })).intent, 'demo');
  assert.equal(calls, 0);
  assert.equal((await requestReply(body, { mode: 'hosted', fetchImpl })).answer, 'Hello');
  assert.equal(calls, 1);
});
test('missing, failed and invalid replies never silently produce sample answers', async () => {
  await assert.rejects(requestReply(body, { mode: 'off' }));
  await assert.rejects(requestReply(body, { mode: 'hosted', fetchImpl: async () => new Response('upstream private body', { status: 503 }) }), /try again|unavailable/i);
  await assert.rejects(requestReply(body, { mode: 'hosted', fetchImpl: async () => new Response(JSON.stringify({ answer: '' })) }));
  const controller = new AbortController(); controller.abort();
  await assert.rejects(requestReply(body, { mode: 'sample', signal: controller.signal }), { name: 'AbortError' });
});
test('a 429 shows the server limit message, and the busy wording when the worker is busy', async () => {
  const limit = 'You have reached the assistant’s message limit for now. You can book a discovery call on our Contact Us page.';
  const reply = (value) => async () => new Response(typeof value === 'string' ? value : JSON.stringify(value), { status: 429 });
  await assert.rejects(requestReply(body, { mode: 'hosted', fetchImpl: reply({ code: 'PLEASE_WAIT', error: limit }) }), { message: limit });
  await assert.rejects(requestReply(body, { mode: 'hosted', fetchImpl: reply({ code: 'PLEASE_WAIT', error: 'The assistant is busy. Please wait a moment and try again.' }) }), { message: 'The assistant is busy. Please wait a moment and try again.' });
  await assert.rejects(requestReply(body, { mode: 'hosted', fetchImpl: reply('Too Many Requests') }), { message: 'The assistant is busy. Please wait a moment and try again.' });
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED
test('a short busy wait is waited out once; a long wait or a second busy reply is shown', async () => {
  const body = { messages: [{ role: 'user', content: 'Tell me about billing.' }], qualification: {}, sourcePath: '/' };
  const busy = (seconds, error = 'The assistant is busy. Please wait a moment and try again.') => () => new Response(JSON.stringify({ code: 'PLEASE_WAIT', error }), { status: 429, headers: { 'Retry-After': String(seconds) } });
  const ok = () => new Response(JSON.stringify({ answer: 'Hello', citations: [] }));
  const waits = [];
  const sleep = async (ms) => { waits.push(ms); };
  const run = (steps, signal) => { let n = 0; return requestReply(body, { mode: 'hosted', signal, sleep, fetchImpl: async () => steps[n++]() }); };
  assert.equal((await run([busy(2), ok])).answer, 'Hello');
  assert.deepEqual(waits, [2000]);
  await assert.rejects(run([busy(3), busy(3)]), { message: 'The assistant is busy. Please wait a moment and try again.' });
  const limit = 'You have reached the assistant’s message limit for now. You can book a discovery call on our Contact Us page.';
  await assert.rejects(run([busy(540, limit), ok]), { message: limit });
  await assert.rejects(run([busy('soon'), ok]), /busy/);
  assert.deepEqual(waits, [2000, 3000]);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(requestReply(body, { mode: 'hosted', signal: controller.signal, fetchImpl: async () => busy(2)() }), { name: 'AbortError' });
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED
test('a reply that is not JSON shows the plain unavailable message, never parser text', async () => {
  const body = { messages: [{ role: 'user', content: 'Tell me about billing.' }], qualification: {}, sourcePath: '/' };
  for (const text of ['<!doctype html><html></html>', '', '{"answer":']) {
    await assert.rejects(requestReply(body, { mode: 'hosted', fetchImpl: async () => new Response(text, { status: 200 }) }), { message: 'The assistant is temporarily unavailable. Please try again or use Contact Us.' }, text);
  }
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED
test('the transport sends the visit session, keeps the answer’s session and turns a 428 into the human check', async () => {
  const { requestReply: send } = await import('../src/features/sales-assistant/transport.mjs');
  const { createSessionStore, HumanCheckError } = await import('../src/features/sales-assistant/humanSession.mjs');
  const { SESSION_HEADER } = await import('../api/shared/contract.mjs');
  const session = createSessionStore();
  const body = { messages: [{ role: 'user', content: 'Tell me about billing' }], qualification: {} };
  const sent = [];
  const answer = (token) => new Response(JSON.stringify({ answer: 'Billing answer', citations: [], qualification: {}, nextField: null, intent: 'explore' }), { headers: { [SESSION_HEADER]: token } });
  await send(body, { mode: 'hosted', session, fetchImpl: async (_url, options) => { sent.push(JSON.parse(options.body)); return answer('token-1'); } });
  assert.equal(sent[0].session, undefined);
  assert.equal(session.get(), 'token-1');
  await assert.rejects(
    send(body, { mode: 'hosted', session, fetchImpl: async (_url, options) => { sent.push(JSON.parse(options.body)); return new Response(JSON.stringify({ code: 'HUMAN_CHECK', error: 'Please confirm.', reason: 'fast', method: 'pow', challenge: 'c-token', bits: 14 }), { status: 428 }); } }),
    (error) => error instanceof HumanCheckError && error.challenge === 'c-token' && error.bits === 14 && error.reason === 'fast' && error.method === 'pow',
  );
  assert.equal(sent[1].session, 'token-1');
  assert.equal(session.get(), 'token-1', 'a held message leaves the session as it was');
  await assert.rejects(send(body, { mode: 'hosted', session, fetchImpl: async () => new Response('not json', { status: 428 }) }), /temporarily unavailable/);
});
