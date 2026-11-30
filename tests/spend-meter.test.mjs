// AGENT-GENERATED — ORACLE REVIEW NEEDED
// The test-spend meter route (scripts/spend-meter.mjs): Azure calls go only to the spend proxy with its token,
// fail closed without it, and Groq calls pass through.
import test from 'node:test';
import assert from 'node:assert/strict';
import { meteredFetch, testAzureEnv, assertSpendAllowsRun, TEST_DEPLOYMENT } from '../scripts/spend-meter.mjs';

function withEnv(values, fn) {
  const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  for (const [key, value] of Object.entries(values)) if (value === undefined) delete process.env[key];
  return Promise.resolve(fn()).finally(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
}

test('Azure calls go to the spend proxy with the proxy token; the real host never sees them', () => withEnv({ FITZ_SPEND_PROXY: 'http://100.82.20.58:8790', FITZ_SPEND_TOKEN: 'proxy-token' }, async () => {
  const seen = [];
  const fetchImpl = meteredFetch(async (url, init) => { seen.push({ url, init }); return new Response('{}'); });
  await fetchImpl('https://elixir-website-openai.openai.azure.com/openai/v1/chat/completions', { method: 'POST', headers: { 'api-key': 'whatever', 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(seen[0].url, 'http://100.82.20.58:8790/openai/v1/chat/completions');
  assert.equal(seen[0].init.headers['api-key'], 'proxy-token');
  assert.equal(seen[0].init.headers['content-type'], 'application/json');
  await fetchImpl('https://api.groq.com/openai/v1/chat/completions', { method: 'POST' });
  assert.equal(seen[1].url, 'https://api.groq.com/openai/v1/chat/completions', 'Groq (no spend) passes through');
}));

test('without the proxy settings an Azure call fails closed and no run starts', () => withEnv({ FITZ_SPEND_PROXY: undefined, FITZ_SPEND_TOKEN: undefined }, async () => {
  let called = false;
  const fetchImpl = meteredFetch(async () => { called = true; return new Response('{}'); });
  await assert.rejects(fetchImpl('https://elixir-website-openai.openai.azure.com/openai/v1/chat/completions', { method: 'POST' }), /FITZ_SPEND_PROXY/);
  assert.equal(called, false);
  await assert.rejects(assertSpendAllowsRun(), /not set/);
}));

test('test handlers use the separate test deployment, never the live one', () => withEnv({ FITZ_SPEND_TOKEN: 'proxy-token' }, () => {
  const env = testAzureEnv();
  assert.equal(env.AZURE_OPENAI_DEPLOYMENT, TEST_DEPLOYMENT);
  assert.notEqual(env.AZURE_OPENAI_DEPLOYMENT, 'fitz-gpt-54-mini');
  assert.equal(env.AZURE_OPENAI_API_KEY, 'proxy-token');
}));
