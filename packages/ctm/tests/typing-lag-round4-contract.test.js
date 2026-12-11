'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const {
  CODEX_BULK_INPUT_MIN_BYTES,
  computeFlushRedrawVerdict,
  isCodexBulkInput,
} = require('../lib/terminal-output-flush');

const root = path.join(__dirname, '..');
// apiDiagnosticsClientHealth moved VERBATIM out of server.js into
// lib/api/diagnostics.js, so its body now reads server.js bindings as `_deps.<name>`. Source
// assertions read the module with that seam prefix stripped and appended to server.js (same
// convention as tests/memda-history-request-contract.test.js).
const diagnosticsApiSource = fs.readFileSync(path.join(root, 'lib', 'api', 'diagnostics.js'), 'utf8')
  .replace(/\b_deps\./g, '')
  .replace(/\nmodule\.exports = [\s\S]*$/, '')
  .replace(/require\('\.\.\//g, "require('./lib/");
const createRuntime = [
  fs.readFileSync(path.join(root, 'lib', 'session-create', 'attachment.js'), 'utf8'),
  fs.readFileSync(path.join(root, 'lib', 'session-create', 'response.js'), 'utf8'),
].join('\n');

test('computes each redraw predicate once on one bounded batch tail', () => {
  const calls = new Map();
  const count = (name, value) => () => {
    calls.set(name, (calls.get(name) || 0) + 1);
    return value;
  };
  const verdict = computeFlushRedrawVerdict('x'.repeat(200_000) + '\x1b[?2026hframe\x1b[?2026l', {
    agentType: 'codex',
    lastInputTs: 900,
    now: 1000,
    maxTailChars: 32 * 1024,
    predicates: {
      completeSyncFrame: count('complete', true),
      codexComposerInputRedraw: count('composer', true),
      codexSynchronizedTuiRedraw: count('sync', true),
      recentCodexNativeSkillRedraw: count('skill', false),
      codexNativeRedrawContinuation: count('continuation', false),
      claudeTuiRedraw: count('claude', false),
    },
  });

  assert.equal(verdict.fastRelease, true);
  assert.equal(verdict.isCodexRedraw, true);
  assert.ok(verdict.classifiedChars <= 32 * 1024);
  assert.deepEqual(Object.fromEntries(calls), {
    complete: 1, composer: 1, sync: 1, skill: 1, continuation: 1, claude: 1,
  });
});

test('only treats paste-class input as Codex bulk input', () => {
  assert.equal(CODEX_BULK_INPUT_MIN_BYTES, 64);
  assert.equal(isCodexBulkInput('a'), false);
  assert.equal(isCodexBulkInput('🙂'), false);
  assert.equal(isCodexBulkInput('x'.repeat(63)), false);
  assert.equal(isCodexBulkInput('x'.repeat(64)), true);
  assert.equal(isCodexBulkInput('x'.repeat(200)), true);
});

test('server wiring persists telemetry and uses synchronous input fast paths', () => {
  // _handleInputPrepared moved VERBATIM out of server.js into lib/terminal-input-prepared.js,
  // so its bodies read server.js bindings as `_deps.<name>`; append the module with the seam prefix
  // stripped (same convention as the diagnosticsApiSource above).
  const terminalInputPreparedSource = fs.readFileSync(path.join(root, 'lib', 'terminal-input-prepared.js'), 'utf8')
    .replace(/\b_deps\./g, '')
    .replace(/\nmodule\.exports = [\s\S]*$/, '');
  const server = `${require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')}\n${createRuntime}\n${diagnosticsApiSource}\n${terminalInputPreparedSource}`;
  assert.match(server, /recordSessionDiagnostic\([^\n]*['"]typing-latency-rollup['"]/);
  assert.match(server, /recordSessionDiagnostic\([^\n]*['"]interaction-stall['"]/);
  assert.match(server, /const authorization = _authorizeWsMessage\(ws, msg\.type[,)]/);
  assert.match(server, /typeof authorization\.then === ['"]function['"]/);
  assert.match(server, /const suppression = _prepareRestoreReplaySuppressionForInput\(/);
  assert.match(server, /typeof suppression\.then === ['"]function['"]/);
  assert.doesNotMatch(server, /async function _prepareRestoreReplaySuppressionForInput/);
  assert.match(
    server,
    /const flushRedrawVerdict = CTM_FLUSH_VERDICT_MEMO\s*\? computeFlushRedrawVerdict\([\s\S]{0,1200}: null;/,
    'the memo rollback must not evaluate the new predicate fan',
  );
  const host = fs.readFileSync(path.join(root, 'workers', 'session-host-process.js'), 'utf8');
  assert.match(host, /CTM_MIRROR_CONTROL_FLUSH_GUARD !== '0'/);
  assert.match(host, /protectIncompleteOnFlush: MIRROR_CONTROL_FLUSH_GUARD_ENABLED/);
});

test('defers activity detector fan but keeps rendered-frame detection synchronous', () => {
  const server = `${require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')}\n${createRuntime}\n${diagnosticsApiSource}`;
  const processBody = server.slice(
    server.indexOf('const processPtyData ='),
    server.indexOf('const _ptyDataQueue =', server.indexOf('const processPtyData =')),
  );
  const deferredAt = processBody.indexOf('setImmediate(() => {');
  assert.ok(deferredAt > 0, 'processPtyData must have one deferred post-effect lane');
  for (const detector of [
    '_isActivePtyChunk(',
    '_isStatusOnlyPtyChunk(',
    '_isBusyStatusPtyChunk(',
    '_hasBufferedBusyStatusPtyEvidence(',
    '_isPtyUserInputEchoActivitySuppressed(',
  ]) {
    assert.ok(
      processBody.indexOf(detector) > deferredAt,
      `${detector} must run after the setImmediate boundary`,
    );
  }
  assert.ok(
    processBody.indexOf('_isRenderedFramePtyChunk(') < deferredAt,
    'rendered-frame detection must remain synchronous for resume readiness',
  );
});

test('client wiring debounces draft scans and bypasses hidden derivations', () => {
  const client = readDashboardClientSource(root);
  assert.match(client, /function _scheduleCodexDraftScan\(/);
  assert.match(client, /if \(raw\.length < 64\) return false/);
  assert.match(client, /\(\?:completion\|image\)/);
  assert.match(client, /CTM_CODEX_DRAFT_SCAN_MS/);
  assert.match(client, /s\.writer\?\.queue\s*\|\|\s*s\.writer\?\._chunking/);
  assert.match(client, /_ctmCodexDraftScanCount/);
  assert.match(client, /_ctmCodexPromptViewportAnalysisCooperative\(s\)/);
  const refreshObservedDraft = client.match(/function _codexNativeComposerRefreshObservedDraft[\s\S]*?\n}/)?.[0] || '';
  assert.match(refreshObservedDraft, /_terminalInputDraftPrimeForCodexNativeComposer/);
  assert.match(client, /_scheduleCodexDraftScan\(observedSession/);
  assert.match(client, /_scheduleCodexDraftScan\(s, 'composer-owns-input-prime'\)/);
  assert.doesNotMatch(client, /terminalPickerVisible\s*=.*getComputedStyle/);
  const cacheKeyBody = client.match(/function _ctmCodexPromptViewportCacheKey[\s\S]*?\n}/)?.[0] || '';
  const boundedCacheKey = cacheKeyBody.split('if (!_ctmCodexScanBoundsEnabled())')[0];
  assert.doesNotMatch(boundedCacheKey, /viewportY|baseY/);
  assert.match(client, /function _ctmCodexComposerRowFingerprint\(/);
  assert.match(client, /key\.composerHash === cached\.composerHash/);
  assert.match(client, /const outputVisible = state\.activeTab === msg\.id \|\| isSessionVisibleInSplit\(msg\.id\)/);
  assert.match(client, /if \([^\n]*!outputVisible\)[\s\S]{0,800}_terminalQueueOutputForLater\(s, msg\.data\)[\s\S]{0,300}return/);
  assert.match(client, /const WAKE_IDLE_SLICE_MS = 8/,
    'best-effort wake refresh remains bounded without an input-gating flag');
  assert.doesNotMatch(client, /function _wakeIdleWorkBlockedByInput\(|_deferWakeIdleDrainForInput/,
    'wake refresh work no longer competes with or delays terminal input');
  const gridCorrection = client.match(/function _queueTerminalActivationGridCorrection[\s\S]*?\n}/)?.[0] || '';
  assert.match(gridCorrection, /_terminalRecentUserInputActive\(s\)/);
  assert.match(gridCorrection, /setTimeout\(/);
});

test('a cursor stranded off the prompt cannot pin a stale prompt-viewport analysis after the lease', () => {
  const runtime08 = path.join(root, 'public', 'js', 'terminal', 'runtime-08.js');
  const src = fs.readFileSync(runtime08, 'utf8');
  const fn = (name) => extractFunctionSource(src, name, { kind: 'function', sourcePath: runtime08 }).text;
  let now = 1000;
  const ctx = vm.createContext({
    Date: { now: () => now },
    CTM_CODEX_SCAN_CACHE_LEASE_MS: 120,
    _ctmCodexScanBoundsEnabled: () => true,
    _ctmCodexScanMemoRecord: () => {},
    _ctmPromptDraftText: (x) => String(x || ''),
    _ctmPromptDraftNorm: (x) => String(x || '').trim(),
    _ctmCodexPromptImageCompatibility: (a, b) => ({ compatible: a === b }),
    _ctmBufferLineText: (line) => line?.translateToString?.() || '',
    _ctmCodexPromptMarkerCol: (t) => String(t || '').indexOf('›'),
    _ctmCodexWrappedPromptGroupAtUncached: (s, row) => {
      const text = s.term.buffer.active.getLine(row).translateToString();
      const col = text.indexOf('›');
      if (col < 0) return null;
      const visibleDraft = text.slice(col + 1).trim();
      return { startRow: row, endRow: row, promptCol: col, visibleDraft, projectionCandidates: [{ endRow: row, visibleDraft, allowedWithoutDraft: true }] };
    },
  });
  vm.runInContext([
    'CtmCodexPromptViewportCacheKey', 'CtmCodexPromptViewportCacheKeyEquals', 'CtmCodexPromptViewportRowSpanHash',
    'CtmCodexComposerRowSpan', 'CtmCodexComposerRowFingerprint', 'CtmCodexShiftPromptAnalysis',
    'CtmCodexPromptViewportAnalysisCurrent', 'CtmCodexPromptGroupProjection', 'CtmCodexPromptViewportProjectionKey',
    'CtmCodexPromptViewportProjection', 'CtmCodexPromptViewportAnalysisStep', 'CtmCodexPromptViewportAnalysis',
  ].map((n) => fn(`_${n.charAt(0).toLowerCase()}${n.slice(1)}`)).join('\n'), ctx);
  const lines = Array.from({ length: 56 }, () => '');
  lines[45] = '› $';
  const s = {
    term: { cols: 252, rows: 56, buffer: { active: {
      length: 56, viewportY: 0, baseY: 0, cursorY: 40, // provider parked the cursor on a blank row, 5 above the prompt
      getLine: (row) => ({ translateToString: () => lines[row] || '' }),
    } } },
    _terminalInputDraft: { text: '$' },
  };
  const draftAt45 = () => ctx._ctmCodexPromptViewportAnalysis(s, 0, 55).byRow.get(45)?.visibleDraft;
  assert.equal(draftAt45(), '$');
  now += 121;
  lines[45] = '› refactor the parser module; the fix did not land';
  assert.equal(draftAt45(), 'refactor the parser module; the fix did not land', 'blank cursor-row hash must not keep the stale prompt group');
});
