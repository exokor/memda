'use strict';

// shared-entry file-size split (file-size-cap-and-mechanical-splitter).
// These two closed, synchronous registration groups were lifted VERBATIM out of
// packages/ctm/tests/oauth-proxy.test.js, whose `describe('worker request budget')` body was
// 2287 lines -- over the canonical emitter's 1500-line cap. The entry now calls the two functions
// below at the groups' original positions inside that same parent describe, so Node's test parent,
// inherited hooks, registration order and cleanup lifetimes are unchanged.
//
// This module registers NOTHING and performs no effect at import time: it only declares the two
// functions. Every captured binding is passed in explicitly by the caller (whole objects, no
// property snapshots), so the moved bodies are byte-identical to the original source; the ONLY edit
// inside them is the relative require literal retargeted below, because this file sits one directory
// deeper than the entry.

function registerWorkerBudgetAwakeClockCases({
    assert, BASELINE_POLICY, createDurableBudget, createRequestBudget, createRequestBudgetStore, describe,
    fakeTimers, fs, it, journalOf, path, policy, workerTokens, budgetDir,
}) {
  describe('worker request budget: awake clock, absolute expiry and v4 timing', () => {
    const crypto = require('node:crypto');
    const HOUR_MS = 60 * 60 * 1000;
    const ABSOLUTE_MS = 24 * HOUR_MS;
    const awakeIdentity = { ctmSessionId: '5e55e5a2-5e55-49cc-8ecd-a8c6e0328d9c', generation: 1, modelId: 'vendor/model-x', routeId: 'route-x', policyRevision: 'exec-profile-v1' };
    const newIdentity = () => ({ ...awakeIdentity, ctmSessionId: crypto.randomUUID() });
    // One clock with two independent readings: `wall` is the epoch (it includes host sleep),
    // `awake` is OS uptime (it does not).
    const makeClock = () => {
      const readings = { wall: 1_000_000, awake: 500 };
      return { readings, clock: { wallNow: () => readings.wall, awakeNow: () => readings.awake, source: 'injected' } };
    };
    // A clock that must NEVER be read: a replayed generation takes every reading from its journal.
    const deadClock = () => ({
      wallNow: () => { throw new Error('a replay must not read the wall clock'); },
      awakeNow: () => { throw new Error('a replay must not read the awake clock'); },
      source: 'injected',
    });
    const platformSource = () => ({ darwin: 'mach_absolute_time', linux: 'CLOCK_MONOTONIC', win32: 'QueryUnbiasedInterruptTime' }[process.platform]);

    it('an hour of wall time with no awake time spends no active allowance, and the fired timer REARMS instead of stopping', async (t) => {
      const store = createRequestBudgetStore({ identity: awakeIdentity, dataDir: budgetDir(t) });
      const { readings, clock } = makeClock();
      const timers = fakeTimers();
      const budget = await createDurableBudget({ identity: awakeIdentity, policy, store, clock, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
      assert.equal(timers.calls.length, 1);
      assert.equal(timers.calls[0].ms, policy.deadlineMs, 'the first timer is the remaining active allowance');
      readings.wall += HOUR_MS; // the host slept: the epoch moved, uptime did not
      await timers.calls[0].fn(); // a fired timer is a hint to re-evaluate, never expiry evidence
      assert.equal(budget.snapshot().stop, null, 'wall time spent asleep is not work');
      assert.equal(timers.calls.length, 2, 'the timer re-armed because active allowance remained');
      assert.equal(timers.calls[1].ms, policy.deadlineMs);
      assert.equal((await budget.admit({ ...awakeIdentity, endpoint: 'generation', requestedMaxOutput: 10 })).accepted, true, 'admission after a sleep is not charged for it');
      const timing = budget.snapshot().timing;
      assert.deepEqual(timing, { basis: 'awake', source: 'injected', startedAt: 1_000_000, activeElapsedMs: 0, wallElapsedMs: HOUR_MS, absoluteExpiresAt: 1_000_000 + ABSOLUTE_MS });
      const admit = journalOf(store).find((r) => r.type === 'admit');
      assert.equal(admit.v, 4);
      assert.deepEqual(admit.timing, timing, 'the admit journals the exact observation taken before it was visible');
    });

    it('the effective active allowance stops once with active `used`, and the lazy admit path agrees with the timer', async (t) => {
      const store = createRequestBudgetStore({ identity: awakeIdentity, dataDir: budgetDir(t) });
      const { readings, clock } = makeClock();
      const timers = fakeTimers();
      const budget = await createDurableBudget({ identity: awakeIdentity, policy, store, clock, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
      readings.wall += 10 * HOUR_MS; // far more wall time than the whole active allowance
      readings.awake += policy.deadlineMs; // exactly the active allowance
      await timers.calls.at(-1).fn();
      const stops = journalOf(store).filter((r) => r.type === 'stop');
      assert.equal(stops.length, 1);
      assert.deepEqual({ kind: stops[0].kind, unit: stops[0].unit, limit: stops[0].limit, used: stops[0].used },
        { kind: 'worker_deadline_exceeded', unit: 'ms', limit: policy.deadlineMs, used: policy.deadlineMs });
      assert.equal(budget.snapshot().terminalCode, 'worker_deadline_exceeded');
      assert.equal(budget.snapshot().stop.used, policy.deadlineMs, 'the stop states ACTIVE time, not wall time');
      assert.equal((await budget.admit({ ...awakeIdentity, endpoint: 'generation' })).code, 'worker_deadline_exceeded');
      assert.equal(journalOf(store).filter((r) => r.type === 'stop').length, 1, 'later refusals append nothing');

      // The same boundary through the lazy admit path, with no timer involved.
      const lazyId = { ...awakeIdentity, generation: 2 };
      const lazyStore = createRequestBudgetStore({ identity: lazyId, dataDir: budgetDir(t) });
      const lazy = makeClock();
      const lazyBudget = await createDurableBudget({ identity: lazyId, policy, store: lazyStore, clock: lazy.clock, setTimer: () => null });
      lazy.readings.awake += policy.deadlineMs - 1;
      assert.equal((await lazyBudget.admit({ ...lazyId, endpoint: 'generation' })).accepted, true, 'one millisecond under the limit is admitted');
      lazy.readings.awake += 1;
      assert.equal((await lazyBudget.admit({ ...lazyId, endpoint: 'generation' })).code, 'worker_deadline_exceeded');
    });

    it('the absolute 24 h lifetime stops despite host sleep, is never extended by a lease, and freezes its evidence', async (t) => {
      const store = createRequestBudgetStore({ identity: awakeIdentity, dataDir: budgetDir(t) });
      const { readings, clock } = makeClock();
      const timers = fakeTimers();
      const budget = await createDurableBudget({ identity: awakeIdentity, policy, store, clock, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
      const absoluteExpiresAt = budget.snapshot().timing.absoluteExpiresAt;
      assert.equal((await budget.renewLease({ generation: 1, lease: 2 })).accepted, true);
      assert.equal(budget.snapshot().timing.absoluteExpiresAt, absoluteExpiresAt, 'a lease renewal never extends the absolute lifetime');
      readings.wall += ABSOLUTE_MS; // a full day of wall time, almost none of it awake
      await timers.calls.at(-1).fn();
      const stop = budget.snapshot().stop;
      assert.equal(stop.kind, 'worker_absolute_deadline_exceeded');
      assert.equal(stop.unit, 'ms');
      assert.equal(stop.limit, ABSOLUTE_MS);
      assert.equal(stop.used, ABSOLUTE_MS);
      assert.equal(stop.timing.wallElapsedMs, ABSOLUTE_MS);
      assert.ok(stop.timing.activeElapsedMs < policy.deadlineMs * 2, 'the active allowance was never spent');
      assert.equal((await budget.admit({ ...awakeIdentity, endpoint: 'generation' })).code, 'worker_absolute_deadline_exceeded');
      assert.equal(journalOf(store).filter((r) => r.type === 'stop' && r.kind === 'worker_absolute_deadline_exceeded').length, 1);
      readings.wall += 5 * HOUR_MS;
      assert.deepEqual(budget.snapshot().stop, stop, 'the stop record does not drift after it is taken');
    });

    it('a nonfinite, non-integer or regressing awake sample stops as worker_clock_unavailable and never resets the allowance', async (t) => {
      const cases = [
        { name: 'NaN', sample: () => Number.NaN },
        { name: 'Infinity', sample: () => Number.POSITIVE_INFINITY },
        { name: 'fractional', sample: () => 1500.5 },
        { name: 'negative', sample: () => -1 },
        { name: 'throwing', sample: () => { throw Object.assign(new Error('no clock'), { code: 'worker_clock_unavailable' }); } },
      ];
      for (const c of cases) {
        const id = newIdentity();
        const store = createRequestBudgetStore({ identity: id, dataDir: budgetDir(t) });
        const budget = await createDurableBudget({ identity: id, policy, store, setTimer: () => null, clock: { wallNow: () => 1_000_000, awakeNow: c.sample, source: 'injected' } });
        assert.equal(budget.snapshot().terminalCode, 'worker_clock_unavailable', `${c.name}: the mint sample fails closed`);
        assert.equal((await budget.admit({ ...id, endpoint: 'generation' })).code, 'worker_clock_unavailable', c.name);
        // The fault is DURABLE, like every other stop, and the record says the clock was never
        // readable rather than presenting a measurement that never happened.
        const stopLines = fs.existsSync(store.filePath) ? journalOf(store).filter((r) => r.type === 'stop') : [];
        assert.equal(stopLines.length, 1, `${c.name}: the fault is journaled through the serialized stop path`);
        assert.deepEqual({ v: stopLines[0].v, kind: stopLines[0].kind, unit: stopLines[0].unit, limit: stopLines[0].limit, used: stopLines[0].used },
          { v: 4, kind: 'worker_clock_unavailable', unit: 'none', limit: null, used: null }, c.name);
        assert.equal(stopLines[0].timing.source, 'unavailable', `${c.name}: no reading is fabricated`);
        assert.equal(stopLines[0].timing.activeElapsedMs, 0, c.name);
        assert.equal((await budget.admit({ ...id, endpoint: 'generation' })).code, 'worker_clock_unavailable', `${c.name}: a later reading never resets the allowance`);
        assert.equal(journalOf(store).filter((r) => r.type === 'stop').length, 1, `${c.name}: no second stop record`);
      }
      // A regressing sample: the mint reading is fine, a later one is lower.
      const regressionId = newIdentity();
      const readings = { awake: 5_000 };
      const regression = createRequestBudget({ identity: regressionId, policy, setTimer: () => null, clock: { wallNow: () => 1_000_000, awakeNow: () => readings.awake, source: 'injected' } });
      assert.equal(regression.snapshot().terminalCode, '', 'the mint sample itself is fine');
      readings.awake = 4_000;
      assert.equal((await regression.admit({ ...regressionId, endpoint: 'generation' })).code, 'worker_clock_unavailable');
      assert.equal(regression.snapshot().stop.kind, 'worker_clock_unavailable');
    });

    it('replay shows the v4 measured timing without advancing it, and a legacy journal keeps a legacy_wall basis', async (t) => {
      const dataDir = budgetDir(t);
      const store = createRequestBudgetStore({ identity: awakeIdentity, dataDir });
      const { readings, clock } = makeClock();
      const budget = await createDurableBudget({ identity: awakeIdentity, policy, store, clock, setTimer: () => null });
      readings.wall += HOUR_MS;
      readings.awake += 5_000;
      await budget.admit({ ...awakeIdentity, endpoint: 'generation', requestedMaxOutput: 10 });
      const live = budget.snapshot().timing;
      assert.deepEqual({ basis: live.basis, activeElapsedMs: live.activeElapsedMs, wallElapsedMs: live.wallElapsedMs }, { basis: 'awake', activeElapsedMs: 5_000, wallElapsedMs: HOUR_MS });
      readings.awake += 10 * HOUR_MS; // time passes after the last record was written
      const replayed = await createDurableBudget({ identity: awakeIdentity, policy, store: createRequestBudgetStore({ identity: awakeIdentity, dataDir }), now: () => 9_999_999, setTimer: () => null });
      assert.deepEqual(replayed.snapshot().timing, live, 'replay states the measurement, it does not recompute it');

      const legacyId = newIdentity();
      const legacyStore = createRequestBudgetStore({ identity: legacyId, dataDir: budgetDir(t) });
      const v1Limits = { ...BASELINE_POLICY, ...policy };
      await legacyStore.append({ v: 1, type: 'admit', requestId: '1-1', generation: 1, reservation: 10, deadlineAt: 1000 + v1Limits.deadlineMs, limits: v1Limits, at: 1000 });
      const legacy = await createDurableBudget({ identity: legacyId, policy: v1Limits, store: legacyStore, now: () => 1000, setTimer: () => null });
      assert.equal(legacy.snapshot().timing.basis, 'legacy_wall', 'a v1-v3 journal is never relabelled as awake time');
      assert.equal(legacy.snapshot().timing.source, 'legacy_journal');
      assert.equal(legacy.snapshot().timing.activeElapsedMs, 0);
      assert.equal(legacy.snapshot().timing.absoluteExpiresAt, 1000 + ABSOLUTE_MS);
      assert.equal(legacy.snapshot().terminalCode, '', 'the v1 journal replays cleanly');
    });

    it('a v4 record with malformed timing fails the journal read instead of being trusted', async (t) => {
      const dataDir = budgetDir(t);
      const id = newIdentity();
      const store = createRequestBudgetStore({ identity: id, dataDir });
      fs.mkdirSync(path.dirname(store.filePath), { recursive: true, mode: 0o700 });
      fs.chmodSync(path.dirname(store.filePath), 0o700); // deterministic under any umask
      const timing = { basis: 'awake', source: 'injected', startedAt: 1000, activeElapsedMs: 0, wallElapsedMs: 0, absoluteExpiresAt: 1000 + ABSOLUTE_MS };
      const limits = { ...BASELINE_POLICY, ...policy };
      const admit = { v: 4, type: 'admit', requestId: '1-1', generation: 1, reservation: 10, deadlineAt: 1000 + limits.deadlineMs, limits, timing, at: 1000 };
      const malformed = [
        { ...timing, activeElapsedMs: -1 },
        { ...timing, activeElapsedMs: 1.5 },
        { ...timing, basis: 'wall' },
        { ...timing, source: 'mach_continuous_time' },
        { ...timing, absoluteExpiresAt: 10 },
        { ...timing, startedAt: '1000' },
        { ...timing, unexpectedField: 1 }, // An unknown timing field is never trusted
      ];
      for (const bad of malformed) {
        fs.writeFileSync(store.filePath, JSON.stringify({ ...admit, timing: bad }) + '\n', { mode: 0o600 });
        const outcome = await createRequestBudgetStore({ identity: id, dataDir }).read().then((value) => value, (error) => error);
        assert.ok(outcome instanceof Error, `malformed timing must fail the read (${JSON.stringify(bad)})`);
        const budget = await createDurableBudget({ identity: id, policy, store: createRequestBudgetStore({ identity: id, dataDir }), setTimer: () => null });
        assert.equal(budget.snapshot().terminalCode, 'worker_budget_storage_error');
      }
      fs.writeFileSync(store.filePath, JSON.stringify(admit) + '\n', { mode: 0o600 });
      assert.equal((await createRequestBudgetStore({ identity: id, dataDir }).read()).length, 1, 'a well-formed timing record is accepted');
    });

    it('the production clock is the OS awake clock for this platform, and an injected reading never loads it', () => {
      const { createWorkerClock } = require('../../lib/model-proxy/worker-clock');
      const production = createWorkerClock();
      assert.equal(production.source, platformSource(), 'the native bridge is the one for this platform');
      const first = production.awakeNow();
      assert.ok(Number.isInteger(first) && first >= 0, 'the awake reading is an integer millisecond count');
      assert.ok(production.awakeNow() >= first, 'the awake clock does not go backwards');
      assert.ok(Number.isInteger(production.wallNow()) && production.wallNow() > 1_000_000_000_000, 'the wall reading is an epoch');
      const injected = createWorkerClock({ platform: 'darwin', awakeNow: () => 7, loadKoffi: () => { throw new Error('native load must not happen'); } });
      assert.equal(injected.source, 'injected');
      assert.equal(injected.awakeNow(), 7);
      assert.throws(() => createWorkerClock({ platform: 'aix' }), (error) => error.code === 'worker_clock_unavailable');
      // A failed native load is named, never swallowed -- and never silently becomes wall time.
      const otherPlatform = process.platform === 'win32' ? 'darwin' : 'win32';
      assert.throws(() => createWorkerClock({ platform: otherPlatform, loadKoffi: () => { throw new Error('missing addon'); } }), (error) => error.code === 'worker_clock_unavailable');
    });

    it('a mint with an injected clock carries that clock into the worker budget, and the default mint uses the OS awake clock', async (t) => {
      const dataDir = budgetDir(t);
      const previous = process.env.CTM_DATA_DIR;
      process.env.CTM_DATA_DIR = dataDir;
      workerTokens.resetTokens();
      t.after(() => { workerTokens.resetTokens(); if (previous === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = previous; });
      const id = newIdentity();
      const readings = { wall: 5_000_000, awake: 900 };
      const token = await workerTokens.mintWorkerToken({ ...id, aliases: [id.routeId], ttlMs: 60000, harness: 'claude-code', policy, clock: { wallNow: () => readings.wall, awakeNow: () => readings.awake, source: 'injected' } });
      readings.wall += HOUR_MS;
      assert.equal((await workerTokens.admitRequest(token, { ...id, endpoint: 'generation', requestedMaxOutput: 10 })).accepted, true, 'wall time alone never refuses a minted worker');
      const snapshot = workerTokens.budgetSnapshot(token);
      assert.deepEqual({ basis: snapshot.timing.basis, source: snapshot.timing.source, activeElapsedMs: snapshot.timing.activeElapsedMs, wallElapsedMs: snapshot.timing.wallElapsedMs },
        { basis: 'awake', source: 'injected', activeElapsedMs: 0, wallElapsedMs: HOUR_MS });
      workerTokens.resetTokens();
      const productionToken = await workerTokens.mintWorkerToken({ ...id, generation: 2, aliases: [id.routeId], ttlMs: 60000, harness: 'claude-code', policy });
      const production = workerTokens.budgetSnapshot(productionToken).timing;
      assert.equal(production.basis, 'awake');
      assert.equal(production.source, platformSource());
    });

    it('a live snapshot samples the current awake elapsed, decides no stop and journals nothing', async (t) => {
      const store = createRequestBudgetStore({ identity: awakeIdentity, dataDir: budgetDir(t) });
      const readings = { wall: 1_000_000, awake: 500 };
      const reads = { awake: 0 };
      const counted = { wallNow: () => readings.wall, awakeNow: () => { reads.awake += 1; return readings.awake; }, source: 'injected' };
      const budget = await createDurableBudget({ identity: awakeIdentity, policy, store, clock: counted, setTimer: () => null });
      assert.equal((await budget.admit({ ...awakeIdentity, endpoint: 'generation', requestedMaxOutput: 10 })).accepted, true);
      const lines = journalOf(store).length;
      const readsBefore = reads.awake;
      readings.wall += HOUR_MS;
      readings.awake += 80; // spent INSIDE the in-flight request: no admit or complete has observed it yet
      const snapshot = budget.snapshot();
      assert.equal(snapshot.timing.activeElapsedMs, 80, 'the status read samples the CURRENT awake elapsed');
      assert.equal(snapshot.timing.wallElapsedMs, HOUR_MS);
      assert.ok(reads.awake > readsBefore, 'the read really did sample the clock');
      assert.equal(snapshot.stop, null, 'the read decides no stop');
      assert.equal(snapshot.terminalCode, '');
      assert.equal(journalOf(store).length, lines, 'the read writes no journal record');
      // ...which is exactly what lets the 75 % renewal see an in-flight request.
      readings.awake += policy.deadlineMs - 80 - 1;
      assert.equal(budget.snapshot().timing.activeElapsedMs, policy.deadlineMs - 1, 'the renewal threshold is reachable without a complete');
    });

    it('a faulty live reading freezes the snapshot and decides nothing, and the next admit names it durably', async (t) => {
      const store = createRequestBudgetStore({ identity: awakeIdentity, dataDir: budgetDir(t) });
      const readings = { wall: 1_000_000, awake: 500 };
      const budget = await createDurableBudget({ identity: awakeIdentity, policy, store, clock: { wallNow: () => readings.wall, awakeNow: () => readings.awake, source: 'injected' }, setTimer: () => null });
      readings.awake += 40;
      assert.equal((await budget.admit({ ...awakeIdentity, endpoint: 'generation', requestedMaxOutput: 10 })).accepted, true);
      const lines = journalOf(store).length;
      readings.awake = 400; // a regression: the clock jumps backwards mid-generation
      const snapshot = budget.snapshot();
      assert.equal(snapshot.stop, null, 'a status read never decides the stop');
      assert.equal(snapshot.timing.activeElapsedMs, 40, 'the frozen value is the last valid measurement');
      assert.equal(journalOf(store).length, lines, 'a status read journals nothing');
      assert.equal((await budget.admit({ ...awakeIdentity, endpoint: 'generation' })).code, 'worker_clock_unavailable', 'the next admit names the fault');
      assert.equal(journalOf(store).filter((r) => r.type === 'stop').length, 1);
    });

    it('a clock fault at admit is journaled through the serialized stop, with the last valid timing as evidence', async (t) => {
      const store = createRequestBudgetStore({ identity: awakeIdentity, dataDir: budgetDir(t) });
      const readings = { wall: 1_000_000, awake: 500 };
      const budget = await createDurableBudget({ identity: awakeIdentity, policy, store, clock: { wallNow: () => readings.wall, awakeNow: () => readings.awake, source: 'injected' }, setTimer: () => null });
      readings.awake += 80;
      assert.equal((await budget.admit({ ...awakeIdentity, endpoint: 'generation', requestedMaxOutput: 10 })).accepted, true);
      readings.awake = Number.NaN; // the host clock stops answering sensibly mid-generation
      assert.equal((await budget.admit({ ...awakeIdentity, endpoint: 'generation', requestedMaxOutput: 10 })).code, 'worker_clock_unavailable');
      const stops = journalOf(store).filter((r) => r.type === 'stop');
      assert.equal(stops.length, 1, 'the record is durable before the refusal resolves');
      assert.deepEqual({ v: stops[0].v, kind: stops[0].kind, unit: stops[0].unit, limit: stops[0].limit, used: stops[0].used },
        { v: 4, kind: 'worker_clock_unavailable', unit: 'none', limit: null, used: null });
      assert.deepEqual({ basis: stops[0].timing.basis, source: stops[0].timing.source, activeElapsedMs: stops[0].timing.activeElapsedMs, wallElapsedMs: stops[0].timing.wallElapsedMs },
        { basis: 'awake', source: 'injected', activeElapsedMs: 80, wallElapsedMs: 0 }, 'the last VALID measurement is the evidence');
      // A recovery reading afterwards neither resets the allowance nor appends a second record.
      readings.awake = 900;
      assert.equal((await budget.admit({ ...awakeIdentity, endpoint: 'generation' })).code, 'worker_clock_unavailable');
      assert.equal(journalOf(store).filter((r) => r.type === 'stop').length, 1);
      assert.equal(budget.snapshot().stop.kind, 'worker_clock_unavailable');
    });

    it('only a genuine storage failure stays memory-only; a healthy store always carries the fault record', async (t) => {
      const brokenId = newIdentity();
      const broken = { append: () => Promise.reject(new Error('the journal is gone')), filePath: null };
      const budget = createRequestBudget({
        identity: brokenId, policy, store: broken, setTimer: () => null,
        clock: { wallNow: () => 1_000_000, awakeNow: () => { throw Object.assign(new Error('no clock'), { code: 'worker_clock_unavailable' }); }, source: 'injected' },
      });
      assert.equal((await budget.admit({ ...brokenId, endpoint: 'generation' })).code, 'worker_budget_storage_error', 'a fault that cannot be written is named as a storage failure');
      assert.equal(budget.snapshot().stop.kind, 'worker_budget_storage_error');
      assert.equal(budget.snapshot().stop.timing.source, 'unavailable');
      const healthyId = newIdentity();
      const store = createRequestBudgetStore({ identity: healthyId, dataDir: budgetDir(t) });
      const durable = await createDurableBudget({ identity: healthyId, policy, store, setTimer: () => null, clock: { wallNow: () => 1_000_000, awakeNow: () => Number.NaN, source: 'injected' } });
      assert.equal((await durable.admit({ ...healthyId, endpoint: 'generation' })).code, 'worker_clock_unavailable');
      assert.equal(journalOf(store).filter((r) => r.type === 'stop').length, 1, 'with a working store the fault is never memory-only');
      assert.equal(durable.snapshot().stop.kind, 'worker_clock_unavailable');
    });

    it('a completion still releases its reservation when the clock faults mid-request', async (t) => {
      const store = createRequestBudgetStore({ identity: awakeIdentity, dataDir: budgetDir(t) });
      const readings = { wall: 1_000_000, awake: 500 };
      const budget = await createDurableBudget({ identity: awakeIdentity, policy, store, clock: { wallNow: () => readings.wall, awakeNow: () => readings.awake, source: 'injected' }, setTimer: () => null });
      const admission = await budget.admit({ ...awakeIdentity, endpoint: 'generation', requestedMaxOutput: 1000 });
      assert.equal(admission.accepted, true);
      assert.equal(budget.snapshot().reservedOutputTokens, 1000);
      readings.awake = Number.POSITIVE_INFINITY; // the clock dies while the request is in flight
      await budget.complete(admission.requestId, { status: 200, stop: 'end_turn', usage: { output_tokens: 400 }, streamIntegrity: 'complete', visibleTextBytes: 3 });
      const snapshot = budget.snapshot();
      assert.equal(snapshot.reservedOutputTokens, 0, 'the reservation is released despite the fault');
      assert.equal(snapshot.knownOutputTokens, 400);
      assert.equal(snapshot.stop.kind, 'worker_clock_unavailable', 'the fault took the generation stop');
      assert.deepEqual(journalOf(store).map((r) => r.type), ['admit', 'stop', 'complete'], 'the fault writes one stop; the completion still lands after it');
    });

    it('a regression is measured against the last valid reading, not only the mint sample', async (t) => {
      const store = createRequestBudgetStore({ identity: awakeIdentity, dataDir: budgetDir(t) });
      const readings = { wall: 1_000_000, awake: 1_000 };
      const budget = await createDurableBudget({ identity: awakeIdentity, policy, store, clock: { wallNow: () => readings.wall, awakeNow: () => readings.awake, source: 'injected' }, setTimer: () => null });
      readings.awake = 1_500;
      assert.equal((await budget.admit({ ...awakeIdentity, endpoint: 'generation', requestedMaxOutput: 10 })).accepted, true, 'a forward reading is admitted');
      readings.awake = 1_200; // still ABOVE the mint sample, but below the last valid reading
      assert.equal((await budget.admit({ ...awakeIdentity, endpoint: 'generation', requestedMaxOutput: 10 })).code, 'worker_clock_unavailable');
      const stop = journalOf(store).find((r) => r.type === 'stop');
      assert.equal(stop.kind, 'worker_clock_unavailable');
      assert.equal(stop.timing.activeElapsedMs, 500, 'the evidence is the last valid measurement, never the regressed one');
    });

    it('a timer whose decision is queued behind a renewal decides nothing', async (t) => {
      const store = createRequestBudgetStore({ identity: awakeIdentity, dataDir: budgetDir(t) });
      const { readings, clock } = makeClock();
      const timers = fakeTimers();
      const budget = await createDurableBudget({ identity: awakeIdentity, policy, store, clock, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
      const stale = timers.calls.at(-1);
      readings.awake += policy.deadlineMs - 1; // 1 ms of the OLD allowance left
      const renewal = budget.renewLease({ generation: 1, lease: 2 }); // queued FIRST
      // Microtask barrier only: the renewal takes its observation, then its journal append is still
      // in flight (a real file write needs the poll phase, which this test never reaches).
      await Promise.resolve();
      await Promise.resolve();
      readings.awake += 2; // ...and the clock crosses the OLD limit inside that window
      const fired = stale.fn(); // the stale callback fires before the renewal has been applied
      const [renewed] = await Promise.all([renewal, fired]);
      assert.equal(renewed.accepted, true, 'the renewal was accepted while the old allowance still had 1 ms left');
      assert.deepEqual(journalOf(store).filter((r) => r.type === 'stop'), [], 'the stale timer decides nothing');
      assert.equal(budget.snapshot().stop, null);
      assert.equal(budget.snapshot().lease, 2);
      assert.equal(timers.calls.at(-1).ms, policy.deadlineMs * 2 - (policy.deadlineMs + 1), 'the renewed allowance rearmed the timer');
    });

    it('a timer\'s clock fault is DURABLE before anything queued behind it runs -- one stop, no lease', async (t) => {
      const id = newIdentity();
      const written = [];
      let releaseStop;
      const stopGate = new Promise((resolve) => { releaseStop = resolve; });
      let signalStopStarted;
      const stopStarted = new Promise((resolve) => { signalStopStarted = resolve; });
      const store = {
        filePath: null,
        append: async (record) => {
          if (record.type === 'stop') { signalStopStarted(); await stopGate; }
          written.push(record);
        },
      };
      let awake = 500;
      const timers = fakeTimers();
      const budget = createRequestBudget({
        identity: id, policy, store, setTimer: timers.setTimer, clearTimer: timers.clearTimer,
        clock: { wallNow: () => 1_000_000, awakeNow: () => awake, source: 'injected' },
      });
      await budget.ready;
      const timer = timers.calls.at(-1);
      awake = Number.NaN; // the host clock dies exactly as the timer fires
      const fired = timer.fn();
      await stopStarted; // the stop append is IN FLIGHT and not yet durable
      awake = 700;
      const renewal = budget.renewLease({ generation: 1, lease: 2 }); // queued behind that pending stop
      releaseStop();
      const [refused] = await Promise.all([renewal, fired]);
      assert.equal(refused.accepted, false, 'the queued renewal awaits the stop decision instead of resolving beside it');
      assert.deepEqual(written.map((r) => r.type), ['stop'], 'exactly one stop is durable and NO lease follows it');
      assert.equal(written[0].kind, 'worker_clock_unavailable');
      assert.equal(budget.snapshot().lease, 1, 'no fresh allowance was granted');
      assert.equal(budget.snapshot().terminalCode, 'worker_clock_unavailable');
      assert.equal((await budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 10 })).code, 'worker_clock_unavailable');
      assert.deepEqual(written.map((r) => r.type), ['stop'], 'later refusals append nothing');
      budget.dispose();
    });

    it('recovered construction derives its origin from the journal and reports ABSENT timing when it states none', async (t) => {
      const v1Limits = { ...BASELINE_POLICY, ...policy };
      // (1) A stop-only v1 journal: an ms-unit stop states the instant it was taken (`at`) and the
      // elapsed it measured (`used`), so the origin is at - used. No clock is read to find it.
      const stopOnlyId = newIdentity();
      const stopOnlyStore = createRequestBudgetStore({ identity: stopOnlyId, dataDir: budgetDir(t) });
      await stopOnlyStore.append({ v: 1, type: 'stop', generation: 1, kind: 'worker_deadline_exceeded', unit: 'ms',
        limit: policy.deadlineMs, used: 60_000, lease: 1, leaseCeiling: 4, unknownUsageRequests: 0, at: 601_000 });
      let reads = 0;
      const counted = { wallNow: () => { reads += 1; return 9_999_999; }, awakeNow: () => { reads += 1; return 0; }, source: 'injected' };
      const stopOnly = await createDurableBudget({ identity: stopOnlyId, policy: v1Limits, store: stopOnlyStore, clock: counted, setTimer: () => null });
      assert.equal(reads, 0, 'a recovered construction reads no clock');
      assert.equal(stopOnly.snapshot().stop.kind, 'worker_deadline_exceeded');
      assert.equal(stopOnly.snapshot().timing.startedAt, 541_000, 'the origin is the stop record\'s own at - used');
      assert.equal(stopOnly.snapshot().timing.activeElapsedMs, 60_000, 'the historical elapsed is never advanced');
      assert.equal(stopOnly.snapshot().timing.basis, 'legacy_wall');
      // (2) A journal that states no origin (a count-unit stop, no admit): the timing is ABSENT rather
      // than a fabricated "now" or a zero elapsed.
      const bareId = newIdentity();
      const bareStore = createRequestBudgetStore({ identity: bareId, dataDir: budgetDir(t) });
      await bareStore.append({ v: 1, type: 'stop', generation: 1, kind: 'provider_request_budget', unit: 'request',
        limit: 2, used: 2, lease: 1, leaseCeiling: 4, unknownUsageRequests: 0, at: 1_200 });
      const bare = await createDurableBudget({ identity: bareId, policy: v1Limits, store: bareStore, clock: { wallNow: () => 9_999_999, awakeNow: () => 0, source: 'injected' }, setTimer: () => null });
      assert.deepEqual(bare.snapshot().timing,
        { basis: 'legacy_wall', source: 'legacy_journal', startedAt: null, activeElapsedMs: null, wallElapsedMs: null, absoluteExpiresAt: null },
        'an unknown legacy origin is reported absent, never invented');
      assert.equal(bare.snapshot().deadlineAt, null, 'no origin means no nominal deadline anchored to now');
      assert.equal(bare.snapshot().stop.kind, 'provider_request_budget', 'the historical stop record is unchanged');
      assert.equal(bare.snapshot().stop.v, 1);
    });

    it('a mint clock fault is durable before registration, so a freshly minted token is born terminal', async (t) => {
      const dataDir = budgetDir(t);
      const previous = process.env.CTM_DATA_DIR;
      process.env.CTM_DATA_DIR = dataDir;
      workerTokens.resetTokens();
      t.after(() => {
        workerTokens.resetTokens();
        if (previous === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = previous;
      });
      const id = newIdentity();
      const token = await workerTokens.mintWorkerToken({ ...id, aliases: [id.routeId], ttlMs: 60000, harness: 'claude-code', policy,
        clock: { wallNow: () => 1_000_000, awakeNow: () => Number.NaN, source: 'injected' } });
      // tokens.mintWorkerToken awaits budget.ready, so registration never races the fault's durable stop.
      assert.equal(workerTokens.budgetSnapshot(token).terminalCode, 'worker_clock_unavailable');
      assert.equal((await workerTokens.admitRequest(token, { ...id, endpoint: 'generation', requestedMaxOutput: 10 })).code, 'worker_clock_unavailable');
      const lines = journalOf(createRequestBudgetStore({ identity: id, dataDir }));
      assert.deepEqual(lines.filter((r) => r.type === 'stop').map((r) => r.kind), ['worker_clock_unavailable'], 'one durable stop, written before the token was usable');
      assert.equal(lines.filter((r) => r.type === 'stop')[0].timing.source, 'unavailable', 'no reading is fabricated');
    });

    it('a store-less budget stays immediately usable -- its mint fault is terminal with no await at all', async () => {
      const id = newIdentity();
      const bare = createRequestBudget({
        identity: id, policy, setTimer: () => null,
        clock: { wallNow: () => 1_000_000, awakeNow: () => Number.NaN, source: 'injected' },
      });
      assert.equal(bare.snapshot().terminalCode, 'worker_clock_unavailable', 'the no-store fault is decided synchronously, before `ready` settles');
      assert.equal(bare.snapshot().stop.timing.source, 'unavailable');
      assert.equal(bare.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 10 }).code, 'worker_clock_unavailable');
      await bare.ready; // a store-less budget is ready immediately
      assert.equal(bare.snapshot().terminalCode, 'worker_clock_unavailable');
    });

    it('a fault in the FIRST timer arm is part of initialization -- ready waits for its durable stop and no admission commits', async (t) => {
      const id = newIdentity();
      const written = [];
      let releaseStop;
      const stopGate = new Promise((resolve) => { releaseStop = resolve; });
      let signalStopStarted;
      const stopStarted = new Promise((resolve) => { signalStopStarted = resolve; });
      const store = {
        filePath: null,
        append: async (record) => {
          if (record.type === 'stop') { signalStopStarted(); await stopGate; }
          written.push(record);
        },
      };
      // The mint sample (read 1) is valid; the FIRST ARM (read 2) faults; read 3 is valid but must never
      // be consulted, because the fault it would answer for is already the generation's durable stop.
      let awakeReads = 0;
      const budget = createRequestBudget({
        identity: id, policy, store, setTimer: () => null, clearTimer: () => {},
        clock: {
          wallNow: () => 1_000_000,
          awakeNow: () => {
            awakeReads += 1;
            if (awakeReads === 2) throw Object.assign(new Error('the second sample faults'), { code: 'worker_clock_unavailable' });
            return awakeReads === 1 ? 500 : 1_500;
          },
          source: 'injected',
        },
      });
      let readySettled = false;
      budget.ready.then(() => { readySettled = true; });
      const admission = budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 10 });
      await stopStarted; // the fault's stop append is in flight and not yet durable
      await new Promise((resolve) => setImmediate(resolve)); // let `ready` and the queued admission reach the gate
      assert.equal(readySettled, false, 'ready does not settle before the fault it opened is durable');
      releaseStop();
      const refused = await admission;
      await budget.ready;
      assert.equal(refused.accepted, false, 'no admission commits behind an unwritten stop');
      assert.equal(refused.code, 'worker_clock_unavailable');
      assert.deepEqual(written.map((r) => r.type), ['stop'], 'only the stop is journaled');
      assert.equal(written[0].kind, 'worker_clock_unavailable');
      assert.equal(awakeReads, 2, 'the fault is decided once -- the later valid reading is never consulted');
      assert.equal(budget.snapshot().terminalCode, 'worker_clock_unavailable');
      assert.equal((await budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 10 })).code, 'worker_clock_unavailable');
      assert.deepEqual(written.map((r) => r.type), ['stop'], 'a later refusal appends nothing');
      budget.dispose();
    });

    it('a faulty FIRST wall reading stops the generation durably -- Date.now is a diagnostic stamp, never a healthy clock', async (t) => {
      const id = newIdentity();
      const store = createRequestBudgetStore({ identity: id, dataDir: budgetDir(t) });
      let wallReads = 0;
      t.mock.method(Date, 'now', () => 1_000_000);
      const budget = await createDurableBudget({
        identity: id, policy, store, setTimer: () => null,
        clock: {
          // The later epoch is ahead of the diagnostic stamp: a clamp to zero must not hide
          // accidental sampling after the initial clock failure.
          wallNow: () => { wallReads += 1; if (wallReads === 1) throw Object.assign(new Error('the epoch clock is gone'), { code: 'worker_clock_unavailable' }); return 2_000_000; },
          awakeNow: () => 500,
          source: 'injected',
        },
      });
      const snapshot = budget.snapshot();
      assert.equal(snapshot.terminalCode, 'worker_clock_unavailable', 'a wall fault stops the generation instead of silently switching to Date.now');
      assert.equal(snapshot.stop.kind, 'worker_clock_unavailable');
      assert.equal(snapshot.stop.unit, 'none');
      assert.equal(snapshot.stop.limit, null);
      assert.notEqual(snapshot.stop.kind, 'worker_absolute_deadline_exceeded', 'no spurious absolute-deadline verdict');
      assert.equal(snapshot.stop.timing.activeElapsedMs, 0, 'no fabricated elapsed time');
      assert.equal(snapshot.stop.timing.wallElapsedMs, 0, 'the diagnostic epoch stamp is never turned into elapsed wall time');
      assert.equal(wallReads, 1, 'a failed initialization does not sample a replacement epoch');
      assert.equal(snapshot.stop.timing.source, 'unavailable');
      assert.equal(snapshot.stop.at, snapshot.timing.startedAt, 'the record carries the diagnostic epoch stamp');
      assert.equal((await budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 10 })).code, 'worker_clock_unavailable', 'the later valid reading cannot revive it');
      assert.deepEqual(journalOf(store).map((r) => r.type), ['stop'], 'exactly one durable stop and no admission');
    });

    it('a replayed generation is read-only for complete() and stopNow() too -- no record, no counter, no reservation change', async (t) => {
      const limits = { ...BASELINE_POLICY, ...policy, maxProviderRequests: 4 };
      const liveClock = () => ({ wallNow: () => 1_000_000, awakeNow: () => 500, source: 'injected' });
      // (1) A journal that ends on a PENDING admit: its completion never landed before the restart.
      const id = newIdentity();
      const dataDir = budgetDir(t);
      const live = await createDurableBudget({ identity: id, policy: limits, store: createRequestBudgetStore({ identity: id, dataDir }), clock: liveClock(), setTimer: () => null });
      const admission = await live.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 1000 });
      assert.equal(admission.accepted, true);
      live.dispose();
      const replayed = await createDurableBudget({ identity: id, policy: limits, store: createRequestBudgetStore({ identity: id, dataDir }), clock: deadClock(), setTimer: () => null });
      const journal = () => journalOf(createRequestBudgetStore({ identity: id, dataDir })).map((r) => r.type);
      const before = replayed.snapshot();
      assert.equal(before.reservedOutputTokens, 1000, 'the pending admit stays historical state');
      assert.deepEqual(journal(), ['admit']);
      // A completion for a replayed generation is NOT a live provider outcome: refused, nothing
      // appended, and the recovered reservation is never released or counted.
      assert.equal(await replayed.complete(admission.requestId,
        { status: 200, stop: 'end_turn', streamIntegrity: 'complete', usage: { output_tokens: 400 }, visibleTextBytes: 3 }), false);
      assert.deepEqual(replayed.snapshot(), before, 'a refused completion changes no counter');
      assert.deepEqual(journal(), ['admit'], 'no completion record is appended to history');
      // A lead stop on a replay is refused by name and appends nothing either.
      assert.deepEqual(await replayed.stopNow({ mode: 'now', reason: 'too late' }),
        { accepted: false, code: 'worker_token_lost', stop: null });
      assert.deepEqual(replayed.snapshot(), before, 'a refused stop changes nothing either');
      assert.deepEqual(journal(), ['admit']);
      // (2) When history already froze a stop, the SAME frozen record comes back, still unappended.
      const stoppedId = newIdentity();
      const stoppedDir = budgetDir(t);
      const stoppedLive = await createDurableBudget({ identity: stoppedId, policy: limits, store: createRequestBudgetStore({ identity: stoppedId, dataDir: stoppedDir }), clock: liveClock(), setTimer: () => null });
      const stoppedAdmission = await stoppedLive.admit({ ...stoppedId, endpoint: 'generation', requestedMaxOutput: 1000 });
      assert.equal((await stoppedLive.stopNow({ mode: 'after_turn', reason: 'off scope', requestedBy: 'lead-1' })).accepted, true);
      stoppedLive.dispose();
      const stoppedReplay = await createDurableBudget({ identity: stoppedId, policy: limits, store: createRequestBudgetStore({ identity: stoppedId, dataDir: stoppedDir }), clock: deadClock(), setTimer: () => null });
      const stoppedJournal = () => journalOf(createRequestBudgetStore({ identity: stoppedId, dataDir: stoppedDir })).map((r) => r.type);
      const frozen = stoppedReplay.snapshot().stop;
      assert.equal(frozen.kind, 'worker_lead_stop');
      const refusedStop = await stoppedReplay.stopNow({ mode: 'now' });
      assert.equal(refusedStop.accepted, false);
      assert.equal(refusedStop.code, 'worker_token_lost');
      assert.deepEqual(refusedStop.stop, frozen, 'the existing frozen stop is returned exactly as journaled');
      assert.equal(await stoppedReplay.complete(stoppedAdmission.requestId,
        { status: 200, stop: 'end_turn', streamIntegrity: 'complete', usage: { output_tokens: 400 } }), false);
      assert.deepEqual(stoppedJournal(), ['admit', 'stop'], 'the replay appends nothing at all');
    });

    it('a renewal never revives a spent active allowance or the absolute lifetime, and persists the stop', async (t) => {
      const store = createRequestBudgetStore({ identity: awakeIdentity, dataDir: budgetDir(t) });
      const { readings, clock } = makeClock();
      const budget = await createDurableBudget({ identity: awakeIdentity, policy, store, clock, setTimer: () => null });
      readings.awake += policy.deadlineMs; // the allowance is spent and the timer has not run
      const refused = await budget.renewLease({ generation: 1, lease: 2 });
      assert.equal(refused.accepted, false);
      assert.equal(refused.code, 'worker_deadline_exceeded');
      const stops = journalOf(store).filter((r) => r.type === 'stop');
      assert.equal(stops.length, 1, 'the renewal persists the stop instead of granting headroom');
      assert.deepEqual({ kind: stops[0].kind, unit: stops[0].unit, limit: stops[0].limit, used: stops[0].used, lease: stops[0].lease },
        { kind: 'worker_deadline_exceeded', unit: 'ms', limit: policy.deadlineMs, used: policy.deadlineMs, lease: 1 });
      assert.equal(budget.snapshot().lease, 1, 'the refused renewal never scaled the allowance');

      const absoluteId = newIdentity();
      const absoluteStore = createRequestBudgetStore({ identity: absoluteId, dataDir: budgetDir(t) });
      const absolute = makeClock();
      const absoluteBudget = await createDurableBudget({ identity: absoluteId, policy, store: absoluteStore, clock: absolute.clock, setTimer: () => null });
      absolute.readings.wall += ABSOLUTE_MS; // a full day on the wall clock, no awake time spent
      assert.equal((await absoluteBudget.renewLease({ generation: 1, lease: 2 })).code, 'worker_absolute_deadline_exceeded');
      assert.equal(journalOf(absoluteStore).filter((r) => r.type === 'stop' && r.kind === 'worker_absolute_deadline_exceeded').length, 1);
      assert.equal(journalOf(absoluteStore).filter((r) => r.type === 'lease').length, 0, 'a refused renewal writes no lease record');
    });

    it('the native adapters validate their readings, and the production cache never serves an injected loader', () => {
      const { createWorkerClock, integerMilliseconds, floorMilliseconds, MACH_LIBRARY, WINDOWS_LIBRARY } = require('../../lib/model-proxy/worker-clock');
      // A minimal stand-in for koffi's API. No Windows run is claimed anywhere here: the adapter is
      // exercised through the mock, and the signature it asks for is asserted verbatim.
      const fakeKoffi = ({ status = 0, numer = 1, denom = 1, ticks = 0n, windowsStatus = 1, ticks100ns = 0n } = {}) => {
        const calls = { load: [], signatures: [] };
        const library = {
          func(signature) {
            calls.signatures.push(signature);
            if (signature === 'mach_timebase_info') return (out) => { out.numer = numer; out.denom = denom; return status; };
            if (signature === 'uint64_t mach_absolute_time(void)') return () => ticks;
            if (signature.startsWith('int __stdcall QueryUnbiasedInterruptTime')) {
              return (out) => { if (windowsStatus !== 0) out[0] = ticks100ns; return windowsStatus; };
            }
            throw new Error(`unexpected native signature ${signature}`);
          },
        };
        return {
          calls,
          koffi: {
            load(path) { calls.load.push(path); return library; },
            struct: (shape) => shape,
            pointer: (type) => ({ type }),
            out: (type) => ({ out: type }),
          },
        };
      };
      const mach = fakeKoffi({ numer: 125, denom: 3, ticks: 24_000_000n });
      const darwin = createWorkerClock({ platform: 'darwin', loadKoffi: () => mach.koffi });
      assert.equal(darwin.source, 'mach_absolute_time');
      assert.deepEqual(mach.calls.load, [MACH_LIBRARY], 'only the fixed library path is ever loaded');
      assert.equal(darwin.awakeNow(), 1000, '24,000,000 ticks at 125/3 ns is 1000 ms');
      assert.throws(() => createWorkerClock({ platform: 'darwin', loadKoffi: () => fakeKoffi({ status: 1 }).koffi }), (error) => error.code === 'worker_clock_unavailable');
      assert.throws(() => createWorkerClock({ platform: 'darwin', loadKoffi: () => fakeKoffi({ numer: 0 }).koffi }), (error) => error.code === 'worker_clock_unavailable');
      assert.throws(() => createWorkerClock({ platform: 'darwin', loadKoffi: () => { throw new Error('missing addon'); } }), (error) => error.code === 'worker_clock_unavailable');
      const windows = fakeKoffi({ ticks100ns: 25_000_000n });
      const win32 = createWorkerClock({ platform: 'win32', loadKoffi: () => windows.koffi });
      assert.equal(win32.source, 'QueryUnbiasedInterruptTime');
      assert.deepEqual(windows.calls.load, [WINDOWS_LIBRARY]);
      assert.equal(windows.calls.signatures[0], 'int __stdcall QueryUnbiasedInterruptTime(_Out_ uint64_t *count)', 'Windows BOOL is an int, not a C bool');
      assert.equal(win32.awakeNow(), 2500, '25,000,000 100 ns ticks is 2500 ms');
      assert.equal(createWorkerClock({ platform: 'win32', loadKoffi: () => fakeKoffi({ windowsStatus: -1, ticks100ns: 25_000_000n }).koffi }).awakeNow(), 2500, 'any nonzero BOOL reports success');
      assert.throws(() => createWorkerClock({ platform: 'win32', loadKoffi: () => fakeKoffi({ windowsStatus: 0 }).koffi }).awakeNow(),
        (error) => error.code === 'worker_clock_unavailable', 'a zero BOOL is a failure, not a zero reading');
      // The production cache must never serve an injected loader another loader's binding.
      const first = fakeKoffi({ ticks: 5_000_000n });
      assert.equal(createWorkerClock({ platform: 'darwin', loadKoffi: () => first.koffi }).awakeNow(), 5);
      const second = fakeKoffi({ status: 1 });
      assert.throws(() => createWorkerClock({ platform: 'darwin', loadKoffi: () => second.koffi }), (error) => error.code === 'worker_clock_unavailable', 'the second probe observes its own loader');
      assert.deepEqual(second.calls.load, [MACH_LIBRARY]);
      // Integer/overflow validation, after conversion.
      assert.equal(integerMilliseconds(1500n, 'x'), 1500);
      assert.throws(() => integerMilliseconds(1500.5, 'x'), (error) => error.code === 'worker_clock_unavailable');
      assert.throws(() => integerMilliseconds(Number.MAX_SAFE_INTEGER + 2, 'x'), (error) => error.code === 'worker_clock_unavailable');
      assert.throws(() => integerMilliseconds(-1, 'x'), (error) => error.code === 'worker_clock_unavailable');
      assert.equal(floorMilliseconds(1500.75, 'x'), 1500);
      assert.throws(() => floorMilliseconds(10n ** 25n, 'x'), (error) => error.code === 'worker_clock_unavailable');
      assert.throws(() => floorMilliseconds(Number.POSITIVE_INFINITY, 'x'), (error) => error.code === 'worker_clock_unavailable');
      assert.throws(() => createWorkerClock({ platform: 'darwin', loadKoffi: () => fakeKoffi({ ticks: 10n ** 25n }).koffi }).awakeNow(),
        (error) => error.code === 'worker_clock_unavailable', 'a reading that overflows integer ms is refused');
    });

    it('a journaled stop is v4 with its timing envelope, malformed timing is refused, and a v1 stop still replays', async (t) => {
      const id = newIdentity();
      const dataDir = budgetDir(t);
      const store = createRequestBudgetStore({ identity: id, dataDir });
      const { readings, clock } = makeClock();
      const single = { ...policy, maxProviderRequests: 1 };
      const budget = await createDurableBudget({ identity: id, policy: single, store, clock, setTimer: () => null });
      readings.awake += 10;
      // This one admission is the generation's finalization, so it completes before the
      // exhausted refusal below (which is what journals the v4 stop this test is about).
      const only = await budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 10 });
      assert.equal(only.accepted, true);
      await budget.complete(only.requestId, { status: 200, stop: 'end_turn', streamIntegrity: 'complete', usage: { output_tokens: 1 } });
      assert.equal((await budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 10 })).code, 'provider_request_budget');
      const recorded = journalOf(store).find((r) => r.type === 'stop');
      assert.equal(recorded.v, 4, 'a stop carrying timing says so');
      assert.deepEqual(Object.keys(recorded.timing).sort(), ['absoluteExpiresAt', 'activeElapsedMs', 'basis', 'source', 'startedAt', 'wallElapsedMs']);
      const malformed = [
        { ...recorded.timing, extra: 1 }, // an unknown timing field is never trusted
        { ...recorded.timing, activeElapsedMs: '10' },
        { ...recorded.timing, source: 'mach_continuous_time' },
        { ...recorded.timing, absoluteExpiresAt: 1 },
      ];
      for (const bad of malformed) {
        fs.writeFileSync(store.filePath, JSON.stringify({ ...recorded, timing: bad }) + '\n', { mode: 0o600 });
        const outcome = await createRequestBudgetStore({ identity: id, dataDir }).read().then((value) => value, (error) => error);
        assert.ok(outcome instanceof Error, `malformed stop timing must fail the read (${JSON.stringify(bad)})`);
      }
      // A v1 stop carries no timing at all and keeps replaying exactly as it did.
      const legacyId = newIdentity();
      const legacyStore = createRequestBudgetStore({ identity: legacyId, dataDir: budgetDir(t) });
      const v1Limits = { ...BASELINE_POLICY, ...policy };
      await legacyStore.append({ v: 1, type: 'admit', requestId: '1-1', generation: 1, reservation: 10, deadlineAt: 1000 + v1Limits.deadlineMs, limits: v1Limits, at: 1000 });
      await legacyStore.append({ v: 1, type: 'stop', generation: 1, kind: 'provider_request_budget', unit: 'request', limit: 2, used: 2, lease: 1, leaseCeiling: 4, unknownUsageRequests: 0, at: 1200 });
      const replayed = await createDurableBudget({ identity: legacyId, policy: v1Limits, store: legacyStore, now: () => 1200, setTimer: () => null });
      assert.equal(replayed.snapshot().stop.kind, 'provider_request_budget');
      assert.equal(replayed.snapshot().stop.v, 1, 'a historical stop record is never rewritten');
      assert.equal(replayed.snapshot().terminalCode, 'provider_request_budget');
      assert.equal(replayed.snapshot().timing.basis, 'legacy_wall', 'a v1 journal is never relabelled as awake time');
    });

    it('a recovered snapshot replays its measurement and reads no clock at all', async (t) => {
      const dataDir = budgetDir(t);
      const { readings, clock } = makeClock();
      const live = await createDurableBudget({ identity: awakeIdentity, policy, store: createRequestBudgetStore({ identity: awakeIdentity, dataDir }), clock, setTimer: () => null });
      readings.wall += 5_000;
      readings.awake += 4_000;
      await live.admit({ ...awakeIdentity, endpoint: 'generation', requestedMaxOutput: 10 });
      const measured = live.snapshot().timing;
      const reads = { count: 0 };
      const dead = {
        wallNow: () => { reads.count += 1; return readings.wall; },
        awakeNow: () => { reads.count += 1; throw Object.assign(new Error('the host clock disappeared'), { code: 'worker_clock_unavailable' }); },
        source: 'injected',
      };
      const recovered = await createDurableBudget({ identity: awakeIdentity, policy, store: createRequestBudgetStore({ identity: awakeIdentity, dataDir }), clock: dead, setTimer: () => null });
      assert.equal(reads.count, 0, 'RECOVERED CONSTRUCTION reads no clock at all (and loads no native library)');
      const readsAfterRecovery = reads.count;
      readings.awake += 10 * HOUR_MS; // ten more hours pass after the last record was written
      assert.deepEqual(recovered.snapshot().timing, measured, 'the replay states the journal measurement, not the current clock');
      assert.equal(reads.count, readsAfterRecovery, 'a recovered status read touches no clock (and loads no native library)');
      assert.equal((await recovered.admit({ ...awakeIdentity, endpoint: 'generation', requestedMaxOutput: 10 })).code, 'worker_token_lost',
        'a replayed generation is read-only: the refusal names the unusable identity, never worker_clock_unavailable');
      assert.equal((await recovered.renewLease({ generation: 1, lease: 2 })).code, 'worker_token_lost');
      assert.equal(reads.count, readsAfterRecovery, 'a read-only replay still reads no clock');
      assert.equal(journalOf(createRequestBudgetStore({ identity: awakeIdentity, dataDir })).length, 1, 'a read-only replay appends nothing to history');
    });
  });
}

