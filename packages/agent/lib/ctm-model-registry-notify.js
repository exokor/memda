'use strict';

// Memda -> CTM: "the model registry or prices changed on Memda's own initiative"
// (portkey sync, model-facts sync, identity re-key). CTM answers by broadcasting a
// `model-registry` data-changed to every browser so cached price lists and model
// lookups are dropped. Calls inside one window collapse into one POST. A failed
// POST is reported to the error sink and never reaches the caller's sync.

const errorSink = require('./error-sink');
const { ctmBaseUrl } = require('./ctm-endpoint');
const { strFlag } = require('./env-flags');

const NOTIFY_WINDOW_MS = 3000; // longer than model-identity's 2 s rebuild debounce
const NOTIFY_TIMEOUT_MS = 2000;
const NOTIFY_PATH = '/api/internal/model-registry/changed';

let timer = null;
let injectedFetch = null;
let windowMs = NOTIFY_WINDOW_MS;

// Under node --test the default transport must never reach a real CTM (the
// ctmBaseUrl fallback is the live primary); only an injected fetch may send.
function transport() {
  if (injectedFetch) return injectedFetch;
  if (process.env.NODE_TEST_CONTEXT || strFlag('MEMDA_CTM_API_DISABLED', '') === '1') return null;
  return globalThis.fetch;
}

async function post(fetchFn) {
  try {
    const response = await fetchFn(`${ctmBaseUrl()}${NOTIFY_PATH}`, {
      method: 'POST',
      signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`CTM answered HTTP ${response.status}`);
  } catch (error) {
    errorSink.report('model-registry-notify', 'post-failed', error);
  }
}

function notifyModelRegistryChanged() {
  if (!transport()) return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => void flush(), windowMs); /* deadline-exempt: one unref'd coalescing window, not a recovery loop */
  timer.unref?.();
}

// Sends a pending notification now. The timer path uses it; tests await it.
async function flush() {
  if (!timer) return;
  clearTimeout(timer);
  timer = null;
  const fetchFn = transport();
  if (fetchFn) await post(fetchFn);
}

// Tests inject the transport and a short window.
function _setTransportForTests(fetchFn, testWindowMs = NOTIFY_WINDOW_MS) {
  injectedFetch = fetchFn;
  windowMs = testWindowMs;
  if (timer) { clearTimeout(timer); timer = null; }
}

module.exports = { notifyModelRegistryChanged, flush, _setTransportForTests, NOTIFY_WINDOW_MS };
