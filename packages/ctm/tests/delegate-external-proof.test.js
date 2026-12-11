'use strict';

// The pure
// pieces of bin/delegate-external-proof.js -- arg parsing and the primary-port / ~/.memda/data
// refusals, the two transcript parsers, and the ok verdict. Nothing here spawns a process, binds a
// port or touches a dev instance: the CLI's own exit-2 refusal is exercised as a shell acceptance
// check (bin/run-test-suite.js keeps this file in the unit tier).
//
// Fixtures use MADE-UP ids only (never a real session id).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');

const {
  parseArgs,
  refusePrimary,
  validateRequired,
  parseClaudeTranscript,
  parseCodexTranscript,
  okVerdict,
  UsageError,
} = require('../bin/delegate-external-proof.js');

const WORKER_ID = '11111111-2222-4333-8444-555555555555';
const EXT_LEAD_ID = 'ext:claude:abcdef1234567890';
const REPORT_PATH = `/tmp/never-written/worker-reports/${WORKER_ID}.md`;

function delegateResult(overrides = {}) {
  return {
    ctm_session_id: WORKER_ID,
    execution_state: 'worker_started',
    parent_ctm_session_id: EXT_LEAD_ID,
    parent_resolution: 'external',
    route: 'route-a',
    model: 'model-a',
    report_path: REPORT_PATH,
    ...overrides,
  };
}

function waitResult(overrides = {}) {
  return { status: 'report_ready', woke_on: 'terminal', report_path: REPORT_PATH, failure: null, ...overrides };
}

// ── arg parsing + refusals ───────────────────────────────────────────────────────────────────────

test('parseArgs reads the required flags and applies defaults', () => {
  const opts = parseArgs(['--ctm-port', '4478', '--memda-port', '4479', '--data-dir', '/tmp/memda-dev-4478']);
  assert.equal(opts.ctmPort, 4478);
  assert.equal(opts.memdaPort, 4479);
  assert.equal(opts.dataDir, '/tmp/memda-dev-4478');
  assert.deepEqual(opts.leads, ['claude', 'codex']);
  assert.equal(opts.codexSandbox, 'workspace-write');
  assert.equal(opts.deadlineMs, 25 * 60 * 1000);
});

test('parseArgs rejects a bad --leads value and an unknown flag', () => {
  assert.throws(() => parseArgs(['--leads', 'gemini']), UsageError);
  assert.throws(() => parseArgs(['--nope']), UsageError);
});

test('validateRequired names the missing required flags', () => {
  assert.throws(() => validateRequired(parseArgs([])), /--ctm-port, --memda-port, --data-dir/);
});

test('refusePrimary refuses the primary workbench ports', () => {
  assert.match(refusePrimary({ ctmPort: 3456, memdaPort: 4479, dataDir: '/tmp/dev' }), /3456/);
  assert.match(refusePrimary({ ctmPort: 4478, memdaPort: 3457, dataDir: '/tmp/dev' }), /3457/);
  assert.equal(refusePrimary({ ctmPort: 4478, memdaPort: 4479, dataDir: '/tmp/memda-dev-4478' }), null);
});

test('refusePrimary refuses the live ~/.memda/data dir', () => {
  const live = path.join(os.homedir(), '.memda', 'data');
  assert.match(refusePrimary({ ctmPort: 4478, memdaPort: 4479, dataDir: live }), /\.memda\/data/);
  assert.equal(refusePrimary({ ctmPort: 4478, memdaPort: 4479, dataDir: path.join(os.tmpdir(), 'memda-dev-4478') }), null);
});

// ── transcript parsers ───────────────────────────────────────────────────────────────────────────

function claudeLine(event) {
  return JSON.stringify(event);
}

test('parseClaudeTranscript extracts the delegate result and the LAST wait result', () => {
  const lines = [
    claudeLine({ type: 'system', subtype: 'init', session_id: 'sess-1' }),
    claudeLine({ type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_1', name: 'mcp__memda__memda_delegate_implementation', input: {} },
    ] } }),
    claudeLine({ type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: JSON.stringify(delegateResult()) }] },
    ] } }),
    claudeLine({ type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_2', name: 'mcp__memda__memda_worker_wait', input: {} },
    ] } }),
    claudeLine({ type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_2', content: JSON.stringify({ status: 'working', woke_on: 'timeout' }) },
    ] } }),
    claudeLine({ type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_3', name: 'mcp__memda__memda_worker_wait', input: {} },
    ] } }),
    claudeLine({ type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_3', content: [{ type: 'text', text: JSON.stringify(waitResult()) }] },
    ] } }),
  ].join('\n');

  const parsed = parseClaudeTranscript(lines);
  assert.equal(parsed.delegate.ctm_session_id, WORKER_ID);
  assert.equal(parsed.delegate.execution_state, 'worker_started');
  assert.equal(parsed.delegate.parent_resolution, 'external');
  // The LAST wait result wins -- not the first (`working`).
  assert.equal(parsed.wait.status, 'report_ready');
  assert.equal(parsed.wait.report_path, REPORT_PATH);
});

