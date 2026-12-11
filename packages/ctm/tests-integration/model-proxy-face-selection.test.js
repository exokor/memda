'use strict';

// End-to-end proof that the real proxy dispatcher picks the
// right upstream wire shape per route (selectUpstream), forwards the contract's
// ready-to-send headers verbatim (no invented Authorization), and merges the
// route's per-effort-level reasoning params rather than a hardcoded
// reasoning_effort field. Real port bind (proxy + stub upstream), hence
// tests-integration/ rather than tests/.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');

const proxy = require('../oauth-proxy');
const routesMod = require('../lib/model-proxy/routes');
const tokensMod = require('../lib/model-proxy/tokens');
// The refusal diagnostics are fixed labels -- assert against the same
// allowlists the codec enforces, so a refusal can never echo provider text.
const collaborationCodec = require('../lib/model-proxy/collaboration-codec');
// The conversation-scoped refusal wording lives in the registry, imported here so the
// integration assertions and the module can never drift apart.
const refusalScope = require('../lib/model-proxy/refusal-scope');
const { modelDeploymentsHash } = require('@memda/shared/coding-model-deployment');
const { testFetch } = require('../../../tools/test-http');

// Hang guard, not a verdict (AGENTS.md TM-5): no round-trip in this file may block
// longer than this, so a starved host fails at a NAMED request for the test that is stuck instead
// of consuming the integration tier's whole 300 s file budget and cancelling all 34 tests with
// `duration_ms: 0`. In one observed run, attempt 1 ran 300210 ms with
// `queueWaitMs: 1426405`, load 28, 0.4 idle cores and 42 foreign test processes -- its `before()`
// boot never returned -- while attempt 2 finished the same file in 237 ms. `tools/test-http.js`
// applies NO default deadline, so nothing bounded those waits. The timer is cleared on every
// completion (no exit-hang) and a caller-supplied signal still wins.
const REQUEST_HANG_GUARD_MS = Number(process.env.CTM_TEST_REQUEST_HANG_GUARD_MS) || 60_000;
async function guardedFetch(url, init = {}) {
  if (init.signal) return testFetch(url, init);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`request hang guard (${REQUEST_HANG_GUARD_MS} ms): ${url}`)), REQUEST_HANG_GUARD_MS);
  try {
    return await testFetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

const CHAT_COMPLETION_JSON = {
  id: 'chatcmpl-x',
  choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
  usage: { prompt_tokens: 1, completion_tokens: 1 },
};
// The exact
// negotiation envelope the installed client keys its client-side fallback on. No `code`
// field, no provider text -- the registry's fixed message is the whole contract, and it is
// imported (never pasted) so the measured wording has exactly one home.
const SAFEGUARDS_REFUSAL = {
  type: 'error',
  error: {
    type: 'invalid_request_error',
    message: refusalScope.REVIEW_UNAVAILABLE_MESSAGE,
  },
};
const RESPONSES_JSON = { id: 'resp_x', object: 'response', status: 'completed', output: [], usage: {} };
const ANTHROPIC_MESSAGE_JSON = { id: 'msg_x', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }] };
const LEAD_DEPLOYMENT = {
  version: 1, providerId: 'lead-deepseek', routeId: 'lead-deepseek', wireModelId: 'deepseek-v4', identityId: 'vendor/deepseek-v4',
  factsRevision: 'd'.repeat(64), protocol: 'openai-chat', contextTokens: 100000, inputTokens: null, maxOutputTokens: 4096,
  limitsSource: 'vendor', sourceKey: 'test-vendor', observedAt: '2026-10-13T00:00:00.000Z', inputModalities: ['text'],
  toolCalling: null, reasoningLevels: ['low', 'medium'],
};

// Test isolation: a per-run secret path prefix. Three tests in this file are
// quarantined for counting "zero provider calls" and instead observing N > 0.
// The proxy dials nothing on those paths, so the extra requests most likely reached the leased
// stub port from OUTSIDE this process (e.g. a lingering child of an earlier file that held the
// same port, `pickPortNumber`); the stray log below names the dialer if it recurs. The stub therefore records
// ONLY requests whose path carries this run's nonce, strips the prefix before recording (so
// every existing `r.url === '/v1/...'` assertion is byte-identical), and reports anyone else
// on a separate `strays` list. `strays` is never counted; the counts stay exact and now count
// only this run's requests.
const STUB_NONCE = crypto.randomBytes(8).toString('hex');
const STUB_PREFIX = `/${STUB_NONCE}`;

// A foreign dial is a diagnostic, never a verdict: log it to stderr exactly once per distinct
// (method, url) so a future flake shows who dialed, and never let the logging itself throw.
const straySeen = new Set();
function reportStray(req) {
  const key = `${req.method} ${req.url}`;
  if (straySeen.has(key)) return;
  straySeen.add(key);
  const line = `[face-selection-stub] stray request (no nonce prefix): method=${req.method} url=${req.url}`
    + ` host=${req.headers.host} user-agent=${req.headers['user-agent']}`
    + ` remotePort=${req.socket && req.socket.remotePort} at=${new Date().toISOString()}\n`;
  try {
    process.stderr.write(line);
  } catch {
    /* expected: stderr may already be closed during teardown; the stray record is still collected */
  }
}

function startStubUpstream() {
  const requests = [];
  const strays = [];
  let chatResponseOverride = null;
  let messagesResponseOverride = null;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try {
        body = bodyText ? JSON.parse(bodyText) : null;
      } catch {
        /* expected: some requests (probes) have no JSON body */
      }

      // Only this run's own proxy knows the nonce. A request without the prefix did not
      // come from this run -- record it as a stray (never in `requests`) and 404 it.
      if (!req.url.startsWith(`${STUB_PREFIX}/`)) {
        strays.push({ method: req.method, url: req.url, headers: req.headers, remotePort: req.socket && req.socket.remotePort, at: new Date().toISOString() });
        reportStray(req);
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'stub_request_without_run_nonce' }));
        return;
      }
      // Strip the run nonce, so every assertion on `r.url === '/v1/...'` keeps its exact value.
      const url = req.url.slice(STUB_PREFIX.length);
      // `raw` is the exact request bytes: this file asserts native relay byte equality, not
      // just a re-serialized parse.
      requests.push({ method: req.method, url, headers: req.headers, body, raw: bodyText });

      // Route on the PATHNAME only (the native relay now forwards the client's own
      // query verbatim, e.g. `?beta=true`), while `req.url` above stays the exact wire value
      // every assertion reads.
      let pathname = url;
      try { pathname = new URL(url, 'http://stub-upstream').pathname; } catch { /* keep the raw value */ }

      if (pathname === '/v1/chat/completions') {
        const overridden = chatResponseOverride && chatResponseOverride({ req, body });
        if (overridden) {
          res.writeHead(overridden.status || 200, { 'content-type': overridden.contentType || 'application/json' });
          res.end(overridden.body);
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(CHAT_COMPLETION_JSON));
      } else if (pathname === '/v1/responses') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(RESPONSES_JSON));
      } else if (pathname === '/v1/messages' || pathname === '/v1/messages/count_tokens') {
        const overridden = messagesResponseOverride && messagesResponseOverride({ req, body, raw: bodyText });
        if (overridden) {
          res.writeHead(overridden.status || 200, { 'content-type': overridden.contentType || 'application/json' });
          res.end(overridden.body);
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(ANTHROPIC_MESSAGE_JSON));
      } else if (pathname === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [] }));
      } else {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'stub_unknown_path' }));
      }
    });
  });
  return {
    server,
    requests,
    strays,
    setChatResponseOverride: (override) => { chatResponseOverride = override; },
    setMessagesResponseOverride: (override) => { messagesResponseOverride = override; },
  };
}

