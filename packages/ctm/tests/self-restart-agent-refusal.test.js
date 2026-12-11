'use strict';

// The DEBUGGER's create refusal is surfaced
// with its REAL code. When the prepared create resolves without a session, the reason is recorded
// only as a session diagnostic — `queue-launch-refused` (lib/session-create/provider-process/
// parts/02-create-provider.js:129, the `nativePreSpawnFence` catch) or `session-create-rollback`
// (lib/session-create/prepared.js:485) — so lib/self-restart-agent-effects.js#createSession reads it
// back through its injected diagnostics deps and puts the most specific code on the failure, and
// lib/self-restart-agent.js rides `code` alongside `error` on the `spawn-failed` entry.
//
// FAKE EFFECTS ONLY: every dep is a fake and no session, worktree, branch or database is
// touched. The agent test drives the REAL lib/oneoff/spawn.js door with the REAL effects module, so
// the refusal error crosses the exact path production uses, but the effects it calls are stubs.
//
// The acceptance cases live here rather than in tests/self-restart-agent.test.js,
// which has its own size budget.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createSelfRestartAgent, FAMILY, WORK_KIND, AGENT } = require('../lib/self-restart-agent');
const { createSelfRestartAgentEffects, debuggerNames } = require('../lib/self-restart-agent-effects');
const { spawnOneOff } = require('../lib/oneoff/spawn');
const { briefFor } = require('../lib/self-restart-agent-brief');

const T0 = Date.parse('2026-11-23T00:00:00Z');
const KEY = 'testbox:fd_exhausted';
const SESSION_ID = 'sess-refused-1';
/** A model id that exists nowhere — a fixture, never a real pick (the real one is the queue policy's). */
const PICK = { agent: AGENT, lane: 'native', model: 'policy-model-fixture', routeId: '', source: 'queue_policy', argv: ['--model', 'policy-model-fixture'] };
/** A safe positional operand for the CLI (lib/agent-capabilities.js launchPromptArgv). */
const BRIEF = 'You are the CTM self-restart debugger. Investigate the incident.\n';
const REFUSAL_CODE = 'queue_model_not_allowed';

/** One session-diagnostics row as the readers spread it: writer `details` flattened at the top level. */
function diagnosticRow(event, code) {
  return { id: 1, session_id: SESSION_ID, event, created_at: '2026-11-23 00:00:00', code };
}

/** The effects' fixed server deps, with fakes for every member (no CTM, no db). */
function effectsDeps(over = {}) {
  return {
    handleCreatePrepared: async () => {},
    getSession: () => null,
    randomUUID: () => SESSION_ID,
    ...over,
  };
}

/** The reader answers the refusal row, so the failure carries the code. */
test('a resolved-without-session create is labelled with the diagnostics refusal code', async () => {
  const seen = [];
  const effects = createSelfRestartAgentEffects(effectsDeps({
    listSessionDiagnostics: (sessionId, limit) => {
      seen.push({ sessionId, limit });
      return [diagnosticRow('queue-launch-refused', REFUSAL_CODE)];
    },
  }));

  await assert.rejects(
    () => effects.createSession({ cwd: '/wt/fix-self-restart-x-a1', agent: AGENT, title: 't', prompt: BRIEF, pick: PICK }),
    (error) => {
      assert.equal(error.code, 'session_start_failed');
      assert.equal(error.refusalCode, REFUSAL_CODE);
      assert.equal(error.message, `session ${SESSION_ID} was not created (${REFUSAL_CODE})`);
      return true;
    },
  );
  assert.deepStrictEqual(seen, [{ sessionId: SESSION_ID, limit: 50 }], 'the reader is asked for that session, bounded');
});

/** `queue-launch-refused` is the most specific code — preferred over `session-create-rollback`. */
test('the latest queue-launch-refused wins over the generic session-create-rollback', async () => {
  const effects = createSelfRestartAgentEffects(effectsDeps({
    listSessionDiagnostics: () => [
      diagnosticRow('session-create-rollback', 'session_setup_incomplete'),
      diagnosticRow('queue-launch-refused', REFUSAL_CODE),
    ],
  }));

  await assert.rejects(
    () => effects.createSession({ cwd: '/wt/x', agent: AGENT, title: 't', prompt: BRIEF, pick: PICK }),
    (error) => {
      assert.equal(error.refusalCode, REFUSAL_CODE);
      return true;
    },
  );
});

/** Rows arrive oldest-first; the LATEST queue-launch-refused is the one that refused THIS create. */
test('the latest queue-launch-refused row is the code, not the first', async () => {
  const effects = createSelfRestartAgentEffects(effectsDeps({
    listSessionDiagnostics: () => [
      diagnosticRow('queue-launch-refused', 'queue_model_unproven'),
      diagnosticRow('queue-launch-refused', REFUSAL_CODE),
    ],
  }));

  await assert.rejects(
    () => effects.createSession({ cwd: '/wt/x', agent: AGENT, title: 't', prompt: BRIEF, pick: PICK }),
    (error) => {
      assert.equal(error.refusalCode, REFUSAL_CODE);
      return true;
    },
  );
});

