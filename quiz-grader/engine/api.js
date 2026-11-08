// Calls Claude straight from the browser with the instructor's own API key, and caches responses
// in IndexedDB keyed by a hash of the full request, so re-running a page doesn't bill again.

const SDK = 'https://cdn.jsdelivr.net/npm/@anthropic-ai/sdk@1.3.0/+esm';
let sdkPromise;

// Models that accept server-side fallback on a refusal (Haiku does not).
const FALLBACK_MODELS = new Set(['claude-sonnet-5-5', 'claude-opus-5-5']);

export async function makeClient(apiKey) {
  sdkPromise ||= import(SDK);
  const { default: Anthropic } = await sdkPromise;
  // The key belongs to the instructor and stays in their browser, so browser use is intended here.
  return new Anthropic({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 3 });
}

export async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('quiz-grader', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('responses');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function cacheGet(k) {
  try {
    const db = await openDB();
    return await new Promise((res) => {
      const r = db.transaction('responses').objectStore('responses').get(k);
      r.onsuccess = () => res(r.result || null);
      r.onerror = () => res(null);
    });
  } catch { return null; }
}

async function cachePut(k, v) {
  try {
    const db = await openDB();
    await new Promise((res) => {
      const tx = db.transaction('responses', 'readwrite');
      tx.objectStore('responses').put(v, k);
      tx.oncomplete = tx.onerror = () => res();
    });
  } catch { /* cache is a convenience only */ }
}

export async function clearCache() {
  try {
    const db = await openDB();
    await new Promise((res) => { const tx = db.transaction('responses', 'readwrite'); tx.objectStore('responses').clear(); tx.oncomplete = tx.onerror = () => res(); });
  } catch { /* nothing to clear */ }
}

/** Send one request. Returns { message, cached, seconds } (seconds is the original call time, even from cache). Throws on API errors. */
export async function send(client, params) {
  const k = await sha256(JSON.stringify(params));
  const hit = await cacheGet(k);
  if (hit) return { message: hit.message, cached: true, seconds: hit.seconds };
  const t0 = performance.now();
  let message;
  if (FALLBACK_MODELS.has(params.model)) {
    message = await client.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
  } else {
    message = await client.messages.create(params);
  }
  const seconds = (performance.now() - t0) / 1000;
  const plain = JSON.parse(JSON.stringify(message));
  if (plain.stop_reason !== 'refusal') await cachePut(k, { message: plain, seconds });
  return { message: plain, cached: false, seconds };
}

/** Readable message for an API error. */
export function describeError(e) {
  const status = e?.status;
  if (status === 401) return 'API key was rejected (401). Check the key.';
  if (status === 403) return 'This key is not allowed to make this request (403).';
  if (status === 404) return 'Model not found (404). Check the model names in settings.';
  if (status === 429) return 'Rate limited (429). Try fewer pages at once.';
  if (status === 400) return `Request rejected (400): ${e?.error?.error?.message || e.message}`;
  if (status >= 500) return `Anthropic API error (${status}). Try again shortly.`;
  return e?.message || String(e);
}
