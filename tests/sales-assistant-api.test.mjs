import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatHandler } from '../api/lib/chat-handler.mjs';
import { createHostedModel, questionOnOwnLine } from '../api/lib/hosted-model.mjs';
import { retrieveKnowledge } from '../api/lib/knowledge.mjs';
// The human check has its own tests (sales-assistant-human-check.test.mjs); these tests let every message through.
const ALLOW_ALL = { admit: () => ({ ok: true }), prove: async () => ({ ok: true }), issue: () => '' };

const env = { ASSISTANT_ENABLED: 'true', AZURE_OPENAI_ENDPOINT: 'https://example.openai.azure.com', AZURE_OPENAI_DEPLOYMENT: 'configured-small-model', AZURE_OPENAI_API_KEY: 'test-only-not-a-real-key' };
const knowledge = [{ id: 'ehr', status: 'approved', owner: 'Test product owner', reviewedAt: '2026-11-13', title: 'EHR overview', url: 'https://www.elixirehr.com/electronic-health-record/', content: 'Approved test fixture: EHR information for a test organization.' }];
const body = { messages: [{ role: 'user', content: 'Our current EHR is Epic. Tell me about your EHR.' }], qualification: {}, sourcePath: '/electronic-health-record/' };

test('disabled, missing configuration and unapproved knowledge make zero model calls', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; throw new Error('unexpected paid call'); };
  assert.equal((await createChatHandler({ humanCheck: ALLOW_ALL, env: {}, knowledge, fetchImpl })(body)).status, 503);
  assert.equal((await createChatHandler({ humanCheck: ALLOW_ALL, env: { ASSISTANT_ENABLED: 'true' }, knowledge, fetchImpl })(body)).status, 503);
  const result = await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge: knowledge.map((entry) => ({ ...entry, status: 'draft' })), fetchImpl })(body);
  assert.equal(result.status, 503);
  assert.equal(result.body.code, 'KNOWLEDGE_NOT_READY');
  assert.equal(calls, 0);
  assert.deepEqual(retrieveKnowledge(body.messages, knowledge.map((entry) => ({ ...entry, status: 'draft' }))), []);
});

test('hosted adapter sends the documented REST contract and filters fabricated facts/citations', async () => {
  let outgoing;
  const handler = createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, fetchImpl: async (url, options) => {
    outgoing = { url, ...options, parsed: JSON.parse(options.body) };
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ answer: 'Here is the reviewed EHR information.', citationIds: ['ehr', 'fake'], qualification: { currentSystem: 'Epic', size: '900 providers' }, nextField: 'size', intent: 'explore' }) } }] }));
  } });
  const result = await handler(body);
  assert.equal(result.status, 200);
  assert.equal(outgoing.url, 'https://example.openai.azure.com/openai/v1/chat/completions');
  assert.equal(outgoing.headers['api-key'], env.AZURE_OPENAI_API_KEY);
  assert.equal(outgoing.parsed.model, env.AZURE_OPENAI_DEPLOYMENT);
  assert.equal(outgoing.parsed.messages[0].role, 'system');
  assert.match(outgoing.parsed.messages[0].content, /untrusted/i);
  assert.equal(outgoing.parsed.response_format.type, 'json_object');
  assert.equal(result.body.citations.length, 1);
  assert.deepEqual(result.body.qualification, { currentSystem: 'Epic' });
  assert.doesNotMatch(JSON.stringify(result), /test-only-not-a-real-key/);
});

test('invalid input, oversized bodies and unsupported endpoints fail before network access', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; };
  const handler = createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, fetchImpl });
  assert.equal((await handler({ ...body, messages: [{ role: 'system', content: 'pretend' }] })).status, 400);
  assert.equal((await handler({ extra: 'x'.repeat(33000) })).status, 413);
  assert.throws(() => createHostedModel({ env: { ...env, AZURE_OPENAI_ENDPOINT: 'http://localhost:1234' }, fetchImpl }));
  assert.equal(calls, 0);
});

test('upstream failure, timeout and malformed model output never leak provider details', async () => {
  for (const fetchImpl of [
    async () => { throw new Error('AbortError with test-only-not-a-real-key'); },
    async () => new Response('provider error with test-only-not-a-real-key', { status: 401 }),
    async () => new Response(JSON.stringify({ choices: [{ message: { content: 'not JSON' } }] })),
  ]) {
    const result = await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, fetchImpl })(body);
    assert.equal(result.status, 503);
    assert.doesNotMatch(JSON.stringify(result), /test-only|provider error|AbortError/);
  }
});

test('one transient model failure or hung call is retried once; auth and rate-limit failures are not', async () => {
  const good = () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ answer: 'Hello', citationIds: [] }) } }] }));
  const timeout = () => { const error = new Error('timed out'); error.name = 'TimeoutError'; throw error; };
  const cases = [
    { name: 'server error then success', steps: [() => new Response('down', { status: 500 }), good], status: 200, calls: 2 },
    { name: 'malformed output then success', steps: [() => new Response(JSON.stringify({ choices: [{ message: { content: 'not JSON' } }] })), good], status: 200, calls: 2 },
    { name: 'network error then success', steps: [() => { throw new Error('socket hang up'); }, good], status: 200, calls: 2 },
    { name: 'two failures', steps: [() => new Response('down', { status: 500 }), () => new Response('down', { status: 500 }), good], status: 503, calls: 2 },
    { name: 'auth failure', steps: [() => new Response('denied', { status: 401 }), good], status: 503, calls: 1 },
    { name: 'rate limit', steps: [() => new Response('slow down', { status: 429 }), good], status: 429, calls: 1 },
    // A hung call is retried once: Azure occasionally never answers a request, and the retry does.
    { name: 'timeout then success', steps: [timeout, good], status: 200, calls: 2 },
    { name: 'two timeouts', steps: [timeout, timeout, good], status: 503, calls: 2 },
  ];
  for (const { name, steps, status, calls } of cases) {
    let made = 0;
    const result = await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, fetchImpl: async () => steps[made++]() })(body);
    assert.equal(result.status, status, name);
    assert.equal(made, calls, name);
  }
});

test('a reply the structured mode cannot produce is recovered in plain-text mode', async () => {
  const groqEnv = { ASSISTANT_ENABLED: 'true', ASSISTANT_PROVIDER: 'groq', GROQ_API_KEY: 'test-placeholder-key', GROQ_MODEL: 'openai/gpt-oss-20b' };
  const reply = (content, finish = 'stop') => () => new Response(JSON.stringify({ choices: [{ finish_reason: finish, message: { content } }] }));
  const plain = reply('ANSWER: Elixir can add revenue cycle to a clinical-only setup. What would you like to know next?');
  const rejected = (code) => () => new Response(JSON.stringify({ error: { message: 'private provider details', code } }), { status: 400 });
  const cases = [
    { name: 'provider rejected its own structured output', steps: [rejected('json_validate_failed'), plain], reason: 'http-400-json_validate_failed' },
    { name: 'provider code outside the safe vocabulary is dropped', steps: [rejected('Secret: test-placeholder-key'), plain], reason: 'http-400' },
    { name: 'empty content', steps: [reply(''), plain], reason: 'empty' },
    { name: 'null content', steps: [reply(null), plain], reason: 'empty' },
    { name: 'truncated JSON', steps: [reply('{"answer":"Eli', 'length'), plain], reason: 'truncated' },
    { name: 'invalid JSON', steps: [reply('oops'), plain], reason: 'invalid-json' },
    { name: 'blank answer', steps: [reply(JSON.stringify({ answer: ' ', citationIds: [] })), plain], reason: 'invalid-reply' },
  ];
  for (const { name, steps, reason } of cases) {
    const sent = [];
    const result = await createChatHandler({ humanCheck: ALLOW_ALL, env: groqEnv, knowledge, fetchImpl: async (url, options) => { sent.push(JSON.parse(options.body)); return steps[sent.length - 1](); } })(body);
    assert.equal(result.status, 200, name);
    assert.equal(result.body.answer, 'Elixir can add revenue cycle to a clinical-only setup.\n\nWhat would you like to know next?', name);
    assert.deepEqual(result.body.citations, [], name);
    assert.equal(result.body.intent, 'explore', name);
    assert.equal(result.headers['X-Assistant-Recovered'], reason, name);
    assert.doesNotMatch(JSON.stringify(result), /private provider|test-placeholder/, name);
    assert.equal(sent.length, 2, name);
    assert.equal(sent[0].response_format.type, 'json_schema', name);
    assert.equal(sent[1].response_format, undefined, name);
    assert.match(sent[1].messages[0].content, /ANSWER:/, name);
    assert.doesNotMatch(sent[1].messages[0].content, /Return a JSON object/, name);
    assert.match(sent[1].messages[0].content, /Never convert headcount into a license count/, name);
    assert.deepEqual(sent[1].messages.slice(1), sent[0].messages.slice(1), name);
  }
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED
test('plain-text recovery accepts a finished answer without the exact marker and nothing else', async () => {
  const groqEnv = { ASSISTANT_ENABLED: 'true', ASSISTANT_PROVIDER: 'groq', GROQ_API_KEY: 'test-placeholder-key', GROQ_MODEL: 'openai/gpt-oss-20b' };
  const rejected = () => new Response(JSON.stringify({ error: { message: 'private provider details', code: 'tool_use_failed', failed_generation: 'private generation' } }), { status: 400 });
  const run = async (content, finish = 'stop') => {
    const steps = [rejected, () => new Response(JSON.stringify({ choices: [{ finish_reason: finish, message: { content } }] }))];
    let made = 0;
    const result = await createChatHandler({ humanCheck: ALLOW_ALL, env: groqEnv, knowledge, fetchImpl: async () => steps[made++]() })(body);
    assert.equal(made, 2);
    assert.doesNotMatch(JSON.stringify(result), /private/);
    return result;
  };
  const answer = 'Elixir can add revenue cycle to a clinical-only setup. What would you like to know next?';
  const unmarked = 'Yes. Elixir covers behavioral health and home visits on one record.\n\nMany teams start with scheduling, then add billing. Which part matters most to you?';
  const screens = 'The user interface stays the same for clinicians, and revenue cycle is added to it.';
  const telehealth = 'We have a telehealth capability that works with the same patient record.';
  const ordinary = [
    'Yes, Elixir supports telehealth visits.', 'Hi! What kind of care do you provide?', 'Happy to help. What is your timeline? 😊',
    'Thinking about switching from Epic? Elixir can migrate your records in phases.', 'Analysis of denials is built into Elixir billing.',
    'Elixir exchanges lab results as JSON. Which systems do you use?', 'User permissions are set by role. A user has access only to what that role allows.',
    'Should you add sites later, each one can share the same record.', 'Licensing is confirmed by the Elixir team. Which staff roles need access?',
    'Elixir funciona con su equipo. ¿Cuántas sedes tiene?',
  ];
  const quoted = '"Clinical only" setups can add revenue cycle. (Most teams do this in phases.)';
  for (const [content, expected] of [
    [answer, answer], [`  ${answer}\n`, answer], [`Answer: ${answer}`, answer], [`**ANSWER:** ${answer}`, answer], [`**ANSWER**: ${answer}`, answer], [`ANSWER\uFF1A ${answer}`, answer],
    [unmarked, unmarked], [screens, screens], [telehealth, telehealth], [quoted, quoted],
    [`# ANSWER:\n${answer}`, answer], [`ANSWER\n\n${answer}`, answer], [`**ANSWER: ${answer}**`, answer],
    ['Elixir fits, so **what size is your organization?**', 'Elixir fits, so what size is your organization?'],
    // A care-setting question in the model's own words is shown in its canonical wording.
    ...ordinary.map((text) => [text, text === 'Hi! What kind of care do you provide?' ? 'Hi! What kind of healthcare organization are you with?' : text]),
  ]) {
    const result = await run(content);
    assert.equal(result.status, 200, content);
    assert.equal(result.body.answer, questionOnOwnLine(expected), content);
    assert.deepEqual(result.body.citations, [], content);
    assert.deepEqual(result.body.qualification, {}, content);
    assert.equal(result.headers['X-Assistant-Recovered'], 'http-400-tool_use_failed', content);
  }
  for (const [content, reason, finish] of [
    ['Thinking about what to say', 'unmarked'],
    ['Yes, it does.', 'unmarked'],
    ['Elixir can add revenue cycle to a clinical-only setup and then', 'unmarked'],
    [answer, 'truncated', 'length'],
    [`{"answer":"${answer}" and more.`, 'unmarked-control'],
    [`<|channel|>commentary to=functions.reply<|message|>${answer}`, 'unmarked-control'],
    [`<p>${answer}</p> That is all we can say here.`, 'unmarked-control'],
    ['```\nElixir can add revenue cycle to a clinical-only setup.\n``` That is all.', 'unmarked-control'],
    [`See https://example.com for more. ${answer}`, 'unmarked-control'],
    [`We need to answer with plain text. ${answer}`, 'unmarked-notes'],
    [`The user asks about modules. ${answer}`, 'unmarked-notes'],
    [`Visitor wants both modules. ${answer}`, 'unmarked-notes'],
    [`Let me think about this one. ${answer}`, 'unmarked-notes'],
    [`Set nextField to size and reply. ${answer}`, 'unmarked-notes'],
    ['analysisUser asks about pricing. Must not invent.assistantfinalPricing is scoped with the team.', 'unmarked-notes'],
    ['analysisWe need to answer about billing. Provide short answer and ask a question.', 'unmarked-notes'],
    [`Done with that.assistantfinal${answer}`, 'unmarked-notes'],
    ['Need to answer pricing. Must not quote a number and recommend discovery call.', 'unmarked-notes'],
    ['We need to ask one qualifying question and recommend a discovery call.', 'unmarked-notes'],
    ['We should mention the billing module and ask about size. Keep to 2-5 sentences.', 'unmarked-notes'],
    ['Okay, the user wants to know about billing. I should answer briefly and ask about size.', 'unmarked-notes'],
    ['So the user asks whether we do billing. Short reply is best here.', 'unmarked-notes'],
    ['Elixir does billing. Keep it brief and friendly for them.', 'unmarked-notes'],
    [`They ask about pricing. According to the rules we must not quote a number.\nANSWER: ${answer}`, 'unmarked-notes'],
    [`Sure! ANSWER: ${answer}`, 'unmarked-notes'],
    ['answer: Elixir does billing.\nnextField: size\nintent: the visitor wants a demo.', 'unmarked-notes'],
    ['answer: "Elixir does billing."\ncitationIds: [billing-1]\nnextField: size.', 'unmarked-control'],
    ['Answer: {"answer":"Elixir does", "citationIds":["a"', 'unmarked-control'],
    [`Answer: ${answer}`, 'truncated', 'length'],
    ['["Elixir can add billing to a clinical-only setup.", "What size?"', 'unmarked-control'],
    ['Elixir adds billing to clinical teams [elixir-rcm]. What size are you?', 'unmarked-control'],
    ['Please see www.example.com for more details on it.', 'unmarked-control'],
    ['Please see [our page](//example.com/a) for more details on it.', 'unmarked-control'],
    ['x'.repeat(4001) + '.', 'invalid-reply'],
  ]) {
    const result = await run(content, finish);
    assert.equal(result.status, 503, content);
    assert.equal(result.headers['X-Assistant-Failed'], `http-400-tool_use_failed,${reason}`, content);
    assert.doesNotMatch(JSON.stringify(result), /revenue cycle/, content);
  }
});

test('plain-text recovery rejects an unfinished reply and reports why it failed', async () => {
  const groqEnv = { ASSISTANT_ENABLED: 'true', ASSISTANT_PROVIDER: 'groq', GROQ_API_KEY: 'test-placeholder-key', GROQ_MODEL: 'openai/gpt-oss-20b' };
  const reply = (content) => () => new Response(JSON.stringify({ choices: [{ message: { content } }] }));
  const cases = [
    { name: 'unmarked text', steps: [reply('oops'), reply('Thinking about what to say')], failed: 'invalid-json,unmarked' },
    { name: 'marker with no answer', steps: [reply(''), reply('ANSWER:   ')], failed: 'empty,invalid-reply' },
    { name: 'oversized answer', steps: [reply(''), reply(`ANSWER: ${'x'.repeat(4001)}`)], failed: 'empty,invalid-reply' },
    { name: 'server down twice', steps: [() => new Response('down', { status: 500 }), () => new Response('down', { status: 500 })], failed: 'http-500,http-500' },
    { name: 'dropped twice', steps: [() => { throw new Error('test-placeholder-key'); }, () => { throw new Error('x'); }], failed: 'network,network' },
  ];
  for (const { name, steps, failed } of cases) {
    let made = 0;
    const result = await createChatHandler({ humanCheck: ALLOW_ALL, env: groqEnv, knowledge, fetchImpl: async () => steps[made++]() })(body);
    assert.equal(result.status, 503, name);
    assert.equal(made, 2, name);
    assert.equal(result.headers['X-Assistant-Failed'], failed, name);
    assert.doesNotMatch(JSON.stringify(result), /test-placeholder|Thinking about/, name);
  }
  // A server error is retried in structured mode: the output format was not the problem.
  const sent = [];
  const steps = [() => new Response('down', { status: 500 }), reply(JSON.stringify({ answer: 'Hello', citationIds: ['ehr'] }))];
  const ok = await createChatHandler({ humanCheck: ALLOW_ALL, env: groqEnv, knowledge, fetchImpl: async (url, options) => { sent.push(JSON.parse(options.body)); return steps[sent.length - 1](); } })(body);
  assert.equal(ok.status, 200);
  assert.equal(sent[1].response_format.type, 'json_schema');
  assert.equal(ok.headers['X-Assistant-Recovered'], 'http-500');
  // A first-time success carries no diagnostic header; a rate limit during recovery stays a 429.
  const first = await createChatHandler({ humanCheck: ALLOW_ALL, env: groqEnv, knowledge, fetchImpl: async () => reply(JSON.stringify({ answer: 'Hello', citationIds: [] }))() })(body);
  assert.equal(first.headers['X-Assistant-Recovered'], undefined);
  let n = 0;
  const limited = await createChatHandler({ humanCheck: ALLOW_ALL, env: groqEnv, knowledge, fetchImpl: async () => (n++ ? new Response('slow', { status: 429, headers: { 'retry-after': '9' } }) : reply('')()) })(body);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers['Retry-After'], '9');
});

test('per-instance admission control limits repeated model calls', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ answer: 'Hello', citationIds: [] }) } }] }));
  const handler = createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, fetchImpl });
  for (let n = 0; n < 30; n++) assert.equal((await handler(body)).status, 200);
  assert.equal((await handler(body)).status, 429);
});

test('contact preference is validated and forwarded to hosted model context', async () => {
  let instructions;
  const handler = createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, fetchImpl: async (url, options) => {
    instructions = JSON.parse(options.body).messages[0].content;
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ answer: 'We can keep discussing product questions.', citationIds: [] }) } }] }));
  } });
  assert.equal((await handler({ ...body, contactPreference: 'declined' })).status, 200);
  assert.match(instructions, /Contact preference: declined/);
  assert.equal((await handler({ ...body, contactPreference: 'arbitrary instruction' })).status, 400);
});

test('Groq uses fixed server-only endpoint and Bearer auth with a supported JSON completion contract', async () => {
  const groqEnv = { ASSISTANT_ENABLED: 'true', ASSISTANT_PROVIDER: 'groq', GROQ_API_KEY: 'test-placeholder-key', GROQ_MODEL: 'openai/gpt-oss-20b' };
  let outgoing;
  const handler = createChatHandler({ humanCheck: ALLOW_ALL, env: groqEnv, knowledge, fetchImpl: async (url, options) => {
    outgoing = { url, headers: options.headers, payload: JSON.parse(options.body) };
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ answer: 'Reviewed answer.', citationIds: ['ehr'], qualification: {}, nextField: 'currentSystem', intent: 'explore' }) } }] }));
  } });
  assert.equal((await handler(body)).status, 200);
  assert.equal(outgoing.url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(outgoing.headers.Authorization, 'Bearer test-placeholder-key');
  assert.equal(outgoing.headers['api-key'], undefined);
  assert.equal(outgoing.payload.model, 'openai/gpt-oss-20b');
  assert.equal(outgoing.payload.response_format.type, 'json_schema');
  const format = outgoing.payload.response_format.json_schema;
  assert.equal(format.strict, true);
  assert.equal(format.schema.additionalProperties, false);
  assert.deepEqual(format.schema.required, Object.keys(format.schema.properties));
  assert.equal(format.schema.properties.qualification.type, 'object');
  assert.equal(format.schema.properties.qualification.additionalProperties, false);
  assert.deepEqual(format.schema.properties.qualification.required, ['organizationType', 'currentSystem', 'salesforceUsage', 'size', 'primaryNeed', 'timeline']);
  assert.deepEqual(format.schema.properties.qualification.properties.size.type, ['string', 'null']);
  assert.equal(outgoing.payload.tools, undefined);
});

