'use strict';

// Usage-log coverage for the dsh harness.
//
// End to end through the REAL dispatcher and a REAL port bind (hence tests-integration/): a stub
// upstream serves one anthropic-messages SSE turn, the proxy is booted with a private data directory,
// and the dsh lead token registered over the admin channel is the only one that produces a usage row.
// The negative cases are asserted through the SAME completion point the writer runs in: the proxy's own
// `[model-proxy] req alias=…` line for that request is emitted by the same `finally` block immediately
// after the (skipped) write, so once it is observed the write decision has been made — the bounded
// window below only has to cover the fs call itself.
//
// The row is the seam with the ledger-side parser, so the assertions are on the FILE: the exact counts
// the stub sent, exactly one line, and no token, API key or prompt text anywhere in it.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const proxy = require('../oauth-proxy');
const modelRoutes = require('../lib/model-proxy/routes');
const workerTokens = require('../lib/model-proxy/tokens');
const leadWorkerPicks = require('../lib/model-proxy/lead-worker-picks');
const deploymentFacts = require('@memda/shared/coding-model-deployment');

const { pickPortNumber } = require('../tests/helpers/server-fixture');
const { waitFor } = require('../../../tools/wait-for');
const { testFetch } = require('../../../tools/test-http');

const ADMIN_SECRET = 'dsh-usage-admin-secret';
const STUB_API_KEY = 'sk-stub-api-key-do-not-log-9f3c';
const PROMPT_SENTINEL = 'dsh-usage-prompt-sentinel-4b71';
const DSH_SESSION_ID = 'dsh-usage-integration-dsh';
const PLAIN_SESSION_ID = 'dsh-usage-integration-plain';
const WORKER_SESSION_ID = 'dsh-usage-integration-worker';

const ALIAS = {
  dsh: 'dsh-usage-route-dsh',
  plain: 'dsh-usage-route-plain',
  worker: 'dsh-usage-route-worker',
};
const MODEL = {
  dsh: 'stub-model-dsh',
  plain: 'stub-model-plain',
  worker: 'stub-model-worker',
};
const FACTS_REVISION = {
  dsh: '1'.repeat(64),
  plain: '2'.repeat(64),
  worker: '3'.repeat(64),
};

// The stub's SSE turn: the counts here are the ones the contract row must carry.
const STUB_USAGE = { input_tokens: 111, cache_read_input_tokens: 22, cache_creation_input_tokens: 33, output_tokens: 44 };

let dataDir = null;
let upstream = null;
let upstreamPort = null;
let proxyServer = null;
let proxyPort = null;
let consoleLines = [];
let originalConsoleLog = null;

function usagePath(ctmSessionId) {
  return path.join(dataDir, 'dsh-usage', `${ctmSessionId}.jsonl`);
}

function readRows(ctmSessionId) {
  const file = usagePath(ctmSessionId);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function sseFrames(model) {
  return [
    `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_stub_1', type: 'message', role: 'assistant', model, content: [], usage: { input_tokens: STUB_USAGE.input_tokens, output_tokens: 0, cache_read_input_tokens: STUB_USAGE.cache_read_input_tokens, cache_creation_input_tokens: STUB_USAGE.cache_creation_input_tokens } } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: STUB_USAGE.output_tokens } })}\n\n`,
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ].join('');
}

function deployment(routeId, wireModelId, factsRevision) {
  return { version: 1, providerId: routeId, routeId, wireModelId, identityId: wireModelId, factsRevision,
    protocol: 'anthropic-messages', contextTokens: 65536, inputTokens: null, maxOutputTokens: 4096,
    limitsSource: 'deployment-override', sourceKey: `fixture-${routeId}`, observedAt: '2026-10-14T00:00:00.000Z',
    inputModalities: ['text'], toolCalling: null, reasoningLevels: ['low', 'medium'] };
}

function routeRow(alias, deploymentRow) {
  return {
    id: alias, type: 'anthropic', base_url: `http://127.0.0.1:${upstreamPort}/v1`,
    upstream_apis: ['anthropic-messages'],
    // The stub's API key rides the route headers, exactly as a real provider route's key does, so the
    // "no secret in the file" assertion below is about a key that genuinely flowed through the proxy.
    headers: { 'x-api-key': STUB_API_KEY, 'x-route-id': alias },
    ca_cert_pem: null, max_output_tokens: null, reasoning_field: null, reasoning_effort_default: null,
    reasoning_params: { low: {}, medium: {}, high: {}, xhigh: {}, off: {} },
    model_deployments: [deploymentRow],
    metadata_revision: deploymentFacts.modelDeploymentsHash([deploymentRow]),
  };
}

function postAdmin(pathName, body) {
  return testFetch(`http://127.0.0.1:${proxyPort}${pathName}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-ctm-proxy-admin': ADMIN_SECRET },
    body: JSON.stringify(body),
  });
}

function leadRegistration({ token, ctmSessionId, alias, model, factsRevision, usageLog }) {
  return {
    kind: 'lead', token, ctmSessionId, aliases: [alias],
    bindings: [{ alias, wireModelId: model, harness: 'claude-code', metadataRevision: factsRevision }],
    processGeneration: 1, purpose: 'routed-primary', delegateScope: true, harness: 'claude-code',
    ...(usageLog ? { usageLog } : {}),
  };
}

function sendTurn({ token, alias, model, stream = true }) {
  return testFetch(`http://127.0.0.1:${proxyPort}/r/${alias}/v1/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, max_tokens: 64, stream, messages: [{ role: 'user', content: PROMPT_SENTINEL }] }),
  });
}