const EMPTY_REASONING_PARAMS = { low: {}, medium: {}, xhigh: {}, off: {} };

// Boot a plain-HTTP fixture server on an OS-assigned loopback port and READ that port back.
//
// `pickPortNumber()` only proves the number was free a MOMENT ago (tests/helpers/server-fixture.js),
// between its probe and this bind the port is owned by nobody, so a sibling test process's
// own probe can take it. The old shape -- `await pickPortNumber()` then
// `await new Promise((resolve) => stub.listen(picked, host, resolve))` -- wired no 'error' handler, so
// that collision was an uncaught EADDRINUSE and the boot promise NEVER settled: the integration tier's
// 300 s file ceiling then cancelled every test here with `duration_ms: 0` (one observed run:
// `EADDRINUSE 127.0.0.1:30896`, "got 0.0s of 300.3s"). Binding 0 keeps the port ours from the first
// instant (no probe window, nothing to race), and the one-shot 'error' listener turns any bind failure
// into a NAMED rejection instead of an idle hang. The listener stays attached after a successful bind:
// a later error then rejects an already-settled promise (a harmless no-op) rather than becoming an
// uncaught 'error' event.
function listenLoopback(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.once('listening', () => resolve(server.address().port));
    server.listen(0, '127.0.0.1');
  });
}

