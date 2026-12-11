'use strict';
/**
 * Skill self-heal — half-open circuit breaker.
 *
 * Covers:
 *   A. decideJobDispatch half-open branch, on the jobs row shape (`paused_reason:
 *      'auto_disabled'`, `paused_at_ms`, `probe_attempts`, `last_probe_at_ms`)
 *      that replaced the skills row after the surface redesign.
 *   B. probeDelayFor scheduling (base, deterministic jitter, growth).
 *   C. composeSkillError folds the captured stderr tail.
 *   D. Integration on a real temp brain: migration 28 (columns + the
 *      google-calendar deprecation SQL) and handleProbeOutcome
 *      (recover / back-off / escalate-at-cap).
 */
const { describe, it, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  decideJobDispatch,
  probeDelayFor,
  DEFAULT_PROBE_SCHEDULE_MS,
  DEFAULT_MAX_PROBE_ATTEMPTS,
} = require('../jobs/job-dispatch-decision');

const NOW = new Date('2026-06-24T12:00:00Z').getTime();
const HOUR = 60 * 60 * 1000;

/**
 * The jobs-row half-open fixture (the successor of `disabledSkill`): an
 * auto-paused job 2h in the past, so probe 1 (default 1h) has elapsed.
 */
function autoDisabledJob(overrides) {
  return Object.assign({
    id: 'job-sh',
    name: 'self-heal-fixture',
    enabled: 0,
    paused_reason: 'auto_disabled',
    paused_at_ms: NOW - 2 * HOUR, // auto-paused 2h ago
    consecutive_failures: 10,
    probe_attempts: 0,
    last_probe_at_ms: null,
    trigger_kind: 'interval',
    trigger_spec: 'every 60s',
    next_run_at_ms: null,
  }, overrides);
}

// ──────────────────────────── A. decision branch ────────────────────────────
// Ported from the deleted skills/skill-dispatch-decision.js (the function is now
// jobs/job-dispatch-decision.js's decideJobDispatch, over a `jobs` row). Four of
// the original six cases are already asserted against the same code in
// tests/job-dispatch-decision.test.js and are NOT duplicated here:
//   - 'emits a probe once the first cooldown has elapsed'
//       → job-dispatch-decision.test.js 'runs a self-heal probe once the cooldown elapses'
//   - 'stays auto_disabled while still inside the cooldown'
//       → job-dispatch-decision.test.js 'returns skip/auto_disabled within the self-heal cooldown'
//   - 'stops probing once attempts hit the cap'
//       → job-dispatch-decision.test.js 'stops probing after maxProbeAttempts'
//   - 'never probes a deprecated skill (disabled with no auto_disabled_at)'
//       → job-dispatch-decision.test.js 'returns skip/disabled when enabled=0 with no auto-pause reason'
// The two cases below have no jobs-row equivalent there.
describe('decideJobDispatch · half-open self-heal', () => {
  it('anchors the next probe on last_probe_at_ms, not the original pause instant', () => {
    // One probe already made 10 min ago; the second probe delay is 6h, so not due.
    const job = autoDisabledJob({ probe_attempts: 1, last_probe_at_ms: NOW - 10 * 60000 });
    const decision = decideJobDispatch(job, { now: NOW });
    assert.strictEqual(decision.decision, 'skip');
    assert.strictEqual(decision.reason, 'auto_disabled');
    // If it had wrongly anchored on paused_at_ms (2h ago) the 6h probe would
    // still be far off too — so assert the scheduled time is ~6h out.
    assert.ok(
      decision.details.next_probe_at > NOW + 5 * HOUR,
      'second probe should be ~6h after last_probe_at_ms',
    );
  });

  it('never probes when self-heal is disabled (flag off restores legacy skip)', () => {
    const job = autoDisabledJob(); // cooldown elapsed; would otherwise probe
    const decision = decideJobDispatch(job, { now: NOW, selfHealEnabled: false });
    assert.strictEqual(decision.decision, 'skip');
    assert.strictEqual(decision.reason, 'auto_disabled');
  });
});