// The proxy's own completion line for THIS request — emitted by the same `finally` block the usage
// writer runs in. Observing it proves the write decision for that request has already been made.
async function awaitRequestLog(alias) {
  return waitFor(() => consoleLines.some((line) => line.includes(`alias=${alias}`) && line.includes('status=200')),
    { label: `proxy log line for ${alias}` });
}

// A bounded observation window for the NEGATIVE cases: the write is initiated (or not) in the same tick
// that this request's log line is emitted, so a file that has not appeared after this window is not
// pending, it was never written.
function settle(ms = 250) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-usage-integration-'));
  originalConsoleLog = console.log;
  console.log = (...args) => { consoleLines.push(args.join(' ')); };

  upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) || {}; } catch { /* the stub only reads the model back */ }
      if (body.stream === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.end(sseFrames(body.model || MODEL.dsh));
        return;
      }
      // A plain JSON turn with NO usage block: the one shape that must honestly record nothing.
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_stub_json', type: 'message', role: 'assistant', model: body.model || MODEL.dsh,
        content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }));
    });
  });
  upstreamPort = await pickPortNumber();
  await new Promise((resolve) => upstream.listen(upstreamPort, '127.0.0.1', resolve));

  modelRoutes.resetRoutes();
  workerTokens.resetTokens();
  leadWorkerPicks.setPicks([]);

  proxyPort = await pickPortNumber();
  proxyServer = await proxy.start({ port: proxyPort, adminSecret: ADMIN_SECRET, dataDir,
    resolveOauthToken: async () => ({ token: 'sk-ant-' + 'oat-dsh-usage-fixture' }) });

  const routesResponse = await postAdmin('/_admin/routes', { routes: [
    routeRow(ALIAS.dsh, deployment(ALIAS.dsh, MODEL.dsh, FACTS_REVISION.dsh)),
    routeRow(ALIAS.plain, deployment(ALIAS.plain, MODEL.plain, FACTS_REVISION.plain)),
    routeRow(ALIAS.worker, deployment(ALIAS.worker, MODEL.worker, FACTS_REVISION.worker)),
  ] });
  assert.equal(routesResponse.status, 204, await routesResponse.text());
});