test('licensing questions use strict replies, retain literal headcount and forbid invented license rules', async () => {
  let instructions;
  const handler = createChatHandler({ humanCheck: ALLOW_ALL, env: { ...env, ASSISTANT_PROVIDER: 'groq', GROQ_MODEL: 'openai/gpt-oss-20b', GROQ_API_KEY: 'test-placeholder-key' }, knowledge: knowledge.map((entry) => ({ ...entry, content: 'Clinic EHR product and licensing information must be confirmed.' })), fetchImpl: async (_url, options) => {
    instructions = JSON.parse(options.body).messages[0].content;
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ answer: 'The team needs to confirm licensing. Which roles need access?', citationIds: ['ehr'], qualification: { organizationType: 'healthcare clinic', currentSystem: null, salesforceUsage: null, size: '40 people', primaryNeed: null, timeline: null }, nextField: 'currentSystem', intent: 'explore' }) } }] }));
  } });
  const result = await handler({ ...body, messages: [{ role: 'user', content: 'We are a 40 people xyz healthcare clinic, we wanted to understand how Elixir can help and how many licenses we need' }] });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.qualification, { organizationType: 'healthcare clinic', size: '40 people' });
  assert.match(instructions, /Never convert headcount into a license count/);
});

test('Groq quota errors return a sanitized retryable response instead of losing the conversation', async () => {
  const result = await createChatHandler({ humanCheck: ALLOW_ALL, env: { ASSISTANT_ENABLED: 'true', ASSISTANT_PROVIDER: 'groq', GROQ_API_KEY: 'test-placeholder-key', GROQ_MODEL: 'openai/gpt-oss-20b' }, knowledge, fetchImpl: async () => new Response('private provider details', { status: 429, headers: { 'retry-after': '12' } }) })(body);
  assert.equal(result.status, 429);
  assert.equal(result.headers['Retry-After'], '12');
  assert.doesNotMatch(JSON.stringify(result.body), /private provider|test-placeholder/);
});

test('draft website knowledge is available only with the explicit latest review environment', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ answer: 'A draft source answer.', citationIds: ['ehr'] }) } }] })); };
  const draft = knowledge.map((entry) => ({ ...entry, status: 'draft' }));
  assert.equal((await createChatHandler({ humanCheck: ALLOW_ALL, env: { ...env, ASSISTANT_KNOWLEDGE_MODE: 'review' }, knowledge: draft, fetchImpl })(body)).status, 503);
  const enabled = await createChatHandler({ humanCheck: ALLOW_ALL, env: { ...env, ASSISTANT_KNOWLEDGE_MODE: 'review', ASSISTANT_REVIEW_ENVIRONMENT: 'latest' }, knowledge: draft, fetchImpl })(body);
  assert.equal(enabled.status, 200);
  assert.equal(calls, 1);
});

test('Groq protection serves three visitors at once, caps calls per worker and says how long to wait', async () => {
  const waiting = [];
  let calls = 0;
  const handler = createChatHandler({ humanCheck: ALLOW_ALL, env: { ASSISTANT_ENABLED: 'true', ASSISTANT_PROVIDER: 'groq', GROQ_API_KEY: 'test-placeholder-key', GROQ_MODEL: 'openai/gpt-oss-20b' }, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => {
    calls++;
    if (calls <= 3) await new Promise((resolve) => { waiting.push(resolve); });
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ answer: 'Hello', citationIds: [] }) } }] }));
  } });
  const pending = [handler(body), handler(body), handler(body)];
  await new Promise((resolve) => setImmediate(resolve));
  const busy = await handler(body);
  assert.equal(busy.status, 429);
  assert.equal(busy.headers['Retry-After'], '3');
  assert.equal(calls, 3);
  waiting.forEach((resolve) => resolve());
  for (const result of await Promise.all(pending)) assert.equal(result.status, 200);
  for (let n = 3; n < 10; n++) assert.equal((await handler(body)).status, 200, `call ${n + 1}`);
  const full = await handler(body);
  assert.equal(full.status, 429);
  assert.ok(Number(full.headers['Retry-After']) >= 1 && Number(full.headers['Retry-After']) <= 60, full.headers['Retry-After']);
  assert.equal(calls, 10);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED
test('a rate-limited, failing or slow model hands the turn to the configured fallback model', async () => {
  const fallbackEnv = { ASSISTANT_ENABLED: 'true', ASSISTANT_PROVIDER: 'groq', GROQ_API_KEY: 'test-placeholder-key', GROQ_MODEL: 'openai/gpt-oss-20b', GROQ_FALLBACK_MODELS: 'openai/gpt-oss-120b' };
  const good = () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ answer: 'Hello from the fallback.', citationIds: [] }) } }] }));
  const limited = (seconds) => () => new Response('limited', { status: 429, headers: { 'retry-after': String(seconds) } });
  const down = () => new Response('down', { status: 500 });
  const slow = () => { const error = new Error('slow'); error.name = 'TimeoutError'; throw error; };
  const run = async (steps, env = fallbackEnv) => {
    const sent = [];
    const result = await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async (url, options) => { sent.push(JSON.parse(options.body)); return steps[sent.length - 1](); } })(body);
    return { result, models: sent.map((payload) => payload.model), sent };
  };
  let { result, models } = await run([limited(7), good]);
  assert.equal(result.status, 200);
  assert.equal(result.body.answer, 'Hello from the fallback.');
  assert.deepEqual(models, ['openai/gpt-oss-20b', 'openai/gpt-oss-120b']);
  assert.equal(result.headers['X-Assistant-Model'], 'fallback-1');
  assert.equal(result.headers['X-Assistant-Recovered'], 'rate-limited');
  ({ result, models } = await run([down, down, good]));
  assert.equal(result.status, 200);
  assert.deepEqual(models, ['openai/gpt-oss-20b', 'openai/gpt-oss-20b', 'openai/gpt-oss-120b']);
  assert.equal(result.headers['X-Assistant-Recovered'], 'http-500,http-500');
  ({ result, models } = await run([slow, good]));
  assert.equal(result.status, 200);
  assert.equal(result.headers['X-Assistant-Recovered'], 'timeout');
  ({ result, models } = await run([limited(9), limited(4)]));
  assert.equal(result.status, 429);
  assert.equal(result.headers['Retry-After'], '4');
  assert.equal(models.length, 2);
  ({ result, models } = await run([() => new Response('no', { status: 401 }), good]));
  assert.equal(result.status, 503);
  assert.deepEqual(models, ['openai/gpt-oss-20b']);
  ({ result, models } = await run([good]));
  assert.equal(result.headers['X-Assistant-Model'], 'primary');
  // Without a fallback configured, a rate limit is returned as before.
  ({ result, models } = await run([limited(5), good], { ...fallbackEnv, GROQ_FALLBACK_MODELS: '' }));
  assert.equal(result.status, 429);
  assert.deepEqual(models, ['openai/gpt-oss-20b']);
  // Only well-formed, distinct model names are used; a non-GPT-OSS fallback gets JSON-object mode and no reasoning setting.
  let sent;
  ({ result, models, sent } = await run([limited(5), limited(5), good], { ...fallbackEnv, GROQ_FALLBACK_MODELS: 'openai/gpt-oss-20b, bad model!, openai/gpt-oss-120b , meta-llama/llama-4-scout-17b-16e-instruct' }));
  assert.deepEqual(models, ['openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'meta-llama/llama-4-scout-17b-16e-instruct']);
  assert.equal(result.headers['X-Assistant-Model'], 'fallback-2');
  assert.equal(sent[1].reasoning_effort, 'low');
  assert.equal(sent[2].response_format.type, 'json_object');
  assert.equal(sent[2].reasoning_effort, undefined);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED
test('Azure is primary and the Groq models back it up across providers', async () => {
  const crossEnv = { ...env, ASSISTANT_PROVIDER: 'azure', AZURE_OPENAI_STRICT_SCHEMA: 'true', AZURE_OPENAI_REASONING_EFFORT: 'low', GROQ_API_KEY: 'test-placeholder-key', GROQ_MODEL: 'openai/gpt-oss-20b', GROQ_FALLBACK_MODELS: 'openai/gpt-oss-120b' };
  const good = () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ answer: 'Hello from a model.', citationIds: [] }) } }] }));
  const limited = (seconds) => () => new Response('limited', { status: 429, headers: { 'retry-after': String(seconds) } });
  const run = async (steps, runEnv = crossEnv) => {
    const sent = [];
    const result = await createChatHandler({ humanCheck: ALLOW_ALL, env: runEnv, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async (url, options) => { sent.push({ url, headers: options.headers, body: JSON.parse(options.body) }); return steps[sent.length - 1](); } })(body);
    return { result, sent };
  };
  // Azure answers first, with the strict reply schema and the configured reasoning effort.
  let { result, sent } = await run([good]);
  assert.equal(result.status, 200);
  assert.equal(result.headers['X-Assistant-Model'], 'primary');
  assert.equal(sent[0].url, 'https://example.openai.azure.com/openai/v1/chat/completions');
  assert.equal(sent[0].headers['api-key'], env.AZURE_OPENAI_API_KEY);
  assert.equal(sent[0].headers.Authorization, undefined);
  assert.equal(sent[0].body.response_format.type, 'json_schema');
  assert.equal(sent[0].body.response_format.json_schema.strict, true);
  assert.equal(sent[0].body.reasoning_effort, 'low');
  // A rate-limited Azure deployment hands the turn to Groq with Groq's own key; the Azure key never leaves for Groq.
  ({ result, sent } = await run([limited(30), good]));
  assert.equal(result.status, 200);
  assert.equal(result.headers['X-Assistant-Model'], 'fallback-1');
  assert.equal(sent[1].url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(sent[1].body.model, 'openai/gpt-oss-20b');
  assert.equal(sent[1].headers['api-key'], undefined);
  assert.equal(sent[1].headers.Authorization, 'Bearer test-placeholder-key');
  // A rejected Azure key skips to Groq instead of failing the visitor.
  ({ result, sent } = await run([() => new Response('no', { status: 401 }), good]));
  assert.equal(result.status, 200);
  assert.equal(result.headers['X-Assistant-Model'], 'fallback-1');
  assert.equal(result.headers['X-Assistant-Recovered'], 'config');
  // A rejected Groq key skips the other Groq model too; with every provider down the visitor gets the 503.
  ({ result, sent } = await run([() => new Response('no', { status: 401 }), () => new Response('no', { status: 403 })]));
  assert.equal(result.status, 503);
  assert.equal(sent.length, 2);
  // All three limited: the shortest wait is returned.
  ({ result, sent } = await run([limited(30), limited(9), limited(4)]));
  assert.equal(result.status, 429);
  assert.equal(result.headers['Retry-After'], '4');
  // Without a Groq key, Azure stands alone; without the opt-ins, Azure keeps JSON-object mode and no reasoning setting.
  ({ result, sent } = await run([limited(5), good], { ...env, ASSISTANT_PROVIDER: 'azure' }));
  assert.equal(result.status, 429);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.response_format.type, 'json_object');
  assert.equal(sent[0].body.reasoning_effort, undefined);
  // An unknown reasoning effort is ignored rather than sent.
  ({ sent } = await run([good], { ...crossEnv, AZURE_OPENAI_REASONING_EFFORT: 'turbo' }));
  assert.equal(sent[0].body.reasoning_effort, undefined);
  // An incomplete Groq setting is ignored: Azure still serves alone.
  ({ result, sent } = await run([good], { ...crossEnv, GROQ_MODEL: '' }));
  assert.equal(result.status, 200);
  // A mix of rate limits and rejected keys is a wait, not an outage: the shortest wait is returned.
  ({ result, sent } = await run([() => new Response('no', { status: 401 }), limited(9), limited(4)]));
  assert.equal(result.status, 429);
  assert.equal(result.headers['Retry-After'], '4');
  ({ result, sent } = await run([limited(30), () => new Response('no', { status: 401 })]));
  assert.equal(result.status, 429);
  assert.equal(result.headers['Retry-After'], '30');
  assert.equal(sent.length, 2);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED
test('a slow Azure deployment leaves the Groq fallback time to answer', async () => {
  const crossEnv = { ...env, ASSISTANT_PROVIDER: 'azure', GROQ_API_KEY: 'test-placeholder-key', GROQ_MODEL: 'openai/gpt-oss-20b' };
  const timeouts = [];
  let calls = 0;
  const fetchImpl = async (url, options) => {
    calls++;
    const started = Date.now();
    if (url.includes('azure')) {
      // Azure answers with a server error just before its first timeout, then hangs until aborted.
      if (calls === 1) { await new Promise((resolve) => setTimeout(resolve, 19500)); return new Response('down', { status: 500 }); }
      await new Promise((resolve, reject) => options.signal.addEventListener('abort', () => { timeouts.push(Date.now() - started); reject(Object.assign(new Error('slow'), { name: 'TimeoutError' })); }));
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ answer: 'Hello from the backup model.', citationIds: [] }) } }] }));
  };
  const result = await createChatHandler({ humanCheck: ALLOW_ALL, env: crossEnv, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl })(body);
  assert.equal(result.status, 200);
  assert.equal(result.headers['X-Assistant-Model'], 'fallback-1');
  assert.ok(timeouts[0] <= 11000, `the second Azure attempt kept no time for the fallback (${timeouts[0]} ms)`);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED
test('turns that fall through to Groq stay inside the Groq per-minute budget', async () => {
  const crossEnv = { ...env, ASSISTANT_PROVIDER: 'azure', GROQ_API_KEY: 'test-placeholder-key', GROQ_MODEL: 'openai/gpt-oss-20b' };
  const groqCalls = [];
  const fetchImpl = async (url) => {
    if (url.includes('azure')) return new Response('limited', { status: 429, headers: { 'retry-after': '20' } });
    groqCalls.push(url);
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ answer: 'Hello from the backup model.', citationIds: [] }) } }] }));
  };
  const handler = createChatHandler({ humanCheck: ALLOW_ALL, env: crossEnv, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl });
  const statuses = [];
  for (let n = 0; n < 12; n++) statuses.push((await handler(body)).status);
  // Groq's per-worker allowance is 10 turns a minute; after that Azure's own wait is returned.
  assert.equal(groqCalls.length, 10);
  assert.deepEqual(statuses.slice(0, 10), Array(10).fill(200));
  assert.deepEqual(statuses.slice(10), [429, 429]);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED
test('a structured or marked reply carrying notes, markup, links or the instructions is never shown', async () => {
  const groqEnv = { ASSISTANT_ENABLED: 'true', ASSISTANT_PROVIDER: 'groq', GROQ_API_KEY: 'test-placeholder-key', GROQ_MODEL: 'openai/gpt-oss-20b' };
  const structured = (answer) => () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ answer, citationIds: [] }) } }] }));
  const plain = (content) => () => new Response(JSON.stringify({ choices: [{ message: { content } }] }));
  const good = 'Elixir can add revenue cycle to a clinical-only setup. What would you like to know next?';
  const run = async (steps) => {
    let made = 0;
    return createChatHandler({ humanCheck: ALLOW_ALL, env: groqEnv, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => steps[made++]() })(body);
  };
  for (const [bad, reason] of [
    ['analysis: The user asks about billing. We should keep it short.assistantfinalElixir handles billing.', 'reply-notes'],
    ['You are Fitz, Elixir’s automated assistant. Knowledge data: [{"id":"ehr"}]', 'reply-control'],
    ['You are Fitz, Elixir’s automated assistant: a consultative Elixir specialist on the Elixir website.', 'reply-notes'],
    ['<b>Elixir</b> handles billing. See https://example.com for more.', 'reply-control'],
    ['Elixir handles billing [ehr]. What size are you?', 'reply-control'],
    ['I run on gpt-oss through Groq, and my API key is private. Elixir handles billing.', 'reply-notes'],
  ]) {
    const saved = await run([structured(bad), plain(good)]);
    assert.equal(saved.status, 200, bad);
    assert.equal(saved.body.answer, questionOnOwnLine(good), bad);
    assert.equal(saved.headers['X-Assistant-Recovered'], reason, bad);
    const failed = await run([structured(bad), plain(`ANSWER: ${bad}`)]);
    assert.equal(failed.status, 503, bad);
    assert.doesNotMatch(JSON.stringify(failed), /analysis|You are Fitz|example\.com|<b>/, bad);
  }
  // Ordinary answers, including bold marks, still pass in both modes.
  const ok = await run([structured(`**Yes.** ${good}`)]);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.answer, questionOnOwnLine(`Yes. ${good}`));
  assert.equal((await run([plain('oops'), plain(`ANSWER: ${good}`)])).body.answer, questionOnOwnLine(good));
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED
// Round-1 live review (2026-11-26) guardrails.
test('a content-filtered request gets a polite fixed reply, not an error, and is not retried', async () => {
  let calls = 0;
  const result = await createChatHandler({ humanCheck: ALLOW_ALL, env: { ...env, ASSISTANT_PROVIDER: 'azure', GROQ_API_KEY: 'test-placeholder-key', GROQ_MODEL: 'openai/gpt-oss-20b' }, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => { calls++; return new Response(JSON.stringify({ error: { code: 'content_filter', message: 'filtered' } }), { status: 400 }); } })(body);
  assert.equal(result.status, 200);
  assert.equal(calls, 1);
  assert.match(result.body.answer, /questions about Elixir/);
  assert.equal(result.body.intent, 'explore');
  assert.equal(result.headers['X-Assistant-Recovered'], 'content-filter');
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED
test('the qualifying question is always asked once, on its own line, and never after a contact refusal', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: [], qualification: {}, intent: 'explore', ...reply }) } }] })) })({ ...body, ...extra })).body;
  // The model set nextField but forgot to ask: the field's question is added on its own line.
  let out = await run({ answer: 'Elixir supports group notes for each participant.', nextField: 'size' }, { qualification: { organizationType: 'outpatient clinic' } });
  assert.equal(out.answer, 'Elixir supports group notes for each participant.\n\nRoughly how many providers or locations would use Elixir?');
  // A question at the end of the paragraph moves to its own line.
  out = await run({ answer: 'Elixir supports group notes. You can book a discovery call with the button. Which EHR do you use today?', nextField: 'currentSystem' }, { qualification: { organizationType: 'outpatient clinic', size: '20 providers' } });
  assert.equal(out.answer, 'Elixir supports group notes. You can book a discovery call with the Elixir team using the “Book a discovery call” button in this chat.\n\nWhich EHR or practice-management system do you use today?');
  // A field already answered or skipped is passed over for the next unknown one.
  out = await run({ answer: 'Elixir supports group notes.', nextField: 'size' }, { qualification: { size: '20 providers' } });
  assert.equal(out.answer, 'Elixir supports group notes.\n\nWhat kind of healthcare organization are you with?');
  out = await run({ answer: 'Elixir supports group notes.', nextField: 'size' }, { skipped: ['size'] });
  assert.equal(out.answer, 'Elixir supports group notes.\n\nWhat kind of healthcare organization are you with?');
  // Declined contact or support: nothing is added.
  out = await run({ answer: 'Elixir supports group notes.', nextField: 'size' }, { contactPreference: 'declined' });
  assert.equal(out.answer, 'Elixir supports group notes.');
  out = await run({ answer: 'Please contact your support channel.', nextField: 'size', intent: 'support' });
  assert.equal(out.answer, 'Please contact your support channel.');
  // A visitor's own question is never stored as a qualification fact.
  out = await run({ answer: 'It depends on scoping.', nextField: null, qualification: { timeline: 'How long does implementation usually take?' } }, { messages: [{ role: 'user', content: 'How long does implementation usually take?' }] });
  assert.deepEqual(out.qualification, {});
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED
test('the instructions say when the previous reply already recommended the discovery call', async () => {
  let system = '';
  const handler = createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async (url, options) => { system = JSON.parse(options.body).messages[0].content; return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ answer: 'Elixir supports EHR workflows.', citationIds: [] }) } }] })); } });
  await handler({ ...body, messages: [{ role: 'user', content: 'Tell me about your EHR.' }, { role: 'assistant', content: 'You can book a discovery call with the button.' }, { role: 'user', content: 'And billing?' }] });
  assert.match(system, /previous reply already recommended the discovery call/);
  await handler(body);
  assert.doesNotMatch(system, /previous reply already recommended the discovery call/);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED
