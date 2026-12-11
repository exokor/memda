'use strict';

// Unit test for the pure verdict parser exported by bin/gmail-live-proof.js.
// The parser is the only
// logic that decides PASS / BLOCKED / FAIL, so it is tested with canned claude stream-json transcripts;
// the real-CLI proof itself is run by hand (see the script header), never from a unit test.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

// The MCP server name is the agent project's directory, resolved from the tree's own layout table
// (tools/lib-repo-layout.js) rather than a literal: the OSS export re-spells `packages/agent/` as
// `packages/agent/`, so a hardcoded name goes stale there (tools/layout-literal-lint.js rule 1).
const { projectDirs, NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout');
const MCP_SERVER = projectDirs()[NAME_TO_PROJECT.get('memda')];

const {
  parseArgs, validateRequired, refusePrimary, buildPrompt, redactAddresses, parseVerdict,
  releaseDevChild, UsageError, EXIT_PASS, EXIT_FAILED, EXIT_BLOCKED,
  DEFAULT_DEV_READY_MS, DEFAULT_DEV_DEADLINE_MS,
} = require('../bin/gmail-live-proof.js');

const FRESH = '2026-12-02T10:00:00.000Z';
const STALE = '2026-12-01T01:56:37.000Z';
const SEARCH = 'mcp__memda__memda_mail_search';
const READ = 'mcp__memda__memda_mail_read';
const OFFERED = ['Bash', SEARCH, READ];

const line = (o) => JSON.stringify(o);
const initEvent = (tools, servers = [{ name: MCP_SERVER, status: 'connected' }]) =>
  line({ type: 'system', subtype: 'init', tools, mcp_servers: servers });
const toolUse = (id, name, input = {}) =>
  line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const toolResult = (id, payload) =>
  line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: JSON.stringify(payload) }] }] } });
const resultEvent = (t) => line({ type: 'result', subtype: 'success', result: t });

test('gmail-live-proof parseArgs/validateRequired/refusePrimary', () => {
  const opts = parseArgs(['--sender', 'Example']);
  assert.equal(opts.sender, 'Example');
  assert.equal(opts.sessionDeadlineMs, 10 * 60 * 1000);
  assert.throws(() => validateRequired(parseArgs([])), /--sender/);
  assert.throws(() => parseArgs(['--nope']), UsageError);
  assert.match(refusePrimary({ ctmPort: 3456 }), /3456/);
  assert.match(refusePrimary({ ctmPort: 4300, memdaPort: 3457 }), /3457/);
  const live = path.join(os.homedir(), '.memda', 'data');
  assert.match(refusePrimary({ ctmPort: 4300, memdaPort: 4301, dataDir: live }), /\.memda\/data/);
});

test('gmail-live-proof --dev-ready-ms default + parse', () => {
  // The default readiness budget is 15 min and the dev deadline sits above it, so the readiness
  // wait is never silently truncated by the dev deadline on a default run.
  assert.equal(DEFAULT_DEV_READY_MS, 15 * 60 * 1000);
  assert.equal(parseArgs(['--sender', 'Example']).devReadyMs, DEFAULT_DEV_READY_MS);
  assert.ok(DEFAULT_DEV_DEADLINE_MS > DEFAULT_DEV_READY_MS, 'dev deadline must stay above the ready wait');
  assert.equal(parseArgs(['--sender', 'Example', '--dev-ready-ms', '42000']).devReadyMs, 42000);
  assert.throws(() => parseArgs(['--dev-ready-ms', 'soon']), /--dev-ready-ms must be an integer/);
  assert.throws(() => parseArgs(['--dev-ready-ms']), /needs a value/);
  assert.doesNotThrow(() => validateRequired(parseArgs(['--sender', 'Example', '--dev-ready-ms', '1', '--dev-deadline-ms', '1'])));
});

test('gmail-live-proof releaseDevChild is a no-op for a missing child', () => {
  assert.doesNotThrow(() => releaseDevChild(null));
  assert.doesNotThrow(() => releaseDevChild(undefined));
});

