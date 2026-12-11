'use strict';

// @test-inputs: ../lib/live-db-write-guard.js ../lib/command-targets.js

// The live-db write guard (lib/live-db-write-guard.js) — the PURE predicate behind the
// WAL/SHM-deletion defence. A read-write `sqlite3` connection to a live CTM/Memda database
// checkpoints and unlinks the `-wal`/`-shm` sidecars on close; the guard refuses one and points at a
// read-only reopen.
//
// Tier: unit. Pure: no process, no port, no DB. Every path is built at run time from a fresh temp
// directory (never a literal home path), and `liveDataDirs`/`homedir` are injected, so no CTM/Memda
// data directory, session id or home path is ever named in this file.

const assert = require('node:assert/strict');
const { test, describe } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const guard = require('../lib/live-db-write-guard');

// One fresh live data dir per test, and a separate scratch dir a DEV instance or a copy would use.
function mkTemp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

/** A guard input with a live dir and a home under temp; returns the command's cwd (the live dir). */
function world(command, overrides = {}) {
  const live = overrides.liveDir || mkTemp('live-db-');
  const home = overrides.homedir || mkTemp('home-db-');
  return {
    live,
    home,
    verdict: guard.liveDbWriteVerdict({
      command,
      cwd: overrides.cwd || live,
      liveDataDirs: overrides.liveDataDirs || [live],
      homedir: home,
    }),
  };
}

function live(cmd, overrides) { return world(cmd, overrides).verdict; }

