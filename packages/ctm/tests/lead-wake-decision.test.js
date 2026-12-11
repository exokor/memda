'use strict';

//
// `leadWakeMode` answered 'wait' 245 times and 'hook' 95 times to Claude leads over 24 h and
// nothing recorded WHICH branch decided -- so there was no fact to fix. This change adds
// `leadWakeDecision(id, deps)` (the mode PLUS the branch that produced it, one `lead-wake-decided`
// session-diagnostic row per decision) and `leadWakeMode` is now its `.mode`, so every existing
// caller keeps its exact answer.
//
// Every test below injects its deps: `getSession`, `dbModule`, `hookStatus`, `port`, `fs`, `stateDir`,
// `now`, `recordSessionDiagnostic`. Nothing here reads the real `~/.claude/settings.json`, the real
// data dir or a live CTM session -- a bare run must pass on a machine whose real data dir happens to
// hold a fresh `.armed`/`.delivered` marker for this lead id.

const test = require('node:test');
const { describe } = test;
const assert = require('node:assert/strict');

const {
  leadWakeDecision, leadWakeMode, callerLeadWake, callerLeadWakeDecision, waitWakeMode, waitWakeDecision,
  WAKE_BRANCH, LEAD_WAKE_DECIDED_EVENT, leadHarnessType, capWaitMsForLead, CODEX_LEAD_WAIT_CAP_MS,
} = require('../lib/session-create/lead-wake');

const LEAD_ID = 'lead-ctm';
const PORT = 3456;
const NO_MARKER_STATE_DIR = '/tmp/no-marker-dir';

// A hookStatus reader whose plan carries the `worker-watch` row (`missing` empty = installed)...
const statusInstalled = () => ({ state: 'ok', missing: [], extra: [], filePath: '/home/u/.claude/settings.json' });
// ...one whose plan is missing it (drifted / never installed / installed for another port)...
const statusMissing = () => ({
  state: 'drifted',
  missing: [
    { kind: 'Stop', matcher: '', command: 'ctm-hook', timeout: 15, route: 'worker-watch' },
    { kind: 'PreToolUse', matcher: '*', command: 'ctm-hook', timeout: 15, route: 'status-hook' },
  ],
  extra: [],
  filePath: '/home/u/.claude/settings.json',
});
// ...and one whose plan carries NO `missing` array at all (an unreadable status is not evidence).
const statusUnreadable = () => undefined;

// The harness reader: a live session of `type` plus an injectable agent-sessions row.
const claudeDeps = (extra = {}) => ({ getSession: (id) => (String(id) === LEAD_ID ? { type: 'claude-code' } : null), ...extra });
const codexDeps = (extra = {}) => ({ getSession: (id) => (String(id) === LEAD_ID ? { type: 'codex' } : null), ...extra });

// The armed-marker read: a FRESH fs object per test, so the module-level WeakMap cache (keyed by
// the fs module) never carries one test's answer into the next. `readdir` throwing is "no marker dir".
const noMarkerFs = () => ({
  readdirSync: () => { const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error; },
  statSync: () => ({ mtimeMs: 0 }),
});
const armedMarkerFs = (nowMs) => ({
  readdirSync: () => ['w-1.armed', 'w-1.delivered'],
  statSync: () => ({ mtimeMs: nowMs - 1000 }),
});
// The Claude path with no armed marker under an isolated state dir: the settings probe is reached.
const probeDeps = (extra = {}) => ({
  ...claudeDeps(extra), fs: noMarkerFs(), stateDir: NO_MARKER_STATE_DIR, now: () => 1_000_000, port: PORT,
});
// The recorded rows of ONE decision, written through the caller's own recorder.
const recordingDeps = (inner) => {
  const rows = [];
  const deps = { ...inner, recordSessionDiagnostic: (sessionId, event, data) => rows.push({ sessionId, event, data }) };
  return { deps, rows };
};

