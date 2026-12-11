'use strict';

// tests-slow/ harness for the REAL `codex` binary against a loopback fake Responses upstream.
// It hosts two opt-in proofs that must never be part of the gate (they shell out to a real CLI
// and wait on wall-clock time):
//
//   * The routed-worker harness parity probe:
//     a per-worker Codex model catalog makes Codex register apply_patch -- the first
//     request's tools[] must carry {type:'custom', name:'apply_patch'} (with a negative control).
//
//   * The DRIFT GATE for lib/codex-sandbox-home.js. The hermetic synthetic-HOME matrix is
//     rebuilt here and asserts
//       assessCodexSandboxHome({homedir, codexHomeDir}).usable === (the exec_command really ran)
//     for cells A′ (symlinked HOME/.codex + relocated CODEX_HOME -> FAIL), B′ (CODEX_HOME IS
//     the symlinked HOME/.codex with the top-level opt-in -> PASS), E′ (HOME/.codex a real dir,
//     relocated CODEX_HOME -> PASS), and G′ (relocated CODEX_HOME with the opt-in in ITS config
//     -> FAIL, precedence). NEVER reads or writes the real ~/.codex; every path is under a temp
//     dir, and `-c writable_roots` is passed by this test only.
//
//   * The ACTUAL
//     installed CLI spawns a real child through its ADVERTISED collaboration namespace (a V1
//     multi_agent_v1 cell and a V2 collaboration cell, plus a V2 follow-up cell), the child runs
//     its own exec_command shell tool -- writing a fresh random nonce plus the task challenge into
//     a temp artifact that did not exist before -- and the SAME unpredictable nonce reaches the
//     parent's final answer. The loopback provider translates every request/response with the
//     PRODUCTION codecs only (lib/model-proxy/chat-upstream.js responsesToChat in,
//     ChatDeltaToResponsesSse out), so the `namespace` field and the `encrypted_function_args: []`
//     readable-plaintext marker a real Codex router acts on are production output. Fixture:
//     tests/helpers/delegation-codec-harness.js.
//
// The hermetic aggregate runner disables live-agent launches, so every test here SKIPS there
// (never fails) -- run it explicitly outside that env for the real proof:
//   node ../../tools/with-test-slots.js -- node --test tests-slow/codex-catalog-probe.test.js
// It also SKIPS (never fails) when `codex` is not on PATH, so a machine without the CLI stays
// green.
//
// The argv is exactly codexWorkerProviderArgs()'s: base_url http://127.0.0.1:<port>/r/<alias>/v1.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { spawn, execFileSync } = require('node:child_process');
// Every real `codex` spawn in this
// file runs under the sandbox env (rebuilt PATH + no inherited credentials).
const { buildSandboxCliEnv } = require('@memda/shared/sandbox-cli-env');

const { hangGuardMsFor } = require('../../../tools/wait-for');
const { testFetch } = require('../../../tools/test-http');

const { codexWorkerProviderArgs, codexProxyProviderArgs } = require('../lib/codex-launch-health');
const { buildRoutedCodexModelCatalog, loadBaseInstructions } = require('../lib/codex-worker-model-catalog');
// The catalog's window/compaction come
// from a deployment profile now, so the probe builds one the same way production does.
const { resolveRoutedModelProfile } = require('../lib/routed-model-profile');
const { workerCompactionArgs } = require('../lib/worker-context-policy');
const { prepareHarnessModelProfile, ADAPTER_VERSION } = require('../lib/harness-model-profile');
// The installed binary's
// measured version drives every recipe as PROVENANCE; the adapter id comes from the one table and
// table membership is never an admission or skip condition.
const { CODEX_CONTROL_ADAPTER } = require('../lib/codex-harness-qualification');
// The ONE versioned proxy-filter receipt id, shared by the proxy and the planner.
const { CODEX_HISTORICAL_TOOLS_FILTER_RECEIPT } = require('../lib/model-proxy/historical-tool-declarations');
let INSTALLED_CODEX_VERSION = '';
const { createCodexNativeHistoryControl } = require('../lib/native-history-control');
const { createHarness, CODEX, MODEL: CATALOG_MODEL, LARGE_USAGE, startAppServer, initializeAppServer,
  startCtmLeadProxy } = require('../tests/helpers/provider-transition-harness');
const { createLeadModelTransitionRuntime } = require('../lib/lead-model-transition-runtime');
// The history runtime proves the canonical SOURCE tuple through the SAME injected model-state
// runtime production wires (server.js ~5811 `_codingSessionModelRuntime`, passed at ~62076/62093), so
// this fixture builds the real one instead of handing the runtime no owner source at all.
const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');
const { readCodexHistoryTransitionSnapshot, verifyCodexTransitionFork } = require('../lib/history-transition-read-op');
// The ONE pure shape definition for the harness-authored reasoning-configuration control record, so the
// real measurement below is asserted against the shape production classifies rather than a copy.
const { isNativeConfigurationUpdate } = require('../lib/codex-configuration-history');
const { createLeadModelTransitionStore } = require('../lib/lead-model-transition-store');
const { createSessionModelIntentStore } = require('../lib/storage/session-model-intent-store');
const { readCodexConfigReceipt } = require('../lib/session-create/provider-process');
const codexPaths = require('../lib/codex-paths');
const { assessCodexSandboxHome } = require('../lib/codex-sandbox-home');
const {
  CHILD_MODEL,
  LEAD_MODEL,
  OUTPUT_ITEM_SURFACES,
  agentMessageTexts,
  childTaskPayloads,
  codexBinaryDigest,
  codexVersionFor,
  collaborationDeclaration,
  completedItems,
  createDelegationCodecHarness,
  functionCallSurfaces,
  hasOpaqueContent,
  itemsOf,
  memberNames,
  parseTurnMetadata,
} = require('../tests/helpers/delegation-codec-harness');
const {
  ALIAS, MODEL, CODEX_TIMEOUT_MS, SOURCE_PROMPT, WRITABLE_ROOTS_ARG,
  messageItem, execCommandItem, functionCallOutputs, writeResponse, startFakeUpstream, runCodex,
  tokenWindows, jsonLines, threadRollout, nativeThreadId, isCompactItem,
  symlinkHome, relocatedCodexHome, sandboxResponder, runSandboxCell,
} = require('./helpers/codex-catalog-probe-fixtures');


// The hermetic aggregate runner (bin/run-test-suite.js) sets CTM_TEST_AGENT_LAUNCH_DISABLED=1
// and shadows every agent binary on PATH with a blocking stub
// (tests/helpers/hermetic-agent-bin/codex -> exit 126), so a real codex launch is impossible
// there by design. This mirrors the sanctioned opt-out in tests/resume-pty-nudge-control.test.js.
// Run this file OUTSIDE that hermetic env to get a real proof, e.g.
//   node ../../tools/with-test-slots.js -- node --test tests-slow/codex-catalog-probe.test.js
function skipReason() {
  if (process.env.CTM_TEST_AGENT_LAUNCH_DISABLED === '1') {
    return 'real provider CLI disabled in the hermetic aggregate suite';
  }
  try {
    execFileSync(CODEX, ['--version'], { stdio: 'ignore', env: buildSandboxCliEnv() });
    return false;
  } catch { return 'codex CLI is not on PATH'; /* expected: a machine without the CLI skips this opt-in proof */ }
}

function codexVersion() {
  try { return execFileSync(CODEX, ['--version'], { encoding: 'utf8', env: buildSandboxCliEnv() }).trim(); }
  catch { return 'unknown'; }
}

// Report the binary this file ACTUALLY executes -- the same CODEX constant every real
// spawn above uses -- instead of a second, independent PATH probe that can name a different install.
function codexBinaryPath() {
  return CODEX;
}

// A minimal, well-formed Responses SSE stream that completes a text-only turn.

// capture: array of {method, path, body}. responder(body) may return the item to send back; when
// omitted the upstream just completes a text-only turn (all the probe needs -- it only
// inspects the REQUEST).

// ---------------------------------------------------------------------------------------------
// per-worker Codex model catalog (register apply_patch)
// ---------------------------------------------------------------------------------------------

// Drives one codex run and returns the tools[] of the first /responses request.
async function probeTools({ withCatalog, t }) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-catalog-probe-'));
  const codexHome = path.join(tmpRoot, 'codex-home');
  const workDir = path.join(tmpRoot, 'wd');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  const capture = [];
  const server = await startFakeUpstream(capture);
  t.after(() => {
    server.close();
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* cleanup is best-effort */ }
  });

  const port = server.address().port;
  const opts = { proxyPort: port, alias: ALIAS, model: MODEL };
  if (withCatalog) {
    const catalogPath = path.join(tmpRoot, 'probe.codex-models.json');
    // Resolve the probe's window/compaction from a deployment profile, matching the
    // create path's (routeId === providerId === alias, wireModelId === model) cross-check.
    const profile = resolveRoutedModelProfile({
      version: 1, providerId: ALIAS, routeId: ALIAS, wireModelId: MODEL,
      identityId: MODEL, factsRevision: '0'.repeat(64), protocol: 'openai-chat',
      contextTokens: 272000, inputTokens: null, maxOutputTokens: null, limitsSource: 'deployment-override',
      sourceKey: 'codex-catalog-probe', observedAt: '2026-01-01T00:00:00.000Z',
      inputModalities: ['text'], toolCalling: null, reasoningLevels: ['low', 'medium'],
    }, {
      routeId: ALIAS, providerId: ALIAS, wireModelId: MODEL, harness: 'codex-cli',
      compactAt: workerCompactionArgs('codex').catalog.auto_compact_token_limit,
    });
    fs.writeFileSync(catalogPath, JSON.stringify(buildRoutedCodexModelCatalog({ model: MODEL, baseInstructions: await loadBaseInstructions(), profile })));
    opts.modelCatalogPath = catalogPath;
  }
  const argv = codexWorkerProviderArgs(opts);
  const result = await runCodex({ codexHome, cwd: workDir, argv });
  assert.notEqual(result.signal, 'SIGKILL', `codex did not exit within ${CODEX_TIMEOUT_MS}ms`);
  const firstResponses = capture.find((c) => c.path && c.path.endsWith('/responses'));
  return (firstResponses && firstResponses.body && Array.isArray(firstResponses.body.tools)) ? firstResponses.body.tools : [];
}

test('with a catalog, the first Responses request carries a custom apply_patch tool', { skip: skipReason() }, async (t) => {
  const tools = await probeTools({ withCatalog: true, t });
  const hasApplyPatch = tools.some((tool) => tool.type === 'custom' && tool.name === 'apply_patch');
  assert.ok(hasApplyPatch, `expected {type:'custom',name:'apply_patch'}; got ${tools.map((tool) => `${tool.type}:${tool.name || ''}`).join(', ')}`);
});

test('negative control — without modelCatalogPath the request has no custom apply_patch tool', { skip: skipReason() }, async (t) => {
  const tools = await probeTools({ withCatalog: false, t });
  assert.equal(tools.some((tool) => tool.type === 'custom' && tool.name === 'apply_patch'), false,
    `no catalog must mean no apply_patch; got ${tools.map((tool) => `${tool.type}:${tool.name || ''}`).join(', ')}`);
});

