'use strict';

// tests-integration/dev-refresh-journal.test.js — the end-to-end proof that the REAL
// `tools/dev.sh --refresh` carries the conversation-storage-v2 migration journal into the dev data
// dir, so the dev boot's migration reads "done" instead of re-running (the 19-38 GB-per-instance
// regression). The unit-level module behaviour is covered by tests/dev-refresh-copy.test.js; this
// file runs the launcher itself, so it is the integration tier (it spawns bash).
//
// NOTHING REAL IS STARTED. The real dev.sh is copied into a temp tree beside stubs for every
// `$ROOT/...` helper it calls (found by reading the script) and for the server entry, which exits
// 0. The one helper kept REAL is tools/dev-refresh-copy.js, whose static closure is copied beside
// it. lsof/pkill are stubbed through PATH (no port is probed or signalled) and `find` for /tmp is
// stubbed so the launcher's stale-dir sweep never touches the real /tmp. The fake PROD dir and the
// dev dir both live under a temp root; no real data home is read.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, describe, it } = require('node:test');
const { spawnSync } = require('node:child_process');

const { binScript, resolveCtmDir, projectBinDir } = require('../packages/shared/repo-root.js');

const CTM_BIN = projectBinDir(resolveCtmDir(__dirname));
const { readAutomaticConversationMigrationStatus } = require(path.join(CTM_BIN, 'conversation-storage-auto-migration-lib.js'));
const { resolveAutomaticConversationMigrationOptions } = require(path.join(CTM_BIN, 'conversation-storage-service-entry-lib.js'));

const REPO_ROOT = path.resolve(__dirname, '..');
const DEV_SH = binScript('dev.sh', __dirname);
const DEV_PORT = 7330; // non-primary; lsof is stubbed, so nothing is probed

// tools/dev-refresh-copy.js and the relative-require closure it needs at runtime (the platform
// fs-replace seam), copied into the fixture at the same relative paths.
const REAL_COPY_CLOSURE = [
  'tools/dev-refresh-copy.js',
  'packages/shared/platform/fs-replace.js',
  'packages/shared/platform/secure-fs.js',
  'packages/shared/platform/fs-path.js',
];

const tmpRoots = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}
after(() => {
  for (const dir of tmpRoots) fs.rmSync(dir, { recursive: true, force: true });
});

function writeFile(file, body, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { mode });
}

// "$ROOT/<rel>" paths the script references, plus the server entry it runs after `cd "$ROOT"`.
function helperPaths(scriptText) {
  const rels = new Set();
  for (const match of scriptText.matchAll(/\$ROOT\/([A-Za-z0-9_./-]+\.(?:js|sh))/g)) rels.add(match[1]);
  const entry = scriptText.match(/"\$NODE_BIN" ([A-Za-z0-9_./-]*ctm-service-entry\.js) &/);
  assert.ok(entry, 'dev.sh must still launch the server entry as `"$NODE_BIN" <path>ctm-service-entry.js &`');
  rels.add(entry[1]);
  return [...rels];
}

function completeJournal(prodCtmDir, prodMemdaDir) {
  const backups = path.join(prodCtmDir, 'backups', 'conversation-storage-v2');
  return {
    schemaVersion: 1,
    migrationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    state: 'complete',
    phase: 'complete',
    active: false,
    startedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:10:00.000Z',
    completedAt: '2026-01-01T00:10:00.000Z',
    databases: {
      ctm: {
        path: path.join(prodCtmDir, 'task-manager.db'),
        rollbackBackup: { path: path.join(backups, 'ctm-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.legacy-rollback.db'), bytes: 10 },
      },
      memda: { path: path.join(prodMemdaDir, 'memda-brain.db') },
    },
    cleanBackups: { ctm: { path: path.join(backups, 'ctm-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.clean.db'), bytes: 10, verified: true } },
    cleanupPending: [],
    legacyBackups: { pending: [], keptCount: 0, keptBytes: 0 },
    databaseGenerations: { ctm: { dev: '1', ino: '2', changeCounter: 3, schemaVersion: 25 } },
  };
}

