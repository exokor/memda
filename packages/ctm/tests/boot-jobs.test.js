'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { createBootJobs, readPackageVersion, semverCompare, isHumanPromptCandidate, cleanFirstMessage } = require('../server/boot');

// (TDZ hazard) server/boot.js must be require()-able standalone with
// stubbed deps — nothing in it may reach back into server.js's module scope.

test('boot.js is require()-able standalone and createBootJobs returns the expected surface', () => {
  const jobs = createBootJobs({
    installRoot: path.join(__dirname, '..', '..', '..'),
    telemetry: { track() {}, trackFunnelStep() {} },
    trackUpdateTelemetry: () => {},
    updateTelemetryErrorKind: () => 'unknown',
    broadcastToAll: () => {},
    dbModule: { getDbPath: () => ':memory:', getDomainDb: () => ({ prepare: () => ({ all: () => [] }) }), setSessionTitleNew: () => {} },
    isCtmInternalSession: () => false,
    callClaudeAsync: async () => '[]',
    detachOwnerMutation: async (label, fn) => fn(),
    inRestoreStorm: () => false,
    offthreadRead: async ({ onFail }) => onFail(),
    env: {},
    logger: { log() {}, warn() {}, error() {} },
  });
  assert.equal(typeof jobs.getCurrentVersion, 'function');
  assert.equal(typeof jobs.checkForUpdates, 'function');
  assert.equal(typeof jobs.updateStateIsStale, 'function');
  assert.equal(typeof jobs.refreshUpdateState, 'function');
  assert.equal(typeof jobs.runAutoTitleGeneration, 'function');
  assert.equal(typeof jobs.healStartupTaskSessionIds, 'function');
  assert.equal(typeof jobs.updateState, 'object');
});

test('semverCompare: strictly-newer comparison used by the update checker', () => {
  assert.equal(semverCompare('1.2.3', '1.2.2'), 1);
  assert.equal(semverCompare('1.2.2', '1.2.3'), -1);
  assert.equal(semverCompare('1.2.3', '1.2.3'), 0);
});

test('readPackageVersion: reads a package.json version field, returns null on failure', () => {
  const ownVersion = readPackageVersion(path.join(__dirname, '..', 'package.json'));
  assert.equal(typeof ownVersion, 'string');
  assert.equal(readPackageVersion('/nonexistent/package.json'), null);
});

// --- tier-3 titles come only from a human prompt ---

// A stubbed auto-title run: candidate rows go in through the offthreadRead DI seam,
// the prompt is spied on, and the setSessionTitleNew writes are recorded.
async function runAutoTitle({ rows, reply = '[]' }) {
  const prompts = [];
  const writes = [];
  const jobs = createBootJobs({
    installRoot: path.join(__dirname, '..'),
    telemetry: {},
    trackUpdateTelemetry: () => {},
    updateTelemetryErrorKind: () => 'unknown',
    broadcastToAll: () => {},
    dbModule: {
      getDbPath: () => ':memory:',
      setSessionTitleNew: (...args) => writes.push(args),
    },
    isCtmInternalSession: () => false,
    callClaudeAsync: async (prompt) => { prompts.push(prompt); return reply; },
    detachOwnerMutation: async (label, fn) => fn(),
    inRestoreStorm: () => false,
    offthreadRead: async ({ onSuccess }) => onSuccess({ rows }),
    logger: { log() {}, warn() {}, error() {} },
  });
  await jobs.runAutoTitleGeneration();
  return { prompts, writes };
}