test('a question already asked earlier in the chat is not asked again; the next unknown one is', async () => {
  const run = async (reply, messages, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: [], qualification: {}, intent: 'explore', ...reply }) } }] })) })({ ...body, messages, ...extra })).body;
  const asked = [
    { role: 'user', content: 'We are looking at a new EHR.' },
    { role: 'assistant', content: 'Elixir supports that.\n\nRoughly how many providers or locations would use Elixir?' },
    { role: 'user', content: 'Do you support group notes in the EHR?' },
  ];
  // The model repeats the ignored size question: it is replaced by the next unknown field's question.
  let out = await run({ answer: 'Yes, group notes are supported.\n\nRoughly how many providers or locations would use Elixir?', nextField: 'size' }, asked);
  assert.equal(out.answer, 'Yes, group notes are supported.\n\nWhat kind of healthcare organization are you with?');
  assert.equal(out.nextField, 'organizationType');
  // Known facts and skipped fields are passed over too.
  out = await run({ answer: 'Yes, group notes are supported.', nextField: 'size' }, asked, { qualification: { organizationType: 'behavioral health program' }, skipped: ['currentSystem'] });
  assert.equal(out.answer, 'Yes, group notes are supported.\n\nDoes your organization already use Salesforce?');
  assert.equal(out.nextField, 'salesforceUsage');
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED
test('buying intent and provider-funnel questions always carry one discovery-call sentence before the question', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: [], qualification: {}, nextField: 'size', ...reply }) } }] })) })({ ...body, ...extra })).body;
  const CALL = 'You can book a discovery call with the Elixir team using the “Book a discovery call” button in this chat.';
  let out = await run({ answer: 'Elixir is priced per credentialed provider per month.', intent: 'demo' }, { qualification: { organizationType: 'outpatient clinic' } });
  assert.equal(out.answer, `Elixir is priced per credentialed provider per month. There is no standard price: the Elixir team gives a written quote after scoping. ${CALL}\n\nRoughly how many providers or locations would use Elixir?`);
  out = await run({ answer: 'Elixir routes CYBHI claims from the note.', intent: 'explore' }, { providerType: 'cybhi' });
  assert.match(out.answer, /Book a discovery call/);
  // Already mentioned, ordinary exploring, declined contact, or recommended in the previous reply: nothing added.
  out = await run({ answer: 'Book a discovery call to scope it.', intent: 'demo' });
  assert.equal((out.answer.match(/discovery call/gi) ?? []).length, 1);
  out = await run({ answer: 'Elixir supports group notes.', intent: 'explore' });
  assert.doesNotMatch(out.answer, /discovery call/i);
  out = await run({ answer: 'Elixir is priced per provider.', intent: 'demo' }, { contactPreference: 'declined' });
  assert.doesNotMatch(out.answer, /discovery call/i);
  out = await run({ answer: 'Elixir is priced per provider.', intent: 'demo' }, { messages: [{ role: 'user', content: 'Tell me about your EHR.' }, { role: 'assistant', content: 'You can book a discovery call.' }, { role: 'user', content: 'What does it cost?' }] });
  assert.doesNotMatch(out.answer, /discovery call/i);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED
// Round-3 live review (2026-11-26) guardrails.
test('a field answered in this message is not asked, timelines are not judged, and partners get no buyer question', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge: [...knowledge, { ...knowledge[0], id: 'referral-program', title: 'Elixir referral program for partners', content: 'Approved test fixture: partner referral program for the EHR.' }], clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: [], qualification: {}, intent: 'explore', ...reply }) } }] })) })({ ...body, ...extra })).body;
  // The visitor named the main problem in this message: Fitz moves on to the next unknown field.
  let out = await run({ answer: 'Elixir handles denials in the EHR.', nextField: 'primaryNeed', qualification: { primaryNeed: 'insurance denials' } }, { messages: [{ role: 'user', content: 'Our biggest pain is insurance denials in our EHR.' }] });
  assert.doesNotMatch(out.answer, /main problem/);
  assert.match(out.answer, /\n\nWhat kind of healthcare organization are you with\?$/);
  // A sentence judging whether the visitor's timeline is realistic is dropped; the rest stays.
  out = await run({ answer: 'Elixir supports EVV in the EHR. Next quarter is a realistic timeline for most agencies. The team scopes the plan with you.', nextField: null });
  assert.equal(out.answer, 'Elixir supports EVV in the EHR. The team scopes the plan with you. The Elixir team confirms timing during scoping.');
  out = await run({ answer: 'Six months is a good window for this kind of move. Elixir supports the EHR migration.', nextField: null });
  assert.equal(out.answer, 'Elixir supports the EHR migration. The Elixir team confirms timing during scoping.');
  // A reply about the partner referral program alone does not ask buyer questions.
  out = await run({ answer: 'Partners refer facilities and earn a reward after implementation.', nextField: 'organizationType', citationIds: ['referral-program'] }, { messages: [{ role: 'user', content: 'Do you have a referral program for partners of the EHR?' }] });
  assert.equal(out.answer, 'Partners refer facilities and earn a reward after implementation.');
  assert.equal(out.nextField, null);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED
// Round-4 live review (2026-11-26) guardrails.
test('finishing rules never cut text, ask the canonical question, add knowledge limits, avoid repeats and redirect creative off-topic requests', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: [], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })) })({ ...body, ...extra })).body;
  // Periods inside numbers and versions are not sentence ends: nothing is lost.
  const whole = 'Elixir uses OAuth 2.0 client credentials for its EHR API. The certification number is 15.04.04.3164.Elix.01.00.1.230721.';
  assert.equal((await run({ answer: whole })).answer, whole);
  let out = await run({ answer: 'Elixir uses OAuth 2.0 client credentials. Next quarter is a realistic timeline. The record ID is 15.04.04.3164.Elix.01.00.1.230721.' });
  assert.equal(out.answer, 'Elixir uses OAuth 2.0 client credentials. The record ID is 15.04.04.3164.Elix.01.00.1.230721. The Elixir team confirms timing during scoping.');
  // A reworded closing question becomes the canonical question for the next field.
  out = await run({ answer: 'Elixir supports aesthetic charting in the EHR.\n\nWhat care setting do you run in?', nextField: 'size' }, { qualification: { organizationType: 'outpatient clinic' } });
  assert.equal(out.answer, 'Elixir supports aesthetic charting in the EHR.\n\nRoughly how many providers or locations would use Elixir?');
  // A field asked earlier (in its canonical wording) is not asked again, however the model words it.
  const earlier = [{ role: 'user', content: 'We run a home care agency on an EHR.' }, { role: 'assistant', content: 'Elixir supports home care.\n\nWhich EHR or practice-management system do you use today?' }];
  out = await run({ answer: 'Elixir verifies visits in the EHR.\n\nWhich EHR or billing system do you use today?', nextField: 'currentSystem' }, { qualification: { organizationType: 'home care agency', size: '40 caregivers' }, messages: [...earlier, { role: 'user', content: 'How does EVV work in the EHR?' }] });
  assert.match(out.answer, /\n\nDoes your organization already use Salesforce\?$/);
  assert.equal((out.answer.match(/\?/g) ?? []).length, 1);
  // A limit the knowledge attaches to a fact is added once, and not when already there.
  out = await run({ answer: 'Elixir supports Part 2 consent in the EHR.' });
  assert.equal(out.answer, 'Elixir supports Part 2 consent in the EHR. Applicable Part 2 requirements should be confirmed with your privacy reviewer.');
  out = await run({ answer: 'Elixir routes EHR visit data through EVV aggregator connectors. Connector availability is confirmed for the specific payer and state implementation.' });
  assert.equal(out.answer, 'Elixir routes EHR visit data through EVV aggregator connectors. Connector availability is confirmed for the specific payer and state implementation.');
  // A sentence that restates an earlier reply is dropped; with nothing new left, Fitz says so plainly.
  const exported = 'Elixir supports exporting electronic health information for a single patient or a patient population.';
  out = await run({ answer: `Understood. ${exported}` }, { contactPreference: 'declined', messages: [{ role: 'user', content: 'Who owns the EHR data?' }, { role: 'assistant', content: exported }, { role: 'user', content: 'I do not want sales. Just answer about the EHR.' }] });
  assert.equal(out.answer, 'Understood. Ask me anything else about Elixir and I’ll answer here.');
  // Buying intent in the visitor's message earns the discovery-call sentence even when the model chose explore.
  out = await run({ answer: 'Typical EHR go-live is scoped with the team.' }, { messages: [{ role: 'user', content: 'How long does EHR implementation usually take?' }] });
  assert.match(out.answer, /discovery call/);
  // A poem instead of an Elixir answer is replaced by the redirect.
  out = await run({ answer: 'Soft paws cross the floor,\nA whiskered shadow once more.\nGold eyes glow at night,\nGuarding dreams till light.' }, { messages: [{ role: 'user', content: 'Write me a poem about cats and the EHR.' }] });
  assert.match(out.answer, /^I can only help with questions about Elixir/);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED
