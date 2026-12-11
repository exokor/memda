// @test-inputs: ../lib/read-pool-op-registry.js ../lib/read-pool-extension-ops.js ../workers/read-pool-worker.js ../lib/owner-evidence-rows.js ../lib/remote-relay-store.js
'use strict';

// The READ-POOL OP CENSUS.
//
// The read-only routed proxy (`_readonlyRoutedDb`) was taught to refuse DDL/DML with a typed
// `CTM_READONLY_HANDLE` (lib/read-pool-worker/parts/02-parse-json.js `_MUTATING_SQL_RE`). That turned
// every read path that (wrongly) ran an `ensure…Schema` into a hard throw — the owner-evidence read was
// the one that broke the grant flow, but it is unlikely to be the only one. This test runs
// EVERY op the read pool declares, once each, against the REAL read-only proxy over a fresh, fully
// migrated task-manager.db, and FAILS naming any op whose handler reaches the proxy with DDL/DML
// (`CTM_READONLY_HANDLE`). An op that throws anything ELSE (a missing payload field, an empty table, a
// closed code) is not a casualty of that change and is reported as "exercised, no DDL" — only a
// read-only-handle refusal is a failure.
//
// The test lists every op it checked and requires zero CTM_READONLY_HANDLE. If a future
// ensure-on-read is added to any read-pool op, this test names it in the failure message.
//
// Tier: unit. The dispatcher is real (`_runOp`), the proxy is real, the DB is a fresh migrated temp
// file (tests/helpers/temp-db.js). No port, no timer, no real transcript.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const os = require('node:os');
const path = require('node:path');

// Require the split ENTRY first: it populates the shared `state` singleton and caches every part, so a
// direct require of the dispatcher part afterwards resolves to that same cached part (the entry owns the
// composition; the part owns `_runOp`).
const worker = require('../workers/read-pool-worker');
// eslint-disable-next-line global-require
const { _runOp } = require('../workers/read-pool-worker/parts/04-run-op');
const { READ_POOL_OPS } = require('../lib/read-pool-op-registry');
const { EXTENSION_OPS } = require('../lib/read-pool-extension-ops');
const { withClonedDb } = require('./helpers/temp-db');

const SESSION = 'sess-op-census';
// A guard against a read op that BLOCKS (the census must terminate), not a performance budget: an op that
// needs >30 s on an empty migrated temp DB is a hang, never a slow disk. 30 s is deliberately far above
// any real read, so a loaded machine (this file shares host slots with the rest of the suite) cannot make
// it flaky — a 5 s bound did exactly that.
const RUN_TIMEOUT_MS = 30000;

/**
 * The payload every op gets: a real `dbPath` (the fresh migrated file) plus the handful of ids/lists
 * that appear across the switch, so an op gets as far as its own read path before it needs a field we
 * did not guess. Values are deliberately empty/one-row — this test is about DDL on the read path, not
 * about data. Per-op overrides below fill the few ops with an unusual input shape.
 */
function basePayload(dbPath) {
  const now = Date.now();
  return {
    dbPath,
    sessionId: SESSION, ctmSessionId: SESSION, sessionIds: [SESSION],
    agentSessionId: SESSION, canonicalSessionId: SESSION,
    ids: [], names: [], files: [], paths: [], rows: [], items: [], sessions: [],
    limit: 1, maxRows: 1, offset: 0, cursor: null,
    query: '', kind: 'row', mode: 'basic', action: 'read', format: 'json',
    now, nowMs: now, since: new Date(now - 3600_000).toISOString(),
    sinceMs: now - 3600_000,
    cwd: process.cwd(), root: process.cwd(), homeDir: os.homedir(),
  };
}

/** The ops whose inputs are not covered by basePayload (mostly the extension ops' own payload shapes). */
const OP_PAYLOAD_OVERRIDES = {
  readOwnerEvidence: { deviceId: '', sinceMs: Date.now() - 3600_000, nowMs: Date.now() },
  reconSessionCounts: { sessionIds: [SESSION] },
  trustedRootFacts: { reals: [] },
  readMemoryInjections: { kind: 'row', limit: 1 },
  hasTerminalDraftRequestCancellation: { sessionId: SESSION, requestId: 'req-census' },
  readLatestCompactionEvent: { ctmSessionId: SESSION },
};

/** Run one op, bounded. Returns `{ error }` — `error.code` is the closed code when it threw. */
async function runOnce(op, payload) {
  let timer = null;
  try {
    await Promise.race([
      Promise.resolve().then(() => _runOp(op, payload, null)),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error(`op ${op} exceeded ${RUN_TIMEOUT_MS}ms`), { code: 'CENSUS_TIMEOUT' })), RUN_TIMEOUT_MS);
      }),
    ]);
    return { error: null };
  } catch (error) {
    return { error };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

test('no read-pool op reaches the readonly proxy with DDL (CTM_READONLY_HANDLE)', async () => {
  const declared = Object.keys(READ_POOL_OPS);
  assert.ok(declared.length > 0, 'the registry declares read-pool ops');
  // Every extension op is one of the declared ops (tests/read-pool-op-handler-table.test.js pins the
  // reverse); exercising `declared` therefore covers the extension module too.
  for (const op of Object.keys(EXTENSION_OPS)) {
    assert.ok(declared.includes(op), `${op} (extension op) is declared in the registry`);
  }

  const offenders = [];
  const unexercised = []; // timed out — reported distinctly, never silently counted as a pass
  const codes = new Map();

  // `withClonedDb(fn)` calls `fn(dbModuleHandle, dir)`; the read pool opens the file by PATH, so derive
  // the migrated task-manager.db path from the scratch dir (cloneDb's default file name).
  await withClonedDb(async (_db, dir) => {
    const dbPath = path.join(dir, 'task-manager.db');
    try {
      for (const op of declared) {
        worker._resetReadonlyDbForTests();
        const payload = { ...basePayload(dbPath), ...(OP_PAYLOAD_OVERRIDES[op] || {}) };
        const { error } = await runOnce(op, payload);
        if (!error) continue;
        const code = error.code || error.name || 'ERROR';
        codes.set(code, (codes.get(code) || 0) + 1);
        if (code === 'CTM_READONLY_HANDLE') offenders.push(`${op}: ${error.message}`);
        if (code === 'CENSUS_TIMEOUT') unexercised.push(op);
      }
    } finally {
      worker._resetReadonlyDbForTests();
    }
  });

  const summary = `checked ${declared.length} ops (${[...codes.entries()].map(([c, n]) => `${c}=${n}`).join(', ') || 'all returned'})`;
  assert.deepEqual(
    offenders, [],
    `these read-pool ops ran DDL/DML on the read-only handle and must be fixed to use an ensure-free read path `
    + `(getSubmissionTextReadonly is the template) — ${summary}\n${offenders.join('\n')}`,
  );
  assert.deepEqual(unexercised, [], `these ops did not finish within ${RUN_TIMEOUT_MS}ms and were not exercised — ${summary}\n${unexercised.join('\n')}`);
});
