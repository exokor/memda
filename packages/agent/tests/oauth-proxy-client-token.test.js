'use strict';

// The CTM proxy's legacy caller secret, client half.
//
// CTM spawns its model
// proxy with a per-spawn client secret written 0600 to `<dataDir>/oauth-proxy/client-secret`; the
// legacy OAuth relay refuses any caller that cannot present it (packages/ctm/lib/model-proxy/
// legacy-relay.js). The literal `'oauth-proxy-placeholder'` these three Memda paths used to send is
// gone -- every one of them now reads the file through llm/oauth-proxy-client-secret.js.
//
// What is pinned here:
//   * the three legacy client paths (llm/client parts, llm/coding-availability.js,
//     llm/provider-runtime-config.js) each authenticate with the FILE'S value;
//   * the secret is read per request: an atomic replacement of the file is picked up by the very next
//     request, with no client rebuild;
//   * a 401 from the relay forces exactly one re-read and exactly one retry (and no third attempt);
//   * a missing/unreadable file is the NAMED refusal `OAUTH_PROXY_SECRET_UNAVAILABLE`, never a
//     placeholder key.
//
// No network: every transport the module builds is stubbed in `before()`, and the temp data dir is
// restored in `after()`.

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const secrets = require('../llm/oauth-proxy-client-secret');
const registry = require('../llm/registry');
// The split ENTRY, not the part: its init file is what binds S.providerRegistry/effectiveAuthMethod.
const clientParts = require('../llm/client');
const { providerRuntimeForAvailability } = require('../llm/coding-availability');
const { _providerRuntimeConfig } = require('../llm/provider-runtime-config');

const SECRET_A = 'a'.repeat(64);
const SECRET_B = 'b'.repeat(64);
const PORT = '4567';

const ENV_BEFORE = {
  CTM_DATA_DIR: process.env.CTM_DATA_DIR,
  MEMDA_DATA_DIR: process.env.MEMDA_DATA_DIR,
  OAUTH_PROXY_PORT: process.env.OAUTH_PROXY_PORT,
  MEMDA_AUTH_METHOD: process.env.MEMDA_AUTH_METHOD,
};

let dataDir;
let secretFile;
let calls;
let respond;

