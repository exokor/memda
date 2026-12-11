'use strict';
/**
 * Dev hermeticity — networkClass admission gate.
 *
 * A dev Memda (tools/dev.sh's CTM_NETWORK_MODE=local-only default) must not
 * silently register and run the ~26 scheduler jobs that make real LLM calls
 * or route through providers that MAY hit the network. Scheduler.start()
 * pauses every non-'local' job once, and emits exactly one boot line naming
 * what it skipped. Primary (CTM_NETWORK_MODE unset) must be unaffected.
 */

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { Scheduler } = require('../lib/scheduler');
const { waitFor } = require('../../../tools/wait-for');

function makeJob(name, overrides = {}) {
  return {
    name,
    run: overrides.run || (async () => ({ ok: true })),
    intervalMs: overrides.intervalMs || 60000,
    enabled: overrides.enabled !== false,
    ...overrides,
  };
}

describe('Scheduler networkClass admission gate', () => {
  const ENV_KEYS = ['CTM_NETWORK_MODE', 'CTM_NETWORK_ALLOWLIST', 'CTM_DEV_INSTANCE', 'MEMDA_SCHED_NETWORK_CLASS_ENFORCE'];
  let savedEnv;

  function saveEnv() {
    savedEnv = {};
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  }
  function restoreEnv() {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  }

  let scheduler;
  afterEach(async () => {
    restoreEnv();
    if (scheduler) {
      try { await scheduler.shutdown(); } catch {}
      scheduler = null;
    }
  });

  test('local-only mode: non-local jobs are skipped, local jobs still run', async () => {
    saveEnv();
    process.env.CTM_NETWORK_MODE = 'local-only';
    delete process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE;

    scheduler = new Scheduler({ tickMs: 30, minRefireGapMs: 0 });
    let localRuns = 0;
    let llmRuns = 0;
    let externalRuns = 0;
    scheduler.register(makeJob('local-job', { networkClass: 'local', run: async () => { localRuns++; } }));
    scheduler.register(makeJob('llm-job', { networkClass: 'llm', run: async () => { llmRuns++; } }));
    scheduler.register(makeJob('external-job', { networkClass: 'external', run: async () => { externalRuns++; } }));
    scheduler.register(makeJob('default-job', { run: async () => { llmRuns++; } })); // no networkClass -> defaults to 'llm'

    const logs = [];
    const originalLog = console.log;
    console.log = (...args) => { logs.push(args.join(' ')); };
    try {
      scheduler.start();
    } finally {
      console.log = originalLog;
    }

    // Jobs are paused via this.pause() -> descriptor.enabled = false.
    const localEnabled = scheduler._jobs.get('local-job').descriptor.enabled;
    const llmEnabled = scheduler._jobs.get('llm-job').descriptor.enabled;
    const externalEnabled = scheduler._jobs.get('external-job').descriptor.enabled;
    const defaultEnabled = scheduler._jobs.get('default-job').descriptor.enabled;

    assert.equal(localEnabled, true, 'local job must stay enabled under local-only mode');
    assert.equal(llmEnabled, false, 'llm job must be paused under local-only mode');
    assert.equal(externalEnabled, false, 'external job must be paused under local-only mode');
    assert.equal(defaultEnabled, false, 'unclassified job defaults to llm and must be paused under local-only mode');

    // The wait ends on the job's own first run, and the shared helper's hang
    // guard (this file is unit tier) is the only deadline — the 150 ms literal it
    // carried was a wall-clock verdict on host speed.
    await waitFor(() => localRuns > 0, { intervalMs: 10, label: 'local job first tick' })
      .catch(() => {}); /* expected: assert below reports the tick failure */
    assert.equal(localRuns > 0, true, 'local job should have ticked at least once');
    assert.equal(llmRuns, 0, 'llm/default jobs must never run under local-only mode');
    assert.equal(externalRuns, 0, 'external job must never run under local-only mode');

    const bootLine = logs.find((l) => l.startsWith('[scheduler] local-only: skipped'));
    assert.ok(bootLine, 'expected exactly one [scheduler] local-only: skipped boot line');
    assert.match(bootLine, /skipped 3 network jobs/);
    assert.match(bootLine, /llm-job/);
    assert.match(bootLine, /external-job/);
    assert.match(bootLine, /default-job/);
    const bootLines = logs.filter((l) => l.startsWith('[scheduler] local-only: skipped'));
    assert.equal(bootLines.length, 1, 'must log exactly one boot line, not one per job');
  });

  test('mode unset (primary/unrestricted): all jobs remain enabled and run', async () => {
    saveEnv();
    delete process.env.CTM_NETWORK_MODE;
    delete process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE;

    scheduler = new Scheduler({ tickMs: 30, minRefireGapMs: 0 });
    let llmRuns = 0;
    scheduler.register(makeJob('local-job', { networkClass: 'local' }));
    scheduler.register(makeJob('llm-job', { networkClass: 'llm', run: async () => { llmRuns++; } }));
    scheduler.register(makeJob('external-job', { networkClass: 'external' }));

    scheduler.start();

    assert.equal(scheduler._jobs.get('local-job').descriptor.enabled, true);
    assert.equal(scheduler._jobs.get('llm-job').descriptor.enabled, true);
    assert.equal(scheduler._jobs.get('external-job').descriptor.enabled, true);

    // As above — the wait ends on the job's own first run, hang guard only.
    await waitFor(() => llmRuns > 0, { intervalMs: 10, label: 'llm job first tick' })
      .catch(() => {}); /* expected: assert below reports the tick failure */
    assert.equal(llmRuns > 0, true, 'llm job must run when CTM_NETWORK_MODE is unset (primary path unaffected)');
  });

  test('allowlisted dev mode permits foreground networking without starting background network jobs', async () => {
    saveEnv();
    process.env.CTM_NETWORK_MODE = 'allowlist';
    process.env.CTM_DEV_INSTANCE = '1';
    delete process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE;

    scheduler = new Scheduler({ tickMs: 30, minRefireGapMs: 0 });
    scheduler.register(makeJob('local-job', { networkClass: 'local' }));
    scheduler.register(makeJob('llm-job', { networkClass: 'llm' }));
    scheduler.register(makeJob('external-job', { networkClass: 'external' }));

    scheduler.start();

    assert.equal(scheduler._jobs.get('local-job').descriptor.enabled, true);
    assert.equal(scheduler._jobs.get('llm-job').descriptor.enabled, false);
    assert.equal(scheduler._jobs.get('external-job').descriptor.enabled, false);
  });

  test('MEMDA_SCHED_NETWORK_CLASS_ENFORCE=0 disables the gate even under local-only', async () => {
    saveEnv();
    process.env.CTM_NETWORK_MODE = 'local-only';
    process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE = '0';

    scheduler = new Scheduler({ tickMs: 30, minRefireGapMs: 0 });
    scheduler.register(makeJob('llm-job', { networkClass: 'llm' }));
    scheduler.register(makeJob('external-job', { networkClass: 'external' }));

    scheduler.start();

    assert.equal(scheduler._jobs.get('llm-job').descriptor.enabled, true, 'flag=0 must opt out of the gate entirely');
    assert.equal(scheduler._jobs.get('external-job').descriptor.enabled, true);
  });

  test('allowlist/audit modes outside dev do not trigger the background-job gate', async () => {
    for (const mode of ['allowlist', 'audit', 'unrestricted', 'bogus-mode']) {
      saveEnv();
      process.env.CTM_NETWORK_MODE = mode;
      delete process.env.CTM_DEV_INSTANCE;
      delete process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE;

      const s = new Scheduler({ tickMs: 30, minRefireGapMs: 0 });
      s.register(makeJob('llm-job', { networkClass: 'llm' }));
      s.start();
      assert.equal(
        s._jobs.get('llm-job').descriptor.enabled,
        true,
        `mode=${mode} must not gate (only local-only does)`
      );
      await s.shutdown();
      restoreEnv();
    }
  });

  test('register() default networkClass is llm when unspecified', () => {
    const s = new Scheduler({ tickMs: 60000 });
    s.register(makeJob('unclassified'));
    assert.equal(s._jobs.get('unclassified').descriptor.networkClass, 'llm');
    s.register(makeJob('classified-local', { networkClass: 'local' }));
    assert.equal(s._jobs.get('classified-local').descriptor.networkClass, 'local');
    // Invalid values fall back to the conservative default rather than being trusted verbatim.
    s.register(makeJob('bogus-class', { networkClass: 'not-a-real-class' }));
    assert.equal(s._jobs.get('bogus-class').descriptor.networkClass, 'llm');
  });
});

