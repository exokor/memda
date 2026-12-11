'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// `create-memda migrate --path-alias "<old>=<new>"` rewrites path-bearing cells. For a table the
// manifest declares DERIVED (`$regenerable`), a rewritten value that the destination column's own
// CHECK refuses is not a dead end: the whole source group is dropped so the current build re-derives
// it on first run (CTM re-digests a source with no digest rows:
// lib/transcript-digest-runner.js's `stale = files.filter((f) => sizes[f.sourcePath] !== f.size)`
// over `digestSizes`, which reports no entry for a source_path with no rows).
//
// task-manager.db's `session_action_digest` carries a v33 CHECK, `length(digest_json) <= 4096`, and
// CTM caps the JSON it writes to that same budget (lib/session-action-digest.js `fitDigest`,
// DIGEST_MAX_BYTES = 4096). A digest stored just under the cap and holding a `<home>/.claude/...`
// path in `$.edited[*].path` grows past it as soon as the run's alias names a longer home: the
// rewrite was correct, the column refuses the result. The migrator must NOT re-encode, truncate or
// copy the capped producer: `packages/installer/package.json` publishes only bin/, lib/ and README.md, and the
// installer never requires another project's lib (packages/installer/lib/migrate/boot-marker.js:21-24, pinned
// by tests/migrate-cli.test.js).
//
// What this file pins:
//   (a) a long alias: exit 0; the over-cap row's WHOLE source group (2 rows for that source_path) is
//       absent from the target, a second source's rows are intact, `regenerated` reports the group,
//       and the independent verifier reports 0 mismatches;
//   (b) a short alias: unchanged success and an empty `regenerated`;
//   (c) a table the manifest does NOT declare regenerable keeps the named `column_constraint`
//       refusal (exit 1, resumable journal, no partial file) -- injected through the `manifests`
//       test seam of runMigrate (packages/installer/lib/migrate/index.js `readManifests`), with the
//       `$regenerable` declaration removed from a copy of the committed manifest.
//
// The v33 DDL is mirrored below VERBATIM (including the `digest_json` CHECK) rather than required
// from CTM's migration: a test-side `require` of another project's directory is a layout literal
// that goes stale in the OSS export (tools/layout-literal-lint.js), and editing that lint's baseline
// is not this task's to do. The copy is what makes the fixture's CHECK the real one.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const Journal = require('../lib/migrate/journal');
const { CURRENT, LEGACY } = require('../lib/brand');
const { tmpDir, stoppedCheckout } = require('./helpers');