function makeFixture({ prodJournal = true } = {}) {
  const root = tempDir('dev-refresh-journal-');
  const tree = path.join(root, 'tree');
  const binDir = path.join(tree, path.basename(path.dirname(DEV_SH)));
  const record = path.join(root, 'record');
  fs.mkdirSync(record, { recursive: true });

  const prodCtmDir = path.join(root, 'prod', 'ctm');
  const prodMemdaDir = path.join(root, 'prod', 'memda');
  for (const file of ['task-manager.db', 'core.db', 'telemetry.db']) writeFile(path.join(prodCtmDir, file), 'SQLite format 3\0');
  writeFile(path.join(prodMemdaDir, 'memda-brain.db'), 'SQLite format 3\0');
  writeFile(path.join(prodCtmDir, 'keys', 'provider.key'), 'fixture-key\n', 0o600);
  // The big artifacts the refresh must NEVER copy.
  writeFile(path.join(prodCtmDir, 'backups', 'conversation-storage-v2', 'ctm-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.clean.db'), 'huge-clean');
  writeFile(path.join(prodCtmDir, 'backups', 'conversation-storage-v2', 'ctm-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.legacy-rollback.db'), 'huge-rollback');
  if (prodJournal) {
    writeFile(path.join(prodCtmDir, '.conversation-storage-v2', 'conversation-storage-v2-migration.json'),
      `${JSON.stringify(completeJournal(prodCtmDir, prodMemdaDir), null, 2)}\n`);
    writeFile(path.join(prodCtmDir, '.conversation-storage-v2', 'conversation-storage-v2.lock'),
      `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`);
  }

  const text = fs.readFileSync(DEV_SH, 'utf8');
  writeFile(path.join(binDir, 'dev.sh'), text, 0o755);
  for (const rel of helperPaths(text)) {
    const file = path.join(tree, rel);
    const base = path.basename(rel);
    if (base === 'node-bin.sh') {
      writeFile(file, `#!/bin/bash\nprintf '%s\\n' ${JSON.stringify(process.execPath)}\n`, 0o755);
    } else if (base === 'codex-sandbox-home.js') {
      writeFile(file, 'module.exports = { assessCodexSandboxHome: () => ({ usable: true, message: "" }) };\n');
    } else if (base === 'sqlite-snapshot.js') {
      // Mimic the real snapshot closely enough for dev.sh: copy src -> dest when src exists.
      writeFile(file, [
        "const fs = require('fs');",
        'const [src, dest] = process.argv.slice(2);',
        'fs.mkdirSync(require("path").dirname(dest), { recursive: true });',
        'if (fs.existsSync(src)) fs.copyFileSync(src, dest);',
        '',
      ].join('\n'));
    } else if (base === 'ctm-service-entry.js') {
      writeFile(file, `require('fs').writeFileSync(${JSON.stringify(path.join(record, 'entry-ran'))}, 'ok');\n`);
    } else {
      writeFile(file, base.endsWith('.sh') ? '#!/bin/bash\nexit 0\n' : '// fixture stub\n', 0o755);
    }
  }
  // The REAL copy script (and its relative-require closure) replaces the generic stub: this test
  // is about what that script does under the real launcher. The closure is copied at the same
  // relative paths beside the fixture tree so its `../packages/...` requires resolve.
  for (const rel of REAL_COPY_CLOSURE) {
    writeFile(path.join(tree, rel), fs.readFileSync(path.join(REPO_ROOT, rel)), 0o644);
  }

  const stubDir = path.join(root, 'stub');
  writeFile(path.join(stubDir, 'lsof'), '#!/bin/bash\nexit 1\n', 0o755);
  writeFile(path.join(stubDir, 'pkill'), '#!/bin/bash\nexit 1\n', 0o755);
  const realFind = spawnSync('bash', ['-c', 'command -v find'], { encoding: 'utf8' }).stdout.trim();
  writeFile(path.join(stubDir, 'find'), `#!/bin/bash\n[[ "$1" == /tmp ]] && exit 0\nexec ${realFind} "$@"\n`, 0o755);

  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  return { root, tree, binDir, record, stubDir, home, prodCtmDir, prodMemdaDir, devDir: path.join(root, 'data') };
}

function runDev(fixture) {
  return spawnSync('bash', [path.join(fixture.binDir, 'dev.sh'), '--refresh', '--keep-data'], {
    encoding: 'utf8',
    timeout: 60000,
    cwd: fixture.root,
    env: {
      HOME: fixture.home,
      USER: 'fixture',
      PATH: `${fixture.stubDir}:/usr/bin:/bin:/usr/sbin:/sbin`,
      TMPDIR: fixture.root,
      DEV_CTM_PORT: String(DEV_PORT),
      MEMDA_DEV_DIR: fixture.devDir,
      PROD_CTM_DIR: fixture.prodCtmDir,
      PROD_MEMDA_DIR: fixture.prodMemdaDir,
    },
  });
}

function devStatus(devDir) {
  return readAutomaticConversationMigrationStatus(resolveAutomaticConversationMigrationOptions({
    CTM_DATA_DIR: devDir,
    MEMDA_DATA_DIR: devDir,
  }));
}

describe('dev.sh --refresh carries the conversation-storage-v2 migration journal', () => {
  it('copies the journal (prod paths rewritten) and the dev migration reads done', () => {
    const fixture = makeFixture({ prodJournal: true });
    const run = runDev(fixture);
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assert.match(run.stdout, /Conversation storage: copied migration journal \(state=complete, \d+ path\(s\) rewritten/);

    const journal = path.join(fixture.devDir, '.conversation-storage-v2', 'conversation-storage-v2-migration.json');
    assert.ok(fs.existsSync(journal), `journal must land under ${fixture.devDir}/.conversation-storage-v2/`);
    const text = fs.readFileSync(journal, 'utf8');
    assert.equal(text.includes(fixture.prodCtmDir), false, 'no prod CTM path may survive the copy');
    assert.equal(text.includes(fixture.prodMemdaDir), false, 'no prod Memda path may survive the copy');

    assert.equal(devStatus(fixture.devDir).state, 'complete', 'the migration status helper must report done');
    assert.equal(fs.existsSync(path.join(fixture.devDir, '.conversation-storage-v2', 'conversation-storage-v2.lock')), false, 'the run lock is never copied');
    assert.equal(fs.existsSync(path.join(fixture.devDir, 'backups')), false, 'the 19-38 GB backup artifacts are never copied');
    assert.equal(fs.existsSync(path.join(fixture.record, 'entry-ran')), true, 'the launcher reached the server entry');
  });

  it('removes a stale dev journal when prod has none', () => {
    const fixture = makeFixture({ prodJournal: false });
    // A journal left by an earlier refresh in the same dev dir.
    writeFile(path.join(fixture.devDir, '.conversation-storage-v2', 'conversation-storage-v2-migration.json'),
      `${JSON.stringify({ state: 'complete', migrationId: 'stale' })}\n`);

    const run = runDev(fixture);
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assert.match(run.stdout, /Conversation storage: no prod migration journal - removed stale dev journal/);
    assert.equal(fs.existsSync(path.join(fixture.devDir, '.conversation-storage-v2', 'conversation-storage-v2-migration.json')), false);
    assert.equal(devStatus(fixture.devDir).state, 'pending');
  });
});