describe('leadWakeDecision names the branch that decided, for every branch it lists', () => {
  test('no-caller: an empty id never consults the harness or the hook', () => {
    let probed = 0;
    const deps = probeDeps({ hookStatus: () => { probed += 1; return statusInstalled(); } });
    const decision = leadWakeDecision('', deps, 'delegate');
    assert.equal(decision.branch, WAKE_BRANCH.NO_CALLER);
    assert.equal(decision.mode, 'wait');
    assert.equal(decision.harness, '');
    assert.equal(decision.live_type, '');
    assert.equal(probed, 0, 'no caller -> the settings file is never read');
    assert.equal(leadWakeMode('', deps), 'wait');
  });

  test('harness-not-claude: the raw live type rides along (unmapped types are what the caller needs)', () => {
    const deps = codexDeps({ hookStatus: statusInstalled, port: PORT });
    const decision = leadWakeDecision(LEAD_ID, deps, 'delegate');
    assert.equal(decision.branch, WAKE_BRANCH.HARNESS_NOT_CLAUDE);
    assert.equal(decision.mode, 'wait');
    assert.equal(decision.harness, 'codex');
    assert.equal(decision.live_type, 'codex');
    assert.equal(leadWakeMode(LEAD_ID, deps), 'wait');

    // A live type CTM has no mapping for is reported RAW, and still reads as not-Claude.
    const unmapped = { getSession: () => ({ type: 'terminal' }), hookStatus: statusInstalled, port: PORT };
    assert.equal(leadWakeDecision(LEAD_ID, unmapped).branch, WAKE_BRANCH.HARNESS_NOT_CLAUDE);
    assert.equal(leadWakeDecision(LEAD_ID, unmapped).live_type, 'terminal');
    // An unknown caller (no live session, no row) is not Claude either.
    assert.equal(leadWakeDecision(LEAD_ID, { getSession: () => null, dbModule: {}, hookStatus: statusInstalled, port: PORT }).branch, WAKE_BRANCH.HARNESS_NOT_CLAUDE);
  });

  test('armed-marker: the watcher\'s own marker wins before the settings probe is read', () => {
    let probed = 0;
    const deps = {
      ...claudeDeps({ hookStatus: () => { probed += 1; return statusMissing(); }, port: PORT }),
      fs: armedMarkerFs(1_000_000), stateDir: NO_MARKER_STATE_DIR, now: () => 1_000_000,
    };
    const decision = leadWakeDecision(LEAD_ID, deps, 'delegate');
    assert.equal(decision.branch, WAKE_BRANCH.ARMED_MARKER);
    assert.equal(decision.mode, 'hook');
    assert.equal(probed, 0, 'the stronger fact is checked first');
    assert.equal(leadWakeMode(LEAD_ID, deps), 'hook');
  });

  test('hook-installed: the planned worker-watch row is present for THIS port', () => {
    const deps = probeDeps({ hookStatus: statusInstalled });
    const decision = leadWakeDecision(LEAD_ID, deps, 'delegate');
    assert.equal(decision.branch, WAKE_BRANCH.HOOK_INSTALLED);
    assert.equal(decision.mode, 'hook');
    assert.deepEqual(decision.missing_routes, []);
    assert.equal(decision.port, PORT);
    assert.equal(leadWakeMode(LEAD_ID, deps), 'hook');
  });

  test('hook-not-installed: the missing planned rows are named', () => {
    const deps = probeDeps({ hookStatus: statusMissing });
    const decision = leadWakeDecision(LEAD_ID, deps, 'delegate');
    assert.equal(decision.branch, WAKE_BRANCH.HOOK_NOT_INSTALLED);
    assert.equal(decision.mode, 'wait');
    assert.deepEqual(decision.missing_routes, ['worker-watch', 'status-hook']);
    assert.equal(leadWakeMode(LEAD_ID, deps), 'wait');

    // A row installed for ANOTHER port reads as missing here, and is named the same way.
    const otherPort = probeDeps({ hookStatus: statusMissing, port: 3457 });
    assert.equal(leadWakeDecision(LEAD_ID, otherPort).branch, WAKE_BRANCH.HOOK_NOT_INSTALLED);
    // ...and an unreadable status (no `missing` array) has no route to name, but is still not evidence.
    const unreadable = probeDeps({ hookStatus: statusUnreadable });
    assert.equal(leadWakeDecision(LEAD_ID, unreadable).branch, WAKE_BRANCH.HOOK_NOT_INSTALLED);
    assert.deepEqual(leadWakeDecision(LEAD_ID, unreadable).missing_routes, []);
  });

  test('no-hook-status-fn: a build that ships no reader (`hookStatus: null`)', () => {
    const deps = probeDeps({ hookStatus: null });
    const decision = leadWakeDecision(LEAD_ID, deps, 'delegate');
    assert.equal(decision.branch, WAKE_BRANCH.NO_HOOK_STATUS_FN);
    assert.equal(decision.mode, 'wait');
    assert.equal(leadWakeMode(LEAD_ID, deps), 'wait');
  });

  test('threw: an unreadable hook status is named, and the answer stays the fail-safe wait', () => {
    const boom = new Error('settings.json unreadable');
    boom.name = 'HookStatusUnreadable';
    const deps = probeDeps({ hookStatus: () => { throw boom; } });
    const decision = leadWakeDecision(LEAD_ID, deps, 'delegate');
    assert.equal(decision.branch, WAKE_BRANCH.THREW);
    assert.equal(decision.mode, 'wait');
    assert.equal(decision.error, 'HookStatusUnreadable');
    assert.equal(leadWakeMode(LEAD_ID, deps), 'wait');
  });

  test('every branch label is one of the pinned names', () => {
    assert.deepEqual(
      Object.values(WAKE_BRANCH).sort(),
      // `External-lead` is added -- the branch an ext: lead always gets.
      ['armed-marker', 'external-lead', 'harness-not-claude', 'hook-installed', 'hook-not-installed', 'no-caller', 'no-hook-status-fn', 'threw', 'wake-carried-fact'],
    );
  });

  test('the decision carries ctm_root and the port it was made for', () => {
    const decision = leadWakeDecision(LEAD_ID, probeDeps({ hookStatus: statusInstalled }), 'delegate');
    assert.equal(typeof decision.ctm_root, 'string');
    assert.ok(decision.ctm_root.length > 0, 'the installer root (or this checkout) is always named');
    assert.equal(decision.port, PORT);
    assert.equal(decision.harness, 'claude');
    assert.equal(decision.live_type, 'claude-code');
  });
});

