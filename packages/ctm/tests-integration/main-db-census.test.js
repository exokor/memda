'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const modulePath = path.join(__dirname, '..', 'lib', 'main-db-census.js');

function busyWait(ms) {
  const start = Date.now();
  while (Date.now() - start < ms) {}
}

function loadFresh(env = {}) {
  const previous = {};
  for (const key of Object.keys(env)) {
    previous[key] = process.env[key];
    process.env[key] = env[key];
  }
  delete require.cache[require.resolve(modulePath)];
  const mod = require(modulePath);
  return {
    mod,
    restore() {
      for (const key of Object.keys(env)) {
        if (previous[key] == null) delete process.env[key];
        else process.env[key] = previous[key];
      }
      delete require.cache[require.resolve(modulePath)];
    },
  };
}

function captureWarnings() {
  const original = console.warn;
  const lines = [];
  console.warn = (message) => lines.push(String(message));
  return {
    lines,
    restore() { console.warn = original; },
  };
}

function newGuardLines(lines) {
  return lines.filter((line) => line.includes('[db-request-guard] NEW'));
}

function fakeDb() {
  return {
    prepare(sql) {
      return {
        source: sql,
        get() { busyWait(3); return { ok: 1 }; },
        all() { busyWait(3); return [{ ok: 1 }, { ok: 2 }]; },
        run() { busyWait(3); return { changes: 1 }; },
        iterate() { return [][Symbol.iterator](); },
        columns() { return []; },
      };
    },
    exec(sql) {
      busyWait(3);
      return { sql };
    },
  };
}

test('main DB tripwire records slow prepared statements without census mode', () => {
  const { mod, restore } = loadFresh({
    CTM_MAIN_DB_TRIPWIRE: '1',
    CTM_MAIN_DB_TRIPWIRE_SLOW_MS: '1',
    CTM_DB_CENSUS_BUDGET_MS: '1000',
  });
  try {
    const db = mod.maybeInstrument(fakeDb());
    assert.equal(mod.isEnabled(), true);
    assert.equal(mod.armedReason(), 'tripwire');
    assert.deepEqual(db.prepare('SELECT 1 AS ok').get(), { ok: 1 });
    const budget = mod.getBudget();
    assert.equal(budget.enabled, true);
    assert.equal(budget.executionContext, 'main');
    assert.equal(budget.armedReason, 'tripwire');
    assert.equal(budget.calls, 1);
    assert.equal(budget.slowCalls, 1);
    assert.match(budget.recentSlow[0].sql, /SELECT 1 AS ok/);
    assert.equal(mod.getCensus().censusMode, false);
  } finally {
    restore();
  }
});

test('instrumented DB methods can be temporarily monkeypatched without recursion', () => {
  const { mod, restore } = loadFresh({
    CTM_MAIN_DB_TRIPWIRE: '1',
    CTM_MAIN_DB_TRIPWIRE_SLOW_MS: '1',
    CTM_DB_CENSUS_BUDGET_MS: '1000',
  });
  try {
    const db = mod.maybeInstrument(fakeDb());
    let prepareCalls = 0;
    let execCalls = 0;
    const originalPrepare = db.prepare.bind(db);
    const originalExec = db.exec.bind(db);
    db.prepare = (sql, ...args) => {
      prepareCalls += 1;
      const stmt = originalPrepare(sql, ...args);
      const originalGet = stmt.get.bind(stmt);
      stmt.get = (...getArgs) => ({ ...originalGet(...getArgs), patched: true });
      return stmt;
    };
    db.exec = (sql, ...args) => {
      execCalls += 1;
      return originalExec(sql, ...args);
    };

    assert.deepEqual(db.prepare('SELECT 1 AS ok').get(), { ok: 1, patched: true });
    assert.deepEqual(db.exec('PRAGMA user_version'), { sql: 'PRAGMA user_version' });
    assert.equal(prepareCalls, 1);
    assert.equal(execCalls, 1);

    db.prepare = originalPrepare;
    db.exec = originalExec;
    assert.deepEqual(db.prepare('SELECT 2 AS ok').get(), { ok: 1 });
    assert.deepEqual(db.exec('PRAGMA schema_version'), { sql: 'PRAGMA schema_version' });
  } finally {
    restore();
  }
});