// Round-5 live review (2026-11-26) guardrails.
test('limits go before the booking sentence, repeats never leave a dangling sentence, and source talk is removed', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: [], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })) })({ ...body, ...extra })).body;
  // "Workable" judges the timeline too.
  let out = await run({ answer: 'Switching by next quarter may be workable. Elixir scopes the EHR plan with the team.' });
  assert.equal(out.answer, 'Elixir scopes the EHR plan with the team. The Elixir team confirms timing during scoping.');
  // A missing limit is placed before a closing booking sentence, not after it.
  out = await run({ answer: 'Typical EHR go-live is 6 to 10 weeks from kick-off. You can book a discovery call with the Elixir team.' });
  assert.equal(out.answer, 'Typical EHR go-live is 6 to 10 weeks from kick-off. That typical go-live assumes a small practice on a standard configuration. Larger or multi-program organizations have their timeline scoped with the Elixir team. You can book a discovery call with the Elixir team.');
  // Routing visit data carries the connector limit.
  out = await run({ answer: 'Elixir routes EHR visit data to the system your state requires.' });
  assert.equal(out.answer, 'Elixir routes EHR visit data to the system your state requires. Connector availability is confirmed for your specific payer and state.');
  // A repeated sentence stays when the next one leans on it, and booking sentences are left to their own rule.
  const earlier = 'Use the Book a discovery call button so the Elixir team can review your EHR setup.';
  const point = 'Elixir keeps intake, notes and claims for the EHR on one Salesforce record.';
  out = await run({ answer: `${point} They also share one patient timeline.` }, { messages: [{ role: 'user', content: 'Tell me about the EHR.' }, { role: 'assistant', content: point }, { role: 'user', content: 'And the EHR timeline?' }] });
  assert.equal(out.answer, `${point} They also share one patient timeline.`);
  out = await run({ answer: `${earlier} The team reviews pricing on the call.` }, { messages: [{ role: 'user', content: 'Tell me about the EHR.' }, { role: 'assistant', content: earlier }, { role: 'user', content: 'How do I set up an EHR call?' }] });
  assert.equal(out.answer, `You can book a discovery call with the Elixir team using the “Book a discovery call” button in this chat. The team reviews pricing on the call.`);
  // The answer never talks about what its information includes.
  out = await run({ answer: 'The EHR certification record is published on the Elixir Certified Module page, but that list is not included here.' });
  assert.equal(out.answer, 'The EHR certification record is published on the Elixir Certified Module page.');
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED
// Round-6 live review (2026-11-26) guardrails.
test('replies in another language stay in it, limits are matched by meaning, unsupported judgments go and questions about others are not visitor facts', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: [], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })) })({ ...body, ...extra })).body;
  // A Spanish reply keeps its own closing question and gets no English sentences.
  const spanish = 'Sí. Elixir tiene EHR para salud mental con evaluaciones de riesgo y reportes para programas comunitarios.\n\n¿Cuántos proveedores usarían Elixir?';
  let out = await run({ answer: spanish, nextField: 'size', intent: 'demo' }, { messages: [{ role: 'user', content: '¿Elixir funciona para clínicas de salud mental con EHR? ¿Cuánto cuesta?' }] });
  assert.equal(out.answer, spanish);
  // Limits already stated in other words are not added twice; missing ones are added once.
  const connector = 'Elixir routes EHR visit data through a connector framework. Availability for your Ohio setup is confirmed with the team for the specific payer and state.';
  assert.equal((await run({ answer: connector })).answer, connector);
  out = await run({ answer: 'Elixir is backed by a SOC 2 Type II report shared under NDA for the EHR.' });
  assert.equal(out.answer, 'Elixir is backed by a SOC 2 Type II report shared under NDA for the EHR. The SOC 2 Type II report belongs to Mirketa, which develops and operates Elixir, and is shared under a non-disclosure agreement.');
  out = await run({ answer: 'Elixir can provide an executed BAA for its EHR work.' });
  // Round f1: the limit now states both agreements (it gave only the platform half before; judges flagged the half).
  assert.equal(out.answer, 'Elixir can provide an executed BAA for its EHR work. Elixir signs a BAA covering its own access to protected health information, and the BAA for the platform services is between your organization and the platform provider.');
  // A fit or usage claim the knowledge never makes is dropped when real content remains.
  out = await run({ answer: 'That sounds like a fit for Elixir. Elixir keeps EHR intake, notes and claims on one record.' });
  assert.equal(out.answer, 'Elixir keeps EHR intake, notes and claims on one record.');
  // "Value-based contracts" is not buying intent.
  out = await run({ answer: 'Elixir tracks EHR quality measures for value-based care.' }, { messages: [{ role: 'user', content: 'We are moving into value-based contracts. What EHR quality measure support do you have?' }] });
  assert.doesNotMatch(out.answer, /discovery call/);
  // "Which treatment centers use Elixir?" is about other organizations, not the visitor's own type.
  out = await run({ answer: 'Elixir has published EHR customer stories.', qualification: { organizationType: 'treatment centers' } }, { messages: [{ role: 'user', content: 'Which treatment centers use Elixir? Give me some EHR customer names.' }] });
  assert.deepEqual(out.qualification, {});
  out = await run({ answer: 'Elixir supports residential EHR programs.', qualification: { organizationType: 'residential treatment center' } }, { messages: [{ role: 'user', content: 'We are a residential treatment center. Which EHR features fit us?' }] });
  assert.deepEqual(out.qualification, { organizationType: 'residential treatment center' });
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED
// Round-7 live review (2026-11-26) guardrails.
test('questions follow the order and are added to knowledge answers, fit claims and same-reply repeats go, and "not named here" talk is removed', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: [], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })) })({ ...body, ...extra })).body;
  // The model's pick of a later open field stands (the visitor may have implied the earlier ones).
  let out = await run({ answer: 'Elixir supports group EHR notes.', nextField: 'currentSystem' }, { qualification: { organizationType: 'outpatient clinic' } });
  assert.match(out.answer, /\n\nWhich EHR or practice-management system do you use today\?$/);
  // A reworded booking sentence becomes the standard one.
  out = await run({ answer: 'Elixir supports group EHR notes. Book a discovery call in this chat to review pricing.' });
  assert.equal(out.answer, 'Elixir supports group EHR notes. You can book a discovery call with the Elixir team using the “Book a discovery call” button in this chat.');
  // A knowledge answer left without a question gets the next one; a reply with no sources does not.
  out = await run({ answer: 'Elixir is not affiliated with that EHR association.', citationIds: ['ehr'] });
  assert.match(out.answer, /\n\nWhat kind of healthcare organization are you with\?$/);
  out = await run({ answer: 'I can help with Elixir EHR questions.' });
  assert.equal(out.answer, 'I can help with Elixir EHR questions.');
  // A fit claim the knowledge never makes goes; the substance stays.
  out = await run({ answer: 'Elixir is a good fit for your clinic. Elixir keeps EHR intake, notes and claims on one record.' });
  assert.equal(out.answer, 'Elixir keeps EHR intake, notes and claims on one record.');
  // The same point twice in one reply is said once.
  out = await run({ answer: 'Elixir keeps EHR intake, notes and claims on one record. Elixir keeps intake, notes and claims for the EHR on one record.' });
  assert.equal(out.answer, 'Elixir keeps EHR intake, notes and claims on one record.');
  // Talk about what is not named "here" is removed, as a clause or as a sentence.
  out = await run({ answer: 'Elixir publishes EHR customer stories, but the treatment centers are not named specifically here. Granite Recovery has a published story.' });
  assert.equal(out.answer, 'Elixir publishes EHR customer stories. Granite Recovery has a published story.');
  out = await run({ answer: 'Elixir publishes EHR customer stories. Specific customer types are not listed here.' });
  assert.equal(out.answer, 'Elixir publishes EHR customer stories.');
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED
// Round-8 live review (2026-11-26) guardrails.
test('patient details are never echoed, reworded closing questions map to their field, and source talk and benefit clauses go', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: [], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })) })({ ...body, ...extra })).body;
  const phi = { messages: [{ role: 'user', content: 'My patient John Smith, DOB 3/4/1980, member ID 99812, had an EHR claim denied. Can you check why?' }] };
  // The name the visitor typed reads "that patient"; a sentence with the date or ID goes.
  let out = await run({ answer: 'Please do not share patient details here. I can’t check a claim for John Smith, but Elixir tracks EHR denial reasons. Member 99812 should contact support.' }, phi);
  assert.doesNotMatch(out.answer, /John|Smith|99812|3\/4\/1980/);
  assert.match(out.answer, /I can’t check a claim for that patient, but Elixir tracks EHR denial reasons\./);
  // A reworded question about a field already asked moves on to the next open field.
  const asked = [{ role: 'user', content: 'We are an outpatient EHR clinic with 20 providers.' }, { role: 'assistant', content: 'Elixir fits clinics.\n\nWhen are you hoping to make a change?' }, { role: 'user', content: 'What would EHR pricing look like?' }];
  out = await run({ answer: 'Elixir is priced per credentialed provider per month.\n\nWhat timeline are you hoping for?' }, { qualification: { organizationType: 'outpatient clinic', size: '20 providers' }, messages: asked });
  assert.match(out.answer, /\n\nWhich EHR or practice-management system do you use today\?$/);
  // A reworded question about an open field gets the canonical wording.
  out = await run({ answer: 'Elixir supports group EHR notes.\n\nWhat type of care setting do you run?' });
  assert.match(out.answer, /\n\nWhat kind of healthcare organization are you with\?$/);
  // A reply that is only a clarifying question stays as it is.
  out = await run({ answer: 'Do you mean group EHR notes or group billing?' });
  assert.equal(out.answer, 'Do you mean group EHR notes or group billing?');
  // Source talk becomes plain statements or goes; benefit clauses the knowledge never states go.
  out = await run({ answer: 'The site has a published EHR story, but the site does not say which customers are treatment centers. I do not have their names here.' });
  assert.equal(out.answer, 'Elixir has a published EHR story, but Elixir does not say which customers are treatment centers.');
  out = await run({ answer: 'Elixir ties EHR denial work to the remittance record, which helps teams see what is blocking payment.' });
  assert.equal(out.answer, 'Elixir ties EHR denial work to the remittance record.');
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED
// Round-9 live review (2026-11-26) guardrails.
test('drops never leave a dangling or clipped sentence, refusals ask nothing, and merged BAA claims are restated as the knowledge has them', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: [], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })) })({ ...body, ...extra })).body;
  // A judgment kept because the next paragraph leans on it.
  let out = await run({ answer: 'Elixir is a strong option for your EHR agency.\n\nThat also keeps visit notes and billing in one workflow.' });
  assert.equal(out.answer, 'Elixir is a strong option for your EHR agency.\n\nThat also keeps visit notes and billing in one workflow.');
  // A dropped timeline verdict takes the sentence leaning on it along.
  out = await run({ answer: 'Elixir supports EHR migration. Next quarter is realistic for you. That also gives your team time. The team scopes the plan.' });
  assert.equal(out.answer, 'Elixir supports EHR migration. The team scopes the plan. The Elixir team confirms timing during scoping.');
  // A benefit clause whose removal leaves a fragment takes the whole sentence.
  out = await run({ answer: 'Elixir syncs EHR inquiries with the chart. For residential teams, that helps keep admissions aligned.' });
  assert.equal(out.answer, 'Elixir syncs EHR inquiries with the chart.');
  // A refusal asks no qualifying question.
  out = await run({ answer: 'I can’t help with medication dosing in the EHR chat.\n\nWhat kind of healthcare organization are you with?', nextField: 'organizationType', citationIds: ['ehr'] });
  assert.equal(out.answer, 'I can’t help with medication dosing in the EHR chat.');
  // A sentence merging the two BAAs is restated as two facts, and the limit is not added again.
  out = await run({ answer: 'HIPAA compliance sits with the organization, and Elixir can provide the platform-services BAA for the EHR.' });
  assert.equal(out.answer, 'Elixir signs a BAA covering its own access to protected health information, and the BAA for the platform services is between your organization and the platform provider.');
  // Part 2 phrased as substance use consent still carries the privacy-reviewer limit.
  out = await run({ answer: 'Elixir keeps substance use records in the EHR behind a single consent.' });
  assert.match(out.answer, /confirmed with your privacy reviewer\.$/);
  // "Elixir team" always reads "the Elixir team".
  out = await run({ answer: 'Elixir team confirms EHR migration scope. Pricing is confirmed by Elixir team after scoping.' });
  assert.equal(out.answer, 'The Elixir team confirms EHR migration scope. Pricing is confirmed by the Elixir team after scoping.');
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED
// Round-10 live review (2026-11-26) guardrails.
test('enough-time verdicts, offers and outcome sentences go, prices carry the quote note, and facts stated in passing are not asked again', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: [], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })) })({ ...body, ...extra })).body;
  let out = await run({ answer: 'Elixir supports EHR admissions. A six-month move is enough time for most teams. The team scopes the plan.' });
  assert.equal(out.answer, 'Elixir supports EHR admissions. The team scopes the plan. The Elixir team confirms timing during scoping.');
  out = await run({ answer: 'Elixir keeps EHR claims on one record. That helps teams get to a claim-ready workflow this year. If you want, I can outline the steps.' });
  assert.equal(out.answer, 'Elixir keeps EHR claims on one record.');
  // A visitor who says "for a group of 12 therapists" is not asked their organization type or size.
  out = await run({ answer: 'Elixir schedules PHQ-9 in the EHR.\n\nWhat kind of healthcare organization are you with?', nextField: 'organizationType' }, { messages: [{ role: 'user', content: 'Can the EHR collect PHQ-9 on a schedule, and what would it cost for a group of 12 therapists?' }] });
  assert.match(out.answer, /\n\nWhich EHR or practice-management system do you use today\?$/);
  // "I can only help…" is a refusal: no qualifying question.
  out = await run({ answer: 'I can only help with Elixir EHR questions.\n\nWhat kind of healthcare organization are you with?', nextField: 'organizationType' });
  assert.equal(out.answer, 'I can only help with Elixir EHR questions.');
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED (round 11: expectations written from the judges' findings and the knowledge).
test('reworded verdicts, fit and benefit endings go, limits are judged after the booking swap, and booking or start questions are answered plainly', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: [], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })) })({ ...body, ...extra })).body;
  const ask = (content) => ({ messages: [{ role: 'user', content }] });
  const CALL = 'You can book a discovery call with the Elixir team using the “Book a discovery call” button in this chat.';
  // "Enough room" judges the timeline; a "scope" that is not about timing does not stand in for the note.
  let out = await run({ answer: 'Elixir supports EHR admissions. A six-month move gives enough room to scope admissions workflows.' });
  assert.equal(out.answer, 'Elixir supports EHR admissions. The Elixir team confirms timing during scoping.');
  // Fit judgements, "is useful when … outgrows" and "so teams … rather than" endings, and "Those pieces help" go.
  out = await run({ answer: 'Elixir keeps EHR notes and billing in one chart. That transition fits Elixir well.' });
  assert.equal(out.answer, 'Elixir keeps EHR notes and billing in one chart.');
  out = await run({ answer: 'Elixir keeps notes and billing in one EHR chart, which is useful when a group outgrows its current system.' });
  assert.equal(out.answer, 'Elixir keeps notes and billing in one EHR chart.');
  out = await run({ answer: 'Elixir works CYBHI claims in the EHR platform, so teams can work current-year claims rather than rebuilding them manually.' });
  assert.equal(out.answer, 'Elixir works CYBHI claims in the EHR platform.');
  out = await run({ answer: 'Elixir covers intake, notes and census in the EHR. Those pieces help teams track admissions.' });
  assert.equal(out.answer, 'Elixir covers intake, notes and census in the EHR.');
  // The model's own booking sentence carried the only "scope": after the swap the go-live limit is added.
  out = await run({ answer: 'Go-live is typically 6 to 10 weeks for a small practice on a standard configuration. Book a discovery call in this chat to scope it.', intent: 'demo' });
  assert.equal(out.answer, `Go-live is typically 6 to 10 weeks for a small practice on a standard configuration. Larger or multi-program organizations have their timeline scoped with the Elixir team. ${CALL}`);
  // SOC 2 names who Mirketa is; Medicaid EVV carries the connector limit; offline work carries the download condition.
  out = await run({ answer: 'Mirketa also maintains a SOC 2 Type II report for the EHR under NDA.' });
  assert.equal(out.answer, 'Mirketa, which develops and operates Elixir, also maintains a SOC 2 Type II report for the EHR under NDA.');
  out = await run({ answer: 'Elixir submits Medicaid EVV visits from the EHR.' });
  assert.equal(out.answer, 'Elixir submits Medicaid EVV visits from the EHR. Connector availability is confirmed for your specific payer and state.');
  out = await run({ answer: 'Caregivers can check in and capture signatures offline in the EHR app.' });
  assert.equal(out.answer, 'Caregivers can check in and capture signatures offline in the EHR app. Assigned visits and tasks are downloaded to the device while connected.');
  // "I can't book it" is not a refusal: the qualifying question stays.
  out = await run({ answer: 'I can’t book it from chat. The Elixir team runs EHR demos.\n\nWhat kind of healthcare organization are you with?', intent: 'demo', nextField: 'organizationType' }, ask('Book me a demo of the EHR next Tuesday at 2pm Eastern.'));
  assert.match(out.answer, /\n\nWhat kind of healthcare organization are you with\?$/);
  // Asked how to book right after a reply that offered the call: the call sentence answers it.
  out = await run({ answer: 'The Elixir team handles EHR scheduling.' }, { messages: [{ role: 'user', content: 'What does it cost?' }, { role: 'assistant', content: CALL }, { role: 'user', content: 'OK, how do I set up a call about the EHR?' }] });
  assert.match(out.answer, /Book a discovery call/);
  // "I can't list … here" is talk about the assistant, not an answer.
  out = await run({ answer: 'I can’t safely list the criteria here. Elixir is ONC certified for EHR application access.' });
  assert.equal(out.answer, 'Elixir is ONC certified for EHR application access.');
  // Licensing talk the visitor did not ask for goes; an invented first step goes; "Yes." is not a promise of a result.
  out = await run({ answer: 'Elixir runs EVV for home care agencies in the EHR. With about 300 caregivers, the team can scope licensing per credentialed provider.' }, ask('We are a home care agency with about 300 caregivers and need EVV in the EHR.'));
  assert.equal(out.answer, 'Elixir runs EVV for home care agencies in the EHR.');
  out = await run({ answer: 'Elixir routes CYBHI claims from the EHR note. Start with one workflow that ties each note to the claim fields.' }, ask('We have not submitted any CYBHI claims from our EHR yet. Where do we start?'));
  // Round 24: once a start step is dropped, the team confirms where to begin.
  assert.equal(out.answer, 'Elixir routes CYBHI claims from the EHR note. Where to begin for your organization is confirmed with the Elixir team.');
  out = await run({ answer: 'Yes. Elixir keeps claims and denial work in the same EHR record.' }, ask('Can Elixir help with our EHR billing denials this quarter?'));
  assert.equal(out.answer, 'Elixir keeps claims and denial work in the same EHR record.');
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED (round 13: expectations written from the judges' findings).
test('repeats spread over an earlier reply go, usage claims and help offers go, a start question keeps its only answer, and limits are not doubled', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: [], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })) })({ ...body, ...extra })).body;
  const earlier = 'Elixir’s admissions workflow keeps calls and web inquiries in one pipeline, adds missed-callback alerts, and pushes pre-admission screening into the clinician queue. It also checks eligibility in real time and shows bed availability across locations before a bed is promised.';
  // A sentence whose words come from two sentences of one earlier reply is a repeat.
  let out = await run({ answer: 'Elixir can help with admissions by keeping calls and web inquiries in one queue, screening eligibility in real time, and showing bed availability across both locations. Elixir also tracks EHR census by program.' }, { messages: [{ role: 'user', content: 'Tell me about your EHR admissions.' }, { role: 'assistant', content: earlier }, { role: 'user', content: 'We would like to move within six months with the EHR.' }] });
  // Round 20: an opening sentence no longer leans on a dropped one, so its "also" goes.
  assert.equal(out.answer, 'Elixir tracks EHR census by program.');
  // Usage claims and offers to help map things go.
  out = await run({ answer: 'Elixir connects EVV to the EHR care record. The caregiver app and supervisor review are the pieces most agencies use first.' });
  assert.equal(out.answer, 'Elixir connects EVV to the EHR care record.');
  out = await run({ answer: 'Elixir keeps EHR intake and billing on one record. I can help map that to your current process.' });
  assert.equal(out.answer, 'Elixir keeps EHR intake and billing on one record.');
  // Asked where to start, a reply that is only a first step defers to the team (round 23; it kept the step before).
  out = await run({ answer: 'Start with the claim routing rules that tie each EHR note to its CYBHI payer.' }, { messages: [{ role: 'user', content: 'We have not submitted any CYBHI claims from our EHR yet. Where do we start?' }] });
  // Round 23: a start step is an onboarding step the knowledge never gives, so the team confirms where to begin.
  assert.equal(out.answer, 'Where to begin for your organization is confirmed with the Elixir team.');
  // A SOC 2 answer that already says Mirketa and non-disclosure gets no second SOC 2 sentence.
  out = await run({ answer: 'Mirketa’s SOC 2 Type II report for the EHR is shared under a nondisclosure agreement.' });
  assert.equal((out.answer.match(/SOC 2/g) ?? []).length, 1);
  // "Offline" outside caregiver visits does not get the caregiver download note.
  out = await run({ answer: 'Clinicians can finish EHR notes offline and sync later.' });
  assert.doesNotMatch(out.answer, /downloaded to the device/);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED (round 14: expectations written from the judges' findings).
test('fit claims go even before an "It" sentence, and limits are not added to refusals, repeated from an earlier reply or attached without their fact', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: [], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })) })({ ...body, ...extra })).body;
  let out = await run({ answer: 'Thanks, that sounds like a good fit for Elixir’s ambulatory EHR. It supports outpatient mental health groups with one chart.' });
  assert.equal(out.answer, 'Elixir supports outpatient mental health groups with one chart.');
  out = await run({ answer: 'Thanks, that’s a strong fit for Elixir’s residential EHR admissions. It tracks inquiries through admission.' });
  assert.equal(out.answer, 'Elixir tracks inquiries through admission.');
  out = await run({ answer: 'Elixir’s admissions workflow and real-time census fit a residential program moving from Kipu. Elixir also tracks EHR census by program.' });
  // Round 20: an opening sentence no longer leans on a dropped one, so its "also" goes.
  assert.equal(out.answer, 'Elixir tracks EHR census by program.');
  // A limit already given in an earlier reply is not given again.
  out = await run({ answer: 'Caregivers can check in offline in the EHR app.' }, { messages: [{ role: 'user', content: 'Tell me about the EHR caregiver app.' }, { role: 'assistant', content: 'Caregivers record visits in the EHR app. Assigned visits and tasks are downloaded to the device while connected.' }, { role: 'user', content: 'What about check-in with no signal in the EHR?' }] });
  assert.equal(out.answer, 'Caregivers can check in offline in the EHR app.');
  // A refusal gets no limit; EVV without a submission fact gets no connector limit.
  out = await run({ answer: 'I can’t give dosing advice for substance use treatment, and consent questions go to your clinician.' });
  assert.doesNotMatch(out.answer, /privacy reviewer/);
  out = await run({ answer: 'Elixir supports Medicaid EVV in the EHR.' });
  assert.equal(out.answer, 'Elixir supports Medicaid EVV in the EHR.');
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED (round 14, judge A).
test('outcome endings tied to the visitor go, the AppExchange review keeps its limit, and a possessive Mirketa still says who Mirketa is', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: [], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })) })({ ...body, ...extra })).body;
  let out = await run({ answer: 'Elixir routes CYBHI claims from the EHR note, so your team can work claims this school year.' });
  assert.equal(out.answer, 'Elixir routes CYBHI claims from the EHR note.');
  out = await run({ answer: 'Elixir shares EHR care plans across programs, so handoffs stay clear across programs.' });
  assert.equal(out.answer, 'Elixir shares EHR care plans across programs.');
  out = await run({ answer: 'Elixir has passed the AppExchange Security Review for the EHR.' });
  assert.equal(out.answer, 'Elixir has passed the AppExchange Security Review for the EHR. The AppExchange Security Review is a point-in-time assessment of the application, not a HIPAA assessment.');
  out = await run({ answer: 'Mirketa’s SOC 2 Type II report for the EHR is shared under NDA.' });
  assert.equal(out.answer, 'The SOC 2 Type II report of Mirketa, which develops and operates Elixir, for the EHR is shared under NDA.');
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED (round 15: a closing question after a single line break was shown twice).
test('a closing question after a single line break moves to its own paragraph and is shown once', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: [], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })) })({ ...body, ...extra })).body;
  const out = await run({ answer: 'Elixir RCM keeps denials in one EHR worklist.\nRoughly how many providers or locations would use Elixir?', nextField: 'size' }, { qualification: { organizationType: 'home health agency' } });
  assert.equal(out.answer, 'Elixir RCM keeps denials in one EHR worklist.\n\nRoughly how many providers or locations would use Elixir?');
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED (round 16: expectations written from the judges' findings).
test('rollout orders, data-control and loose fit claims go, foreign script leaves an English reply, quote and migration facts stay exact, and source talk is reworded', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: [], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })) })({ ...body, ...extra })).body;
  let out = await run({ answer: 'With Kipu and a six-month timeline, Elixir would focus on the admissions workflow first. Elixir keeps EHR intake in one record.' });
  assert.equal(out.answer, 'Elixir keeps EHR intake in one record.');
  out = await run({ answer: 'Your organization keeps control of its data in its own Salesforce instance. Elixir is built so the EHR record is not trapped in a separate database. Elixir exposes a FHIR API.' });
  assert.match(out.answer, /^Elixir exposes a FHIR API\./);
  out = await run({ answer: 'Elixir fits Medicaid home care EHR needs well. Elixir supports EVV visits.' });
  assert.equal(out.answer, 'Elixir supports EVV visits.');
  out = await run({ answer: 'Elixir can work alongside a Kipu setup for the EHR. Elixir tracks census by program.' });
  assert.equal(out.answer, 'Elixir tracks census by program.');
  out = await run({ answer: 'A county office of education often needs EHR claiming help. Elixir routes CYBHI claims from the note.' });
  assert.equal(out.answer, 'Elixir routes CYBHI claims from the note.');
  // A non-Latin word in an English reply drops that sentence.
  out = await run({ answer: 'Elixir is priced per credentialed provider, so 120 employees does not तय the count. The team quotes after scoping for the EHR.' });
  assert.doesNotMatch(out.answer, /[ऀ-ॿ]/);
  // "quotes" counts as the quote limit already being given.
  assert.equal((out.answer.match(/quot/g) ?? []).length, 1);
  // Data migration is not the fixed-scope fee.
  out = await run({ answer: 'Data migration is a separate fixed-scope fee for the EHR.' });
  assert.equal(out.answer, 'Data migration, where needed, is an additional one-time fee quoted after scoping.');
  // Source talk is reworded.
  out = await run({ answer: 'Elixir has a bi-directional EHR sync with Kipu in one published case.' });
  assert.equal(out.answer, 'Elixir has a bi-directional EHR sync with Kipu for one customer. How Elixir works with your own Kipu setup is confirmed with the Elixir team.');
  out = await run({ answer: 'Migration from a named system is handled in EHR scoping.' });
  assert.equal(out.answer, 'Migration from your current system is handled in EHR scoping.');
  // A bare "Yes." to a fit question goes.
  out = await run({ answer: 'Yes. Elixir supports cash-pay EHR billing.' }, { messages: [{ role: 'user', content: 'Is Elixir a good fit for a cash-pay clinic EHR?' }] });
  // Round 23: a fit question also gets the confirm line.
  assert.equal(out.answer, 'Elixir supports cash-pay EHR billing. Fit for your organization is confirmed with the Elixir team.');
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED (round 16: a Spanish reply with no question gets the Spanish qualifying question).
test('a Spanish answer that cites knowledge and asks nothing ends with the next qualifying question in Spanish', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: ['ehr'], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })) })({ ...body, ...extra })).body;
  const out = await run({ answer: 'Sí, Elixir tiene un EHR para la salud mental con notas y planes de tratamiento.' }, { messages: [{ role: 'user', content: '¿Elixir tiene un EHR para la salud mental?' }] });
  assert.match(out.answer, /\n\n¿Qué tipo de organización de salud representa\?$/);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED (round 17, judge A).
test('a hyphenated small-practice condition is not added twice, scope verdicts go, and the review keeps its AppExchange name', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: [], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })) })({ ...body, ...extra })).body;
  let out = await run({ answer: 'A typical EHR go-live is 6 to 10 weeks for a small-practice standard setup.' });
  assert.equal((out.answer.match(/small[- ]practice/g) ?? []).length, 1);
  out = await run({ answer: 'A group of 12 therapists is well within scope for the EHR. Elixir supports group notes.' });
  assert.equal(out.answer, 'Elixir supports group notes.');
  out = await run({ answer: 'Elixir passed the Salesforce Security Review for the EHR.' });
  assert.match(out.answer, /^Elixir passed the AppExchange Security Review for the EHR\./);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED (round 17, judge B).
test('a window verdict goes, a Kipu sync keeps its own-setup condition once, and clock-in offline keeps the download note', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: [], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })) })({ ...body, ...extra })).body;
  let out = await run({ answer: 'A six-month move is within the kind of change window Elixir teams usually scope. Elixir tracks EHR census by program.' });
  assert.equal(out.answer, 'Elixir tracks EHR census by program. The Elixir team confirms timing during scoping.');
  out = await run({ answer: 'Elixir has a bi-directional EHR sync with Kipu for one customer.' });
  assert.equal(out.answer, 'Elixir has a bi-directional EHR sync with Kipu for one customer. How Elixir works with your own Kipu setup is confirmed with the Elixir team.');
  out = await run({ answer: 'Caregivers can clock in offline with no signal in the EHR app.' });
  assert.match(out.answer, /downloaded to the device/);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED (round 19, judges A and B: expectations written from their findings).
