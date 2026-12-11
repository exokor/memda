'use strict';

// The IMPORT FIX,
// proved through the REAL ingest loop over a fixture directory, plus the real recall leg.
//
// The bug this closes: maintenance never rewrites a note's text — it marks a merged note `superseded`
// and leaves it stored (memory/note-dedupe.js). Before the fix `decideVerdict` looked only for
// `status = 'active'` rows, so the next read of the SAME unchanged file found nothing and ADDed a
// second active row for the same content: the maintenance was undone and a duplicate appeared.
//
// Fixture policy: real temp brain via the shared `cloneDb` helper (H-4: one initDb per file, in
// `before`), a real Claude-memory directory, real ingest, no model call. Every id is invented.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { cloneDb } = require('../tests/helpers/temp-brain-db');
const brain = require('../brain.js');
const ingest = require('../loops/ingest');
const ClaudeMemoryAdapter = require('../adapters/claude-memory');
const { decideVerdict, buildEntry, recordMemoryFileKnowledge } = require('../adapters/memory-file-knowledge');
const { runNoteMaintenance } = require('../memory/note-dedupe');

const MARKER = 'ZZ-MARKER-7';
const quiet = { warn: () => {}, log: () => {}, error: () => {} };

let tmpDir;
let root;
let memDir;
let rootNo = 0;
const PROJECT = 'proj-a';

// A Claude Code memory file: frontmatter declares a typed kind, the body is the note text.
const note = (name, description, body = 'Body text.') => `---\nname: ${name}\ndescription: ${description}\nmetadata:\n  type: feedback\n  modified: 2026-10-01T00:00:00.000Z\n---\n\n${body}\n`;
const writeNote = (file, text) => { fs.writeFileSync(path.join(memDir, file), text); };
const adapter = () => new ClaudeMemoryAdapter({ roots: [root] });

// Each test gets its OWN root, so an adapter scan never reads another test's notes.
function freshRoot() {
  rootNo += 1;
  root = path.join(tmpDir, `root-${rootNo}`);
  memDir = path.join(root, PROJECT, 'memory');
  fs.mkdirSync(memDir, { recursive: true });
}

const rows = () => brain.getDb().prepare(
  "SELECT * FROM knowledge WHERE extraction_method = 'memory-file' ORDER BY rowid",
).all();
const activeRows = () => rows().filter((r) => r.status === 'active');
const md = (row) => JSON.parse(row.metadata_json);

// The "read the same file again" trigger: the policy upgrade pass re-derives every
// UNCHANGED file through the adapter's own updateContent callback (adapters/memory-file-adapter.js
// the bounded upgrade pass). The marker this writes is exactly what a cursor written by the
// pre-upgrade code carries, so the next tick re-reads files whose content hash is unchanged.
function forceUpgradePass() {
  const checkpoint = brain.getCheckpoint('ingest:claude-memory');
  const meta = JSON.parse(checkpoint.metadata);
  meta.knowledge_policy_version = 1;
  meta.knowledge_upgrade_after = '';
  brain.upsertCheckpoint('ingest:claude-memory', {
    last_memory_at: checkpoint.last_memory_at, metadata: JSON.stringify(meta),
  });
}

// The caller's trusted binding pair, as brain/agent-memory-recall.js composes it (the scoped search
// this set's caller reaches: brain/knowledge-search.js:291-316).
const scope = () => ({
  session_id: 'S1',
  repository_id: 'R1',
  native_memory: {
    version: 1,
    bindings: [{
      source: 'claude-memory', project: PROJECT, namespaces: [PROJECT],
      repository_id: 'R1', project_paths: [root], roots: [root],
    }],
  },
});

const searchIds = async (query, opts = {}) => (await brain.searchKnowledge({ query, ...opts })).map((row) => row.id);

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-file-maintained-'));
  cloneDb(tmpDir, { brainModule: brain, name: 'brain.db' });
  brain.setOwner('name', 'Test Owner');
  root = path.join(tmpDir, 'projects');
  fs.mkdirSync(root, { recursive: true });
});