describe('face selection — real proxy dispatcher, real stub upstream', () => {
  let stub;
  let stubControl;
  let requests;
  let stubPort;
  let proxyServer;
  let proxyPort;
  let token;
  const adminSecret = 'face-selection-secret';

  before(async () => {
    routesMod.resetRoutes();
    stubControl = startStubUpstream();
    stub = stubControl.server;
    requests = stubControl.requests;
    stubPort = await listenLoopback(stub);

    // Same rule for the proxy: nothing here needs the number before the bind, so bind 0 and read the
    // real port off the server. `proxy.start` already rejects on a bind error, but a pre-picked number
    // would still hand this file the pick-then-bind race above (a whole-file boot failure).
    // The one injection seam: the built-in anthropic-oauth route needs a
    // deterministic OAuth Bearer, so the OAuth-beta case never depends on the host keychain.
    proxyServer = await proxy.start({
      port: 0,
      adminSecret,
      resolveOauthToken: async () => ({ token: 'sk-ant-' + 'oat-face-selection-fixture', source: 'test' }),
    });
    proxyPort = proxyServer.address().port;

    // The run nonce is part of the configured path: every route type below (openai-compatible,
    // anthropic, openai, zai) and both probe paths dial `<base_url>/...`, so the prefix survives
    // intact (no `/v1/v1/`, no dropped segment) -- proven by the ~:670 no-`/v1/v1/` assertion.
    const base = `http://127.0.0.1:${stubPort}${STUB_PREFIX}/v1`;
    const routes = [
      {
        id: 'modal',
        type: 'openai-compatible',
        upstream_apis: ['openai-chat'],
        base_url: base,
        headers: { 'x-portkey-api-key': 'pk-test', 'x-portkey-provider': '@modal' },
        reasoning_params: EMPTY_REASONING_PARAMS,
      },
      {
        id: 'anth',
        type: 'anthropic',
        upstream_apis: ['anthropic-messages'],
        base_url: base,
        headers: { 'x-portkey-api-key': 'pk-test', 'x-portkey-provider': '@anthropic' },
        reasoning_params: EMPTY_REASONING_PARAMS,
      },
      {
        // A route whose configured beta is spelled with different case than the
        // client's own header -- the union must keep both token sets exactly once.
        id: 'anth-beta',
        type: 'anthropic',
        upstream_apis: ['anthropic-messages'],
        base_url: base,
        headers: { 'Anthropic-Beta': 'configured-route-beta,client-beta-1', 'x-portkey-api-key': 'pk-test' },
        reasoning_params: EMPTY_REASONING_PARAMS,
      },
      {
        id: 'oai',
        type: 'openai',
        upstream_apis: ['openai-responses', 'openai-chat'],
        base_url: base,
        headers: { authorization: 'Bearer t' },
        reasoning_params: EMPTY_REASONING_PARAMS,
      },
      {
        id: 'zai',
        type: 'zai',
        upstream_apis: ['openai-chat'],
        base_url: base,
        headers: {},
        reasoning_params: { low: { thinking: { type: 'enabled' } }, medium: {}, xhigh: {}, off: {} },
      },
      {
        id: 'box-a',
        type: 'openai-compatible',
        upstream_apis: ['openai-chat'],
        base_url: base,
        headers: {},
        reasoning_params: { low: {}, medium: { reasoning_effort: 'medium' }, xhigh: {}, off: {} },
      },
      {
        id: 'lead-deepseek',
        type: 'openai-compatible',
        upstream_apis: ['openai-chat'],
        base_url: base,
        headers: {},
        reasoning_params: EMPTY_REASONING_PARAMS,
        model_deployments: [LEAD_DEPLOYMENT],
        metadata_revision: modelDeploymentsHash([LEAD_DEPLOYMENT]),
        metadata_status: 'ready',
      },
      {
        id: 'lead-responses',
        type: 'openai-compatible',
        upstream_apis: ['openai-responses'],
        base_url: base,
        headers: {},
        reasoning_params: EMPTY_REASONING_PARAMS,
        model_deployments: [{ ...LEAD_DEPLOYMENT, providerId: 'lead-responses', routeId: 'lead-responses', protocol: 'openai-responses' }],
        metadata_revision: modelDeploymentsHash([{ ...LEAD_DEPLOYMENT, providerId: 'lead-responses', routeId: 'lead-responses', protocol: 'openai-responses' }]),
        metadata_status: 'ready',
      },
    ];
    const pushResp = await guardedFetch(`http://127.0.0.1:${proxyPort}/_admin/routes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ctm-proxy-admin': adminSecret },
      body: JSON.stringify({ routes }),
    });
    assert.ok(pushResp.status === 200 || pushResp.status === 204, `unexpected /_admin/routes push status ${pushResp.status}`);

    token = tokensMod.mintWorkerToken({
      ctmSessionId: 'face-selection-sess',
      aliases: ['modal', 'anth', 'anth-beta', 'oai', 'zai', 'box-a', 'lead-responses'],
      ttlMs: 60000,
    });
  });

  after(async () => {
    if (proxyServer) await new Promise((resolve) => proxyServer.close(resolve));
    if (stub) await new Promise((resolve) => stub.close(resolve));
    routesMod.resetRoutes();
    tokensMod.resetTokens();
  });

  it('modal (openai-chat only): both faces chat-translate to /v1/chat/completions with the Portkey headers and no authorization', async () => {
    requests.length = 0;
    const msgResp = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/modal/v1/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(msgResp.status, 200);

    const respResp = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/modal/v1/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }] }),
    });
    assert.equal(respResp.status, 200);

    const hits = requests.filter((r) => r.url === '/v1/chat/completions');
    assert.equal(hits.length, 2);
    for (const hit of hits) {
      assert.equal(hit.headers['x-portkey-api-key'], 'pk-test');
      assert.equal(hit.headers['x-portkey-provider'], '@modal');
      assert.equal(hit.headers.authorization, undefined);
    }
  });

  function installHttp200ErrorOverride() {
    requests.length = 0;
    stubControl.setChatResponseOverride(({ body }) => body.stream
      ? { contentType: 'text/event-stream', body: 'data: {"error":{"code":"context_length_exceeded","message":"private provider detail"}}\n\n' }
      : { contentType: 'application/json', body: JSON.stringify({ error: { code: 'context_length_exceeded', message: 'private provider detail' } }) });
  }

  it('HTTP 200 JSON provider error is a failed nonstream Responses result', async () => {
    installHttp200ErrorOverride();
    try {
      const nonstreamResponse = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/modal/v1/responses`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'x', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }], stream: false }),
      });
      assert.equal(nonstreamResponse.status, 200);
      const nonstream = await nonstreamResponse.json();
      assert.equal(nonstream.status, 'failed');
      assert.equal(typeof nonstream.error.type, 'string');
      assert.equal(typeof nonstream.error.code, 'string');
      assert.equal(typeof nonstream.error.message, 'string');
      assert.equal(JSON.stringify(nonstream).includes('private provider detail'), false);
      assert.equal(requests.filter((request) => request.url === '/v1/chat/completions').length, 1);
    } finally {
      stubControl.setChatResponseOverride(null);
    }
  });

  it('HTTP 200 SSE provider error frame emits response.failed, never completion', async () => {
    installHttp200ErrorOverride();
    try {
      const streamResponse = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/modal/v1/responses`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'x', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }], stream: true }),
      });
      assert.equal(streamResponse.status, 200);
      const frames = (await streamResponse.text()).split(/\r?\n\r?\n/).filter(Boolean);
      const events = frames.map((frame) => frame.match(/^event: ([^\r\n]+)/m)?.[1]).filter(Boolean);
      const terminals = events.filter((event) => ['response.failed', 'response.incomplete', 'response.completed'].includes(event));
      assert.deepEqual(terminals, ['response.failed']);
      const failureFrame = frames.find((frame) => /^event: response\.failed$/m.test(frame));
      const failure = JSON.parse(failureFrame.match(/^data: (.+)$/m)[1]);
      assert.equal(failure.response.status, 'failed');
      assert.equal(typeof failure.response.error.type, 'string');
      assert.equal(typeof failure.response.error.code, 'string');
      assert.equal(typeof failure.response.error.message, 'string');
      assert.equal(failureFrame.includes('private provider detail'), false);
      assert.equal(requests.filter((request) => request.url === '/v1/chat/completions').length, 1);
    } finally {
      stubControl.setChatResponseOverride(null);
    }
  });

  it('accepts legal null-usage chat chunks and preserves translated text, tool call, and final usage', async () => {
    requests.length = 0;
    stubControl.setChatResponseOverride(({ body }) => body.stream
      ? {
        contentType: 'text/event-stream',
        body: [
          'data: {"choices":[{"delta":{"content":"hello"}}],"usage":null}\n\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"lookup","arguments":"{\\"q\\":\\"x\\"}"}}]},"finish_reason":null}],"usage":null}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":null}\n\n',
          'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\n',
          'data: [DONE]\n\n',
        ].join(''),
      }
      : null);
    try {
      const response = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/modal/v1/responses`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'x', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }], stream: true }),
      });
      assert.equal(response.status, 200);
      const frames = (await response.text()).split(/\r?\n\r?\n/).filter(Boolean);
      const events = frames.map((frame) => ({
        name: frame.match(/^event: ([^\r\n]+)/m)?.[1],
        data: JSON.parse(frame.match(/^data: (.+)$/m)?.[1] || 'null'),
      }));
      const terminal = events.filter(({ name }) => ['response.failed', 'response.incomplete', 'response.completed'].includes(name));
      assert.deepEqual(terminal.map(({ name }) => name), ['response.completed']);
      const completed = terminal[0].data.response;
      assert.equal(completed.status, 'completed');
      assert.deepEqual(completed.usage, {
        input_tokens: 3,
        output_tokens: 2,
        total_tokens: 5,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 },
      });
      assert.equal(events.some(({ name, data }) => name === 'response.output_text.delta' && data.delta === 'hello'), true);
      assert.equal(completed.output.some((item) => item.type === 'function_call' && item.name === 'lookup' && item.arguments === '{"q":"x"}'), true);
      assert.equal(requests.filter((request) => request.url === '/v1/chat/completions').length, 1);
    } finally {
      stubControl.setChatResponseOverride(null);
    }
  });

  it('a lead token cannot request a different provider model on its route', async () => {
    requests.length = 0;
    const leadToken = `ctml_${'e'.repeat(32)}`;
    tokensMod.registerLeadToken({
      token: leadToken,
      ctmSessionId: 'lead-session',
      aliases: ['lead-deepseek'],
      bindings: [{ alias: 'lead-deepseek', wireModelId: 'deepseek-v4', harness: 'codex-cli', metadataRevision: LEAD_DEPLOYMENT.factsRevision }],
      processGeneration: 3,
    });
    const response = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/lead-deepseek/v1/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${leadToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5-codex', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }] }),
    });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.error.type, 'invalid_request_error');
    assert.equal(typeof body.error.code, 'string');
    assert.equal(requests.length, 0, 'model rejection must happen before any upstream request');

    const discovery = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/lead-deepseek/v1/models`, {
      headers: { authorization: `Bearer ${leadToken}` },
    });
    assert.equal(discovery.status, 200);
    const catalog = await discovery.json();
    assert.equal(catalog.models.length, 1);
    assert.deepEqual(Object.keys(catalog.models[0]).sort(), [
      'apply_patch_tool_type', 'base_instructions', 'context_window', 'default_reasoning_level', 'description', 'display_name',
      'experimental_supported_tools', 'input_modalities', 'max_context_window', 'priority', 'shell_type', 'slug',
      'supported_in_api', 'supported_reasoning_levels', 'support_verbosity', 'supports_reasoning_summary_parameter',
      'supports_search_tool', 'truncation_policy', 'visibility',
    ].sort());
    assert.equal(catalog.models[0].slug, 'deepseek-v4');
    assert.equal(catalog.models[0].max_context_window, LEAD_DEPLOYMENT.contextTokens);
    assert.equal(catalog.models[0].base_instructions.includes('Provider model served by the exact'), false);
    assert.deepEqual(catalog.models[0].supported_reasoning_levels, [
      { effort: 'low', description: 'low' }, { effort: 'medium', description: 'medium' },
    ]);
    assert.equal(requests.length, 0, 'local model discovery must not call the provider');
  });

  it('authenticated routed Codex Responses lead filters historical AdditionalTools before chat translation', async () => {
    requests.length = 0;
    const leadToken = `ctml_${'f'.repeat(32)}`;
    tokensMod.registerLeadToken({
      token: leadToken, ctmSessionId: 'codex-history-session', aliases: ['lead-deepseek'],
      bindings: [{ alias: 'lead-deepseek', wireModelId: 'deepseek-v4', harness: 'codex-cli', metadataRevision: LEAD_DEPLOYMENT.factsRevision }],
      processGeneration: 7, purpose: 'routed-primary', harness: 'codex-cli',
    });
    const response = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/lead-deepseek/v1/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${leadToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-v4', tools: [{ type: 'function', name: 'current_tool', parameters: {} }],
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'keep me' }] },
          { type: 'additional_tools', role: 'developer', tools: [{ type: 'function', name: 'old_tool', parameters: { sentinel: 'synthetic' } }], id: 'source-id' },
        ],
      }),
    });
    assert.equal(response.status, 200);
    const upstream = requests.find((request) => request.url === '/v1/chat/completions');
    assert.ok(upstream);
    assert.equal(JSON.stringify(upstream.body).includes('old_tool'), false);
    assert.equal(JSON.stringify(upstream.body).includes('keep me'), true);
    assert.equal(JSON.stringify(upstream.body).includes('current_tool'), true);
  });

  it('malformed historical declaration is refused without contacting upstream', async () => {
    requests.length = 0;
    const leadToken = `ctml_${'a'.repeat(32)}`;
    tokensMod.registerLeadToken({
      token: leadToken, ctmSessionId: 'codex-history-invalid', aliases: ['lead-deepseek'],
      bindings: [{ alias: 'lead-deepseek', wireModelId: 'deepseek-v4', harness: 'codex-cli', metadataRevision: LEAD_DEPLOYMENT.factsRevision }],
      processGeneration: 8, purpose: 'routed-primary', harness: 'codex-cli',
    });
    const response = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/lead-deepseek/v1/responses`, {
      method: 'POST', headers: { authorization: `Bearer ${leadToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-v4', tools: [], input: [{ type: 'additional_tools', role: 'developer', tools: [], unsafe: 'sentinel' }] }),
    });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.error.reason, 'historical_tool_declaration_invalid');
    assert.equal(JSON.stringify(body).includes('sentinel'), false);
    assert.equal(requests.length, 0);
  });

  it('routed Codex Responses passthrough removes old declaration and preserves current tools and input', async () => {
    requests.length = 0;
    const deployment = { ...LEAD_DEPLOYMENT, providerId: 'lead-responses', routeId: 'lead-responses', protocol: 'openai-responses' };
    const leadToken = `ctml_${'b'.repeat(32)}`;
    tokensMod.registerLeadToken({
      token: leadToken, ctmSessionId: 'codex-responses-history', aliases: ['lead-responses'],
      bindings: [{ alias: 'lead-responses', wireModelId: 'deepseek-v4', harness: 'codex-cli', metadataRevision: deployment.factsRevision }],
      processGeneration: 9, purpose: 'routed-primary', harness: 'codex-cli',
    });
    const response = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/lead-responses/v1/responses`, {
      method: 'POST', headers: { authorization: `Bearer ${leadToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-v4', tools: [{ type: 'function', name: 'current_response_tool', parameters: { type: 'object' } }],
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'preserve this input' }] },
          { type: 'additional_tools', role: 'developer', tools: [{ type: 'function', name: 'old_response_tool', parameters: { sentinel: 'synthetic-schema' } }], id: 'historical-source-id' },
        ],
      }),
    });
    assert.equal(response.status, 200);
    const upstream = requests.find((request) => request.url === '/v1/responses');
    assert.ok(upstream);
    assert.equal(upstream.raw.includes('historical-source-id'), false);
    assert.equal(upstream.raw.includes('synthetic-schema'), false);
    assert.equal(upstream.body.tools[0].name, 'current_response_tool');
    assert.equal(upstream.body.input.length, 1);
    assert.equal(upstream.body.input[0].content[0].text, 'preserve this input');
  });

  it('worker token and client trusted flag cannot activate lead-only filtering', async () => {
    requests.length = 0;
    const body = {
      model: 'deepseek-v4', tools: [{ type: 'function', name: 'worker_current_tool', parameters: {} }],
      trustedRoutedCodexLead: true,
      input: [{ type: 'additional_tools', role: 'developer', tools: [{ type: 'function', name: 'worker_old_tool', parameters: { marker: 'synthetic-schema' } }], id: 'worker-source-id' }],
    };
    const response = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/lead-responses/v1/responses`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
    const upstream = requests.find((request) => request.url === '/v1/responses');
    assert.ok(upstream);
    assert.equal(upstream.body.trustedRoutedCodexLead, true);
    assert.equal(upstream.raw.includes('worker-source-id'), true);
    assert.equal(upstream.raw.includes('synthetic-schema'), true);
    assert.equal(upstream.body.tools[0].name, 'worker_current_tool');
  });

  it('routed Codex Responses Lite without an array-valued top-level tools field is unchanged', async () => {
    requests.length = 0;
    const deployment = { ...LEAD_DEPLOYMENT, providerId: 'lead-responses', routeId: 'lead-responses', protocol: 'openai-responses' };
    const leadToken = `ctml_${'c'.repeat(32)}`;
    tokensMod.registerLeadToken({
      token: leadToken, ctmSessionId: 'codex-responses-lite', aliases: ['lead-responses'],
      bindings: [{ alias: 'lead-responses', wireModelId: 'deepseek-v4', harness: 'codex-cli', metadataRevision: deployment.factsRevision }],
      processGeneration: 10, purpose: 'routed-primary', harness: 'codex-cli',
    });
    const historical = { type: 'additional_tools', role: 'developer', tools: [{ type: 'function', name: 'lite_old_tool', parameters: { marker: 'synthetic-schema' } }], id: 'lite-source-id' };
    const response = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/lead-responses/v1/responses`, {
      method: 'POST', headers: { authorization: `Bearer ${leadToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-v4', tools: null, input: [historical] }),
    });
    assert.equal(response.status, 200);
    const upstream = requests.find((request) => request.url === '/v1/responses');
    assert.ok(upstream);
    assert.equal(upstream.raw.includes('lite-source-id'), true);
    assert.equal(upstream.raw.includes('synthetic-schema'), true);
    assert.equal(upstream.body.tools, null);
    assert.equal(upstream.body.input[0].type, 'additional_tools');
  });

  it('nullable and droppable encrypted history continue a tool turn, while ciphertext on a non-reasoning carrier refuses before upstream', async () => {
    requests.length = 0;
    let upstreamTurn = 0;
    stubControl.setChatResponseOverride(() => {
      upstreamTurn += 1;
      const body = upstreamTurn === 1
        ? {
          id: 'chatcmpl-tool',
          choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', tool_calls: [
            { id: 'call_nullable_1', type: 'function', function: { name: 'exec_command', arguments: '{"cmd":"pwd"}' } },
          ] } }],
          usage: { prompt_tokens: 2, completion_tokens: 3 },
        }
        : { id: 'chatcmpl-final', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'continued' } }], usage: { prompt_tokens: 4, completion_tokens: 2 } };
      return { contentType: 'application/json', body: JSON.stringify(body) };
    });
    const postResponses = (input) => guardedFetch(`http://127.0.0.1:${proxyPort}/r/modal/v1/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', input, tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object' } }] }),
    });
    try {
      const first = await postResponses([{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'inspect' }] }]);
      assert.equal(first.status, 200);
      const firstBody = await first.json();
      const toolCall = firstBody.output.find((item) => item.type === 'function_call');
      assert.equal(toolCall.call_id, 'call_nullable_1');
      assert.equal(toolCall.name, 'exec_command');
      assert.equal(toolCall.arguments, '{"cmd":"pwd"}');

      const supportedHistory = [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'inspect' }] },
        { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'Need one shell read.' }], encrypted_content: null },
        { type: 'function_call', call_id: toolCall.call_id, name: toolCall.name, arguments: toolCall.arguments },
        { type: 'function_call_output', call_id: toolCall.call_id, output: 'repo files' },
      ];
      const second = await postResponses(supportedHistory);
      assert.equal(second.status, 200);
      const secondBody = await second.json();
      assert.equal(secondBody.status, 'completed');
      assert.equal(secondBody.output.find((item) => item.type === 'message').content[0].text, 'continued');
      assert.equal(requests.length, 2);
      assert.equal(requests[0].body.model, 'x');
      assert.equal(requests[1].body.model, 'x');
      const replayedAssistant = requests[1].body.messages.find((message) => message.role === 'assistant');
      assert.equal(replayedAssistant.reasoning_content, 'Need one shell read.');
      assert.equal(replayedAssistant.tool_calls[0].id, 'call_nullable_1');
      assert.equal(replayedAssistant.tool_calls[0].function.name, 'exec_command');
      assert.equal(replayedAssistant.tool_calls[0].function.arguments, '{"cmd":"pwd"}');
      assert.deepEqual(requests[1].body.messages.find((message) => message.role === 'tool'), {
        role: 'tool', tool_call_id: 'call_nullable_1', content: 'repo files',
      });

      // A REASONING item's own ciphertext is droppable -- the turn proceeds, the
      // plaintext reasoning text is still replayed, nothing opaque reaches upstream.
      const droppableHistory = supportedHistory.map((item) => item.type === 'reasoning'
        ? { ...item, encrypted_content: 'OPAQUE_HISTORY_SENTINEL' } : item);
      const continued = await postResponses(droppableHistory);
      assert.equal(continued.status, 200);
      const continuedBody = await continued.json();
      assert.equal(continuedBody.status, 'completed');
      assert.equal(requests.length, 3);
      const replayedDroppableAssistant = requests[2].body.messages.find((message) => message.role === 'assistant');
      assert.equal(replayedDroppableAssistant.reasoning_content, 'Need one shell read.');
      assert.equal(JSON.stringify(requests[2].body).includes('OPAQUE_HISTORY_SENTINEL'), false);

      // Ciphertext on a NON-reasoning carrier is still refused before any
      // upstream request (only a reasoning item's own top-level field is droppable).
      const opaqueCarrier = await postResponses([{
        type: 'message', role: 'user', content: [{ type: 'input_text', text: 'inspect', encrypted_content: 'OPAQUE_HISTORY_SENTINEL' }],
      }]);
      assert.equal(opaqueCarrier.status, 400);
      const opaqueCarrierBody = await opaqueCarrier.json();
      assert.equal(opaqueCarrierBody.error.code, 'unsupported_history');
      assert.equal(JSON.stringify(opaqueCarrierBody).includes('OPAQUE_HISTORY_SENTINEL'), false);
      assert.equal(requests.length, 3, 'ciphertext on a message content part must be refused before a fourth upstream request');
    } finally {
      stubControl.setChatResponseOverride(null);
    }
  });

  it('anth (anthropic-messages only): passthrough to /v1/messages and /v1/messages/count_tokens (no /v1/v1/); responses face 502 route_not_servable', async () => {
    requests.length = 0;
    const msgResp = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/anth/v1/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(msgResp.status, 200);

    const countResp = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/anth/v1/messages/count_tokens`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(countResp.status, 200);

    const messagesHits = requests.filter((r) => r.url === '/v1/messages');
    assert.equal(messagesHits.length, 1, 'exactly one hit on /v1/messages, no /v1/v1/messages double-prefix');
    const countHits = requests.filter((r) => r.url === '/v1/messages/count_tokens');
    assert.equal(countHits.length, 1);
    assert.ok(!requests.some((r) => r.url.includes('/v1/v1/')), 'no double /v1/v1/ prefix anywhere');

    const respResp = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/anth/v1/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', input: 'hi' }),
    });
    assert.equal(respResp.status, 502);
    const respBody = await respResp.json();
    assert.equal(respBody.error.type, 'route_not_servable');
  });

  it('oai (openai-responses + openai-chat): responses face passthrough to /v1/responses; anthropic face chat-translate to /v1/chat/completions', async () => {
    requests.length = 0;
    const respResp = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/oai/v1/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }] }),
    });
    assert.equal(respResp.status, 200);
    assert.equal(requests.filter((r) => r.url === '/v1/responses').length, 1);

    const msgResp = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/oai/v1/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(msgResp.status, 200);
    assert.equal(requests.filter((r) => r.url === '/v1/chat/completions').length, 1);
  });

  it('probes: anth probes GET /v1/messages, modal probes GET /v1/models, neither with the route headers', async () => {
    requests.length = 0;
    const anthProbe = await guardedFetch(`http://127.0.0.1:${proxyPort}/_admin/routes/anth/probe`, {
      headers: { 'x-ctm-proxy-admin': adminSecret },
    });
    assert.equal(anthProbe.status, 200);
    const modalProbe = await guardedFetch(`http://127.0.0.1:${proxyPort}/_admin/routes/modal/probe`, {
      headers: { 'x-ctm-proxy-admin': adminSecret },
    });
    assert.equal(modalProbe.status, 200);
    const modalProbeBody = await modalProbe.json();
    assert.equal(modalProbeBody.reachable, true);
    const oaiProbe = await guardedFetch(`http://127.0.0.1:${proxyPort}/_admin/routes/oai/probe`, {
      headers: { 'x-ctm-proxy-admin': adminSecret },
    });
    assert.equal((await oaiProbe.json()).reachable, true);

    const anthHit = requests.find((r) => r.method === 'GET' && r.url === '/v1/messages');
    assert.ok(anthHit, 'anth probe must GET /v1/messages');
    assert.equal(anthHit.headers['x-portkey-provider'], undefined, 'probe is reachability-only: no route headers');

    const modalHit = requests.find((r) => r.method === 'GET' && r.url === '/v1/models');
    assert.ok(modalHit, 'modal probe must GET /v1/models');
    assert.equal(modalHit.headers['x-portkey-provider'], undefined, 'probe is reachability-only: no route headers');
    assert.equal(modalHit.headers['x-portkey-api-key'], undefined, 'probe must not send the Portkey key');
    const oaiHit = requests.find((r) => r.method === 'GET' && r.url === '/v1/models' && r !== modalHit);
    assert.ok(oaiHit, 'oai probe must GET /v1/models');
    assert.equal(oaiHit.headers.authorization, undefined, 'probe must not send Authorization');
  });

  it('effort: zai route.reasoningParams.low merges {thinking:{type:"enabled"}} and omits reasoning_effort', async () => {
    requests.length = 0;
    const resp = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/zai/v1/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'x',
        messages: [{ role: 'user', content: 'hi' }],
        output_config: { effort: 'low' },
      }),
    });
    assert.equal(resp.status, 200);
    const hit = requests.find((r) => r.url === '/v1/chat/completions');
    assert.ok(hit, 'zai chat-translate must hit /v1/chat/completions');
    assert.deepEqual(hit.body.thinking, { type: 'enabled' });
    assert.equal('reasoning_effort' in hit.body, false);
  });

  it('effort: box-a route.reasoningParams.medium yields reasoning_effort:"medium" for effort "high" (byte-identical to pre-change behaviour)', async () => {
    requests.length = 0;
    const resp = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/box-a/v1/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'x',
        messages: [{ role: 'user', content: 'hi' }],
        output_config: { effort: 'high' },
      }),
    });
    assert.equal(resp.status, 200);
    const hit = requests.find((r) => r.url === '/v1/chat/completions');
    assert.ok(hit);
    assert.equal(hit.body.reasoning_effort, 'medium');
  });

  // ── readable delegation ──
  // End-to-end through the REAL dispatcher: a readable Codex agent_message must
  // reach the provider as a user turn, and the collaboration call the model
  // produces must come back marked as readable plaintext on every SSE surface.
  const NEW_TASK_TEXT = 'Message Type: NEW_TASK\nTask name: /root/probe_worker\nSender: /root\nPayload:\nReply with exactly the number 51.';
  const COLLABORATION_TOOL = {
    type: 'namespace',
    name: 'collaboration',
    description: 'Tools for spawning and managing sub-agents.',
    tools: [
      { type: 'function', name: 'spawn_agent', description: 'Spawns an agent', parameters: { type: 'object', properties: {} } },
      { type: 'function', name: 'send_message', description: 'Sends a message', parameters: { type: 'object', properties: {} } },
      { type: 'function', name: 'followup_task', description: 'Follow-up task', parameters: { type: 'object', properties: {} } },
    ],
  };
  const postResponses = (payload) => guardedFetch(`http://127.0.0.1:${proxyPort}/r/modal/v1/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });

  it('the readable task reaches the provider as a user turn and the collaboration call comes back marked readable on added/done/completed', async () => {
    requests.length = 0;
    stubControl.setChatResponseOverride(({ body }) => (body.stream ? {
      contentType: 'text/event-stream',
      body: [
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_collab","function":{"name":"spawn_agent","arguments":"{\\"task_name\\":\\"probe_worker\\"}"}}]},"finish_reason":null}],"usage":null}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":null}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":4}}\n\n',
        'data: [DONE]\n\n',
      ].join(''),
    } : null));
    try {
      const response = await postResponses({
        model: 'x',
        stream: true,
        tools: [COLLABORATION_TOOL],
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] },
          { type: 'agent_message', id: 'amsg_1', author: '/root', recipient: '/root/probe_worker', content: [{ type: 'input_text', text: NEW_TASK_TEXT }] },
        ],
      });
      assert.equal(response.status, 200);
      const frames = (await response.text()).split(/\r?\n\r?\n/).filter(Boolean);
      const events = frames.map((frame) => ({
        name: frame.match(/^event: ([^\r\n]+)/m)?.[1],
        data: JSON.parse(frame.match(/^data: (.+)$/m)?.[1] || 'null'),
      }));
      const terminals = events.filter(({ name }) => ['response.failed', 'response.incomplete', 'response.completed'].includes(name));
      assert.deepEqual(terminals.map(({ name }) => name), ['response.completed']);

      const added = events.find(({ name }) => name === 'response.output_item.added').data.item;
      const done = events.find(({ name }) => name === 'response.output_item.done').data.item;
      const completed = terminals[0].data.response.output.filter((item) => item.type === 'function_call');
      assert.equal(completed.length, 1);
      for (const item of [added, done, completed[0]]) {
        assert.equal(item.name, 'spawn_agent');
        assert.equal(item.namespace, 'collaboration');
        assert.equal(item.call_id, 'call_collab');
        assert.deepEqual(item.encrypted_function_args, []);
      }
      assert.equal(done.arguments, '{"task_name":"probe_worker"}');
      assert.equal(completed[0].arguments, done.arguments);

      // The provider really received the readable task, as a user turn, with the
      // collaboration declarations flattened to chat functions.
      const hit = requests.find((request) => request.url === '/v1/chat/completions');
      assert.ok(hit, 'the translated turn must reach /v1/chat/completions');
      const userTexts = hit.body.messages.filter((message) => message.role === 'user').map((message) => message.content);
      assert.deepEqual(userTexts, ['go', NEW_TASK_TEXT]);
      assert.equal(hit.body.messages.some((message) => message.role === 'system' && String(message.content).includes('Payload:')), false);
      assert.deepEqual(hit.body.tools.map((tool) => tool.function.name), ['spawn_agent', 'send_message', 'followup_task']);
    } finally {
      stubControl.setChatResponseOverride(null);
    }
  });

  it('opaque task payloads, malformed call metadata and conflicting declarations all refuse with zero upstream requests', async () => {
    requests.length = 0;
    const cases = [
      // The payload part is ciphertext (here readable-looking, deliberately).
      {
        model: 'x',
        tools: [COLLABORATION_TOOL],
        input: [{
          type: 'agent_message', id: 'amsg_1', author: '/root', recipient: '/root/probe_worker',
          content: [
            { type: 'input_text', text: 'Message Type: NEW_TASK\nTask name: /root/probe_worker\nSender: /root\nPayload:\n' },
            { type: 'encrypted_content', encrypted_content: 'OPAQUE_TASK_SENTINEL' },
          ],
        }],
      },
      // Malformed encrypted_function_args must refuse instead of becoming {}.
      {
        model: 'x',
        tools: [COLLABORATION_TOOL],
        input: [{ type: 'function_call', call_id: 'call_1', name: 'spawn_agent', encrypted_function_args: 'SYNTHETIC_OPAQUE' }],
      },
      // A flattening collision on a collaboration member would misroute the call.
      {
        model: 'x',
        tools: [COLLABORATION_TOOL],
        input: [{
          type: 'additional_tools', role: 'developer',
          tools: [{ type: 'namespace', name: 'collaboration_helpers', tools: [{ type: 'function', name: 'spawn_agent', parameters: { type: 'object' } }] }],
        }],
      },
      // A declaration container is a developer item; a user item claiming the type
      // must not be trusted as one.
      {
        model: 'x',
        tools: [COLLABORATION_TOOL],
        input: [{
          type: 'additional_tools', role: 'user',
          tools: [{ type: 'namespace', name: 'collaboration', tools: [{ type: 'function', name: 'spawn_agent', parameters: { type: 'object' } }] }],
        }],
      },
      // A recognized attribution envelope with an empty Payload tail carries no task.
      {
        model: 'x',
        tools: [COLLABORATION_TOOL],
        input: [{
          type: 'agent_message', id: 'amsg_2', author: '/root', recipient: '/root/probe_worker',
          content: [{ type: 'input_text', text: 'Message Type: NEW_TASK\nTask name: /root/probe_worker\nSender: /root\nPayload:\n' }],
        }],
      },
    ];
    for (const payload of cases) {
      const response = await postResponses(payload);
      assert.equal(response.status, 400);
      const body = await response.json();
      assert.equal(body.error.type, 'invalid_request_error');
      assert.equal(typeof body.error.code, 'string');
      assert.equal(typeof body.error.itemIndex, 'number');
      assert.equal(typeof body.error.field, 'string');
      assert.equal(typeof body.error.itemType, 'string');
      assert.equal(collaborationCodec.DIAGNOSTIC_FIELDS.includes(body.error.field), true, `field ${body.error.field}`);
      assert.equal(collaborationCodec.REPORTED_ITEM_TYPES.includes(body.error.itemType), true, `itemType ${body.error.itemType}`);
      assert.equal(JSON.stringify(body).includes('OPAQUE_TASK_SENTINEL'), false);
      assert.equal(JSON.stringify(body).includes('SYNTHETIC_OPAQUE'), false);
    }
    assert.equal(requests.length, 0, 'a refused collaboration request must not dial the provider');
  });

  // ── safeguards negotiation ──
  // Through the REAL dispatcher and a local upstream: an unsupported translated
  // safeguards request negotiates before any provider call or budget reservation, while
  // native/Responses/count paths and the exact wire bytes keep their behaviour.
  const postMessages = (alias, payload, headers = {}) => guardedFetch(`http://127.0.0.1:${proxyPort}/r/${alias}/v1/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
  const ANTHROPIC_SSE_FRAMES = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_sse_1","type":"message","role":"assistant","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","safeguard_results":[{"type":"auto_mode","allowed":true}]},"usage":{"output_tokens":1}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ].join('');

  it('a translated safeguards request refuses 400 with the exact envelope and zero provider calls (stream/non-stream, null/empty/object)', async () => {
    requests.length = 0;
    for (const stream of [undefined, false, true]) {
      for (const safeguards of [null, [], {}, { mode: 'server' }]) {
        const response = await postMessages('modal', {
          model: 'x',
          messages: [{ role: 'user', content: 'hi' }],
          ...(stream === undefined ? {} : { stream }),
          safeguards,
        });
        assert.equal(response.status, 400, `stream=${stream} safeguards=${JSON.stringify(safeguards)}`);
        assert.deepEqual(await response.json(), SAFEGUARDS_REFUSAL);
      }
    }
    assert.equal(requests.length, 0, 'the negotiation must not dial any provider');
  });

  it('nested text, a classifier_context copy and count_tokens are not this feature', async () => {
    requests.length = 0;
    const nested = await postMessages('modal', {
      model: 'x',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'safeguards: server-side auto-mode review' }] }],
    });
    assert.equal(nested.status, 200);
    const contextOnly = await postMessages('modal', {
      model: 'x',
      messages: [{ role: 'user', content: 'hi' }],
      classifier_context: { safeguards: { mode: 'server' } },
    });
    assert.equal(contextOnly.status, 200);
    assert.equal(requests.filter((r) => r.url === '/v1/chat/completions').length, 2);

    const countHits = requests.length;
    const countTokens = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/modal/v1/messages/count_tokens`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }], safeguards: {} }),
    });
    assert.equal(countTokens.status, 200, 'count_tokens keeps its local-estimate behaviour');
    assert.equal(typeof (await countTokens.json()).input_tokens, 'number');
    assert.equal(requests.length, countHits, 'count_tokens makes no provider call');
  });

  it('the negotiated 400 reserves no budget (a one-request allowance still admits the ordinary retry) and a wrong model keeps its 403', async () => {
    requests.length = 0;
    const budgetToken = tokensMod.mintWorkerToken({
      ctmSessionId: 'auto-mode-budget-sess',
      aliases: ['modal'],
      ttlMs: 60000,
      generation: 1,
      modelId: 'x',
      routeId: 'modal',
      harness: 'claude-code',
      policy: {
        revision: 'auto-mode-v1',
        maxProviderRequests: 1,
        maxOutputTokensTotal: 4096,
        maxOutputTokensPerRequest: 512,
        maxConsecutiveTruncationsNoAction: 2,
        deadlineMs: 60000,
      },
    });
    const post = (payload) => guardedFetch(`http://127.0.0.1:${proxyPort}/r/modal/v1/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${budgetToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });

    const refused = await post({ model: 'x', messages: [{ role: 'user', content: 'hi' }], safeguards: {} });
    assert.equal(refused.status, 400);
    assert.deepEqual(await refused.json(), SAFEGUARDS_REFUSAL);
    assert.equal(requests.length, 0);
    const afterRefusal = tokensMod.budgetSnapshot(budgetToken);
    assert.equal(afterRefusal.requestCount, 0);
    assert.equal(afterRefusal.reservedOutputTokens, 0);

    const wrongModel = await post({ model: 'other', messages: [{ role: 'user', content: 'hi' }], safeguards: {} });
    assert.equal(wrongModel.status, 403, 'a token identity mismatch is refused before the negotiation');
    assert.deepEqual(await wrongModel.json(), { type: 'error', error: { type: 'worker_token_binding_mismatch', message: 'worker_token_binding_mismatch' } });
    assert.equal(requests.length, 0);

    const retry = await post({ model: 'x', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(retry.status, 200, 'the one-request allowance still admits the ordinary retry');
    assert.equal(requests.filter((r) => r.url === '/v1/chat/completions').length, 1);
    assert.equal(tokensMod.budgetSnapshot(budgetToken).requestCount, 1);
  });

  it('authentication is decided before the negotiation (no token -> 401, zero provider calls)', async () => {
    requests.length = 0;
    const noAuth = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/modal/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [], safeguards: {} }),
    });
    assert.equal(noAuth.status, 401);
    assert.equal((await noAuth.json()).error.type, 'authentication_error');
    const unknownToken = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/modal/v1/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ctmw_${'f'.repeat(32)}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [], safeguards: {} }),
    });
    assert.equal(unknownToken.status, 401);
    assert.equal(requests.length, 0);
  });

  it('a native request keeps its unknown fields, tool ids, exact bytes and the client safeguards, and the upstream JSON bytes come back verbatim', async () => {
    const sent = '{"model":"x","max_tokens":64,"messages":[{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_exact_1","content":"ok"}]}],"tools":[{"name":"probe_tool","input_schema":{"type":"object"}}],"safeguards":{"option":"server"},"metadata":{"unknown_future_field":[1,2,3]}}';
    const upstreamJson = '{"id":"msg_native_1","type":"message","role":"assistant","content":[{"type":"tool_use","id":"toolu_exact_1","name":"probe_tool","input":{"a":1}}],"usage":{"input_tokens":1,"output_tokens":1}}';
    requests.length = 0;
    stubControl.setMessagesResponseOverride(() => ({ status: 200, contentType: 'application/json', body: upstreamJson }));
    try {
      const response = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/anth/v1/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: sent,
      });
      assert.equal(response.status, 200);
      assert.equal(await response.text(), upstreamJson, 'native response bytes are relayed unmodified');
      assert.equal(requests.length, 1);
      assert.equal(requests[0].raw, sent, 'native request bytes reach the provider unmodified');
      assert.deepEqual(requests[0].body.safeguards, { option: 'server' }, 'a native route keeps asking: the field is never stripped');
      assert.equal(requests[0].body.messages[0].content[0].tool_use_id, 'toolu_exact_1');
    } finally {
      stubControl.setMessagesResponseOverride(null);
    }
  });

  it('native SSE bytes (including safeguard_results, the final delta and stop) are relayed unmodified', async () => {
    requests.length = 0;
    stubControl.setMessagesResponseOverride(() => ({ status: 200, contentType: 'text/event-stream', body: ANTHROPIC_SSE_FRAMES }));
    try {
      const response = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/anth/v1/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'x', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(response.status, 200);
      assert.match(String(response.headers.get('content-type')), /text\/event-stream/);
      assert.equal(await response.text(), ANTHROPIC_SSE_FRAMES);
      assert.equal(requests.length, 1);
    } finally {
      stubControl.setMessagesResponseOverride(null);
    }
  });

  it('an upstream 400 error body on a native route is preserved verbatim', async () => {
    const upstreamError = '{"type":"error","error":{"type":"invalid_request_error","message":"private upstream detail"}}';
    requests.length = 0;
    stubControl.setMessagesResponseOverride(() => ({ status: 400, contentType: 'application/json', body: upstreamError }));
    try {
      const response = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/anth/v1/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(response.status, 400);
      assert.equal(await response.text(), upstreamError);
      assert.equal(requests.length, 1);
    } finally {
      stubControl.setMessagesResponseOverride(null);
    }
  });

  it('caller and configured beta tokens survive the native route once each, caller-first, under one canonical header', async () => {
    requests.length = 0;
    const response = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/anth-beta/v1/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'anthropic-beta': 'client-beta-1, client-beta-2, dangerous-tool-use-2025-01-01',
      },
      body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(response.status, 200);
    const hit = requests.find((r) => r.url === '/v1/messages');
    assert.ok(hit, 'the native route must reach the provider');
    // Exact order, not just membership: the caller's own tokens keep their wire order even
    // though the configured route beta is the copy Object.assign landed on the header.
    assert.equal(hit.headers['anthropic-beta'], 'client-beta-1,client-beta-2,dangerous-tool-use-2025-01-01,configured-route-beta');
    const betas = String(hit.headers['anthropic-beta']).split(',').map((part) => part.trim());
    assert.equal(new Set(betas).size, betas.length, 'a duplicate case spelling of the beta header must not repeat a token');
    assert.equal(hit.headers['x-portkey-api-key'], 'pk-test', 'other configured headers keep precedence');
    assert.equal(hit.headers.authorization, undefined);
  });

  it('OAuth route resolution unions the caller beta and adds oauth-2025-04-20 exactly once', async () => {
    requests.length = 0;
    routesMod.setOauthLegacyBaseUrlForTests(`http://127.0.0.1:${stubPort}${STUB_PREFIX}/v1`);
    const oauthToken = tokensMod.mintWorkerToken({
      ctmSessionId: 'oauth-beta-sess',
      aliases: [routesMod.ANTHROPIC_OAUTH_ALIAS],
      ttlMs: 60000,
    });
    try {
      const response = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/${routesMod.ANTHROPIC_OAUTH_ALIAS}/v1/messages`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${oauthToken}`,
          'content-type': 'application/json',
          'anthropic-beta': 'client-beta-1,oauth-2025-04-20-preview',
        },
        body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(response.status, 200);
      const hit = requests.find((r) => r.url === '/v1/messages');
      assert.ok(hit);
      // Existing caller tokens keep their order; the OAuth singleton is appended last.
      assert.equal(hit.headers['anthropic-beta'], 'client-beta-1,oauth-2025-04-20-preview,oauth-2025-04-20');
      const betas = String(hit.headers['anthropic-beta']).split(',').map((part) => part.trim());
      assert.equal(new Set(betas).size, betas.length);
      assert.equal(hit.headers.authorization, 'Bearer sk-ant-' + 'oat-face-selection-fixture');
    } finally {
      routesMod.setOauthLegacyBaseUrlForTests(null);
    }
  });

  it('the Responses face is outside the negotiation (its native request keeps asking)', async () => {
    requests.length = 0;
    const response = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/oai/v1/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'x',
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
        safeguards: { option: 'server' },
      }),
    });
    assert.equal(response.status, 200);
    const hit = requests.find((r) => r.url === '/v1/responses');
    assert.ok(hit);
    assert.deepEqual(hit.body.safeguards, { option: 'server' });
  });

  // ── review-request diagnostics ──
  // Exactly one bounded diagnostic per review-requested generation, and nothing at all for
  // every other request. The translated cycle answers with CTM's own fixed 400, so its
  // result is `unsupported`; the native cycle reports only what the wire carried.
  const autoReviewLines = (lines) => lines.filter((line) => line.startsWith('[model-proxy] auto_review '));

  // Scoped console.log capture -- restored in a finally, so a failure never silences logs.
  async function withConsoleLogSpy(fn) {
    const original = console.log;
    const lines = [];
    console.log = (...args) => { lines.push(args.join(' ')); };
    try {
      await fn(lines);
    } finally {
      console.log = original;
    }
  }

  it('the translated negotiation logs exactly one routed/translated line and still dials nothing', async () => {
    requests.length = 0;
    await withConsoleLogSpy(async (lines) => {
      const response = await postMessages('modal', { model: 'x', messages: [{ role: 'user', content: 'hi' }], safeguards: {} });
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), SAFEGUARDS_REFUSAL);
      assert.deepEqual(autoReviewLines(lines), [
        // No claude-cli user-agent on this request -> scope=unknown; the refusal itself is
        // always conversation-scoped.
        '[model-proxy] auto_review path=routed transport=translated status=400 results=unsupported completion=complete class=unknown review=requested refusal=conversation scope=unknown',
      ]);
    });
    assert.equal(requests.length, 0, 'the negotiation never dials a provider');
  });

  it('a beta-only translated request (no safeguards field) refuses the same way and reserves no budget', async () => {
    requests.length = 0;
    const response = await postMessages('modal', {
      model: 'x',
      messages: [{ role: 'user', content: 'hi' }],
    }, { 'anthropic-beta': 'dangerous-tool-use-2026-09-03' });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), SAFEGUARDS_REFUSAL);
    assert.equal(requests.length, 0, 'a beta-only refusal never dials a provider');
  });

  it('the refusal line carries refusal=conversation and the class derived from the caller\'s own headers', async () => {
    requests.length = 0;
    await withConsoleLogSpy(async (lines) => {
      const response = await postMessages('modal',
        { model: 'x', messages: [{ role: 'user', content: 'hi' }], safeguards: {} },
        { 'x-claude-code-agent-id': 'agent_refusal_1' });
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), SAFEGUARDS_REFUSAL);
      assert.deepEqual(autoReviewLines(lines), [
        '[model-proxy] auto_review path=routed transport=translated status=400 results=unsupported completion=complete class=subagent review=requested refusal=conversation scope=unknown',
      ]);
    });
    assert.equal(requests.length, 0, 'the negotiation never dials a provider');
  });

  it('a native passthrough review request logs exactly one routed/native line reporting presence', async () => {
    requests.length = 0;
    stubControl.setMessagesResponseOverride(() => ({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: 'msg_native_relay',
        type: 'message',
        role: 'assistant',
        content: [],
        safeguard_results: [{ type: 'auto_mode', allowed: true }],
      }),
    }));
    try {
      await withConsoleLogSpy(async (lines) => {
        const response = await postMessages('anth', {
          model: 'x', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }], safeguards: { option: 'server' },
        });
        assert.equal(response.status, 200);
        await response.json();
        assert.deepEqual(autoReviewLines(lines), [
          '[model-proxy] auto_review path=routed transport=native status=200 results=present completion=complete class=unknown review=requested refusal=none scope=none',
        ]);
      });
      assert.equal(requests.filter((r) => r.url === '/v1/messages').length, 1);
      // The observation is read-only: the field is still on the wire for the provider.
      const sent = JSON.parse(requests.find((r) => r.url === '/v1/messages').raw);
      assert.deepEqual(sent.safeguards, { option: 'server' });
    } finally {
      stubControl.setMessagesResponseOverride(null);
    }
  });

  it('an ordinary, count_tokens, unauthenticated or Responses request logs no diagnostic', async () => {
    requests.length = 0;
    await withConsoleLogSpy(async (lines) => {
      const ordinary = await postMessages('anth', { model: 'x', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] });
      assert.equal(ordinary.status, 200);
      await ordinary.json();

      const countTokens = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/anth/v1/messages/count_tokens`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }], safeguards: {} }),
      });
      // count_tokens keeps whatever behaviour this route already had (pins the exact
      // 200 for a translated route); it is never the review negotiation.
      assert.notEqual(countTokens.status, 400, `count_tokens must not negotiate the review: ${countTokens.status}`);
      await countTokens.text();

      const unauthenticated = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/anth/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'x', messages: [], safeguards: {} }),
      });
      assert.equal(unauthenticated.status, 401);
      await unauthenticated.json();

      // The Responses face is not one of the three cycles this diagnostic covers.
      const responses = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/oai/v1/responses`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'x',
          input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
          safeguards: { option: 'server' },
        }),
      });
      assert.equal(responses.status, 200);
      await responses.text();

      assert.deepEqual(autoReviewLines(lines), []);
    });
    assert.equal(requests.filter((r) => r.url === '/v1/chat/completions').length, 0, 'nothing was translated');
  });

  it('the native relay keeps the client\'s exact query (generation and count_tokens) and the translator never sees it', async () => {
    requests.length = 0;
    // `beta=true` is what the installed client itself sends; the encoded extension value is
    // carried as data. The native upstream must receive both, byte for byte.
    const query = '?beta=true&future_extension=%2B&redirect=%2F%2Fevil.example%2Fv1%2Fmessages';
    const generation = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/anth/v1/messages${query}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(generation.status, 200);
    await generation.json();

    const counted = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/anth/v1/messages/count_tokens${query}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(counted.status, 200);
    await counted.json();

    const nativeHits = requests.filter((r) => r.url.startsWith('/v1/messages'));
    assert.deepEqual(nativeHits.map((r) => r.url), [
      `/v1/messages${query}`,
      `/v1/messages/count_tokens${query}`,
    ], 'the native upstream receives the client query verbatim, on the configured route host only');

    // The translated cycle owns its own upstream path: the Anthropic-face query is never
    // carried onto a chat/completions request (it is not a chat/completions parameter).
    const translated = await guardedFetch(`http://127.0.0.1:${proxyPort}/r/modal/v1/messages${query}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(translated.status, 200);
    await translated.json();
    const chatHit = requests.find((r) => r.url.startsWith('/v1/chat/completions'));
    assert.ok(chatHit, 'the translated cycle still dials its own path');
    assert.equal(chatHit.url, '/v1/chat/completions', 'the client query must not reach the translated wire');
  });
});