test('parseClaudeTranscript tolerates a missing name and falls back to result shape', () => {
  const lines = [
    claudeLine({ type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_x', content: JSON.stringify(delegateResult()) },
    ] } }),
    claudeLine({ type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_y', content: JSON.stringify(waitResult({ status: 'failed', failure: { reason: 'boom' } })) },
    ] } }),
  ].join('\n');
  const parsed = parseClaudeTranscript(lines);
  assert.equal(parsed.delegate.ctm_session_id, WORKER_ID);
  assert.equal(parsed.wait.status, 'failed');
});

test('parseCodexTranscript reads item.completed mcp_tool_call events (content text and structured_content)', () => {
  const lines = [
    JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'thinking' } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'mcp_tool_call', tool: 'memda_delegate_implementation', result: { content: [{ type: 'text', text: JSON.stringify(delegateResult()) }] } } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'mcp_tool_call', tool: 'memda_worker_wait', result: { structured_content: { status: 'working' } } } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'mcp_tool_call', tool: 'memda_worker_wait', result: { content: [{ type: 'text', text: JSON.stringify(waitResult()) }] } } }),
  ].join('\n');

  const parsed = parseCodexTranscript(lines);
  assert.equal(parsed.delegate.execution_state, 'worker_started');
  assert.equal(parsed.delegate.parent_ctm_session_id, EXT_LEAD_ID);
  assert.equal(parsed.wait.status, 'report_ready');
});

// ── the ok verdict ────────────────────────────────────────────────────────────────────

test('okVerdict is true only for a started, external, report_ready worker whose report exists', () => {
  const good = { delegate: delegateResult(), wait: waitResult(), report_file_exists: true };
  assert.equal(okVerdict(good), true);

  assert.equal(okVerdict({ ...good, report_file_exists: false }), false);
  assert.equal(okVerdict({ delegate: delegateResult({ execution_state: 'resolved_native' }), wait: waitResult(), report_file_exists: true }), false);
  assert.equal(okVerdict({ delegate: delegateResult({ parent_resolution: 'unresolved' }), wait: waitResult(), report_file_exists: true }), false);
  assert.equal(okVerdict({ delegate: delegateResult(), wait: waitResult({ status: 'failed' }), report_file_exists: true }), false);
  assert.equal(okVerdict({ delegate: null, wait: waitResult(), report_file_exists: true }), false);
});

test('mergeCodexConfigToml keeps other tables and replaces only the memda and scratch-project tables', () => {
  const { mergeCodexConfigToml, codexConfigToml } = require('../bin/delegate-external-proof.js');
  const ours = codexConfigToml({ nodeBin: '/opt/node', stdioJs: '/srv/stdio.js', memdaPort: 4999, dataDir: '/srv/dev-data', scratch: '/srv/scratch-a' });
  const existing = [
    'model = "fixture-model"',
    '',
    '[mcp_servers."memda"]',
    'command = "/old/node"',
    '',
    '[projects."/srv/other"]',
    'trust_level = "trusted"',
    '',
    '[projects."/srv/scratch-a"]',
    'trust_level = "untrusted"',
  ].join('\n');
  const merged = mergeCodexConfigToml(existing, ours);
  assert.match(merged, /^model = "fixture-model"/);
  assert.match(merged, /\[projects\."\/srv\/other"\]\ntrust_level = "trusted"/);
  assert.doesNotMatch(merged, /\/old\/node/);
  assert.doesNotMatch(merged, /untrusted/);
  assert.equal(merged.split('[mcp_servers."memda"]').length - 1, 1);
  assert.equal(merged.split('[projects."/srv/scratch-a"]').length - 1, 1);
  assert.equal(mergeCodexConfigToml('', ours), ours);
});

test('defaultCodexHome uses <data dir>/codex only when the dev instance created it', () => {
  const { defaultCodexHome } = require('../bin/delegate-external-proof.js');
  assert.deepEqual(defaultCodexHome('/srv/dev-data', () => true), { dir: path.join('/srv/dev-data', 'codex'), shared: true });
  assert.deepEqual(defaultCodexHome('/srv/dev-data', () => false), { dir: null, shared: false });
});
