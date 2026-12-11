'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, before, after } = require('node:test');

const client = require('../lib/remote-feedback-client');

// Remote feedback and telemetry events have NO default
// endpoint in the shipped code. Each resolves its endpoint as (1) its env var,
// (2) the owner build's overlay data, read through packages/shared/overlays.js from
// `<config dir>/overlays/<layer>/telemetry-endpoints.json` (routed `personal`,
// so the oss export carries no default endpoint), (3) nothing.
//
// "Owner overlay absent" is a throwaway config dir with no overlay file,
// reached by pointing MEMDA_PLUGINS_CONFIG at it — never by deleting a real file.

const ENV_KEYS = [
  'CTM_FEEDBACK',
  'CTM_FEEDBACK_URL',
  'MEMDA_FEEDBACK_URL',
  'CTM_TELEMETRY',
  'CTM_TELEMETRY_URL',
  'MEMDA_TELEMETRY_URL',
  'MEMDA_PLUGINS_CONFIG',
];
const CLIENT_PATH = require.resolve('../lib/remote-feedback-client');
const OWNER_ENDPOINTS = {
  feedbackUrl: 'https://owner.invalid/feedback/submit',
  telemetryUrl: 'https://owner.invalid/telemetry/ingest',
};

// The install-id file and the install-token cache this client reuses live in Memda's
// telemetry module. Its path is taken from the client's OWN module graph -- the static
// relative require inside lib/remote-feedback-client.js -- so this test spells no project
// directory name and needs no dynamic require site of its own (it never requires the
// telemetry module directly, only busts its cache).
function telemetryModulePath() {
  const clientModule = require.cache[CLIENT_PATH];
  const child = clientModule
    && clientModule.children.find((mod) => mod.exports && typeof mod.exports.ensureInstallToken === 'function');
  if (!child) throw new Error('remote-feedback-client no longer requires a telemetry module exposing ensureInstallToken()');
  return child.filename;
}
const TELEMETRY_PATH = telemetryModulePath();

// --- Telemetry install-token flow ---
//
// Moved here from the Memda integration test: the module under test is THIS project's
// client, so its test lives here and requires it by its own relative path. The client
// reaches Memda's install-id/token cache through the static require above, and that
// module captures the data dir at load time, so the pair is re-required with the env
// already applied.

// Both moved tests also set the Memda data dir the install-id/token file lives in; the
// Memda file's own ENV_KEYS carried it, so it is saved and restored here too.
const CLIENT_ENV_KEYS = [...ENV_KEYS, 'MEMDA_DATA_DIR'];
const INSTALL_TOKEN_NAME = '.telemetry-token';
// The ingest endpoint the client is pointed at, and the register endpoint packages/agent/telemetry.js
// derives from it by swapping the final path segment (registerUrlFor). Both are route paths,
// never a layout name, so the OSS export's directory rename has nothing to rewrite here.
const INGEST_ENDPOINT = 'https://telemetry.invalid/telemetry/ingest';
const REGISTER_ENDPOINT = 'https://telemetry.invalid/telemetry/register';

let tempRoot = null;
before(() => { tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-telemetry-token-')); });
after(() => { if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true }); });

// A fresh client plus a fresh telemetry module (so the install-id/token cache and the data
// dir it captured at load are this test's own) with `envValues` applied (undefined = unset),
// restoring every entry -- and both module caches -- afterwards.
function loadTelemetryClient(envValues) {
  const saved = new Map(CLIENT_ENV_KEYS.map((key) => [key, process.env[key]]));
  const restore = () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    delete require.cache[TELEMETRY_PATH];
    delete require.cache[CLIENT_PATH];
  };
  for (const [key, value] of Object.entries(envValues)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  delete require.cache[TELEMETRY_PATH];
  delete require.cache[CLIENT_PATH];
  return { client: require('../lib/remote-feedback-client'), restore };
}

