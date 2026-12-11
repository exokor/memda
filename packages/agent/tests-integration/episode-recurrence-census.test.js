'use strict';

/**
 * The
 * read-only episode-recurrence census, bin/episode-recurrence-census.js.
 *
 *   On a fixture with hand-made unit vectors — 7 `project` notes in 3 files forming groups
 *          of sizes 3, 2, 1, 1, the 3-group spanning 2 files — `groups_by_size`, `multi_file_groups`,
 *          `coverage` and the largest group's ids are the hand-computed values, and two `--json`
 *          runs print byte-identical output.
 *   Notes of other types (`feedback`, `user`, `reference`), an inactive note and a note from
 *          another extraction method are excluded from grouping even though they carry the SAME
 *          vector as a group member; a project note with no stored vector is excluded from grouping
 *          and counted in `coverage.vectorless`.
 *   A brain with no `embedding_map` reports `no_vectors` / `no_embedding_map`, a brain whose
 *          `embedding_map` holds no knowledge vector reports `no_vectors` / `empty_embedding_map`,
 *          and a handle sqlite-vec cannot load onto reports `vectors_unavailable` — each exits 0.
 *   The CLI never writes: the fixture's bytes (sha256) are identical after a run, no
 *          `-wal`/`-shm`/`-journal` sidecar appears, `PRAGMA data_version` and the row counts are
 *          unchanged, and the handle the report uses is `{readonly:true}` (a write through it is
 *          refused by SQLite).
 *
 * Everything runs against temp databases under os.tmpdir(); NOTHING here opens, or writes, a live
 * ~/.memda brain and no test binds a port. sqlite-vec readiness is probed in before() and a missing
 * extension skips INSIDE the test body (t.skip()), never through a `{ skip }` option, which is read
 * at registration time.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');

const census = require('../bin/episode-recurrence-census');
const { openReadonly } = require('../bin/memory-usage-report');

const CLI = require.resolve('../bin/episode-recurrence-census.js');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'episode-recurrence-'));

// The shipping local model (embeddings.js EMBEDDING_MODELS['nomic-embed-text']): 768 int8
// dimensions, registry key `ollama` → the vec table `embedding_vec_ollama` the census reads.
const DIM = 768;
const MODEL = 'nomic-embed-text';
const VEC_TABLE = 'embedding_vec_ollama';
// A registry model the fixture's minority note is filed under but NOT embedded as.
const OTHER_MODEL = 'voyage-3-lite';

const BRAIN_DDL = `
  CREATE TABLE knowledge (
    id TEXT PRIMARY KEY, category TEXT, subject TEXT, predicate TEXT, object TEXT,
    first_seen TEXT, last_confirmed TEXT, status TEXT, extraction_method TEXT, metadata_json TEXT);
  CREATE TABLE embedding_map (
    rowid INTEGER PRIMARY KEY AUTOINCREMENT, entity_id TEXT NOT NULL, entity_type TEXT NOT NULL,
    model TEXT NOT NULL, created_at TEXT, UNIQUE(entity_id, model));
  CREATE TABLE brain_row_clock (
    table_name TEXT NOT NULL, row_id TEXT NOT NULL, updated_at TEXT NOT NULL,
    origin_instance_id TEXT NOT NULL DEFAULT '', PRIMARY KEY (table_name, row_id));
`;
const KNOWLEDGE_ONLY_DDL = `
  CREATE TABLE knowledge (
    id TEXT PRIMARY KEY, category TEXT, subject TEXT, predicate TEXT, object TEXT,
    first_seen TEXT, last_confirmed TEXT, status TEXT, extraction_method TEXT, metadata_json TEXT);
`;

// A unit vector on one axis, optionally leaning towards the next axis: two vectors on the SAME axis
// are cosine 1 apart, a 0.1 lean is 1/sqrt(1.01) ≈ 0.995, and vectors on DIFFERENT axes are
// orthogonal (cosine 0). So the three groups below are separated by construction, not by luck.
function axisVector(axis, lean) {
  const vector = new Array(DIM).fill(0);
  vector[axis] = 1;
  if (lean !== undefined) vector[axis + 1] = lean;
  return vector;
}

// The fixture corpus. `vector` (with its embedding_map row under MODEL) is what makes a note
// groupable; `otherModel` files a map row under a model the census did not choose.
//
// a1/a2/a3 (group of 3, spanning notes/alpha.md + notes/beta.md), b1/b2 (group of 2), c1 and d1
// (two singletons) = 7 groupable project notes; v1 has no map row at all and o1 is filed only
// under OTHER_MODEL — both are excluded from grouping and both are counted in coverage.
//
// f1/u1/r1/s1/g1 carry the SAME vector as group a on purpose: if the type, status or
// extraction-method filter ever stopped applying, they would inflate that group to 8.
const NOTES = [
  { id: 'a1', type: 'project', status: 'active', method: 'memory-file', firstSeen: '2026-11-01', file: 'notes/alpha.md', summary: 'episode alpha, first telling', vector: axisVector(0) },
  { id: 'a2', type: 'project', status: 'active', method: 'memory-file', firstSeen: '2026-11-02', file: 'notes/alpha.md', summary: 'episode alpha, same file again', vector: axisVector(0) },
  { id: 'a3', type: 'project', status: 'active', method: 'memory-file', firstSeen: '2026-11-03', file: 'notes/beta.md', summary: 'episode alpha, retold in another file', vector: axisVector(0, 0.1) },
  { id: 'b1', type: 'project', status: 'active', method: 'memory-file', firstSeen: '2026-11-04', file: 'notes/beta.md', summary: 'episode beta, first telling', vector: axisVector(4) },
  { id: 'b2', type: 'project', status: 'active', method: 'memory-file', firstSeen: '2026-11-05', file: 'notes/beta.md', summary: 'episode beta, retold', vector: axisVector(4, 0.1) },
  { id: 'c1', type: 'project', status: 'active', method: 'memory-file', firstSeen: '2026-11-06', file: 'notes/gamma.md', summary: 'episode gamma, alone', vector: axisVector(6) },
  { id: 'd1', type: 'project', status: 'active', method: 'memory-file', firstSeen: '2026-11-07', file: 'notes/gamma.md', summary: 'episode delta, alone', vector: axisVector(7) },
  { id: 'v1', type: 'project', status: 'active', method: 'memory-file', firstSeen: '2026-11-08', file: 'notes/delta.md', summary: 'episode epsilon, never embedded' },
  { id: 'o1', type: 'project', status: 'active', method: 'memory-file', firstSeen: '2026-11-09', file: 'notes/delta.md', summary: 'episode zeta, another model', otherModel: true },
  { id: 'f1', type: 'feedback', status: 'active', method: 'memory-file', firstSeen: '2026-11-10', file: 'notes/alpha.md', summary: 'a feedback note, not an episode', vector: axisVector(0) },
  { id: 'u1', type: 'user', status: 'active', method: 'memory-file', firstSeen: '2026-11-11', file: 'notes/alpha.md', summary: 'a user note, not an episode', vector: axisVector(0) },
  { id: 'r1', type: 'reference', status: 'active', method: 'memory-file', firstSeen: '2026-11-12', file: 'notes/alpha.md', summary: 'a reference note, not an episode', vector: axisVector(0) },
  { id: 's1', type: 'project', status: 'superseded', method: 'memory-file', firstSeen: '2026-11-13', file: 'notes/alpha.md', summary: 'a superseded project note', vector: axisVector(0) },
  { id: 'g1', type: 'project', status: 'active', method: 'agent-memory', firstSeen: '2026-11-14', file: 'notes/alpha.md', summary: 'an extracted project note, not an imported file note', vector: axisVector(0) },
];

function insertKnowledge(db, note) {
  db.prepare(`INSERT INTO knowledge
    (id, category, subject, predicate, object, first_seen, last_confirmed, status, extraction_method, metadata_json)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
    note.id, 'work', 'the project', `note ${note.id}`, note.summary || null,
    note.firstSeen, note.firstSeen, note.status, note.method,
    JSON.stringify({ type: note.type, file: note.file, project: 'fixture-project' }),
  );
}

/** A brain fixture with real vec0 rows, loaded the way embeddings.js loads them on a writer. */
function createBrainFixture(file) {
  const db = new Database(file);
  require('sqlite-vec').load(db);
  db.exec(BRAIN_DDL);
  db.exec(`CREATE VIRTUAL TABLE ${VEC_TABLE} USING vec0(embedding int8[${DIM}])`);
  const map = db.prepare('INSERT INTO embedding_map (entity_id, entity_type, model, created_at) VALUES (?,?,?,?)');
  const vec = db.prepare(`INSERT INTO ${VEC_TABLE} (rowid, embedding) VALUES (?, vec_quantize_int8(vec_f32(?), 'unit'))`);
  for (const note of NOTES) {
    insertKnowledge(db, note);
    if (note.vector) {
      // vec0 primary keys bind as BigInt (embeddings.js:1382-1384 does exactly this).
      const rowid = map.run(note.id, 'knowledge', MODEL, note.firstSeen).lastInsertRowid;
      vec.run(BigInt(rowid), JSON.stringify(note.vector));
    }
    if (note.otherModel) map.run(note.id, 'knowledge', OTHER_MODEL, note.firstSeen);
  }
  db.close();
  return file;
}

