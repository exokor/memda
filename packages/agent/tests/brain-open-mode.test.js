'use strict';

// Brain open mode by role.
//
// Only MEMDA_PROCESS_ROLE=memda-daemon / brain-owner-worker may take the
// migrating (read-write) open. A spawner can force the child read-only with
// MEMDA_BRAIN_OPEN='readonly' regardless of role, and the daemon can hand an
// explicit owner grant with MEMDA_BRAIN_OPEN='owner'.
//
// Controller amendment (task brief): a process with NO MEMDA_PROCESS_ROLE at
// all (tests, standalone repair scripts, tools/migrate.js) keeps mode 'owner' —
// role-less openers of the LIVE data dir are already refused by
// assertLiveDataRoleOwnership, and 188 test files open temp DBs with no role.
// The role authority therefore applies to every ROLE-BEARING non-owner.
//
// Meta: the role table below is asserted to cover every role string the source
// actually writes (grep of `MEMDA_PROCESS_ROLE =` / `MEMDA_PROCESS_ROLE:`),
// so a new spawner role cannot appear without a row here.
//
// Hermetic: pure function over an injected env object. No DB, no disk writes,
// never touches ~/.memda/live-data.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { brainOpenMode, OWNER_ROLES } = require('../lib/live-data-role-guard');

const MEMDA_ROOT = path.join(__dirname, '..');
const REPO_ROOT = path.join(MEMDA_ROOT, '../..');

// role -> expected mode. Every role string written by the source must appear.
const ROLE_TABLE = [
  // owners
  ['memda-daemon', 'owner'],
  ['brain-owner-worker', 'owner'],
  // every other role-bearing process
  ['memda-mcp-stdio', 'readonly'],
  ['brain-query-service', 'readonly'],
  ['memda-runtime-worker', 'readonly'],
  ['memda-tool-process', 'readonly'],
  ['memda-runtime:foreground-worker', 'readonly'],
  ['event-loop-watchdog', 'readonly'],
  ['memda-telemetry-process', 'readonly'],
  ['memda-mcp-gateway-process', 'readonly'],
  ['coding-journal-writer-child', 'readonly'],
  ['action-memory-writer', 'readonly'],
  ['session-ingest-child', 'readonly'],
  ['memda-bundled-skill:mcp-scan', 'readonly'],
];

test('OWNER_ROLES is exactly the daemon and the brain-owner worker', () => {
  assert.deepEqual([...OWNER_ROLES].sort(), ['brain-owner-worker', 'memda-daemon']);
});

test('open mode by role: only the owner roles migrate', () => {
  for (const [role, expected] of ROLE_TABLE) {
    assert.equal(
      brainOpenMode({ MEMDA_PROCESS_ROLE: role }),
      expected,
      `role ${role} must open ${expected}`,
    );
  }
});

test('role-less process (tests, standalone scripts) keeps owner mode', () => {
  assert.equal(brainOpenMode({}), 'owner');
  assert.equal(brainOpenMode({ MEMDA_PROCESS_ROLE: '' }), 'owner');
});

test('MEMDA_BRAIN_OPEN=readonly wins over every role, including role-less', () => {
  assert.equal(brainOpenMode({ MEMDA_BRAIN_OPEN: 'readonly' }), 'readonly');
  assert.equal(
    brainOpenMode({ MEMDA_BRAIN_OPEN: 'readonly', MEMDA_PROCESS_ROLE: 'memda-daemon' }),
    'readonly',
  );
  assert.equal(
    brainOpenMode({
      MEMDA_BRAIN_OPEN: 'readonly',
      MEMDA_PROCESS_ROLE: 'memda-daemon',
      MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM: '1',
    }),
    'readonly',
  );
});

test('MEMDA_BRAIN_OPEN=owner is the explicit spawner grant (journal child)', () => {
  assert.equal(
    brainOpenMode({ MEMDA_BRAIN_OPEN: 'owner', MEMDA_PROCESS_ROLE: 'coding-journal-writer-child' }),
    'owner',
  );
});

test('the audited repair switch still grants owner mode to a non-owner role', () => {
  assert.equal(
    brainOpenMode({
      MEMDA_PROCESS_ROLE: 'memda-bundled-skill:mcp-scan',
      MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM: '1',
    }),
    'owner',
  );
});

// Unit tier: brain.js is a heavy require, so the wiring is asserted on its source
// here and exercised for real in tests-integration/bundled-skill-open-mode.test.js.
test('brain.js wires ensureDb() to this same decision', () => {
  const brainSource = fs.readFileSync(path.join(MEMDA_ROOT, 'brain.js'), 'utf8');
  assert.match(brainSource, /brainOpenMode: _brainOpenMode\s*\}\s*=\s*require\('\.\/lib\/live-data-role-guard'\)/);
  assert.match(
    brainSource,
    /const readonly = opts\.readonly === true \|\| \(opts\.readonly !== false && _brainOpenMode\(\) === 'readonly'\);/,
    "ensureDb() must default its open mode from _brainOpenMode()",
  );
});