test('gmail-live-proof buildPrompt + redactAddresses', () => {
  assert.equal(buildPrompt(' Example '), 'find my most recent email reply from Example and summarize it');
  assert.equal(redactAddresses('x example+news@example.com y'), 'x <address> y');
});

test('gmail-live-proof PASS: fresh ok:true search result', () => {
  const raw = [
    initEvent(OFFERED),
    toolUse('t1', SEARCH, { query: 'from:Example' }),
    toolResult('t1', { ok: true, account_kind: 'personal', messages: [{ id: 'm1', date: FRESH }] }),
    resultEvent('the launch reply'),
  ].join('\n');
  const v = parseVerdict(raw);
  assert.equal(v.kind, 'PASS');
  assert.equal(v.exitCode, EXIT_PASS);
  assert.equal(v.line, `PASS: read a message dated ${FRESH}`);
});

test('gmail-live-proof PASS: read shape + newest of several', () => {
  const one = [
    initEvent(OFFERED),
    toolUse('t1', READ, { id: 'm1' }),
    toolResult('t1', { ok: true, message: { id: 'm1', date: '2026-12-03T00:00:00.000Z' } }),
  ].join('\n');
  assert.equal(parseVerdict(one).line, 'PASS: read a message dated 2026-12-03T00:00:00.000Z');
  const many = [
    initEvent(OFFERED),
    toolUse('t1', SEARCH, {}),
    toolResult('t1', { ok: true, messages: [{ date: '2026-12-02T01:00:00.000Z' }, { date: '2026-12-04T09:00:00.000Z' }] }),
  ].join('\n');
  assert.equal(parseVerdict(many).line, 'PASS: read a message dated 2026-12-04T09:00:00.000Z');
});

test('gmail-live-proof BLOCKED: ok:false owner_step + code, newlines collapsed', () => {
  const raw = [
    initEvent(OFFERED),
    toolUse('t1', SEARCH, {}),
    toolResult('t1', { ok: false, code: 'share_off', owner_step: 'Turn on Share.\nThen retry.' }),
  ].join('\n');
  const v = parseVerdict(raw);
  assert.equal(v.kind, 'BLOCKED');
  assert.equal(v.exitCode, EXIT_BLOCKED);
  assert.equal(v.line, 'BLOCKED: Turn on Share. Then retry. code=share_off');
});

test('gmail-live-proof FAIL: no tool / not offered / stale / hub_exec / gws / cli error', () => {
  assert.match(parseVerdict([initEvent(OFFERED), resultEvent('none')].join('\n')).line, /no memda_mail_search call/);
  assert.equal(parseVerdict([initEvent(['Bash'])].join('\n')).line, 'FAIL: memda_mail_search not offered');
  assert.match(
    parseVerdict([initEvent(OFFERED), toolUse('t1', SEARCH, {}), toolResult('t1', { ok: true, messages: [{ date: STALE }] })].join('\n')).line,
    /not after 2026-12-01/,
  );
  assert.match(parseVerdict([initEvent(OFFERED), toolUse('t1', 'mcp__memda__hub_exec', { command: 'x' })].join('\n')).line, /hub_exec/);
  assert.match(parseVerdict([initEvent(OFFERED), toolUse('t1', 'Bash', { command: 'gws gmail list' })].join('\n')).line, /gws/);
  assert.match(parseVerdict('', { claudeExitCode: 3 }).line, /claude exited with code 3/);
  assert.equal(parseVerdict('').line, 'FAIL: claude produced no stream-json output');
  const v = parseVerdict([initEvent(OFFERED), resultEvent('nope')].join('\n'));
  assert.equal(v.exitCode, EXIT_FAILED);
});

test('gmail-live-proof PASS wins over an earlier refusal and tolerates a non-JSON line', () => {
  const raw = [
    'garbage', initEvent(OFFERED),
    toolUse('t1', READ, {}), toolResult('t1', { ok: false, code: 'x', owner_step: 'y' }),
    toolUse('t2', SEARCH, {}), toolResult('t2', { ok: true, messages: [{ date: FRESH }] }),
  ].join('\n');
  assert.equal(parseVerdict(raw).kind, 'PASS');
});