// packages/ctm/lib/migrations/v33-session-durability.js, SESSION_DURABILITY_DDL, verbatim.
const SESSION_DURABILITY_DDL = `
CREATE TABLE IF NOT EXISTS source_archive_manifest (
  source_path         TEXT NOT NULL PRIMARY KEY,
  provider            TEXT NOT NULL CHECK (provider IN ('claude','codex','memda')),
  member_kind         TEXT NOT NULL CHECK (member_kind IN ('main','bak','subagent','tool_result','sidecar')),
  unit_id             TEXT NOT NULL,
  ctm_session_id      TEXT NOT NULL DEFAULT '',
  state               TEXT NOT NULL CHECK (state IN
    ('pinned','survivor','planned','archived','original_trashed','cold','hot','lost','corrupt')),
  size_bytes          INTEGER NOT NULL DEFAULT 0,
  sha256              TEXT NOT NULL DEFAULT '',
  source_mtime_ms     INTEGER NOT NULL DEFAULT 0,
  source_dev          TEXT NOT NULL DEFAULT '',
  source_ino          TEXT NOT NULL DEFAULT '',
  pin_path            TEXT NOT NULL DEFAULT '',
  archive_path        TEXT NOT NULL DEFAULT '',
  archive_bytes       INTEGER NOT NULL DEFAULT 0,
  archive_sha256      TEXT NOT NULL DEFAULT '',
  frames_json         TEXT NOT NULL DEFAULT '[]',
  trash_path          TEXT NOT NULL DEFAULT '',
  last_verified_at_ms INTEGER NOT NULL DEFAULT 0,
  state_changed_at_ms INTEGER NOT NULL,
  last_error          TEXT NOT NULL DEFAULT ''
) STRICT;
CREATE INDEX IF NOT EXISTS idx_source_archive_manifest_state ON source_archive_manifest (state, state_changed_at_ms);
CREATE INDEX IF NOT EXISTS idx_source_archive_manifest_unit  ON source_archive_manifest (unit_id);
CREATE INDEX IF NOT EXISTS idx_source_archive_manifest_sha   ON source_archive_manifest (sha256);

CREATE TABLE IF NOT EXISTS session_resume_lineage (
  agent_session_id        TEXT NOT NULL PRIMARY KEY,
  provider                TEXT NOT NULL CHECK (provider IN ('claude','codex')),
  source_ctm_session_id   TEXT NOT NULL,
  source_agent_session_id TEXT NOT NULL DEFAULT '',
  seed_path               TEXT NOT NULL,
  seed_bytes              INTEGER NOT NULL,
  seed_sha256             TEXT NOT NULL,
  coverage_json           TEXT NOT NULL,
  created_at_ms           INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_session_resume_lineage_source ON session_resume_lineage (source_ctm_session_id, created_at_ms);
CREATE INDEX IF NOT EXISTS idx_session_resume_lineage_path   ON session_resume_lineage (seed_path);

CREATE TABLE IF NOT EXISTS session_action_digest (
  session_id    TEXT NOT NULL,
  turn_id       TEXT NOT NULL,
  source_path   TEXT NOT NULL,
  source_size   INTEGER NOT NULL,
  started_at_ms INTEGER NOT NULL DEFAULT 0,
  ended_at_ms   INTEGER NOT NULL DEFAULT 0,
  calls_total   INTEGER NOT NULL DEFAULT 0,
  errors_total  INTEGER NOT NULL DEFAULT 0,
  output_bytes  INTEGER NOT NULL DEFAULT 0,
  digest_json   TEXT NOT NULL CHECK (length(digest_json) <= 4096),
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (session_id, turn_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_session_action_digest_source ON session_action_digest (source_path);
`;

const DIGEST_CAP = 4096;
const byteLength = (text) => Buffer.byteLength(String(text), 'utf8');

// The manifest's own declaration for this table, read from the committed file the migrator ships.
const MANIFEST_PATH = path.join(__dirname, '..', 'lib', 'migrate', 'column-classes.json');
const DIGEST_COLUMNS = Object.freeze({ turns: ['turn-1', 'turn-2'] });

// The row's `edited` list: the shorter of CTM's caps (EDIT_PATH_CAP 160, MAX_EDITED 20) is enough to
// reach the digest budget, and every path names the legacy home's own `.claude` directory, which is
// exactly what the path map (and therefore the run's alias) rewrites.
function digestDocument(sourceHome, { segments, targetBytes }) {
  const edited = [];
  for (let i = 0; i < segments; i += 1) {
    edited.push({ path: `${sourceHome}/.claude/projects/-Users-owner/padpadpad/transcript-${i}.jsonl`, n: 1, add: 3, rem: 1 });
  }
  const doc = {
    calls: { shell: 4, read: 2, edit: 1, search: 0, web: 0, mcp: 0, agent: 0, other: 0 },
    edited,
    failed: [],
    lastTest: null,
    agents: [],
  };
  // Pad the FIRST path (a real `.claude` path, still a single path segment) until the serialized
  // document is exactly `targetBytes` long. The document is produced by JSON.stringify, so the
  // migrator's own parse/serialize round trip is byte-stable apart from the leaves it rewrites.
  let text = JSON.stringify(doc);
  const pad = targetBytes - byteLength(text);
  assert.ok(pad > 0, `the fixture cannot reach ${targetBytes} bytes from ${byteLength(text)}`);
  doc.edited[0].path = `${doc.edited[0].path}${'p'.repeat(pad)}`;
  text = JSON.stringify(doc);
  assert.equal(byteLength(text), targetBytes);
  assert.ok(text.includes(`${sourceHome}/.claude/`), 'the digest holds a <home>/.claude path');
  return text;
}