describe('an ext: lead is always woken by memda_worker_wait', () => {
  const EXT_CLAUDE = 'ext:claude:abcdefgh1234';
  const EXT_CODEX = 'ext:codex:01929f00-abcd';

  test('leadWakeDecision answers wait/external-lead for an ext: id, before the harness test', () => {
    let probed = 0;
    const deps = probeDeps({ getSession: () => null, hookStatus: () => { probed += 1; return statusInstalled(); } });
    for (const [id, harness] of [[EXT_CLAUDE, 'claude'], [EXT_CODEX, 'codex']]) {
      const decision = leadWakeDecision(id, deps, 'delegate');
      assert.equal(decision.mode, 'wait', id);
      assert.equal(decision.branch, WAKE_BRANCH.EXTERNAL_LEAD, id);
      assert.equal(decision.branch, 'external-lead');
      assert.equal(decision.harness, harness, id);
      assert.equal(leadWakeMode(id, deps), 'wait');
    }
    assert.equal(probed, 0, 'the hook is never probed for an external lead');
  });

  test('leadHarnessType parses the harness from the id (no live map, no agent_sessions row)', () => {
    const deps = { getSession: () => { throw new Error('no live map for an ext lead'); }, dbModule: { getAgentSessionByCtmId: () => { throw new Error('no row'); } } };
    assert.equal(leadHarnessType(EXT_CLAUDE, deps), 'claude');
    assert.equal(leadHarnessType(EXT_CODEX, deps), 'codex');
    assert.equal(leadHarnessType('', deps), '');
  });

  test('an ext:codex wait is capped at the Codex 300 s ceiling; ext:claude is not capped', () => {
    assert.equal(capWaitMsForLead(600000, EXT_CODEX, {}), CODEX_LEAD_WAIT_CAP_MS);
    assert.ok(CODEX_LEAD_WAIT_CAP_MS <= 300000, 'the Codex MCP call ceiling');
    assert.equal(capWaitMsForLead(600000, EXT_CLAUDE, {}), 600000);
    assert.equal(capWaitMsForLead(600000, 'no-such-id', {}), 600000, 'an unknown lead is never capped');
  });

  test('the decision still records one row, under the ext: id', () => {
    const { deps, rows } = recordingDeps(probeDeps({ getSession: () => null, hookStatus: statusInstalled }));
    const decision = leadWakeDecision(EXT_CLAUDE, deps, 'delegate');
    assert.equal(decision.branch, 'external-lead');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].sessionId, EXT_CLAUDE);
    assert.equal(rows[0].data.branch, 'external-lead');
    assert.equal(rows[0].data.mode, 'wait');
  });
});