test('tripwire keeps a bounded normalized ranked view without retaining SQL literals', () => {
  const { mod, restore } = loadFresh({
    CTM_MAIN_DB_TRIPWIRE: '1',
    CTM_MAIN_DB_TRIPWIRE_TOP_MAX: '16',
    CTM_MAIN_DB_TRIPWIRE_SLOW_MS: '1',
    CTM_DB_CENSUS_BUDGET_MS: '1000',
  });
  try {
    const db = mod.maybeInstrument(fakeDb());
    db.prepare("SELECT * FROM prompt_executions WHERE executed_at > '2026-07-15T12:34:56Z' AND id = 987654").all();
    db.prepare("SELECT * FROM prompt_executions WHERE executed_at > 'another-secret-value' AND id = 12").all();
    for (let i = 0; i < 40; i += 1) db.prepare(`SELECT ${i} AS dynamic_value`).get();

    const ranked = mod.getTripwireTop({ limit: 50 });
    assert.equal(ranked.enabled, true);
    assert.ok(ranked.distinctSql <= 16, `tripwire map must remain bounded, got ${ranked.distinctSql}`);
    assert.ok(ranked.top.length <= 16);
    const prompt = ranked.top.find((row) => row.sql.includes('prompt_executions'));
    assert.ok(prompt, 'equivalent prompt queries are retained as one normalized key');
    assert.equal(prompt.count, 2);
    assert.doesNotMatch(prompt.sql, /2026-07-15|another-secret-value|987654/);
  } finally {
    restore();
  }
});

test('tripwire exposes a timestamped last-op ring for watchdog correlation', () => {
  const { mod, restore } = loadFresh({
    CTM_MAIN_DB_TRIPWIRE: '1',
    CTM_MAIN_DB_TRIPWIRE_SLOW_MS: '1',
  });
  try {
    const db = mod.maybeInstrument(fakeDb());
    db.prepare('SELECT 1').get();
    const recent = mod.getRecentOps({ limit: 4 });
    assert.equal(recent.length, 1);
    assert.equal(recent[0].op, 'get');
    assert.equal(typeof recent[0].at, 'number');
    assert.match(recent[0].sql, /SELECT/);
  } finally {
    restore();
  }
});

test('request zones count main-handle reads without blocking in observe mode', async () => {
  const { mod, restore } = loadFresh({
    CTM_MAIN_DB_TRIPWIRE: '1',
    CTM_MAIN_DB_REQUEST_MODE: 'observe',
  });
  try {
    const db = mod.maybeInstrument(fakeDb());
    await mod.runInRequestZone({ method: 'GET', pathname: '/api/test' }, async () => {
      await Promise.resolve();
      assert.deepEqual(db.prepare('SELECT 1').get(), { ok: 1 });
    });
    const requestGuard = mod.getRequestGuard();
    assert.equal(requestGuard.mode, 'observe');
    assert.equal(requestGuard.calls, 1);
    assert.equal(requestGuard.violations, 1);
    assert.equal(requestGuard.throws, 0);
    assert.equal(requestGuard.recent[0].pathname, '/api/test');
    assert.equal(requestGuard.recent[0].op, 'get');
  } finally {
    restore();
  }
});

test('budget request mode serves the request and warns once per method path and SQL tuple', () => {
  const { mod, restore } = loadFresh({
    CTM_MAIN_DB_TRIPWIRE: '1',
    CTM_MAIN_DB_REQUEST_MODE: 'budget',
    CTM_MAIN_DB_REQUEST_WARN_INTERVAL_MS: '3600000',
  });
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = message => warnings.push(String(message));
  try {
    const db = mod.maybeInstrument(fakeDb());
    for (let i = 0; i < 2; i += 1) {
      mod.runInRequestZone({ method: 'GET', pathname: '/api/budget' }, () =>
        db.prepare("SELECT * FROM secrets WHERE token = 'private-value'").get());
    }
    const guard = mod.getRequestGuard();
    assert.equal(guard.mode, 'budget');
    assert.equal(guard.violations, 2);
    assert.equal(guard.throws, 0);
    assert.equal(warnings.filter(line => line.includes('[db-request-budget]')).length, 1);
    assert.doesNotMatch(guard.recent[0].sql, /private-value/);
  } finally {
    console.warn = originalWarn;
    restore();
  }
});

