'use strict';

// The single spawn door — intent first, bind last, `dropped/spawn_failed:<code>`
// when a step throws. Over an in-memory database (H-7: nothing is written in-tree) with invented ids.
//
// The call-order guarantee is proved TWICE, so a passing test cannot come from a spy that merely
// agreed with itself:
//   1. the call ORDER is recorded (intent before prepareWorkspace), and
//   2. INSIDE prepareWorkspace the ledger is queried — the row must already exist and be `spawning`.

const test = require('node:test');
const assert = require('node:assert/strict');

const Database = require('better-sqlite3');

const { createOneOffLedger } = require('../lib/oneoff/ledger');
const { ensureOneOffAttempts } = require('../lib/migrations/v71-oneoff-attempts');
const { spawnOneOff, spawnFailureCode } = require('../lib/oneoff/spawn');

const T0 = Date.parse('2026-11-15T00:00:00Z');

function harness({ onCreateSession, expectSpawningRow = true } = {}) {
  const db = new Database(':memory:');
  ensureOneOffAttempts(db);
  const calls = [];
  let clock = T0;
  const ledger = createOneOffLedger({ db, now: () => clock });
  const effects = {
    prepareWorkspace: async (args) => {
      calls.push({ call: 'prepareWorkspace', args });
      // (2): the intent row is already durable, in state `spawning`, before any workspace exists.
      if (expectSpawningRow) {
        const rows = ledger.open({ states: ['spawning'] });
        assert.equal(rows.length, 1, 'the spawning row exists while the workspace is prepared');
        assert.equal(rows[0].family, 'red_fixer');
      }
      return { cwd: '/tmp/wt/fix-red-aaa-a1', branch: args.branchName };
    },
    resolvePick: async (args) => {
      calls.push({ call: 'resolvePick', args });
      return { model: 'claude-opus-5-5', source: 'queue_policy', argv: ['--model', 'claude-opus-5-5'] };
    },
    createSession: async (args) => {
      calls.push({ call: 'createSession', args });
      if (onCreateSession) return onCreateSession(args);
      return { sessionId: 'sess-oneoff-1' };
    },
  };
  return { db, ledger, effects, calls, at: (ms) => { clock = ms; } };
}

const SPEC = Object.freeze({
  family: 'red_fixer',
  workKind: 'fix_request',
  workKeys: ['req-aaa'],
  landingRoot: '/tmp/git-common/landing',
  repoRoot: '/tmp/repo',
  baseRef: 'main',
  worktreeName: 'fix-red-aaa-a1',
  branchName: 'fix/red-aaa-a1',
  title: 'red-fixer: 1 request(s)',
  label: 'Fixing red on main @ 1a2b3c4d5e6f',
  brief: 'Red fixer for 1 fix request(s): req-aaa.\n',
  agent: 'claude',
});