/** A brain that has no embedding_map at all (a box that never embedded anything). */
function createVectorlessFixture(file) {
  const db = new Database(file);
  db.exec(KNOWLEDGE_ONLY_DDL);
  for (const note of NOTES) insertKnowledge(db, note);
  db.close();
  return file;
}

/** A brain whose embedding_map exists but holds no knowledge vector. */
function createEmptyMapFixture(file) {
  const db = new Database(file);
  db.exec(BRAIN_DDL);
  for (const note of NOTES) insertKnowledge(db, note);
  db.prepare('INSERT INTO embedding_map (entity_id, entity_type, model, created_at) VALUES (?,?,?,?)')
    .run('some-memory', 'memory', MODEL, '2026-11-01');
  db.close();
  return file;
}

function runCli(args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// The 7 groupable project notes and the buckets the fixture was built to produce.
const EXPECTED_COVERAGE = Object.freeze({ notes: 9, with_vector: 7, other_model: 1, vectorless: 1 });
const EXPECTED_GROUPS_BY_SIZE = Object.freeze({ 1: 2, 2: 1, 3: 1 });

const fixture = {};
let vecReady = false;
let vecSkipReason = '';

/** The extension is probed once: a box without it still runs the no_vectors cases below. */
function probeSqliteVec() {
  const db = new Database(':memory:');
  try {
    require('sqlite-vec').load(db);
    vecReady = true;
    return null;
  } catch (err) {
    vecReady = false;
    return err;
  } finally {
    db.close();
  }
}

before(() => {
  const vecError = probeSqliteVec();
  vecSkipReason = `sqlite-vec unavailable (${vecError && vecError.message})`;
  fixture.noMap = createVectorlessFixture(path.join(TMP_ROOT, 'brain-no-map.db'));
  fixture.emptyMap = createEmptyMapFixture(path.join(TMP_ROOT, 'brain-empty-map.db'));
  fixture.brain = vecReady ? createBrainFixture(path.join(TMP_ROOT, 'brain.db')) : null;
});

after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe('episode-recurrence-census: grouping', () => {
  it('groups the fixture into sizes 3/2/1/1 with the 3-group spanning two files', (t) => {
    if (!vecReady) return t.skip(vecSkipReason);
    const db = openReadonly(fixture.brain);
    let report = null;
    try {
      report = census.buildReport(db, { brainPath: fixture.brain });
    } finally {
      db.close();
    }

    assert.equal(report.status, census.STATUS.ok);
    assert.equal(report.model, MODEL);
    assert.deepEqual(report.models, { [MODEL]: 7, [OTHER_MODEL]: 1 });
    assert.deepEqual(report.coverage, EXPECTED_COVERAGE);
    assert.deepEqual(report.groups_by_size, EXPECTED_GROUPS_BY_SIZE);
    assert.equal(report.groups_total, 4);
    assert.equal(report.multi_file_groups, 1);
    assert.equal(report.capped, false);
    assert.equal(report.scanned, 9);
    assert.equal(report.notes_matched, 9);
    assert.equal(report.threshold, census.SIMILARITY_THRESHOLD);

    // Largest group first, then by its lowest id: [a1,a2,a3] (3, two files), [b1,b2], [c1], [d1].
    assert.deepEqual(report.largest_groups.map((group) => group.ids), [
      ['a1', 'a2', 'a3'],
      ['b1', 'b2'],
      ['c1'],
      ['d1'],
    ]);
    assert.deepEqual(report.largest_groups[0].files, ['notes/alpha.md', 'notes/beta.md']);
    assert.equal(report.largest_groups[0].multi_file, true);
    assert.equal(report.largest_groups[0].size, 3);
    assert.equal(report.largest_groups[1].multi_file, false);
    // The group's text is the notes' own summaries, ordered with the ids.
    assert.deepEqual(report.largest_groups[0].members.map((member) => member.id), ['a1', 'a2', 'a3']);
    assert.equal(report.largest_groups[0].members[0].summary, 'episode alpha, first telling');
  });

  it('the CLI --json output is byte-identical across two runs, and matches buildReport', (t) => {
    if (!vecReady) return t.skip(vecSkipReason);
    const first = runCli(['--brain', fixture.brain, '--json']);
    const second = runCli(['--brain', fixture.brain, '--json']);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(first.stderr, '');
    assert.equal(first.stdout, second.stdout, 'two runs over one brain must print identical bytes');

    const parsed = JSON.parse(first.stdout);
    const db = openReadonly(fixture.brain);
    try {
      assert.deepEqual(parsed, census.buildReport(db, { brainPath: fixture.brain }));
    } finally {
      db.close();
    }
  });

  it('caps the scan at --limit and says so, newest first by first_seen', (t) => {
    if (!vecReady) return t.skip(vecSkipReason);
    const result = runCli(['--brain', fixture.brain, '--limit', '3', '--json']);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.limit, 3);
    assert.equal(report.capped, true);
    assert.equal(report.notes_matched, 9, 'the cap must not hide how many notes matched');
    assert.equal(report.scanned, 3);
    // The three newest project notes: o1 (11-09, filed under the other model), v1 (11-08, no
    // vector) and d1 (11-07, alone on its own axis) — d1 is the only group, and it is a singleton.
    assert.deepEqual(report.coverage, { notes: 3, with_vector: 1, other_model: 1, vectorless: 1 });
    assert.deepEqual(report.largest_groups.map((group) => group.ids), [['d1']]);
  });

  it('other types, inactive notes and other extraction methods never join a group', (t) => {
    if (!vecReady) return t.skip(vecSkipReason);
    const db = openReadonly(fixture.brain);
    let report = null;
    try {
      report = census.buildReport(db, { brainPath: fixture.brain });
    } finally {
      db.close();
    }
    const grouped = new Set(report.largest_groups.flatMap((group) => group.ids));
    for (const excluded of ['f1', 'u1', 'r1', 's1', 'g1', 'v1', 'o1']) {
      assert.equal(grouped.has(excluded), false, `${excluded} must never be grouped`);
    }
    assert.equal(grouped.size, 7, 'exactly the seven project notes with a stored vector');
    // The text report states the same numbers.
    const text = census.renderText(report);
    assert.match(text, /coverage: notes=9 with_vector=7 other_model=1 vectorless=1/);
    assert.match(text, /groups: total=4 multi_file=1/);
  });

  it('the textual output names the model, the cap and the largest group', (t) => {
    if (!vecReady) return t.skip(vecSkipReason);
    const result = runCli(['--brain', fixture.brain]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^# episode-recurrence-census/);
    assert.match(result.stdout, /model: nomic-embed-text {2}models: nomic-embed-text=7, voyage-3-lite=1/);
    assert.match(result.stdout, /notes matched: 9 \(scanned 9\)/);
    assert.match(result.stdout, / {2}3: 1/);
    assert.match(result.stdout, /a1 {2}episode alpha, first telling/);
  });
});

describe('episode-recurrence-census: degradation exits 0', () => {
  it('a brain with no embedding_map reports no_vectors', () => {
    const result = runCli(['--brain', fixture.noMap, '--json']);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.status, 'no_vectors');
    assert.equal(report.reason, 'no_embedding_map');
    assert.equal(report.coverage.notes, 9);
    assert.equal(report.coverage.with_vector, 0);
    assert.equal(report.groups_total, 0);
    const text = runCli(['--brain', fixture.noMap]);
    assert.match(text.stdout, /status: no_vectors/);
    assert.match(text.stdout, /reason: no_embedding_map/);
  });

  it('an embedding_map with no knowledge vector reports no_vectors', () => {
    const report = (() => {
      const db = openReadonly(fixture.emptyMap);
      try {
        return census.buildReport(db, { brainPath: fixture.emptyMap });
      } finally {
        db.close();
      }
    })();
    assert.equal(report.status, 'no_vectors');
    assert.equal(report.reason, 'empty_embedding_map');
    assert.deepEqual(report.groups_by_size, {});
  });

  it('a handle sqlite-vec cannot load onto reports vectors_unavailable', (t) => {
    if (!vecReady) return t.skip(vecSkipReason);
    const db = openReadonly(fixture.brain);
    try {
      const report = census.buildReport(db, {
        brainPath: fixture.brain,
        loadVec: () => ({ ok: false, reason: 'module_not_found' }),
      });
      assert.equal(report.status, 'vectors_unavailable');
      assert.equal(report.reason, 'module_not_found');
      assert.equal(report.coverage.with_vector, 0);
      assert.match(census.renderText(report), /status: vectors_unavailable/);
    } finally {
      db.close();
    }
    // The real loader is the healthy path on this fixture: the seam only ever simulates a refusal.
    const real = openReadonly(fixture.brain);
    try {
      assert.deepEqual(census.loadSqliteVec(real), { ok: true });
    } finally {
      real.close();
    }
  });

  it('a process that cannot resolve sqlite-vec exits 0 with vectors_unavailable', (t) => {
    if (!vecReady) return t.skip(vecSkipReason);
    // Not a seam this time: the child process genuinely cannot resolve the extension, which is the
    // box this test targets. The census must degrade, not throw and not invent a report.
    const stub = path.join(TMP_ROOT, `block-sqlite-vec-${process.pid}.js`);
    fs.writeFileSync(stub, [
      "'use strict';",
      'const Module = require("node:module");',
      'const realLoad = Module._load;',
      'Module._load = function patchedLoad(request, parent, isMain) {',
      '  if (request === "sqlite-vec") {',
      '    const error = new Error("Cannot find module \'sqlite-vec\'");',
      "    error.code = 'MODULE_NOT_FOUND';",
      '    throw error;',
      '  }',
      '  return realLoad.call(this, request, parent, isMain);',
      '};',
      '',
    ].join('\n'));

    const blocked = spawnSync(process.execPath, ['--require', stub, CLI, '--brain', fixture.brain, '--json'], { encoding: 'utf8' });
    assert.equal(blocked.status, 0, blocked.stderr);
    const report = JSON.parse(blocked.stdout);
    assert.equal(report.status, 'vectors_unavailable');
    assert.equal(report.reason, 'module_not_found');
    assert.equal(report.coverage.notes, 9, 'the note scan still happens without the extension');
    assert.equal(report.groups_total, 0);
    assert.match(runCli(['--brain', fixture.brain]).stdout, /status: ok/, 'the same brain groups fine without the stub');
  });
});

