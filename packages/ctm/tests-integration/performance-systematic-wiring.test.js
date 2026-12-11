'use strict';

const { readDashboardClientSource } = require('../tests/helpers/dashboard-client-source');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { readServerWithSessionCreate } = require('../tests/helpers/session-create-source');

const root = path.join(__dirname, '..');
const server = readServerWithSessionCreate(root);
// shard S3: apiSessionMessages / _computePromptMessagesFromFreshestSource moved to
// lib/api/session-messages.js. The two guards below slice those bodies out of this combined
// text, so keep it beside `server` instead of widening the shared helper.
const sessionMessagesSource = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(root, 'lib', 'api', 'session-messages.js'))).replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/");
const serverWithSessionMessages = `${server}\n${sessionMessagesSource}`;
// shard S4: apiDiagnosticsPerfSummary moved VERBATIM to lib/api/diagnostics.js; the diagnostics
// guard below reads server.js plus that module (deps prefix stripped).
const serverWithDiagnostics = `${server}\n${fs.readFileSync(path.join(root, 'lib', 'api', 'diagnostics.js'), 'utf8').replace(/\b_deps\./g, '')}`;
// shard S6: apiAttachSession moved VERBATIM to lib/api/session-attach.js; the attach-path PTY-output
// wiring pin below reads server.js plus that module (deps prefix stripped).
const serverWithSessionAttach = `${server}\n${fs.readFileSync(path.join(root, 'lib', 'api', 'session-attach.js'), 'utf8').replace(/\b_deps\./g, '')}`;
// shard S15: apiSetupStatus (and the 16 handlers beside it) moved VERBATIM to
// lib/api/setup-wizard-handlers.js; the setup-status guard below reads server.js plus that
// module (deps prefix stripped) so its slice still spans the real body.
const serverWithSetupWizard = `${server}\n${fs.readFileSync(path.join(root, 'lib', 'api', 'setup-wizard-handlers.js'), 'utf8').replace(/\b_deps\./g, '')}`;
const index = readDashboardClientSource(root);
const sessionStream = fs.readFileSync(path.join(root, 'lib', 'session-stream.js'), 'utf8');
const readPoolWorkerHandle = fs.readFileSync(path.join(root, 'lib', 'read-pool-worker-handle.js'), 'utf8');
const readPoolWorker = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(root, 'workers', 'read-pool-worker.js')));

function runStreamSpanProbe(flag) {
  const script = `
    const fs = require('node:fs/promises');
    const os = require('node:os');
    const path = require('node:path');
    const perf = require('./lib/perf-tracker');
    const { SessionStream } = require('./lib/session-stream');
    (async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ctm-stream-span-'));
      const file = path.join(dir, 'synthetic.jsonl');
      const stream = new SessionStream({ ringSize: 8 });
      stream._state.set('agent-1', stream._createSessionState('agent-1', 'ctm-1', file));
      await fs.writeFile(file, '{"type":"noop"}\\n');
      await stream._readAndProcessOnce('agent-1', file, { drain: true });
      const before = perf.getRecentSpans({ maxAgeMs: 60000, limit: 1000 }).recent;
      const line = JSON.stringify({ type: 'noop', value: 'x'.repeat(2 * 1024 * 1024) }) + '\\n';
      await fs.appendFile(file, line);
      await stream._readAndProcessOnce('agent-1', file, { drain: true });
      const after = perf.getRecentSpans({ maxAgeMs: 60000, limit: 1000 }).recent;
      const count = (rows, name) => rows.filter(row => row.name === name).length;
      process.stdout.write(JSON.stringify({
        tail: count(after, 'stream:jsonl-tail') - count(before, 'stream:jsonl-tail'),
        process: count(after, 'stream:process-entry') - count(before, 'stream:process-entry'),
      }));
      await fs.rm(dir, { recursive: true, force: true });
    })().catch(error => {
      console.error(error);
      process.exitCode = 1;
    });
  `;
  const env = { ...process.env };
  env.CTM_PERF_SPAN_MIN_MS = '0';
  if (flag === undefined) delete env.CTM_INPUT_LATENCY_TELEMETRY;
  else env.CTM_INPUT_LATENCY_TELEMETRY = flag;
  return JSON.parse(execFileSync(process.execPath, ['-e', script], {
    cwd: root,
    env,
    encoding: 'utf8',
  }));
}