describe('live-db-write-guard — deny: read-write sqlite3 on the live dir', () => {
  test('the incident shape `cd <live>; sqlite3 core.db "select 1"`', () => {
    const dir = mkTemp('live-db-');
    const v = guard.liveDbWriteVerdict({
      command: `cd ${dir}; sqlite3 core.db "select 1"`, cwd: dir, liveDataDirs: [dir], homedir: '/nonexistent',
    });
    assert.equal(v.deny, true);
    assert.equal(v.target, path.join(dir, 'core.db'));
    assert.equal(v.reasonCode, guard.REASON.LIVE_DB_WRITE);
  });

  test('`cd <live> && sqlite3 task-manager.db "select 1"`', () => {
    const dir = mkTemp('live-db-');
    const v = guard.liveDbWriteVerdict({
      command: `cd "${dir}" && sqlite3 task-manager.db "select 1"`, cwd: '/tmp', liveDataDirs: [dir], homedir: '/nonexistent',
    });
    assert.equal(v.deny, true);
    assert.equal(v.target, path.join(dir, 'task-manager.db'));
  });

  test('an absolute target under the live dir', () => {
    const dir = mkTemp('live-db-');
    const v = guard.liveDbWriteVerdict({
      command: `sqlite3 ${dir}/task-manager.db "select 1"`, cwd: '/tmp', liveDataDirs: [dir], homedir: '/nonexistent',
    });
    assert.equal(v.deny, true);
    assert.equal(v.target, path.join(dir, 'task-manager.db'));
  });

  test('a `-wal` sidecar target is refused too', () => {
    const dir = mkTemp('live-db-');
    const v = guard.liveDbWriteVerdict({
      command: `sqlite3 ${dir}/core.db-wal "select 1"`, cwd: '/tmp', liveDataDirs: [dir], homedir: '/nonexistent',
    });
    assert.equal(v.deny, true);
    assert.equal(v.target, path.join(dir, 'core.db-wal'));
  });

  test('the `ls *.db | while read d; do sqlite3 $d …` loop', () => {
    const dir = mkTemp('live-db-');
    const v = guard.liveDbWriteVerdict({
      command: 'ls *.db | while read d; do sqlite3 $d "select 1"; done', cwd: dir, liveDataDirs: [dir], homedir: '/nonexistent',
    });
    assert.equal(v.deny, true);
  });

  test('the `for d in *.db; do sqlite3 "$d" …` loop', () => {
    const dir = mkTemp('live-db-');
    const v = guard.liveDbWriteVerdict({
      command: 'for d in *.db; do sqlite3 "$d" "select 1"; done', cwd: dir, liveDataDirs: [dir], homedir: '/nonexistent',
    });
    assert.equal(v.deny, true);
  });

  test('a `~`-anchored target under the live dir', () => {
    const home = mkTemp('home-db-');
    const dir = path.join(home, '.memda', 'data');
    fs.mkdirSync(dir, { recursive: true });
    const v = guard.liveDbWriteVerdict({
      command: 'sqlite3 ~/.memda/data/core.db "select 1"', cwd: '/tmp', liveDataDirs: [dir], homedir: home,
    });
    assert.equal(v.deny, true);
    assert.equal(v.target, path.join(dir, 'core.db'));
  });

  test('a `$HOME`-anchored target under the live dir', () => {
    const home = mkTemp('home-db-');
    const dir = path.join(home, '.memda', 'data');
    fs.mkdirSync(dir, { recursive: true });
    const v = guard.liveDbWriteVerdict({
      command: 'sqlite3 $HOME/.memda/data/core.db "select 1"', cwd: '/tmp', liveDataDirs: [dir], homedir: home,
    });
    assert.equal(v.deny, true);
    assert.equal(v.target, path.join(dir, 'core.db'));
  });

  test('a `node -e` better-sqlite3 open without readonly', () => {
    const dir = mkTemp('live-db-');
    const v = guard.liveDbWriteVerdict({
      command: `node -e "const D=require('better-sqlite3'); new D('${dir}/core.db')"`,
      cwd: '/tmp', liveDataDirs: [dir], homedir: '/nonexistent',
    });
    assert.equal(v.deny, true);
    assert.equal(v.target, path.join(dir, 'core.db'));
  });

  test('a `python3 -c` sqlite3.connect without mode=ro', () => {
    const dir = mkTemp('live-db-');
    const v = guard.liveDbWriteVerdict({
      command: `python3 -c "import sqlite3; sqlite3.connect('${dir}/core.db')"`,
      cwd: '/tmp', liveDataDirs: [dir], homedir: '/nonexistent',
    });
    assert.equal(v.deny, true);
    assert.equal(v.target, path.join(dir, 'core.db'));
  });

  // Additional command shapes beyond the core list.
  test('a quoted absolute target is still resolved', () => {
    const dir = mkTemp('live-db-');
    const v = guard.liveDbWriteVerdict({
      command: `sqlite3 "${dir}/core.db" "select 1"`, cwd: '/tmp', liveDataDirs: [dir], homedir: '/nonexistent',
    });
    assert.equal(v.deny, true);
  });

  test('a `./`-relative target resolves against the command dir', () => {
    const dir = mkTemp('live-db-');
    const v = guard.liveDbWriteVerdict({
      command: 'sqlite3 ./core.db "select 1"', cwd: dir, liveDataDirs: [dir], homedir: '/nonexistent',
    });
    assert.equal(v.deny, true);
    assert.equal(v.target, path.join(dir, 'core.db'));
  });

  test('a `sudo`-wrapped sqlite3 is seen', () => {
    const dir = mkTemp('live-db-');
    const v = guard.liveDbWriteVerdict({
      command: 'sudo sqlite3 core.db "select 1"', cwd: dir, liveDataDirs: [dir], homedir: '/nonexistent',
    });
    assert.equal(v.deny, true);
  });

  test('a redirection (`< dump.sql`) does not hide the db target', () => {
    const dir = mkTemp('live-db-');
    const v = guard.liveDbWriteVerdict({
      command: 'sqlite3 core.db < /tmp/dump.sql', cwd: dir, liveDataDirs: [dir], homedir: '/nonexistent',
    });
    assert.equal(v.deny, true);
  });
});