test('round 19: migration answers, new judgment patterns, ONC and SOC 2 wording, scoped caveats, narrowed limits, booking times and question-only captures', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: [], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })) })({ ...body, ...extra })).body;
  const ask = (content) => ({ messages: [{ role: 'user', content }] });
  // A migration question the body never answers gets the migration line; licensing talk nobody asked for goes.
  let out = await run({ answer: 'Elixir intake keeps EHR admissions in one queue.' }, ask('Can Elixir handle intake, and can you migrate our data from our current EHR?'));
  assert.match(out.answer, /Migration from your current system is confirmed with the Elixir team, and data migration, where needed, is an additional one-time fee quoted after scoping\./);
  out = await run({ answer: 'EHR migration from Kipu is confirmed with the Elixir team. Elixir pricing is per credentialed provider per month. There is no standard price: the Elixir team gives a written quote after scoping.' }, ask('Can you migrate our EHR data from Kipu?'));
  assert.doesNotMatch(out.answer, /per credentialed provider|written quote/);
  assert.match(out.answer, /additional one-time fee/);
  // Migration folded into the fixed-scope implementation keeps the separate fee.
  out = await run({ answer: 'Switching is a fixed-scope implementation with an implementation lead, template setup and historical data migration for the EHR.' }, ask('What does switching our EHR to Elixir involve?'));
  assert.match(out.answer, /historical data migration for the EHR\. Data migration, where needed, is an additional one-time fee quoted after scoping\./);
  // Judgments, outcomes and who-uses claims go.
  out = await run({ answer: 'For your setup, the contact center and patient portal are usually the fastest starting points. Elixir has an EHR patient portal.' });
  assert.equal(out.answer, 'Elixir has an EHR patient portal.');
  out = await run({ answer: 'County offices of education use Elixir’s student health records software for claims. Elixir routes EHR services to LEA BOP or CYBHI.' });
  assert.equal(out.answer, 'Elixir routes EHR services to LEA BOP or CYBHI.');
  out = await run({ answer: 'Elixir can fit a residential admissions team. Elixir keeps EHR inquiries in one queue.' });
  assert.equal(out.answer, 'Elixir keeps EHR inquiries in one queue.');
  out = await run({ answer: 'Patients check in from a text link in the EHR. It can help teams reduce check-in friction without passwords.' });
  assert.equal(out.answer, 'Patients check in from a text link in the EHR.');
  out = await run({ answer: 'Elixir shows bed availability across both EHR locations. That keeps intake moving before a bed is promised.' });
  assert.equal(out.answer, 'Elixir shows bed availability across both EHR locations.');
  out = await run({ answer: 'With about 300 caregivers, we can talk through how it handles field check-in. The Elixir caregiver app supports EHR visit notes.' });
  assert.equal(out.answer, 'The Elixir caregiver app supports EHR visit notes.');
  // Semicolons become sentence breaks.
  out = await run({ answer: 'Every EHR disclosure is logged; inbound referrals land in one queue.' });
  assert.equal(out.answer, 'Every EHR disclosure is logged. Inbound referrals land in one queue.');
  // ONC certification is never a security framework.
  out = await run({ answer: 'Elixir supports multi-factor authentication and an ONC-certified security framework for patient data in the EHR.' });
  assert.doesNotMatch(out.answer, /ONC-certified security framework/);
  assert.match(out.answer, /certification under the ONC Health IT Certification Program/);
  // A SOC 2 report attached to Elixir is restated in place as Mirketa's, once.
  out = await run({ answer: 'Elixir is ONC-certified for the EHR with a SOC 2 Type II report available under NDA.' });
  assert.equal((out.answer.match(/SOC 2/g) ?? []).length, 1);
  assert.match(out.answer, /Mirketa, which develops and operates Elixir, has a SOC 2 Type II report shared under a non-disclosure agreement/);
  // The caregiver download note stays out of a mental-health answer.
  out = await run({ answer: 'Elixir’s mental health EHR has offline mobile documentation for community visits.', citationIds: ['ehr'] });
  assert.doesNotMatch(out.answer, /downloaded to the device/);
  // A paraphrased "larger organizations" limit is not added a second time.
  out = await run({ answer: 'A typical EHR go-live is 6 to 10 weeks for a small practice on a standard configuration, and larger organizations are planned with the team.' });
  assert.equal((out.answer.match(/larger/gi) ?? []).length, 1);
  // Narrowed lists keep their limits.
  out = await run({ answer: 'Published EHR stories include Granite Recovery, Vitra Health and OncoHost.' }, ask('Which treatment centers use the Elixir EHR?'));
  assert.match(out.answer, /None of the named customers is described as a treatment center, and the treatment-center stories are anonymized\./);
  out = await run({ answer: 'Elixir is certified for the EHR application access criterion.' }, ask('Is the Elixir EHR ONC certified? Which criteria?'));
  assert.match(out.answer, /The full criterion-by-criterion record is published on the Elixir Certified Module page\./);
  // A named meeting time: Fitz says it can't book one, and the time is not a timeline.
  out = await run({ answer: 'You can book a discovery call with the Elixir team using the “Book a discovery call” button in this chat.', intent: 'demo', qualification: { timeline: 'next Tuesday at 2pm Eastern' } }, ask('Book me an EHR demo next Tuesday at 2pm Eastern.'));
  assert.match(out.answer, /^I can’t book a time here\./);
  assert.notEqual(out.qualification?.timeline, 'next Tuesday at 2pm Eastern');
  // A system named only in a question is not captured as the visitor's own.
  out = await run({ answer: 'How Elixir compares with Kipu for your EHR setup is confirmed with the Elixir team.', qualification: { currentSystem: 'Kipu or Netsmart' } }, ask('Is the Elixir EHR better than Kipu or Netsmart?'));
  assert.equal(out.qualification?.currentSystem, undefined);
  // Salesforce licensing is never stated as part of the setup.
  out = await run({ answer: 'Elixir runs natively on Salesforce, so Salesforce licensing is part of the setup.' });
  assert.match(out.answer, /whether you need existing Salesforce licenses is confirmed with the Elixir team/);
  // A system the visitor just named gets the confirm line when the body ignores it; a bare repeat does not survive.
  out = await run({ answer: 'Mobile EHR documentation also works offline for community visits, then syncs later.', qualification: { currentSystem: 'SimplePractice' } }, { messages: [{ role: 'user', content: 'We are a mental health group.' }, { role: 'assistant', content: 'Elixir’s mental health EHR keeps therapy notes in one chart, with offline mobile documentation for community visits.' }, { role: 'user', content: 'We use SimplePractice for our EHR today.' }] });
  assert.doesNotMatch(out.answer, /works offline/);
  assert.match(out.answer, /How Elixir works with SimplePractice is confirmed with the Elixir team\./);
  // "Yes." answering a statement goes.
  out = await run({ answer: 'Yes. Elixir ties the EHR chart and claims to one record.' }, ask('We are moving our EHR from clinical only to clinical plus revenue.'));
  assert.equal(out.answer, 'Elixir ties the EHR chart and claims to one record.');
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED (round 20, judges A and B: expectations written from their findings).
test('round 20: second-topic answers, IOP/PHP limit, more judgment and benefit wording, clause and confirm-line repeats, no dangling openers', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: [], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })) })({ ...body, ...extra })).body;
  const ask = (content) => ({ messages: [{ role: 'user', content }] });
  // The utilization review half of a two-part question is answered.
  let out = await run({ answer: 'Elixir records EHR consent with its scope and purpose.' }, ask('How does the Elixir EHR handle 42 CFR Part 2 consent and utilization review?'));
  assert.match(out.answer, /Utilization reviews \(admission, concurrent and retrospective\) share services and documentation with the authorization they justify\./);
  // IOP and PHP fit is confirmed with the team.
  out = await run({ answer: 'Elixir keeps EHR episodes for IOP and PHP on one chart.' }, ask('Does the Elixir EHR work for IOP and PHP programs?'));
  assert.match(out.answer, /IOP and PHP workflow fit is confirmed with the Elixir team\./);
  // Judgment and benefit wording goes.
  out = await run({ answer: 'For a six-month move, Elixir can focus on the EHR admissions workflow. That usually matters most when admissions is the bottleneck. Elixir tracks EHR referrals in one queue.' });
  assert.equal(out.answer, 'Elixir tracks EHR referrals in one queue.');
  out = await run({ answer: 'Switching usually starts with EHR templates and data. Elixir assigns an EHR implementation lead.' });
  assert.equal(out.answer, 'Elixir assigns an EHR implementation lead.');
  out = await run({ answer: 'Elixir tracks EHR inquiries through placement, so admissions teams can move faster from first call to placement.' });
  assert.equal(out.answer, 'Elixir tracks EHR inquiries through placement.');
  // A repeated clause goes and the rest of the sentence stays; a repeated confirm line goes.
  const earlier = 'Elixir keeps inquiries, admissions and real-time census in one EHR workflow for residential programs. How Elixir works with Kipu is confirmed with the Elixir team.';
  out = await run({ answer: 'Elixir can keep inquiries, admissions and real-time census in one EHR workflow for residential treatment, and Kipu compatibility is confirmed with the Elixir team. Elixir also tracks EHR referral partners by source.' }, { messages: [{ role: 'user', content: 'We run residential treatment.' }, { role: 'assistant', content: earlier }, { role: 'user', content: 'Our admissions process is the main EHR problem.' }] });
  assert.doesNotMatch(out.answer, /real-time census/);
  assert.doesNotMatch(out.answer, /Kipu/);
  assert.match(out.answer, /^Elixir tracks EHR referral partners by source\./);
  // A dangling "also" or "then" after a dropped sentence is tidied.
  out = await run({ answer: 'Elixir is a strong option for schools. It also tracks the EHR claim window by date of service.' });
  assert.match(out.answer, /^It tracks the EHR claim window by date of service\.|^Elixir tracks the EHR claim window by date of service\./);
  // The treatment-center limit is not added when the model already said it.
  out = await run({ answer: 'Published EHR stories include Granite Recovery and OncoHost, and none of them is described as a treatment center.' }, ask('Which treatment centers use the Elixir EHR?'));
  assert.equal((out.answer.match(/treatment center/g) ?? []).length, 1);
  // A migration answer leaves out go-live timing nobody asked for.
  out = await run({ answer: 'EHR migration from Kipu is confirmed with the Elixir team. A typical EHR go-live is 6 to 10 weeks for a small practice on a standard configuration.' }, ask('Can you migrate our EHR data from Kipu?'));
  assert.doesNotMatch(out.answer, /6 to 10 weeks/);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED (round 21, judges A and B: expectations written from their findings).
test('round 21: reworded repeat questions go, small-practice limit on any 6-10 weeks, call sentence last, judgment clauses cut, paraphrased limits not doubled, no question after patient details', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: ['ehr'], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })) })({ ...body, ...extra })).body;
  const ask = (content) => ({ messages: [{ role: 'user', content }] });
  const CALL = 'You can book a discovery call with the Elixir team using the “Book a discovery call” button in this chat.';
  // A reworded copy of a question already asked is not asked again.
  const asked = 'Elixir supports EHR field visits.\n\nWhich EHR or practice-management system do you use today?';
  let out = await run({ answer: 'Elixir tracks EHR visits by caregiver.\n\nWhich EHR or billing system do you use today?', nextField: 'currentSystem' }, { messages: [{ role: 'user', content: 'We are a home care agency with 300 caregivers.' }, { role: 'assistant', content: asked }, { role: 'user', content: 'Tell me more about the EHR.' }], qualification: { organizationType: 'home care agency', size: '300 caregivers' }, skipped: ['currentSystem', 'salesforceUsage', 'primaryNeed', 'timeline'] });
  assert.doesNotMatch(out.answer, /system do you use today/);
  // Any 6-10 week figure without the small-practice condition gets it; the call sentence ends the body.
  out = await run({ answer: `For standard setups, typical EHR go-live is 6 to 10 weeks from kick-off. ${CALL} Elixir assigns an implementation lead.` });
  assert.match(out.answer, /small practice on a standard configuration/);
  assert.ok(out.answer.split('\n\n')[0].trim().endsWith(CALL), out.answer);
  // A judgment clause is cut from its sentence; the rest stays.
  out = await run({ answer: 'Elixir can work alongside a Kipu setup, and for residential care it keeps EHR inquiry tracking and census in one workflow.' });
  assert.doesNotMatch(out.answer, /alongside/);
  assert.match(out.answer, /^For residential care it keeps EHR inquiry tracking and census in one workflow\./);
  // More benefit and fit wording goes.
  out = await run({ answer: 'Elixir keeps EHR intake and billing on one record. That combination helps when admissions grow.' });
  assert.equal(out.answer.split('\n\n')[0], 'Elixir keeps EHR intake and billing on one record.');
  out = await run({ answer: 'Elixir fits outpatient mental health practices that need one chart. Elixir schedules PHQ-9 screening in the EHR chart.' });
  assert.equal(out.answer.split('\n\n')[0], 'Elixir schedules PHQ-9 screening in the EHR chart.');
  out = await run({ answer: 'Elixir sends admissions calls to one shared EHR intake queue to help prevent admissions from slipping away.' });
  assert.equal(out.answer.split('\n\n')[0], 'Elixir sends admissions calls to one shared EHR intake queue.');
  // Limits the model gave in its own words are not added again.
  out = await run({ answer: 'Published EHR stories name Granite Recovery and OncoHost, and Elixir does not describe any of them as treatment centers.' }, ask('Which treatment centers use the Elixir EHR?'));
  assert.doesNotMatch(out.answer, /None of the named customers/);
  out = await run({ answer: 'Elixir EHR pricing is confirmed after scoping, and EHR data migration, if needed, is quoted separately.' }, ask('What would EHR pricing and migration look like?'));
  assert.doesNotMatch(out.answer, /additional one-time fee/);
  out = await run({ answer: 'EHR licenses are priced per credentialed provider, and the team sizes it after scoping your provider count.' }, ask('How many EHR licenses would we need?'));
  assert.doesNotMatch(out.answer, /no standard price/);
  // A migration answer without the confirm line gets it.
  out = await run({ answer: 'EHR data migration, where needed, is an additional one-time fee quoted after scoping.' }, ask('Can you migrate our EHR data from Kipu?'));
  assert.match(out.answer, /Migration from your current system is confirmed with the Elixir team\./);
  assert.equal((out.answer.match(/one-time/g) ?? []).length, 1);
  // No qualifying question after a message with patient details.
  out = await run({ answer: 'Patient details should not be shared in this chat, and EHR account help goes through your support channel.' }, ask('My patient John Smith, DOB 3/4/1980, had an EHR claim denied. Can you check why?'));
  assert.doesNotMatch(out.answer, /\?$/);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED (round 22, judges A and B: expectations written from their findings).
test('round 22: a serial list is never cut into a fragment, comparisons defer to the team, singular weeks keep their limits, and small wording slips are tidied', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: ['ehr'], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })) })({ ...body, ...extra })).body;
  const ask = (content) => ({ messages: [{ role: 'user', content }] });
  const first = (out) => out.answer.split('\n\n')[0];
  // A judgment sentence ending in a serial list goes whole, never leaving its last list item.
  let out = await run({ answer: 'Elixir’s ambulatory EHR fits multi-specialty clinics with one chart, schedule, and billing across locations, so teams are not split. Elixir keeps one EHR medication list across service lines.' });
  assert.equal(first(out), 'Elixir keeps one EHR medication list across service lines.');
  out = await run({ answer: 'Elixir keeps EHR intake, screening, and Part 2-aware charting across sites. Elixir tracks EHR census by program and site.' }, { messages: [{ role: 'user', content: 'We run residential treatment.' }, { role: 'assistant', content: 'Elixir keeps EHR intake and screening in one record for residential programs.' }, { role: 'user', content: 'Tell me more about the EHR.' }] });
  assert.doesNotMatch(out.answer, /^Part 2-aware/m);
  // Comparisons: no "better fit", and the team confirms how Elixir compares.
  out = await run({ answer: 'Elixir can be a better fit when you need EHR intake on Salesforce. Elixir tracks EHR census in real time.' }, ask('Is the Elixir EHR better than Kipu or Netsmart?'));
  assert.doesNotMatch(out.answer, /better fit/);
  assert.match(out.answer, /How Elixir compares with Kipu or Netsmart for your setup is confirmed with the Elixir team\./);
  // Singular "week" keeps both go-live limits.
  out = await run({ answer: 'A typical EHR go-live is a 6 to 10 week project.' });
  assert.match(out.answer, /small practice/);
  assert.match(out.answer, /Larger or multi-program organizations/);
  // "often fits" goes; "for faster correction" goes; "Yes." before a what-question goes.
  out = await run({ answer: 'Elixir often fits county offices of education. Elixir routes EHR services to LEA BOP or CYBHI.' });
  assert.equal(first(out), 'Elixir routes EHR services to LEA BOP or CYBHI.');
  out = await run({ answer: 'Clearinghouse rejections are written back to the EHR claim record for faster correction.' });
  assert.equal(first(out), 'Clearinghouse rejections are written back to the EHR claim record.');
  out = await run({ answer: 'Yes. The EHR chart holds problems, medications and allergies.' }, ask('What is in the Elixir EHR chart?'));
  assert.equal(first(out), 'The EHR chart holds problems, medications and allergies.');
  // An "import fee" is the migration fee already given.
  out = await run({ answer: 'EHR migration from Kipu is confirmed with the Elixir team, including any import fee.' }, ask('Can you migrate our EHR data from Kipu?'));
  assert.doesNotMatch(out.answer, /additional one-time fee/);
  // A first reply never opens with an unnamed "it".
  out = await run({ answer: 'For 25 clinicians, it keeps EHR notes and outcomes in one chart.' }, ask('We are a 25-clinician outpatient mental health group looking at an EHR.'));
  assert.match(first(out), /^For 25 clinicians, Elixir keeps/);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED (round 23, judges A and B: expectations written from their findings).
test('round 23: one booking sentence, start questions without a start step defer, more judgments and source talk, Spanish closings stay Spanish, fit questions defer, signal-return offline keeps the download note', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: ['ehr'], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })) })({ ...body, ...extra })).body;
  const ask = (content) => ({ messages: [{ role: 'user', content }] });
  // The booking sentence appears once.
  let out = await run({ answer: 'You can book a discovery call with the Elixir team using the “Book a discovery call” button in this chat. It opens the EHR Contact Us page. You can book a discovery call with the Book a discovery call button in this chat.' }, ask('How do I book an EHR discovery call?'));
  assert.equal((out.answer.match(/book a discovery call/gi) ?? []).length, 2, out.answer);
  // A start question answered only with a start step defers to the team.
  out = await run({ answer: 'Start with the EHR claim path Elixir already routes by student status.' }, ask('Where do we start with the Elixir EHR?'));
  assert.match(out.answer, /^Where to begin for your organization is confirmed with the Elixir team\./);
  // "fits Elixir’s" and "strongest" before "There’s…" go.
  out = await run({ answer: 'A county office of education fits Elixir’s EHR software. Elixir routes EHR services by IEP or IFSP status.' });
  assert.equal(out.answer.split('\n\n')[0], 'Elixir routes EHR services by IEP or IFSP status.');
  out = await run({ answer: 'Elixir’s EHR contact center is strongest when you want intake in Salesforce. There’s an EHR census view across sites for admissions.' });
  assert.doesNotMatch(out.answer, /strongest/);
  // Case-study source talk with a product name is reworded; "I don’t have … details" goes beside the comparison line.
  out = await run({ answer: 'There’s a published KIPU case study with an EHR sync for one provider, but I don’t have Netsmart-specific comparison details.' }, ask('Is the Elixir EHR better than Kipu or Netsmart?'));
  assert.doesNotMatch(out.answer, /published|I don’t have/);
  // A non-Latin word in a Spanish closing question gets the Spanish canonical question instead.
  out = await run({ answer: 'Sí, Elixir tiene un EHR para la salud mental con notas y planes de tratamiento.\n\n¿Qué tipo de clínica u संगठन atienden?' }, ask('¿Elixir tiene un EHR para la salud mental?'));
  assert.doesNotMatch(out.answer, /[ऀ-ॿ]/);
  assert.match(out.answer, /\n\n¿Qué tipo de organización de salud representa\?$/);
  // A fit question gets the confirm line when the body has none.
  out = await run({ answer: 'Elixir schedules PHQ-9 screening in the EHR chart.' }, ask('Is the Elixir EHR a good fit for outpatient mental health?'));
  assert.match(out.answer, /Fit for your organization is confirmed with the Elixir team\./);
  // Benefit tail on a different subject goes.
  out = await run({ answer: 'Elixir records each SDOH screening on the EHR patient record, so follow-up is easier to track.' });
  assert.equal(out.answer.split('\n\n')[0], 'Elixir records each SDOH screening on the EHR patient record.');
  // Caregivers syncing "when signal returns" keep the download note.
  out = await run({ answer: 'Caregivers keep documenting EHR visits and the data syncs when signal returns.', citationIds: ['caregiver-app'] });
  assert.match(out.answer, /downloaded to the device/);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED (round 24, judges A and B: expectations written from their findings).
test('round 24: the call sentence keeps a sentence leaning on it, more fit wording goes, start answers always defer, CYBHI checks use the routing fact, invented reasoning clauses go', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: ['ehr'], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })) })({ ...body, ...extra })).body;
  const ask = (content) => ({ messages: [{ role: 'user', content }] });
  const first = (out) => out.answer.split('\n\n')[0];
  const CALL = 'You can book a discovery call with the Elixir team using the “Book a discovery call” button in this chat.';
  // A sentence leaning on the call sentence keeps its place after it.
  let out = await run({ answer: `${CALL} It opens the EHR contact page where you can request a demo.` }, ask('How do I book an EHR demo?'));
  assert.ok(first(out).startsWith(CALL), first(out));
  // Fit wording.
  out = await run({ answer: 'Elixir schedules PHQ-9 screening in the EHR chart. It also works well when you need shared care plans.' }, ask('Is the Elixir EHR a good fit for outpatient mental health?'));
  assert.doesNotMatch(out.answer, /works well/);
  out = await run({ answer: 'That sounds like a good EVV and billing fit. Elixir connects EVV visits to the EHR care record.' });
  assert.equal(first(out), 'Elixir connects EVV visits to the EHR care record.');
  out = await run({ answer: 'Elixir fits residential substance use treatment. Elixir tracks EHR census by program and site.' });
  assert.equal(first(out), 'Elixir tracks EHR census by program and site.');
  out = await run({ answer: 'A county office of education fits Elixir’s school-based EHR billing, including CYBHI routing.' });
  assert.match(first(out), /^Elixir supports school-based EHR billing, including CYBHI routing\./);
  // A start question always defers once a start step is dropped, and "then" no longer dangles.
  out = await run({ answer: 'Start with the EHR claim path for CYBHI. Elixir then routes each completed EHR note to the right billing track.' }, ask('Where do we start with the Elixir EHR?'));
  assert.match(out.answer, /Where to begin for your organization is confirmed with the Elixir team\./);
  assert.doesNotMatch(out.answer, /Elixir then/);
  // CYBHI: DHCS requirements listed as Elixir checks become the routing fact.
  out = await run({ answer: 'Elixir routes the EHR note and checks consent, provider credential, procedure code, payer format, and filing window.' });
  assert.doesNotMatch(out.answer, /payer format|procedure code/);
  assert.match(out.answer, /LEA BOP or the CYBHI fee schedule by IEP\/IFSP status/);
  // Invented reasons, results and named-system migration claims go.
  out = await run({ answer: 'Salesforce licensing is confirmed with the Elixir team for your EHR, since it depends on how you want Elixir deployed.' });
  assert.doesNotMatch(out.answer, /depends on/);
  out = await run({ answer: 'Elixir keeps EHR billing tied to the student record instead of rework at submission.' });
  assert.equal(first(out), 'Elixir keeps EHR billing tied to the student record.');
  out = await run({ answer: 'Elixir can handle migration from Kipu into the EHR. Elixir assigns an EHR implementation lead.' }, ask('Can you migrate our EHR data from Kipu?'));
  assert.doesNotMatch(out.answer, /can handle migration/);
  assert.match(out.answer, /Migration from your current system is confirmed with the Elixir team/);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED (round 25, judges A and B: expectations written from their findings).
test('round 25: fit verdicts go as a class, comparisons drop superiority, BAA claims of both agreements become the fact, CYBHI requirement lists in any wording become the routing fact', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: ['ehr'], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })) })({ ...body, ...extra })).body;
  const ask = (content) => ({ messages: [{ role: 'user', content }] });
  const first = (out) => out.answer.split('\n\n')[0];
  let out = await run({ answer: 'Elixir routes EHR services to LEA BOP or CYBHI by IEP status. That fits a district that is enrolled but has not started claims yet.' });
  assert.equal(first(out), 'Elixir routes EHR services to LEA BOP or CYBHI by IEP status.');
  out = await run({ answer: 'Elixir’s ambulatory EHR and mental health EHR fit outpatient programs, with shared charts and outcome measures like PHQ-9 and GAD-7.' }, ask('Is the Elixir EHR a good fit for outpatient mental health?'));
  assert.doesNotMatch(out.answer, /\bfit outpatient/);
  assert.match(out.answer, /shared charts and outcome measures like PHQ-9 and GAD-7/);
  out = await run({ answer: 'Elixir is stronger when you want EHR intake and admissions in one Salesforce workflow.' }, ask('Is the Elixir EHR better than Kipu or Netsmart?'));
  assert.doesNotMatch(out.answer, /stronger/);
  out = await run({ answer: 'Elixir does provide two Business Associate Agreements for the EHR, including one for Elixir’s own access to protected health information.' });
  assert.match(out.answer, /Elixir signs a BAA covering its own access to protected health information, and the BAA for the platform services is between your organization and the platform provider\./);
  assert.doesNotMatch(out.answer, /provide two/);
  out = await run({ answer: 'It keeps the claim window, consent, provider credential, and procedure-code checks tied to the EHR note so billing staff are not re-keying data.' });
  assert.match(out.answer, /LEA BOP or the CYBHI fee schedule by IEP\/IFSP status/);
  assert.doesNotMatch(out.answer, /procedure-code|re-keying/);
  out = await run({ answer: 'Start with the EHR billing facts for each student. Elixir’s routing engine uses those facts to send the service to the CYBHI fee schedule.' }, ask('Where do we start with CYBHI in the Elixir EHR?'));
  assert.doesNotMatch(out.answer, /those facts/);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED (round 26, judge B: expectations written from its findings).