test('interactive input and session-stream lanes carry named latency spans', () => {
  assert.match(server, /_typingInteractionTelemetryEnabled\s*=\s*process\.env\.CTM_TYPING_E2E_TELEMETRY\s*!==\s*'0'/);
  assert.match(server, /_perfTracker\.wrap\('ws:message'/);
  // The sampled `[input-lat]` recv->pty-write telemetry (typing-latency-under-codex-streaming-design)
  // — including its `_inputLatSampleCounter % 100` sample gate, the `[input-lat] recvToPtyUs=` log
  // line, and the server-side `scanMemoHitPct=` log — has been removed from server.js entirely
  // (zero matches anywhere in the repo outside the reference notes). The client-side
  // scanMemoHits/scanMemoMisses counters below still exist and are still asserted.
  assert.match(index, /scanMemoHits:/);
  assert.match(index, /scanMemoMisses:/);
  assert.match(server, /\[output-gap\] session=/);
  assert.equal((serverWithSessionAttach.match(/\.notePtyOutput\(/g) || []).length, 2);
  assert.match(server, /\.noteFrameDelivered\(\)/);
  assert.ok(
    server.indexOf('inputReceivedAtNs = process.hrtime.bigint()')
      < server.indexOf('msg = JSON.parse(raw)'),
    'receive timestamp must be captured before JSON parsing',
  );
  assert.match(sessionStream, /require\('\.\/perf-tracker'\)/);
  assert.match(sessionStream, /CTM_INPUT_LATENCY_TELEMETRY/);
  assert.match(sessionStream, /runInputLatencySpan\('stream:jsonl-tail'/);
  assert.match(sessionStream, /runInputLatencySpan\('stream:process-entry'/);
  assert.match(sessionStream, /process\.env\.CTM_INPUT_LATENCY_TELEMETRY\s*!==\s*'0'/);
});

test('large synthetic stream appends record spans only when input telemetry is enabled', () => {
  const enabled = runStreamSpanProbe(undefined);
  assert.ok(enabled.tail >= 2, `expected chunk-level tail spans: ${JSON.stringify(enabled)}`);
  assert.equal(enabled.process, 1);
  assert.deepEqual(runStreamSpanProbe('0'), { tail: 0, process: 0 });
});

test('server diagnostics reconcile memory owners without request-time process sampling', () => {
  assert.match(serverWithDiagnostics, /buildMemoryLedger\(/);
  assert.match(serverWithDiagnostics, /_sessionResourceSampler\.snapshot\?\.processTree/);
  assert.match(serverWithDiagnostics, /providerIndex:\s*_desktopIndex\.status\(\)/);
  assert.doesNotMatch(serverWithDiagnostics, /perf-summary[\s\S]{0,3000}sampleProcessGroup\(/);
});

test('server configures and admits both serialized cache byte budgets', () => {
  assert.match(server, /CTM_MSG_RESPONSE_CACHE_MAX_BYTES/);
  assert.match(server, /CTM_MSG_RESPONSE_CACHE_MAX_ENTRY_BYTES/);
  assert.match(server, /createTerminalSnapshotBudget\(/);
  assert.match(server, /_terminalSnapshotBudget\.admit\(/);
  assert.match(server, /_msgResponseCache\.shrinkToBytes\(/);
  assert.match(server, /_terminalSnapshotBudget\.shrinkToBytes\(/);
});

test('conversation requests resolve exclusion rows through the interactive read lane', () => {
  assert.match(server, /_runReadPoolOp\('readSessionMessageExclusions'/);
  const start = serverWithSessionMessages.indexOf('async function apiSessionMessages');
  // shard S3: bound at the moved module's next declaration (apiSessionMessages is no longer
  // followed by server.js's _promptVersionHash in this combined text).
  const end = serverWithSessionMessages.indexOf('\nasync function _computePromptMessagesFromFreshestSource', start);
  const handler = serverWithSessionMessages.slice(start, end);
  assert.match(handler, /_loadSessionMessageExclusionsOffThread/);
  assert.doesNotMatch(handler, /_loadSessionMessageExclusions\(sessionId\)/);
  assert.doesNotMatch(handler, /buildSessionFileResponse/);
  assert.match(handler, /_buildSessionMessagesPageResponseFromRowsOffThread/);
  assert.match(handler, /sessionImagesDir:\s*dbModule\.SESSION_IMAGES_DIR/);
  assert.doesNotMatch(handler, /readSessionImageRefsFromDir/);
  assert.doesNotMatch(handler, /dbModule\.readSessionImageRefs/);
});

// The v4 payload alone must
// carry the manifest directory and the CTM session id — manifest dirs are keyed by the CTM id,
// while `sessionId: rowSourceId` addresses the rows. The worker resolves them off the
// main thread; a removed field fails here by name instead of silently dropping thumbnails.
test('conversation v4 requests hand the worker the manifest dir and the CTM session id', () => {
  const start = serverWithSessionMessages.indexOf('if (conversationContract === 4) {');
  const end = serverWithSessionMessages.indexOf('if (conversationContract === 3) {', start);
  assert.ok(start >= 0 && end > start, 'the v4 branch must precede the v3 branch');
  const v4Block = serverWithSessionMessages.slice(start, end);
  assert.match(v4Block, /imageSessionId:\s*sessionId,/, 'v4 payload must send the CTM session id for manifests');
  assert.match(v4Block, /sessionImagesDir:\s*dbModule\.SESSION_IMAGES_DIR,/, 'v4 payload must send the manifest directory');
});

test('request control paths never fall back to the primary SQLite handle', () => {
  assert.match(server, /const handled = await _dispatchAuthorizedHttpHandler\(req, res, url,[\s\S]{0,160}handlePromptApi\(req, res, url,/);

  const setupStart = serverWithSetupWizard.indexOf('async function apiSetupStatus');
  const setupEnd = serverWithSetupWizard.indexOf('async function apiSetupDetectCodexCli', setupStart); // apiSetup* handlers moved to lib/api/setup.js (shard S2) and lib/api/setup-wizard-handlers.js (shard S15)
  const setupHandler = serverWithSetupWizard.slice(setupStart, setupEnd);
  assert.match(setupHandler, /_controlSnapshot\.getSetting\('ui_setup_device_label'/);
  assert.doesNotMatch(setupHandler, /dbAsync\.getSetting/);
  assert.doesNotMatch(setupHandler, /readFileSync|existsSync/);

  const securityStart = server.indexOf('async function _buildRemoteSecuritySummary');
  const securityEnd = server.indexOf('function _storageRiskSnapshot', securityStart);
  const securityHandler = server.slice(securityStart, securityEnd);
  assert.match(securityHandler, /_runReadPoolOp\('readRemoteSecuritySummary'/);
  assert.doesNotMatch(securityHandler, /dbModule\.getDb\(\)|listDeviceTokenDetails/);

  const wsStart = server.indexOf('const _wsMessageHandler');
  const wsEnd = server.indexOf("ws.on('message'", wsStart);
  const wsHandler = server.slice(wsStart, wsEnd);
  assert.match(wsHandler, /runInRequestZone\(\{[\s\S]{0,120}method:\s*'WS'/);
});

test('request-time session projections use only published in-memory state', () => {
  assert.match(server, /_sessionPayload\(session, \{ lightweight: true, stormSafe: true \}\)/);
  assert.match(server, /_sessionTokenSummary\(s, agentType, fileInfo\.filePath, \{[\s\S]{0,260}requestSafe: !allowColdRead/);
  // The memo keys on the summary's counts, not its per-call updatedAt clock; the pin is
  // that the request-time read never hydrates.
  assert.match(server, /runtimeWorkRegistry\.summary\(s\.id, \{ hydrate: false \}\)/);
  assert.doesNotMatch(server, /inspectScrollbackForSession\(sessionId/);

  const hwmStart = server.indexOf('function _sessionMessageRowsHwm');
  const hwmEnd = server.indexOf('function _notifyConversationUpdated', hwmStart);
  const hwm = server.slice(hwmStart, hwmEnd);
  assert.match(hwm, /rowCursorRegistry\.get/);
  assert.doesNotMatch(hwm, /dbModule|getDb\(\)|\.prepare\(/);
});

test('workspace bindings consume read-pool snapshots and never query the primary handle', () => {
  const identityStart = server.indexOf('function _sessionWorkspaceIdentity');
  const identityEnd = server.indexOf('function _recordSessionRuntimeWorkContext', identityStart);
  const identity = server.slice(identityStart, identityEnd);
  assert.match(identity, /_workspaceIdentitySnapshot/);
  assert.doesNotMatch(identity, /dbModule|getSessionIdentity/);

  const refreshStart = server.indexOf('async function _refreshSessionWorktreeStatusCache');
  const refreshEnd = server.indexOf('function _sessionWorktreeStatusPayload', refreshStart);
  assert.match(server.slice(refreshStart, refreshEnd), /_workspaceTrackingRuntime\.refresh\(session/);
  assert.doesNotMatch(server.slice(refreshStart, refreshEnd), /_cachedRichWorktrees|realpathSync|getSessionIdentity/);
});

test('session diagnostics history is served by the interactive read pool', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'session-stream.js'), 'utf8');
  const start = source.indexOf('async function handleSessionDiagnostics');
  const end = source.indexOf('\nfunction handleSessionEvents', start);
  const handler = source.slice(start, end);
  assert.match(handler, /await _deps\.runReadPoolOp\('readSessionDiagnostics'/);
  assert.doesNotMatch(handler, /dbModule\.listSessionDiagnostics/);
});

test('request dispatch contains fail-closed guard rejections', () => {
  const httpStart = server.indexOf('async function _handleHttpRequest');
  const httpEnd = server.indexOf('function _parseSessionId', httpStart);
  assert.match(server.slice(httpStart, httpEnd), /await _dispatchAuthorizedApiRequest\(req, res, url\)/);
  const dispatchStart = server.indexOf('async function _dispatchAuthorizedApiRequest');
  assert.match(server.slice(dispatchStart, httpStart), /await _dispatchAuthorizedHttpHandler\(req, res, url, \(\) => handleApi\(req, res, url\)\)/);

  const wsStart = server.indexOf("ws.on('message'");
  const wsEnd = server.indexOf("ws.on('close'", wsStart);
  const rejection = server.slice(wsStart, wsEnd);
  assert.match(rejection, /\.catch\(\(error\) => \{/);
  assert.match(rejection, /_microsoftOwnerServer\.sendWsFailure\(ws, error\)/);
  assert.match(rejection, /_handleWsRequestError\(error\)/);
});

test('Memda request and heartbeat projections never parse history or identity on main', () => {
  const runtimeStart = server.indexOf('async function apiSessionRuntimeDiagnostics');
  // `_agentWebAccessForSession` (the old end marker) no longer exists in server.js. Its
  // absence made `indexOf` return -1,
  // which `.slice(start, -1)` silently turned into "to (almost) end of file", so this
  // assertion was scanning ~2MB of unrelated code instead of the intended function body.
  // `apiSessionScrollbackArchive` is the function that now immediately follows.
  const runtimeEnd = server.indexOf('async function apiSessionScrollbackArchive', runtimeStart);
  const runtimeHandler = server.slice(runtimeStart, runtimeEnd);
  assert.match(runtimeHandler, /await _resolveMemdaHistorySourceOffThread/);
  assert.match(runtimeHandler, /extractMemdaRuntimeDiagnostics/);
  assert.doesNotMatch(runtimeHandler, /fs\.existsSync|dbModule\.getSessionIdentity/);

  const projectionStart = server.indexOf('function _memdaPendingPermissionProjection');
  const projectionEnd = server.indexOf('function _standupWaitingReason', projectionStart);
  const projection = server.slice(projectionStart, projectionEnd);
  assert.match(projection, /_memdaPendingPermissionSnapshot/);
  assert.doesNotMatch(projection, /findPendingMemdaPermission|fs\.|dbModule/);

  const heartbeatStart = server.indexOf('function _runLiveStatusHeartbeat');
  const heartbeatEnd = server.indexOf("_perfTracker.namedInterval('timer:live-status-heartbeat'", heartbeatStart);
  assert.match(server.slice(heartbeatStart, heartbeatEnd), /_refreshMemdaPendingPermissionsOffThread\(snapshot\)/);
});

test('mobile auth request reads are isolated in the interactive read pool', () => {
  assert.match(server, /_runReadPoolOp\('readMobileAuthStore'/);
  assert.match(server, /readStore: _readMobileAuthStore/);
  assert.match(server, /const authorization = _authorizeWsMessage\(ws, msg\.type[,)]/);
  assert.match(server, /typeof authorization\.then === 'function'[\s\S]{0,80}await authorization/);
  assert.doesNotMatch(server, /mobileAuthStore\.(?:get|list|count|verify)[A-Z][A-Za-z]+\(/);
});

test('an empty prompt index degrades to the bounded stream tail without timeline discovery', () => {
  const start = serverWithSessionMessages.indexOf('async function _computePromptMessagesFromFreshestSource');
  // shard S3: bound at the moved module's next declaration (_apiRecentSessionsLegacy) rather than
  // server.js's apiSessionPrompts, which no longer follows this function.
  const end = serverWithSessionMessages.indexOf('\nasync function _apiRecentSessionsLegacy', start);
  const compute = serverWithSessionMessages.slice(start, end);
  assert.match(compute, /_mergeSessionMessagesWithStreamTail\(sessionId, \[\]/);
  assert.doesNotMatch(compute, /_loadConversationTimelineProjection/);
  const sourceStart = server.indexOf('function _messageIndexPromptSourceIds');
  const sourceEnd = server.indexOf('function _promptRowsFreshness', sourceStart);
  assert.ok(sourceStart >= 0 && sourceEnd > sourceStart);
  assert.doesNotMatch(server.slice(sourceStart, sourceEnd), /getSessionConversationSourceIds/);
  const freshnessStart = server.indexOf('function _promptPreviewFreshnessKey');
  const freshnessEnd = server.indexOf('const _promptIndexBreaker', freshnessStart);
  assert.doesNotMatch(server.slice(freshnessStart, freshnessEnd), /getSessionRowRegistryFreshness/);
});

test('Desktop exports are rendered in the provider child from read-lane exclusions', () => {
  const start = server.indexOf('async function apiSessionExport');
  const end = server.indexOf('function _resolveOwnerCtmSessionId', start);
  const handler = server.slice(start, end);
  assert.match(handler, /_loadSessionMessageExclusionsOffThread/);
  assert.match(handler, /_desktopIndex\.getExportBuffer/);
  assert.doesNotMatch(handler, /_desktopIndex\.getMessages/);
});

test('declared response byte bounds are enforced before worker transfer', () => {
  assert.match(readPoolWorkerHandle, /maxOutputBytes:\s*Math\.max\(0, Number\(lifecycle\.maxOutputBytes\)/);
  assert.match(readPoolWorker, /result\.buffer\.byteLength > task\.maxOutputBytes/);
  assert.match(readPoolWorker, /serializedBytes > task\.maxOutputBytes/);
  assert.match(readPoolWorker, /CTM_READ_POOL_OUTPUT_TOO_LARGE/);
});