test('the auto-title prompt carries only human-provenance first messages', async () => {
  const { prompts } = await runAutoTitle({
    rows: [
      { session_id: 's-human', provider: 'claude', first_message: 'fix the login bug' },
      { session_id: 's-caveat', provider: 'claude', first_message: '<local-command-caveat>The command below…' },
      { session_id: 's-task', provider: 'claude', first_message: '<task-notification><task-id>t1</task-id></task-notification>' },
      { session_id: 's-agents', provider: 'claude', first_message: '# AGENTS.md instructions for /x' },
      { session_id: 's-compact', provider: 'claude', first_message: 'This session is being continued from a previous conversation that ran out of context.' },
    ],
  });
  assert.equal(prompts.length, 1, 'exactly one LLM call for the one eligible row');
  const prompt = prompts[0];
  assert.ok(prompt.includes('fix the login bug'), 'the human prompt is sent');
  assert.ok(prompt.includes('[s-human]'), 'the human session id is sent');
  for (const [id, marker] of [
    ['s-caveat', '<local-command-caveat>'],
    ['s-task', '<task-notification>'],
    ['s-agents', '# AGENTS.md instructions for'],
    ['s-compact', 'This session is being continued from a previous conversation'],
  ]) {
    assert.ok(!prompt.includes(marker), `${id}: ${marker} must not reach the LLM`);
    assert.ok(!prompt.includes(`[${id}]`), `${id} must not be a prompt line`);
  }
});

test('rows written by the boot job carry title_source ai_title / status generated', async () => {
  const { writes } = await runAutoTitle({
    rows: [{ session_id: 's-human', provider: 'claude', first_message: 'fix the login bug' }],
    reply: 'Here you go:\n[{"id":"s-human","title":"Login bug fix"}]',
  });
  assert.deepEqual(writes, [['s-human', 'Login bug fix', false, { source: 'ai_title', status: 'generated' }]]);
});

test('predicate: isHumanPromptCandidate reads provider + classifyUserProvenance only', () => {
  assert.equal(isHumanPromptCandidate('claude', 'fix the login bug'), true);
  assert.equal(isHumanPromptCandidate(undefined, 'fix the login bug'), true, 'a caller with no provider defaults to claude');
  for (const text of [
    '<local-command-caveat>…', '<task-notification>x</task-notification>', '# AGENTS.md instructions for /x',
    'This session is being continued from a previous conversation', '<command-name>/model</command-name>',
    'Base directory for this skill: /x', '[Request interrupted by user]',
  ]) {
    assert.equal(isHumanPromptCandidate('claude', text), false, `${text} is not a human prompt`);
  }
  assert.equal(isHumanPromptCandidate('claude', ''), false, 'an empty first message is never titleable');
  // openai-only envelope: a bare session-id echo is harness context for an openai row, plain text
  // for a claude one (the classifier's only provider-dependent rule).
  const uuid = '01234567-89ab-cdef-0123-456789abcdef';
  assert.equal(isHumanPromptCandidate('openai', uuid), false);
  assert.equal(isHumanPromptCandidate('claude', uuid), true);
  // a skill invocation is typed by the human, unlike a builtin local command's echo
  assert.equal(isHumanPromptCandidate('claude', '<command-name>/design-doc</command-name>'), true);
  // resume boilerplate is NOT an envelope the classifier knows — such a row is human, so
  // cleanFirstMessage keeps stripping the prefix rather than the row being dropped
  assert.equal(isHumanPromptCandidate('claude', 'Resume: update checkout'), true);
});

test('a human row whose text starts with resume boilerplate is titled, not dropped', async () => {
  const { prompts } = await runAutoTitle({
    rows: [{ session_id: 's-resume', provider: 'claude', first_message: 'Resume: update checkout' }],
  });
  assert.ok(prompts[0].includes('[s-resume]'), 'the resume-boilerplate row is still a candidate');
  assert.ok(prompts[0].includes('update checkout'), 'its text survives, prefix stripped');
  assert.ok(!prompts[0].includes('Resume: update checkout'), 'the prefix itself is stripped from the prompt');
});

test('cleanFirstMessage still strips the resume forms the classifier does not cover', () => {
  assert.equal(cleanFirstMessage('Resume: update checkout'), 'update checkout');
  assert.equal(cleanFirstMessage('Summary:\nrefactor the parser'), 'refactor the parser');
  // the whole boilerplate line goes (the local `[^\n]*` tail), it is not a topic to keep
  assert.equal(cleanFirstMessage('Continue the conversation from where we stopped'), '');
  assert.equal(cleanFirstMessage('[Request interrupted by user] then fix tests'), 'then fix tests');
  assert.equal(cleanFirstMessage(''), '');
});