describe('episode-recurrence-census: never writes', () => {
  it('the fixture is byte-identical after a run, with no sidecar and no data_version bump', (t) => {
    if (!vecReady) return t.skip(vecSkipReason);
    const before = { sha: sha256(fixture.brain), bytes: fs.statSync(fixture.brain).size };
    const reader = openReadonly(fixture.brain);
    require('sqlite-vec').load(reader); // the vec0 table is unreadable without the extension
    const beforeVersion = reader.pragma('data_version', { simple: true });
    const beforeCounts = {
      knowledge: reader.prepare('SELECT COUNT(*) AS n FROM knowledge').get().n,
      map: reader.prepare('SELECT COUNT(*) AS n FROM embedding_map').get().n,
      vec: reader.prepare(`SELECT COUNT(*) AS n FROM ${VEC_TABLE}`).get().n,
    };
    reader.close();

    const result = runCli(['--brain', fixture.brain, '--json']);
    assert.equal(result.status, 0, result.stderr);

    assert.equal(sha256(fixture.brain), before.sha, 'the brain fixture must be byte-identical');
    assert.equal(fs.statSync(fixture.brain).size, before.bytes);
    for (const suffix of ['-wal', '-shm', '-journal']) {
      assert.equal(fs.existsSync(fixture.brain + suffix), false, `no ${suffix} sidecar may appear`);
    }
    const after = openReadonly(fixture.brain);
    require('sqlite-vec').load(after);
    try {
      assert.equal(after.pragma('data_version', { simple: true }), beforeVersion);
      assert.equal(after.prepare('SELECT COUNT(*) AS n FROM knowledge').get().n, beforeCounts.knowledge);
      assert.equal(after.prepare('SELECT COUNT(*) AS n FROM embedding_map').get().n, beforeCounts.map);
      assert.equal(after.prepare(`SELECT COUNT(*) AS n FROM ${VEC_TABLE}`).get().n, beforeCounts.vec);
      assert.equal(after.readonly, true);
      assert.throws(() => after.exec('CREATE TABLE census_stray (a)'), /readonly|read-only|attempt to write/i);
    } finally {
      after.close();
    }
  });

  it('--help exits 0 and a malformed flag exits 2 without touching a brain', () => {
    const help = runCli(['--help']);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /^usage: node packages\/agent\/bin\/episode-recurrence-census\.js/);
    const bad = runCli(['--limit', 'zero']);
    assert.equal(bad.status, census.EXIT.usage);
    assert.match(bad.stderr, /--limit needs a positive integer/);
  });
});