after(async () => {
  if (originalConsoleLog) console.log = originalConsoleLog;
  if (proxyServer) await new Promise((resolve) => proxyServer.close(resolve));
  if (upstream) await new Promise((resolve) => upstream.close(resolve));
  modelRoutes.resetRoutes();
  workerTokens.resetTokens();
  leadWorkerPicks.setPicks([]);
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('dsh usage rows through the real proxy', () => {
  it('writes exactly one row, with the stub counts, for a stubbed SSE turn on a dsh lead token', async () => {
    const dshToken = `ctml_${'a'.repeat(32)}`;
    const registered = await postAdmin('/_admin/tokens', leadRegistration({
      token: dshToken, ctmSessionId: DSH_SESSION_ID, alias: ALIAS.dsh, model: MODEL.dsh,
      factsRevision: FACTS_REVISION.dsh, usageLog: 'dsh',
    }));
    assert.equal(registered.status, 200, await registered.text());
    // The mark travelled all the way to the proxy's registry — the writer's gate reads it there.
    assert.equal(workerTokens.leadTokenBinding(dshToken).usageLog, 'dsh');

    const response = await sendTurn({ token: dshToken, alias: ALIAS.dsh, model: MODEL.dsh });
    assert.equal(response.status, 200);
    await response.text();

    await waitFor(() => readRows(DSH_SESSION_ID).length === 1, { label: 'one dsh usage row' });
    const rows = readRows(DSH_SESSION_ID);
    assert.equal(rows.length, 1, 'exactly one row per completed request');
    assert.deepEqual(Object.keys(rows[0]), ['ts', 'requestId', 'model', 'input_tokens', 'output_tokens',
      'cache_read_input_tokens', 'cache_creation_input_tokens'], 'exactly the ledger contract fields');
    assert.equal(rows[0].model, MODEL.dsh);
    assert.equal(rows[0].input_tokens, STUB_USAGE.input_tokens);
    assert.equal(rows[0].output_tokens, STUB_USAGE.output_tokens);
    assert.equal(rows[0].cache_read_input_tokens, STUB_USAGE.cache_read_input_tokens);
    assert.equal(rows[0].cache_creation_input_tokens, STUB_USAGE.cache_creation_input_tokens);
    assert.equal(typeof rows[0].ts, 'string');
    assert.equal(typeof rows[0].requestId, 'string');

    // No secret ever reaches the file — not the token, not the route's key, not the prompt.
    const raw = fs.readFileSync(usagePath(DSH_SESSION_ID), 'utf8');
    for (const needle of [dshToken, 'ctml_', STUB_API_KEY, PROMPT_SENTINEL, 'Bearer', 'sk-ant-oat']) {
      assert.equal(raw.includes(needle), false, `dsh-usage must not contain ${needle}`);
    }

    // The file/dir modes are the writer's own contract — re-asserted here on the real path.
    assert.equal(fs.statSync(path.join(dataDir, 'dsh-usage')).mode & 0o777, 0o700);
    assert.equal(fs.statSync(usagePath(DSH_SESSION_ID)).mode & 0o777, 0o600);
  });

  it('writes nothing for a non-dsh lead token and nothing for a worker token', async () => {
    const plainToken = `ctml_${'b'.repeat(32)}`;
    const plainRegistered = await postAdmin('/_admin/tokens', leadRegistration({
      token: plainToken, ctmSessionId: PLAIN_SESSION_ID, alias: ALIAS.plain, model: MODEL.plain,
      factsRevision: FACTS_REVISION.plain,
    }));
    assert.equal(plainRegistered.status, 200, await plainRegistered.text());
    assert.equal(Object.hasOwn(workerTokens.leadTokenBinding(plainToken), 'usageLog'), false);
    const plainResponse = await sendTurn({ token: plainToken, alias: ALIAS.plain, model: MODEL.plain });
    assert.equal(plainResponse.status, 200);
    await plainResponse.text();
    await awaitRequestLog(ALIAS.plain);
    await settle();
    assert.equal(fs.existsSync(usagePath(PLAIN_SESSION_ID)), false, 'a non-dsh lead token writes no row');

    const workerToken = workerTokens.mintWorkerToken({ ctmSessionId: WORKER_SESSION_ID, aliases: [ALIAS.worker], ttlMs: 60000 });
    const workerResponse = await sendTurn({ token: workerToken, alias: ALIAS.worker, model: MODEL.worker });
    assert.equal(workerResponse.status, 200);
    await workerResponse.text();
    await awaitRequestLog(ALIAS.worker);
    await settle();
    assert.equal(fs.existsSync(usagePath(WORKER_SESSION_ID)), false, 'a worker token writes no row');
  });

  it('writes nothing for a 200 without usage, and nothing for a refused request', async () => {
    const token = `ctml_${'c'.repeat(32)}`;
    const noUsageSession = 'dsh-usage-integration-no-usage';
    const registered = await postAdmin('/_admin/tokens', leadRegistration({
      token, ctmSessionId: noUsageSession, alias: ALIAS.dsh, model: MODEL.dsh,
      factsRevision: FACTS_REVISION.dsh, usageLog: 'dsh',
    }));
    assert.equal(registered.status, 200, await registered.text());

    // A 2xx turn the upstream answered with no usage block: there is nothing honest to record, so the
    // `telemetry.usage` half of the gate is what must hold the row back.
    const noUsage = await sendTurn({ token, alias: ALIAS.dsh, model: MODEL.dsh, stream: false });
    assert.equal(noUsage.status, 200, await noUsage.text());
    await awaitRequestLog(ALIAS.dsh);
    await settle();
    assert.equal(fs.existsSync(usagePath(noUsageSession)), false, 'a 200 without usage writes no row');

    // A model outside the token's exact deployment tuple is refused before the face runs at all: the
    // `finally` (and therefore the writer) is never reached, and the earlier dsh row is untouched.
    const refused = await sendTurn({ token, alias: ALIAS.dsh, model: 'stub-model-not-served' });
    assert.equal(refused.status, 400, await refused.text());
    await settle();
    assert.equal(readRows(DSH_SESSION_ID).length, 1, 'a refused request appends nothing');
    assert.equal(fs.existsSync(usagePath(noUsageSession)), false);
  });
});