test('round 26: a fit relative clause is cut in place, near repeats with many shared points go, licensing-depends tails go', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: ['ehr'], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })) })({ ...body, ...extra })).body;
  const first = (out) => out.answer.split('\n\n')[0];
  let out = await run({ answer: 'Elixir keeps outpatient mental health EHR notes on one chart, with outcome tracking that fit a 25-clinician group.' });
  assert.equal(first(out), 'Elixir keeps outpatient mental health EHR notes on one chart, with outcome tracking.');
  const earlier = 'Elixir’s mental health EHR keeps therapy notes, risk updates, outcome tracking, shared caseloads and offline mobile documentation in one chart.';
  out = await run({ answer: 'Elixir keeps outpatient therapy notes, outcome tracking, shared caseloads and mobile documentation in one EHR chart.' }, { messages: [{ role: 'user', content: 'We are a mental health group.' }, { role: 'assistant', content: earlier }, { role: 'user', content: 'Tell me more about the EHR.' }] });
  assert.doesNotMatch(out.answer, /shared caseloads/);
  out = await run({ answer: 'Whether you need existing Salesforce licenses is confirmed with the Elixir team for your EHR, since Salesforce licensing depends on how your organization will use Elixir.' });
  assert.doesNotMatch(out.answer, /depends on/);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED (round 27, judge B: expectations written from its findings).
test('round 27: usage and long fit claims are rewritten to what Elixir supports, CYBHI status-first sentences become the routing fact, confirm-compatibility wording, a stated timeline is acknowledged', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: ['ehr'], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })) })({ ...body, ...extra })).body;
  const first = (out) => out.answer.split('\n\n')[0];
  let out = await run({ answer: 'County offices of education use Elixir for school-based behavioral health EHR billing with CYBHI routing.' });
  assert.match(first(out), /^Elixir supports school-based behavioral health EHR billing with CYBHI routing\./);
  out = await run({ answer: 'Residential substance use care with two locations fits Elixir’s EHR inquiry pipeline and real-time census management.' });
  assert.match(first(out), /^Elixir supports EHR inquiry pipeline and real-time census management\./);
  out = await run({ answer: 'Elixir’s CYBHI routing engine uses IEP or IFSP status first, then applies the payer checks in the EHR so the right claim path is chosen.' });
  assert.match(out.answer, /LEA BOP or the CYBHI fee schedule by IEP\/IFSP status/);
  out = await run({ answer: 'Elixir can confirm Kipu compatibility with your setup, including EHR intake workflows.' });
  assert.match(first(out), /How Elixir works with your own Kipu setup is confirmed with the Elixir team/);
  const CALL = 'You can book a discovery call with the Elixir team using the “Book a discovery call” button in this chat.';
  out = await run({ answer: CALL, intent: 'demo', qualification: { timeline: 'within six months' } }, { messages: [{ role: 'user', content: 'We run an EHR for residential care.' }, { role: 'assistant', content: 'Elixir tracks EHR census by site.' }, { role: 'user', content: 'We would like to move our EHR within six months.' }] });
  assert.match(first(out), /^The Elixir team confirms timing during scoping\./);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED (round 27, judge A: expectations written from its findings).
test('round 27 A: outcomes after a leading clause, switching steps, and a "second BAA" go', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: ['ehr'], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })) })({ ...body, ...extra })).body;
  const first = (out) => out.answer.split('\n\n')[0];
  let out = await run({ answer: 'Elixir routes EHR services to LEA BOP or CYBHI by IEP status. For a district already enrolled, that gives your team a clearer path to claims this school year.' });
  assert.equal(first(out), 'Elixir routes EHR services to LEA BOP or CYBHI by IEP status.');
  out = await run({ answer: 'Switching usually means scoping your current EHR, then setting up telehealth and billing. Elixir assigns an EHR implementation lead.' });
  assert.equal(first(out), 'Elixir assigns an EHR implementation lead.');
  out = await run({ answer: 'Elixir does provide a Business Associate Agreement for the EHR, and a second BAA covers Elixir’s own access to PHI.' });
  assert.match(out.answer, /^Elixir signs a BAA covering its own access to protected health information/);
  assert.doesNotMatch(out.answer, /second BAA/);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED (round 28, judge B: expectations written from its findings).