// ──────────────────────────── B. probeDelayFor ────────────────────────────
describe('probeDelayFor', () => {
  it('returns the exact schedule base when no seed is given', () => {
    assert.strictEqual(probeDelayFor(0), DEFAULT_PROBE_SCHEDULE_MS[0]);
    assert.strictEqual(probeDelayFor(1), DEFAULT_PROBE_SCHEDULE_MS[1]);
    assert.strictEqual(probeDelayFor(2), DEFAULT_PROBE_SCHEDULE_MS[2]);
  });

  it('caps at the last schedule entry for attempts beyond the table', () => {
    const last = DEFAULT_PROBE_SCHEDULE_MS[DEFAULT_PROBE_SCHEDULE_MS.length - 1];
    assert.strictEqual(probeDelayFor(99), last);
  });

  it('grows monotonically across attempts', () => {
    assert.ok(probeDelayFor(0) < probeDelayFor(1));
    assert.ok(probeDelayFor(1) < probeDelayFor(2));
  });

  it('applies deterministic jitter within ±10% for a given seed', () => {
    const a = probeDelayFor(0, { seed: 'gws-workspace' });
    const b = probeDelayFor(0, { seed: 'gws-workspace' });
    assert.strictEqual(a, b, 'same (seed, attempt) must yield the same delay');
    const base = DEFAULT_PROBE_SCHEDULE_MS[0];
    assert.ok(a >= base * 0.9 && a <= base * 1.1, 'jitter stays within ±10%');
  });

  it('de-synchronizes different skills (different seeds usually differ)', () => {
    const a = probeDelayFor(0, { seed: 'skill-a' });
    const b = probeDelayFor(0, { seed: 'skill-b' });
    assert.notStrictEqual(a, b);
  });
});

// ──────────────────────────── C. composeSkillError ────────────────────────────
describe('composeSkillError', () => {
  const { _test } = require('../skills/skill-planner');
  it('returns null when the result carries no error', () => {
    assert.strictEqual(_test.composeSkillError({ ok: true }), null);
    assert.strictEqual(_test.composeSkillError(null), null);
  });
  it('folds the captured stderr tail into the stored error', () => {
    const composed = _test.composeSkillError({
      error: 'bundled skill "google-calendar" exited code 1',
      stderr_tail: 'Calendar access denied (status=2).',
    });
    assert.match(composed, /exited code 1/);
    assert.match(composed, /Calendar access denied/);
  });
});

