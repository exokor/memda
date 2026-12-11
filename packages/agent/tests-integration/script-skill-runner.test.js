'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  buildSkillArgs,
  buildSkillConfig,
  resolveSkillEntry,
  runScriptSkill,
} = require('../skills/script-skill-runner');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'memda-script-skill-'));
}

// A bridged script-skill
// child writes through the runner-hosted owner handler; an unbridged one has no bridge.
// The child body lives in a temp dir and talks to this repo's real modules via
// MEMDA_SRC_DIR (the runner sets it), so it exercises the production seam, not a stub.
const CHILD_BODY = `
const path = require('node:path');
const srcDir = process.env.MEMDA_SRC_DIR;
const brain = require(path.join(srcDir, 'brain.js'));
const owner = require(path.join(srcDir, 'lib', 'parent-brain-owner-client.js'));
(async () => {
  brain.ensureDb(); // The child keeps a read-only brain
  const out = { ownerAvailable: owner.isAvailable(), directWriteError: null, ownerResult: null };
  try {
    brain.insertMemory({ source: 'file', source_id: 'direct-1', memory_type: 'document', content: 'direct', timestamp: '2026-12-01T00:00:00.000Z' });
    out.directWriteError = 'NO_THROW';
  } catch (err) {
    out.directWriteError = err.code || err.name;
  }
  if (out.ownerAvailable) {
    out.ownerResult = await owner.insertMemoryBatch([{
      source: 'email', source_id: 'owner-1', memory_type: 'email',
      content: 'through the owner', timestamp: '2026-12-01T00:00:00.000Z',
    }]);
  }
  console.log('CHILD_REPORT ' + JSON.stringify(out));
})().catch((err) => { console.error('CHILD_ERR ' + ((err && err.stack) || err)); process.exit(3); });
`;

function childReport(output) {
  const line = String(output).split('\n').find((l) => l.startsWith('CHILD_REPORT '));
  assert.ok(line, `child printed no report; output was: ${output}`);
  return JSON.parse(line.slice('CHILD_REPORT '.length));
}