test('intent is written before prepareWorkspace, and the session identity is bound after createSession', async () => {
  const h = harness();
  try {
    const before = h.calls.map((entry) => entry.call);
    const out = await spawnOneOff(SPEC, { ledger: h.ledger, effects: h.effects });
    assert.deepStrictEqual(before, [], 'nothing ran before the door was called');
    assert.deepStrictEqual(h.calls.map((entry) => entry.call), ['prepareWorkspace', 'resolvePick', 'createSession'], 'order');
    assert.match(out.id, /^oo_[0-9a-f]{16}$/);
    assert.equal(out.ctmSessionId, 'sess-oneoff-1');
    assert.equal(out.worktreePath, '/tmp/wt/fix-red-aaa-a1');
    assert.equal(out.branch, 'fix/red-aaa-a1');
    assert.deepStrictEqual(out.pick, { model: 'claude-opus-5-5', source: 'queue_policy', argv: ['--model', 'claude-opus-5-5'] });

    const row = h.db.prepare('SELECT * FROM oneoff_attempts WHERE id=?').get(out.id);
    assert.equal(row.state, 'running', 'the row is running once the session exists');
    assert.equal(row.ctm_session_id, 'sess-oneoff-1');
    assert.equal(row.worktree_path, '/tmp/wt/fix-red-aaa-a1');
    assert.equal(row.branch, 'fix/red-aaa-a1');
    assert.equal(row.work_label, SPEC.label, 'the label rides the row');
    assert.equal(row.hard_cap_at, T0 + 24 * 3_600_000);

    // The workspace effect got exactly the documented arguments plus the work item / attempt (no
    // extra keys leak into a caller's stub). `attempt` is absent from SPEC, so it arrives undefined.
    assert.deepStrictEqual(h.calls[0].args, {
      repoRoot: '/tmp/repo', baseRef: 'main', worktreeName: 'fix-red-aaa-a1', branchName: 'fix/red-aaa-a1',
      key: 'req-aaa', attempt: undefined,
    });
    // …and the pick's own agent/argv/model are what the create sees — the RESOLVED pick object rides
    // along as well, so an effect whose launch shape depends on the lane never re-derives it.
    assert.deepStrictEqual(h.calls[2].args, {
      cwd: '/tmp/wt/fix-red-aaa-a1',
      agent: 'claude',
      model: 'claude-opus-5-5',
      title: 'red-fixer: 1 request(s)',
      argv: ['--model', 'claude-opus-5-5'],
      prompt: SPEC.brief,
      pick: { model: 'claude-opus-5-5', source: 'queue_policy', argv: ['--model', 'claude-opus-5-5'] },
    });
  } finally {
    h.db.close();
  }
});

// Added for the self-restart debugger: the door carries the work item + attempt to a NAMING
// workspace effect, and hands the
// freshly resolved pick object through to the create — the two facts a spawner that derives its own
// branch name, or whose launch shape depends on the pick's LANE, cannot re-derive for itself.
test('the work item/attempt reach the workspace effect and the resolved pick travels with the create', async () => {
  const h = harness();
  try {
    const spec = { ...SPEC, key: 'incident-7', attempt: 2 };
    const out = await spawnOneOff(spec, { ledger: h.ledger, effects: h.effects });

    assert.equal(h.calls[0].call, 'prepareWorkspace');
    assert.equal(h.calls[0].args.key, 'incident-7', 'an explicit key wins over workKeys[0]');
    assert.equal(h.calls[0].args.attempt, 2);

    const created = h.calls.find((entry) => entry.call === 'createSession');
    assert.strictEqual(created.args.pick, out.pick, 'the SAME resolved pick object, not a copy');
    assert.equal(created.args.prompt, spec.brief);
  } finally {
    h.db.close();
  }
});

test('with no key the work item falls back to workKeys[0]; a caller that names its own names still wins', async () => {
  const h = harness();
  try {
    await spawnOneOff({ ...SPEC, key: undefined }, { ledger: h.ledger, effects: h.effects });
    assert.equal(h.calls[0].args.key, 'req-aaa', 'workKeys[0] is the default work item');
    assert.equal(h.calls[0].args.attempt, undefined);
    assert.equal(h.calls[0].args.worktreeName, 'fix-red-aaa-a1', 'the caller\'s own names are still honoured');
  } finally {
    h.db.close();
  }
});

test('a throw from createSession leaves the row dropped/spawn_failed:<code>, and rethrows', async () => {
  const error = new Error('no slots available');
  error.code = 'no_slot';
  const h = harness({ onCreateSession: async () => { throw error; } });
  try {
    await assert.rejects(
      () => spawnOneOff(SPEC, { ledger: h.ledger, effects: h.effects }),
      (thrown) => thrown === error,
      'the caller sees its own error, not a wrapped one',
    );
    const rows = h.ledger.open({ states: ['spawning', 'running', 'ending'] });
    assert.deepStrictEqual(rows, [], 'no live row is left behind');
    const row = h.db.prepare('SELECT * FROM oneoff_attempts').get();
    assert.equal(row.state, 'dropped');
    assert.equal(row.terminal_state, 'dropped');
    assert.equal(row.reason, 'spawn_failed:no_slot');
    assert.equal(row.ctm_session_id, null, 'the failed attempt bound no session');
  } finally {
    h.db.close();
  }
});