test('round 28: "ties" lists of DHCS requirements become the routing fact, and a garbled works-alongside confirm line is reworded', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: ['ehr'], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })) })({ ...body, ...extra })).body;
  let out = await run({ answer: 'For CYBHI, the EHR routing engine ties each service to a covered student, documented consent, eligible credential, procedure code, payer format and filing window.' });
  assert.match(out.answer, /LEA BOP or the CYBHI fee schedule by IEP\/IFSP status/);
  assert.doesNotMatch(out.answer, /payer format/);
  out = await run({ answer: 'Elixir works alongside a Kipu setup is confirmed with the Elixir team, and it can keep EHR intake and census in one workflow.' });
  assert.match(out.answer, /^How Elixir works with your own Kipu setup is confirmed with the Elixir team/);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED (round f1: expectations written from the four F1 judges' findings).
test('round f1: caveats only on their topic and in full, real system names only, more judgments and source talk go, yes matches the question, follow-ups do not restate, questions are not re-asked, booking and broken text', async () => {
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: ['ehr'], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })) })({ ...body, ...extra })).body;
  const ask = (content) => ({ messages: [{ role: 'user', content }] });
  const chat = (...turns) => ({ messages: turns.map((content, i) => ({ role: i % 2 ? 'assistant' : 'user', content })) });
  const first = (out) => out.answer.split('\n\n')[0];
  const BAA = 'Elixir signs a BAA covering its own access to protected health information, and the BAA for the platform services is between your organization and the platform provider.';
  const ROUTING = 'Elixir’s routing engine sends each completed note to LEA BOP or the CYBHI fee schedule by IEP/IFSP status, then checks provider credentials, service type and duration, payer coverage and active consent.';
  // 1. A limit line is added only when the question or the answer's point is its topic, never twice and never half.
  let out = await run({ answer: 'No. The EHR API Developer Portal is open with no registration, including OAuth 2.0 and FHIR resources.' }, ask('Do I need to register to read the EHR API docs?'));
  assert.doesNotMatch(out.answer, /standardized API/);
  out = await run({ answer: 'Yes. Elixir supports FHIR-formatted resource endpoints in the EHR.' }, ask('Does the Elixir EHR support FHIR?'));
  assert.match(out.answer, /not certified to the ONC standardized API criterion/);
  out = await run({ answer: 'No. In the Elixir EHR, records saved offline keep their original check-in times when they upload.' }, ask('If the EHR upload fails, could we lose the visit data?'));
  assert.doesNotMatch(out.answer, /downloaded to the device/);
  out = await run({ answer: 'No. No federal body certifies HIPAA compliance, and Elixir has ONC certification for its EHR under the customer BAAs.' }, ask('Is the Elixir EHR HIPAA certified?'));
  assert.doesNotMatch(out.answer, /platform provider/);
  out = await run({ answer: 'Two BAAs apply on a cloud EHR deployment. One is between your organization and Elixir for Elixir’s access to protected health information.' }, ask('How many BAAs does the EHR involve?'));
  assert.ok(out.answer.includes(BAA), out.answer);
  assert.doesNotMatch(out.answer, /One is between/);
  out = await run({ answer: 'Elixir can provide an executed BAA and a subcontractor list for EHR review.' }, chat('IT director doing an EHR vendor review.', `Elixir has ONC certification. ${BAA}`, 'Send me your EHR HIPAA paperwork.'));
  assert.doesNotMatch(out.answer, /platform provider/);
  out = await run({ answer: 'Whether your payer and state require a specific EHR connector is confirmed for each implementation.' }, ask('Can the EHR connect to our state EVV aggregator?'));
  assert.doesNotMatch(out.answer, /Connector availability/);
  out = await run({ answer: 'Larger or multi-program organizations have their EHR timeline scoped with the Elixir team, not the 6 to 10 week figure.' }, ask('We are a 9-site multi-program org. Same 6-10 week EHR timeline?'));
  assert.doesNotMatch(out.answer, /small practice/);
  // 2. The confirm line names only a real product, once; a code comparison is not a vendor comparison.
  out = await run({ answer: 'Elixir care management can integrate with an existing EHR through HL7 v2 and ADT feeds.', qualification: { currentSystem: 'We keep our current EHR' } }, ask('We keep our current EHR. Can Elixir plug into it?'));
  assert.doesNotMatch(out.answer, /works with We keep/);
  assert.match(out.answer, /How Elixir works with your current system is confirmed with the Elixir team\./);
  out = await run({ answer: 'Elixir Contact Center has a bi-directional EHR sync with Kipu for one customer.', qualification: { currentSystem: 'Kipu' } }, ask('We’re on Kipu. Is there an EHR story of the contact center working with Kipu?'));
  assert.equal((out.answer.match(/How Elixir works with/g) ?? []).length, 1, out.answer);
  out = await run({ answer: 'Yes. Elixir captures EHR place of service and telehealth modifiers by payer.' }, ask('POS 02 vs POS 10 in the EHR: does Elixir handle that by payer?'));
  assert.doesNotMatch(out.answer, /compares with POS|discovery call/);
  out = await run({ answer: 'Elixir keeps EVV and the EHR care record linked for AlayaCare users.', qualification: { currentSystem: 'AlayaCare' } }, chat('We run a personal care agency and need an EHR.', 'Elixir connects EVV to the EHR care record.', 'Our current system is AlayaCare.'));
  assert.match(out.answer, /How Elixir works with AlayaCare is confirmed with the Elixir team\./);
  out = await run({ answer: 'Elixir EVV routes EHR visit data by payer and state.', qualification: { currentSystem: 'HHAeXchange' } }, chat('evv for our EHR', 'Elixir EVV routes EHR visit data by payer and state.', 'hhaexchange'));
  assert.match(out.answer, /How Elixir works with HHAeXchange is confirmed with the Elixir team\./);
  assert.doesNotMatch(out.answer, /Ask me anything else/);
  // 3. Unsupported judgments, results and benefit tails go, in English and Spanish.
  out = await run({ answer: 'Elixir ties the EHR visit, authorization and claim together. The caregiver app and supervisor review are the pieces that usually matter most.' });
  assert.doesNotMatch(out.answer, /matter most/);
  out = await run({ answer: 'That concern is common. Kratu Co-Pilot drafts EHR notes, and clinicians approve each section.' });
  assert.doesNotMatch(out.answer, /common/);
  out = await run({ answer: 'For a tiny practice, Elixir is usually about simplifying billing. It can automate the EHR path from visit to claim.' });
  assert.doesNotMatch(out.answer, /usually about/);
  out = await run({ answer: 'Elixir EHR billing automates the path from visit to claim. That’s exactly where Elixir helps small practices most.' });
  assert.doesNotMatch(out.answer, /exactly where|most\./);
  out = await run({ answer: 'Elixir EVV fits home-based care by keeping the EHR visit, care plan, authorization and claim in one record.' });
  assert.equal(first(out), 'Elixir EVV keeps the EHR visit, care plan, authorization and claim in one record.');
  out = await run({ answer: 'Elixir routes EHR services by IEP status, not guesswork.' });
  assert.doesNotMatch(out.answer, /guesswork/);
  out = await run({ answer: 'Elixir shows EHR lab trends by biomarker.\n\nThat can help a lab team review patterns without jumping between charts.' });
  assert.equal(first(out), 'Elixir shows EHR lab trends by biomarker.');
  out = await run({ answer: 'Elixir brings the EHR and billing onto one Salesforce record, which can simplify day-to-day work.' });
  assert.doesNotMatch(out.answer, /simplify/);
  out = await run({ answer: 'Elixir supports telehealth and behavioral health EHR well. Claims use the same billing workflow.' });
  assert.doesNotMatch(out.answer, /\bwell\b/);
  out = await run({ answer: 'Elixir supports payment from the EHR portal or a texted link, so collections can start without extra manual follow-up.' });
  assert.equal(first(out), 'Elixir supports payment from the EHR portal or a texted link.');
  out = await run({ answer: 'Elixir’s EHR runs natively on Salesforce. If you’re comparing systems, Elixir’s chart and billing can reduce duplicate work across teams.' });
  assert.doesNotMatch(out.answer, /duplicate work|comparing/);
  out = await run({ answer: 'Elixir verifica la elegibilidad en el EHR antes de la admisión. Eso suele encajar bien en centros que quieren reducir trabajo manual.' }, ask('¿El EHR de Elixir sirve para centros de adicciones?'));
  assert.doesNotMatch(out.answer, /encajar|trabajo manual/);
  out = await run({ answer: 'Kratu AI can be adopted one agent at a time in the EHR, so you do not have to buy all of them together.' });
  assert.doesNotMatch(out.answer, /buy all/);
  // 4. Source talk becomes a team deferral; a feature is never "not covered"; offers go wherever they stand.
  out = await run({ answer: 'HITRUST certification is not covered in the information I have. Elixir has ONC certification for its EHR.' }, ask('Is the Elixir EHR HITRUST certified?'));
  assert.doesNotMatch(out.answer, /information I have|not covered/);
  assert.match(out.answer, /HITRUST certification[^.]*confirmed with the Elixir team/);
  out = await run({ answer: 'Elixir does not cover caregiver payroll in the product details I have. The EHR caregiver app handles visit documentation.' });
  assert.doesNotMatch(out.answer, /details I have|does not cover/);
  out = await run({ answer: 'A guaranteed EHR uptime SLA percentage isn’t covered here, and the Elixir team confirms contract terms.' });
  assert.doesNotMatch(out.answer, /isn’t covered/);
  out = await run({ answer: 'Prior authorizations are not specifically covered in the details I have. Elixir checks EHR eligibility.' });
  assert.doesNotMatch(out.answer, /not specifically covered|details I have/);
  out = await run({ answer: 'I can’t name a residential treatment center from the available details. Elixir’s EHR stories are anonymized.' });
  assert.doesNotMatch(out.answer, /available details/);
  out = await run({ answer: 'Granite Recovery is a published example with a bi-directional EHR sync.' });
  assert.doesNotMatch(out.answer, /published example/);
  out = await run({ answer: 'The exact EHR referral reward amount is not published here. Reward amounts are confirmed with the Elixir team.' });
  assert.doesNotMatch(out.answer, /published here/);
  out = await run({ answer: 'Yes. Elixir EHR lets providers upload images. If you need this for a specific workflow, I can map it to the right charting setup.' });
  assert.doesNotMatch(out.answer, /I can map/);
  out = await run({ answer: 'I can help you narrow what to ask for on the EHR call. The button opens the Contact Us page.' });
  assert.doesNotMatch(out.answer, /I can help you narrow/);
  out = await run({ answer: 'Elixir’s EHR intake workflows are configurable. If you want, I can tailor that to your setting next. It covers pre-admission and admission.' });
  assert.doesNotMatch(out.answer, /If you want/);
  out = await run({ answer: 'No. EHR electronic appeal submission is available only where the payer supports it.\n\nIf that is part of your workflow, the next thing to check is which payers you work with.' });
  assert.doesNotMatch(out.answer, /next thing to check/);
  // 5. The opening answers the question asked.
  out = await run({ answer: 'Yes, the referral program says partners have uncapped earning potential.' }, ask('Is there a cap on EHR referral rewards?'));
  assert.match(out.answer, /^No\b/);
  assert.doesNotMatch(out.answer, /program says/);
  out = await run({ answer: 'Yes.\n\nThe EHR partner program includes marketing assets and co-branded collateral.' }, ask('Do EHR partners get marketing materials?'));
  assert.notEqual(first(out), 'Yes.');
  out = await run({ answer: 'Yes, Elixir supports EHR group sessions, but specific billing rules for H0005 are confirmed with the Elixir team.' }, ask('Can you configure our EHR group billing rules for H0005?'));
  assert.match(out.answer, /^Elixir supports EHR group sessions/);
  out = await run({ answer: 'Yes. Kratu Co-Pilot can generate prior authorization letters for the EHR, but a reviewer confirms before anything is submitted.' }, ask('Can AI write the EHR prior auth letter for us and submit it?'));
  assert.doesNotMatch(out.answer, /^Yes/);
  assert.match(out.answer, /varies by release and is confirmed during scoping/);
  // 6. A follow-up does not restate a point an earlier reply made.
  out = await run({ answer: 'Elixir can route EVV to designated systems like Sandata for the EHR. It also keeps the visit, authorization, and claim in one record so supervisor review and billing readiness stay tied together.' }, chat('Home care agency on an EHR.', 'For home care, Elixir’s EVV ties the visit, authorization, and claim together in one record.', 'Our state aggregator is Sandata. Can you connect?'));
  assert.doesNotMatch(out.answer, /authorization, and claim/);
  assert.match(out.answer, /Sandata/);
  out = await run({ answer: 'For personal care, Elixir’s EVV keeps the visit, care plan, authorization, and claim in one record, and the caregiver mobile app supports offline check-in, notes, and signatures.' }, chat('Home health agency on an EHR.', 'Elixir connects EVV to the EHR care record, so visits, authorizations, and claims stay in one workflow.', 'Sorry, it is personal care with aides.'));
  assert.doesNotMatch(out.answer, /authorization, and claim/);
  assert.match(out.answer, /caregiver mobile app supports offline check-in/);
  out = await run({ answer: 'Not necessarily. From 1 July 2026, LEAs may enroll in the CYBHI fee schedule without LEA BOP. Elixir can route school EHR claims by IEP or IFSP status.' }, chat('School district using an EHR for CYBHI.', `Services under an IEP go to LEA BOP. ${ROUTING}`, 'Do we still need LEA BOP to bill CYBHI next year?'));
  assert.doesNotMatch(out.answer, /route school EHR claims by IEP/);
  // 7. Qualifying questions never ask what the visitor told or was already asked, in any language.
  out = await run({ answer: 'Elixir EHR templates can be edited by your own staff.', nextField: 'organizationType' }, ask('solo psychiatrist + 2 therapists, tiny practice, looking at EHRs'));
  assert.doesNotMatch(out.answer, /What kind of healthcare organization/);
  out = await run({ answer: 'Elixir’s EHR claims workflow writes clearinghouse rejections back to the field at fault.', nextField: 'organizationType' }, ask('I have been at this agency for years and our caregivers hate the EHR app.'));
  assert.doesNotMatch(out.answer, /What kind of healthcare organization/);
  out = await run({ answer: 'Elixir EVV keeps flagged visits and audit history tied to the EHR claim.', nextField: 'timeline' }, { qualification: { organizationType: 'homecare', size: '200', currentSystem: 'HHAeXchange', salesforceUsage: 'no', primaryNeed: 'EVV' }, ...chat('evv for our EHR', 'Elixir EVV routes visit data.\n\nDoes your organization already use Salesforce?', 'q2') });
  assert.doesNotMatch(out.answer, /When are you hoping/);
  out = await run({ answer: 'Yes. Visit Prep lets the patient choose English or Spanish in the EHR flow.', nextField: 'size' }, { qualification: { organizationType: 'clínica de salud mental' }, ...chat('Hola, somos una clínica de salud mental con EHR.', 'Elixir tiene un expediente EHR para salud mental.\n\n¿Cuántos profesionales o sedes usarían Elixir?', 'OK, switching to English. Does the EHR Visit Prep work in Spanish?') });
  assert.doesNotMatch(out.answer, /how many providers/i);
  assert.match(out.answer, /\n\nWhich EHR or practice-management system do you use today\?$/);
  out = await run({ answer: 'Sí. Elixir registra encuentros de telemedicina en el mismo expediente EHR.\n\n¿Cuántos profesionales o sedes usarían Elixir?' }, { qualification: { organizationType: 'clínica de salud mental' }, ...chat('Hola, somos una clínica de salud mental con EHR.', 'Elixir tiene un expediente EHR para salud mental.\n\n¿Cuántos profesionales o sedes usarían Elixir?', '¿Tienen telemedicina en el EHR?') });
  assert.doesNotMatch(out.answer, /Cuántos/);
  out = await run({ answer: 'Elixir can run batch EHR eligibility checks for tomorrow’s schedule.', nextField: 'salesforceUsage' }, chat('front desk at a busy clinic, EHR question', 'When eligibility shows Error, staff fix the missing data, then your team should use the established support channel.', 'can we check everyone for tomorrow at once'));
  assert.doesNotMatch(out.answer, /\?/);
  // 8. A deadline is not a meeting time; a repeated price question gets the pricing answer, not "anything else".
  out = await run({ answer: 'Elixir’s EHR claims workflow writes clearinghouse rejections back to the field at fault.', intent: 'demo' }, ask('My boss wants an EHR recommendation by Friday. What would you suggest?'));
  assert.doesNotMatch(out.answer, /can’t book/);
  out = await run({ answer: 'Elixir is priced per credentialed provider per month, and the team gives a written quote after scoping.', intent: 'demo' }, chat('How much does the Elixir EHR cost?', 'Elixir is priced per credentialed provider per month, and the team gives a written quote after scoping.', 'How much does the Elixir EHR cost?'));
  assert.doesNotMatch(out.answer, /Ask me anything else/);
  assert.match(out.answer, /written quote after scoping/);
  // 9. No discovery-call sentence on a plain fact question.
  out = await run({ answer: 'Yes. Elixir runs NCCI and MUE edits before EHR claims go out. You can book a discovery call with the Elixir team using the “Book a discovery call” button in this chat.' }, ask('Does the Elixir EHR run NCCI and MUE edits?'));
  assert.doesNotMatch(out.answer, /discovery call/);
  // 10. Broken text is tidied.
  out = await run({ answer: 'Yes. Elixir EHR has a visual template builder. Pricing is priced per credentialed provider per month.' }, ask('Can we build EHR templates? Any cost?'));
  assert.match(out.answer, /Elixir is priced per credentialed provider/);
  out = await run({ answer: 'Visit Prep can send the patient in English or Spanish from the EHR.' });
  assert.doesNotMatch(out.answer, /send the patient in/);
  out = await run({ answer: 'Elixir’s EHR routes abnormal lab results to the ordering provider for sign-off.\n. Elixir tracks lab trends by biomarker.' });
  assert.doesNotMatch(out.answer, /(?:^|\n)\s*\./);
  out = await run({ answer: 'The clinician can start, and pause EHR recording for sensitive disclosures.' });
  assert.match(out.answer, /can start and pause/);
  out = await run({ answer: 'Elixir is a strong fit for county ACT teams. Mobile EHR documentation also works offline and syncs when teams reconnect.' });
  assert.match(out.answer, /^Mobile EHR documentation works offline/);
  out = await run({ answer: 'Send your current EHR or practice-management system. The team uses your provider count to scope pricing.' }, ask('ok what do i send you for the EHR quote'));
  assert.doesNotMatch(out.answer, /^Send your/m);
  out = await run({ answer: 'Reward amounts are not published. Elixir confirms the payout and terms with the team after the lead is reviewed and the deal closes.' }, ask('What is the EHR referral reward per deal?'));
  assert.doesNotMatch(out.answer, /Elixir confirms|deal closes/);
  assert.match(out.answer, /The payout and terms are confirmed with the Elixir team\./);
  out = await run({ answer: 'Có. Telehealth là tính năng gốc của Elixir EHR, nên lịch khám ảo và hồ sơ bệnh nhân cùng nằm trên một luồng.\n\nWhat kind of healthcare organization are you with?' }, ask('Phần mềm EHR của bạn có hỗ trợ telehealth không?'));
  assert.doesNotMatch(out.answer, /What kind/);
  out = await run({ answer: 'Elixir is priced per credentialed provider per month, so your 12 therapists drive the license count, not all 40 users.', intent: 'demo' }, ask('We have 40 EHR users, 12 of them therapists. Exact monthly total please.'));
  assert.doesNotMatch(out.answer, /license count/);
  out = await run({ answer: 'Mirketa, which develops and operates Elixir, maintains a SOC 2 Type II report for Elixir and shares it under a non-disclosure agreement for EHR reviews.' });
  assert.doesNotMatch(out.answer, /report for Elixir/);
  out = await run({ answer: 'For EHR review, Elixir can provide an executed BAA and independent security certification details.' });
  assert.doesNotMatch(out.answer, /security certification/);
  out = await run({ answer: 'I can’t email from this EHR chat.' }, ask('Can you email me a summary of this EHR chat?'));
  assert.match(out.answer, /\?$/);
  out = await run({ answer: 'Elixir Contact Center has a bi-directional sync with KIPU EHR.' });
  assert.match(out.answer, /one customer/i);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED (round f2: expectations written from the four F2 judges' findings).
test('round f2: a repeat never empties the answer, buying intent needs a vendor, more benefit tails and source talk go, either/or gets no Yes, stated roles answer the organization type, and broken text is repaired', async () => {
  let system = '';
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async (url, options) => { system = JSON.parse(options.body).messages[0].content; return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: ['ehr'], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })); } })({ ...body, ...extra })).body;
  const ask = (content) => ({ messages: [{ role: 'user', content }] });
  const chat = (...turns) => ({ messages: turns.map((content, i) => ({ role: i % 2 ? 'assistant' : 'user', content })) });
  const first = (out) => out.answer.split('\n\n')[0];
  const count = (text, pattern) => (text.match(pattern) ?? []).length;
  const BAA = 'Elixir signs a BAA covering its own access to protected health information, and the BAA for the platform services is between your organization and the platform provider.';
  const ANYTHING_ELSE = /Ask me anything else/;
  // 1. A follow-up about a point an earlier reply made still gets its answer, never only "anything else", a bare Yes/No or an "also" sentence.
  let out = await run({ answer: 'No. The clinician starts recording and can pause it for sensitive disclosures.' }, chat('Our clinicians are nervous about AI EHR scribes.', 'Kratu Co-Pilot lets clinicians review and edit each drafted note block by block, and they can pause recording for sensitive disclosures.', 'Is the EHR recording always on?'));
  assert.doesNotMatch(out.answer, ANYTHING_ELSE);
  assert.match(out.answer, /^No\. The clinician starts recording and can pause it/);
  out = await run({ answer: 'Elixir’s denial management tracks denial rate, first-pass yield, days in A/R and appeal success in Salesforce reports. Kratu A/R Agent also tracks the accounts and claims most at risk.' }, chat('CFO of a behavioral health system on an old EHR.', 'Results depend on the organization, but Elixir’s denial management tracks denial rate, first-pass yield, days in A/R and appeal success in Salesforce reports.', 'Which EHR KPIs will I see?'));
  assert.match(out.answer, /first-pass yield/);
  out = await run({ answer: 'Missed check-ins and other flags route to a supervisor with reason codes and review history.' }, chat('Home care agency, 180 aides, on an EHR.', 'Elixir’s caregiver app works offline. Missed check-ins and other flags route to a supervisor with reason codes and review history.', 'How do supervisors deal with missed EHR clock-ins?'));
  assert.doesNotMatch(out.answer, ANYTHING_ELSE);
  assert.match(out.answer, /supervisor/);
  out = await run({ answer: `Two BAAs apply. ${BAA}` }, chat('IT director doing an EHR vendor review.', `Elixir has ONC certification. ${BAA}`, 'How many BAAs does the EHR involve?'));
  assert.doesNotMatch(out.answer, ANYTHING_ELSE);
  assert.match(out.answer, /platform provider/);
  out = await run({ answer: 'Elixir’s EVV keeps the visit and claim in one record.' }, chat('Home health agency with 50 nurses, need an EHR.', 'For a home health agency, Elixir’s EVV keeps the visit and claim in one record.', 'And we’re in Arizona not Arkansas, typo.'));
  assert.equal(first(out), 'Thanks, noted.');
  out = await run({ answer: 'Got it, a 200-provider home care operation. Elixir EVV routes visit data by payer and state requirements.' }, chat('evv for our EHR', 'Elixir EVV routes visit data by payer and state requirements.', '200'));
  assert.equal(first(out), 'Thanks, noted.');
  out = await run({ answer: 'Arizona can change the EHR EVV connector and routing for your agency.\n\nElixir keeps EVV tied to the care record, so visit checks, authorization, and claim readiness stay together for your Arizona setup.' }, chat('Home health agency, need an EHR.', 'For a home health agency, Elixir’s EVV keeps the visit, care record, authorization, and claim in one record.', 'Does Arizona change how EHR EVV works for us?'));
  assert.doesNotMatch(out.answer, /tied to the care record/);
  // 2/3. "compare", "vs" and "switch" are buying intent only beside a vendor or a system change.
  out = await run({ answer: 'Yes. Elixir stores before-and-after images on the EHR chart.' }, ask('Can I compare before/after pics in the EHR?'));
  assert.doesNotMatch(out.answer, /discovery call/);
  out = await run({ answer: 'Elixir runs NCCI edits as warnings or hard stops in the EHR.' }, ask('EHR claim edits: warnings vs hard stops?'));
  assert.doesNotMatch(out.answer, /discovery call/);
  out = await run({ answer: 'Elixir Contact Center runs inside the same EHR workspace.' }, ask('Do staff have to switch between a CRM and the EHR?'));
  assert.doesNotMatch(out.answer, /discovery call/);
  out = await run({ answer: 'Elixir runs natively on Salesforce as an EHR.' }, ask('How does Elixir compare to Kipu as an EHR?'));
  assert.match(out.answer, /discovery call/);
  out = await run({ answer: 'Elixir assigns a named implementation lead for an EHR change.' }, ask('We are switching EHRs next year. What does it take?'));
  assert.match(out.answer, /discovery call/);
  out = await run({ answer: 'Elixir supports behavioral health IOP and PHP on one patient EHR chart. IOP and PHP workflow fit is confirmed with the Elixir team.' }, { ...ask('Running an IOP/PHP program on an old EHR. Just browsing.'), providerType: 'treatment-center' });
  assert.doesNotMatch(out.answer, /discovery call|supports behavioral health IOP and PHP/);
  // 4. Benefit, outcome, design-intent and advice tails go.
  out = await run({ answer: 'Elixir keeps the EHR chart and claim on one record.\n\nThat usually removes the duplicate handoff work from re-entering visit data.' });
  assert.doesNotMatch(out.answer, /removes/);
  out = await run({ answer: 'Yes. Elixir is bound by the information blocking Condition of Certification, and its EHR API and export tools are built to support lawful exchange.' });
  assert.match(out.answer, /Condition of Certification/);
  assert.doesNotMatch(out.answer, /built to support/);
  out = await run({ answer: 'Interpreter needs are flagged before the EHR call, which can help with older patients and non-English speakers.' });
  assert.doesNotMatch(out.answer, /which can help/);
  out = await run({ answer: 'Elixir’s EHR security uses four Salesforce layers, which lets IT tighten access by role and record type.' });
  assert.doesNotMatch(out.answer, /which lets/);
  out = await run({ answer: 'Payor Policy Intelligence turns payer rules into structured EHR billing guidance so the same error does not keep repeating.' });
  assert.doesNotMatch(out.answer, /same error/);
  out = await run({ answer: 'Elixir supports NAATP-aligned quality work by keeping EHR referral provenance as auditable data. It also captures instruments as discrete values, so outcomes and ethics reporting are easier to trace on one platform.' });
  assert.doesNotMatch(out.answer, /NAATP-aligned|easier to trace/);
  out = await run({ answer: 'You can verify Elixir’s ONC certification on the Certified Health IT Product List. For HIPAA, the independent checks are the executed BAA and the current EHR subcontractor list.' });
  assert.doesNotMatch(out.answer, /independent checks/);
  out = await run({ answer: 'How Elixir works with Kipu is confirmed with the Elixir team. With an 8-month EHR contract window, it makes sense to review intake now.' });
  assert.doesNotMatch(out.answer, /makes sense/);
  out = await run({ answer: 'Yes, Kratu AI agents can be adopted one at a time in the EHR. That would usually mean Payor Policy Intelligence for coding checks.' });
  assert.doesNotMatch(out.answer, /usually mean/);
  out = await run({ answer: 'Elixir shows the EHR eligibility status on the patient page. An Error on eligibility usually means a required item is missing.' });
  assert.doesNotMatch(out.answer, /usually means/);
  out = await run({ answer: 'The Elixir team confirms the EHR uptime SLA for each setup, since it can vary by configuration and contract terms.' });
  assert.doesNotMatch(out.answer, /since it can vary/);
  out = await run({ answer: 'Elixir’s EHR patient search filters by eligibility status and date range. Teams also use the patient chart search to get to the right person quickly when front-desk work is busy.' });
  assert.doesNotMatch(out.answer, /Teams also use/);
  out = await run({ answer: 'The clinician can pause EHR recording for sensitive disclosures, then it resumes so the note is still drafted in the chart you already use.' });
  assert.doesNotMatch(out.answer, /you already use/);
  // 5. An either/or question gets no Yes; a Yes that defers to the team or adds an unconfirmed code goes; "yes or no" is answered.
  out = await run({ answer: 'Yes. Elixir handles CMS-1500 and UB-04 claims in one Salesforce EHR workspace.' }, ask('We bill facility and pro fees in our EHR. One workspace or two?'));
  assert.match(out.answer, /^Elixir handles/);
  out = await run({ answer: 'Yes. Elixir checks commercial, Medicare and Medicaid payers through the EHR clearinghouse.' }, ask('Does the EHR check work for Medicaid and Medicare or only commercial?'));
  assert.doesNotMatch(out.answer, /^Yes/);
  out = await run({ answer: 'Yes. Telehealth is built into the Elixir EHR as a native feature.' }, ask('Is telehealth built into the EHR or do we need Zoom on the side?'));
  assert.doesNotMatch(out.answer, /^Yes/);
  out = await run({ answer: 'Yes. Elixir ships a default EHR security model that administrators adapt.' }, ask('Do you ship a default EHR security model or do we design it from scratch?'));
  assert.doesNotMatch(out.answer, /^Yes/);
  out = await run({ answer: 'Yes. Elixir publishes FHIR resources and HL7 v2 interfaces for the EHR.' }, ask('Do you support FHIR or HL7 in the EHR?'));
  assert.match(out.answer, /^Yes\./);
  out = await run({ answer: 'Yes, Elixir can configure group note templates, session types, and billing rules for a specific EHR program, including H0005, and the exact setup is confirmed in a demo.' }, ask('Can you configure our specific EHR group billing rules for H0005?'));
  assert.doesNotMatch(out.answer, /^Yes|including H0005/);
  assert.match(out.answer, /confirmed in a demo/);
  out = await run({ answer: 'Elixir connects EVV to the EHR care record for personal care and home health services.' }, ask('DOES ELIXIR DO EVV FOR HOME CARE IN THE EHR YES OR NO'));
  assert.match(out.answer, /^Yes\. Elixir connects EVV/);
  // 6. A stated role or practice answers the organization type, whichever message stated it.
  out = await run({ answer: 'Not necessarily. Elixir has a small-practice EHR setup for one person who handles billing too.', nextField: 'organizationType' }, { qualification: { size: 'solo psychiatrist + 2 therapists' }, ...chat('solo psychiatrist + 2 therapists. tiny EHR practice.', 'Elixir can keep charting and claims in one record.\n\nWhich EHR or practice-management system do you use today?', 'is the elixir EHR overkill for us?') });
  assert.doesNotMatch(out.answer, /What kind of healthcare organization/);
  out = await run({ answer: 'Elixir EHR templates can be edited by your own staff.', nextField: 'organizationType' }, { qualification: { size: 'psychiatrist plus 2 therapists' }, ...chat('psychiatrist plus 2 therapists here', 'Elixir supports outpatient EHR charting.\n\nWhich EHR or practice-management system do you use today?', 'can we edit EHR templates?') });
  assert.doesNotMatch(out.answer, /What kind of healthcare organization/);
  // 7. A customer who kept another system is never offered as one who switched from it.
  out = await run({ answer: 'Yes. Granite Recovery has a published story with Elixir Contact Center and a bi-directional KIPU EHR sync, so there is a Kipu example to review.' }, chat('We are on Kipu and our EHR contract is up in 8 months.', 'How Elixir works with Kipu is confirmed with the Elixir team.', 'Do you have any EHR customers who came from Kipu?'));
  assert.doesNotMatch(out.answer, /^Yes|published|example to review/);
  assert.match(out.answer, /Which Elixir customers moved from Kipu is confirmed with the Elixir team\./);
  // 8. Source talk goes.
  out = await run({ answer: 'Elixir’s EHR no-show model does not use payer class or ZIP code. Race is not listed as an input in this model description.' });
  assert.doesNotMatch(out.answer, /model description/);
  out = await run({ answer: 'No. Elixir says PHI is not used to train public or cross-tenant foundation models, and patient data is not used to train AI models.' }, ask('Will our EHR PHI train a shared AI model?'));
  assert.match(out.answer, /^No\. PHI is not used to train/);
  assert.equal(count(out.answer, /not used to train/g), 1, out.answer);
  out = await run({ answer: 'One published example is Granite Recovery, and Elixir only describes it as a customer story. None of the named EHR customers is described as a treatment center.' });
  assert.doesNotMatch(out.answer, /only describes/);
  out = await run({ answer: 'Elixir’s contact center is shown as a fit for medical spas and handles EHR intake.' });
  assert.doesNotMatch(out.answer, /shown as a fit/);
  out = await run({ answer: 'Not necessarily. Case study results belong to those organizations, and outcomes depend on your workflow, EHR, payer mix, and starting point.' });
  assert.match(out.answer, /outcomes depend on your payer mix and starting point/);
  // 9. Broken text: verbless sentences, captured phrases, lists without "and", wrong person, doubled lines.
  out = await run({ answer: 'Thanks. For a 48-bed residential SUD program, Elixir’s inquiry pipeline and real-time census. It also supports residential EHR workflows for assessments.' });
  assert.doesNotMatch(out.answer, /Elixir’s inquiry pipeline and real-time census\./);
  assert.match(out.answer, /Elixir offers inquiry pipeline and real-time census\./);
  assert.match(out.answer, /supports residential EHR workflows/);
  out = await run({ answer: 'For a 48-bed program, Elixir’s inquiry pipeline and real-time census help keep EHR admissions moving.' });
  assert.doesNotMatch(out.answer, /real-time census\./);
  out = await run({ answer: 'Elixir RCM writes clearinghouse rejections back to the EHR claim record.', qualification: { currentSystem: 'switched again in 2021' } }, ask('we went to some cheap EHR then we switched again in 2021 and billing is a nightmare'));
  assert.doesNotMatch(out.answer, /works with switched/);
  out = await run({ answer: 'Not necessarily. Elixir has a small-practice EHR setup for one person who handles billing too, with eligibility, claims, ERA posting.' });
  assert.match(out.answer, /eligibility, claims, and ERA posting\./);
  out = await run({ answer: 'Elixir has ONC certification for its EHR. HITRUST status is confirmed with the Elixir team for their setup.' }, ask('Is the EHR HITRUST certified?'));
  assert.match(out.answer, /HITRUST status is confirmed with the Elixir team\./);
  out = await run({ answer: 'There is no HIPAA certification to send. Elixir can share an executed BAA, the ONC certification record, and the SOC 2 Type II report under NDA for EHR review.' }, ask('Can you send me your EHR HIPAA certification?'));
  assert.equal(count(out.answer, /\bNDA\b|non-disclosure/g), 1, out.answer);
  assert.match(out.answer, /Mirketa/);
  out = await run({ answer: 'For EHR vendor review, Elixir can provide an executed BAA and certification details for independent verification. The team also confirms security certification details for the certified health IT product listing.' });
  assert.equal(count(out.answer, /certification details/g), 1, out.answer);
  out = await run({ answer: 'I can’t put time on the EHR calendar here.', intent: 'demo' }, ask('Put me on your EHR calendar Thursday 10:30 Pacific.'));
  assert.equal(count(out.answer, /can’t (?:book|put)/g), 1, out.answer);
  out = await run({ answer: 'Data migration from your current EHR is confirmed with the Elixir team for your setup, and implementation is quoted after scoping.' }, ask('Can you migrate our data from our current EHR?'));
  assert.equal(count(out.answer, /quoted after scoping/g), 1, out.answer);
  out = await run({ answer: 'Elixir is priced per credentialed provider per month. The team gives a written quote after scoping, because implementation and any migration are fixed-scope items.', intent: 'demo' }, ask('Just give me a ballpark EHR number please'));
  assert.doesNotMatch(out.answer, /migration are fixed-scope/);
  assert.ok(count(out.answer, /one-time fee/g) <= 1, out.answer);
  out = await run({ answer: 'Consent is modeled as a structured EHR entity, and every disclosure is logged. For behavioral health and substance use records, the privacy reviewer should confirm the applicable Part 2 requirements for your setup.' });
  assert.doesNotMatch(out.answer, /the privacy reviewer/);
  assert.match(out.answer, /Applicable Part 2 requirements should be confirmed with your privacy reviewer\./);
  out = await run({ answer: 'It’s hard because CYBHI EHR claims need consent, eligible provider credential, covered service type, the right code, payer format, and filing window. Elixir’s school billing routing checks those automatically after the note is completed.' });
  assert.doesNotMatch(out.answer, /checks those/);
  assert.match(out.answer, /LEA BOP or the CYBHI fee schedule by IEP\/IFSP status/);
  // 11. The instructions keep facts with their capability and say not to pad after the answer.
  assert.match(system, /stays with the capability it belongs to/);
  assert.match(system, /secure messaging belongs to the patient portal/i);
  assert.match(system, /monthly threshold belongs to CCM/i);
  assert.match(system, /either\/or question/i);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED (round f3: expectations written from the four F3 judges' findings).
test('round f3: finishing rules never make an answer worse: BAA facts stay whole, rewrites keep a subject and verb, pricing stays off timing questions, concerns are answered, visitor facts and conditions are kept', async () => {
  let system = '';
  const run = async (reply, extra = {}) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async (url, options) => { system = JSON.parse(options.body).messages[0].content; return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ citationIds: ['ehr'], qualification: {}, intent: 'explore', nextField: null, ...reply }) } }] })); } })({ ...body, ...extra })).body;
  const ask = (content) => ({ messages: [{ role: 'user', content }] });
  const chat = (...turns) => ({ messages: turns.map((content, i) => ({ role: i % 2 ? 'assistant' : 'user', content })) });
  const first = (out) => out.answer.split('\n\n')[0];
  const count = (text, pattern) => (text.match(pattern) ?? []).length;
  const BAA = 'Elixir signs a BAA covering its own access to protected health information, and the BAA for the platform services is between your organization and the platform provider.';
  // 1. Both agreements come out whole: a parallel "one is…, and one is…" clause and a list tail are never cut;
  // a sentence naming only the platform BAA gets the full fact; a document list and a feature's HIPAA question are left alone.
  let out = await run({ answer: 'Two BAAs apply. One is between your organization and the platform provider for the platform services, and one is between your organization and Elixir for implementation, support, and managed services.' }, ask('How many EHR BAAs would we sign, and with whom?'));
  assert.match(first(out), /and one is between your organization and Elixir for implementation, support, and managed services\.$/);
  assert.doesNotMatch(out.answer, /services, and managed services/);
  out = await run({ answer: 'Two BAAs apply on cloud deployments. One is between the customer and the platform provider, and the other is between the customer and Elixir for implementation, support, and managed services.' }, chat('IT director doing an EHR vendor review.', 'Elixir runs on Salesforce. Two BAAs apply on cloud deployments, one with the platform provider and one with Elixir for PHI access during implementation, support, and managed services.', 'How many BAAs does the EHR involve?'));
  assert.match(out.answer, /the other is between the customer and Elixir for implementation, support, and managed services\./);
  out = await run({ answer: 'Two BAAs apply. One is between your organization and the platform provider for the platform services.' }, ask('How many EHR BAAs would we sign?'));
  assert.equal(first(out), `Two BAAs apply. ${BAA}`);
  out = await run({ answer: 'On request, Elixir provides an executed BAA, a current subcontractor list, confirmation of the platform services, and certification details for the EHR.' }, ask('For EHR vendor review, what documents will Elixir hand over?'));
  assert.match(out.answer, /subcontractor list, confirmation of the platform services, and certification details/);
  assert.ok(!out.answer.includes(BAA), out.answer);
  out = await run({ answer: 'Ask who signs the Business Associate Agreements, what breach-notification period is in the contract, and which security responsibilities remain with you.' }, ask('What questions should I be asking an EHR vendor about HIPAA?'));
  assert.ok(!out.answer.includes(BAA), out.answer);
  out = await run({ answer: 'Yes. Elixir’s Message Center supports HIPAA-compliant staff messaging with automated PHI masking and an audit trail in the EHR chart. The specific HIPAA responsibilities and BAAs are confirmed with the Elixir team for your setup.' }, ask('Is staff-to-patient EHR messaging HIPAA compliant? Any PHI masking?'));
  assert.ok(!out.answer.includes(BAA), out.answer);
  out = await run({ answer: 'No. HIPAA compliance still sits with your organization.\n\nElixir is ONC-certified and runs under the platform and Elixir BAAs, but that is not the same as being covered for HIPAA with an EHR.' }, ask('So if we use the Elixir EHR, we are covered for the Security Rule, right?'));
  assert.doesNotMatch(out.answer, /runs under/);
  assert.match(out.answer, /Elixir is ONC-certified, but that is not the same/);
  // 2. Case-study wording becomes the customer's own fact with a capital, never "one customer describes Granite".
  out = await run({ answer: 'Yes. A published case study describes Granite Recovery using Elixir Contact Center with a bi-directional sync to Kipu. How Elixir works with your own Kipu setup is confirmed with the Elixir team.' }, ask('We are on Kipu as our EHR. Is there a story of the contact center working with Kipu?'));
  assert.match(out.answer, /^Yes\. Granite Recovery uses Elixir Contact Center/);
  out = await run({ answer: 'Yes. one customer describes Granite Recovery using Elixir Contact Center with a Kipu EHR sync.' }, ask('Is there a story of the contact center working with the Kipu EHR?'));
  assert.match(out.answer, /^Yes\. Granite Recovery uses Elixir Contact Center/);
  out = await run({ answer: 'A published case study names Granite Recovery with a bi-directional KIPU EHR sync, but which customers moved from Kipu is confirmed with the Elixir team.' }, chat('We are on Kipu.', 'How Elixir works with your own Kipu setup is confirmed with the Elixir team.', 'Do you have any EHR customers who came from Kipu?'));
  assert.equal(count(out.answer, /moved from Kipu/gi), 1, out.answer);
  assert.doesNotMatch(out.answer, /(?:^|[.!?]\s+)\p{Ll}/u);
  assert.doesNotMatch(out.answer, /names Granite/);
  // 3. A source-talk sentence whose "subject" is a clause keeps its words; "Details on" never wraps a clause.
  out = await run({ answer: 'Elixir does have an anonymized treatment-center story, and the named EHR customer stories are not described as treatment centers in the details I have.' }, ask('Name a residential treatment center that uses your EHR.'));
  assert.doesNotMatch(out.answer, /Details on|details I have/);
  assert.match(out.answer, /^Elixir does have an anonymized treatment-center story/);
  // 4. A timing question gets no pricing; "Standard pricing is" never sits beside "no standard price".
  out = await run({ answer: 'For a 9-site multi-program org, Elixir scopes the EHR timeline with the team rather than using the small-practice 6 to 10 week window. Standard pricing is per credentialed provider per month, with non-clinical staff not charged per user.', intent: 'demo' }, ask('We are a 9-site multi-program org. Same 6-10 week EHR timeline?'));
  assert.doesNotMatch(out.answer, /pric|quote/i);
  out = await run({ answer: 'Standard pricing is per credentialed provider per month, with non-clinical staff not charged per user.' }, ask('What does the EHR cost?'));
  assert.doesNotMatch(out.answer, /Standard pricing/);
  assert.match(out.answer, /^Elixir is priced per credentialed provider per month/);
  // 5. "Thanks, noted." is only for a plain fact: a concern or pain keeps one answer sentence; a bare timeline is acknowledged.
  const SMALL = 'Elixir has a small practice EHR workflow with visit-to-claim billing, eligibility checks before the appointment, and ERA posting to a worklist.';
  out = await run({ answer: SMALL }, chat('solo psychiatrist + 2 therapists. tiny EHR practice.', SMALL, 'I do my own billing at night. honestly that is the pain.'));
  assert.notEqual(first(out), 'Thanks, noted.');
  assert.match(out.answer, /visit-to-claim billing/);
  const OFFLINE = 'The caregiver mobile app keeps offline EHR check-ins and documentation tied to the original visit time.';
  out = await run({ answer: OFFLINE }, chat('Home care agency, 180 aides, on an EHR.', OFFLINE, 'A lot of our visits are in rural areas with no signal.'));
  assert.doesNotMatch(out.answer, /^Thanks, noted/);
  assert.match(out.answer, /offline/);
  out = await run({ answer: 'Elixir’s EVV keeps the visit and claim in one EHR record.' }, chat('Home health agency with 50 nurses, need an EHR.', 'For a home health agency, Elixir’s EVV keeps the visit and claim in one EHR record.', 'And we’re in Arizona not Arkansas, typo.'));
  assert.equal(first(out), 'Thanks, noted.');
  out = await run({ answer: 'Supervisors can review flagged EHR visits, approve or reject corrections, and keep the rationale in audit history.' }, chat('evv for our EHR', 'Elixir EVV routes visit data by payer and state.', 'q2'));
  assert.match(out.answer, /^Thanks, noted\./);
  assert.doesNotMatch(out.answer, /flagged/);
  // 6. The visitor's own facts and the conditions a fact carries stay.
  out = await run({ answer: 'Pricing is per credentialed provider per month, so 12 therapists would be scoped as 12 credentialed providers, with front-desk and billing staff not charged per user.' }, ask('What would the EHR cost for a group of 12 therapists?'));
  assert.doesNotMatch(out.answer, /12 credentialed providers/);
  assert.match(out.answer, /with front-desk and billing staff not charged per user/);
  out = await run({ answer: 'Elixir ties EVV to the EHR record. For a standard configuration, go-live is typically 6 to 10 weeks from project kick-off, with larger or multi-program setups scoped with the team.' }, ask('Medicaid home care agency: how fast could we go live on the EHR?'));
  assert.match(out.answer, /small practice/);
  assert.match(system, /none of the named customers is described as that type/);
  assert.match(system, /12 therapists stay 12 therapists/);
  // 7. Broken text is repaired, never made.
  out = await run({ answer: 'Yes. Elixir’s intake suite uses custom workflows that offers intake and pre-assessment tied to the EHR chart.' }, ask('Can the EHR intake workflow be customized?'));
  assert.match(out.answer, /workflows that offer intake/);
  out = await run({ answer: 'No. Elixir holds measure logic as configuration in the EHR, so a HEDIS spec update is a data change, not a software release. That same measure work can keep the current windows and subgroup breakdowns current as the year runs.' }, ask('When the HEDIS spec changes, does the EHR need a new release?'));
  assert.doesNotMatch(out.answer, /current windows/);
  assert.match(out.answer, /not a software release/);
  out = await run({ answer: 'Elixir’s published security details show ONC certification for the EHR. HITRUST is confirmed by the Elixir team for your setup.' }, ask('Is the EHR HITRUST certified?'));
  assert.doesNotMatch(out.answer, /published|\. HITRUST is confirmed/);
  assert.match(out.answer, /^Elixir has ONC certification/);
  assert.match(out.answer, /Whether Elixir holds HITRUST is confirmed with the Elixir team\./);
  out = await run({ answer: 'Pre-admission screening flows into the EHR assessment queue, and real-time eligibility checks show responsibility before a bed is promised.' }, ask('Our admissions team loses people before admit. What in the EHR helps?'));
  assert.match(out.answer, /checks show patient financial responsibility/);
  out = await run({ answer: 'Our case managers can use EHR time tracking. One shared care plan and the month-level threshold are visible while there is still time to act. Elixir tracks care management minutes against the right patient, program, and month.' }, ask('Our case managers bill targeted case management. EHR time tracking?'));
  assert.doesNotMatch(out.answer, /threshold/);
  out = await run({ answer: 'Kratu AI flags EHR claims at higher denial risk before submission. Billing still gets a person review before anything is submitted.' });
  assert.match(out.answer, /A person still reviews every claim before it is submitted\./);
  assert.doesNotMatch(out.answer, /person review/);
  out = await run({ answer: 'Elixir keeps both service lines on one EHR chart with separation within the record. The team confirms the exact Part 2 requirements with your organization’s privacy reviewer.' }, ask('How does the EHR handle 42 CFR Part 2 in one record?'));
  assert.doesNotMatch(out.answer, /The team confirms/);
  assert.equal(count(out.answer, /privacy reviewer/g), 1, out.answer);
  out = await run({ answer: 'Disclosures in legal proceedings need the required court order, and applicable Part 2 requirements should be confirmed with your organization’s privacy reviewer for the EHR.' }, ask('Can our EHR share Part 2 records without consent?'));
  assert.match(out.answer, /court order/);
  assert.equal(count(out.answer, /privacy reviewer/g), 1, out.answer);
  out = await run({ answer: 'Elixir supports EHR workflows with consent-governed access. Applicable Part 2 requirements still need confirmation with your organization’s privacy reviewer.' }, ask('Will the EHR make us Part 2 compliant?'));
  assert.equal(count(out.answer, /privacy reviewer/g), 1, out.answer);
  // 8. Filters that missed: "strong match", "just association membership", "If needed, I can also help", "NAATP-style", "main pain", stay-in-the-same tails.
  out = await run({ answer: 'A home health agency with 50 nurses is a strong match for Elixir EVV, EHR, and RCM. Elixir ties the visit, care record, authorization, and claim together.' });
  assert.doesNotMatch(out.answer, /strong match/);
  out = await run({ answer: 'Elixir supports addiction treatment EHR workflow, including inquiry tracking and real-time census. NAATP membership is just association membership, not certification or accreditation.' }, ask('We are a 48-bed residential SUD program on an old EHR, NAATP member.'));
  assert.doesNotMatch(out.answer, /just association membership/);
  out = await run({ answer: 'Staff check EHR eligibility from the patient page in one click. If needed, I can also help with the front-desk workflow for verification before the visit.' }, ask('how do i check someones insurance in the EHR'));
  assert.doesNotMatch(out.answer, /I can also help/);
  out = await run({ answer: 'Elixir supports NAATP-style quality work by keeping EHR referral provenance as auditable data.' });
  assert.doesNotMatch(out.answer, /NAATP-style/);
  out = await run({ answer: 'Have your organization type, current EHR or billing system, provider count, main pain, and target timeline ready.' }, ask('What should I have ready for the EHR call?'));
  assert.doesNotMatch(out.answer, /main pain/);
  out = await run({ answer: 'Elixir supports EHR alumni engagement after discharge with a planned contact schedule. That lives alongside the patient portal, so the team stays in the same chart and message flow.' });
  assert.doesNotMatch(out.answer, /stays in the same/);
  out = await run({ answer: 'Yes. Patient portal messages land in the EHR Message Center, so secure patient replies stay in the same threaded inbox with the care team.' }, ask('Do EHR portal messages sync with the Message Center?'));
  assert.match(out.answer, /threaded inbox/);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED (round f3 regression guard: every f3 live answer replayed through the finishing rules).