// I3: two script-skill spawners build their child env from `{ ...process.env }`
// and never set a role, so a skill launched from the daemon INHERITS
// MEMDA_PROCESS_ROLE='memda-daemon' and would open the live brain read-write —
// the incident shape, from a separately launched process. They must pin the
// child read-only explicitly. (Asserted on source: neither site exports its env
// builder, and both are exercised end to end by the skill suites.)
test('script-skill spawners pin their child read-only', () => {
  for (const rel of ['skills/script-skill-runner.js', 'http/skills-api.js']) {
    const source = fs.readFileSync(path.join(MEMDA_ROOT, rel), 'utf8');
    assert.match(
      source,
      /MEMDA_BRAIN_OPEN: 'readonly'/,
      `${rel} spawns a script skill with the daemon's own env — it must set MEMDA_BRAIN_OPEN='readonly'`,
    );
    assert.equal(
      brainOpenMode({ MEMDA_PROCESS_ROLE: 'memda-daemon', MEMDA_BRAIN_OPEN: 'readonly' }),
      'readonly',
      'the inherited daemon role must lose to the spawner hint',
    );
  }
});

// ---------------------------------------------------------------------------
// Meta: the table covers every role the source writes.
// ---------------------------------------------------------------------------

// Role writers whose RHS is not a literal (a pool field, or a template with no
// literal prefix). Each entry names the concrete role strings that site can
// produce; every one of them must have a ROLE_TABLE row.
const { loadManifestIndex } = require('../../../tools/logical-source');
const { readLogicalSource } = require('./helpers/source-slice');

const DYNAMIC_ROLE_SOURCES = {
  'packages/agent/lib/runtime-process-pool.js': ['memda-runtime-worker', 'memda-tool-process'],
  'packages/agent/lib/worker-thread-pool.js': ['memda-runtime:foreground-worker'],
};

function sourceFiles(dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name.startsWith('.')) continue;
    // Every test tier is test code, not a process-role writer: tests-slow included.
    if (/^tests(-integration|-e2e|-slow)?$/.test(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, acc);
    else if (entry.name.endsWith('.js')) acc.push(full);
  }
  return acc;
}

const WRITER_RE = /MEMDA_PROCESS_ROLE\s*(?::|(?<![=!<>])=(?!=))\s*(.*)$/;

test('meta: every MEMDA_PROCESS_ROLE writer in the source has a ROLE_TABLE row', () => {
  const known = new Set(ROLE_TABLE.map(([role]) => role));
  const files = [
    ...sourceFiles(MEMDA_ROOT),
    ...sourceFiles(path.join(REPO_ROOT, 'packages', 'ctm', 'lib')),
  ];
  const members = new Set();
  for (const [entry, manifest] of loadManifestIndex(REPO_ROOT)) {
    for (const file of manifest.files) {
      if (file !== entry) members.add(file);
    }
  }
  const uncovered = [];
  for (const file of files) {
    const rel = path.relative(REPO_ROOT, file);
    if (members.has(rel)) continue;
    const lines = readLogicalSource(file).split('\n');
    lines.forEach((line, i) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*')) return;
      const m = WRITER_RE.exec(line);
      if (!m) return;
      const rhs = m[1];
      const site = `${rel}:${i + 1}`;
      // Template literal: require its literal prefix to prefix a known role.
      const tpl = /`([^`$]*)\$\{/.exec(rhs);
      if (tpl) {
        const prefix = tpl[1];
        if (prefix && [...known].some((r) => r.startsWith(prefix))) return;
        if (!prefix && DYNAMIC_ROLE_SOURCES[rel]) {
          for (const role of DYNAMIC_ROLE_SOURCES[rel]) {
            if (!known.has(role)) uncovered.push(`${site} -> ${role}`);
          }
          return;
        }
        uncovered.push(`${site} -> template \`${prefix}\${...}\``);
        return;
      }
      const lit = /['"]([^'"]+)['"]/.exec(rhs);
      if (lit) {
        if (!known.has(lit[1])) uncovered.push(`${site} -> ${lit[1]}`);
        return;
      }
      if (DYNAMIC_ROLE_SOURCES[rel]) {
        for (const role of DYNAMIC_ROLE_SOURCES[rel]) {
          if (!known.has(role)) uncovered.push(`${site} -> ${role}`);
        }
        return;
      }
      uncovered.push(`${site} -> non-literal role expression: ${rhs.trim()}`);
    });
  }
  assert.deepEqual(
    uncovered,
    [],
    'every process role written by the source needs a ROLE_TABLE row (and a decided open mode)',
  );
});