/** The in-memory RING is the read-through when the durable reader is absent (writes are batched). */
test('the in-memory ring answers when the durable reader is absent', async () => {
  const effects = createSelfRestartAgentEffects(effectsDeps({
    sessionDiagnostics: { get: () => [{ ts: T0, event: 'queue-launch-refused', code: REFUSAL_CODE }] },
  }));

  await assert.rejects(
    () => effects.createSession({ cwd: '/wt/x', agent: AGENT, title: 't', prompt: BRIEF, pick: PICK }),
    (error) => {
      assert.equal(error.code, 'session_start_failed');
      assert.equal(error.refusalCode, REFUSAL_CODE);
      return true;
    },
  );
});

/** No reader at all keeps today's exact message, and nothing else throws. */
test('with no diagnostics reader the message is unchanged and no code is attached', async () => {
  const effects = createSelfRestartAgentEffects(effectsDeps());

  await assert.rejects(
    () => effects.createSession({ cwd: '/wt/x', agent: AGENT, title: 't', prompt: BRIEF, pick: PICK }),
    (error) => {
      assert.equal(error.code, 'session_start_failed');
      assert.equal(error.message, `session ${SESSION_ID} was not created`);
      assert.equal(error.refusalCode, undefined, 'no code is invented');
      return true;
    },
  );
});

/** A reader that THROWS is HANDLEd — the create failure stands, unmasked, and nothing else throws. */
test('a reader that throws keeps today\'s message and masks nothing', async () => {
  const effects = createSelfRestartAgentEffects(effectsDeps({
    listSessionDiagnostics: () => { throw new Error('diagnostics store is down'); },
    sessionDiagnostics: { get: () => { throw new Error('ring is down too'); } },
  }));

  await assert.rejects(
    () => effects.createSession({ cwd: '/wt/x', agent: AGENT, title: 't', prompt: BRIEF, pick: PICK }),
    (error) => {
      assert.equal(error.code, 'session_start_failed', 'the ORIGINAL failure code, never the reader error');
      assert.equal(error.message, `session ${SESSION_ID} was not created`);
      assert.equal(error.refusalCode, undefined);
      return true;
    },
  );
});

/** A reader that returns nothing (or junk) still keeps today's message. */
test('a reader with no refusal row keeps today\'s message', async () => {
  const effects = createSelfRestartAgentEffects(effectsDeps({
    listSessionDiagnostics: () => [{ event: 'status-idle' }, null, 'nonsense'],
  }));

  await assert.rejects(
    () => effects.createSession({ cwd: '/wt/x', agent: AGENT, title: 't', prompt: BRIEF, pick: PICK }),
    (error) => {
      assert.equal(error.message, `session ${SESSION_ID} was not created`);
      assert.equal(error.refusalCode, undefined);
      return true;
    },
  );
});

/**
 * The AGENT's `spawn-failed` entry carries the refusal code. The REAL effects module (with the
 * refusal reader) and the REAL one-off door are driven end to end, so this is the production path: the
 * create throws `session_start_failed` + `refusalCode`, the door rethrows it, and the agent's catch
 * logs `code`.
 */
test('the agent\'s spawn-failed entry carries the refusal code', async () => {
  const entries = [];
  const effects = createSelfRestartAgentEffects(effectsDeps({
    prepareCreatedSessionWorkspace: async (session) => {
      const names = debuggerNames({ key: KEY, attempt: 1 });
      return { cwd: `/wt/${names.worktreeName}`, branch: names.branchName, id: session.id };
    },
    listSessionDiagnostics: () => [diagnosticRow('queue-launch-refused', REFUSAL_CODE)],
  }));
  const agent = createSelfRestartAgent({
    spawnOneOff,
    briefFor,
    ledger: null,
    effects,
    flags: { agentEnabled: true },
    notifier: { launched: async () => {}, ended: async () => {} },
    machine: { id: 'inst-1', name: 'testbox', role: 'primary', roleClass: 'box', platform: 'linux', node: process.version, build: 'abc1234', supervisor: 'launchd' },
    repoRoot: '/repo',
    baseRef: 'main',
    readEvidence: async () => ({ fd: { count: 12, limit: 256, pct: 0.05 } }),
    readState: async () => ({ outcomes: [], restarts: [] }),
    now: () => T0,
    log: (event, fields) => entries.push({ event, fields }),
  });

  const row = await agent.onIncident({
    id: 'inc-1', key: KEY, trigger: 'escalate:budget_exhausted', cause: 'fd_exhausted',
    openedAt: T0, evidenceId: 'ev-1', local: true, synthetic: false,
  });

  const failed = entries.find((entry) => entry.event === 'self-restart-agent.spawn-failed');
  assert.ok(failed, 'the spawn-failed entry was logged');
  assert.equal(failed.fields.code, REFUSAL_CODE, 'the entry carries the real refusal code');
  assert.match(failed.fields.error, /session_start_failed/, 'and the error text names the door failure');
  assert.equal(row.reason, 'unavailable', 'a refused create suppresses locally, as before');
});
