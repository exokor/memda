'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  ForegroundContract,
  validateExemptions,
  getForegroundContract,
  resetForegroundContractForTests,
} = require('../lib/foreground-contract');

function withRestoredEnv(keys, fn) {
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  try {
    return fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetForegroundContractForTests();
  }
}

describe('foreground main-thread contract', () => {
  it('reports measured synchronous work with sanitized metadata', () => {
    const contract = new ForegroundContract({ mode: 'report' });
    const result = contract.runForeground('api.status.private@example.com', () => (
      contract.runSync('sync_io', 'config.read./Users/example-private-user/config', () => 42)
    ));

    assert.equal(result, 42);
    const snapshot = contract.snapshot();
    assert.equal(snapshot.violations.length, 1);
    assert.equal(snapshot.violations[0].kind, 'sync_io');
    assert.ok(!JSON.stringify(snapshot).includes('private@example.com'));
    assert.ok(!JSON.stringify(snapshot).includes('/Users/example-private-user'));
  });

  it('throws on unledgered work and permits a complete unexpired exemption', () => {
    const exemption = {
      id: 'MEMDA-FG-001',
      file: 'api-memda.js',
      function: 'status',
      capability: 'sync_db',
      owner: 'memda-runtime',
      reason: 'Temporary migration fixture',
      max_duration_ms: 10,
      telemetry: 'api.status.fixture',
      expires: '2099-01-01',
    };
    const contract = new ForegroundContract({ mode: 'throw', exemptions: [exemption] });

    let error = null;
    assert.throws(() => contract.runForeground('api.status', () => (
      contract.runSync('sync_db', 'status.unledgered', () => 1)
    )), (caught) => {
      error = caught;
      return caught?.code === 'MEMDA_FOREGROUND_CONTRACT';
    });
    assert.equal(error.operation, 'status.unledgered');
    const rejected = contract.snapshot();
    assert.equal(rejected.violation_recorded, 1);
    assert.equal(rejected.violations[0].failed, true);
    assert.equal(rejected.last_violation.name, 'status.unledgered');

    assert.equal(contract.runForeground('api.status', () => (
      contract.runSync('sync_db', 'status.ledgered', () => 7, { exemptionId: exemption.id })
    )), 7);
  });

  it('rejects incomplete and expired ledger entries', () => {
    const errors = validateExemptions([{
      id: 'bad', owner: '', reason: '', expires: '2020-01-01', max_duration_ms: 0,
    }], { nowMs: Date.parse('2026-07-21T00:00:00.000Z') });
    assert.ok(errors.some((error) => error.includes('owner')));
    assert.ok(errors.some((error) => error.includes('reason')));
    assert.ok(errors.some((error) => error.includes('expired')));
    assert.ok(errors.some((error) => error.includes('max_duration_ms')));
  });

  it('wraps statement execution as foreground sync DB evidence', () => {
    const contract = new ForegroundContract({ mode: 'report' });
    const database = {
      prepare(sql) {
        return {
          get(value) { return { sql, value }; },
          all() { return []; },
          run() { return { changes: 1 }; },
        };
      },
    };
    const wrapped = contract.wrapDatabase(database, { name: 'brain' });
    const result = contract.runForeground('api.test', () => wrapped.prepare('SELECT 1').get(5));

    assert.equal(result.value, 5);
    assert.equal(contract.snapshot().violations[0].kind, 'sync_db');
  });

  it('intercepts real synchronous filesystem and process APIs in foreground work', () => {
    const contract = new ForegroundContract({ mode: 'throw' });
    const fakeFs = { readFileSync: fs.readFileSync };
    const fakeChildProcess = { execFileSync: require('node:child_process').execFileSync };
    contract.installSyncTripwires({ fsModule: fakeFs, childProcessModule: fakeChildProcess });

    assert.throws(() => contract.runForeground('api.file', () => (
      fakeFs.readFileSync(path.join(os.tmpdir(), 'missing'))
    )), { code: 'MEMDA_FOREGROUND_CONTRACT' });
    assert.throws(() => contract.runForeground('api.process', () => (
      fakeChildProcess.execFileSync(process.execPath, ['--version'])
    )), { code: 'MEMDA_FOREGROUND_CONTRACT' });
  });

  it('wraps transaction execution while preserving transaction variants', () => {
    const contract = new ForegroundContract({ mode: 'report' });
    const transaction = (value) => value + 1;
    transaction.immediate = (value) => value + 2;
    const wrapped = contract.wrapDatabase({ transaction: () => transaction }, { name: 'brain' });
    const run = wrapped.transaction(() => {});

    assert.equal(contract.runForeground('api.tx', () => run(3)), 4);
    assert.equal(contract.runForeground('api.tx', () => run.immediate(3)), 5);
    assert.equal(contract.snapshot().violations.length, 2);
  });

  it('resolves the default mode: report when unset, throw in tests or when explicitly requested', () => {
    withRestoredEnv(['MEMDA_MAIN_CONTRACT', 'MEMDA_PROCESS_ROLE', 'NODE_ENV'], () => {
      delete process.env.MEMDA_MAIN_CONTRACT;
      delete process.env.MEMDA_PROCESS_ROLE;
      delete process.env.NODE_ENV;
      resetForegroundContractForTests();
      assert.equal(getForegroundContract().mode, 'report');

      resetForegroundContractForTests();
      process.env.MEMDA_MAIN_CONTRACT = 'throw';
      assert.equal(getForegroundContract().mode, 'throw');

      delete process.env.MEMDA_MAIN_CONTRACT;
      process.env.NODE_ENV = 'test';
      resetForegroundContractForTests();
      assert.equal(getForegroundContract().mode, 'throw');

      process.env.NODE_ENV = 'production';
      resetForegroundContractForTests();
      assert.equal(getForegroundContract().mode, 'report');
    });
  });

  it('drops an expired exemption and records one warning without preventing startup', () => {
    const expiredLedger = [{
      id: 'EXPIRED-TEST-1',
      file: 'lib/foreground-contract.js',
      function: 'test fixture',
      capability: 'sync_io',
      owner: 'memda-runtime',
      reason: 'fixture entry deliberately past its expiry',
      max_duration_ms: 10,
      telemetry: 'test.fixture',
      expires: '2020-01-01T00:00:00.000Z',
    }];

    const originalWarn = console.warn;
    const warnings = [];
    console.warn = (...args) => { warnings.push(args.join(' ')); };
    let contract;
    try {
      contract = new ForegroundContract({ mode: 'report', exemptions: expiredLedger });
    } finally {
      console.warn = originalWarn;
    }

    assert.equal(contract.mode, 'report');
    const snapshot = contract.snapshot();
    assert.equal(snapshot.exemption_count, 0);
    assert.ok(snapshot.ledger_error && snapshot.ledger_error.includes('expired'));
    assert.equal(snapshot.violation_recorded, 1);
    assert.equal(snapshot.violations[0].kind, 'ledger');
    assert.ok(warnings.some((line) => line.includes('exemption ledger invalid/expired') && line.includes('report')));

    assert.doesNotThrow(
      () => new ForegroundContract({ mode: 'report', exemptions: expiredLedger, strictLedger: true })
    );
  });

  it('throws for a malformed exemption only in test mode', () => {
    withRestoredEnv(['NODE_ENV'], () => {
      process.env.NODE_ENV = 'test';
      assert.throws(
        () => new ForegroundContract({ exemptions: [{ id: 'missing-fields' }] }),
        { code: 'MEMDA_FOREGROUND_LEDGER_INVALID' },
      );

      process.env.NODE_ENV = 'production';
      const originalWarn = console.warn;
      console.warn = () => {};
      try {
        const contract = new ForegroundContract({
          mode: 'report',
          exemptions: [{ id: 'missing-fields' }],
        });
        assert.equal(contract.snapshot().exemption_count, 0);
        assert.match(contract.snapshot().ledger_error, /is required/);
      } finally {
        console.warn = originalWarn;
      }
    });
  });

  it('leaves fs.realpathSync and its native resolver outside the application tripwire', () => {
    const contract = new ForegroundContract({ mode: 'report' });
    const realRealpathSync = fs.realpathSync;
    const fakeFs = { realpathSync: realRealpathSync };
    contract.installSyncTripwires({ fsModule: fakeFs, childProcessModule: {} });

    assert.equal(fakeFs.realpathSync, realRealpathSync);
    assert.equal(typeof fakeFs.realpathSync.native, 'function');
    assert.equal(fakeFs.realpathSync.native, realRealpathSync.native);
    assert.ok(!fakeFs.realpathSync.native.__memdaForegroundTripwire);

    // Calling .native must resolve the real path directly, never re-entering the wrapper.
    assert.equal(fakeFs.realpathSync.native(__filename), realRealpathSync.native(__filename));
  });

  it('in report mode, a tripwired sync op does not throw and increments the violation record', () => {
    const contract = new ForegroundContract({ mode: 'report' });
    const fakeFs = { readFileSync: fs.readFileSync };
    contract.installSyncTripwires({ fsModule: fakeFs, childProcessModule: {} });

    const before = contract.snapshot().violation_recorded;
    let content;
    assert.doesNotThrow(() => {
      content = contract.runForeground('api.file', () => fakeFs.readFileSync(__filename, 'utf8'));
    });
    assert.ok(content.length > 0);
    const after = contract.snapshot();
    assert.equal(after.violation_recorded, before + 1);
    assert.equal(after.violations[after.violations.length - 1].failed, false);
  });

  it('detaches long-running work from a foreground request scope', () => {
    const contract = new ForegroundContract({ mode: 'throw' });
    const foreground = contract.runForeground('api.coding.turn', () => (
      contract.runDetached(() => contract.isForeground())
    ));

    assert.equal(foreground, false);
    assert.equal(contract.isForeground(), false);
  });

  it('attributes the last operation by actual overlap with the caller window, not a fixed 15s guess', () => {
    const contract = new ForegroundContract({ mode: 'report' });
    const now = Date.now();

    // Scenario A: op ran [now-500, now-450] (50ms), caller's real measurement
    // window is the last 1000ms — the op genuinely overlaps it.
    contract._lastOperation = {
      kind: 'sync_db', name: 'recent.query', foreground: 'api.test',
      started_at: new Date(now - 500).toISOString(),
      ended_at: new Date(now - 450).toISOString(),
      duration_ms: 50, exemption_id: null, over_budget: false, failed: false,
    };
    const overlapping = contract.snapshot({ windowMs: 1000 });
    assert.ok(overlapping.last_operation, 'op that truly overlaps the window must be attributed');
    assert.equal(overlapping.last_operation.name, 'recent.query');
    assert.ok(overlapping.last_operation.overlap_ms > 0);

    // Scenario B: op ran [now-20000, now-14000] — it ended 14s ago, which the
    // OLD fixed-15s "ended recently" check would have wrongly attributed
    // (14000 <= 15000). The caller's ACTUAL measurement window is only the
    // last 1000ms, which the op's real interval never touches — must not
    // attribute.
    contract._lastOperation = {
      kind: 'sync_db', name: 'stale.query', foreground: 'api.test',
      started_at: new Date(now - 20000).toISOString(),
      ended_at: new Date(now - 14000).toISOString(),
      duration_ms: 6000, exemption_id: null, over_budget: false, failed: false,
    };
    const disjoint = contract.snapshot({ windowMs: 1000 });
    assert.equal(disjoint.last_operation, null, 'op with no real overlap must not be attributed even though it ended <15s ago');
  });

  it('respects an explicit windowMs: 0 rather than silently falling back to recentMs/15000', () => {
    const contract = new ForegroundContract({ mode: 'report' });
    const now = Date.now();
    // Op still active right up to `now` — with a genuine 0-width window
    // ([now, now]) it barely overlaps (endedAtMs === windowStartMs ===
    // windowEndMs, i.e. zero-width intersection), so it must NOT attribute.
    contract._lastOperation = {
      kind: 'sync_db', name: 'zero-window-query', foreground: 'api.test',
      started_at: new Date(now - 500).toISOString(),
      ended_at: new Date(now - 100).toISOString(),
      duration_ms: 400, exemption_id: null, over_budget: false, failed: false,
    };
    // Passing recentMs alongside windowMs:0 proves windowMs wins (recentMs
    // would otherwise attribute, since 100 <= 15000).
    const result = contract.snapshot({ windowMs: 0, recentMs: 15000 });
    assert.equal(result.last_operation, null, 'an explicit windowMs:0 must be respected, not overridden by recentMs/15000');
  });

  it('allows a cold CommonJS module load in throw mode because resolver IO is not tripwired', () => {
    const contract = new ForegroundContract({ mode: 'throw' });
    const realRealpathSync = fs.realpathSync;
    const fakeFs = { realpathSync: realRealpathSync };
    contract.installSyncTripwires({ fsModule: fakeFs, childProcessModule: {} });

    const fixture = path.join(os.tmpdir(), `memda-foreground-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(fixture, 'module.exports = 17;\n');
    try {
      assert.equal(contract.runForeground('api.cold-require', () => require(fixture)), 17);
    } finally {
      delete require.cache[fixture];
      fs.unlinkSync(fixture);
    }
  });
});
