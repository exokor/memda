'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    const relative = path.relative(ROOT, full).replace(/\\/g, '/');
    if (entry.isDirectory() && /^(?:tests?|tests-integration|tests-e2e)(?:\/|$)/.test(relative)) continue;
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function rel(file) {
  return path.relative(ROOT, file).replace(/\\/g, '/');
}

test('Memda production code does not open CTM task-manager.db directly', () => {
  const allowed = new Set([
    'memory/ctm-session-context.js',
  ]);
  const offenders = walk(ROOT)
    .filter((file) => !/^tests(?:-integration|-e2e)?\//.test(rel(file)))
    .filter((file) => !rel(file).startsWith('test/'))
    .filter((file) => !allowed.has(rel(file)))
    .filter((file) => {
      const text = fs.readFileSync(file, 'utf8');
      return /task-manager\.db/.test(text) && /new\s+Database\s*\(|require\(['"]better-sqlite3['"]\)/.test(text);
    })
    .map(rel);

  assert.deepEqual(offenders, []);
});

test('CTM direct fallback is opt-in rather than default', () => {
  const client = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(ROOT, 'memory', 'ctm-context-client.js')));
  assert.match(client, /MEMDA_CTM_DIRECT_READ_FALLBACK/);
  assert.match(client, /ctm_api_required/);
  // The module the source pins describe is the one that actually loads (import what you read).
  assert.equal(typeof require('../memory/ctm-context-client').agentMemoryScope, 'function');
});

test('CTM session context loads SQLite lazily for direct fallback only', () => {
  const helper = fs.readFileSync(path.join(ROOT, 'memory', 'ctm-session-context.js'), 'utf8');
  assert.doesNotMatch(helper, /const\s+Database\s*=\s*requireBetterSqlite3\(\)/);
  assert.match(helper, /function loadBetterSqlite3\(\)/);
  assert.match(helper, /CTM_DIRECT_DB_READ_BLOCKED/);
});

test('Memda stdio MCP proxies to daemon before any embedded brain DB fallback', () => {
  const stdio = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(ROOT, 'bin', 'memda-mcp-stdio.js')));
  assert.match(stdio, /proxyMcpMessage/);
  assert.match(stdio, /embedded DB fallback is disabled/);
  assert.doesNotMatch(stdio, /main\(\)[\s\S]*initDb\(\)/);
});

test('Memda brain applies shared SQLite storage policy and consistent backup copies', () => {
  const brain = fs.readFileSync(path.join(ROOT, 'brain.js'), 'utf8');
  assert.match(brain, /shared[\\/]+sqlite-storage-policy/);
  assert.match(brain, /enforceSqliteStoragePolicy/);
  assert.match(brain, /shared[\\/]+sqlite-write-lock/);
  assert.match(brain, /installSqliteWriteLock/);
  assert.match(brain, /shared[\\/]+sqlite-owner-write-queue/);
  assert.match(brain, /enqueueOwnerWrite/);
  assert.match(brain, /MEMDA_BUNDLED_SKILL_NAME/);
  assert.match(brain, /MEMDA_SKILL_DIR/);
  assert.match(brain, /MEMDA_SQLITE_STORAGE_POLICY: 'error'/);
  assert.match(brain, /_checkStoragePolicy\(dbPath\)/);
  assert.match(brain, /VACUUM INTO/);
  assert.doesNotMatch(brain, /fs\.copyFileSync\(currentDbPath,\s*backupPath\)/);
});

test('Memda deploy image carries its shared SQLite boundary modules', () => {
  const modules = [
    'sqlite-owner-guard.js',
    'sqlite-storage-policy.js',
    'sqlite-write-lock.js',
    'sqlite-owner-write-queue.js',
    'sqlite-owner-token.js',
    'sqlite-diagnostics.js',
  ];
  for (const name of modules) {
    // memda/shared was removed: the deploy image carries the single repo-root packages/shared/ tree.
    assert.ok(fs.existsSync(path.join(ROOT, '..', 'shared', name)), `${name} must exist in the repo shared module`);
  }
});
