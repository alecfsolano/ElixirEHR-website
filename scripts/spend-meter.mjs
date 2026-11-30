// The one route test tooling uses to reach the real Azure model: every call goes through the fitz-spend proxy
// (script library elixir/fitz-spend.mjs), which meters actual spend, stops new test runs at $10 and refuses every
// call at $15 (Mr. President, 2026-11-30). The proxy holds the only real key; tests carry its proxy token instead.
// Without FITZ_SPEND_PROXY and FITZ_SPEND_TOKEN an Azure call fails closed. Groq calls (free tier, no spend) pass
// through unchanged.
//
// FITZ_SPEND_PROXY: the proxy origin, e.g. http://100.82.20.58:8790 · FITZ_SPEND_TOKEN: the proxy token.
export const TEST_DEPLOYMENT = 'fitz-test-54-mini';
export const TEST_ENDPOINT = 'https://elixir-website-openai.openai.azure.com/';

const setting = (name) => String(process.env[name] ?? '').trim();

/** The model settings a test handler uses: the real endpoint (the handler checks it), the test deployment, the proxy token as its key. */
export function testAzureEnv() {
  return { AZURE_OPENAI_ENDPOINT: TEST_ENDPOINT, AZURE_OPENAI_DEPLOYMENT: TEST_DEPLOYMENT, AZURE_OPENAI_API_KEY: setting('FITZ_SPEND_TOKEN'), AZURE_OPENAI_STRICT_SCHEMA: 'true', AZURE_OPENAI_REASONING_EFFORT: 'low' };
}

/** A fetch that sends Azure OpenAI calls to the spend proxy and everything else straight on. */
export function meteredFetch(baseFetch = fetch) {
  return async (url, init = {}) => {
    const target = new URL(String(url));
    if (!/\.openai\.azure\.com$|\.services\.ai\.azure\.com$/.test(target.hostname)) return baseFetch(url, init);
    const proxy = setting('FITZ_SPEND_PROXY');
    const token = setting('FITZ_SPEND_TOKEN');
    if (!proxy || !token) throw new TypeError('spend meter: FITZ_SPEND_PROXY and FITZ_SPEND_TOKEN are required for real-model test calls');
    const headers = { ...Object.fromEntries(new Headers(init.headers ?? {}).entries()), 'api-key': token };
    return baseFetch(`${proxy.replace(/\/$/, '')}${target.pathname}${target.search}`, { ...init, headers });
  };
}

/** Refuses to start a test run once the $10 cap is reached (or the $15 kill switch is on, or the proxy is down). */
export async function assertSpendAllowsRun() {
  const proxy = setting('FITZ_SPEND_PROXY');
  if (!proxy || !setting('FITZ_SPEND_TOKEN')) throw new Error('spend meter: FITZ_SPEND_PROXY and FITZ_SPEND_TOKEN are not set');
  let response;
  try { response = await fetch(`${proxy.replace(/\/$/, '')}/run`, { signal: AbortSignal.timeout(5000) }); }
  catch { throw new Error(`spend meter: the spend proxy at ${proxy} is not reachable (start it: fitz-spend.mjs up)`); }
  const status = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`spend meter: ${status.error ?? 'run refused'} (spent $${status.spentUsd})`);
  return status;
}