test('runScriptSkill executes node entry without shell interpolation', async () => {
  const dir = tmpDir();
  try {
    const entry = path.join(dir, 'run.js');
    fs.writeFileSync(entry, `
const cfg = JSON.parse(process.env.MEMDA_SKILL_CONFIG || '{}');
console.log(JSON.stringify({ args: process.argv.slice(2), cfg, marker: 'ok' }));
`, 'utf8');
    const output = await runScriptSkill({
      name: 'demo',
      execution: 'script',
      dir,
      entry: 'run.js',
      args: ['one; echo injected'],
      config: { mode: { default: 'fast' } },
    }, {
      skill_config: JSON.stringify({ extra: true }),
    });
    const parsed = JSON.parse(output);
    assert.deepEqual(parsed.args, ['one; echo injected']);
    assert.deepEqual(parsed.cfg, { mode: 'fast', extra: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runScriptSkill gives the subprocess a bounded brain write-lock timeout (not 0ms fail-fast)', async () => {
  const dir = tmpDir();
  const prev = process.env.MEMDA_SQLITE_WRITE_LOCK_TIMEOUT_MS;
  delete process.env.MEMDA_SQLITE_WRITE_LOCK_TIMEOUT_MS; // simulate the daemon's default (unset → 0)
  try {
    const entry = path.join(dir, 'run.js');
    fs.writeFileSync(entry, `
console.log(JSON.stringify({ lockTimeout: process.env.MEMDA_SQLITE_WRITE_LOCK_TIMEOUT_MS }));
`, 'utf8');
    // Default: a script skill subprocess waits up to 5s for the brain lock instead of
    // aborting the instant the daemon holds it (the cause of a bundled Slack skill's
    // "Exit code 1" under lock contention).
    const out = JSON.parse(await runScriptSkill({ name: 'demo', execution: 'script', dir, entry: 'run.js' }, {}));
    assert.equal(out.lockTimeout, '5000');

    // A caller-provided value still wins (env override is honored).
    const out2 = JSON.parse(await runScriptSkill(
      { name: 'demo', execution: 'script', dir, entry: 'run.js' },
      {},
      { env: { MEMDA_SQLITE_WRITE_LOCK_TIMEOUT_MS: '1234' } },
    ));
    assert.equal(out2.lockTimeout, '1234');
  } finally {
    if (prev === undefined) delete process.env.MEMDA_SQLITE_WRITE_LOCK_TIMEOUT_MS;
    else process.env.MEMDA_SQLITE_WRITE_LOCK_TIMEOUT_MS = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runScriptSkill does not fail when checkpoint callback is best-effort and rejects', async () => {
  const dir = tmpDir();
  try {
    const entry = path.join(dir, 'run.js');
    fs.writeFileSync(entry, `
console.log('CHECKPOINT:step-1');
console.log('done');
`, 'utf8');
    const logs = [];
    const output = await runScriptSkill(
      { name: 'demo', execution: 'script', dir, entry: 'run.js' },
      {},
      {
        log: line => logs.push(line),
        onCheckpoint: async () => {
          const err = new Error('transient lock busy');
          err.code = 'SQLITE_WRITE_LOCK_BUSY';
          throw err;
        },
      },
    );
    assert.match(output, /done/);
    assert.ok(logs.some(line => line.includes('[checkpoint skipped] transient lock busy')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runScriptSkill does not fail when checkpoint callback throws synchronously', async () => {
  const dir = tmpDir();
  try {
    const entry = path.join(dir, 'run.js');
    fs.writeFileSync(entry, `
console.log('CHECKPOINT:step-1');
console.log('done');
`, 'utf8');
    const logs = [];
    const output = await runScriptSkill(
      { name: 'demo', execution: 'script', dir, entry: 'run.js' },
      {},
      {
        log: line => logs.push(line),
        onCheckpoint: () => {
          throw new Error('sync checkpoint failure');
        },
      },
    );
    assert.match(output, /done/);
    assert.ok(logs.some(line => line.includes('[checkpoint skipped] sync checkpoint failure')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveSkillEntry rejects paths outside Memda', () => {
  const dir = tmpDir();
  try {
    assert.throws(() => resolveSkillEntry({
      name: 'bad',
      execution: 'script',
      dir,
      entry: '../outside.js',
    }), /escapes skill and Memda directories/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveSkillEntry allows shared scripts inside Memda', () => {
  // Repointed: the old fixture named a retired Slack
  // skill and the scripts/slack-channel-history.js it shared; this pins the same
  // behavior against the live slack-backfill skill instead.
  const skillDir = path.join(__dirname, '..', 'skills', '_bundled', 'slack-backfill');
  assert.equal(
    resolveSkillEntry({
      name: 'slack-backfill',
      execution: 'script',
      dir: skillDir,
      entry: '../../../scripts/slack-backfill.js',
    }),
    path.join(__dirname, '..', 'scripts', 'slack-backfill.js'),
  );
});

test('buildSkillConfig and buildSkillArgs preserve task overrides', () => {
  const skill = {
    name: 'slack-backfill',
    args: ['base'],
    config: {
      mode: { default: 'weekly' },
      limit: { default: 10 },
    },
  };
  const config = buildSkillConfig(skill, { skill_config: { mode: 'monthly', month: '2026-04' } });
  assert.deepEqual(config, { mode: 'monthly', limit: 10, month: '2026-04' });
  assert.deepEqual(buildSkillArgs(skill, config), ['base', 'monthly', '2026-04']);
});

test('buildSkillConfig ignores malformed task config strings', () => {
  const config = buildSkillConfig({
    name: 'demo',
    config: { mode: { default: 'safe' } },
  }, {
    skill_config: '{not-json',
  });
  assert.deepEqual(config, { mode: 'safe' });
});

test('a bridged script-skill child writes through the owner handler the runner hosts', async () => {
  const dir = tmpDir();
  const dataDir = tmpDir();
  const brain = require('../brain');
  const { cloneDb } = require('../tests/helpers/temp-brain-db');
  let db;
  try {
    // A real pre-migrated brain the child opens read-only (exactly the daemon/child split).
    db = cloneDb(dataDir, { brainModule: brain, name: 'memda-brain.db' });

    const entry = path.join(dir, 'run.js');
    fs.writeFileSync(entry, CHILD_BODY, 'utf8');

    const seen = [];
    const ownerRequestHandler = async (request) => {
      seen.push(request);
      if (request.op !== 'insertMemoryBatch') throw new Error(`unexpected owner op: ${request.op}`);
      // Stand in for the daemon: it owns the brain and performs the write.
      return (request.payload.memories || []).map((mem) => brain.insertMemory(mem));
    };

    const output = await runScriptSkill(
      { name: 'bridged-demo', execution: 'script', dir, entry: 'run.js' },
      {},
      { ownerRequestHandler, env: { MEMDA_DATA_DIR: dataDir } },
    );

    const report = childReport(output);
    // The child saw the bridge, the hosted handler received the write, and the row landed.
    assert.equal(report.ownerAvailable, true, 'the child must see the owner bridge');
    assert.equal(seen.length, 1, 'exactly one owner request crossed the channel');
    assert.equal(seen[0].op, 'insertMemoryBatch');
    assert.equal(seen[0].payload.memories[0].source_id, 'owner-1');
    assert.ok(report.ownerResult && report.ownerResult[0] && report.ownerResult[0].id, 'the child got the owner reply');
    const row = brain.getDb().prepare("SELECT source FROM memories WHERE source_id = 'owner-1'").get();
    assert.ok(row, 'the owner write landed in the brain');
    assert.equal(row.source, 'email');

    // A DIRECT write in that same child still fails SQLITE_READONLY — the bridge is
    // the write path; the read-only open is not relaxed.
    assert.equal(report.directWriteError, 'SQLITE_READONLY');
  } finally {
    try { if (db) brain.closeDb(true); } catch { /* expected: best-effort close in teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('no handler: an unbridged child sees no owner bridge and still exits on its own', async () => {
  const dir = tmpDir();
  const dataDir = tmpDir();
  const brain = require('../brain');
  const { cloneDb } = require('../tests/helpers/temp-brain-db');
  let db;
  try {
    db = cloneDb(dataDir, { brainModule: brain, name: 'memda-brain.db' });
    const entry = path.join(dir, 'run.js');
    fs.writeFileSync(entry, CHILD_BODY, 'utf8');

    // No ownerRequestHandler anywhere: the runner must NOT set the tool-process role without
    // a channel, so the child's client reports unavailable — and, with no IPC channel open,
    // the child exits naturally instead of hanging.
    const output = await runScriptSkill(
      { name: 'unbridged-demo', execution: 'script', dir, entry: 'run.js' },
      {},
      { env: { MEMDA_DATA_DIR: dataDir } },
    );
    const report = childReport(output);
    assert.equal(report.ownerAvailable, false, 'no handler ⇒ no role ⇒ no bridge');
    assert.equal(report.directWriteError, 'SQLITE_READONLY');
    assert.equal(report.ownerResult, null, 'the owner call was not reached (no bridge)');
  } finally {
    try { if (db) brain.closeDb(true); } catch { /* expected: best-effort close in teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