test('a throwing prepareWorkspace is recorded too, and a plain Error reads as its name', async () => {
  const h = harness();
  h.effects.prepareWorkspace = async () => { throw new Error('no worktree'); };
  try {
    await assert.rejects(() => spawnOneOff(SPEC, { ledger: h.ledger, effects: h.effects }));
    assert.equal(h.db.prepare('SELECT reason FROM oneoff_attempts').get().reason, 'spawn_failed:Error');
    assert.equal(spawnFailureCode(new Error('x')), 'Error');
    assert.equal(spawnFailureCode(Object.assign(new Error('x'), { code: 'workspace_failed' })), 'workspace_failed');
    assert.equal(spawnFailureCode(null), 'error');
  } finally {
    h.db.close();
  }
});

test('the door refuses a missing worktree path and a missing session id with a typed code', async () => {
  const noCwd = harness();
  noCwd.effects.prepareWorkspace = async () => ({ cwd: '' });
  const noSession = harness({ onCreateSession: async () => ({}) });
  try {
    await assert.rejects(() => spawnOneOff(SPEC, { ledger: noCwd.ledger, effects: noCwd.effects }),
      (error) => error.code === 'workspace_failed');
    await assert.rejects(() => spawnOneOff(SPEC, { ledger: noSession.ledger, effects: noSession.effects }),
      (error) => error.code === 'session_start_failed');
    assert.equal(noCwd.db.prepare('SELECT reason FROM oneoff_attempts').get().reason, 'spawn_failed:workspace_failed');
    assert.equal(noSession.db.prepare('SELECT reason FROM oneoff_attempts').get().reason, 'spawn_failed:session_start_failed');
  } finally {
    noCwd.db.close();
    noSession.db.close();
  }
});

test('label defaults to title, and a pick without an agent keeps the spec agent', async () => {
  const h = harness();
  h.effects.resolvePick = async () => ({ model: 'm', argv: [] });
  try {
    const spec = { ...SPEC, label: undefined, agent: 'codex' };
    await spawnOneOff(spec, { ledger: h.ledger, effects: h.effects });
    const row = h.db.prepare('SELECT work_label FROM oneoff_attempts').get();
    assert.equal(row.work_label, SPEC.title);
    const created = h.calls.find((entry) => entry.call === 'createSession');
    assert.equal(created.args.agent, 'codex', 'a pick with no agent keeps the spec agent');
    assert.deepStrictEqual(created.args.argv, []);
  } finally {
    h.db.close();
  }
});

test('without a ledger the door still runs the effects and writes nothing (the unit-test seam)', async () => {
  const h = harness({ expectSpawningRow: false });
  try {
    const out = await spawnOneOff(SPEC, { ledger: null, effects: h.effects });
    assert.equal(out.ctmSessionId, 'sess-oneoff-1');
    assert.equal(out.id, '', 'no ledger means no row id');
    assert.deepStrictEqual(h.calls.map((entry) => entry.call), ['prepareWorkspace', 'resolvePick', 'createSession']);
    assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM oneoff_attempts').get().n, 0);
  } finally {
    h.db.close();
  }
});

test('a missing effect is named, never silently skipped', async () => {
  const h = harness();
  try {
    await assert.rejects(
      () => spawnOneOff(SPEC, { ledger: h.ledger, effects: { prepareWorkspace: h.effects.prepareWorkspace, resolvePick: h.effects.resolvePick } }),
      /missing createSession/,
    );
    assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM oneoff_attempts').get().n, 0, 'no row is written when the effects are broken');
  } finally {
    h.db.close();
  }
});