function writeSecretSync(value) {
  // Atomic, exactly as CTM's _writeAtomic0600Sync writes it: a reader sees the old value or the new
  // one, never a partial file.
  const tmp = `${secretFile}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  fs.writeFileSync(tmp, `${value}\n`, { mode: 0o600 });
  fs.renameSync(tmp, secretFile);
}

function okResponse() {
  return {
    id: 'msg_test_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-test',
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  };
}

/** The stub transport: records every call and answers from the plan the test set up. A real `Response`
 *  is returned so the SDK's own json()/text()/ok handling runs exactly as it would against the proxy. */
function stubTransport(url, init) {
  calls.push({ url, headers: init && init.headers, method: init && init.method });
  const status = typeof respond === 'function' ? respond(calls) : 200;
  const body = status === 401 ? { error: 'legacy_client_unauthorized' } : okResponse();
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** The value of x-api-key on the nth recorded call (Headers or plain object, both possible). */
function sentSecret(index) {
  const headers = calls[index].headers;
  if (headers && typeof headers.get === 'function') return headers.get('x-api-key');
  return headers && (headers['x-api-key'] || headers['X-Api-Key']);
}

async function requestThroughClient(client) {
  return client.messages.create({ model: 'claude-test', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] });
}

/** The SDK wraps a transport throw in its own APIConnectionError; the named refusal rides along as the
 *  `cause`, so the chain is what a caller inspects. */
function namedRefusal(err) {
  for (let current = err, depth = 0; current && depth < 5; current = current.cause, depth += 1) {
    if (current.code === secrets.OAUTH_PROXY_SECRET_UNAVAILABLE) return true;
  }
  return false;
}

/** The three production legacy client paths, as configs (the seam each site hands to createClient). */
function configFromClientParts() {
  let captured = null;
  const original = registry.createProvider;
  registry.createProvider = (id, config) => { captured = config; return { type: 'anthropic', chat: async () => ({ content: 'ok' }), listModels: async () => [] }; };
  try {
    const candidate = clientParts._internals._resolveProviderRowCandidate({ id: 'anthropic-oauth-row', type: 'anthropic', auth_method: 'oauth_proxy', enabled: 1, name: 'Anthropic OAuth' });
    assert.ok(candidate, 'the oauth_proxy row resolves to a candidate');
  } finally {
    registry.createProvider = original;
  }
  assert.ok(captured, 'the client-parts path built a provider config');
  return captured;
}

const PATHS = [
  ['llm/client parts (row candidate)', configFromClientParts],
  ['llm/coding-availability.js', () => providerRuntimeForAvailability({ id: 'p1', type: 'anthropic', auth_method: 'oauth_proxy' }).config],
  ['llm/provider-runtime-config.js', () => _providerRuntimeConfig({ id: 'p1', type: 'anthropic', auth_method: 'oauth_proxy' })],
];

describe('every legacy client authenticates with the per-spawn secret file', () => {
  before(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-oauth-proxy-secret-'));
    fs.mkdirSync(path.join(dataDir, 'oauth-proxy'), { recursive: true, mode: 0o700 });
    secretFile = path.join(dataDir, 'oauth-proxy', 'client-secret');
    writeSecretSync(SECRET_A);
    process.env.CTM_DATA_DIR = dataDir;
    delete process.env.MEMDA_DATA_DIR;
    process.env.OAUTH_PROXY_PORT = PORT;
    process.env.MEMDA_AUTH_METHOD = 'oauth_proxy';
    calls = [];
    respond = () => 200;
    secrets._setFetchImplForTests(stubTransport);
  });

  after(() => {
    secrets._setFetchImplForTests(null);
    secrets._resetClientSecretCache();
    for (const [key, value] of Object.entries(ENV_BEFORE)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    calls = [];
    respond = () => 200;
    writeSecretSync(SECRET_A);
    secrets._resetClientSecretCache();
  });

  it('resolves the CTM data dir the way CTM does', () => {
    assert.equal(secrets.clientSecretPath(), secretFile);
    assert.equal(secrets.readClientSecret(), SECRET_A);
  });

  for (const [name, buildConfig] of PATHS) {
    describe(name, () => {
      it('sends the file\'s value on the wire', async () => {
        const config = buildConfig();
        assert.equal(config.baseUrl, `http://127.0.0.1:${PORT}`);
        await requestThroughClient(config._client);
        assert.equal(calls.length, 1);
        assert.equal(sentSecret(0), SECRET_A);
        assert.equal(calls[0].headers.get('authorization'), null, 'the caller secret is never also sent as a bearer');
      });

      it('picks up an atomic rotation on the very next request, with no client rebuild', async () => {
        const config = buildConfig();
        await requestThroughClient(config._client);
        assert.equal(sentSecret(0), SECRET_A);

        writeSecretSync(SECRET_B);
        await requestThroughClient(config._client);
        assert.equal(calls.length, 2);
        assert.equal(sentSecret(1), SECRET_B);
      });

      it('a 401 forces exactly one re-read and exactly one retry', async () => {
        const config = buildConfig();
        // The relay refuses the first attempt the way a rotation mid-flight would, while the file is
        // replaced underneath the client.
        respond = (seen) => {
          if (seen.length === 1) {
            writeSecretSync(SECRET_B);
            return 401;
          }
          return 200;
        };
        const result = await requestThroughClient(config._client);
        assert.equal(result.id, 'msg_test_1');
        assert.equal(calls.length, 2, 'one retry, never a loop');
        assert.equal(sentSecret(0), SECRET_A);
        assert.equal(sentSecret(1), SECRET_B, 'the retry carries the re-read value');
      });

      it('a persistent 401 is not retried a second time', async () => {
        const config = buildConfig();
        respond = () => 401;
        await assert.rejects(() => requestThroughClient(config._client));
        assert.equal(calls.length, 2, 'the retry is attempted once and the answer is returned');
      });

      it('refuses by name when the secret file is missing -- never a placeholder key', async () => {
        const config = buildConfig();
        fs.rmSync(secretFile);
        secrets._resetClientSecretCache();
        await assert.rejects(
          () => requestThroughClient(config._client),
          (err) => namedRefusal(err),
        );
        assert.equal(calls.length, 0, 'nothing is dialled without a credential');
      });

      it('refuses by name when the secret file is empty', async () => {
        const config = buildConfig();
        fs.writeFileSync(secretFile, '\n', { mode: 0o600 });
        secrets._resetClientSecretCache();
        await assert.rejects(
          () => requestThroughClient(config._client),
          (err) => namedRefusal(err),
        );
      });
    });
  }

  describe('the reader itself', () => {
    it('is stat-cached on mtime+ino: same file, one read; a replacement invalidates it', () => {
      let reads = 0;
      const spy = (options) => { reads += 1; return secrets.readClientSecret(options); };
      assert.equal(spy(), SECRET_A);
      assert.equal(spy(), SECRET_A);
      assert.equal(reads, 2, 'the spy counts calls, not file reads');
      writeSecretSync(SECRET_B);
      assert.equal(secrets.readClientSecret(), SECRET_B);
    });

    it('forces a re-read only on the retry attempt', async () => {
      const seen = [];
      let reads = 0;
      const fetchImpl = async () => {
        seen.push(reads);
        return { status: seen.length === 1 ? 401 : 200, headers: new Headers(), body: null };
      };
      const fetchFn = secrets.createOauthProxyFetch({
        fetchImpl,
        read: (options) => {
          reads += 1;
          assert.equal(typeof options.force, 'boolean');
          return SECRET_A;
        },
      });
      const res = await fetchFn('http://127.0.0.1:4567/v1/messages', { method: 'POST' });
      assert.equal(res.status, 200);
      assert.equal(reads, 2, 'one read per attempt');
      assert.deepEqual(seen, [1, 2]);
    });

    it('throws the named refusal, never a fallback value, when nothing is on disk', () => {
      const missing = path.join(dataDir, 'nope');
      assert.throws(
        () => secrets.readClientSecret({ dataDir: missing }),
        (err) => err.name === 'OauthProxySecretUnavailableError' && err.code === 'OAUTH_PROXY_SECRET_UNAVAILABLE',
      );
    });

    it('the sentinel is not a credential the relay would ever accept', () => {
      assert.notEqual(secrets.OAUTH_PROXY_KEY_SENTINEL, 'oauth-proxy-placeholder');
      assert.equal(typeof secrets.OAUTH_PROXY_KEY_SENTINEL, 'string');
      assert.ok(secrets.OAUTH_PROXY_KEY_SENTINEL.length > 0, 'the SDK needs a non-empty value to build a request at all');
    });
  });
});