test('twin: /api/sessions/generate-titles gates on the same predicate (source contract)', () => {
  const src = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'session-messages.js'))).replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* session-messages API moved out of server.js */;
  const start = src.indexOf("await _readSessionCatalogOffThread('generate-titles')");
  assert.ok(start >= 0, 'apiGenerateTitles catalog read not found in server.js');
  const block = src.slice(start, src.indexOf('const batch = needTitles.slice(0, 20)', start));
  assert.match(block, /isHumanPromptCandidate\(s\.provider, s\.firstMessage\)/, 'the twin calls the shared predicate');
  assert.doesNotMatch(block, /This session is being continued/, 'no ad-hoc compaction regex left in the twin');
  assert.doesNotMatch(src, /function cleanFirstMessage\(/, 'one cleanFirstMessage — the server/boot.js copy');
});

test('healStartupTaskSessionIds: reports skipped when the deprecated identity columns are absent', async () => {
  const jobs = createBootJobs({
    installRoot: __dirname,
    telemetry: {},
    trackUpdateTelemetry: () => {},
    updateTelemetryErrorKind: () => 'unknown',
    broadcastToAll: () => {},
    dbModule: {
      getDomainDb: () => ({ prepare: () => ({ all: () => [{ name: 'id' }, { name: 'created_at' }] }) }),
    },
    isCtmInternalSession: () => false,
    callClaudeAsync: async () => '[]',
    detachOwnerMutation: async (label, fn) => fn(),
    inRestoreStorm: () => false,
    offthreadRead: async () => [],
  });
  const result = await jobs.healStartupTaskSessionIds();
  assert.deepEqual(result, { skipped: 'no-startup-identity-columns' });
});

test('checkForUpdates: on fetch failure, records the error on updateState and returns it', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => { throw new Error('network down'); };
  try {
    const jobs = createBootJobs({
      installRoot: path.join(__dirname, '..'),
      telemetry: {},
      trackUpdateTelemetry: () => {},
      updateTelemetryErrorKind: (e) => e.message,
      broadcastToAll: () => {},
      dbModule: {},
      isCtmInternalSession: () => false,
      callClaudeAsync: async () => '[]',
      detachOwnerMutation: async (label, fn) => fn(),
      inRestoreStorm: () => false,
      offthreadRead: async () => [],
      logger: { log() {}, warn() {}, error() {} },
    });
    const state = await jobs.checkForUpdates('test');
    assert.equal(state.error, 'network down');
    assert.equal(state.updateAvailable, false);
  } finally {
    global.fetch = originalFetch;
  }
});

test('checkForUpdates: CTM_DISABLE_UPDATE_CHECKS=1 never reaches the npm registry, on every caller', async () => {
  // The switch used to gate only server.js's startup/daily timers, so the page's own
  // GET /api/updates/check?refresh=1 (3 s after load) still fetched the registry and a dev or
  // render instance showed the update wizard whenever a newer create-memda was published.
  const originalFetch = global.fetch;
  let fetches = 0;
  global.fetch = async () => { fetches += 1; return { ok: true, json: async () => ({ version: '999.0.0' }) }; };
  try {
    const jobs = createBootJobs({
      installRoot: path.join(__dirname, '..'),
      telemetry: {},
      trackUpdateTelemetry: () => {},
      updateTelemetryErrorKind: (e) => e.message,
      broadcastToAll: () => { throw new Error('a disabled check must not broadcast'); },
      dbModule: {},
      isCtmInternalSession: () => false,
      callClaudeAsync: async () => '[]',
      detachOwnerMutation: async (label, fn) => fn(),
      inRestoreStorm: () => false,
      offthreadRead: async () => [],
      env: { CTM_DISABLE_UPDATE_CHECKS: '1' },
      logger: { log() {}, warn() {}, error() {} },
    });
    const state = await jobs.refreshUpdateState('api_refresh');
    assert.equal(fetches, 0);
    assert.equal(state.updateAvailable, false);
    assert.equal(state.latestVersion, null);
    assert.equal(state.currentVersion, readPackageVersion(path.join(__dirname, '..', 'package.json')));
  } finally {
    global.fetch = originalFetch;
  }
});