function registerWorkerBudgetTaskLedgerCases({
    assert, BASELINE_POLICY, buildTerminalRecord, carryFromLimits, createDurableBudget, createRequestBudget,
    createRequestBudgetStore, fs, glmRates, identity, it, journalOf, path, policy, proxySupervisor,
    readTaskLedger, workerTokens, BUDGET_USAGE, LEDGER_SESSION_ID, ledgerDir, ledgerIdentity,
}) {
  it('readTaskLedger sums 3 generation journals, honors the last generation\'s lease and ceiling, and separates spend per generation', async (t) => {
    const dataDir = ledgerDir(t);
    const basePolicy = { ...policy, maxProviderRequests: 50, maxOutputTokensTotal: 100000, maxOutputTokensPerRequest: 1000 };
    // gen 1: 3 requests, a priced completion each, a terminal record.
    const g1 = ledgerIdentity(1);
    const s1 = createRequestBudgetStore({ identity: g1, dataDir });
    const b1 = await createDurableBudget({ identity: g1, policy: basePolicy, store: s1, rates: glmRates, carry: { priorRequests: 0, startLease: 1 } });
    for (let n = 0; n < 3; n++) {
      const a = await b1.admit({ ...g1, endpoint: 'generation', requestedMaxOutput: 1000 });
      await b1.complete(a.requestId, { status: 200, stop: 'end_turn', usage: { ...BUDGET_USAGE, output_tokens: 100 + n } });
    }
    await s1.append(buildTerminalRecord({ generation: 1, at: 1000, unit: 'request', providerRequests: 3, outputTokens: 303, status: 'report_ready', failureClass: '' }));
    // gen 2: leases up to 3, 2 requests, a terminal record with a failure class.
    const g2 = ledgerIdentity(2);
    const s2 = createRequestBudgetStore({ identity: g2, dataDir });
    const b2 = await createDurableBudget({ identity: g2, policy: basePolicy, store: s2, rates: null, carry: { priorRequests: 3, startLease: 2, leaseCeiling: 6 } });
    for (const lease of [3]) await b2.renewLease({ generation: 2, lease });
    for (let n = 0; n < 2; n++) {
      const a = await b2.admit({ ...g2, endpoint: 'generation', requestedMaxOutput: 1000 });
      await b2.complete(a.requestId, { status: 200, stop: 'end_turn', usage: { output_tokens: 50 } });
    }
    await s2.append(buildTerminalRecord({ generation: 2, at: 2000, unit: 'request', providerRequests: 2, outputTokens: 100, status: 'failed', failureClass: 'budget' }));
    // gen 3: no terminal record (CTM died mid-run) — only admits and completes.
    const g3 = ledgerIdentity(3);
    const s3 = createRequestBudgetStore({ identity: g3, dataDir });
    const b3 = await createDurableBudget({ identity: g3, policy: basePolicy, store: s3, rates: null, carry: { priorRequests: 5, priorOutputTokens: 403, startLease: 3, leaseCeiling: 6 } });
    for (let n = 0; n < 2; n++) {
      const a = await b3.admit({ ...g3, endpoint: 'generation', requestedMaxOutput: 1000 });
      await b3.complete(a.requestId, { status: 200, stop: 'end_turn', usage: { output_tokens: 10 } });
    }
    // A journal for a different session id in the same directory is ignored.
    const otherStore = createRequestBudgetStore({ identity: { ...identity, ctmSessionId: '5e5555aa-5e55-4c02-845c-e19ffbbeef24', generation: 1 }, dataDir });
    await otherStore.append({ type: 'admit', requestId: '1-1', generation: 1, reservation: 10, deadlineAt: Date.now() + 60000,
      limits: { revision: 'exec-profile-v1', maxProviderRequests: 5, maxOutputTokensTotal: 100, maxOutputTokensPerRequest: 100, maxConsecutiveTruncationsNoAction: 2, deadlineMs: 60000 }, at: Date.now() });

    const ledger = await readTaskLedger({ ctmSessionId: LEDGER_SESSION_ID, dataDir });
    assert.equal(ledger.priorRequests, 3 + 2 + 2);
    assert.equal(ledger.priorOutputTokens, 303 + 100 + 20);
    assert.equal(ledger.endLease, 3, 'gen 3 has no lease records, so its first admit startLease is the end lease');
    assert.equal(ledger.leaseCeiling, 6, 'the last generation\'s first admit ceiling');
    assert.equal(ledger.generations.length, 3);
    assert.deepEqual(ledger.generations.map((g) => [g.generation, g.requests, g.outputTokens, g.endLease, g.terminalStatus, g.failureClass]),
      [[1, 3, 303, 1, 'report_ready', ''], [2, 2, 100, 3, 'failed', 'budget'], [3, 2, 20, 3, null, null]]);
    const gen1Usd = ledger.generations[0].spendUsd;
    assert.ok(typeof gen1Usd === 'number' && gen1Usd > 0, 'gen 1 is fully priced, so its spend is a number');
    assert.equal(ledger.generations[1].spendUsd, null, 'gen 2 has no priced completion (rates null), so its spend is null');
    assert.equal(ledger.generations[2].spendUsd, null);
    assert.equal(ledger.spend.usd, gen1Usd, 'the task spend sums the priced completions of every generation');
    assert.deepEqual([ledger.spend.pricedRequests, ledger.spend.unpricedRequests], [3, 4]);

    // A missing directory gives the empty ledger.
    const empty = await readTaskLedger({ ctmSessionId: LEDGER_SESSION_ID, dataDir: ledgerDir(t) });
    assert.deepEqual(empty, { priorRequests: 0, priorOutputTokens: 0, endLease: 1, leaseCeiling: 4, spend: { usd: null, pricedRequests: 0, unpricedRequests: 0 }, generations: [] });
    await assert.rejects(() => readTaskLedger({ ctmSessionId: 'not-a-uuid', dataDir }), TypeError);
  });

  it('a v1 journal (v:1, ceiling 4, no carry fields) reads, replays with the default carry, sums in the task ledger, and refuses a non-default carry', async (t) => {
    const dataDir = ledgerDir(t);
    const id = ledgerIdentity();
    const store = createRequestBudgetStore({ identity: id, dataDir });
    const limits = { ...BASELINE_POLICY, maxProviderRequests: 5 };
    const at = 1000;
    // The store's safety check rejects a journal directory with group/other bits, so create it 0700
    // (recursive mkdir applies the mode to the leaf; the chmod makes it deterministic under any umask).
    fs.mkdirSync(path.dirname(store.filePath), { recursive: true, mode: 0o700 });
    fs.chmodSync(path.dirname(store.filePath), 0o700);
    const v1Lines = [
      { v: 1, type: 'lease', generation: 1, lease: 2, at: at + 1 },
      { v: 1, type: 'admit', requestId: '1-1', generation: 1, reservation: 10, deadlineAt: at + limits.deadlineMs * 2, limits, at: at + 2 },
      { v: 1, type: 'complete', requestId: '1-1', generation: 1, at: at + 3, status: 200, stop: 'end_turn', outputTokens: 7, completedToolCalls: 0, visibleTextBytes: 0, streamIntegrity: 'complete', durationMs: 1, outputCapSource: null },
      { v: 1, type: 'stop', generation: 1, kind: 'provider_request_budget', unit: 'request', limit: 10, used: 10, lease: 2, leaseCeiling: 4, unknownUsageRequests: 0, at: at + 4 },
    ];
    fs.writeFileSync(store.filePath, v1Lines.map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });
    const records = await createRequestBudgetStore({ identity: id, dataDir }).read();
    assert.deepEqual(records.map((r) => r.type), ['lease', 'admit', 'complete', 'stop']);
    const replayed = await createDurableBudget({ identity: id, policy: limits, store: createRequestBudgetStore({ identity: id, dataDir }), setTimer: () => null });
    assert.equal(replayed.snapshot().lease, 2);
    assert.equal(replayed.snapshot().leaseCeiling, 8);
    assert.equal(replayed.snapshot().priorRequests, 0);
    assert.equal(replayed.snapshot().terminalCode, 'provider_request_budget', 'the v1 stop replays');
    assert.equal((await replayed.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 10 })).code, 'provider_request_budget');
    // A v1 admit replayed with a NON-default carry is a policy change: the budget ends in storage error (fails closed).
    const mismatched = await createDurableBudget({ identity: id, policy: limits, store: createRequestBudgetStore({ identity: id, dataDir }), setTimer: () => null, carry: { priorRequests: 3 } });
    assert.equal(mismatched.snapshot().terminalCode, 'worker_budget_storage_error');
    assert.equal((await mismatched.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 10 })).accepted, false);
    // carryFromLimits reconstructs the default carry from a v1 admit's limits.
    assert.deepEqual(carryFromLimits(limits), { priorRequests: 0, priorOutputTokens: 0, startLease: 1, leaseCeiling: 8 });
    // The ledger sums the v1 generation; endLease is a number from the v1 lease record.
    const ledger = await readTaskLedger({ ctmSessionId: LEDGER_SESSION_ID, dataDir });
    assert.deepEqual(ledger.generations, [{ generation: 1, requests: 1, outputTokens: 7, endLease: 2, terminalStatus: null, failureClass: null, spendUsd: null }]);
    assert.equal(ledger.priorRequests, 1);
    assert.equal(ledger.priorOutputTokens, 7);
    assert.equal(ledger.endLease, 2, 'a v1 lease record is honoured as the end lease');
    assert.equal(ledger.leaseCeiling, 4, 'a v1 admit has no limits.leaseCeiling, so the total defaults to 4');

    // A v1 journal whose admits have no lease record defaults endLease to 1 (never undefined).
    const v1NoLeaseId = { ...ledgerIdentity(), generation: 2 };
    const noLeaseStore = createRequestBudgetStore({ identity: v1NoLeaseId, dataDir });
    const noLeaseLines = [
      { v: 1, type: 'admit', requestId: '2-1', generation: 2, reservation: 10, deadlineAt: at + limits.deadlineMs, limits, at: at + 2 },
      { v: 1, type: 'complete', requestId: '2-1', generation: 2, at: at + 3, status: 200, stop: 'end_turn', outputTokens: 3, completedToolCalls: 0, visibleTextBytes: 0, streamIntegrity: 'complete', durationMs: 1, outputCapSource: null },
    ];
    fs.writeFileSync(noLeaseStore.filePath, noLeaseLines.map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });
    const noLeaseLedger = await readTaskLedger({ ctmSessionId: LEDGER_SESSION_ID, dataDir });
    const noLeaseRow = noLeaseLedger.generations.find((g) => g.generation === 2);
    assert.equal(noLeaseRow.endLease, 1, 'a v1 admit with no limits.startLease and no lease record falls back to 1, not undefined');
    assert.equal(noLeaseLedger.endLease, 1, 'the last generation is the v1-no-lease one, so the total endLease is its number');

    // A v1 stop may NOT claim a leaseCeiling above 4: store.read() throws.
    const v1BadCeilingId = { ...ledgerIdentity(), generation: 3 };
    const badCeilingStore = createRequestBudgetStore({ identity: v1BadCeilingId, dataDir });
    const badCeilingLines = [
      { v: 1, type: 'admit', requestId: '3-1', generation: 3, reservation: 10, deadlineAt: at + limits.deadlineMs, limits, at: at + 2 },
      { v: 1, type: 'complete', requestId: '3-1', generation: 3, at: at + 3, status: 200, stop: 'end_turn', outputTokens: 3, completedToolCalls: 0, visibleTextBytes: 0, streamIntegrity: 'complete', durationMs: 1, outputCapSource: null },
      { v: 1, type: 'stop', generation: 3, kind: 'provider_request_budget', unit: 'request', limit: 10, used: 10, lease: 2, leaseCeiling: 6, unknownUsageRequests: 0, at: at + 4 },
    ];
    fs.writeFileSync(badCeilingStore.filePath, badCeilingLines.map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });
    await assert.rejects(() => createRequestBudgetStore({ identity: v1BadCeilingId, dataDir }).read(), /invalid record/);
    const badCeilingBudget = await createDurableBudget({ identity: v1BadCeilingId, policy: limits, store: createRequestBudgetStore({ identity: v1BadCeilingId, dataDir }), setTimer: () => null });
    assert.equal(badCeilingBudget.snapshot().terminalCode, 'worker_budget_storage_error', 'a v1 stop with ceiling 6 fails closed');
  });

  it('the snapshot reports the task fields alongside the generation counters', () => {
    const id = ledgerIdentity();
    const snapPolicy = { ...policy, maxProviderRequests: 20, maxOutputTokensTotal: 100000 };
    const budget = createRequestBudget({ identity: id, policy: snapPolicy, carry: { priorRequests: 7, priorOutputTokens: 1000, startLease: 2, leaseCeiling: 6 } });
    assert.equal(budget.snapshot().lease, 2, 'the generation starts at the carried lease');
    assert.equal(budget.snapshot().leaseCeiling, 6);
    const admission = budget.admit({ ...id, endpoint: 'generation', requestedMaxOutput: 1000 });
    budget.complete(admission.requestId, { status: 200, stop: 'end_turn', usage: { output_tokens: 50 } });
    const snap = budget.snapshot();
    assert.deepEqual({ requestCount: snap.requestCount, knownOutputTokens: snap.knownOutputTokens }, { requestCount: 1, knownOutputTokens: 50 });
    assert.deepEqual({ priorRequests: snap.priorRequests, priorOutputTokens: snap.priorOutputTokens, taskRequests: snap.taskRequests, taskOutputTokens: snap.taskOutputTokens },
      { priorRequests: 7, priorOutputTokens: 1000, taskRequests: 8, taskOutputTokens: 1050 });
    // With no carry the snapshot equals today's behavior: zeros and lease 1.
    const plain = createRequestBudget({ identity: id, policy });
    assert.deepEqual({ priorRequests: plain.snapshot().priorRequests, priorOutputTokens: plain.snapshot().priorOutputTokens,
      taskRequests: plain.snapshot().taskRequests, taskOutputTokens: plain.snapshot().taskOutputTokens, lease: plain.snapshot().lease, leaseCeiling: plain.snapshot().leaseCeiling },
      { priorRequests: 0, priorOutputTokens: 0, taskRequests: 0, taskOutputTokens: 0, lease: 1, leaseCeiling: 8 });
  });

  it('workerTokenAdminBody forwards the carry (omitting it when absent) and a minted token\'s budget reflects it', async (t) => {
    const carry = { priorRequests: 11, priorOutputTokens: 222, startLease: 1, leaseCeiling: 5 };
    const body = proxySupervisor._internals.workerTokenAdminBody({ ctmSessionId: LEDGER_SESSION_ID, aliases: [identity.routeId], ttlMs: 60000, carry });
    assert.deepEqual(body.carry, carry);
    const without = proxySupervisor._internals.workerTokenAdminBody({ ctmSessionId: LEDGER_SESSION_ID, aliases: [identity.routeId], ttlMs: 60000 });
    assert.equal('carry' in without, false, 'an absent carry is omitted from the admin body');
    // tokens.mintWorkerToken passes the carry into the budget: a worker whose task already
    // spent 11 of 324 requests may admit only 313 more of this generation.
    workerTokens.resetTokens();
    t.after(() => workerTokens.resetTokens());
    const token = await workerTokens.mintWorkerToken({ ctmSessionId: LEDGER_SESSION_ID, aliases: [identity.routeId], ttlMs: 60000,
      ...ledgerIdentity(), harness: 'claude-code', policyRevision: 'exec-profile-v1', policy: { ...policy, maxProviderRequests: 324, maxOutputTokensTotal: 10_000_000, maxOutputTokensPerRequest: 1000 }, carry });
    const admission = await workerTokens.admitRequest(token, { ...ledgerIdentity(), endpoint: 'generation', requestedMaxOutput: 1000 });
    assert.equal(admission.accepted, true);
    const snap = workerTokens.budgetSnapshot(token);
    assert.deepEqual({ priorRequests: snap.priorRequests, priorOutputTokens: snap.priorOutputTokens, taskRequests: snap.taskRequests, leaseCeiling: snap.leaseCeiling },
      { priorRequests: 11, priorOutputTokens: 222, taskRequests: 12, leaseCeiling: 5 });
    // An invalid carry makes the mint throw (the admin handler maps it to a 400-class response).
    await assert.rejects(() => workerTokens.mintWorkerToken({ ctmSessionId: LEDGER_SESSION_ID, aliases: [identity.routeId], ttlMs: 60000,
      ...ledgerIdentity(), harness: 'claude-code', policy, carry: { priorRequests: -1 } }), TypeError);
    // The current durable writer journals v4 admits with carry fields (v4 = v3 + the timing
    // envelope), then a replay with the same carry.
    const dataDir = ledgerDir(t);
    const previous = process.env.CTM_DATA_DIR;
    process.env.CTM_DATA_DIR = dataDir;
    t.after(() => { if (previous === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = previous; });
    const durableToken = await workerTokens.mintWorkerToken({ ctmSessionId: LEDGER_SESSION_ID, aliases: [identity.routeId], ttlMs: 60000,
      ...ledgerIdentity(2), generation: 2, harness: 'claude-code', policyRevision: 'exec-profile-v1', policy, carry: { priorRequests: 3, startLease: 2, leaseCeiling: 5 } });
    const durableAdmission = await workerTokens.admitRequest(durableToken, { ...ledgerIdentity(2), generation: 2, endpoint: 'generation', requestedMaxOutput: 1000 });
    assert.equal(durableAdmission.accepted, true);
    const journaled = journalOf(createRequestBudgetStore({ identity: ledgerIdentity(2), dataDir })).find((r) => r.type === 'admit');
    assert.equal(journaled.v, 4, 'the writer stamps the v4 journal version');
    assert.deepEqual({ priorRequests: journaled.limits.priorRequests, startLease: journaled.limits.startLease, leaseCeiling: journaled.limits.leaseCeiling },
      { priorRequests: 3, startLease: 2, leaseCeiling: 5 });
    // A v2 writer journal remains readable and reconstructs its carry/budget state.
    const legacyV2Identity = ledgerIdentity(4);
    const legacyV2Store = createRequestBudgetStore({ identity: legacyV2Identity, dataDir: ledgerDir(t) });
    fs.mkdirSync(path.dirname(legacyV2Store.filePath), { recursive: true, mode: 0o700 });
    fs.chmodSync(path.dirname(legacyV2Store.filePath), 0o700);
    const legacyAt = Date.now();
    const legacyCarry = { priorRequests: 6, priorOutputTokens: 90, startLease: 2, leaseCeiling: 5 };
    const legacyLimits = { ...journaled.limits, ...legacyCarry };
    const legacyV2Lines = [
      { v: 2, type: 'admit', requestId: '4-1', generation: 4, reservation: 1000,
        deadlineAt: legacyAt + legacyLimits.deadlineMs * legacyCarry.startLease, limits: legacyLimits, at: legacyAt },
      { v: 2, type: 'complete', requestId: '4-1', generation: 4, at: legacyAt + 1, status: 200, stop: 'end_turn',
        outputTokens: 5, completedToolCalls: 0, visibleTextBytes: 1, streamIntegrity: 'complete', durationMs: 1, outputCapSource: null },
    ];
    fs.writeFileSync(legacyV2Store.filePath, legacyV2Lines.map((record) => JSON.stringify(record)).join('\n') + '\n', { mode: 0o600 });
    const legacyV2Records = await legacyV2Store.read();
    assert.deepEqual(legacyV2Records.map((record) => record.v), [2, 2], 'the v2 reader remains compatible');
    assert.deepEqual(carryFromLimits(legacyV2Records[0].limits), legacyCarry);
    const legacyBudget = createRequestBudget({ identity: legacyV2Identity, policy, records: legacyV2Records, carry: legacyCarry, setTimer: () => null });
    assert.deepEqual({ priorRequests: legacyBudget.snapshot().priorRequests, priorOutputTokens: legacyBudget.snapshot().priorOutputTokens,
      taskRequests: legacyBudget.snapshot().taskRequests, taskOutputTokens: legacyBudget.snapshot().taskOutputTokens,
      lease: legacyBudget.snapshot().lease, leaseCeiling: legacyBudget.snapshot().leaseCeiling },
    { priorRequests: 6, priorOutputTokens: 90, taskRequests: 7, taskOutputTokens: 95, lease: 2, leaseCeiling: 5 });
    // budgetSnapshotForWorker recovers the carry from the first admit's limits.
    const recovered = await workerTokens.budgetSnapshotForWorker(LEDGER_SESSION_ID, 2);
    assert.equal(recovered.priorRequests, 3);
    assert.equal(recovered.lease, 2);
    assert.equal(recovered.leaseCeiling, 5);
  });
}

module.exports = { registerWorkerBudgetAwakeClockCases, registerWorkerBudgetTaskLedgerCases };