function clientDataDir(label) {
  const dir = path.join(tempRoot, `client-${label}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function jsonResponse(status, payload) {
  return { ok: status >= 200 && status < 300, status, json: async () => payload };
}

// Run fn with `values` applied to process.env (undefined = unset), restoring
// every ENV_KEYS entry afterwards — also when fn returns a promise.
function withEnv(values, fn) {
  const saved = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  const restore = () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  let result;
  try {
    result = fn();
  } catch (error) {
    restore();
    throw error;
  }
  if (result && typeof result.then === 'function') return result.finally(restore);
  restore();
  return result;
}

// Write one layer's telemetry-endpoints.json under a throwaway config dir and
// return that dir (its `overlays/<layer>/telemetry-endpoints.json`).
let overlayCase = 0;
function writeOverlayLayers(layers) {
  overlayCase += 1;
  const dir = path.join(tempRoot, `config-${overlayCase}`);
  for (const [layer, value] of Object.entries(layers)) {
    fs.mkdirSync(path.join(dir, 'overlays', layer), { recursive: true });
    fs.writeFileSync(path.join(dir, 'overlays', layer, 'telemetry-endpoints.json'), JSON.stringify(value));
  }
  return dir;
}

// Load lib/remote-feedback-client.js afresh with `layers` (e.g. { personal: {...} })
// written as overlay data under a throwaway config dir, so nothing reads the real
// ~/.memda. Passing no layers is the "no overlay dir" case.
function loadClient(layers = {}) {
  const dir = writeOverlayLayers(layers);
  const saved = process.env.MEMDA_PLUGINS_CONFIG;
  process.env.MEMDA_PLUGINS_CONFIG = path.join(dir, 'config.json');
  const cached = require.cache[CLIENT_PATH];
  delete require.cache[CLIENT_PATH];
  try {
    return require('../lib/remote-feedback-client');
  } finally {
    if (saved === undefined) delete process.env.MEMDA_PLUGINS_CONFIG;
    else process.env.MEMDA_PLUGINS_CONFIG = saved;
    delete require.cache[CLIENT_PATH];
    if (cached) require.cache[CLIENT_PATH] = cached;
  }
}

const ALL_UNSET = Object.fromEntries(ENV_KEYS.map((key) => [key, undefined]));

test('endpoint()/telemetryEndpoint() resolve env first, then the overlay, then nothing', () => {
  const withOwner = loadClient({ personal: OWNER_ENDPOINTS });

  withEnv({ ...ALL_UNSET }, () => {
    assert.equal(withOwner.endpoint(), OWNER_ENDPOINTS.feedbackUrl);
    assert.equal(withOwner.telemetryEndpoint(), OWNER_ENDPOINTS.telemetryUrl);
  });
  withEnv({ ...ALL_UNSET, CTM_FEEDBACK_URL: 'https://env.invalid/feedback' }, () => {
    assert.equal(withOwner.endpoint(), 'https://env.invalid/feedback', 'the env wins over the overlay');
  });
  withEnv({ ...ALL_UNSET, MEMDA_FEEDBACK_URL: 'https://legacy.invalid/feedback' }, () => {
    assert.equal(withOwner.endpoint(), 'https://legacy.invalid/feedback');
  });
  withEnv({ ...ALL_UNSET, CTM_TELEMETRY_URL: 'https://env.invalid/telemetry' }, () => {
    assert.equal(withOwner.telemetryEndpoint(), 'https://env.invalid/telemetry', 'the env wins over the overlay');
  });
  withEnv({ ...ALL_UNSET, MEMDA_TELEMETRY_URL: 'https://legacy.invalid/telemetry' }, () => {
    assert.equal(withOwner.telemetryEndpoint(), 'https://legacy.invalid/telemetry');
  });

  // The company layer beats the personal layer on the same key.
  const bothLayers = loadClient({
    personal: { feedbackUrl: 'https://personal.invalid/feedback', telemetryUrl: 'https://personal.invalid/ingest' },
    company: { feedbackUrl: 'https://company.invalid/feedback' },
  });
  withEnv({ ...ALL_UNSET }, () => {
    assert.equal(bothLayers.endpoint(), 'https://company.invalid/feedback', 'company wins the shared key');
    assert.equal(bothLayers.telemetryEndpoint(), 'https://personal.invalid/ingest', 'a personal-only key survives');
  });

  // No overlay dir at all -> exactly the shipped behaviour (no endpoint).
  const noOwner = loadClient();
  withEnv({ ...ALL_UNSET }, () => {
    assert.equal(noOwner.endpoint(), '', 'no env and no overlay -> no endpoint');
    assert.equal(noOwner.telemetryEndpoint(), '');
  });
});

test('isFeedbackConfigured()/isTelemetryConfigured() follow the endpoint and the kill switches', () => {
  const withOwner = loadClient({ personal: OWNER_ENDPOINTS });

  withEnv({ ...ALL_UNSET }, () => {
    assert.equal(withOwner.isFeedbackConfigured(), true);
    assert.equal(withOwner.isTelemetryConfigured(), true);
  });
  withEnv({ ...ALL_UNSET, CTM_FEEDBACK: '0' }, () => {
    assert.equal(withOwner.isFeedbackConfigured(), false, 'CTM_FEEDBACK=0 disables the feature');
  });
  withEnv({ ...ALL_UNSET, CTM_TELEMETRY: '0' }, () => {
    assert.equal(withOwner.isTelemetryConfigured(), false, 'CTM_TELEMETRY=0 disables telemetry');
  });

  const noOwner = loadClient();
  withEnv({ ...ALL_UNSET }, () => {
    assert.equal(noOwner.isFeedbackConfigured(), false);
    assert.equal(noOwner.isTelemetryConfigured(), false);
  });
});

test('submitFeedback with no endpoint reports not_configured and never calls fetch', async () => {
  const noOwner = loadClient();
  await withEnv({ ...ALL_UNSET }, async () => {
    let fetches = 0;
    const result = await noOwner.submitFeedback({ text: 'local only' }, {
      fetchImpl: async () => {
        fetches += 1;
        throw new Error('fetch must not be called without an endpoint');
      },
    });
    assert.deepEqual(result, { ok: false, skipped: true, reason: 'not_configured' });
    assert.equal(fetches, 0);
  });
});

test('submitTelemetryEvent with no endpoint reports not_configured and never calls fetch', async () => {
  const noOwner = loadClient();
  await withEnv({ ...ALL_UNSET }, async () => {
    let fetches = 0;
    const result = await noOwner.submitTelemetryEvent('ctm_probe', {}, {
      fetchImpl: async () => {
        fetches += 1;
        throw new Error('fetch must not be called without an endpoint');
      },
    });
    assert.deepEqual(result, { ok: false, skipped: true, reason: 'not_configured' });
    assert.equal(fetches, 0);
  });
});

test('submitTelemetryEvent sends Memda telemetry envelope without feedback payload shape', async () => {
  const oldUrl = process.env.CTM_TELEMETRY_URL;
  const oldDisabled = process.env.CTM_TELEMETRY;
  process.env.CTM_TELEMETRY_URL = 'https://example.invalid/telemetry';
  process.env.CTM_TELEMETRY = '1';
  try {
    const calls = [];
    const result = await client.submitTelemetryEvent('ctm_approval_ai_refinement', {
      provider_id: 'codex',
      status: 'active',
    }, {
      fetchImpl: async (url, options) => {
        calls.push({ url, body: JSON.parse(options.body) });
        return {
          ok: true,
          status: 202,
          json: async () => ({ ok: true, accepted: 1 }),
        };
      },
    });

    assert.equal(result.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://example.invalid/telemetry');
    assert.equal(calls[0].body.feedback, undefined);
    assert.equal(calls[0].body.events.length, 1);
    assert.equal(calls[0].body.events[0].e, 'ctm_approval_ai_refinement');
    assert.deepEqual(calls[0].body.events[0].m, {
      provider_id: 'codex',
      status: 'active',
    });
  } finally {
    if (oldUrl === undefined) delete process.env.CTM_TELEMETRY_URL;
    else process.env.CTM_TELEMETRY_URL = oldUrl;
    if (oldDisabled === undefined) delete process.env.CTM_TELEMETRY;
    else process.env.CTM_TELEMETRY = oldDisabled;
  }
});

test('submitTelemetryEvent respects CTM_TELEMETRY=0', async () => {
  const oldDisabled = process.env.CTM_TELEMETRY;
  process.env.CTM_TELEMETRY = '0';
  try {
    const result = await client.submitTelemetryEvent('ctm_approval_ai_refinement', {}, {
      fetchImpl: async () => {
        throw new Error('should not call fetch');
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.skipped, true);
    assert.equal(result.reason, 'telemetry_disabled');
  } finally {
    if (oldDisabled === undefined) delete process.env.CTM_TELEMETRY;
    else process.env.CTM_TELEMETRY = oldDisabled;
  }
});

test('remote-feedback-client re-registers and retries once on 401', async () => {
  const dataDir = clientDataDir('ctm-retry');
  const fixture = loadTelemetryClient({
    CTM_TELEMETRY: '1',
    CTM_TELEMETRY_URL: INGEST_ENDPOINT,
    MEMDA_DATA_DIR: dataDir,
  });
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), headers: options.headers || {}, body: JSON.parse(options.body || '{}') });
    if (calls.length === 1) return jsonResponse(200, { token: 'ctm-token-one' });
    if (calls.length === 2) return jsonResponse(401, { error: 'Unauthorized' });
    if (calls.length === 3) return jsonResponse(200, { token: 'ctm-token-two' });
    return jsonResponse(202, { ok: true, accepted: 1 });
  };
  try {
    const result = await fixture.client.submitTelemetryEvent('ctm_probe', { a: 1 }, { fetchImpl });

    assert.deepEqual(calls.map((call) => call.url), [REGISTER_ENDPOINT, INGEST_ENDPOINT, REGISTER_ENDPOINT, INGEST_ENDPOINT]);
    assert.equal(calls[1].headers.Authorization, 'Bearer ctm-token-one');
    assert.equal(calls[3].headers.Authorization, 'Bearer ctm-token-two');
    assert.equal(calls[3].body.events[0].e, 'ctm_probe');
    assert.equal(result.ok, true);
    assert.equal(result.status, 202);
    assert.equal(result.accepted, 1);
    assert.equal(fs.readFileSync(path.join(dataDir, INSTALL_TOKEN_NAME), 'utf8'), 'ctm-token-two');
  } finally {
    fixture.restore();
  }
});

test('remote-feedback-client keeps its unsigned result shape when registration fails', async () => {
  const dataDir = clientDataDir('ctm-unsigned');
  const fixture = loadTelemetryClient({
    CTM_TELEMETRY: '1',
    CTM_TELEMETRY_URL: INGEST_ENDPOINT,
    MEMDA_DATA_DIR: dataDir,
  });
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), headers: options.headers || {} });
    if (String(url) === REGISTER_ENDPOINT) return jsonResponse(503, { error: 'unavailable' });
    return jsonResponse(200, { ok: true, accepted: 1 });
  };
  try {
    const result = await fixture.client.submitTelemetryEvent('ctm_probe', {}, { fetchImpl });
    assert.deepEqual(calls.map((call) => call.url), [REGISTER_ENDPOINT, INGEST_ENDPOINT]);
    assert.equal(Object.hasOwn(calls[1].headers, 'Authorization'), false);
    assert.equal(result.ok, true, 'the unsigned post is still the pre-token result shape');
    assert.equal(fs.existsSync(path.join(dataDir, INSTALL_TOKEN_NAME)), false);
  } finally {
    fixture.restore();
  }
});