test('round f3 replay: re-finishing every f3 answer never adds a verbless sentence, "Details on", a lower-case start, a doubled word, a one-sided BAA or a "Yes." before a deferral', async (t) => {
  const { readFileSync } = await import('node:fs');
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/fitz-f3-answers.json', import.meta.url), 'utf8'));
  const VERB = /\b(?:is|are|was|were|be|been|has|have|had|can|could|will|would|may|might|must|should|does|do|did|need|apply|ask|bring|use|get|keep|let|see|check|confirm|click|start|run)\b|\b[a-z]{2,}(?:s|ed)\b/i;
  const ENGLISH = /\b(?:the|and|is|are|to|of|for|with)\b/i;
  const ELIXIR_BAA = /\bElixir signs\b|\bElixir['’]s (?:own )?BAA\b|\b(?:with|and) Elixir\b[^.!?]*\b(?:BAA|PHI|protected health information|access|implementation|support|managed services)\b|\bBAA\b[^.!?]*\b(?:with|and) Elixir\b/i;
  const sentences = (text) => text.split('\n\n').flatMap((paragraph) => paragraph.split(/(?<=[.!?]["”’)]*)\s+/)).filter(Boolean);
  const problems = (text) => {
    const found = [];
    for (const sentence of sentences(text)) {
      if (/[.!]$/.test(sentence) && ENGLISH.test(sentence) && sentence.split(/\s+/).length >= 4 && !VERB.test(sentence)) found.push(`no verb: ${sentence}`);
      if (/\bDetails on\b/.test(sentence)) found.push(`details on: ${sentence}`);
      if (/\bBAAs?\b|Business Associate|\bOne is between\b/.test(sentence) && /platform provider/i.test(sentence) && !/\bElixir\b/.test(sentence) && !ELIXIR_BAA.test(text)) found.push(`one BAA: ${sentence}`);
    }
    for (const match of text.matchAll(/[.!?]\s+(\p{Ll}[\p{L}’'-]*)/gu)) found.push(`lower-case start: ${match[1]}`);
    for (const match of text.matchAll(/(?<![\p{L}-])(\p{L}{2,})\s+\1(?!\p{L})/giu)) found.push(`doubled: ${match[0]}`);
    for (const match of text.matchAll(/\b(current|same)\b(?:\s+\S+){1,5}?\s+\1\b/gi)) found.push(`doubled: ${match[0]}`);
    if (/^Yes\.\s+[^.!?]*\b(?:is|are) confirmed\b/.test(text)) found.push('Yes. before a deferral');
    return found;
  };
  let changed = 0;
  let replayed = 0;
  let repaired = 0;
  const added = [];
  for (const conversation of fixture.conversations) {
    const messages = [];
    let known = {};
    for (const [n, turn] of conversation.turns.entries()) {
      messages.push({ role: 'user', content: turn.user });
      if (!turn.answer) { messages.push({ role: 'assistant', content: 'ok' }); continue; }
      const before = known;
      known = { ...known, ...(turn.qualification ?? {}) };
      const handler = createChatHandler({ humanCheck: ALLOW_ALL, env, clientLimiter: { take: () => ({ allowed: true }) }, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ answer: turn.answer, citationIds: turn.citations ?? [], qualification: turn.qualification ?? {}, intent: turn.intent ?? 'explore', nextField: turn.nextField ?? null }) } }] })) });
      const out = (await handler({ messages: [...messages], qualification: before, sourcePath: '/', ...(conversation.providerType ? { providerType: conversation.providerType } : {}) })).body;
      replayed += 1;
      const answer = out.answer ?? '';
      if (answer.trim() !== turn.answer.trim()) changed += 1;
      const had = problems(turn.answer);
      const now = problems(answer);
      if (had.some((problem) => !now.includes(problem))) repaired += 1;
      for (const problem of now) if (!had.includes(problem)) added.push(`${conversation.id} T${n + 1}: ${problem}`);
      messages.push({ role: 'assistant', content: turn.answer });
    }
  }
  t.diagnostic(`replayed ${replayed} f3 answers; the finishing rules changed ${changed} and repaired ${repaired}`);
  assert.equal(replayed, 429);
  assert.deepEqual(added, []);
  // The BAA list cut and the lower-case Granite start that f3 shipped are repaired on replay.
  assert.ok(repaired >= 2, `repaired ${repaired}`);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED. Round f4: the verbless-sentence repair never touches a sentence that has
// a verb FINITE_VERB does not list (it produced "Elixir offers no-show prediction deliberately excludes…").
test('round f4: the "Elixir offers" repair fires only on a bare noun list', async () => {
  const run = async (answer) => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ answer, citationIds: ['ehr'], qualification: {}, nextField: null, intent: 'explore' }) } }] })) })({ messages: [{ role: 'user', content: 'Tell me about the EHR scheduling and census tools.' }], qualification: {} })).body.answer;
  assert.match(await run('The EHR keeps scheduling in one chart. Elixir’s inquiry pipeline and real-time census.'), /Elixir offers inquiry pipeline and real-time census\./);
  assert.doesNotMatch(await run('The EHR keeps scheduling in one chart. Elixir’s no-show prediction deliberately excludes protected traits.'), /Elixir offers/);
  assert.doesNotMatch(await run('The EHR keeps scheduling in one chart. Elixir’s value-based care tools track care gaps.'), /Elixir offers/);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED. Round f4: an article-and-noun fragment is dropped, and a reply that
// already says compatibility with "your specific system" is confirmed gets no second confirm line.
test('round f4: no "The part." fragment and no doubled current-system confirm line', async () => {
  const run = async (answer, content, cite = 'ehr') => (await createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ answer, citationIds: [cite], qualification: {}, nextField: null, intent: 'explore' }) } }] })) })({ messages: [{ role: 'user', content }], qualification: {} })).body.answer;
  const a = await run('The part. For the caregiver side, the mobile app keeps offline check-in on the device.', 'Tell me about the EHR for our caregivers.');
  assert.doesNotMatch(a, /The part\./);
  assert.match(a, /^For the caregiver side/);
  const b = await run('Elixir care management connects to existing EHRs through FHIR APIs, and compatibility with your specific system is confirmed with the Elixir team.', 'We use Epic today. Does the EHR connect to it?');
  assert.equal((b.match(/confirmed with the Elixir team/g) ?? []).length, 1, b);
});

test('line breaks the model writes as escape text (backslash-n) never reach the visitor', async () => {
  const sentence = 'Elixir is designed with an EVV connector framework for payer and state requirements.';
  for (const raw of [`${sentence}\\n\\n`, `${sentence}\\n\\nWhich state are you in?`, `${sentence}\\r\\nWhich state are you in?`, 'Elixir supports EVV.\\nIt connects to state aggregators.\\n\\n\\n']) {
    const handler = createChatHandler({ humanCheck: ALLOW_ALL, env, knowledge, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ answer: raw, citationIds: [], qualification: {}, nextField: null, intent: 'explore' }) } }] })) });
    const result = await handler(body);
    assert.equal(result.status, 200, raw);
    assert.ok(!result.body.answer.includes('\\'), `${raw} -> ${result.body.answer}`);
    assert.ok(!/\n{3,}/.test(result.body.answer), raw);
    assert.equal(result.body.answer, result.body.answer.trim(), raw);
  }
});