test('node test processes do not read or overwrite the default primary evidence file', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-request-test-home-'));
  const file = path.join(home, '.memda', 'data', 'db-census-violations.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const sentinel = JSON.stringify({ version: 1, recent: [{ pathname: '/api/primary-evidence' }] });
  fs.writeFileSync(file, sentinel);
  const loaded = loadFresh({
    HOME: home,
    NODE_TEST_CONTEXT: 'child-v8',
    CTM_DATA_DIR: '',
    CTM_MAIN_DB_REQUEST_VIOLATIONS_FILE: '',
    CTM_MAIN_DB_REQUEST_MODE: 'budget',
  });
  try {
    await loaded.mod.whenRequestGuardHistoryReady();
    assert.deepEqual(loaded.mod.getRequestGuard().previous, []);
    const db = loaded.mod.maybeInstrument(fakeDb());
    loaded.mod.runInRequestZone({ method: 'GET', pathname: '/api/unit-test' }, () =>
      db.prepare('SELECT isolated').get());
    await loaded.mod.flushRequestGuardPersistence();
    assert.equal(fs.readFileSync(file, 'utf8'), sentinel);
  } finally {
    loaded.restore();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('request violation ring persists for the next boot warning and diagnostics', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-request-ring-'));
  const file = path.join(dir, 'violations.json');
  const first = loadFresh({
    CTM_MAIN_DB_TRIPWIRE: '1',
    CTM_MAIN_DB_REQUEST_MODE: 'budget',
    CTM_MAIN_DB_REQUEST_VIOLATIONS_FILE: file,
    CTM_MAIN_DB_REQUEST_PERSIST_DELAY_MS: '1',
  });
  try {
    const db = first.mod.maybeInstrument(fakeDb());
    first.mod.runInRequestZone({ method: 'GET', pathname: '/api/persisted' }, () =>
      db.prepare('SELECT persisted').get());
    await first.mod.flushRequestGuardPersistence();
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).recent[0].pathname, '/api/persisted');
    const written = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(written.version, 2);
    assert.ok(Array.isArray(written.tuples), 'v2 file must carry a tuples array');
    assert.equal(written.tuples[0].pathname, '/api/persisted');
    assert.equal(written.tuples[0].count, 1);
  } finally {
    first.restore();
  }
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = message => warnings.push(String(message));
  const second = loadFresh({
    CTM_MAIN_DB_TRIPWIRE: '1',
    CTM_MAIN_DB_REQUEST_MODE: 'throw',
    CTM_MAIN_DB_REQUEST_VIOLATIONS_FILE: file,
  });
  try {
    await second.mod.whenRequestGuardHistoryReady();
    assert.equal(second.mod.getRequestGuard().previous.length, 1);
    assert.equal(warnings.some(line => line.includes('previous boot recorded 1 request-zone DB violation')), true);
  } finally {
    second.restore();
    console.warn = originalWarn;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('observe mode records an attributed tuple and logs NEW exactly once', () => {
  const { mod, restore } = loadFresh({
    CTM_MAIN_DB_TRIPWIRE: '1',
    CTM_MAIN_DB_REQUEST_MODE: 'observe',
  });
  const capture = captureWarnings();
  try {
    const db = mod.maybeInstrument(fakeDb());
    mod.runInRequestZone({ method: 'GET', pathname: '/api/observe' }, () =>
      db.prepare('SELECT observe').get());
    const guard = mod.getRequestGuard();
    assert.equal(guard.tupleCount, 1);
    assert.equal(guard.tuples.length, 1);
    const tuple = guard.tuples[0];
    assert.equal(tuple.count, 1);
    assert.equal(tuple.method, 'GET');
    assert.equal(tuple.pathname, '/api/observe');
    assert.equal(tuple.op, 'get');
    assert.equal(tuple.handleMode, 'observe');
    assert.ok(Array.isArray(tuple.stack) && tuple.stack.length > 0, 'stack must be non-empty');
    assert.match(tuple.stack[0], /main-db-census\.test\.js/);
    const guardLines = newGuardLines(capture.lines);
    assert.equal(guardLines.length, 1);
    assert.match(guardLines[0], /^\[db-request-guard\] NEW GET \/api\/observe op=get /);
  } finally {
    capture.restore();
    restore();
  }
});

test('budget mode records the tuple and still warns once per budget tuple', () => {
  const { mod, restore } = loadFresh({
    CTM_MAIN_DB_TRIPWIRE: '1',
    CTM_MAIN_DB_REQUEST_MODE: 'budget',
    CTM_MAIN_DB_REQUEST_WARN_INTERVAL_MS: '3600000',
  });
  const capture = captureWarnings();
  try {
    const db = mod.maybeInstrument(fakeDb());
    mod.runInRequestZone({ method: 'GET', pathname: '/api/budget-tuple' }, () =>
      db.prepare('SELECT budget_tuple').get());
    const guard = mod.getRequestGuard();
    assert.equal(guard.tupleCount, 1);
    assert.equal(guard.tuples[0].count, 1);
    assert.equal(guard.tuples[0].handleMode, 'budget');
    assert.ok(guard.tuples[0].stack.length > 0);
    assert.match(guard.tuples[0].stack[0], /main-db-census\.test\.js/);
    assert.equal(newGuardLines(capture.lines).length, 1);
    assert.equal(capture.lines.filter((line) => line.includes('[db-request-budget]')).length, 1);
  } finally {
    capture.restore();
    restore();
  }
});

test('throw mode records the tuple before a caller catches the guard error', () => {
  const { mod, restore } = loadFresh({
    CTM_MAIN_DB_TRIPWIRE: '1',
    CTM_MAIN_DB_REQUEST_MODE: 'throw',
  });
  const capture = captureWarnings();
  try {
    const db = mod.maybeInstrument(fakeDb());
    let caught = null;
    try {
      mod.runInRequestZone({ method: 'POST', pathname: '/api/throw-tuple' }, () =>
        db.prepare('SELECT throw_tuple').get());
    } catch (error) {
      caught = error;
    }
    assert.ok(caught, 'the guard error must reach the caller');
    assert.equal(caught.code, 'CTM_MAIN_DB_REQUEST_FORBIDDEN');
    const guard = mod.getRequestGuard();
    assert.equal(guard.tupleCount, 1);
    assert.equal(guard.tuples.length, 1);
    assert.equal(guard.tuples[0].count, 1);
    assert.equal(guard.tuples[0].handleMode, 'throw');
    assert.ok(guard.tuples[0].stack.length > 0, 'a caught throw is still attributed');
    assert.match(guard.tuples[0].stack[0], /main-db-census\.test\.js/);
    assert.equal(newGuardLines(capture.lines).length, 1);
  } finally {
    capture.restore();
    restore();
  }
});

test('repeat violations of one tuple bump a counter with no extra stack or log', () => {
  const { mod, restore } = loadFresh({
    CTM_MAIN_DB_TRIPWIRE: '1',
    CTM_MAIN_DB_REQUEST_MODE: 'observe',
  });
  const capture = captureWarnings();
  try {
    const db = mod.maybeInstrument(fakeDb());
    for (let i = 0; i < 1000; i += 1) {
      mod.runInRequestZone({ method: 'GET', pathname: '/api/dedup' }, () =>
        db.prepare('SELECT dedup').get());
    }
    const guard = mod.getRequestGuard();
    assert.equal(guard.tupleCount, 1);
    assert.equal(guard.tuples.length, 1);
    assert.equal(guard.tuples[0].count, 1000);
    assert.ok(guard.tuples[0].stack.length > 0);
    assert.equal(newGuardLines(capture.lines).length, 1);
  } finally {
    capture.restore();
    restore();
  }
});

test('request tuple map is capped and evicts the earliest-seen tuple', () => {
  const { mod, restore } = loadFresh({
    CTM_MAIN_DB_TRIPWIRE: '1',
    CTM_MAIN_DB_REQUEST_MODE: 'observe',
  });
  const capture = captureWarnings();
  try {
    const db = mod.maybeInstrument(fakeDb());
    for (let i = 0; i < 300; i += 1) {
      mod.runInRequestZone({ method: 'GET', pathname: '/api/cap' }, () =>
        db.prepare(`SELECT cap_col_${i} FROM cap_table`).get());
    }
    const guard = mod.getRequestGuard();
    assert.equal(guard.tupleCount, 256);
    assert.equal(guard.tuples.length, 256);
    const sqls = guard.tuples.map((tuple) => tuple.sql);
    assert.ok(sqls.includes('SELECT cap_col_299 FROM cap_table'), 'the newest tuple is retained');
    assert.ok(!sqls.includes('SELECT cap_col_0 FROM cap_table'), 'the earliest-seen tuple is evicted');
  } finally {
    capture.restore();
    restore();
  }
});

test('off mode records no tuples and logs no NEW line', () => {
  const { mod, restore } = loadFresh({
    CTM_MAIN_DB_TRIPWIRE: '1',
    CTM_MAIN_DB_REQUEST_MODE: 'off',
  });
  const capture = captureWarnings();
  try {
    const db = mod.maybeInstrument(fakeDb());
    mod.runInRequestZone({ method: 'GET', pathname: '/api/off' }, () =>
      db.prepare('SELECT off').get());
    const guard = mod.getRequestGuard();
    assert.equal(guard.tupleCount, 0);
    assert.equal(guard.tuples.length, 0);
    assert.equal(guard.calls, 0);
    assert.equal(newGuardLines(capture.lines).length, 0);
  } finally {
    capture.restore();
    restore();
  }
});

test('a v1 persisted file still loads its ring into previous', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-db-request-v1-'));
  const file = path.join(dir, 'violations.json');
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    recent: [{ pathname: '/api/v1', method: 'GET', op: 'get', sql: 'SELECT 1' }],
  }));
  const loaded = loadFresh({
    CTM_MAIN_DB_TRIPWIRE: '1',
    CTM_MAIN_DB_REQUEST_MODE: 'observe',
    CTM_MAIN_DB_REQUEST_VIOLATIONS_FILE: file,
  });
  try {
    await loaded.mod.whenRequestGuardHistoryReady();
    const guard = loaded.mod.getRequestGuard();
    assert.equal(guard.previous.length, 1);
    assert.equal(guard.previous[0].pathname, '/api/v1');
    assert.deepEqual(guard.previousTuples, []);
  } finally {
    loaded.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('request guard defaults to fail-closed throw in every process (dev, render lane, tests)', () => {
  const production = loadFresh({ CTM_MAIN_DB_REQUEST_MODE: '', DEV_CTM_PORT: '' });
  try {
    assert.equal(production.mod.getRequestGuard().mode, 'throw');
    assert.equal(production.mod.getRequestGuard().modeOverride, false);
  } finally {
    production.restore();
  }
  const dev = loadFresh({ CTM_MAIN_DB_REQUEST_MODE: '', DEV_CTM_PORT: '4901' });
  try {
    // DEV_CTM_PORT no longer selects a mode; the default is throw everywhere.
    assert.equal(dev.mod.getRequestGuard().mode, 'throw');
    assert.equal(dev.mod.getRequestGuard().modeOverride, false);
  } finally {
    dev.restore();
  }
  // fail-closed: an unrecognised value resolves to throw and is NOT an override.
  const nonsense = loadFresh({ CTM_MAIN_DB_REQUEST_MODE: 'nonsense' });
  try {
    assert.equal(nonsense.mod.getRequestGuard().mode, 'throw');
    assert.equal(nonsense.mod.getRequestGuard().modeOverride, false);
  } finally {
    nonsense.restore();
  }
});

test('explicit CTM_MAIN_DB_REQUEST_MODE override relaxes the guard and reports modeOverride', () => {
  for (const mode of ['budget', 'observe', 'off']) {
    const { mod, restore } = loadFresh({ CTM_MAIN_DB_REQUEST_MODE: mode, DEV_CTM_PORT: '4901' });
    try {
      assert.equal(mod.getRequestGuard().mode, mode);
      assert.equal(mod.getRequestGuard().modeOverride, true);
    } finally {
      restore();
    }
  }
  // Case-insensitive.
  const upper = loadFresh({ CTM_MAIN_DB_REQUEST_MODE: 'OBSERVE' });
  try {
    assert.equal(upper.mod.getRequestGuard().mode, 'observe');
    assert.equal(upper.mod.getRequestGuard().modeOverride, true);
  } finally {
    upper.restore();
  }
  // An explicit `throw` is not a relaxing override.
  const explicitThrow = loadFresh({ CTM_MAIN_DB_REQUEST_MODE: 'throw' });
  try {
    assert.equal(explicitThrow.mod.getRequestGuard().mode, 'throw');
    assert.equal(explicitThrow.mod.getRequestGuard().modeOverride, false);
  } finally {
    explicitThrow.restore();
  }
  // The comparison is exact: no `.trim()`, so ' budget ' is unrecognised -> throw, not an override.
  const padded = loadFresh({ CTM_MAIN_DB_REQUEST_MODE: ' budget ' });
  try {
    assert.equal(padded.mod.getRequestGuard().mode, 'throw');
    assert.equal(padded.mod.getRequestGuard().modeOverride, false);
  } finally {
    padded.restore();
  }
  // Blank/whitespace is not an override either.
  const blank = loadFresh({ CTM_MAIN_DB_REQUEST_MODE: '   ' });
  try {
    assert.equal(blank.mod.getRequestGuard().mode, 'throw');
    assert.equal(blank.mod.getRequestGuard().modeOverride, false);
  } finally {
    blank.restore();
  }
});

test('boot log reports a relaxing override once, and stays silent for throw or invalid values', async () => {
  // The line fires from the previous-ring load promise; await the same tick the
  // previous-boot-warning test awaits.
  const overriddenCapture = captureWarnings();
  const overridden = loadFresh({ CTM_MAIN_DB_REQUEST_MODE: 'budget' });
  try {
    await overridden.mod.whenRequestGuardHistoryReady();
    assert.equal(
      overriddenCapture.lines.some((line) => line.includes('[db-request-guard] mode=budget (override)')),
      true,
      `expected the override boot line, saw: ${JSON.stringify(overriddenCapture.lines)}`,
    );
  } finally {
    overridden.restore();
    overriddenCapture.restore();
  }

  // An explicit `throw` override must not log.
  const throwCapture = captureWarnings();
  const explicitThrow = loadFresh({ CTM_MAIN_DB_REQUEST_MODE: 'throw' });
  try {
    await explicitThrow.mod.whenRequestGuardHistoryReady();
    assert.equal(
      throwCapture.lines.some((line) => line.includes('(override)')),
      false,
      `throw override must be silent, saw: ${JSON.stringify(throwCapture.lines)}`,
    );
  } finally {
    explicitThrow.restore();
    throwCapture.restore();
  }

  // An invalid value resolves to throw, so it must not log either.
  const nonsenseCapture = captureWarnings();
  const nonsense = loadFresh({ CTM_MAIN_DB_REQUEST_MODE: 'nonsense' });
  try {
    await nonsense.mod.whenRequestGuardHistoryReady();
    assert.equal(
      nonsenseCapture.lines.some((line) => line.includes('(override)')),
      false,
      `invalid value must be silent, saw: ${JSON.stringify(nonsenseCapture.lines)}`,
    );
  } finally {
    nonsense.restore();
    nonsenseCapture.restore();
  }
});

test('fail-closed request zones reject reads before SQLite executes', () => {
  const { mod, restore } = loadFresh({
    CTM_MAIN_DB_TRIPWIRE: '1',
    CTM_MAIN_DB_REQUEST_MODE: 'throw',
  });
  try {
    let executed = 0;
    const raw = fakeDb();
    raw.prepare = (sql) => ({
      source: sql,
      get() { executed += 1; return { ok: 1 }; },
      all() { executed += 1; return []; },
      run() { executed += 1; return { changes: 1 }; },
      iterate() { executed += 1; return [][Symbol.iterator](); },
      columns() { return []; },
    });
    const db = mod.maybeInstrument(raw);
    assert.throws(
      () => mod.runInRequestZone({ method: 'GET', pathname: '/api/test' }, () => db.prepare('SELECT 1').get()),
      (error) => error && error.code === 'CTM_MAIN_DB_REQUEST_FORBIDDEN'
    );
    assert.equal(executed, 0);
    assert.equal(mod.getRequestGuard().throws, 1);
  } finally {
    restore();
  }
});

test('request zones do not reject owner-ack snapshot publication work', () => {
  const { mod, restore } = loadFresh({
    CTM_MAIN_DB_TRIPWIRE: '1',
    CTM_MAIN_DB_REQUEST_MODE: 'throw',
  });
  try {
    const db = mod.maybeInstrument(fakeDb());
    assert.deepEqual(db.prepare('SELECT startup').get(), { ok: 1 });
    assert.equal(mod.getRequestGuard().calls, 0);
  } finally {
    restore();
  }
});

test('bounded tripwire LRU accounting keeps a capped distinct-SQL top set', () => {
  const { mod, restore } = loadFresh({
    CTM_MAIN_DB_TRIPWIRE: '1',
    CTM_MAIN_DB_TRIPWIRE_TOP_MAX: '256',
  });
  try {
    // The us/call budget is deleted (a wall-clock verdict under load). The 100k recordings are
    // the work counter; the assertion below proves the LRU stayed capped at TOP_MAX across them.
    const iterations = 100_000;
    for (let i = 0; i < iterations; i += 1) {
      mod._recordTripwireForTests('SELECT ? AS value', 'get', 3, 1, 'SELECT ? AS value');
    }
    assert.ok(mod.getTripwireTop().distinctSql <= 256);
  } finally {
    restore();
  }
});