/**
 * An isolated dev pair (CTM_DEV_INSTANCE=1 + allowlist/audit networking)
 * may admit a genuine default scheduled capture job for qualification — but only an
 * exact, already-enabled, 'llm'-class name from the config-supplied list. Every case
 * below runs the REAL Scheduler.start() admission path; nothing is stubbed.
 */
describe('Scheduler dev-network named-job admission', () => {
  const ENV_KEYS = ['CTM_NETWORK_MODE', 'CTM_NETWORK_ALLOWLIST', 'CTM_DEV_INSTANCE', 'MEMDA_SCHED_NETWORK_CLASS_ENFORCE'];
  let savedEnv;
  let scheduler;

  function saveEnv() {
    savedEnv = {};
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  }

  function restoreEnv() {
    if (!savedEnv) return;
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  }

  afterEach(async () => {
    restoreEnv();
    if (scheduler) {
      try { await scheduler.shutdown(); } catch {}
      scheduler = null;
    }
  });

  /** start() with the scheduler's one boot line captured, never reordered. */
  function startCapturingLogs(target) {
    const logs = [];
    const originalLog = console.log;
    console.log = (...args) => { logs.push(args.join(' ')); };
    try {
      target.start();
    } finally {
      console.log = originalLog;
    }
    return logs;
  }

  function isEnabled(target, name) {
    return target._jobs.get(name).descriptor.enabled;
  }

  function bootIsolatedDev(names) {
    saveEnv();
    process.env.CTM_NETWORK_MODE = 'allowlist';
    process.env.CTM_DEV_INSTANCE = '1';
    delete process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE;
    scheduler = new Scheduler({ tickMs: 30, minRefireGapMs: 0, devNetworkJobNames: names });
    return scheduler;
  }

  function admissionLines(logs) {
    return logs.filter((l) => l.startsWith('[scheduler] dev-network: admitted'));
  }

  function skipLines(logs) {
    return logs.filter((l) => l.startsWith('[scheduler] dev-network: skipped'));
  }

  test('a named llm job is admitted and runs; every other non-local job stays paused', async () => {
    const s = bootIsolatedDev(['think']);
    let thinkRuns = 0;
    let otherRuns = 0;
    let externalRuns = 0;
    s.register(makeJob('local-job', { networkClass: 'local' }));
    s.register(makeJob('think', { networkClass: 'llm', run: async () => { thinkRuns++; } }));
    s.register(makeJob('other-llm', { networkClass: 'llm', run: async () => { otherRuns++; } }));
    s.register(makeJob('facts-sync', { networkClass: 'external', run: async () => { externalRuns++; } }));
    s.register(makeJob('unclassified-job', { run: async () => { otherRuns++; } }));

    const logs = startCapturingLogs(s);

    assert.equal(isEnabled(s, 'think'), true, 'the exact named, enabled llm job must be admitted');
    assert.equal(isEnabled(s, 'other-llm'), false);
    assert.equal(isEnabled(s, 'facts-sync'), false);
    assert.equal(isEnabled(s, 'unclassified-job'), false, 'a job that declared no class stays paused');
    assert.equal(isEnabled(s, 'local-job'), true, 'local jobs were never gated');

    // Causal barrier: the admitted job's own first tick, so the zero-run assertions
    // below are ordered by the scheduler's own tick loop, not by a wall-clock delay.
    await waitFor(() => thinkRuns > 0, { intervalMs: 10, label: 'admitted think job first tick' })
      .catch(() => {}); /* expected: the assert below reports the tick failure */
    assert.equal(thinkRuns > 0, true, 'the admitted job runs on the normal start()+tick path');
    assert.equal(otherRuns, 0, 'unnamed llm/default jobs must never run');
    assert.equal(externalRuns, 0, 'external jobs must never run, named or not');

    const admitted = admissionLines(logs);
    assert.equal(admitted.length, 1, 'exactly one explicit admission line');
    assert.match(admitted[0], /admitted 1 named network jobs \(think\)/);
    const skipped = skipLines(logs);
    assert.equal(skipped.length, 1, 'exactly one skip line');
    assert.match(skipped[0], /skipped 3 network jobs/);
    assert.match(skipped[0], /other-llm/);
    assert.match(skipped[0], /facts-sync/);
    assert.match(skipped[0], /unclassified-job/);
    assert.doesNotMatch(skipped[0], /\bthink\b/, 'an admitted job is never also reported as skipped');
  });

  test('only a raw-declared llm descriptor is admitted, even when an unclassified or invalid-class name is listed', async () => {
    const s = bootIsolatedDev(['unclassified-job', 'invalid-class-job', 'think']);
    let unclassifiedRuns = 0;
    let invalidRuns = 0;
    let thinkRuns = 0;
    s.register(makeJob('unclassified-job', { run: async () => { unclassifiedRuns++; } }));
    s.register(makeJob('invalid-class-job', { networkClass: 'not-a-real-class', run: async () => { invalidRuns++; } }));
    s.register(makeJob('think', { networkClass: 'llm', run: async () => { thinkRuns++; } }));

    const logs = startCapturingLogs(s);

    // The registration default is untouched: all three descriptors report 'llm'...
    assert.equal(s._jobs.get('unclassified-job').descriptor.networkClass, 'llm');
    assert.equal(s._jobs.get('invalid-class-job').descriptor.networkClass, 'llm');
    assert.equal(s._jobs.get('think').descriptor.networkClass, 'llm');
    // ...but only the RAW declaration is exempt from the isolated-dev pause.
    assert.equal(s._jobs.get('think').declaredLlmClass, true);
    assert.equal(s._jobs.get('unclassified-job').declaredLlmClass, false);
    assert.equal(s._jobs.get('invalid-class-job').declaredLlmClass, false);
    assert.equal(
      s._jobs.get('think').descriptor.declaredLlmClass,
      undefined,
      'the raw-class flag is internal to the job entry, never on the caller descriptor',
    );
    assert.equal(isEnabled(s, 'think'), true);
    assert.equal(isEnabled(s, 'unclassified-job'), false, 'an undeclared class stays paused even when named');
    assert.equal(isEnabled(s, 'invalid-class-job'), false, 'an invalid class normalized to llm stays paused even when named');

    // Causal barrier: the one admitted job's own first tick, never a delay.
    await waitFor(() => thinkRuns > 0, { intervalMs: 10, label: 'named think job first tick' })
      .catch(() => {}); /* expected: the assert below reports the tick failure */
    assert.equal(thinkRuns > 0, true, 'the raw-declared llm job still runs on the normal start()+tick path');
    assert.equal(unclassifiedRuns, 0);
    assert.equal(invalidRuns, 0);
    assert.match(admissionLines(logs)[0], /admitted 1 named network jobs \(think\)$/);
    assert.match(skipLines(logs)[0], /skipped 2 network jobs/);
    assert.match(skipLines(logs)[0], /unclassified-job/);
    assert.match(skipLines(logs)[0], /invalid-class-job/);
  });

  test('an external-class job stays paused even when its exact name is listed', () => {
    const s = bootIsolatedDev(['facts-sync']);
    s.register(makeJob('facts-sync', { networkClass: 'external' }));
    s.register(makeJob('think', { networkClass: 'llm' }));

    const logs = startCapturingLogs(s);

    assert.equal(isEnabled(s, 'facts-sync'), false, 'an external-class descriptor is never admitted');
    assert.equal(isEnabled(s, 'think'), false, 'the unnamed llm job keeps the pause');
    assert.equal(admissionLines(logs).length, 0, 'nothing was admitted, so nothing may be claimed');
    assert.match(skipLines(logs)[0], /skipped 2 network jobs/);
  });

  test('only an exact job name is admitted, never a prefix or near match', () => {
    const s = bootIsolatedDev(['think']);
    s.register(makeJob('think', { networkClass: 'llm' }));
    s.register(makeJob('think-backfill', { networkClass: 'llm' }));

    const logs = startCapturingLogs(s);

    assert.equal(isEnabled(s, 'think'), true);
    assert.equal(isEnabled(s, 'think-backfill'), false, 'a prefix/near name is not the named job');
    assert.match(admissionLines(logs)[0], /admitted 1 named network jobs \(think\)$/);
  });

  test('an already-disabled named job stays disabled and is never admitted', () => {
    const s = bootIsolatedDev(['think']);
    let runs = 0;
    s.register(makeJob('think', { networkClass: 'llm', enabled: false, run: async () => { runs++; } }));

    const logs = startCapturingLogs(s);

    assert.equal(isEnabled(s, 'think'), false, 'the gate never enables a disabled job');
    assert.equal(runs, 0);
    assert.equal(admissionLines(logs).length, 0);
    assert.equal(skipLines(logs).length, 0, 'a disabled job is neither skipped nor admitted');
  });

  test('a malformed admission list or malformed entries admit nothing', async () => {
    for (const bad of ['think', 42, null, { 0: 'think' }]) {
      const s = bootIsolatedDev(bad);
      s.register(makeJob('think', { networkClass: 'llm' }));
      const logs = startCapturingLogs(s);
      assert.equal(isEnabled(s, 'think'), false, `list ${JSON.stringify(bad)} must admit nothing`);
      assert.equal(admissionLines(logs).length, 0);
      await s.shutdown();
      scheduler = null;
      restoreEnv();
    }

    const s = bootIsolatedDev(['think', 7, '', null, {}, ['think']]);
    s.register(makeJob('think', { networkClass: 'llm' }));
    const logs = startCapturingLogs(s);
    assert.equal(isEnabled(s, 'think'), true, 'the one exact string entry is still honoured');
    assert.match(admissionLines(logs)[0], /\(think\)$/);
  });

  test('the list is copied at construction, so a later caller mutation admits nothing new', () => {
    const names = ['think'];
    const s = bootIsolatedDev(names);
    names[0] = 'other-llm';
    names.push('facts-sync');
    s.register(makeJob('think', { networkClass: 'llm' }));
    s.register(makeJob('other-llm', { networkClass: 'llm' }));
    s.register(makeJob('facts-sync', { networkClass: 'external' }));

    const logs = startCapturingLogs(s);

    assert.equal(isEnabled(s, 'think'), true, 'the construction-time copy is what the gate reads');
    assert.equal(isEnabled(s, 'other-llm'), false);
    assert.equal(isEnabled(s, 'facts-sync'), false);
    assert.match(admissionLines(logs)[0], /admitted 1 named network jobs \(think\)$/, 'the pre-mutation name is the one admitted');
  });

  test('local-only mode stays closed even with CTM_DEV_INSTANCE=1 and a named list', () => {
    saveEnv();
    process.env.CTM_NETWORK_MODE = 'local-only';
    process.env.CTM_DEV_INSTANCE = '1';
    delete process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE;
    scheduler = new Scheduler({ tickMs: 30, minRefireGapMs: 0, devNetworkJobNames: ['think'] });
    let runs = 0;
    scheduler.register(makeJob('think', { networkClass: 'llm', run: async () => { runs++; } }));
    scheduler.register(makeJob('local-job', { networkClass: 'local' }));

    const logs = startCapturingLogs(scheduler);

    assert.equal(isEnabled(scheduler, 'think'), false, 'local-only never admits a named job');
    assert.equal(isEnabled(scheduler, 'local-job'), true);
    assert.equal(runs, 0);
    const localOnlyLine = logs.find((l) => l.startsWith('[scheduler] local-only: skipped'));
    assert.ok(localOnlyLine, 'expected the local-only skip boot line');
    assert.match(localOnlyLine, /skipped 1 network jobs/);
    assert.equal(admissionLines(logs).length, 0);
  });

  test('a local-class job is never paused and never reported as admitted', () => {
    const s = bootIsolatedDev(['memory-lint']);
    s.register(makeJob('memory-lint', { networkClass: 'local' }));

    const logs = startCapturingLogs(s);

    assert.equal(isEnabled(s, 'memory-lint'), true);
    assert.equal(logs.filter((l) => l.startsWith('[scheduler] dev-network')).length, 0);
  });

  test('MEMDA_SCHED_NETWORK_CLASS_ENFORCE=0 still opts out of the gate for a named list', () => {
    const s = bootIsolatedDev(['think']);
    process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE = '0';
    s.register(makeJob('think', { networkClass: 'llm' }));
    s.register(makeJob('facts-sync', { networkClass: 'external' }));

    const logs = startCapturingLogs(s);

    assert.equal(isEnabled(s, 'think'), true);
    assert.equal(isEnabled(s, 'facts-sync'), true, 'the global opt-out is unchanged by the named-job exception');
    assert.equal(logs.filter((l) => l.startsWith('[scheduler]')).length, 0);
  });

  test('without CTM_DEV_INSTANCE the admission list is ignored entirely', () => {
    saveEnv();
    process.env.CTM_NETWORK_MODE = 'allowlist';
    delete process.env.CTM_DEV_INSTANCE;
    delete process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE;
    scheduler = new Scheduler({ tickMs: 30, minRefireGapMs: 0, devNetworkJobNames: ['think'] });
    scheduler.register(makeJob('think', { networkClass: 'llm' }));
    scheduler.register(makeJob('other-llm', { networkClass: 'llm' }));
    scheduler.register(makeJob('facts-sync', { networkClass: 'external' }));

    const logs = startCapturingLogs(scheduler);

    assert.equal(isEnabled(scheduler, 'think'), true);
    assert.equal(isEnabled(scheduler, 'other-llm'), true, 'primary/allowlist keeps every job enabled');
    assert.equal(isEnabled(scheduler, 'facts-sync'), true);
    assert.equal(logs.filter((l) => l.startsWith('[scheduler]')).length, 0, 'no gate boot line outside dev/local-only');
  });
});