function skipCatalogProbe() {
  if (process.env.CTM_TEST_AGENT_LAUNCH_DISABLED === '1') return 'installed CLI proof is disabled in hermetic runner';
  try {
    // CODEX is the exact binary the installed-CLI harnesses spawn (the same constant
    // provider-transition-harness exports); a PATH probe here can report a different install
    // than the runner actually executes.
    const output = execFileSync(CODEX, ['--version'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const version = output.match(/\d+\.\d+\.\d+/)?.[0] || '';
    // Table absence is never a skip. Every recipe below records the ACTUAL probed
    // binary version as provenance, so only an unreadable version keeps the real proof from running.
    if (!version) return `installed Codex version is unparseable (${output.slice(0, 80)})`;
    INSTALLED_CODEX_VERSION = version;
    return false;
  }
  catch { return `installed Codex is unavailable at ${CODEX}`; }
}

test('installed Codex accepts and uses the actual immutable profile artifact', { skip: skipCatalogProbe() }, async (t) => {
  const harness = await createHarness(t);
  const deployment = {
    version: 1, providerId: 'fixture-route', routeId: 'fixture-route', wireModelId: CATALOG_MODEL,
    identityId: CATALOG_MODEL, factsRevision: 'c'.repeat(64), protocol: 'openai-responses',
    contextTokens: 1048576, inputTokens: null, maxOutputTokens: 65536,
    limitsSource: 'deployment-override', sourceKey: 'fixture-deployment',
    observedAt: '2026-10-13T00:00:00.000Z', inputModalities: ['text'],
    toolCalling: null, reasoningLevels: ['low', 'medium'],
  };
  const profile = await prepareHarnessModelProfile({
    deployment, harness: 'codex-cli', binaryPath: '/opt/homebrew/bin/codex',
    adapterVersion: 'ctm-model-profile-v1', artifactRoot: path.join(harness.root, 'profile-artifacts'),
    signal: new AbortController().signal,
  });
  assert.ok(profile.catalogPath && profile.artifactBytes > 0);
  const artifact = fs.readFileSync(profile.catalogPath);
  assert.ok(artifact.byteLength <= 1024 * 1024);
  assert.equal(JSON.parse(artifact).models[0].context_window, 1048576);
  assert.equal(JSON.parse(artifact).models[0].max_context_window, 1048576);
  assert.equal(artifact.includes(Buffer.from('fixture-deployment')), false);
  const result = await harness.run([...harness.argsFor(CATALOG_MODEL, { catalog: profile.catalogPath }), 'profile-backed test turn']);
  assert.equal(result.code, 0, `${result.stderr}\n${result.stdout.slice(-1000)}`);
  const targetRequest = harness.requests.find((request) => request.path.endsWith('/responses'));
  assert.equal(targetRequest?.body?.model, CATALOG_MODEL);
  const responseRequests = harness.requests.filter((request) => request.path.endsWith('/responses'));
  assert.ok(responseRequests.length > 0 && responseRequests.every((request) => request.body?.model === CATALOG_MODEL),
    'all gateway model requests in this profile proof use the exact catalog target model');
  const profiledTurn = harness.events().filter((event) => event.type === 'turn_context')
    .findLast((event) => event.payload?.model === CATALOG_MODEL);
  assert.ok(profiledTurn, 'the installed CLI wrote a turn_context under the immutable target profile');
  assert.equal(profiledTurn.payload.comp_hash ?? null, null,
    'the installed CLI confirms the generated profile omission deserializes to native comp_hash None');
  assert.equal(profile.compactionHash, null);
  assert.equal(profile.compactionHashStatus, 'known-absent-with-native-schema-receipt');
  assert.match(profile.catalogSha256, /^[a-f0-9]{64}$/);
  const hasApplyPatch = targetRequest?.body?.tools?.some((tool) => tool.type === 'custom' && tool.name === 'apply_patch');
  assert.equal(deployment.toolCalling, null, 'feed tool-calling remains unknown');
  assert.ok(hasApplyPatch, `Codex harness apply_patch tool should be registered from the actual profile artifact; tools=${JSON.stringify(targetRequest?.body?.tools)}`);
  const windows = tokenWindows(harness.events());
  assert.ok(windows.includes(996147), `profile artifact usable context expected 996147; observed ${JSON.stringify(windows)}`);
});


test('installed Codex reports fallback 258400, explicit catalog 996147, and requests the routed model', { skip: skipCatalogProbe() }, async (t) => {
  const harness = await createHarness(t);
  const fallback = await harness.run([...harness.argsFor(CATALOG_MODEL, { contextOverride: 1048576 }), 'measure fallback']);
  assert.equal(fallback.code, 0, fallback.stderr);
  const fallbackEvents = harness.events();
  assert.ok(tokenWindows(fallbackEvents).includes(258400), `fallback windows: ${tokenWindows(fallbackEvents)}`);
  assert.ok(harness.requests.some((request) => request.path.endsWith('/responses') && request.body.model === CATALOG_MODEL), 'fallback turn reaches routed model');

  const catalog = harness.writeCatalog(CATALOG_MODEL, 1048576);
  harness.requests.length = 0;
  const explicit = await harness.run([...harness.argsFor(CATALOG_MODEL, { catalog }), 'measure explicit catalog']);
  assert.equal(explicit.code, 0, explicit.stderr);
  const explicitEvents = harness.events();
  assert.ok(tokenWindows(explicitEvents).includes(996147), `catalog windows: ${tokenWindows(explicitEvents)}`);
  assert.ok(harness.requests.some((request) => request.path.endsWith('/responses') && request.body.model === CATALOG_MODEL), 'catalog turn reaches routed model');
  const explicitThread = jsonLines(explicit.stdout).find((event) => event.type === 'thread.started')?.thread_id;
  const targetRollout = harness.rolloutFiles().find(({ events }) => events.some((event) => event.type === 'session_meta' &&
    (event.payload?.id === explicitThread || event.payload?.thread_id === explicitThread)));
  const threadContexts = targetRollout?.events.filter((event) => event.type === 'turn_context' && event.payload?.model === CATALOG_MODEL) || [];
  const candidates = explicitEvents.filter((event) => event.type === 'session_meta' || event.type === 'turn_context')
    .map((event) => ({ type: event.type, payload: event.payload?.id ? { id: event.payload.id } : { model: event.payload?.model } }));
  assert.ok(explicitThread && threadContexts.length > 0,
    `canonical rollout turn_context for target thread ${explicitThread || '<missing>'}; targetRollout=${!!targetRollout} candidates=${JSON.stringify(candidates)}`);
});

test('long native thread compact uses prior model under forced downshift and skips it when target fits', { skip: skipCatalogProbe() }, async (t) => {
  const harness = await createHarness(t);
  harness.usage = LARGE_USAGE;
  const source = await harness.run([...harness.argsFor('gpt-6.1-sol'), 'create long-history source thread']);
  assert.equal(source.code, 0, source.stderr);
  const sourceEvents = jsonLines(source.stdout);
  const threadId = sourceEvents.find((event) => event.type === 'thread.started')?.thread_id;
  assert.ok(threadId, `thread id missing from ${source.stdout.slice(0, 1000)}`);

  harness.requests.length = 0;
  harness.usage = { input_tokens: 2, output_tokens: 1, total_tokens: 3,
    input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
  const smallCatalog = harness.writeCatalog(CATALOG_MODEL, 200000);
  const resumed = await harness.run(['exec', 'resume', '--skip-git-repo-check', '--json', ...harness.codexArgs(CATALOG_MODEL).filter((arg) => arg !== '-m' && arg !== CATALOG_MODEL),
    '-c', `model_catalog_json=${JSON.stringify(smallCatalog)}`, '-m', CATALOG_MODEL, threadId, 'resume after provider change']);
  assert.equal(resumed.code, 0, `${resumed.stderr}\n${resumed.stdout.slice(-1000)}`);
  const responses = harness.requests.filter((request) => request.path.endsWith('/responses')).map((request) => request.body);
  assert.ok(responses.some((body) => body.model === 'gpt-6.1-sol' && JSON.stringify(body.input).includes('COMPACTION')),
    `expected prior-model preturn compact; requests=${JSON.stringify(responses.map((body) => ({ model: body.model, input: body.input?.length })))}`);
  assert.ok(responses.some((body) => body.model === CATALOG_MODEL), `target model request missing: ${JSON.stringify(responses.map((body) => body.model))}`);
  const events = harness.events();
  assert.ok(events.some((event) => event.type === 'compacted'), 'native rollout contains durable compacted checkpoint record');

  // Control from probes 10/11: with the same native large-usage history and a fitting
  // explicit target context, Codex should route directly to the target without old-model compaction.
  harness.usage = LARGE_USAGE;
  const fittingSource = await harness.run([...harness.argsFor('gpt-6.1-sol'), 'create fitting-target source thread']);
  assert.equal(fittingSource.code, 0, fittingSource.stderr);
  const fittingThreadId = jsonLines(fittingSource.stdout).find((event) => event.type === 'thread.started')?.thread_id;
  assert.ok(fittingThreadId, `fitting source thread id missing: ${fittingSource.stdout.slice(0, 1000)}`);
  harness.requests.length = 0;
  const fittingCatalog = harness.writeCatalog(CATALOG_MODEL, 1048576);
  const fittingResume = await harness.run(['exec', 'resume', '--skip-git-repo-check', '--json',
    ...harness.codexArgs(CATALOG_MODEL).filter((arg) => arg !== '-m' && arg !== CATALOG_MODEL),
    '-c', `model_catalog_json=${JSON.stringify(fittingCatalog)}`, '-m', CATALOG_MODEL, fittingThreadId, 'resume with fitting target context']);
  assert.equal(fittingResume.code, 0, `${fittingResume.stderr}\n${fittingResume.stdout.slice(-1000)}`);
  const fittingRequests = harness.requests.filter((request) => request.path.endsWith('/responses')).map((request) => request.body);
  assert.ok(fittingRequests.some((body) => body.model === CATALOG_MODEL), 'fitting context reaches target model');
  assert.equal(fittingRequests.some((body) => body.model === 'gpt-6.1-sol' && JSON.stringify(body.input).includes('COMPACTION')),
    false, `fitting target should avoid previous-model compact: ${JSON.stringify(fittingRequests.map((body) => body.model))}`);
});

test('native compact acknowledgement, item completion, durable checkpoint, and cold resume are distinct', { skip: skipCatalogProbe() }, async (t) => {
  const harness = await createHarness(t);
  harness.usage = LARGE_USAGE;
  const app = startAppServer(harness);
  t.after(() => app.stop());
  await initializeAppServer(app);
  const startId = app.send('thread/start', { cwd: harness.cwd, model: MODEL, approvalPolicy: 'never', sandbox: 'workspace-write' });
  const started = await app.waitFor((message) => message.id === startId);
  assert.ok(started?.result?.thread?.id, `thread/start response: ${JSON.stringify(started)}`);
  const threadId = started.result.thread.id;
  const turnId = app.send('turn/start', { threadId, input: [{ type: 'text', text: 'create native fixture history' }] });
  const turnAck = await app.waitFor((message) => message.id === turnId);
  assert.ok(turnAck && !turnAck.error, `turn/start response: ${JSON.stringify(turnAck)}`);
  const turnDone = await app.waitFor((message) => message.method === 'turn/completed');
  assert.ok(turnDone, 'native source turn completed');

  const compactId = app.send('thread/compact/start', { threadId });
  const compactAck = await app.waitFor((message) => message.id === compactId);
  assert.ok(compactAck && !compactAck.error, `compact RPC acknowledgement: ${JSON.stringify(compactAck)}`);
  const compactItem = await app.waitFor((message) => message.method === 'item/started' && isCompactItem(message, threadId));
  assert.ok(compactItem, `native contextCompaction item started for thread ${threadId}`);
  const compactItemId = compactItem.params.item.id;
  const compactTurnId = compactItem.params.turnId || compactItem.params.turn_id;
  assert.ok(compactItemId, `compact item id missing: ${JSON.stringify(compactItem)}`);
  assert.ok(compactTurnId, `compact turn id missing: ${JSON.stringify(compactItem)}`);
  const compactCompleted = await app.waitFor((message) => message.method === 'item/completed' && isCompactItem(message, threadId, compactItemId));
  assert.ok(compactCompleted, 'native contextCompaction item completed');
  assert.equal(nativeThreadId(compactCompleted), threadId, 'completed compact item remains on source thread');
  assert.equal(compactCompleted.params.turnId || compactCompleted.params.turn_id, compactTurnId, 'completed compact item remains on source turn');
  const successRollout = threadRollout(harness, threadId);
  assert.ok(successRollout?.events.some((event) => event.type === 'compacted'), `durable compacted checkpoint exists for thread ${threadId}`);

  await app.stop();
  const resumedApp = startAppServer(harness);
  t.after(() => resumedApp.stop());
  await initializeAppServer(resumedApp);
  const resumeId = resumedApp.send('thread/resume', { threadId });
  const resumed = await resumedApp.waitFor((message) => message.id === resumeId);
  assert.ok(resumed && !resumed.error, `cold resume response: ${JSON.stringify(resumed)}`);
  const resumedThreadId = resumed.result?.thread?.id || resumed.result?.threadId;
  assert.equal(resumedThreadId, threadId, 'cold resume returned the same thread that owns the checkpoint');
  const resumedRollout = threadRollout(harness, threadId);
  assert.ok(resumedRollout?.events.some((event) => event.type === 'compacted'), `cold-resumed thread ${threadId} retains its durable checkpoint`);
});

test('failed native compact request does not count as a durable checkpoint', { skip: skipCatalogProbe() }, async (t) => {
  const harness = await createHarness(t);
  const app = startAppServer(harness);
  t.after(() => app.stop());
  await initializeAppServer(app);
  const startId = app.send('thread/start', { cwd: harness.cwd, model: MODEL, approvalPolicy: 'never', sandbox: 'workspace-write' });
  const started = await app.waitFor((message) => message.id === startId);
  assert.ok(started?.result?.thread?.id, `thread/start response: ${JSON.stringify(started)}`);
  const threadId = started.result.thread.id;
  const turnId = app.send('turn/start', { threadId, input: [{ type: 'text', text: 'source turn before failure' }] });
  const turnAck = await app.waitFor((message) => message.id === turnId);
  assert.ok(turnAck && !turnAck.error, `turn/start response: ${JSON.stringify(turnAck)}`);
  assert.ok(await app.waitFor((message) => message.method === 'turn/completed'), 'source turn completed');
  const sourceRollout = threadRollout(harness, threadId);
  const checkpointsBefore = sourceRollout?.events.filter((event) => event.type === 'compacted').length || 0;
  harness.failResponses = true;
  const compactId = app.send('thread/compact/start', { threadId });
  const ack = await app.waitFor((message) => message.id === compactId);
  assert.ok(ack, 'compact RPC returned an acknowledgement or error response');
  const failedRequest = await harness.waitForRequest((request) => request.path.endsWith('/responses') &&
    JSON.stringify(request.body.input || '').includes('COMPACTION'));
  assert.ok(failedRequest, 'mock observed the native COMPACTION Responses request after failure mode was enabled');
  assert.ok(harness.failedResponsesServed > 0, 'mock served the configured HTTP 500 response');
  const compactStarted = await app.waitFor((message) => message.method === 'item/started' && isCompactItem(message, threadId), 15000);
  assert.ok(compactStarted, `native compact item start missing for thread ${threadId}`);
  const compactItemId = compactStarted.params.item.id;
  const compactTurnId = compactStarted.params.turnId || compactStarted.params.turn_id;
  assert.ok(compactItemId && compactTurnId, `compact item/turn identity missing: ${JSON.stringify(compactStarted)}`);
  const nativeTerminal = await app.waitFor((message) => {
    if (nativeThreadId(message) !== threadId) return false;
    const messageTurnId = message.params?.turnId || message.params?.turn_id;
    if ((message.method === 'error' || message.method === 'turn/failed' || message.error) && messageTurnId === compactTurnId) return true;
    return message.method === 'item/completed' && isCompactItem(message, threadId, compactItemId) && messageTurnId === compactTurnId;
  }, 15000);
  assert.ok(nativeTerminal, `correlated native failure/error or compact task completion was not observed for thread ${threadId}; messages=${JSON.stringify(app.messages.slice(-12))}`);
  const failureRollout = threadRollout(harness, threadId);
  const checkpointsAfter = failureRollout?.events.filter((event) => event.type === 'compacted').length || 0;
  assert.equal(checkpointsAfter, checkpointsBefore, `failed compact added a durable checkpoint to thread ${threadId}`);
});

test('installed Codex forks a durable checkpoint without mutating the source on target failure', { skip: skipCatalogProbe() }, async (t) => {
  const harness = await createHarness(t);
  const source = await harness.run([...harness.argsFor('gpt-6.1-sol'), 'source checkpoint for fork proof']);
  assert.equal(source.code, 0, source.stderr);
  const sourceThreadId = jsonLines(source.stdout).find((event) => event.type === 'thread.started')?.thread_id;
  assert.ok(sourceThreadId, 'native source thread id exists');
  const sourceRollout = threadRollout(harness, sourceThreadId);
  assert.ok(sourceRollout?.file, `canonical source rollout exists for ${sourceThreadId}`);
  const sourceTurnContext = sourceRollout.events.findLast((event) => event.type === 'turn_context')?.payload;
  const cyberProgramField = sourceTurnContext && Object.prototype.hasOwnProperty.call(sourceTurnContext, 'cyber_access_program')
    ? 'cyber_access_program'
    : sourceTurnContext && Object.prototype.hasOwnProperty.call(sourceTurnContext, 'program') ? 'program' : '';
  const rawProgram = cyberProgramField ? sourceTurnContext[cyberProgramField] : null;
  const cyberAccessProgram = typeof rawProgram === 'string' && rawProgram.trim() ? rawProgram.trim() : null;
  const safeProgram = cyberAccessProgram === null ? 'null/absent'
    : /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(cyberAccessProgram) ? cyberAccessProgram : 'unclassified';
  t.diagnostic(`captured native program field=${cyberProgramField || 'absent'} value=${safeProgram}`);
  const lastTurnId = sourceTurnContext?.turn_id;
  assert.ok(lastTurnId, 'completed source turn has a native lastTurnId checkpoint');
  assert.equal(cyberAccessProgram, null, 'this measured 0.162.1 history uses the qualified null/absent native program default');
  const nativeSandbox = sourceTurnContext.sandbox_policy;
  assert.ok(nativeSandbox && typeof sourceTurnContext.approval_policy === 'string', 'source turn captured approval and sandbox policy');
  const policyRevision = (values) => crypto.createHash('sha256').update(JSON.stringify([...values].sort())).digest('hex');
  const sandboxPolicy = {
    type: nativeSandbox.type,
    networkAccess: nativeSandbox.network_access === true,
    writableRootsRevision: Array.isArray(nativeSandbox.writable_roots) ? policyRevision(nativeSandbox.writable_roots) : null,
    allowedDomainsRevision: Array.isArray(nativeSandbox.allowed_domains) ? policyRevision(nativeSandbox.allowed_domains) : null,
  };
  const sha = () => threadRollout(harness, sourceThreadId)?.sha256 || '';
  const sourceBefore = sha();
  const targetCatalog = harness.writeCatalog(CATALOG_MODEL, 1048576);
  const control = createCodexNativeHistoryControl({
    sourceRecipe: { controlAdapterVersion: CODEX_CONTROL_ADAPTER, programVersion: INSTALLED_CODEX_VERSION,
      cyberAccessProgram, approvalPolicy: sourceTurnContext.approval_policy, sandboxPolicy,
      executablePath: '/opt/homebrew/bin/codex', codexHome: harness.home, homeDir: harness.root, workingDirectory: harness.cwd },
    targetRecipe: { harness: 'codex-cli', harnessVersion: INSTALLED_CODEX_VERSION, providerId: 'ctm-worker',
      providerName: 'CTM Worker', proxyPort: harness.port, alias: 'wp0', authEnvKey: 'CTM_WORKER_TOKEN',
      modelId: CATALOG_MODEL, catalogPath: targetCatalog, cyberAccessProgram,
      approvalPolicy: sourceTurnContext.approval_policy, sandboxMode: nativeSandbox.type, sandboxPolicy },
  });
  harness.requests.length = 0;
  const fork = await control.forkCheckpoint({ sourceThreadId, lastTurnId, sourceGeneration: sourceBefore });
  assert.notEqual(fork.targetThreadId, sourceThreadId, 'fork owns a distinct native target thread');
  t.diagnostic(`native fork evidence source=${sourceThreadId} target=${fork.targetThreadId} lastTurn=${lastTurnId}`);
  assert.equal(fork.coldResumeVerified, true, 'a fresh app-server process can cold-resume the target thread');
  assert.deepEqual(fork.restoredCheckpoint, { turnId: lastTurnId, status: 'completed' },
    'cold resume finds the exact original completed turn through thread/turns/list (excludeTurns resume)');
  assert.equal(harness.requests.some((request) => request.path.endsWith('/responses')), false,
    'fork and checkpoint verification perform no model inference');
  assert.equal(sha(), sourceBefore, 'native fork left the source rollout bytes unchanged');

  harness.failResponses = true;
  harness.requests.length = 0;
  const failedTarget = await harness.run(['exec', 'resume', '--skip-git-repo-check', '--json',
    ...harness.codexArgs(CATALOG_MODEL), '-c', `model_catalog_json=${JSON.stringify(targetCatalog)}`,
    fork.targetThreadId, 'expected target failure']);
  assert.notEqual(failedTarget.code, 0, `fixture target should fail: ${failedTarget.stderr}`);
  assert.ok(harness.requests.some((request) => request.path.endsWith('/responses') && request.body.model === CATALOG_MODEL),
    'only the routed target model was requested for the failed target');
  assert.equal(sha(), sourceBefore, 'failed target left the original source rollout bytes unchanged');

  harness.failResponses = false;
  harness.requests.length = 0;
  const restored = await harness.run(['exec', 'resume', '--skip-git-repo-check', '--json',
    ...harness.codexArgs('gpt-6.1-sol'), sourceThreadId, 'cold resume original source after target failure']);
  assert.equal(restored.code, 0, `${restored.stderr}\n${restored.stdout.slice(-1000)}`);
  assert.ok(harness.requests.some((request) => request.path.endsWith('/responses') && request.body.model === 'gpt-6.1-sol'),
    'cold resume sent the restored source turn to its original model');
});

test('production history runtime verifies source and fork receipts around an installed Codex handoff', { skip: skipCatalogProbe() }, async (t) => {
  const harness = await createHarness(t);
  harness.usage = LARGE_USAGE;
  t.diagnostic('source usage is the isolated gateway fixture LARGE_USAGE (426862 total); it is a test response counter, not a measured tokenizer claim.');
  const sourceRun = await harness.run([...harness.nativeArgsFor('gpt-6.1-sol'), SOURCE_PROMPT], {
    env: { ...harness.env, OPENAI_API_KEY: 'wp4b-local-fixture-key' },
  });
  assert.equal(sourceRun.code, 0, sourceRun.stderr);
  assert.ok(harness.nativeArgsFor('gpt-6.1-sol').includes(`openai_base_url="${harness.baseUrl}/v1"`),
    'the native source uses an explicit loopback endpoint config, not a public OpenAI URL');
  const sourceGatewayRequest = harness.requests.find((request) => request.path.startsWith('/v1/') && request.path.endsWith('/responses')
    && request.body.model === 'gpt-6.1-sol');
  assert.ok(sourceGatewayRequest, `the claimed native openai source request reached the local fixture: ${JSON.stringify(harness.requests.map((request) => ({ path: request.path, model: request.body.model })))}`);
  const sourceThreadId = jsonLines(sourceRun.stdout).find((event) => event.type === 'thread.started')?.thread_id;
  assert.ok(sourceThreadId, 'native source thread id exists');
  const sourceRollout = threadRollout(harness, sourceThreadId);
  assert.ok(sourceRollout?.file, 'source rollout resolves in the isolated Codex home');
  const sourceTurn = sourceRollout.events.findLast((event) => event.type === 'turn_context')?.payload;
  const sourceMeta = sourceRollout.events.find((event) => event.type === 'session_meta')?.payload;
  const nativeTypes = [...new Set(sourceRollout.events.map((event) => String(event.type || '')))].sort();
  const nativeEventTypes = [...new Set(sourceRollout.events.filter((event) => event.type === 'event_msg')
    .map((event) => String(event.payload?.type || '')))].sort();
  const nativeResponseTypes = [...new Set(sourceRollout.events.filter((event) => event.type === 'response_item')
    .map((event) => String(event.payload?.type || '')))].sort();
  const worldState = sourceRollout.events.find((event) => event.type === 'world_state');
  t.diagnostic(`safe native record schema types=${JSON.stringify(nativeTypes)} eventTypes=${JSON.stringify(nativeEventTypes)} responseTypes=${JSON.stringify(nativeResponseTypes)} worldStateEnvelopeKeys=${JSON.stringify(Object.keys(worldState || {}).sort())}`);
  const configurationShapes = sourceRollout.events.filter((event) => event.payload?.type === 'configuration_update')
    .map((event) => ({ envelopeKeys: Object.keys(event), metadata: event.metadata, payload: Object.fromEntries(Object.entries(event.payload)
      .map(([key, value]) => [key, value === null ? 'null' : Array.isArray(value) ? { arrayLength: value.length }
        : typeof value === 'object' ? { keys: Object.keys(value) } : typeof value])) }));
  t.diagnostic(`configuration-update shapes=${JSON.stringify(configurationShapes)}`);
  // Require a real source control record matching the production shape, not a version number.
  const sourceConfigurationUpdates = sourceRollout.events.filter((event) => isNativeConfigurationUpdate(event));
  assert.ok(sourceConfigurationUpdates.length > 0,
    `the measured source history must carry the harness-authored configuration_update record; responseTypes=${JSON.stringify(nativeResponseTypes)}`);
  t.diagnostic(`source configuration_update records=${sourceConfigurationUpdates.length}`);
  // The measured source history carries persisted prompt-only tool declarations
  // (`responseTypes` above). The forked target inherits them, so this turn is the one the proxy
  // filter must prove itself against: capture the SOURCE declaration ids here and require at least
  // one, because an id is the only opaque, escaping-safe token the upstream request can be searched
  // for -- `matchingIds` in the prior scratch probe was exactly the source id appearing in the
  // target's own request when the refusal was bypassed.
  const sourceDeclarations = sourceRollout.events
    .filter((event) => event.type === 'response_item' && event.payload?.type === 'additional_tools')
    .map((event) => event.payload);
  const sourceDeclarationIds = sourceDeclarations.map((item) => item?.id)
    .filter((id) => typeof id === 'string' && id.length > 0);
  assert.ok(sourceDeclarations.length > 0,
    `the measured source history must carry the persisted tool declaration under test; responseTypes=${JSON.stringify(nativeResponseTypes)}`);
  assert.ok(sourceDeclarationIds.length > 0,
    `the declaration must carry an opaque id for the upstream forwarding check; declarations=${sourceDeclarations.length}`);
  t.diagnostic(`source stored tool declarations=${sourceDeclarations.length} ids=${sourceDeclarationIds.length}`);
  assert.equal(sourceMeta?.model_provider, 'openai', 'the installed source uses Codex native OpenAI provider identity');
  const nativeSandbox = sourceTurn?.sandbox_policy;
  assert.ok(sourceTurn?.turn_id && nativeSandbox && sourceTurn.approval_policy,
    'source checkpoint contains native turn identity and exact sandbox/approval posture');
  assert.equal(typeof sourceTurn.comp_hash, 'string');
  assert.ok(sourceTurn.comp_hash.length > 0,
    'the actual built-in source profile carries the compaction hash that the custom target profile qualifies as absent');
  const factsRevision = 'd'.repeat(64);
  const deployment = {
    version: 1, providerId: 'ctm-worker', routeId: 'wp0', wireModelId: CATALOG_MODEL,
    identityId: CATALOG_MODEL, factsRevision, protocol: 'openai-responses', contextTokens: 1048576,
    inputTokens: null, maxOutputTokens: 65536, limitsSource: 'vendor', sourceKey: 'wp4b-installed-fixture',
    observedAt: '2026-10-14T00:00:00.000Z', inputModalities: ['text'], toolCalling: true, reasoningLevels: [],
  };
  const profile = await prepareHarnessModelProfile({ harness: 'codex-cli', deployment, binaryPath: CODEX,
    cliVersion: INSTALLED_CODEX_VERSION, adapterVersion: ADAPTER_VERSION,
    artifactRoot: path.join(harness.root, 'wp4b-profile-artifacts'), signal: new AbortController().signal });
  const targetCatalog = profile.catalogPath;
  const profileFingerprint = profile.fingerprint;
  const sourceRecipe = { id: 'wp4b-transition:source', sessionId: 'wp4b-installed', providerThreadId: sourceThreadId,
    harness: 'codex-cli', providerId: 'openai', routeId: null, wireModelId: null, processGeneration: 1,
    profileFingerprint: null, factsRevision: null, origin: 'native-codex',
    controlAdapterVersion: CODEX_CONTROL_ADAPTER, programVersion: INSTALLED_CODEX_VERSION, cyberAccessProgram: null };
  const targetRecipe = { id: 'wp4b-transition:target', sessionId: 'wp4b-installed',
    providerThreadId: sourceThreadId, harness: 'codex-cli', providerId: 'ctm-worker', routeId: 'wp0',
    wireModelId: CATALOG_MODEL, processGeneration: 2, profileFingerprint, factsRevision,
    contextTokens: 1048576, usableContextTokens: profile.effectiveContext,
    nativeCompactThresholdTokens: profile.autoCompactThreshold, inputTokens: null,
    plannedRequestOutputTokens: 65536, outputCapSource: 'fact', compactHash: profile.compactionHash,
    compactHashStatus: profile.compactionHashStatus, compactHashSchemaReceipt: profile.compactionHashSchemaReceipt,
    catalogSha256: profile.catalogSha256,
    // This target is launched through the LOCAL authenticated CTM proxy (the `ctm-lead` provider below),
    // so its recipe carries the one exact versioned filter receipt the planner gates the
    // distinct native-tool-declarations kind on. It is the SAME object the row persists
    // (`JSON.stringify(targetRecipe)` just below) and the one `prepareHistoryTransition` is handed,
    // so the persisted and runtime copies cannot drift; the proxy-backed turn below is what proves
    // the claim before this receipt is ever admitted to the qualified table.
    historyToolFilterReceipt: CODEX_HISTORICAL_TOOLS_FILTER_RECEIPT };
  const priorHome = process.env.HOME;
  const priorCodexHome = process.env.CODEX_HOME;
  const sessionHistory = require('../lib/session-history');
  sessionHistory._resetCodexRolloutIndexForTests();
  process.env.HOME = harness.root;
  process.env.CODEX_HOME = harness.home;
  t.after(() => {
    if (priorHome === undefined) delete process.env.HOME; else process.env.HOME = priorHome;
    if (priorCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = priorCodexHome;
  });
  const databasePath = path.join(harness.root, 'transition-owner.sqlite');
  const db = new Database(databasePath);
  t.after(() => { db.close(); sessionHistory._resetCodexRolloutIndexForTests(); });
  db.exec(`CREATE TABLE agent_sessions (
    agent_session_id TEXT, provider_resume_id TEXT, provider TEXT, jsonl_path TEXT, ctm_session_id TEXT
  );
  CREATE TABLE coding_model_transitions (
    transition_id TEXT PRIMARY KEY, ctm_session_id TEXT, revision INTEGER, source_generation INTEGER,
    target_generation INTEGER, source_recipe_json TEXT, target_recipe_json TEXT, profile_fingerprint TEXT,
    state TEXT, checkpoint TEXT, reason TEXT, updated_at TEXT, request_json TEXT DEFAULT '{}'
  );
  CREATE TABLE session_lead_token_staging (
    ctm_session_id TEXT, transition_id TEXT, process_generation INTEGER, provider_thread_id TEXT
  );`);
  db.prepare('INSERT INTO agent_sessions VALUES (?,?,?,?,?)')
    .run(sourceThreadId, sourceThreadId, 'codex', sourceRollout.file, 'wp4b-installed');
  db.prepare(`INSERT INTO coding_model_transitions
    (transition_id,ctm_session_id,revision,source_generation,target_generation,source_recipe_json,target_recipe_json,profile_fingerprint,state,request_json)
    VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run('wp4b-transition', 'wp4b-installed', 3, 1, 2, JSON.stringify(sourceRecipe), JSON.stringify(targetRecipe),
      profileFingerprint, 'handing_off', JSON.stringify({ modelId: CATALOG_MODEL, effort: null, scope: 'session', effortOnly: false }));
  db.prepare('INSERT INTO session_lead_token_staging VALUES (?,?,?,?)')
    .run('wp4b-installed', 'wp4b-transition', 2, sourceThreadId);
  const transitionStore = createLeadModelTransitionStore({ getCoreDb: () => db,
    modelIntentStore: createSessionModelIntentStore({ getCoreDb: () => db }) });
  const sourceContentDigest = sourceRollout.sha256;
  const nativeStorageRootReceipt = codexPaths.codexSessionsRootReceipt({ homeDir: harness.root, codexHomePath: harness.home });
  assert.ok(nativeStorageRootReceipt?.canonicalPath, 'the fixture has a captured canonical Codex sessions-root receipt');
  const withDifferentWorkerRoots = async (fn) => {
    const oldHome = process.env.HOME, oldCodexHome = process.env.CODEX_HOME;
    const foreignHome = path.join(harness.root, 'read-pool-default-home');
    fs.mkdirSync(foreignHome, { recursive: true });
    process.env.HOME = foreignHome; process.env.CODEX_HOME = path.join(foreignHome, '.codex');
    try { return await fn(); }
    finally {
      if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
      if (oldCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldCodexHome;
    }
  };
  const sourceContext = {
    id: 'wp4b-installed', cmd: CODEX, args: ['resume', sourceThreadId], cwd: harness.cwd,
    model_id: 'gpt-6.1-sol', model_provider: 'openai', _modelProcessGeneration: 1,
    // The canonical codex owner provider id is `_providerResumeId` (lib/coding-session-model-runtime
    // snapshot()); a live codex session resumed on a thread carries it, so the fixture does too.
    _providerResumeId: sourceThreadId,
    _launchPlanGeneration: 1, ptyProcess: { pid: 501 },
    _modelExecutionRecipe: { version: 1, ctmSessionId: 'wp4b-installed', processGeneration: 1,
      harness: 'codex-cli', providerThreadId: sourceThreadId, routeId: null, wireModelId: null,
      profileFingerprint: null, factsRevision: null, transitionId: null },
    _modelTransitionLaunchContext: { executablePath: CODEX,
      args: ['--model', 'gpt-6.1-sol', '--skip-git-repo-check', '-c', 'sandbox_mode="workspace-write"', 'resume', sourceThreadId],
      workingDirectory: harness.cwd, providerThreadId: sourceThreadId, processGeneration: 1,
      homeDir: harness.root, codexHome: harness.home,
      nativeStorageRootReceipt,
      tmpDir: os.tmpdir(),
      nativeConfigReceipt: await readCodexConfigReceipt(harness.home) },
  };
  const dbModule = {
    getDbPath: () => databasePath,
    getSessionLeadRoute: () => null,
    recordCodingModelTransitionFork: (input) => transitionStore.recordFork(input),
  };
  const modelStateRuntime = createCodingSessionModelRuntime({ getSession: () => sourceContext,
    requestOwner: async () => ({ revision: 0, intent: null }),
    broadcast: () => {}, reportDiagnostic: () => {} });
  const runtime = createLeadModelTransitionRuntime({ getSession: () => sourceContext, dbModule,
    modelStateRuntime,
    codexHome: harness.home, homeDir: harness.root, proxyPort: harness.port,
    runReadPoolOp: async (op, payload) => op === 'readHistoryTransitionSnapshot'
      ? withDifferentWorkerRoots(() => readCodexHistoryTransitionSnapshot({ db, ctmSessionId: payload.ctmSessionId,
        sourceThreadId: payload.sourceThreadId, processGeneration: payload.processGeneration,
        storageRootReceipt: payload.storageRootReceipt }))
      : op === 'verifyHistoryTransitionFork' ? withDifferentWorkerRoots(() => verifyCodexTransitionFork({ db, ...payload })) : null });
  harness.requests.length = 0;
  const source = {
    agent: 'codex', modelId: 'gpt-6.1-sol', modelProvider: 'openai', routeId: null,
    modelExecutionRecipe: sourceContext._modelExecutionRecipe,
    processGeneration: 1, providerThreadId: sourceThreadId,
  };
  const target = { routeId: 'wp0', modelId: CATALOG_MODEL, deployment,
    profileFingerprint, factsRevision, preparedProfile: profile,
    resolvedRoute: { maxOutputTokensFact: 65536, routeConfiguredMaxOutput: null, workerCapabilities: [] } };
  const preparation = await runtime.prepareHistoryTransition({ sessionId: 'wp4b-installed', transitionId: 'wp4b-transition',
    source, target, sourceRecipe, targetRecipe, signal: new AbortController().signal });
  assert.equal(preparation.ok, true, JSON.stringify(preparation));
  assert.equal(preparation.snapshot.contentDigest, sourceContentDigest, 'planning reads the canonical source bytes');
  // The production preparation must CLASSIFY the measured control record as its own kind. The
  // effort itself is never adopted into CTM's settings, so the kind -- not the value -- is the
  // contract asserted here.
  assert.ok(preparation.snapshot.historyKinds.includes('native-configuration-update'),
    `the preparation snapshot must carry the configuration kind; kinds=${JSON.stringify(preparation.snapshot.historyKinds)}`);
  const prePark = await runtime.revalidateHistoryBeforePark({ sessionId: 'wp4b-installed', source,
    historyPreparation: preparation, signal: new AbortController().signal });
  assert.equal(prePark.ok, true, 'the exact source bytes and checkpoint are re-read immediately before park');
  const launchPlan = { generation: 2, agentType: 'codex', args: ['--skip-git-repo-check', '-c',
    `model_catalog_json=${JSON.stringify(targetCatalog)}`, '-m', CATALOG_MODEL,
    'resume', sourceThreadId], resume: { sessionId: sourceThreadId, providerResumeId: sourceThreadId } };
  sourceContext.ptyProcess = null;
  sourceContext._restoreDeferred = true;
  const targetThreadReceipt = await runtime.finalizeHistoryHandoff({ sessionId: 'wp4b-installed',
    transition: { transitionId: 'wp4b-transition', revision: 3, sourceGeneration: 1, targetGeneration: 2,
      profileFingerprint, sourceRecipe, targetRecipe },
    historyPreparation: preparation, source, targetPlan: { generation: 2, launchPlan },
    stagedTarget: { preparedLeadRoute: { alias: 'wp0', model: CATALOG_MODEL, profile,
      env: { CTM_LEAD_TOKEN: 'isolated-staged-auth' },
      ownership: { token: 'ctml_' + 'a'.repeat(32), processGeneration: 2, transitionId: 'wp4b-transition',
        staged: true, routeId: 'wp0', model: CATALOG_MODEL, providerThreadId: sourceThreadId,
        profileFingerprint, factsRevision } } }, source,
    signal: new AbortController().signal });
  assert.equal(targetThreadReceipt.ok, true, JSON.stringify(targetThreadReceipt));
  assert.notEqual(targetThreadReceipt.nativeReceipt.targetThreadId, sourceThreadId);
  assert.equal(targetThreadReceipt.nativeReceipt.coldResumeVerified, true);
  assert.deepEqual(targetThreadReceipt.nativeReceipt.restoredCheckpoint,
    { turnId: sourceTurn.turn_id, status: 'completed' }, 'the cold target resume restored the exact completed source checkpoint');
  assert.equal(targetThreadReceipt.verified.targetSnapshot.checkpoint.id, sourceTurn.turn_id);
  const verifiedTargetRollout = targetThreadReceipt.verified.targetSnapshot.rolloutInfo;
  const verifiedTargetStat = fs.statSync(verifiedTargetRollout.rolloutPath);
  assert.equal(verifiedTargetRollout.rolloutPath, fs.realpathSync(threadRollout(harness,
    targetThreadReceipt.nativeReceipt.targetThreadId).file), 'the readback receipt carries the exact canonical fork rollout');
  assert.equal(verifiedTargetRollout.fileSize, verifiedTargetStat.size, 'the target resume projection carries measured file size');
  assert.equal(verifiedTargetRollout.mtimeMs, verifiedTargetStat.mtimeMs, 'the target resume projection carries measured mtime');
  assert.equal(verifiedTargetRollout.modifiedAt, verifiedTargetStat.mtime.toISOString(), 'the target resume projection carries measured modifiedAt');
  assert.deepEqual(targetThreadReceipt.targetPlan.launchPlan.args.slice(-2), ['resume', targetThreadReceipt.nativeReceipt.targetThreadId]);
  assert.equal(targetThreadReceipt.targetPlan.launchPlan.resume.rolloutInfo.rolloutPath, verifiedTargetRollout.rolloutPath,
    'the verified canonical transcript path reaches the actual rebound resume plan');
  const firstForkThreadId = targetThreadReceipt.nativeReceipt.targetThreadId;
  const firstForkRollout = threadRollout(harness, firstForkThreadId);
  assert.ok(firstForkRollout?.file, 'the first fork has a canonical rollout before any target turn');
  db.prepare('INSERT INTO agent_sessions VALUES (?,?,?,?,?)')
    .run(firstForkThreadId, firstForkThreadId, 'codex', firstForkRollout.file, 'wp4b-installed');
  const firstForkSnapshot = await withDifferentWorkerRoots(() => readCodexHistoryTransitionSnapshot({ db,
    ctmSessionId: 'wp4b-installed', sourceThreadId: firstForkThreadId, processGeneration: 2,
    storageRootReceipt: nativeStorageRootReceipt }));
  assert.equal(firstForkSnapshot.complete, true, JSON.stringify(firstForkSnapshot));
  assert.equal(firstForkSnapshot.checkpoint.id, sourceTurn.turn_id,
    'the first fork still has the exact inherited completed source turn');
  // Native forks reference history_base. The resolved snapshot must retain the control record
  // before the target sends it; its later absence upstream proves request filtering, not fork loss.
  assert.ok(firstForkSnapshot.historyKinds.includes('native-configuration-update'),
    `the production scan of the fork rollout must classify the inherited record; kinds=${JSON.stringify(firstForkSnapshot.historyKinds)}`);
  const secondForkReceipt = await preparation.nativeControl.forkCheckpoint({ sourceThreadId: firstForkThreadId,
    lastTurnId: sourceTurn.turn_id, sourceGeneration: firstForkSnapshot.generation },
  { targetAuthToken: 'isolated-staged-auth' });
  const secondForkRollout = threadRollout(harness, secondForkReceipt.targetThreadId);
  const secondForkMeta = secondForkRollout?.events.find((event) => event.type === 'session_meta')?.payload;
  assert.ok(secondForkMeta?.history_base && secondForkMeta.forked_from_id === firstForkThreadId,
    'the second native fork records its logical parent and a physical history-base pointer');
  t.diagnostic(`native lineage measurement logicalParent=${secondForkMeta.forked_from_id} physicalBase=${secondForkMeta.history_base.thread_id} logicalOrdinal=${secondForkMeta.forked_from_ordinal_exclusive} physicalOrdinal=${secondForkMeta.history_base.end_ordinal_exclusive}`);
  assert.equal(secondForkReceipt.restoredCheckpoint.turnId, sourceTurn.turn_id,
    'a cold second fork restores the same inherited completed source turn');
  const secondTransitionId = 'wp4b-transition-second-fork';
  const secondSourceRecipe = { id: `${secondTransitionId}:source`, sessionId: 'wp4b-installed',
    providerThreadId: firstForkThreadId, harness: 'codex-cli', providerId: 'ctm-worker', routeId: 'wp0',
    wireModelId: CATALOG_MODEL, processGeneration: 2, profileFingerprint, factsRevision,
    origin: 'routed-proxy', controlAdapterVersion: CODEX_CONTROL_ADAPTER, programVersion: INSTALLED_CODEX_VERSION,
    cyberAccessProgram: null };
  const secondTargetRecipe = { ...secondSourceRecipe, id: `${secondTransitionId}:target`,
    providerThreadId: firstForkThreadId, processGeneration: 3 };
  db.prepare(`INSERT INTO coding_model_transitions
    (transition_id,ctm_session_id,revision,source_generation,target_generation,source_recipe_json,target_recipe_json,profile_fingerprint,state,request_json)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(secondTransitionId, 'wp4b-installed', 0, 2, 3,
      JSON.stringify(secondSourceRecipe), JSON.stringify(secondTargetRecipe), profileFingerprint, 'handing_off',
      JSON.stringify({ modelId: CATALOG_MODEL, effort: null, scope: 'session', effortOnly: false }));
  const secondForkVerification = await withDifferentWorkerRoots(() => verifyCodexTransitionFork({ db,
    transitionId: secondTransitionId, expectedRevision: 0,
    sessionId: 'wp4b-installed', sourceThreadId: firstForkThreadId, sourceGeneration: 2, targetGeneration: 3,
    sourceCheckpointId: sourceTurn.turn_id, sourceContentDigest: firstForkSnapshot.contentDigest,
    targetThreadId: secondForkReceipt.targetThreadId, storageRootReceipt: nativeStorageRootReceipt }));
  assert.equal(secondForkVerification.ok, true, JSON.stringify(secondForkVerification));
  assert.equal(secondForkVerification.targetSnapshot.checkpoint.id, sourceTurn.turn_id,
    'the read-pool verifier accepts the native flattened physical prefix while preserving logical-parent ownership');
  assert.equal(harness.requests.some((request) => request.path.endsWith('/responses')), false,
    'the second native fork, cold resume, and history readback invoke no model inference');
  assert.equal(harness.requests.some((request) => request.path.endsWith('/responses')), false,
    'production planning, fork, cold resume, and readback invoke no model inference');
  assert.equal(threadRollout(harness, sourceThreadId)?.sha256, sourceContentDigest,
    'production runtime history handoff leaves canonical source bytes unchanged');

  // ── The forked target turn goes through the AUTHENTICATED CTM PROXY ──────────────
  //
  // Every earlier routed turn in this file talks to the fake upstream directly, which is why the
  // first real run failed: nothing between Codex and the provider ever removed the inherited
  // historical declaration. Here the target is launched with production `codexProxyProviderArgs`
  // (`providerId: 'ctm-lead'`, `envKey: 'CTM_LEAD_TOKEN'`) against an isolated in-process CTM
  // oauth proxy holding a real routed-primary Codex lead token, so the strip (or its absence) is
  // observed at the provider, in the exact bytes the provider received.
  // The route id and the deployment's own providerId/routeId must agree (lib/model-proxy/routes.js
  // buildRoute validates the deployment against its route), so the lead route carries its OWN
  // identity while every other deployment fact (factsRevision, wireModelId, limits) is the target's.
  const ctmProxy = await startCtmLeadProxy(t, { alias: 'ctm-lead',
    deployment: { ...deployment, providerId: 'ctm-lead', routeId: 'ctm-lead' },
    upstreamBaseUrl: harness.baseUrl, dataDir: path.join(harness.root, 'wp3-ctm-proxy-data') });
  const LEAD_TOKEN = `ctml_${'c'.repeat(32)}`;
  ctmProxy.registerLeadToken({ token: LEAD_TOKEN, processGeneration: 2 });
  const leadArgs = codexProxyProviderArgs({ providerId: 'ctm-lead', name: 'ctm-lead',
    proxyPort: ctmProxy.port, alias: ctmProxy.alias, envKey: 'CTM_LEAD_TOKEN' });
  // The fixture's `run` REPLACES its env, so the full isolated env travels with the lead token.
  const leadEnv = { ...harness.env, CTM_LEAD_TOKEN: LEAD_TOKEN };
  const targetTurnArgs = () => ['exec', 'resume', '--skip-git-repo-check', '--json',
    ...leadArgs, '-c', `model_catalog_json=${JSON.stringify(targetCatalog)}`, '-m', CATALOG_MODEL,
    targetThreadReceipt.nativeReceipt.targetThreadId];

  harness.requests.length = 0;
  const targetRun = await harness.run([...targetTurnArgs(), 'first target turn under the qualified profile'],
    { env: leadEnv });
  assert.equal(targetRun.code, 0, `${targetRun.stderr}\n${targetRun.stdout.slice(-1000)}`);
  const targetRequests = harness.requests.filter((request) => request.path.endsWith('/responses'));
  assert.ok(targetRequests.length > 0 && targetRequests.every((request) => request.body?.model === CATALOG_MODEL),
    'the forked target turn and any native work use only the requested gateway model');
  // The provider receives the plain Responses path from this configured route. This path check
  // confirms the upstream shape; the source-id absence below is the discriminating filter proof
  // (a direct lane forwarded that id in the detached diagnostic run).
  assert.ok(targetRequests.every((request) => request.path === '/v1/responses'),
    `the target upstream request path must be /v1/responses through the CTM proxy; saw ${JSON.stringify(targetRequests.map((request) => request.path))}`);
  const targetProviderRequest = targetRequests.find((request) => Array.isArray(request.body?.tools));
  assert.ok(targetProviderRequest, 'the target upstream received a request carrying its top-level tools');
  // The assertion a bypass fails: the inherited source declaration id must not appear in the
  // exact bytes the provider received. The prior scratch run forwarded one source declaration id.
  const forwardedDeclarationIds = sourceDeclarationIds
    .filter((id) => targetRequests.some((request) => request.raw.includes(id)));
  assert.deepEqual(forwardedDeclarationIds, [],
    `the proxy filter must drop every historical source declaration before the provider; forwarded=${JSON.stringify(forwardedDeclarationIds)}`);
  assert.equal(targetProviderRequest.body.input.some((item) => item?.type === 'additional_tools'), false,
    'no historical additional_tools item survives into the target provider input');
  // The measured source history carries the harness-authored configuration_update record
  // (asserted above), and native Codex drops exactly this item from the outgoing request copy for a
  // target that is not a native OpenAI model (core/src/client.rs:596-599,935-939 @ rust-v0.165.0),
  // so the routed target's provider request must carry NONE of them. The record stays in the source
  // history -- the source/digest assertions below and after the target turn prove that.
  assert.equal(targetProviderRequest.body.input.some((item) => item?.type === 'configuration_update'), false,
    'the inherited configuration_update must not reach the routed target provider');
  // Non-vacuity: the declaration lived in the SAME inherited history this request carried, so the
  // absence above is a strip. (A lane that filtered nothing forwards the id -- the prior scratch
  // probe measured exactly that.)
  assert.ok(targetProviderRequest.raw.includes(SOURCE_PROMPT),
    'the inherited source history travelled in this request, so the missing declaration is a strip, not an untravelled history');
  // Current top-level declarations are untouched: a count is never hardcoded, only a non-empty
  // array of the harness's own tools is required.
  assert.ok(targetProviderRequest.body.tools.length > 0,
    'the target provider request keeps its CURRENT top-level tools');
  t.diagnostic(`proxy target request path=${targetProviderRequest.path} sourceDeclarations=${sourceDeclarations.length} forwardedDeclarationIds=${forwardedDeclarationIds.length} topLevelTools=${targetProviderRequest.body.tools.length}`);

  // Scoping control, same proxy and same route: an ordinary budgetless worker token is NOT a
  // routed-primary lead, so its declaration reaches the provider unchanged. This is what makes the
  // absence above a scoped decision rather than a global rewrite.
  const untrustedToken = ctmProxy.mintUntrustedToken();
  const controlDeclaration = { type: 'additional_tools', role: 'developer', id: `untrusted-control-${crypto.randomUUID()}`,
    tools: [{ type: 'function', name: 'untrusted_control_tool', parameters: { type: 'object' } }] };
  harness.requests.length = 0;
  const controlResponse = await testFetch(`http://127.0.0.1:${ctmProxy.port}/r/${ctmProxy.alias}/v1/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${untrustedToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: deployment.wireModelId, tools: [{ type: 'function', name: 'current_tool', parameters: {} }],
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'control' }] }, controlDeclaration] }),
  });
  assert.equal(controlResponse.status, 200);
  const controlUpstream = harness.requests.find((request) => request.path === '/v1/responses');
  assert.ok(controlUpstream?.raw.includes(controlDeclaration.id),
    'the untrusted control lane is NOT filtered: its declaration must reach the provider unchanged');

  const targetRollout = threadRollout(harness, targetThreadReceipt.nativeReceipt.targetThreadId);
  const targetTurn = targetRollout?.events.filter((event) => event.type === 'turn_context')
    .findLast((event) => event.payload?.model === CATALOG_MODEL);
  assert.ok(targetTurn, 'the forked target persisted a turn_context from the generated profile');
  assert.equal(targetTurn.payload.comp_hash ?? null, null,
    'the native target turn confirms its immutable generated profile resolves comp_hash to None');
  assert.equal(threadRollout(harness, sourceThreadId)?.sha256, sourceContentDigest,
    'the first target turn leaves the original provider history unchanged');

  harness.failResponses = true;
  // The negative-control target turn uses the SAME production lead provider configuration as the
  // passing turn, so the failure it observes is the provider's, never a transport difference.
  const failedTarget = await harness.run([...targetTurnArgs(), 'expected target failure after production fork'],
    { env: leadEnv });
  assert.notEqual(failedTarget.code, 0);
  assert.equal(threadRollout(harness, sourceThreadId)?.sha256, sourceContentDigest,
    'failed actual target execution still leaves the captured source untouched');
});

test('same wire slug uses the target provider catalog after native fork', { skip: skipCatalogProbe() }, async (t) => {
  const harness = await createHarness(t);
  const wireModelId = 'shared-wire-model';
  const deployment = (providerId, routeId, factsRevision, contextTokens, maxOutputTokens) => ({
    version: 1, providerId, routeId, wireModelId, identityId: wireModelId, factsRevision,
    protocol: 'openai-responses', contextTokens, inputTokens: null, maxOutputTokens,
    limitsSource: 'deployment-override', sourceKey: `fixture-${routeId}`,
    observedAt: '2026-10-14T00:00:00.000Z', inputModalities: ['text'],
    toolCalling: null, reasoningLevels: ['low', 'medium'],
  });
  const deploymentA = deployment('fixture-a', 'a', 'a'.repeat(64), 65536, 4096);
  const deploymentB = deployment('fixture-b', 'b', 'b'.repeat(64), 262144, 8192);
  const signal = new AbortController().signal;
  const profileA = await prepareHarnessModelProfile({ harness: 'codex-cli', deployment: deploymentA,
    binaryPath: CODEX, cliVersion: INSTALLED_CODEX_VERSION, adapterVersion: ADAPTER_VERSION,
    artifactRoot: path.join(harness.root, 'same-wire-profile-a'), signal });
  const profileB = await prepareHarnessModelProfile({ harness: 'codex-cli', deployment: deploymentB,
    binaryPath: CODEX, cliVersion: INSTALLED_CODEX_VERSION, adapterVersion: ADAPTER_VERSION,
    artifactRoot: path.join(harness.root, 'same-wire-profile-b'), signal });
  assert.equal(profileA.deployment.wireModelId, wireModelId);
  assert.equal(profileB.deployment.wireModelId, wireModelId);
  assert.notEqual(profileA.fingerprint, profileB.fingerprint, 'distinct provider facts have distinct immutable profiles');
  assert.notEqual(profileA.catalogPath, profileB.catalogPath, 'each provider profile has its own immutable catalog artifact');
  assert.equal(JSON.parse(fs.readFileSync(profileA.catalogPath, 'utf8')).models[0].slug, wireModelId);
  assert.equal(JSON.parse(fs.readFileSync(profileB.catalogPath, 'utf8')).models[0].slug, wireModelId);
  const catalogDigest = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const catalogADigest = catalogDigest(profileA.catalogPath);
  const catalogBDigest = catalogDigest(profileB.catalogPath);
  const sourceExpectedWindow = Math.floor(deploymentA.contextTokens * 0.95);
  const targetExpectedWindow = Math.floor(deploymentB.contextTokens * 0.95);
  assert.equal(profileA.effectiveContext, sourceExpectedWindow);
  assert.equal(profileB.effectiveContext, targetExpectedWindow);

  const fakeAuth = 'same-wire-local-fixture-auth';
  const routeArgs = (providerId, alias, profile, prompt, threadId = null) => [
    'exec', ...(threadId ? ['resume'] : []), '--skip-git-repo-check', '--json',
    ...codexProxyProviderArgs({ providerId, name: providerId, proxyPort: harness.port,
      alias, envKey: 'CTM_WORKER_TOKEN' }),
    '-c', 'approval_policy="never"',
    '-c', `model_catalog_json=${JSON.stringify(profile.catalogPath)}`,
    '-m', wireModelId, ...(threadId ? [threadId] : []), prompt,
  ];
  const localEnv = { ...harness.env, CTM_WORKER_TOKEN: fakeAuth };
  const sourceRun = await harness.run(routeArgs('fixture-a', 'a', profileA, 'same-wire provider A source turn'), { env: localEnv });
  assert.equal(sourceRun.code, 0, `${sourceRun.stderr}\n${sourceRun.stdout.slice(-1000)}`);
  const sourceThreadId = jsonLines(sourceRun.stdout).find((event) => event.type === 'thread.started')?.thread_id;
  assert.ok(sourceThreadId, 'provider A source turn has a native thread id');
  const sourceRollout = threadRollout(harness, sourceThreadId);
  assert.ok(sourceRollout?.file, 'provider A thread resolves to its own canonical rollout');
  const sourceTurn = sourceRollout.events.findLast((event) => event.type === 'turn_context')?.payload;
  assert.equal(sourceTurn?.model, wireModelId);
  assert.ok(sourceTurn?.turn_id, 'source rollout contains a completed native checkpoint turn');
  const sourceWindows = tokenWindows(sourceRollout.events);
  assert.ok(sourceWindows.includes(sourceExpectedWindow),
    `provider A native usable window expected ${sourceExpectedWindow} from configured ${deploymentA.contextTokens}; observed ${JSON.stringify(sourceWindows)}`);
  const sourceMeta = sourceRollout.events.find((event) => event.type === 'session_meta')?.payload;
  assert.equal(sourceMeta?.model_provider, 'fixture-a', 'source transcript records provider A identity');
  const sourceRequests = harness.requests.filter((request) => request.path.endsWith('/responses'));
  assert.ok(sourceRequests.length > 0 && sourceRequests.every((request) => request.path.startsWith('/r/a/')
    && request.body?.model === wireModelId), 'source Responses requests use provider A and the shared wire slug');
  const nativeSandbox = sourceTurn.sandbox_policy;
  assert.ok(nativeSandbox && typeof sourceTurn.approval_policy === 'string', 'source checkpoint carries its exact native policy');
  const policyRevision = (values) => crypto.createHash('sha256').update(JSON.stringify([...values].sort())).digest('hex');
  const sandboxPolicy = {
    type: nativeSandbox.type,
    networkAccess: nativeSandbox.network_access === true,
    writableRootsRevision: Array.isArray(nativeSandbox.writable_roots) ? policyRevision(nativeSandbox.writable_roots) : null,
    allowedDomainsRevision: Array.isArray(nativeSandbox.allowed_domains) ? policyRevision(nativeSandbox.allowed_domains) : null,
  };
  const programValue = sourceTurn.cyber_access_program ?? sourceTurn.program ?? null;
  const cyberAccessProgram = typeof programValue === 'string' && programValue.trim() ? programValue.trim() : null;
  assert.equal(cyberAccessProgram, null, 'the installed profile uses the previously qualified null/absent program setting');
  const sourceContentDigest = sourceRollout.sha256;
  const sourcePolicy = { controlAdapterVersion: CODEX_CONTROL_ADAPTER, programVersion: INSTALLED_CODEX_VERSION,
    cyberAccessProgram, approvalPolicy: sourceTurn.approval_policy, sandboxPolicy,
    executablePath: CODEX, codexHome: harness.home, homeDir: harness.root,
    workingDirectory: harness.cwd, tmpDir: os.tmpdir() };
  const control = createCodexNativeHistoryControl({ sourceRecipe: sourcePolicy,
    targetRecipe: { harness: 'codex-cli', harnessVersion: INSTALLED_CODEX_VERSION, providerId: 'fixture-b',
      providerName: 'fixture-b', proxyPort: harness.port, alias: 'b', authEnvKey: 'CTM_WORKER_TOKEN',
      modelId: wireModelId, catalogPath: profileB.catalogPath, cyberAccessProgram,
      approvalPolicy: sourceTurn.approval_policy, sandboxMode: nativeSandbox.type, sandboxPolicy } });

  harness.requests.length = 0;
  const fork = await control.forkCheckpoint({ sourceThreadId, lastTurnId: sourceTurn.turn_id,
    sourceGeneration: sourceContentDigest }, { targetAuthToken: fakeAuth });
  assert.notEqual(fork.targetThreadId, sourceThreadId);
  assert.equal(fork.coldResumeVerified, true);
  assert.deepEqual(fork.restoredCheckpoint, { turnId: sourceTurn.turn_id, status: 'completed' });
  assert.equal(harness.requests.some((request) => request.path.endsWith('/responses')), false,
    'native fork and cold read do not infer');
  const transferRequests = [...harness.requests];
  assert.equal(threadRollout(harness, sourceThreadId)?.sha256, sourceContentDigest,
    'native fork leaves provider A source bytes unchanged');

  harness.requests.length = 0;
  const targetRun = await harness.run(routeArgs('fixture-b', 'b', profileB,
    'same-wire provider B target turn', fork.targetThreadId), { env: localEnv });
  assert.equal(targetRun.code, 0, `${targetRun.stderr}\n${targetRun.stdout.slice(-1000)}`);
  const targetThreadId = fork.targetThreadId;
  const targetRollout = threadRollout(harness, targetThreadId);
  assert.ok(targetRollout?.file, 'provider B target turn resolves to its own fork rollout');
  const targetTurn = targetRollout.events.filter((event) => event.type === 'turn_context')
    .findLast((event) => event.payload?.model === wireModelId)?.payload;
  assert.ok(targetTurn?.turn_id, 'target rollout records the same wire slug under provider B');
  const targetWindows = tokenWindows(targetRollout.events);
  assert.ok(targetWindows.includes(targetExpectedWindow),
    `provider B native usable window expected ${targetExpectedWindow} from configured ${deploymentB.contextTokens}; observed ${JSON.stringify(targetWindows)}`);
  assert.equal(targetRollout.events.find((event) => event.type === 'session_meta')?.payload?.model_provider,
    'fixture-b', 'target rollout records provider B identity');
  const targetRequests = harness.requests.filter((request) => request.path.endsWith('/responses'));
  const transferAndTargetRequests = [...transferRequests, ...harness.requests];
  assert.ok(targetRequests.length > 0 && targetRequests.every((request) => request.path.startsWith('/r/b/')),
    `all transfer/target Responses requests use provider B alias: ${JSON.stringify(targetRequests.map(({ path: requestPath, body }) => ({ path: requestPath, model: body?.model })))}`);
  assert.ok(targetRequests.every((request) => request.body?.model === wireModelId),
    'all provider B Responses requests preserve the shared exact wire slug');
  assert.equal(transferAndTargetRequests.some((request) => request.path.startsWith('/r/a/')), false,
    'no provider A request occurs during fork transfer or the target turn');
  assert.equal(threadRollout(harness, sourceThreadId)?.sha256, sourceContentDigest,
    'provider B target turn leaves provider A history unchanged');
  assert.equal(catalogDigest(profileA.catalogPath), catalogADigest, 'provider A catalog remains immutable');
  assert.equal(catalogDigest(profileB.catalogPath), catalogBDigest, 'provider B catalog remains immutable');
  t.diagnostic(`same-wire native qualification source=${sourceThreadId} sourceTurn=${sourceTurn.turn_id} target=${targetThreadId} targetTurn=${targetTurn.turn_id} aliasARequests=${sourceRequests.length} aliasBRequests=${targetRequests.length} usableWindows=${sourceWindows.filter((window) => window === sourceExpectedWindow).length}:${sourceExpectedWindow},${targetWindows.filter((window) => window === targetExpectedWindow).length}:${targetExpectedWindow} catalogs=${profileA.fingerprint.slice(0, 12)},${profileB.fingerprint.slice(0, 12)}`);
});

// ---------------------------------------------------------------------------------------------
// assessCodexSandboxHome() drift gate (predicate vs the real codex sandbox rule)
// ---------------------------------------------------------------------------------------------

// buildCell(root) creates the synthetic HOME + CODEX_HOME for one cell and returns
// { home, codexHomeDir }.

// A HOME whose .codex is a SYMLINK to a real target dir carrying a config.toml.

test('codex version is on this host', { skip: skipReason() }, (t) => {
  t.diagnostic(`codex ${codexVersion()} at ${codexBinaryPath()}`);
  assert.ok(codexVersion().includes('codex'), 'codex --version must print a codex version');
});

test("cell A': symlinked HOME/.codex, RELOCATED CODEX_HOME -> predicate and codex both refuse", { skip: skipReason() }, async (t) => {
  await runSandboxCell({
    t, label: "A'", expectedUsable: false,
    build: (root) => ({ home: symlinkHome(root), codexHomeDir: relocatedCodexHome(root) }),
  });
});

test("cell B': CODEX_HOME IS the symlinked HOME/.codex with the top-level opt-in -> both allow", { skip: skipReason() }, async (t) => {
  await runSandboxCell({
    t, label: "B'", expectedUsable: true,
    build: (root) => {
      const home = symlinkHome(root, { optInInHomeConfig: true });
      return { home, codexHomeDir: path.join(home, '.codex') };
    },
  });
});

test("cell E': HOME/.codex a REAL dir, CODEX_HOME relocated -> both allow", { skip: skipReason() }, async (t) => {
  await runSandboxCell({
    t, label: "E'", expectedUsable: true,
    build: (root) => {
      const home = path.join(root, 'home');
      fs.mkdirSync(path.join(home, '.codex', 'example-skills'), { recursive: true });
      return { home, codexHomeDir: relocatedCodexHome(root) };
    },
  });
});

test("cell G': relocated CODEX_HOME WITH the opt-in in ITS config -> both refuse (precedence)", { skip: skipReason() }, async (t) => {
  await runSandboxCell({
    t, label: "G'", expectedUsable: false,
    build: (root) => ({ home: symlinkHome(root), codexHomeDir: relocatedCodexHome(root, { optIn: true }) }),
  });
});

// ---------------------------------------------------------------------------------------------
// Memda delegation codec — the ACTUAL installed Codex CLI against a loopback
// Responses face whose ONLY translation layer is production code
// (lib/model-proxy/chat-upstream.js: responsesToChat in, ChatDeltaToResponsesSse out).
//
// The fixture is
// tests/helpers/delegation-codec-harness.js. Each cell runs the real 0.162.1 binary with
// features.multi_agent=true plus an explicit features.multi_agent_v2=false|true, a declared
// isolated worker role (model memda-worker), a synthetic loopback credential and NO catalog (see the
// harness header for the one narrowly measured catalog caveat -- no general catalog claim is made).
// A green cell proves the WIRE/HARNESS contract (advertised tool → real spawn → real shell tool →
// result → parent), never provider-model quality: the "model" here is the fixture's script.
//
// Two host-run corrections are folded in here (2026-10-15):
//   * the `encrypted_function_args: []` marker is asserted on the PRODUCTION OUTPUT WIRE
//     (response.output_item.added / .done / response.completed.response.output[]), because Codex
//     does not reserialize function-call provider metadata into the next request's transcript (a V2
//     cell failed on the echoed item with `undefined !== []`);
//   * every diagnostic/skip/version/hash refers to the EXACT executed binary (`CODEX`), never a
//     PATH probe -- `codex` on PATH here is a different build.
//
// Spawn correlation is now cell-specific. V1 keeps the exact `collab_tool_call: spawn_agent`
// lifecycle assertion; THIS V2 BUILD STREAMS NO SUCH EVENT (observed inventory
// [error, collab_tool_call:wait, agent_message]), so no universal spawn-event claim is made, no event
// is synthesized, and V2 is proven from the canonical spawn_agent call/output pair plus the real
// parent/child thread correlation (plain-string `x-codex-parent-thread-id` === the root
// `thread.started` id; JSON `x-codex-turn-metadata` child `thread_id`/`parent_thread_id`; child
// window id), the unchanged first task payload, and the real artifact/reply.
// ---------------------------------------------------------------------------------------------

const DELEGATION_CELLS = [
  { id: 'V1', namespace: 'multi_agent_v1', mode: 'codex-v1', multiAgentV2: false },
  { id: 'V2', namespace: 'collaboration', mode: 'codex-v2', multiAgentV2: true },
];

// Everything asserted below is an observation of the real run: which requests the installed CLI
// sent, what PRODUCTION code translated them into, and what the child's own shell tool did.
async function runDelegationCodecCell(t, cell) {
  const challenge = `challenge-${crypto.randomBytes(8).toString('hex')}`;
  const nonce = crypto.randomBytes(16).toString('hex');
  const parentOnlySentinel = `parent-only-${crypto.randomBytes(8).toString('hex')}`;
  const harness = await createDelegationCodecHarness(t, {
    task: { namespace: cell.namespace, challenge, nonce },
  });
  // The artifact must NOT exist before the child runs, so its contents are proof that the
  // child's own shell tool wrote it (a stub reply alone cannot make this pass).
  assert.equal(fs.existsSync(harness.artifactPath), false, 'no artifact may exist before the child runs');
  const prompt = [
    'Spawn exactly one subagent through the collaboration tool you were given, wait for its answer, then report that answer.',
    `Task challenge: ${challenge}`,
    `Parent-only context (never part of the subagent task): ${parentOnlySentinel}`,
  ].join('\n');
  const result = await harness.run(harness.argsFor({ prompt, multiAgentV2: cell.multiAgentV2 }));
  const evidence = harness.evidence();
  const lead = harness.leadRequests();
  const child = harness.childRequests();
  const digest = await codexBinaryDigest();
  // The diagnostic names the EXACT executed artifact (CODEX + its own --version + its own sha256),
  // never a PATH lookup: `codex` on PATH here can be a different build.
  t.diagnostic(`memda-delegation-codec ${cell.id}: cli=${CODEX} ${codexVersionFor(CODEX)} sha256=${digest.slice(0, 16)} exit=${result.code}${result.signal ? `/${result.signal}` : ''} leadRequests=${lead.length} childRequests=${child.length} namespace=${evidence.namespaceSeen} members=${JSON.stringify(evidence.namespaceMembers)} protocolIssues=${JSON.stringify(evidence.protocolIssues)}`);

  assert.equal(result.signal, null, `codex must exit on its own; stderr=${result.stderr.slice(-1200)}`);
  assert.equal(result.code, 0, `codex exit=${result.code}; stderr=${result.stderr.slice(-1200)}\nstdout=${result.stdout.slice(-800)}`);
  assert.deepEqual(evidence.protocolIssues, [],
    `the scripted conversation must match the ADVERTISED schema: ${JSON.stringify(evidence.protocolIssues)}`);
  assert.equal(evidence.namespaceSeen, cell.namespace,
    `expected the ${cell.namespace} namespace on this cell; advertised ${JSON.stringify(evidence.namespaceSeen)}`);

  // ── the real advertised declaration (criterion 4b: actual tool/body names) ──
  const declaration = collaborationDeclaration(lead[0].body);
  assert.ok(declaration, `the first lead request must advertise the collaboration namespace; namespaces=${JSON.stringify((lead[0].body.tools || []).filter((tool) => tool.type === 'namespace').map((tool) => tool.name))}`);
  for (const member of ['spawn_agent', 'wait_agent']) {
    assert.ok(memberNames(declaration).includes(member),
      `${cell.namespace} must advertise ${member}; advertised=${JSON.stringify(memberNames(declaration))}`);
  }
  assert.equal(lead[0].refusal, null, 'production responsesToChat must accept the lead turn');
  assert.equal(lead[0].mode, cell.mode, 'production preflight classifies the turn by its advertised namespace');

  // ── production marker, anchored to the OUTPUT WIRE (added / done / response.output[]) ──
  //
  // Measured on the host: Codex does NOT reserialize function_call provider metadata when it writes
  // the transcript forward -- the item the next request echoes back had no `encrypted_function_args`
  // at all (V1's "absent" assertion passed vacuously for the same reason). The marker can only be
  // proven against what PRODUCTION EMITTED, so it is asserted on all three SSE surfaces here.
  const spawnResponse = lead.find((record) => functionCallSurfaces(record.sse, 'spawn_agent').length > 0);
  const waitResponse = lead.find((record) => functionCallSurfaces(record.sse, 'wait_agent').length > 0);
  assert.ok(spawnResponse, 'production must emit a spawn_agent function_call on the wire');
  assert.ok(waitResponse, 'production must emit a wait_agent function_call on the wire');
  const spawnSurfaces = functionCallSurfaces(spawnResponse.sse, 'spawn_agent');
  assert.equal(new Set(spawnSurfaces.map((entry) => entry.item.id)).size, 1,
    `added/done/completed must agree on the spawn item id: ${JSON.stringify(spawnSurfaces.map((entry) => entry.item.id))}`);
  assert.equal(new Set(spawnSurfaces.map((entry) => entry.item.call_id)).size, 1,
    `added/done/completed must agree on the spawn call id: ${JSON.stringify(spawnSurfaces.map((entry) => entry.item.call_id))}`);
  for (const surface of OUTPUT_ITEM_SURFACES) {
    const snapshot = spawnSurfaces.find((entry) => entry.surface === surface);
    assert.ok(snapshot, `spawn_agent must be emitted on ${surface}`);
    assert.equal(snapshot.item.namespace, cell.namespace, `${surface} must carry the advertised namespace`);
    if (cell.multiAgentV2) {
      assert.deepEqual(snapshot.item.encrypted_function_args, [],
        `${surface} must mark the V2 collaboration call readable plaintext (production output, not the echoed transcript)`);
    } else {
      assert.equal('encrypted_function_args' in snapshot.item, false,
        `${surface} must leave a V1 (multi_agent_v1) call byte-unchanged`);
    }
  }
  // The deliberate asymmetry: wait_agent is a namespace member but NOT one of the three
  // collaboration operations, so production must never mark it.
  for (const surface of OUTPUT_ITEM_SURFACES) {
    const snapshot = functionCallSurfaces(waitResponse.sse, 'wait_agent').find((entry) => entry.surface === surface);
    assert.ok(snapshot, `wait_agent must be emitted on ${surface}`);
    assert.equal(snapshot.item.namespace, cell.namespace, `${surface} must carry the advertised namespace`);
    assert.equal('encrypted_function_args' in snapshot.item, false,
      `${surface} must leave a non-collaboration member unmarked`);
  }
  // Transcript round-trip (namespace/identity only -- the metadata above is not preserved by Codex).
  const leadItems = lead.flatMap((record) => itemsOf(record.body));
  const spawnCall = leadItems.find((item) => item.type === 'function_call' && item.name === 'spawn_agent');
  const waitCall = leadItems.find((item) => item.type === 'function_call' && item.name === 'wait_agent');
  assert.ok(spawnCall && waitCall, `the lead must have called the advertised spawn/wait tools; calls=${JSON.stringify(leadItems.filter((item) => item.type === 'function_call').map((item) => item.name))}`);
  assert.equal(spawnCall.namespace, cell.namespace, 'the echoed call keeps its advertised namespace');
  assert.equal(waitCall.namespace, cell.namespace);

  // ── the child request: same provider, own model, readable task, no parent-only sentinel ──
  assert.ok(child.length >= 2, `the child must run at least two turns (tool call, then answer); got ${child.length}: ${JSON.stringify(child.map((record) => itemsOf(record.body).length))}`);
  assert.equal(lead[0].body.model, LEAD_MODEL, 'the lead keeps its own model');
  assert.equal(child[0].body.model, CHILD_MODEL, 'the declared role sets the child model');
  assert.notEqual(child[0].body.model, lead[0].body.model, 'the child model differs from the lead where configured');
  assert.equal(lead[0].subagent, null, 'the lead request is not marked as a subagent');
  // Real parent/child correlation (never dropped): the root thread the CLI reports on stdout, the
  // plain-string parent header every child request carries, the JSON turn metadata, and the child's
  // own distinct thread id (measured header shapes -- see the harness header note).
  const rootThreadId = jsonLines(result.stdout).find((event) => event.type === 'thread.started')?.thread_id;
  assert.ok(rootThreadId, `the real stdout must carry the root thread.started id: ${result.stdout.slice(0, 400)}`);
  const childMeta = parseTurnMetadata(child[0].headers);
  assert.ok(childMeta, 'the child request must carry the codex x-codex-turn-metadata JSON header');
  assert.equal(typeof child[0].parentThreadId, 'string', 'x-codex-parent-thread-id is a plain thread id on this build');
  assert.equal(child[0].parentThreadId.startsWith('{'), false, 'the parent header is a plain thread id, not a JSON envelope');
  assert.equal(child[0].parentThreadId, rootThreadId, 'the child request names the actual root thread');
  assert.equal(childMeta.parent_thread_id, rootThreadId, 'the child turn metadata names the actual root thread');
  assert.ok(childMeta.thread_id && childMeta.thread_id !== rootThreadId,
    `the child runs on its own distinct thread: ${JSON.stringify(childMeta.thread_id)}`);
  assert.equal(childMeta.subagent_kind, 'thread_spawn', 'turn metadata marks the child thread as a spawn');
  assert.equal(childMeta.thread_source, 'subagent', 'turn metadata marks the child thread source as subagent');
  if (cell.multiAgentV2) {
    assert.equal(childMeta.agent_name, '/root/wp5_probe_worker',
      'the child turn metadata names the canonical task path');
  }
  for (const record of child) {
    assert.equal(record.subagent, 'collab_spawn', 'every child request carries the subagent source header');
    assert.equal(record.parentThreadId, rootThreadId, 'every child request names the actual root thread');
    assert.equal(record.path, lead[0].path, 'the child stays on the same loopback provider (no provider/account switch)');
    const meta = parseTurnMetadata(record.headers);
    if (meta) {
      assert.equal(meta.thread_id, childMeta.thread_id,
        `every child turn stays on the same child thread: ${JSON.stringify(meta.thread_id)}`);
      assert.equal(meta.parent_thread_id, rootThreadId, 'every child turn names the actual root thread');
    }
    const windowId = record.headers['x-codex-window-id'];
    if (typeof windowId === 'string') {
      assert.equal(windowId.startsWith(`${childMeta.thread_id}:`), true,
        `the child window id belongs to the child thread: ${windowId}`);
    }
  }
  // The first task payload must reach the child byte-unchanged on every turn (V2: the readable
  // agent_message payload; V1: the ordinary user turn) -- no mutation, no truncation.
  const taskPayloads = [...new Set(child.flatMap((record) => childTaskPayloads(record.body, challenge)))];
  assert.ok(taskPayloads.length > 0, 'the child must carry the task payload');
  assert.equal(taskPayloads.length, 1,
    `the child task payload must not change between turns: ${JSON.stringify(taskPayloads)}`);
  assert.equal(taskPayloads[0], evidence.taskMessage, 'the child task payload is delivered verbatim');
  assert.equal(JSON.stringify(child[0].body).includes(parentOnlySentinel), false,
    'a fork-none child must not receive the parent-only user-context sentinel');
  assert.ok(JSON.stringify(child[0].body).includes(challenge), 'the child task keeps the task-specific challenge');
  const childUserTexts = child[0].chatBody.messages.filter((message) => message.role === 'user')
    .map((message) => String(message.content));
  assert.ok(childUserTexts.some((text) => text.includes(challenge)),
    `the translated child task must retain the challenge as readable user text: ${JSON.stringify(childUserTexts).slice(0, 600)}`);
  if (cell.multiAgentV2) {
    const task = itemsOf(child[0].body).find((item) => item.type === 'agent_message');
    assert.ok(task, 'a V2 child task arrives as a readable agent_message');
    assert.ok(JSON.stringify(task).includes(challenge), 'the readable agent_message carries the challenge');
    assert.equal(hasOpaqueContent(task), false, 'the V2 child task must carry no encrypted_content');
  } else {
    assert.equal(itemsOf(child[0].body).some((item) => item.type === 'agent_message'), false,
      'V1 delivers an ordinary user task and stays unmarked');
  }

  // ── the child really ran a shell command, and its output came back ──
  const childItems = child.flatMap((record) => itemsOf(record.body));
  const execCall = childItems.find((item) => item.type === 'function_call');
  const execOutput = childItems.find((item) => item.type === 'function_call_output');
  assert.ok(execCall, 'the child must call its shell tool');
  const childToolNames = (child[0].body.tools || []).filter((tool) => tool && tool.type === 'function').map((tool) => tool.name);
  assert.ok(childToolNames.includes(execCall.name),
    `the child must use a shell tool it advertised: ${execCall.name} not in ${JSON.stringify(childToolNames)}`);
  assert.equal(execCall.name, evidence.shellTool, 'the child used the advertised shell tool');
  assert.ok(execOutput, 'the child must see its own tool result in the next request');
  assert.ok(String(execOutput.output).includes(nonce), 'the tool result carries the fresh nonce');
  assert.ok(String(execOutput.output).includes(challenge), 'the tool result carries the challenge');
  assert.equal(fs.readFileSync(harness.artifactPath, 'utf8').trim(), `${challenge}:${nonce}`,
    'the child-owned artifact must contain exactly the challenge and the fresh nonce');

  // ── spawn identity / lifecycle (criterion 6) ──
  //
  // Observed limit, recorded not assumed: the V2 (`collaboration`) build streams NO
  // `collab_tool_call: spawn_agent` item -- its completed-item inventory is
  // [error, collab_tool_call:wait, agent_message]. So there is no universal spawn-event claim here,
  // and no event is synthesized. V1 keeps the exact lifecycle check (its build does emit one, whose
  // receiver_thread_ids name the child thread); V2 is proven from the CANONICAL spawn_agent
  // call/output pair plus the thread correlation asserted above.
  const lifecycle = completedItems(result.stdout);
  t.diagnostic(`memda-delegation-codec ${cell.id} CLI completed-item inventory: ${JSON.stringify(lifecycle.map((item) => `${item.type}:${item.tool || ''}`))}`);
  if (cell.multiAgentV2) {
    const spawnCalls = leadItems.filter((item) => item.type === 'function_call' && item.name === 'spawn_agent');
    assert.ok(spawnCalls.length > 0, 'the transcript must carry the canonical spawn_agent call');
    assert.equal(new Set(spawnCalls.map((call) => call.call_id)).size, 1,
      `exactly one canonical spawn_agent identity: ${JSON.stringify(spawnCalls.map((call) => call.call_id))}`);
    const canonicalCall = spawnCalls[0];
    assert.equal(canonicalCall.namespace, 'collaboration');
    const spawnOutputs = leadItems.filter((item) => item.type === 'function_call_output' && item.call_id === canonicalCall.call_id);
    assert.ok(spawnOutputs.length > 0, 'the canonical spawn_agent call must have its function_call_output');
    assert.equal(new Set(spawnOutputs.map((output) => String(output.output))).size, 1,
      `the canonical spawn output must be stable: ${JSON.stringify(spawnOutputs.map((output) => String(output.output).slice(0, 120)))}`);
    let spawnResult = null;
    try { spawnResult = JSON.parse(String(spawnOutputs[0].output)); } catch { /* asserted just below */ }
    assert.ok(spawnResult && typeof spawnResult === 'object',
      `the spawn output must be the canonical JSON result: ${String(spawnOutputs[0].output).slice(0, 200)}`);
    assert.equal(spawnResult.error, undefined, `the canonical spawn call must succeed: ${JSON.stringify(spawnResult)}`);
    assert.equal(spawnResult.task_name, '/root/wp5_probe_worker',
      `the canonical spawn output must name /root/<task_name>: ${JSON.stringify(spawnResult)}`);
  } else {
    const spawnEvents = lifecycle.filter((item) => item.type === 'collab_tool_call' && String(item.tool).startsWith('spawn'));
    assert.equal(spawnEvents.length, 1,
      `the V1 build streams exactly one spawn lifecycle item: ${JSON.stringify(lifecycle.map((item) => `${item.type}:${item.tool || ''}`))}`);
    const receiverIds = Array.isArray(spawnEvents[0].receiver_thread_ids)
      ? spawnEvents[0].receiver_thread_ids : Object.keys(spawnEvents[0].agents_states || {});
    assert.equal(receiverIds.length, 1, `the V1 spawn event must name exactly one child thread: ${JSON.stringify(spawnEvents[0])}`);
    assert.equal(receiverIds[0], childMeta.thread_id,
      'the V1 spawn lifecycle event names the same child thread the child requests run on');
  }

  // ── the unpredictable nonce travels child → parent, exactly once ──
  const lastLeadItems = JSON.stringify(itemsOf(lead.at(-1).body));
  assert.ok(lastLeadItems.includes(evidence.childFinal),
    `the child's final answer must reach the parent conversation: ${lastLeadItems.slice(-600)}`);
  const callIds = itemsOf(lead.at(-1).body).filter((item) => item.type === 'function_call').map((item) => item.call_id);
  assert.equal(new Set(callIds).size, callIds.length, 'no duplicated tool call ids in the parent transcript');
  const finals = agentMessageTexts(result.stdout);
  assert.equal(finals.length, 1, `the lead must produce exactly one final answer item: ${JSON.stringify(finals)}`);
  assert.ok(finals[0].includes(nonce), `the lead final answer must contain the child nonce: ${finals[0]}`);
  // Final-source check, separate from the round-trip above: the scripted lead never invents the
  // nonce, so the nonce in the parent's final is traceable to the child's OWN emitted answer.
  assert.ok(evidence.observedReply && evidence.observedReply.includes(nonce),
    `the lead answer must be built from an observed child reply: ${JSON.stringify(evidence.observedReply)}`);
  assert.ok(finals[0].includes(evidence.childFinal),
    `the parent final must quote the child's own answer text: ${finals[0]}`);
  assert.ok(finals[0].includes(evidence.observedReply),
    'the parent final must be the observed child reply, not a script constant');
  assert.equal(fs.existsSync(harness.artifactPath), true, 'the artifact is owned by the child run, not by the assertion');
}

for (const cell of DELEGATION_CELLS) {
  test(`Memda delegation codec: ${cell.id} (${cell.namespace}) spawns a real child, runs a real shell tool, and returns its nonce to the parent`, { skip: skipCatalogProbe() }, async (t) => {
    await runDelegationCodecCell(t, cell);
  });
}

// The V2 follow-up path on a RETAINED worker (collaboration.followup_task), so a
// correction reaches the child and its reply survives back to the parent. There is no V1
// equivalent (multi_agent_v1 advertises send_input, not send_message/followup_task).
test('Memda delegation codec: V2 followup_task delivers a correction to the retained worker and returns its reply', { skip: skipCatalogProbe() }, async (t) => {
  const challenge = `challenge-${crypto.randomBytes(8).toString('hex')}`;
  const nonce = crypto.randomBytes(16).toString('hex');
  const correctionNonce = crypto.randomBytes(16).toString('hex');
  const correction = `correction-${crypto.randomBytes(8).toString('hex')}`;
  const harness = await createDelegationCodecHarness(t, {
    task: { namespace: 'collaboration', challenge, nonce, correction, correctionNonce },
  });
  assert.equal(fs.existsSync(harness.artifactPath), false, 'no artifact may exist before the child runs');
  const result = await harness.run(harness.argsFor({
    multiAgentV2: true,
    prompt: `Spawn one subagent for the task, wait for it, send it the correction, then report the final answer.\nTask challenge: ${challenge}`,
  }));
  const evidence = harness.evidence();
  const lead = harness.leadRequests();
  const child = harness.childRequests();
  const digest = await codexBinaryDigest();
  t.diagnostic(`memda-delegation-codec V2-followup: cli=${CODEX} ${codexVersionFor(CODEX)} sha256=${digest.slice(0, 16)} exit=${result.code}${result.signal ? `/${result.signal}` : ''} leadRequests=${lead.length} childRequests=${child.length} followupArgs=${JSON.stringify(evidence.followupArgs)} protocolIssues=${JSON.stringify(evidence.protocolIssues)} stderr=${result.stderr.replace(/\s+/g, ' ').slice(-400)}`);

  assert.equal(result.signal, null, `codex must exit on its own; stderr=${result.stderr.slice(-1200)}`);
  assert.equal(result.code, 0, `codex exit=${result.code}; stderr=${result.stderr.slice(-1200)}\nstdout=${result.stdout.slice(-800)}`);
  assert.deepEqual(evidence.protocolIssues, [],
    `the follow-up conversation must match the advertised schema: ${JSON.stringify(evidence.protocolIssues)}`);
  assert.ok(evidence.followupArgs, 'the lead must have called the advertised follow-up operation');
  assert.equal(typeof evidence.followupArgs.target, 'string', 'the follow-up names a real target from spawn_agent');
  assert.equal(evidence.followupArgs.message, correction, 'the correction payload is delivered verbatim');
  assert.ok(child.length >= 3, `the retained worker must serve a second turn; got ${child.length}: ${JSON.stringify(child.map((record) => itemsOf(record.body).length))}`);
  assert.ok(JSON.stringify(itemsOf(child.at(-1).body)).includes(correction),
    'the child request must carry the exact correction payload');
  assert.ok(JSON.stringify(itemsOf(lead.at(-1).body)).includes(correctionNonce),
    'the corrected reply must reach the parent conversation');
  const finals = agentMessageTexts(result.stdout);
  assert.equal(finals.length, 1, `the lead must produce exactly one final answer item: ${JSON.stringify(finals)}`);
  assert.ok(finals[0].includes(correctionNonce), `the lead final answer must contain the corrected reply nonce: ${finals[0]}`);
  assert.ok(evidence.observedCorrectionReply && evidence.observedCorrectionReply.includes(correctionNonce),
    `the corrected answer must be built from an observed child reply: ${JSON.stringify(evidence.observedCorrectionReply)}`);
  assert.ok(finals[0].includes(evidence.correctionFinal),
    `the parent final must quote the child's own corrected answer: ${finals[0]}`);
});