// ──────────────────────────── D. real-brain integration ────────────────────────────
describe('self-heal integration (temp brain)', () => {
  let tmpDir;
  let dbPath;
  let brain;
  let planner;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-self-heal-'));
    dbPath = path.join(tmpDir, 'brain.db');
    brain = require('../brain');
    brain.initDb(dbPath);
    planner = require('../skills/skill-planner');
  });

  after(() => {
    try { brain.closeDb(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  beforeEach(() => {
    try { brain.getDb().prepare('DELETE FROM skills').run(); } catch {}
    try { brain.setKv('service_alerts', '[]'); } catch {}
  });

  test('migration 28 added the self-heal columns', () => {
    const cols = brain.getDb().prepare("PRAGMA table_info('skills')").all().map(c => c.name);
    assert.ok(cols.includes('auto_disabled_attempts'), 'auto_disabled_attempts column present');
    assert.ok(cols.includes('last_probe_at'), 'last_probe_at column present');
    assert.ok(brain.getDb().pragma('user_version', { simple: true }) >= 28);
  });

  test('migration 28 deprecation SQL retires google-calendar without arming the prober', () => {
    const { randomUUID } = require('node:crypto');
    const id = randomUUID();
    // Simulate the real pre-migration state: an auto-disabled google-calendar row.
    brain.getDb().prepare(
      "INSERT INTO skills (id, name, enabled, auto_disabled_at, auto_disabled_reason) VALUES (?, 'google-calendar', 0, ?, 'consecutive_failures')"
    ).run(id, new Date(NOW).toISOString());
    // Re-run migration 28's deprecation statement idempotently (repo test style).
    brain.getDb().prepare(
      `UPDATE skills SET enabled = 0, auto_disabled_reason = 'deprecated', auto_disabled_at = NULL, auto_disabled_attempts = 0, last_probe_at = NULL WHERE name = 'google-calendar'`
    ).run();
    const row = brain.getSkill(id);
    assert.strictEqual(row.enabled, 0);
    assert.strictEqual(row.auto_disabled_reason, 'deprecated');
    assert.strictEqual(row.auto_disabled_at, null);
    // Crucial: a null auto_disabled_at means the row carries no auto-pause, so
    // the half-open prober skips it (jobs rows spell the same state as
    // paused_reason: null).
    const decision = decideJobDispatch(
      { enabled: 0, paused_reason: null, paused_at_ms: null, probe_attempts: 0, last_probe_at_ms: null, trigger_kind: 'interval', trigger_spec: 'every 60s' },
      { now: NOW + 100 * HOUR },
    );
    assert.strictEqual(decision.reason, 'disabled');
  });

  function seedAutoDisabled(attempts) {
    const { randomUUID } = require('node:crypto');
    const id = randomUUID();
    brain.getDb().prepare(
      "INSERT INTO skills (id, name, enabled, auto_disabled_at, auto_disabled_reason, auto_disabled_attempts) VALUES (?, ?, 0, ?, 'consecutive_failures', ?)"
    ).run(id, `sh-${id.slice(0, 8)}`, new Date(NOW).toISOString(), attempts);
    return brain.getSkill(id);
  }

  function seedAgentSkill(name) {
    const { id } = brain.insertSkill({
      name,
      description: `${name} fixture`,
      trigger_type: 'interval',
      trigger_config: JSON.stringify({ interval_ms: 1 }),
      prompt_template: `Run ${name}`,
      execution: 'agent',
    });
    return brain.getSkill(id);
  }

  function seedScriptSkill(name) {
    const { id } = brain.insertSkill({
      name,
      description: `${name} fixture`,
      trigger_type: 'manual',
      prompt_template: `INTERNAL_SKILL:${name}`,
      execution: 'script',
    });
    return brain.getSkill(id);
  }

  async function runWithHarness(skill, runAttempt) {
    const registry = require('../skills/skill-harness-registry');
    const harnessId = `self-heal-${skill.id}`;
    const unregister = registry.registerSkillHarness({
      id: harnessId,
      label: 'Self-heal outcome fixture',
      supports: () => ({ supported: true, priority: 100 }),
      runAttempt,
    });
    try {
      const { runSkill } = require('../skills/skill-executor');
      return await runSkill(skill, { harnessId });
    } finally {
      unregister();
    }
  }

  test('handleProbeOutcome(ok) closes the breaker — re-enables and clears state', async () => {
    const skill = seedAutoDisabled(0);
    await planner._test.handleProbeOutcome(skill, true, null);
    const row = brain.getSkill(skill.id);
    assert.strictEqual(row.enabled, 1);
    assert.strictEqual(row.auto_disabled_at, null);
    assert.strictEqual(row.auto_disabled_reason, null);
    assert.strictEqual(row.auto_disabled_attempts, 0);
  });

  test('handleProbeOutcome(fail) below the cap backs off without escalating', async () => {
    const skill = seedAutoDisabled(0);
    await planner._test.handleProbeOutcome(skill, false, 'boom');
    const row = brain.getSkill(skill.id);
    assert.strictEqual(row.enabled, 0, 'stays disabled');
    assert.strictEqual(row.auto_disabled_attempts, 1);
    assert.ok(row.last_probe_at, 'last_probe_at stamped for the next backoff');
    const alerts = planner.getServiceAlerts();
    assert.ok(!alerts.some(a => a.type === 'skill_needs_attention'), 'no escalation yet');
  });

  test('handleProbeOutcome(fail) at the cap escalates with the real error', async () => {
    const skill = seedAutoDisabled(DEFAULT_MAX_PROBE_ATTEMPTS - 1); // next failure hits the cap
    await planner._test.handleProbeOutcome(skill, false, 'gws CLI not found on PATH');
    const row = brain.getSkill(skill.id);
    assert.strictEqual(row.auto_disabled_attempts, DEFAULT_MAX_PROBE_ATTEMPTS);
    const alerts = planner.getServiceAlerts();
    const esc = alerts.find(a => a.type === 'skill_needs_attention' && a.service === skill.name);
    assert.ok(esc, 'escalation alert raised at the cap');
    assert.match(esc.message, /gws CLI not found/, 'alert carries the captured error');
  });

  test('default agent harness reports a clean zero-side-effect completion as success', async () => {
    const skill = seedAgentSkill('default-agent-no-op');
    const llmClient = require('../llm/client');
    const registry = require('../skills/skill-harness-registry');
    const originalGetDefaultClient = llmClient.getDefaultClient;
    llmClient.getDefaultClient = () => ({
      type: 'anthropic',
      chat: async () => ({
        content: '',
        toolCalls: [],
        stopReason: 'end_turn',
      }),
    });
    registry.clearSkillHarnessRegistry();
    delete require.cache[require.resolve('../skills/skill-executor')];

    try {
      const { runSkill } = require('../skills/skill-executor');
      const result = await runSkill(skill, { harnessId: 'claude-tool-use' });
      assert.equal(result.status, 'success');
      assert.equal(result.completionReason, 'clean_return');
      assert.equal(result.memoriesCreated, 0);
      assert.equal(result.toolCalls, 0);
      const [execution] = brain.listSkillExecutions({ skill_id: skill.id, limit: 1 });
      assert.equal(execution.status, 'success');
    } finally {
      llmClient.getDefaultClient = originalGetDefaultClient;
      registry.clearSkillHarnessRegistry();
      delete require.cache[require.resolve('../skills/skill-executor')];
    }
  });

  test('script skills use the internal process harness instead of the LLM fallback', async () => {
    const skill = seedScriptSkill('script-harness-no-op');
    const harnesses = require('../skills/skill-harness-registry');
    const internal = require('../skills/internal-skill-registry');
    const unregister = internal.registerInternalSkill(skill.name, async () => ({
      updated: 0,
      detail: 'already current',
    }));
    harnesses.clearSkillHarnessRegistry();
    delete require.cache[require.resolve('../skills/skill-executor')];

    try {
      const { runSkill } = require('../skills/skill-executor');
      const result = await runSkill(skill, { decision_reason: 'manual_run' });
      assert.equal(result.status, 'success');
      assert.equal(result.model, 'internal');
      assert.equal(result.memoriesCreated, 0);
      const [execution] = brain.listSkillExecutions({ skill_id: skill.id, limit: 1 });
      assert.equal(execution.status, 'success');
      assert.equal(execution.model, 'internal');
      // The column persists (baseline unifies on the
      // upgraded shape) but must never be populated — see skill-exec-decision-reason.test.js.
      assert.equal(execution.decision_reason ?? null, null);
    } finally {
      unregister();
      harnesses.clearSkillHarnessRegistry();
      delete require.cache[require.resolve('../skills/skill-executor')];
    }
  });

  test('script harness errors persist only failure status', async () => {
    const skill = seedScriptSkill('script-harness-failure');
    const harnesses = require('../skills/skill-harness-registry');
    const internal = require('../skills/internal-skill-registry');
    const unregister = internal.registerInternalSkill(skill.name, async () => ({
      error: 'fixture failed',
      stderr_tail: 'fixture stderr',
    }));
    harnesses.clearSkillHarnessRegistry();
    delete require.cache[require.resolve('../skills/skill-executor')];

    try {
      const { runSkill } = require('../skills/skill-executor');
      await assert.rejects(
        runSkill(skill, { decision_reason: 'manual_run' }),
        /fixture failed/,
      );
      const [execution] = brain.listSkillExecutions({ skill_id: skill.id, limit: 1 });
      assert.equal(execution.status, 'failure');
      assert.equal(Object.hasOwn(execution, 'error'), false);
      assert.equal(execution.model, 'internal');
    } finally {
      unregister();
      harnesses.clearSkillHarnessRegistry();
      delete require.cache[require.resolve('../skills/skill-executor')];
    }
  });

  test('explicit zero-memory, zero-tool completion records success', async () => {
    const skill = seedAgentSkill('reported-no-op');

    const result = await runWithHarness(skill, async () => ({
      status: 'success',
      memoriesCreated: 0,
      toolCalls: 0,
    }));

    assert.equal(result.status, 'success');
    assert.equal(result.success, true);
    const executions = brain.listSkillExecutions({ skill_id: skill.id, limit: 5 });
    assert.equal(executions.length, 1);
    assert.equal(executions[0].status, 'success');
    assert.equal(executions[0].memories_created, 0);
    assert.equal(brain.getSkill(skill.id).success_count, 1);
  });

  test('the documented custom harness success boolean is normalized', async () => {
    const skill = seedAgentSkill('documented-harness-result');

    const result = await runWithHarness(skill, async () => ({
      success: true,
      memoriesCreated: 0,
      toolCalls: 0,
    }));

    assert.equal(result.status, 'success');
    assert.equal(result.success, true);
    const [execution] = brain.listSkillExecutions({ skill_id: skill.id, limit: 1 });
    assert.equal(execution.status, 'success');
  });

  test('a clean custom harness return remains a backward-compatible success', async () => {
    const skill = seedAgentSkill('clean-return-no-op');

    const result = await runWithHarness(skill, async () => undefined);

    assert.equal(result.status, 'success');
    assert.equal(result.success, true);
    const [execution] = brain.listSkillExecutions({ skill_id: skill.id, limit: 1 });
    assert.equal(execution.status, 'success');
  });

  test('ten correct no-op runs do not auto-disable the skill', async () => {
    const skill = seedAgentSkill('ten-reported-no-ops');

    for (let i = 0; i < 10; i++) {
      await runWithHarness(skill, async () => ({
        status: 'success',
        memoriesCreated: 0,
        toolCalls: 0,
      }));
    }

    const row = brain.getSkill(skill.id);
    assert.equal(row.enabled, 1);
    assert.equal(row.success_count, 10);
    assert.equal(row.failure_count, 0);
    const executions = brain.listSkillExecutions({ skill_id: skill.id, limit: 20 });
    assert.equal(executions.length, 10);
    assert.ok(executions.every((execution) => execution.status === 'success'));
    const decision = decideJobDispatch(
      {
        enabled: row.enabled,
        paused_reason: null,
        paused_at_ms: null,
        consecutive_failures: row.failure_count,
        probe_attempts: 0,
        last_probe_at_ms: null,
        trigger_kind: 'interval',
        trigger_spec: 'every 60s',
        next_run_at_ms: Date.now() - 1000,
      },
      { now: Date.now() + 10 },
    );
    assert.notEqual(decision.reason, 'just_auto_disabled');
  });

  test('a reported agent failure records payload-free failure status', async () => {
    const skill = seedAgentSkill('reported-agent-failure');

    await assert.rejects(
      runWithHarness(skill, async () => ({
        status: 'failure',
        error: 'agent reported incomplete',
        stderr_tail: 'last reported diagnostic',
      })),
      /agent reported incomplete/,
    );

    const [execution] = brain.listSkillExecutions({ skill_id: skill.id, limit: 1 });
    assert.equal(execution.status, 'failure');
    assert.equal(Object.hasOwn(execution, 'error'), false);
  });

  test('a thrown agent failure records payload-free failure status', async () => {
    const skill = seedAgentSkill('thrown-agent-failure');
    const failure = new Error('agent harness exploded');
    failure.stderr_tail = 'fatal provider tail';

    await assert.rejects(
      runWithHarness(skill, async () => { throw failure; }),
      /agent harness exploded/,
    );

    const [execution] = brain.listSkillExecutions({ skill_id: skill.id, limit: 1 });
    assert.equal(execution.status, 'failure');
    assert.equal(Object.hasOwn(execution, 'error'), false);
    assert.equal(brain.getSkill(skill.id).failure_count, 1);
  });

  test('startup leaves historical success and failure counters unchanged', () => {
    const skill = seedAgentSkill('historical-counters');
    brain.updateSkillStats(skill.id, true);
    brain.updateSkillStats(skill.id, true);
    brain.updateSkillStats(skill.id, false);
    const beforeRestart = brain.getSkill(skill.id);

    brain.closeDb();
    brain.initDb(dbPath);

    const afterRestart = brain.getSkill(skill.id);
    assert.equal(afterRestart.success_count, beforeRestart.success_count);
    assert.equal(afterRestart.failure_count, beforeRestart.failure_count);
  });
});