describe('live-db-write-guard — allow: read-only, scratch, dev, non-db', () => {
  test('a `file:…?mode=ro` URI target', () => {
    assert.equal(live('sqlite3 "file:core.db?mode=ro" "select 1"').deny, false);
  });

  test('a `file:…?immutable=1` URI target', () => {
    assert.equal(live('sqlite3 "file:core.db?immutable=1" "select 1"').deny, false);
  });

  test('the `-readonly` / `-ro` switches', () => {
    assert.equal(live('sqlite3 -readonly core.db "select 1"').deny, false);
    assert.equal(live('sqlite3 -ro core.db "select 1"').deny, false);
  });

  test(':memory: and a db-less invocation', () => {
    assert.equal(live('sqlite3 :memory: "select 1"').deny, false);
    assert.equal(live('sqlite3').deny, false);
    assert.equal(live('sqlite3 --version').deny, false);
  });

  test('a copy elsewhere is not this guard\'s business', () => {
    assert.equal(live('cp core.db /tmp/x.db').deny, false);
    assert.equal(live('sqlite3 /tmp/x.db "select 1"').deny, false);
  });

  test('a dev-instance data directory (a scratch dir under /tmp)', () => {
    const liveDir = mkTemp('live-db-');
    const devDir = mkTemp('dev-db-');
    const v = guard.liveDbWriteVerdict({
      command: `cd ${devDir}; sqlite3 core.db "select 1"`, cwd: '/tmp', liveDataDirs: [liveDir], homedir: '/nonexistent',
    });
    assert.equal(v.deny, false);
  });

  test('`ls` of the live dir (no sqlite3)', () => {
    const dir = mkTemp('live-db-');
    const v = guard.liveDbWriteVerdict({
      command: `ls -la ${dir}`, cwd: '/tmp', liveDataDirs: [dir], homedir: '/nonexistent',
    });
    assert.equal(v.deny, false);
  });

  test('a read-only one-liner (readonly:true / mode=ro)', () => {
    const dir = mkTemp('live-db-');
    const node = guard.liveDbWriteVerdict({
      command: `node -e "new (require('better-sqlite3'))('${dir}/core.db', {readonly:true})"`,
      cwd: '/tmp', liveDataDirs: [dir], homedir: '/nonexistent',
    });
    assert.equal(node.deny, false);
    const py = guard.liveDbWriteVerdict({
      command: `python3 -c "import sqlite3; sqlite3.connect('file:${dir}/core.db?mode=ro', uri=True)"`,
      cwd: '/tmp', liveDataDirs: [dir], homedir: '/nonexistent',
    });
    assert.equal(py.deny, false);
  });

  test('a one-liner opening a NON-live database is allowed', () => {
    const dir = mkTemp('live-db-');
    const v = guard.liveDbWriteVerdict({
      command: `python3 -c "import sqlite3; sqlite3.connect('/tmp/scratch.db')"`,
      cwd: '/tmp', liveDataDirs: [dir], homedir: '/nonexistent',
    });
    assert.equal(v.deny, false);
  });

  test('no live dirs configured → nothing is this guard\'s business', () => {
    const v = guard.liveDbWriteVerdict({ command: 'sqlite3 core.db "select 1"', cwd: '/tmp', liveDataDirs: [], homedir: '/nonexistent' });
    assert.equal(v.deny, false);
  });

  test('an empty / non-string command is allowed', () => {
    assert.equal(guard.liveDbWriteVerdict({}).deny, false);
    assert.equal(guard.liveDbWriteVerdict({ command: '   ', liveDataDirs: ['/x'] }).deny, false);
  });

  // Unlisted shape: a wrapper this reader cannot follow (`sh -c "…"`) is a DOCUMENTED gap — the
  // module allows rather than guesses (the "when unsure, allow" rule). Pinned so a future widening
  // is a deliberate decision, not an accident.
  test('a `sh -c` wrapper is a documented allow (cannot be settled)', () => {
    const dir = mkTemp('live-db-');
    const v = guard.liveDbWriteVerdict({
      command: 'sh -c "sqlite3 core.db \\"select 1\\""', cwd: dir, liveDataDirs: [dir], homedir: '/nonexistent',
    });
    assert.equal(v.deny, false);
  });
});

describe('live-db-write-guard — the deny carries the read-only hint', () => {
  test('hint names both read-only reopen forms and the target', () => {
    const dir = mkTemp('live-db-');
    const v = guard.liveDbWriteVerdict({
      command: `sqlite3 ${dir}/core.db "select 1"`, cwd: '/tmp', liveDataDirs: [dir], homedir: '/nonexistent',
    });
    assert.equal(v.deny, true);
    assert.match(v.hint, /mode=ro/);
    assert.match(v.hint, /-readonly/);
    assert.ok(v.hint.includes(path.join(dir, 'core.db')), 'the hint names the target');
    assert.ok(v.reason.includes(v.hint), 'the reason carries the hint');
  });
});
