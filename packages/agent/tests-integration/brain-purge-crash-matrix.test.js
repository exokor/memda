'use strict';

// Meta-tests for the offline brain purge:
//   * crash at every step 1..12 (SIGKILL via PURGE_TEST_KILL_AT, honoured only under NODE_ENV=test):
//     the original's sha256 never changes, a re-run succeeds, no scratch/final file remains
//   * the purge under a concurrent writer: exit 3 on every one of 20 runs, nothing written by the
//     CLI, and every row the writer committed survives
// All fixtures are synthetic and live in a temp dir; the CLI is always given an explicit --db.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');

const { buildFixture } = require('../tests/helpers/brain-purge-fixture');

const CLI = path.join(__dirname, '..', 'bin', 'brain-purge-legacy-ctm.js');

let root;
let template;
let seq = 0;

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function listAll(dir) {
  const out = [];
  const walk = (d) => {
    for (const name of fs.readdirSync(d).sort()) {
      const full = path.join(d, name);
      if (fs.statSync(full).isDirectory()) walk(full);
      else out.push(path.relative(dir, full));
    }
  };
  walk(dir);
  return out;
}

function freshCopy() {
  seq += 1;
  const dir = path.join(root, `run-${seq}`);
  fs.mkdirSync(path.join(dir, 'adapter-cursors'), { recursive: true });
  fs.copyFileSync(template.dbPath, path.join(dir, 'memda-brain.db'));
  for (const f of fs.readdirSync(template.cursorDir)) fs.copyFileSync(path.join(template.cursorDir, f), path.join(dir, 'adapter-cursors', f));
  return { dir, dbPath: path.join(dir, 'memda-brain.db'), backupDir: path.join(dir, 'backups') };
}

function cli(fx, extraArgs = [], env = {}) {
  const res = spawnSync(process.execPath, [CLI, '--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json', ...extraArgs], {
    encoding: 'utf8', timeout: 120000, env: { ...process.env, NODE_ENV: 'test', ...env },
  });
  let json = null;
  try { json = JSON.parse(res.stdout.trim().split('\n').pop()); } catch { /* expected: a SIGKILLed run prints no JSON */ }
  return { status: res.status, signal: res.signal, stderr: res.stderr, json };
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-purge-matrix-'));
  template = buildFixture(path.join(root, 'tpl'), { variant: 'int8', scale: 0.1 });
});

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('crash at every step', () => {
  for (let step = 1; step <= 12; step += 1) {
    it(`SIGKILL at step ${step}: original untouched, re-run succeeds, no stray files`, () => {
      const fx = freshCopy();
      const shaBefore = sha256(fx.dbPath);

      const killed = cli(fx, [], { PURGE_TEST_KILL_AT: String(step) });
      assert.equal(killed.signal, 'SIGKILL', `step ${step} must be reached (status ${killed.status}): ${killed.stderr}`);
      assert.equal(sha256(fx.dbPath), shaBefore, `original changed by a run killed at step ${step}`);
      assert.deepEqual(listAll(fx.dir).filter((f) => f.startsWith('backups/memda-brain-pre-ctm-purge')), [], 'no backup before the swap');

      const rerun = cli(fx);
      assert.equal(rerun.status, 0, rerun.stderr);
      assert.equal(rerun.json.result, 'purged');
      const files = listAll(fx.dir);
      assert.deepEqual(files.filter((f) => /scratch|\.final|-wal$|-shm$|-journal$/.test(f)), [], 'no scratch, final or sidecar file remains');
      assert.equal(files.filter((f) => f.startsWith('backups/')).length, 1);
      assert.equal(sha256(rerun.json.backup_path), shaBefore, 'the backup is the untouched original');
      const db = new Database(fx.dbPath, { readonly: true });
      try {
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memories WHERE source IN ('ctm','claude-desktop')").get().n, 0);
      } finally { db.close(); }
    });
  }

  it('a kill hook value outside NODE_ENV=test is ignored', () => {
    const fx = freshCopy();
    const res = spawnSync(process.execPath, [CLI, '--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json'], {
      encoding: 'utf8', env: { ...process.env, NODE_ENV: 'production', PURGE_TEST_KILL_AT: '3' },
    });
    assert.equal(res.status, 0, res.stderr);
  });
});

const WRITER = `
  const D = require(${JSON.stringify(require.resolve('better-sqlite3'))});
  const db = new D(process.argv[1]);
  db.pragma('journal_mode=WAL');
  const ins = db.prepare("INSERT INTO memories(id, source, memory_type, content, timestamp) VALUES (?, 'writer', 'note', ?, '2026-10-03T00:00:00Z')");
  let n = 0;
  const tick = () => { n += 1; ins.run('w-' + n, 'writer row ' + n); if (n === 1) process.stdout.write('ready\\n'); };
  const timer = setInterval(tick, 50);
  tick();
  process.stdin.on('data', () => {});
  process.stdin.on('end', () => { clearInterval(timer); db.close(); process.stdout.write('done ' + n + '\\n'); });
`;

describe('the purge under a concurrent writer', () => {
  it('exits 3 on every one of 20 runs, writes nothing, and every committed writer row survives', async () => {
    for (let run = 1; run <= 20; run += 1) {
      const fx = freshCopy();
      const writer = spawn(process.execPath, ['-e', WRITER, fx.dbPath], { stdio: ['pipe', 'pipe', 'inherit'] });
      let out = '';
      const waiters = [];
      writer.stdout.on('data', (b) => { out += b; for (const w of waiters.splice(0)) w(); });
      const waitFor = (re) => new Promise((resolve, reject) => {
        const check = () => (re.test(out) ? resolve() : waiters.push(check));
        writer.once('error', reject);
        check();
      });
      try {
        await waitFor(/ready/);
        const countBeforeRun = listAll(fx.dir);
        const res = cli(fx);
        assert.equal(res.status, 3, `run ${run}: ${res.stderr}`);
        assert.equal(res.json.ok, false);
        const created = listAll(fx.dir).filter((f) => !countBeforeRun.includes(f) && !/-(wal|shm)$/.test(f));
        assert.deepEqual(created, [], `run ${run}: the refused CLI created files`);
      } finally {
        writer.stdin.end();
      }
      await waitFor(/done \d+/);
      await new Promise((resolve) => { writer.once('exit', resolve); });
      const written = Number(/done (\d+)/.exec(out)[1]);
      const db = new Database(fx.dbPath, { readonly: true });
      try {
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memories WHERE source='writer'").get().n, written, `run ${run}: writer rows survive`);
        assert.ok(db.prepare("SELECT COUNT(*) AS n FROM memories WHERE source='ctm'").get().n > 0, 'scope rows were not purged out from under the writer');
      } finally { db.close(); }
    }
  });
});