describe('a pty-typed Claude lead reaches the hook branches', () => {
  // 41 of the decisions in the window named branch `harness-not-claude` with `live_type:'pty'`
  // for 3 lanes whose `agent_sessions.provider` is `claude`. This change sends the terminal type through the
  // same `agentOf` helper, so those lanes reach the armed-marker / hook-probe branches instead.
  const ptyDeps = (extra = {}) => ({
    getSession: (id) => (String(id) === LEAD_ID ? { type: 'pty' } : null),
    dbModule: { getAgentSessionByCtmId: () => ({ provider: 'claude' }) },
    fs: noMarkerFs(), stateDir: NO_MARKER_STATE_DIR, now: () => 1_000_000, port: PORT,
    ...extra,
  });

  test('pty live type + a claude provider row no longer records "harness-not-claude"', () => {
    const { deps, rows } = recordingDeps(ptyDeps({ hookStatus: statusInstalled }));
    const decision = leadWakeDecision(LEAD_ID, deps, 'delegate');
    assert.equal(decision.harness, 'claude', 'the provider row answers when the type is terminal');
    assert.equal(decision.live_type, 'pty', 'the raw live type is still reported');
    assert.notEqual(decision.branch, WAKE_BRANCH.HARNESS_NOT_CLAUDE);
    assert.equal(decision.branch, WAKE_BRANCH.HOOK_INSTALLED, 'it reached the hook probe');
    assert.equal(decision.mode, 'hook');
    assert.equal(leadWakeMode(LEAD_ID, ptyDeps({ hookStatus: statusInstalled })), 'hook');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].data.branch, WAKE_BRANCH.HOOK_INSTALLED);
    assert.equal(rows[0].data.harness, 'claude', 'the diagnostic carries the resolved harness');
    assert.equal(rows[0].data.live_type, 'pty');
  });

  test('the same lane reaches the armed-marker branch when the watcher has run for it', () => {
    const deps = ptyDeps({ hookStatus: statusMissing, fs: armedMarkerFs(1_000_000) });
    const decision = leadWakeDecision(LEAD_ID, deps, 'delegate');
    assert.equal(decision.branch, WAKE_BRANCH.ARMED_MARKER);
    assert.equal(decision.mode, 'hook');
    assert.equal(decision.harness, 'claude');
    assert.equal(decision.live_type, 'pty');
  });

  test('a pty lead whose row is NOT claude keeps the wait answer under harness-not-claude', () => {
    const deps = ptyDeps({ hookStatus: statusInstalled, dbModule: { getAgentSessionByCtmId: () => ({ provider: 'codex' }) } });
    const decision = leadWakeDecision(LEAD_ID, deps, 'delegate');
    assert.equal(decision.branch, WAKE_BRANCH.HARNESS_NOT_CLAUDE);
    assert.equal(decision.harness, 'codex');
    assert.equal(decision.mode, 'wait');
  });
});

describe('exactly one lead-wake-decided row per decision, and a writer can never change it', () => {
  test('one row, the lead as session_id, the whole data payload', () => {
    const { deps, rows } = recordingDeps(probeDeps({ hookStatus: statusInstalled }));
    const decision = leadWakeDecision(LEAD_ID, deps, 'delegate');
    assert.equal(decision.mode, 'hook');
    assert.equal(rows.length, 1, 'one decision -> one row');
    const [row] = rows;
    assert.equal(row.sessionId, LEAD_ID);
    assert.equal(row.event, LEAD_WAKE_DECIDED_EVENT);
    assert.equal(row.event, 'lead-wake-decided');
    assert.deepEqual(Object.keys(row.data).sort(), [
      'branch', 'caller', 'ctm_root', 'error', 'harness', 'live_type', 'missing_routes', 'mode', 'pid', 'port',
    ]);
    assert.equal(row.data.mode, 'hook');
    assert.equal(row.data.branch, 'hook-installed');
    assert.equal(row.data.harness, 'claude');
    assert.equal(row.data.live_type, 'claude-code');
    assert.equal(row.data.port, PORT);
    assert.equal(row.data.pid, process.pid);
    assert.deepEqual(row.data.missing_routes, []);
    assert.equal(row.data.caller, 'delegate');
  });

  test('the wait and resume wrappers record their own caller, and leadWakeMode records a probe', () => {
    const { deps, rows } = recordingDeps(probeDeps({ hookStatus: statusMissing }));
    waitWakeDecision(LEAD_ID, 'timeout', deps);
    callerLeadWakeDecision('thread-1', { ...deps, delegateWorker: { resolveParentCtmSessionId: () => ({ parent_ctm_session_id: LEAD_ID }) } });
    leadWakeMode(LEAD_ID, deps); // the route's own probe: a decision, but not a response path
    assert.deepEqual(rows.map((row) => row.data.caller), ['wait', 'resume', '']);
    assert.deepEqual(rows.map((row) => row.data.branch), ['hook-not-installed', 'hook-not-installed', 'hook-not-installed']);
    assert.ok(rows.every((row) => row.sessionId === LEAD_ID), 'every row names the lead');
  });

  test('a throwing writer does not change the answer', () => {
    const deps = { ...probeDeps({ hookStatus: statusInstalled }), recordSessionDiagnostic: () => { throw new Error('diag ring closed'); } };
    const decision = leadWakeDecision(LEAD_ID, deps, 'delegate');
    assert.equal(decision.mode, 'hook');
    assert.equal(decision.branch, WAKE_BRANCH.HOOK_INSTALLED);
    assert.equal(leadWakeMode(LEAD_ID, deps), 'hook');
  });

  test('no recorder at all is not an error (a stripped build, a unit test with plain deps)', () => {
    const decision = leadWakeDecision(LEAD_ID, probeDeps({ hookStatus: statusInstalled }), 'delegate');
    assert.equal(decision.mode, 'hook');
  });
});