// Two sources with two turns each: `over.jsonl` is stored just under the column's 4096-byte cap (so a
// longer alias pushes it over), `under.jsonl` is small (so it stays inside whatever the alias adds).
// One source_path is one digest: CTM replaces every row of a source together
// (lib/transcript-manifest-store.js `replaceDigest`), so a whole group is the unit the migrator drops.
const SOURCES = Object.freeze({
  over: { file: 'transcript-a.jsonl', sessionId: 's-over', segments: 20, digestBytes: 4090 },
  under: { file: 'transcript-b.jsonl', sessionId: 's-under', segments: 1, digestBytes: 512 },
});

// A minimal legacy home: `data/task-manager.db` built from CTM's real v33 DDL, holding two digest
// sources with two turns each. Nothing else is under the home, so the file step has nothing to
// classify but the one database.
function fixture(t, { overDigestBytes = SOURCES.over.digestBytes } = {}) {
  const base = tmpDir(t, 'migrate-digest-cap-');
  const fromHome = path.join(base, 'alice');
  const toHome = path.join(base, 'bob');
  const sourceRoot = path.join(fromHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(toHome, { recursive: true });
  // The legacy default-changed settings, stated explicitly: an --apply refuses an assumed default.
  // These are read-only inputs to the run under test.
  fs.writeFileSync(path.join(dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');

  const sourcePaths = {};
  const db = new DatabaseSync(path.join(dataDir, 'task-manager.db'));
  db.exec(SESSION_DURABILITY_DDL);
  const insert = db.prepare(`INSERT INTO session_action_digest
      (session_id, turn_id, source_path, source_size, started_at_ms, ended_at_ms, calls_total, errors_total, output_bytes, digest_json, updated_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const spec of Object.values(SOURCES)) {
    const sourcePath = `${sourceRoot}/.claude/projects/x/${spec.file}`;
    sourcePaths[spec.file] = sourcePath;
    const targetBytes = spec === SOURCES.over ? overDigestBytes : spec.digestBytes;
    const digest = digestDocument(sourceRoot, { segments: spec.segments, targetBytes });
    for (const turn of DIGEST_COLUMNS.turns) {
      insert.run(spec.sessionId, turn, sourcePath, 10, 1000, 2000, 1, 0, 10, digest, 3000);
    }
  }
  db.close();

  return { base, fromHome, toHome, sourceRoot, dataDir, from: sourceRoot, home: toHome, sourcePaths };
}

// A full apply with every system seam faked. `homedir` is the fixture's HOME: outside
// --sandbox an --apply may only run against the real HOME, and the fixture HOME is the injected
// stand-in.
//
// The quiesce step's down-check reads the supervisor through this same exec seam:
// `launchctl print` exits 0 for a LOADED job and `systemctl --user is-active` prints 'active' only
// while the unit runs, so the fixture models a STOPPED job -- not loaded on darwin, `inactive` on
// linux, the same shape migrate-cli.test.js's own fakeExec uses. A blanket `{ status: 0 }` would
// read as "still running" on darwin and refuse the apply before it copied anything.
function supervisorStoppedExec(file, args = []) {
  if (file === 'launchctl' && args[0] === 'print') return { status: 1, stdout: '', stderr: '' };
  if (file === 'systemctl' && args.includes('is-active')) return { status: 0, stdout: 'inactive\n', stderr: '' };
  return { status: 0, stdout: '', stderr: '' };
}

function applyOptions(f, alias, extra = {}) {
  return {
    from: f.from,
    home: f.home,
    verb: 'apply',
    homedir: f.home,
    pathAliases: [alias],
    integrations: {
      planIntegrations: () => ({ items: [], refusals: [] }),
      applyIntegrations: () => ({ applied: [], backedUp: [] }),
      finalizeIntegrations: () => ({ removed: [] }),
      rollbackIntegrations: () => ({ restored: [] }),
    },
    service: { startService: async () => ({ running: true, pid: 4242 }), stopService: async () => ({ stopped: true }) },
    exec: supervisorStoppedExec,
    log: () => {},
    ...stoppedCheckout(path.dirname(f.home)),
    ...extra,
  };
}

function targetDbPath(f) {
  return path.join(f.toHome, CURRENT.homeDirName, 'data', 'task-manager.db');
}

// Every migrated digest row: `{ session_id, turn_id, source_path, digest_json }`.
function migratedRows(f) {
  const db = new DatabaseSync(targetDbPath(f), { readOnly: true });
  try {
    return db.prepare('SELECT session_id, turn_id, source_path, digest_json FROM session_action_digest ORDER BY session_id, turn_id').all();
  } finally {
    db.close();
  }
}

// The committed manifest with the table's `$regenerable` declaration removed: the same fixture, a
// manifest that does not know the table is derived. `files` is left to the committed file manifest.
function manifestWithoutRegenerable() {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const table = manifest.dbs['task-manager.db'].tables.session_action_digest;
  assert.equal(table.$regenerable.groupBy, 'source_path', 'the committed manifest declares session_action_digest regenerable');
  delete table.$regenerable;
  return manifest;
}

test('a --path-alias that pushes a digest past the v33 CHECK drops the source group for regeneration', async (t) => {
  const f = fixture(t);
  // A much longer home: the alias adds its own growth to every `.claude` path in the digest, so the
  // rewritten cell lands above the column's 4096-byte cap.
  const longerHome = path.join(f.base, 'a-much-longer-home-directory-name-for-the-migrated-owner');
  const alias = `${f.fromHome}=${longerHome}`;
  const logs = [];

  const result = await runMigrate(applyOptions(f, alias, { log: (line) => logs.push(line) }));

  assert.notEqual(result.exitCode, 3, `an internal error: ${result.error && result.error.message}`);
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.ok, true);

  // The dropped group is reported, value-free, and names the table, its grouping column and the
  // declaration's reason.
  assert.equal(result.regenerated.length, 1, JSON.stringify(result.regenerated));
  const [regen] = result.regenerated;
  assert.equal(regen.db, 'task-manager.db');
  assert.equal(regen.table, 'session_action_digest');
  assert.equal(regen.groupBy, 'source_path');
  assert.equal(regen.groups, 1);
  assert.equal(regen.rowsDropped, DIGEST_COLUMNS.turns.length);
  assert.equal(typeof regen.reason, 'string');
  assert.ok(regen.reason.length > 0, 'the regenerated entry carries a reason');
  // The result never carries a cell value: no path of either home appears in the block.
  const serialized = JSON.stringify(result.regenerated);
  assert.equal(serialized.includes(f.fromHome), false, serialized);
  assert.equal(serialized.includes(longerHome), false, serialized);
  // The human output says what happened.
  assert.match(logs.join('\n'), /session_action_digest/, logs.join('\n'));
  assert.match(logs.join('\n'), /regenerat/i, logs.join('\n'));

  // The migrated table is there, without the dropped group and with the second source intact.
  const rows = migratedRows(f);
  const migrated = (name) => `${longerHome}${f.sourcePaths[name].slice(f.fromHome.length)}`;
  assert.deepEqual(
    rows.map((row) => [row.session_id, row.turn_id, row.source_path]),
    DIGEST_COLUMNS.turns.map((turn) => [SOURCES.under.sessionId, turn, migrated(SOURCES.under.file)]),
  );
  for (const row of rows) {
    assert.equal(row.source_path.includes(f.sourcePaths[SOURCES.over.file]), false, 'the over-cap source left no row behind');
    assert.equal(row.source_path.includes(f.sourcePaths[SOURCES.under.file]), false, 'the legacy home is gone from the kept rows');
    assert.ok(byteLength(row.digest_json) <= DIGEST_CAP, `${byteLength(row.digest_json)} bytes`);
    assert.equal(row.digest_json.includes(`${migrated(SOURCES.under.file)}`), false, 'the digest holds no transcript path of its own');
    assert.equal(row.digest_json.includes(migrated(SOURCES.over.file)), false, 'the dropped source is not named by a kept digest');
    assert.equal(row.digest_json.includes(f.sourceRoot), false, 'the legacy home is gone from the rewritten leaf');
  }

  // The independent verifier subtracts the dropped rows and reports them: never a mismatch.
  assert.equal(result.verify.ok, true, JSON.stringify(result.refusals));
  assert.equal(result.verify.mismatches, 0);
});

test('an alias that stays under the cap is unchanged: the rows migrate and nothing is regenerated', async (t) => {
  // 20 `.claude` paths, a home two characters longer: the digest grows by 40 bytes and stays inside
  // its cap, so the rewrite is written exactly as it always was.
  const f = fixture(t, { overDigestBytes: 4000 });
  // A home two characters longer than the digest's own: every rewritten path grows, but the digest
  // stays inside its cap, so the rewrite is written exactly as it always was.
  const slightlyLongerHome = path.join(f.base, `${path.basename(f.fromHome)}xy`);
  const alias = `${f.fromHome}=${slightlyLongerHome}`;

  const result = await runMigrate(applyOptions(f, alias));

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.verify.ok, true, JSON.stringify(result.refusals));
  assert.deepEqual(result.regenerated, []);

  const rows = migratedRows(f);
  assert.equal(rows.length, Object.keys(SOURCES).length * DIGEST_COLUMNS.turns.length, 'every row migrated');
  const migrated = (name) => `${slightlyLongerHome}${f.sourcePaths[name].slice(f.fromHome.length)}`;
  for (const row of rows) {
    assert.ok(byteLength(row.digest_json) <= DIGEST_CAP, `${byteLength(row.digest_json)} bytes`);
    assert.ok([migrated(SOURCES.over.file), migrated(SOURCES.under.file)].includes(row.source_path), row.source_path);
    assert.equal(row.digest_json.includes(`${f.fromHome}/`), false, 'the legacy home is gone from the rewritten cell');
  }
  const parsed = JSON.parse(rows[0].digest_json);
  assert.equal(parsed.edited[0].path.startsWith(`${slightlyLongerHome}/${LEGACY.homeDirName}/.claude/`), true, parsed.edited[0].path);
});

test('a table the manifest does not declare regenerable keeps the named column_constraint refusal', async (t) => {
  const f = fixture(t);
  const longerHome = path.join(f.base, 'a-much-longer-home-directory-name-for-the-migrated-owner');
  const alias = `${f.fromHome}=${longerHome}`;

  const result = await runMigrate(applyOptions(f, alias, { manifests: { columns: manifestWithoutRegenerable() } }));

  assert.notEqual(result.exitCode, 3, `an internal error: ${result.error && result.error.message}`);
  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  assert.equal(result.ok, false);
  assert.deepEqual(result.regenerated, []);
  const refusal = result.refusals.join('\n');
  // The refusal names the table, the column, the row, the constraint and both lengths.
  assert.match(refusal, /task-manager\.db/, refusal);
  assert.match(refusal, /session_action_digest\.digest_json/, refusal);
  assert.match(refusal, /rowid none \(a WITHOUT ROWID table; primary key session_id, turn_id\)/, refusal);
  assert.match(refusal, /4096/, refusal);
  assert.match(refusal, /the rewritten value is \d+ bytes, the original 4090/, refusal);
  // The migrated database is not left behind: the partial copy is removed with the refusal.
  assert.equal(fs.existsSync(targetDbPath(f)), false);

  // The journal is left RESUNABLE, not rolled back and not half-written: the refused step is
  // recorded `started` and never `done`, so a later `--apply` re-runs exactly it -- and the
  // step runner's cleanup (`transform-dbs` -> rm -rf <target>/data) drops the partial copy first.
  const targetRoot = path.join(f.toHome, CURRENT.homeDirName);
  const journal = Journal.readJournal(targetRoot);
  assert.equal(journal.state, undefined, 'the journal is still in flight, so the target can be resumed');
  assert.deepEqual(journal.steps.map((s) => `${s.name}:${s.state}`), ['quiesce:done', 'snapshot:done', 'transform-dbs:started']);
  assert.equal(fs.existsSync(Journal.lockPath(targetRoot)), false, 'the refused run released its lock');
  assert.deepEqual(fs.readdirSync(targetRoot).sort(), ['data', 'migrate']);
  assert.deepEqual(fs.readdirSync(path.join(targetRoot, 'data')), [], 'the refused database left no file behind');
});