after(() => {
  try { brain.closeDb(); } catch { /* expected: db may already be closed */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  // A clean brain per test: no cross-test set, cursor or row survives.
  brain.getDb().exec('DELETE FROM knowledge;');
  brain.getDb().exec('DELETE FROM memories;');
  brain.getDb().exec('DELETE FROM loop_checkpoints;');
  freshRoot();
});

describe('decideVerdict: a stored revision is known whatever its status', () => {
  // The fix in one assertion per branch: an unchanged file is NOT re-added, a changed file IS.
  const memory = (name, project, body, sha) => ({
    id: `mem-${name}-${sha}`,
    memory_type: 'feedback',
    source: 'claude-memory',
    source_id: `${project}/${name}.md`,
    content: `Keep diffs small\n\n${body}`,
    metadata: JSON.stringify({
      name, file: `/roots/${project}/memory/${name}.md`, project,
      content_sha: sha, type: 'feedback',
    }),
  });

  it('is NOOP when only a superseded row holds this exact identity + revision, ADD for a new revision', async () => {
    const project = 'proj-z';
    const entry = (body, sha) => buildEntry(memory('wp9-verdict', project, body, sha), 'Test Owner');
    assert.equal(decideVerdict(entry('Rule one.', 'rev-1')).kind, 'ADD', 'nothing is stored yet');
    await recordMemoryFileKnowledge(memory('wp9-verdict', project, 'Rule one.', 'rev-1'));
    const stored = rows().find((r) => md(r).source_id === `${project}/wp9-verdict.md`);
    assert.equal(stored.status, 'active');

    // Maintenance marks it superseded by an EXISTING note in the same set and never touches its text.
    const peer = brain.insertKnowledge({
      category: 'preference', subject: 'Test Owner', predicate: 'native:peer', object: 'peer',
      extraction_method: 'memory-file',
      metadata_json: JSON.stringify({ source: 'claude-memory', source_id: `${project}/peer.md`, source_project: project, file: `/roots/${project}/memory/peer.md`, source_revision: 'peer-1', body: 'peer body' }),
    });
    brain.supersedeKnowledge(stored.id, peer.id);
    assert.equal(brain.getKnowledge(stored.id).status, 'superseded');

    assert.equal(decideVerdict(entry('Rule one.', 'rev-1')).kind, 'NOOP',
      'the same identity AND revision is already known');
    assert.equal(decideVerdict(entry('Rule two.', 'rev-2')).kind, 'ADD',
      'a changed revision keeps today\'s behaviour');
  });
});

describe('real ingest over a fixture directory, with maintenance in between', () => {
  it('does not re-add a maintenance-superseded note when the unchanged file is read again', async () => {
    // Two typed notes in ONE project with the SAME body: one set, one deterministic merge.
    writeNote('a-note.md', note('a-note', 'Keep diffs small', 'Rule body shared.'));
    writeNote('b-note.md', note('b-note', 'Keep diffs small', 'Rule body shared.'));
    await ingest.runOnce([adapter()]);
    assert.equal(activeRows().length, 2, 'two typed notes derive two rows in one set');
    assert.equal(rows().length, 2);

    // The REAL maintenance runs over the REAL set: the oldest copy survives, the other is superseded.
    const kv = new Map();
    const kvStore = { getKv: (k) => (kv.has(k) ? kv.get(k) : null), setKv: (k, v) => kv.set(k, v) };
    const record = await runNoteMaintenance({
      db: brain.getDb(), kvStore, complete: async () => '[]', nowIso: '2026-11-18T00:00:00.000Z',
      log: quiet, deps: { rank: async () => [] },
    });
    assert.equal(record.superseded.identical, 1, 'one of the two identical copies is superseded');
    assert.equal(activeRows().length, 1, 'exactly one active row survives');
    const survivor = activeRows()[0];
    const superseded = rows().find((r) => r.status === 'superseded');
    assert.equal(superseded.superseded_by, survivor.id, 'the merged note points at its survivor');
    assert.equal(md(superseded).body, md(survivor).body, 'maintenance never rewrote the merged note text');

    // Recall for this set's caller returns the survivor and NOT the superseded note, through the
    // real scoped recall leg.
    const recalled = await searchIds('Keep diffs small', { memoryScope: scope(), status: 'active', limit: 50 });
    assert.ok(recalled.includes(survivor.id), 'the survivor is recalled');
    assert.ok(!recalled.includes(superseded.id), 'the superseded note is not recalled');

    // Read the SAME unchanged files again (the policy upgrade pass re-derives unchanged content).
    forceUpgradePass();
    await ingest.runOnce([adapter()]);
    assert.equal(rows().length, 2, 'no row was added: the superseded note is not re-added');
    assert.equal(activeRows().length, 1, 'still exactly one active row');
    assert.equal(brain.getKnowledge(superseded.id).status, 'superseded', 'the merged note stays superseded');
    assert.equal(brain.getKnowledge(survivor.id).status, 'active');
  });

  it('when the file content changes, the new content is added as today', async () => {
    writeNote('c-note.md', note('c-note', 'Changed content note', 'First revision body.'));
    await ingest.runOnce([adapter()]);
    const first = activeRows().find((r) => r.predicate === 'c-note');
    assert.ok(first, 'the first revision derives a row');

    // A re-read with nothing changed adds nothing (the replay NOOP that predates this package).
    forceUpgradePass();
    await ingest.runOnce([adapter()]);
    assert.equal(rows().filter((r) => r.predicate === 'c-note').length, 1, 'an unchanged replay adds nothing');

    // The file changes: a new revision is added as today.
    writeNote('c-note.md', note('c-note', 'Changed content note', 'Second revision body.'));
    await ingest.runOnce([adapter()]);
    const after = rows().filter((r) => r.predicate === 'c-note');
    assert.equal(after.length, 2, 'the changed content is added as today');
    assert.equal(after.filter((r) => r.status === 'active').length, 1, 'exactly one active revision');
    assert.equal(brain.getKnowledge(first.id).status, 'superseded', 'the old revision is superseded, never deleted');
    const activeBody = md(after.find((r) => r.status === 'active')).body;
    assert.ok(activeBody.includes('Second revision body.'), 'the new content is stored as the note text');
    assert.ok(!activeBody.includes('First revision body.'), 'the old content is not carried into the new row');
  });

  it('a still-stored body is byte-identical after a re-derivation pass', async () => {
    writeNote('d-note.md', note('d-note', `Marker note ${MARKER}`, `A body carrying ${MARKER}.`));
    await ingest.runOnce([adapter()]);
    assert.equal(rows().length, 1);
    const before = rows().map((r) => [r.id, r.object, r.metadata_json, r.status]);

    forceUpgradePass();
    await ingest.runOnce([adapter()]);
    assert.equal(rows().length, before.length, 'no row is deleted or added');
    for (const [id, object, metadataJson, status] of before) {
      const row = brain.getKnowledge(id);
      assert.ok(row, `${id} still exists`);
      assert.equal(row.object, object, `${id} object is unchanged`);
      assert.equal(row.metadata_json, metadataJson, `${id} metadata is unchanged`);
      assert.equal(row.status, status, `${id} status is unchanged`);
    }
    // The fixture really carries the marker, and it is the note's own body that carries it — the row
    // object is the note description, never a maintenance-derived string.
    assert.ok(md(rows()[0]).body.includes(MARKER), 'the note body still carries the marker');
    assert.equal(rows()[0].object, `Marker note ${MARKER}`);
  });
});