describe('the wrappers keep every earlier answer (their callers are unchanged)', () => {
  test('callerLeadWake: resolver throw, unresolved caller, and a live Claude caller', () => {
    assert.equal(callerLeadWake('thread-1', { delegateWorker: { resolveParentCtmSessionId: () => { throw new Error('core db closed'); } } }), 'wait');
    assert.equal(callerLeadWake('thread-1', { delegateWorker: { resolveParentCtmSessionId: () => ({ parent_ctm_session_id: '', parent_resolution: 'unresolved' }) }, ...probeDeps({ hookStatus: statusInstalled }) }), 'wait');
    const live = { delegateWorker: { resolveParentCtmSessionId: () => ({ parent_ctm_session_id: LEAD_ID, parent_resolution: 'live' }) }, ...probeDeps({ hookStatus: statusInstalled }) };
    assert.equal(callerLeadWake('thread-1', live), 'hook');
    assert.equal(callerLeadWakeDecision('thread-1', live).branch, WAKE_BRANCH.HOOK_INSTALLED);
  });

  test('callerLeadWakeDecision reports "threw" and records under the caller when the resolver dies', () => {
    const { deps, rows } = recordingDeps({ delegateWorker: { resolveParentCtmSessionId: () => { throw new Error('core db closed'); } } });
    const decision = callerLeadWakeDecision('thread-1', deps);
    assert.equal(decision.mode, 'wait');
    assert.equal(decision.branch, WAKE_BRANCH.THREW);
    assert.equal(decision.error, 'Error');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].data.caller, 'resume');
    assert.equal(rows[0].sessionId, 'thread-1', 'the lead is unknown, so the row names the caller');
  });

  test('waitWakeMode: only a no-fact wake asks the hook question', () => {
    const hooked = probeDeps({ hookStatus: statusInstalled });
    assert.equal(waitWakeMode(LEAD_ID, 'timeout', hooked), 'hook');
    assert.equal(waitWakeMode(LEAD_ID, 'advisory', hooked), 'hook');
    assert.equal(waitWakeMode(LEAD_ID, 'generation', hooked), 'hook');
    assert.equal(waitWakeMode(LEAD_ID, 'terminal', hooked), 'wait');
    assert.equal(waitWakeMode(LEAD_ID, 'user_input', hooked), 'wait');
    assert.equal(waitWakeMode(LEAD_ID, 'timeout'), 'wait');
  });

  test('waitWakeDecision on a fact-carrying wake names its own branch and never reads the settings file', () => {
    let probed = 0;
    const { deps, rows } = recordingDeps(probeDeps({ hookStatus: () => { probed += 1; return statusInstalled(); } }));
    const decision = waitWakeDecision(LEAD_ID, 'terminal', deps);
    assert.equal(decision.mode, 'wait');
    assert.equal(decision.branch, WAKE_BRANCH.WAKE_CARRIED_FACT);
    assert.equal(probed, 0, 'a wake that carried a fact is itself the answer');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].data.branch, 'wake-carried-fact');
    assert.equal(rows[0].data.caller, 'wait');
  });
});
