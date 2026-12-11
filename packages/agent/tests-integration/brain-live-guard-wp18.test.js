'use strict';

// Widens the live-brain guard's TRIGGER so a plain `npm test` /
// `node --test` process is caught too, not just a DEV_CTM_PORT dev server.
// These tests exercise `_isProtectedDevContext()` directly (no `initDb()` —
// per project rule, tests never call the real brain's `initDb()` bare) and,
// for the end-to-end throw/refuse behaviour, spawn a throwaway subprocess
// against a temp HOME so nothing here ever touches a real brain DB.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const brainPath = path.resolve(__dirname, '..', 'brain.js');
const brain = require(brainPath);
const { isLinkedWorktreeCheckout } = require('@memda/shared/linked-worktree');

function withEnv(overrides, fn) {
  const saved = {};
  for (const key of Object.keys(overrides)) saved[key] = process.env[key];
  const savedArgv = process.argv;
  const savedExecArgv = process.execArgv;
  try {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return fn();
  } finally {
    for (const key of Object.keys(overrides)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    process.argv = savedArgv;
    process.execArgv = savedExecArgv;
  }
}

test('_isProtectedDevContext: NODE_ENV=test triggers with no DEV_CTM_PORT', () => {
  withEnv({ DEV_CTM_PORT: undefined, CTM_ALLOW_PRIMARY_DB: undefined, NODE_ENV: 'test', npm_lifecycle_event: undefined }, () => {
    assert.equal(brain.__testing._isProtectedDevContext(), 'NODE_ENV=test');
  });
});

test('_isProtectedDevContext: npm_lifecycle_event starting with "test" triggers', () => {
  withEnv({ DEV_CTM_PORT: undefined, CTM_ALLOW_PRIMARY_DB: undefined, NODE_ENV: undefined, npm_lifecycle_event: 'test' }, () => {
    assert.equal(brain.__testing._isProtectedDevContext(), 'npm_lifecycle_event');
  });
  withEnv({ DEV_CTM_PORT: undefined, CTM_ALLOW_PRIMARY_DB: undefined, NODE_ENV: undefined, npm_lifecycle_event: 'test:unit' }, () => {
    assert.equal(brain.__testing._isProtectedDevContext(), 'npm_lifecycle_event');
  });
});

test('_isProtectedDevContext: --test in argv/execArgv triggers', () => {
  withEnv({ DEV_CTM_PORT: undefined, CTM_ALLOW_PRIMARY_DB: undefined, NODE_ENV: undefined, npm_lifecycle_event: undefined }, () => {
    process.argv = [process.argv[0], 'script.js', '--test'];
    process.execArgv = [];
    assert.equal(brain.__testing._isProtectedDevContext(), 'node --test');
  });
});

test('_isProtectedDevContext: existing DEV_CTM_PORT trigger is unchanged', () => {
  withEnv({ DEV_CTM_PORT: '4999', CTM_ALLOW_PRIMARY_DB: undefined, NODE_ENV: undefined, npm_lifecycle_event: undefined }, () => {
    assert.equal(brain.__testing._isProtectedDevContext(), 'DEV_CTM_PORT');
  });
});

test('_isProtectedDevContext: CTM_ALLOW_PRIMARY_DB=1 escape hatch overrides every trigger', () => {
  withEnv({
    DEV_CTM_PORT: '4999',
    NODE_ENV: 'test',
    npm_lifecycle_event: 'test',
    CTM_ALLOW_PRIMARY_DB: '1',
  }, () => {
    process.argv = [process.argv[0], 'script.js', '--test'];
    assert.equal(brain.__testing._isProtectedDevContext(), null);
  });
});

test('_isProtectedDevContext: no trigger fires outside any dev/test signal', () => {
  withEnv({ DEV_CTM_PORT: undefined, CTM_ALLOW_PRIMARY_DB: undefined, NODE_ENV: 'production', npm_lifecycle_event: 'start' }, () => {
    process.argv = [process.argv[0], 'script.js'];
    process.execArgv = [];
    // Run from a linked git worktree (the commit gate's staged tree, a feature worktree), the worktree trigger
    // still fires: branch code never opens the primary brain.
    const expected = isLinkedWorktreeCheckout(path.dirname(brainPath)) ? 'linked git worktree (unmerged branch code)' : null;
    assert.equal(brain.__testing._isProtectedDevContext(), expected);
  });
});

test('_isProtectedDevContext: a linked git worktree triggers with no dev/test env signal, after the specific triggers', () => {
  if (!isLinkedWorktreeCheckout(path.dirname(brainPath))) return; // a plain clone has no worktree signal to prove
  withEnv({ DEV_CTM_PORT: undefined, CTM_ALLOW_PRIMARY_DB: undefined, NODE_ENV: 'production', npm_lifecycle_event: 'start' }, () => {
    process.argv = [process.argv[0], 'script.js'];
    process.execArgv = [];
    assert.equal(brain.__testing._isProtectedDevContext(), 'linked git worktree (unmerged branch code)');
  });
  withEnv({ DEV_CTM_PORT: undefined, CTM_ALLOW_PRIMARY_DB: undefined, NODE_ENV: 'test', npm_lifecycle_event: undefined }, () => {
    assert.equal(brain.__testing._isProtectedDevContext(), 'NODE_ENV=test');
  });
});

// --- End-to-end throw behaviour, each in an isolated subprocess ---

function runChildInit(dbPath, home, extraEnv) {
  return spawnSync(process.execPath, ['-e', `
    const brain = require(${JSON.stringify(brainPath)});
    brain.initDb(${JSON.stringify(dbPath)});
    brain.closeDb();
    console.log('INIT_OK');
  `], {
    env: {
      ...process.env,
      HOME: home,
      DEV_CTM_PORT: undefined,
      NODE_ENV: undefined,
      npm_lifecycle_event: undefined,
      CTM_ALLOW_PRIMARY_DB: undefined,
      MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM: '1',
      ...extraEnv,
    },
    encoding: 'utf8',
  });
}

test('NODE_ENV=test + primary path (~/.memda/live-data) throws MEMDA_PRIMARY_DB_REFUSED_IN_DEV naming the reason', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-live-guard-nodeenv-'));
  const primaryDb = path.join(home, '.memda', 'live-data', 'memda-brain.db');
  try {
    const child = runChildInit(primaryDb, home, { NODE_ENV: 'test' });
    const output = `${child.stdout}\n${child.stderr}`;
    assert.notEqual(child.status, 0);
    assert.match(output, /MEMDA_PRIMARY_DB_REFUSED_IN_DEV/);
    assert.match(output, /NODE_ENV=test/);
    assert.equal(fs.existsSync(path.dirname(primaryDb)), false, 'guard runs before creating primary directories');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('node --test + primary path throws, naming "node --test"', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-live-guard-nodetest-'));
  const primaryDb = path.join(home, '.memda', 'data', 'memda-brain.db');
  const scriptFile = path.join(home, 'probe.test.js');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(scriptFile, `
    const test = require('node:test');
    const brain = require(${JSON.stringify(brainPath)});
    test('probe', () => { brain.initDb(${JSON.stringify(primaryDb)}); brain.closeDb(); });
  `);
  try {
    // --test-isolation=none: with the default 'process' isolation, node
    // internally re-execs each test file in a child that has already
    // consumed the literal `--test` flag (execArgv shows only its expansions
    // like --test-isolation=process, --test-force-exit, etc.), so the flag
    // itself is never visible to application code. Under isolation=none,
    // node keeps running in the single process it was launched with, and
    // `--test` stays literally in execArgv where our guard can see it.
    const child = spawnSync(process.execPath, ['--test', '--test-isolation=none', '--test-force-exit', scriptFile], {
      env: {
        ...process.env,
        HOME: home,
        DEV_CTM_PORT: undefined,
        NODE_ENV: undefined,
        npm_lifecycle_event: undefined,
        CTM_ALLOW_PRIMARY_DB: undefined,
        MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM: '1',
        // Unset so this nested `node --test` isn't mistaken for a recursive
        // invocation of the OUTER test runner that is executing *this* file.
        NODE_TEST_CONTEXT: undefined,
      },
      encoding: 'utf8',
    });
    const output = `${child.stdout}\n${child.stderr}`;
    assert.match(output, /MEMDA_PRIMARY_DB_REFUSED_IN_DEV/);
    assert.match(output, /node --test/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('npm_lifecycle_event=test + primary path throws, naming "npm_lifecycle_event"', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-live-guard-lifecycle-'));
  const primaryDb = path.join(home, '.memda', 'data', 'memda-brain.db');
  try {
    const child = runChildInit(primaryDb, home, { npm_lifecycle_event: 'test' });
    const output = `${child.stdout}\n${child.stderr}`;
    assert.notEqual(child.status, 0);
    assert.match(output, /MEMDA_PRIMARY_DB_REFUSED_IN_DEV/);
    assert.match(output, /npm_lifecycle_event/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('CTM_ALLOW_PRIMARY_DB=1 still permits a primary path under NODE_ENV=test', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-live-guard-allow-'));
  const primaryDb = path.join(home, '.memda', 'live-data', 'memda-brain.db');
  try {
    const child = runChildInit(primaryDb, home, { NODE_ENV: 'test', CTM_ALLOW_PRIMARY_DB: '1' });
    assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`);
    assert.match(child.stdout, /INIT_OK/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a non-primary path is unaffected under every trigger mode', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-live-guard-nonprimary-'));
  const nonPrimaryDb = path.join(home, 'elsewhere', 'memda-brain.db');
  try {
    for (const extraEnv of [
      { NODE_ENV: 'test' },
      { npm_lifecycle_event: 'test' },
      { DEV_CTM_PORT: '4999' },
    ]) {
      const child = runChildInit(nonPrimaryDb, home, extraEnv);
      assert.equal(child.status, 0, `mode=${JSON.stringify(extraEnv)}: ${child.stdout}\n${child.stderr}`);
      assert.match(child.stdout, /INIT_OK/);
      fs.rmSync(nonPrimaryDb, { force: true });
      fs.rmSync(`${nonPrimaryDb}-wal`, { force: true });
      fs.rmSync(`${nonPrimaryDb}-shm`, { force: true });
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// --- No fallback / no warn-and-continue, proven two ways ---

test('(grep): the guard throws unconditionally — nothing in brain.js catches MEMDA_PRIMARY_DB_REFUSED_IN_DEV', () => {
  const source = fs.readFileSync(brainPath, 'utf8');

  const start = source.indexOf('function _assertDevBrainDbPathIsNotPrimary');
  assert.notEqual(start, -1, 'guard function not found');
  const end = source.indexOf('\nfunction ', start + 10);
  const body = source.slice(start, end === -1 ? undefined : end);
  assert.match(body, /throw error;/, 'guard must still throw');
  // The ONE legitimate try/catch in this function is the pre-existing,
  // unrelated realpath resolution for a possible live-data symlink — it is
  // explicitly commented `/* expected: ... */` and sits entirely BEFORE the
  // throw. Assert the throw itself is not preceded by (i.e. nested inside)
  // that or any other try block: everything after the last `try {` up to
  // the throw must contain the closing `}` of that try/catch first.
  const throwIdx = body.indexOf('throw error;');
  const lastTryIdx = body.lastIndexOf('try {', throwIdx);
  const catchCloseIdx = body.indexOf('}', body.indexOf('catch', lastTryIdx));
  assert.ok(
    lastTryIdx === -1 || catchCloseIdx < throwIdx,
    'the throw must not be nested inside a try/catch (that would let a catch swallow the refusal and fall back)',
  );

  // Neither call site (initDb, initReadonlyDb) may wrap the guard call in a
  // try/catch — it must run BEFORE any try block in that function, so a
  // refusal propagates straight out uncaught, not into a warn-and-continue.
  for (const fnName of ['initDb', 'initReadonlyDb']) {
    const fnStart = source.indexOf(`function ${fnName}(`);
    assert.notEqual(fnStart, -1, `${fnName} not found`);
    const fnEnd = source.indexOf('\nfunction ', fnStart + 10);
    const fnBody = source.slice(fnStart, fnEnd === -1 ? undefined : fnEnd);
    const callIdx = fnBody.indexOf('_assertDevBrainDbPathIsNotPrimary(dbPath);');
    assert.notEqual(callIdx, -1, `${fnName} does not call the guard`);
    const tryIdx = fnBody.indexOf('try {');
    assert.ok(
      tryIdx === -1 || callIdx < tryIdx,
      `${fnName} must call the guard BEFORE any try block, so a refusal is never caught and retried/fallen-back`,
    );
  }
});

test('(behavioural): a refused init leaves no DB file anywhere and does not print a warn-and-continue message', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-live-guard-nofallback-'));
  const primaryDb = path.join(home, '.memda', 'live-data', 'memda-brain.db');
  try {
    const child = runChildInit(primaryDb, home, { NODE_ENV: 'test' });
    assert.notEqual(child.status, 0);
    assert.doesNotMatch(child.stdout, /INIT_OK/, 'refusal must not proceed to open any DB, primary or fallback');
    // No stray sqlite file was created anywhere under the fake HOME (e.g. a
    // silently-retargeted temp DB) as a side effect of the refused init.
    const found = [];
    (function walk(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.db$/.test(entry.name)) found.push(full);
      }
    })(home);
    assert.deepEqual(found, [], 'refused init must not fall back to opening any DB file');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
