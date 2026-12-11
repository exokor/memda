'use strict';

// The brain-owner worker's own RW handle notices when the
// schema moved UNDER it mid-life — a second process migrated the db while this
// one kept writing in the old shape (the schema-version skew this test guards
// against). Forks the REAL owner worker (see brain-owner-worker-client.test.js's
// REAL_WORKER_PATH pattern) on a temp DB; after boot, a second raw connection
// bumps PRAGMA user_version past the worker's own boot version; the next owner
// write must reject with BRAIN_SCHEMA_AHEAD, record exactly one
// 'brain-schema-moved' incident line, and send exactly one 'schema-moved'
// control message — a second write after that must not send a second message.
//
// The scenario runs under BOTH IPC transports the
// client supports — 'process' (child_process.fork, where process.send is the
// real primitive) and 'worker' (worker_threads.Worker, where process.send is
// undefined inside the thread and a bare `process.send` call in brain.js used
// to silently drop the notification). brain.js now routes the notice through
// the owner worker's own port abstraction instead of raw process.send; running
// the identical scenario under both transports is what proves that.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { BrainOwnerWorkerClient } = require('../lib/brain-owner-worker-client');
const { waitFor } = require('../../../tools/wait-for');

const REAL_WORKER_PATH = path.resolve(__dirname, '..', 'workers', 'brain-owner-worker.js');

function readIncidentLines(dataDir) {
  const dir = path.join(dataDir, 'perf-incidents');
  if (!fs.existsSync(dir)) return [];
  const lines = [];
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.jsonl')) continue;
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try { lines.push(JSON.parse(line)); } catch { /* expected: a partially-flushed final line under concurrent writer teardown — ignored for this count */ }
    }
  }
  return lines;
}

async function runSchemaMovedScenario(t, transport) {
  const Database = require('better-sqlite3');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-schema-moved-'));
  const dbPath = path.join(dir, 'brain.db');

  const schemaMovedMessages = [];
  const client = new BrainOwnerWorkerClient({
    dbPath,
    workerPath: REAL_WORKER_PATH,
    transport, // exercised under both 'process' (fork) and 'worker' (worker_threads)
    logger: { log() {}, warn() {}, error() {} },
  });
  // The client's own onSchemaMoved hook is the daemon-side contract point
  // (agent.js wires the same hook to its exempt self-restart exit) — assert
  // through it rather than sniffing the raw IPC frame off the child/worker.
  client.onSchemaMoved = (info) => schemaMovedMessages.push(info);

  t.after(async () => {
    await client.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await client.start();

  // Baseline write succeeds and establishes the worker's own boot schema version.
  await client.setKv('t3-baseline', '1');

  // A second connection migrates the schema under the running worker — bump
  // PRAGMA user_version past whatever the worker booted at, simulating another
  // process applying a real migration mid-life.
  const rogue = new Database(dbPath);
  const bootVersion = rogue.pragma('user_version', { simple: true });
  const movedVersion = bootVersion + 1;
  rogue.pragma(`user_version = ${movedVersion}`);
  rogue.close();

  // The next owner write must reject with BRAIN_SCHEMA_AHEAD.
  await assert.rejects(
    () => client.setKv('t3-after-move', '1'),
    (err) => {
      assert.equal(err.code, 'BRAIN_SCHEMA_AHEAD');
      return true;
    },
  );

  const gotOneMessage = await waitFor(() => schemaMovedMessages.length >= 1, { label: 'schema-moved control message' });
  assert.equal(gotOneMessage, true, 'expected exactly one schema-moved control message');
  assert.equal(schemaMovedMessages.length, 1);
  assert.equal(schemaMovedMessages[0].bootVersion, bootVersion);
  assert.equal(schemaMovedMessages[0].nowVersion, movedVersion);

  let incidentsAfterFirst = [];
  await waitFor(() => {
    incidentsAfterFirst = readIncidentLines(dir).filter((e) => e.type === 'brain-schema-moved' || e.kind === 'brain-schema-moved');
    return incidentsAfterFirst.length >= 1;
  }, { label: 'brain-schema-moved incident line' });
  assert.equal(incidentsAfterFirst.length, 1, 'expected exactly one brain-schema-moved incident line');

  // A second write, still on the moved schema, rejects again but must NOT send
  // a second control message (already notified for this nowVersion) and must
  // not record a second incident line. The causal barrier: the worker sends the
  // notice (brain.js _assertSchemaUnchanged) before it answers this request over
  // the same ordered IPC port, so observing the rejection proves any second
  // notice has already landed — no real delay is needed to assert its absence.
  await assert.rejects(
    () => client.setKv('t3-after-move-2', '1'),
    (err) => {
      assert.equal(err.code, 'BRAIN_SCHEMA_AHEAD');
      return true;
    },
  );
  assert.equal(schemaMovedMessages.length, 1, 'a second write on the same moved version must not send a second schema-moved message');
  const incidentsAfterSecond = readIncidentLines(dir).filter((e) => e.type === 'brain-schema-moved' || e.kind === 'brain-schema-moved');
  assert.equal(incidentsAfterSecond.length, 1, 'a second write on the same moved version must not record a second incident line');
}

for (const transport of ['process', 'worker']) {
  test(`owner write rejects with BRAIN_SCHEMA_AHEAD once the schema moves under it, one incident + one control message (${transport} transport)`, async (t) => {
    await runSchemaMovedScenario(t, transport);
  });
}
