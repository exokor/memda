'use strict';

// Knowledge graph: Claude Code auto-memory files as a source + frontmatter parser.

const { describe, it, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const crypto = require('crypto');

const { cloneDb } = require('../tests/helpers/temp-brain-db');
const brain = require('../brain.js');
const ingest = require('../loops/ingest');
const ClaudeMemoryAdapter = require('../adapters/claude-memory');
const CodexMemoryAdapter = require('../adapters/codex-memory');
const { parseFrontmatter, splitJournal } = require('../adapters/memory-files-common');
const memoryFileKnowledge = require('../adapters/memory-file-knowledge');
const { buildEntry, decideVerdict, recordMemoryFileKnowledge, retractMemoryFileKnowledge, isEligibleNativeNote } = memoryFileKnowledge;
const { RAW_MAX } = require('../brain/agent-memory-native'); // RAW_MAX: the stored body bound

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');

let tmpDir;
let root;
let memDir;

function note(name, type, description, body = 'Body text.') {
  return `---\nname: ${name}\ndescription: ${description}\nmetadata:\n  type: ${type}\n  modified: 2026-10-01T00:00:00.000Z\n---\n\n${body}\n`;
}
const memories = () => brain.getDb().prepare("SELECT * FROM memories WHERE source = 'claude-memory'").all();
const knowledge = () => brain.getDb().prepare("SELECT * FROM knowledge WHERE extraction_method = 'memory-file'").all();

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-memory-adapter-'));
  cloneDb(tmpDir, { brainModule: brain, name: 'brain.db' });
  brain.setOwner('name', 'Test Owner');
  root = path.join(tmpDir, 'projects');
  memDir = path.join(root, 'proj-a', 'memory');
  fs.mkdirSync(memDir, { recursive: true });
  fs.writeFileSync(path.join(memDir, 'MEMORY.md'), '# index\n- [a](a-project.md)\n');
  fs.writeFileSync(path.join(memDir, 'a-project.md'), note('a-project', 'project', 'A project fact'));
  fs.writeFileSync(path.join(memDir, 'b-feedback.md'), note('prefer-small-diffs', 'feedback', 'Keep diffs small', 'Rule.\n\n**Why:** reviews stall on big diffs.\n\n**How to apply:** split work into commits.\n'));
  fs.writeFileSync(path.join(memDir, 'c-reference.md'), note('c-reference', 'reference', 'Where docs live'));
});

after(() => {
  try { brain.closeDb(); } catch { /* expected: db may already be closed */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('frontmatter parser', () => {
  it('handles quoted descriptions with colons and the metadata block', () => {
    const { attrs, body } = parseFrontmatter('---\nname: x\ndescription: "a: b, c"\nmetadata:\n  type: user\n---\nhello');
    assert.equal(attrs.description, 'a: b, c');
    assert.equal(attrs.type, 'user');
    assert.equal(body, 'hello');
  });
  it('tolerates a missing metadata block', () => {
    const { attrs } = parseFrontmatter('---\nname: x\ndescription: d\n---\nbody');
    assert.deepEqual(attrs, { name: 'x', description: 'd' });
  });
  it('returns the whole text when there is no frontmatter', () => {
    assert.deepEqual(parseFrontmatter('just text'), { attrs: {}, body: 'just text' });
  });
  it('splits journal entries on dated headers', () => {
    const parts = splitJournal('# t\n## 2026-10-01 — One\nbody1\n## 2026-10-02 - Two\nbody2');
    assert.deepEqual(parts.map((p) => [p.date, p.title, p.body]), [['2026-10-01', 'One', 'body1'], ['2026-10-02', 'Two', 'body2']]);
  });
});

describe('claude-memory adapter through ingest.runOnce', () => {
  const adapter = () => new ClaudeMemoryAdapter({ roots: [root] });

  it('inserts topic files (not MEMORY.md) and one knowledge row per typed note', async () => {
    await ingest.runOnce([adapter()]);
    const rows = memories();
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map((r) => r.memory_type).sort(), ['feedback', 'project', 'reference']);
    // All four declared native kinds derive deterministically, so each of the three typed topic
    // files (feedback/user -> preference, project/reference -> work) derives its own document row.
    const k = knowledge();
    assert.equal(k.length, 3);
    assert.deepEqual(k.filter((row) => row.status === 'active').map((row) => row.category).sort(), ['preference', 'work', 'work']);
    const feedbackRow = k.find((row) => row.predicate === 'prefer-small-diffs');
    assert.equal(feedbackRow.category, 'preference');
    assert.equal(JSON.parse(feedbackRow.metadata_json).how_to_apply, 'split work into commits.');
    assert.deepEqual(JSON.parse(feedbackRow.source_memory_ids), [rows.find((r) => r.memory_type === 'feedback').id]);
  });

  it('no claude-memory memory is selected by listMemories({ extractionRetryable: true })', () => {
    assert.deepEqual(brain.listMemories({ extractionRetryable: true }).filter((m) => m.source === 'claude-memory'), []);
  });

  it('an edited feedback note updates the memory and leaves one active row for the predicate', async () => {
    const file = path.join(memDir, 'b-feedback.md');
    fs.writeFileSync(file, note('prefer-small-diffs', 'feedback', 'Keep diffs tiny', 'Rule.\n\n**Why:** reviews stall.\n\n**How to apply:** one concern per commit.\n'));
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(file, future, future);
    await ingest.runOnce([adapter()]);
    const mem = memories().find((r) => r.source_id === 'proj-a/b-feedback.md');
    assert.match(mem.content, /Keep diffs tiny/);
    assert.equal(memories().length, 3);
    const active = knowledge().filter((r) => r.status === 'active');
    assert.equal(active.length, 3, 'each typed topic file keeps exactly one active document row');
    const feedback = active.find((r) => r.predicate === 'prefer-small-diffs');
    assert.equal(feedback.object, 'Keep diffs tiny');
    assert.equal(JSON.parse(feedback.metadata_json).how_to_apply, 'one concern per commit.');
  });

  it('an unchanged poll writes nothing new', async () => {
    const before = knowledge().length;
    await ingest.runOnce([adapter()]);
    assert.equal(knowledge().length, before);
    assert.equal(memories().length, 3);
  });

  it('a deleted file is tombstoned like a Slack/iMessage unsend (row kept, content [unsent])', async () => {
    fs.unlinkSync(path.join(memDir, 'c-reference.md'));
    await ingest.runOnce([adapter()]);
    const row = memories().find((r) => r.source_id === 'proj-a/c-reference.md');
    assert.equal(row.content, '[unsent]');
    assert.equal(JSON.parse(row.metadata).unsent, 1);
  });

  it('deleting the feedback file retracts its memory-file knowledge row', async () => {
    assert.equal(knowledge().filter((r) => r.status === 'active').length, 2, 'the project note still keeps its document');
    fs.unlinkSync(path.join(memDir, 'b-feedback.md'));
    await ingest.runOnce([adapter()]);
    assert.equal(memories().find((r) => r.source_id === 'proj-a/b-feedback.md').content, '[unsent]');
    assert.equal(knowledge().filter((r) => r.status === 'active').length, 1);
    assert.equal(knowledge().filter((r) => r.status === 'retracted').length, 2);
  });
});

// File lifecycle: a native note carries its full readable body and a source-scoped identity, so
// the same note name in two projects never merges and a metadata-only correction survives as a successor.
describe('memory-file knowledge: scope, full revision and idempotency', () => {
  let seq = 0;
  const activeRows = (predicate) => brain.findKnowledge({ subject: 'Test Owner', predicate, status: 'active', limit: 40 })
    .filter((row) => row.extraction_method === 'memory-file');
  const md = (row) => JSON.parse(row.metadata_json);

  // A synthetic Claude-memory row: the shape ingest hands to recordMemoryFileKnowledge (a memories row
  // with content + the adapter's metadata JSON).
  function note({ name, description, project = 'proj-1', file = 'note.md', why = null, how = null, body = '', revision = null }) {
    seq += 1;
    const content = [description, '', why ? `**Why:** ${why}` : null, '', how ? `**How to apply:** ${how}` : null, '', body]
      .filter((line) => line !== null).join('\n').trim();
    const meta = {
      name,
      description,
      file: `/roots/${project}/memory/${file}`,
      content_sha: revision || sha(content),
    };
    if (project !== null) meta.project = project;
    return { id: `mem-${seq}`, memory_type: 'feedback', source: 'claude-memory', source_id: `${project}/${file}`, content, metadata: JSON.stringify(meta) };
  }

  it('the same note name in two projects is two independent facts', async () => {
    await recordMemoryFileKnowledge(note({ name: 'wp1-two-projects', description: 'fact from project one' }));
    await recordMemoryFileKnowledge(note({ name: 'wp1-two-projects', description: 'fact from project two', project: 'proj-2' }));
    const rows = activeRows('wp1-two-projects');
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => r.object).sort(), ['fact from project one', 'fact from project two']);
    assert.deepEqual(rows.map((r) => md(r).source_project).sort(), ['proj-1', 'proj-2']);
  });

  it('unchanged description with a changed Why/How-to-apply creates a successor retaining the new detail', async () => {
    await recordMemoryFileKnowledge(note({ name: 'wp1-metadata-only', description: 'Keep diffs small', why: 'reviews stall', how: 'split commits' }));
    const updated = note({ name: 'wp1-metadata-only', description: 'Keep diffs small', why: 'reviews stall on big diffs', how: 'one concern per commit' });
    await recordMemoryFileKnowledge(updated);
    const rows = activeRows('wp1-metadata-only');
    assert.equal(rows.length, 1, 'the old row is superseded, not duplicated');
    assert.equal(rows[0].object, 'Keep diffs small');
    assert.equal(md(rows[0]).why, 'reviews stall on big diffs');
    assert.equal(md(rows[0]).how_to_apply, 'one concern per commit');
    assert.equal(md(rows[0]).source_revision, JSON.parse(updated.metadata).content_sha);
    assert.match(md(rows[0]).body, /reviews stall on big diffs/);
  });

  it('replaying identical content and source is a no-op with no confirmation inflation', async () => {
    const first = note({ name: 'wp1-replay', description: 'Replayable fact', why: 'w', how: 'h' });
    await recordMemoryFileKnowledge(first);
    const before = activeRows('wp1-replay');
    assert.equal(before.length, 1);
    const result = await recordMemoryFileKnowledge(note({ name: 'wp1-replay', description: 'Replayable fact', why: 'w', how: 'h' }));
    assert.deepEqual(result, { added: 0, confirmed: 0, superseded: 0 });
    const after = activeRows('wp1-replay');
    assert.equal(after.length, 1);
    assert.equal(after[0].id, before[0].id);
    assert.equal(after[0].times_confirmed, before[0].times_confirmed);
  });

  it('does not merge two distinct files in one project that share a title', async () => {
    await recordMemoryFileKnowledge(note({ name: 'wp1-two-files', description: 'first file fact', file: 'one.md' }));
    await recordMemoryFileKnowledge(note({ name: 'wp1-two-files', description: 'second file fact', file: 'two.md' }));
    const rows = activeRows('wp1-two-files');
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => md(r).source_id).sort(), ['proj-1/one.md', 'proj-1/two.md']);
  });

  it('never matches an unknown project namespace against a named one', async () => {
    await recordMemoryFileKnowledge(note({ name: 'wp1-null-project', description: 'named project fact' }));
    const unnamed = { id: 'mem-null-project', memory_type: 'feedback', content: 'unnamed fact\n', metadata: JSON.stringify({ name: 'wp1-null-project', description: 'no project fact', content_sha: sha('unnamed') }) };
    const entry = buildEntry(unnamed, 'Test Owner');
    assert.equal(entry.metadata.source_project, null);
    assert.equal(decideVerdict(entry).kind, 'ADD');
    await recordMemoryFileKnowledge(unnamed);
    const rows = activeRows('wp1-null-project');
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => md(r).source_project).sort(), [null, 'proj-1'].sort());
  });

  it('upgrades a legacy row (no body/revision) once, then treats the same revision as a no-op', async () => {
    const { id: legacyId } = brain.insertKnowledge({
      category: 'preference', subject: 'Test Owner', predicate: 'wp1-legacy', object: 'Legacy fact', confidence: 0.7,
      extraction_method: 'memory-file', source_memory_ids: JSON.stringify(['old-mem']),
      metadata_json: JSON.stringify({ file: '/roots/proj-1/memory/legacy.md', project: 'proj-1', why: 'old why', how_to_apply: 'old how' }),
    });
    const upgraded = note({ name: 'wp1-legacy', description: 'Legacy fact', file: 'legacy.md', why: 'new why', how: 'new how' });
    await recordMemoryFileKnowledge(upgraded);
    const active = activeRows('wp1-legacy');
    assert.equal(active.length, 1);
    assert.equal(md(active[0]).source_revision, JSON.parse(upgraded.metadata).content_sha);
    assert.equal(md(active[0]).why, 'new why');
    assert.equal(brain.getKnowledge(legacyId).status, 'superseded');
    await recordMemoryFileKnowledge(note({ name: 'wp1-legacy', description: 'Legacy fact', file: 'legacy.md', why: 'new why', how: 'new how' }));
    const after = activeRows('wp1-legacy');
    assert.equal(after.length, 1);
    assert.equal(after[0].id, active[0].id);
    assert.equal(after[0].times_confirmed, active[0].times_confirmed);
  });

  it('stores a body up to the raw-file bound whole and declares truncation only above it', () => {
    // The stored body bound IS the
    // 64 KiB raw-file bound the proof already enforces, so a 9,013-char note is stored WHOLE. (9,013 =
    // 'Long body' + the composer's four newlines + 9,000 x's — see the note() helper above.)
    const long = buildEntry(note({ name: 'wp1-body-long', description: 'Long body', file: 'long.md', body: 'x'.repeat(9000) }), 'Test Owner');
    assert.equal(long.metadata.body.length, 9013, 'the whole body is stored, not a prefix cut at 8,000');
    assert.equal(long.metadata.body_truncated, false);
    assert.ok(long.metadata.body.endsWith('x'.repeat(500)), 'the tail of the body survives (nothing was dropped)');

    // Over RAW_MAX: still a declared, typed omission rather than a silent clip. In production the raw read
    // refuses such a file first (`source_too_large`), so this branch is exercised directly here.
    const over = buildEntry(note({ name: 'wp1-body-over', description: 'Over body', file: 'over.md', body: 'y'.repeat(RAW_MAX) }), 'Test Owner');
    assert.equal(over.metadata.body.length, RAW_MAX);
    assert.equal(over.metadata.body_truncated, true);

    const short = buildEntry(note({ name: 'wp1-body-short', description: 'Short body', file: 'short.md' }), 'Test Owner');
    assert.equal(short.metadata.body_truncated, false);
    assert.equal(short.metadata.source_id, 'proj-1/short.md');
    assert.equal(short.metadata.source_project, 'proj-1');
    assert.ok(short.metadata.source_revision);
    assert.equal(short.confidence, 0.7);
  });

  it('retracts only the row whose originating file is deleted', async () => {
    const a = note({ name: 'wp1-delete', description: 'deleted file fact' });
    const b = note({ name: 'wp1-delete', description: 'surviving file fact', project: 'proj-2' });
    await recordMemoryFileKnowledge(a);
    await recordMemoryFileKnowledge(b);
    assert.equal(activeRows('wp1-delete').length, 2);
    assert.equal(await retractMemoryFileKnowledge(a), 1);
    const left = activeRows('wp1-delete');
    assert.equal(left.length, 1);
    assert.equal(md(left[0]).source_project, 'proj-2');
  });
});

// Native note lifecycle for BOTH native sources, driven through ingest.runOnce with explicit
// temporary roots. A typed Codex note derives a row; a body or TITLE edit supersedes it; a replay changes
// nothing; a note that stops being a typed user/feedback note has its derived row retracted; generated
// artifacts (MEMORY.md) never reach knowledge; and the two sources never merge, even on an identical
// project/source id.
describe('native note lifecycle through ingest: Claude memory and Codex memory', () => {
  const claudeRoot = path.join(tmpDir, 'claude-lifecycle');
  const codexHome = path.join(tmpDir, 'codex-lifecycle');
  const codexRoot = path.join(codexHome, 'memories');
  const codexV2 = path.join(codexHome, 'memories_v2');

  const claudeAdapter = () => new ClaudeMemoryAdapter({ roots: [claudeRoot] });
  const codexAdapter = () => new CodexMemoryAdapter({ codexHome });
  const notes = (source) => brain.getDb().prepare('SELECT * FROM memories WHERE source = ?').all(source);
  const rows = () => brain.getDb().prepare("SELECT * FROM knowledge WHERE extraction_method = 'memory-file' ORDER BY rowid").all();
  const active = (predicate) => rows().filter((r) => r.status === 'active' && r.predicate === predicate);
  const md = (row) => JSON.parse(row.metadata_json);

  const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
  // A Codex ordinary note: its frontmatter names and describes it and declares the typed kind.
  const codexNote = (name, type, description, body, project = null) => `---\nname: ${name}\ndescription: ${description}\n${project ? `project: ${project}\n` : ''}metadata:\n  type: ${type}\n  modified: 2026-10-01T00:00:00.000Z\n---\n\n${body}\n`;
  const claudeNote = (name, type, description, body = 'Body text.') => `---\nname: ${name}\ndescription: ${description}\nmetadata:\n  type: ${type}\n  modified: 2026-10-01T00:00:00.000Z\n---\n\n${body}\n`;
  // The adapter's own result for this tick, as recorded in the ingest checkpoint.
  const codexResult = () => JSON.parse(brain.getCheckpoint('ingest')?.metadata || '{}').adapters?.['codex-memory'];
  const adapterError = (name) => JSON.parse(brain.getCheckpoint('ingest')?.metadata || '{}').adapters?.[name]?.error;
  // The per-adapter cursor (`shas`), which only advances when the tick committed everything.
  const shas = (name) => JSON.parse(brain.getCheckpoint(`ingest:${name}`)?.metadata || '{}').shas || {};

  it('derives one knowledge row from a typed Codex note and leaves the generated index raw', async () => {
    write(path.join(codexRoot, 'MEMORY.md'), '# Index\n- [n](wp1-codex-note.md)\n');
    write(path.join(codexRoot, 'wp1-codex-note.md'), codexNote('wp1-codex-note', 'feedback', 'Keep Codex diffs small', 'Rule.\n\n**Why:** reviews stall.\n\n**How to apply:** split commits.\n'));
    await ingest.runOnce([codexAdapter()]);

    const k = active('wp1-codex-note');
    assert.equal(k.length, 1);
    assert.equal(k[0].category, 'preference');
    assert.equal(k[0].object, 'Keep Codex diffs small');
    assert.equal(md(k[0]).source, 'codex-memory');
    assert.equal(md(k[0]).source_id, 'wp1-codex-note.md');
    assert.equal(md(k[0]).why, 'reviews stall.');
    assert.equal(md(k[0]).how_to_apply, 'split commits.');
    assert.match(md(k[0]).body, /Keep Codex diffs small/);
    // MEMORY.md is a generated index: a source row, never a knowledge row.
    assert.ok(notes('codex-memory').some((r) => r.source_id === 'MEMORY.md'));
    assert.equal(rows().filter((r) => md(r).source_id === 'MEMORY.md').length, 0);
  });

  it('a Codex body correction supersedes the row, and replaying the same revision is a NOOP, never a CONFIRM', async () => {
    const file = path.join(codexRoot, 'wp1-codex-note.md');
    write(file, codexNote('wp1-codex-note', 'feedback', 'Keep Codex diffs small', 'Rule.\n\n**Why:** reviews stall on big diffs.\n\n**How to apply:** one concern per commit.\n'));
    await ingest.runOnce([codexAdapter()]);
    const after = active('wp1-codex-note');
    assert.equal(after.length, 1, 'the edited note is one active row, not two');
    assert.equal(md(after[0]).why, 'reviews stall on big diffs.');
    assert.equal(md(after[0]).how_to_apply, 'one concern per commit.');
    assert.equal(rows().filter((r) => r.predicate === 'wp1-codex-note' && r.status === 'superseded').length, 1);

    // The same revision, replayed through the native write, is a NOOP with no confirmation inflation.
    const row = notes('codex-memory').find((r) => r.source_id === 'wp1-codex-note.md');
    const memory = { id: row.id, source: row.source, source_id: row.source_id, memory_type: row.memory_type, content: row.content, metadata: row.metadata };
    assert.deepEqual(await recordMemoryFileKnowledge(memory), { added: 0, confirmed: 0, superseded: 0 });
    const replayed = active('wp1-codex-note');
    assert.equal(replayed.length, 1);
    assert.equal(replayed[0].id, after[0].id);
    assert.equal(replayed[0].times_confirmed, after[0].times_confirmed);

    // A poll with nothing changed on disk writes nothing either.
    await ingest.runOnce([codexAdapter()]);
    assert.equal(rows().filter((r) => r.predicate === 'wp1-codex-note').length, 2);
  });

  it('renaming the title in the same file supersedes the old row instead of adding a second one', async () => {
    write(path.join(codexRoot, 'wp1-codex-note.md'), codexNote('wp1-codex-renamed', 'feedback', 'Keep Codex diffs small', 'Rule.\n\n**Why:** renamed title.\n\n**How to apply:** n/a.\n'));
    await ingest.runOnce([codexAdapter()]);
    assert.equal(active('wp1-codex-note').length, 0, 'the row filed under the old title is superseded');
    const renamed = active('wp1-codex-renamed');
    assert.equal(renamed.length, 1);
    assert.equal(md(renamed[0]).source_id, 'wp1-codex-note.md');
  });

  it('a Codex note that changes kind becomes a document of the new kind, and one that stops being a typed note is retracted', async () => {
    // feedback -> project is now a normal successor: the deterministic import covers all four kinds.
    write(path.join(codexRoot, 'wp1-codex-note.md'), codexNote('wp1-codex-renamed', 'project', 'Keep Codex diffs small', 'Rule.\n\n**Why:** now a project note.\n\n**How to apply:** n/a.\n'));
    await ingest.runOnce([codexAdapter()]);
    const asProject = active('wp1-codex-renamed');
    assert.equal(asProject.length, 1, 'a project note keeps exactly one active derived row');
    assert.equal(asProject[0].category, 'work', 'a project document keeps its own category');
    assert.equal(md(asProject[0]).type, 'project');
    assert.equal(rows().filter((r) => r.predicate === 'wp1-codex-renamed' && r.status === 'superseded').length, 1);

    // A note that stops declaring a typed kind is NOT derivable, so its derived row is retracted.
    write(path.join(codexRoot, 'wp1-codex-note.md'), '---\nname: wp1-codex-renamed\ndescription: Keep Codex diffs small\nmetadata:\n  modified: 2026-10-01T00:00:00.000Z\n---\n\nNo declared kind.\n');
    await ingest.runOnce([codexAdapter()]);
    assert.equal(active('wp1-codex-renamed').length, 0, 'the ineligible note no longer keeps a derived row');
    assert.equal(rows().filter((r) => r.predicate === 'wp1-codex-renamed' && r.status === 'retracted').length, 1);
    // The retraction ran inside the tick, before the checkpoint recorded this run.
    assert.equal(codexResult().knowledgeVerdicts.retracted, 1);
  });

  it('deleting a Codex note retracts by source identity, not by its title', async () => {
    const file = write(path.join(codexRoot, 'wp1-codex-delete.md'), codexNote('wp1-codex-different-title', 'user', 'Deleting fact', 'Gone soon.\n'));
    await ingest.runOnce([codexAdapter()]);
    assert.equal(active('wp1-codex-different-title').length, 1);
    fs.unlinkSync(file);
    await ingest.runOnce([codexAdapter()]);
    // The title never matched the file name, so only the source identity can find the row.
    assert.equal(active('wp1-codex-different-title').length, 0);
    assert.equal(rows().filter((r) => r.predicate === 'wp1-codex-different-title' && r.status === 'retracted').length, 1);
  });

  it('more than 40 unrelated same-title rows cannot hide the file own row', async () => {
    const filler = brain.getDb().prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, extraction_method, metadata_json)
      VALUES (?, 'preference', 'Test Owner', 'wp1-filler-title', 'x', 0.7, '2026-05-01T00:00:00Z', '2099-01-01T00:00:00Z', 'active', 'memory-file', ?)`);
    brain.getDb().transaction(() => {
      for (let i = 0; i < 60; i++) {
        filler.run(`wp1-filler-${i}`, JSON.stringify({ source_id: `other/proj-${i}.md`, source_project: 'elsewhere', source: 'claude-memory' }));
      }
    }).immediate();

    const file = path.join(codexRoot, 'wp1-filler-note.md');
    write(file, codexNote('wp1-filler-title', 'feedback', 'Filler fact', 'One.\n'));
    await ingest.runOnce([codexAdapter()]);
    const own = () => rows().filter((r) => md(r).source_id === 'wp1-filler-note.md');
    assert.equal(own().filter((r) => r.status === 'active').length, 1);
    // The title-only lookup the lifecycle used before cannot see that row at all: 60 unrelated rows fill its
    // LIMIT 40 page.
    const byTitle = brain.findKnowledge({ subject: 'Test Owner', predicate: 'wp1-filler-title', status: 'active', limit: 40 });
    assert.equal(byTitle.some((r) => md(r).source_id === 'wp1-filler-note.md'), false);

    write(file, codexNote('wp1-filler-title', 'feedback', 'Filler fact', 'Two.\n'));
    await ingest.runOnce([codexAdapter()]);
    assert.equal(own().filter((r) => r.status === 'active').length, 1, 'the edit supersedes the file own row');
    assert.equal(own().filter((r) => r.status === 'superseded').length, 1);
    assert.equal(active('wp1-filler-title').filter((r) => md(r).source_id !== 'wp1-filler-note.md').length, 60, 'no unrelated row is superseded');
  });

  it('the same project and source id in both sources stay two independent rows', async () => {
    // The Claude project directory and the Codex v2 layout both yield the id `v2/wp1-collide.md`, with the
    // same project namespace `v2`.
    write(path.join(claudeRoot, 'v2', 'memory', 'wp1-collide.md'), claudeNote('wp1-collide', 'feedback', 'Claude fact', 'Claude body.\n'));
    write(path.join(codexV2, 'wp1-collide.md'), codexNote('wp1-collide', 'feedback', 'Codex fact', 'Codex body.\n', 'v2'));
    await ingest.runOnce([claudeAdapter()]);
    await ingest.runOnce([codexAdapter()]);

    const both = active('wp1-collide');
    assert.equal(both.length, 2);
    assert.deepEqual(both.map((r) => md(r).source).sort(), ['claude-memory', 'codex-memory']);
    assert.deepEqual(both.map((r) => md(r).source_id), ['v2/wp1-collide.md', 'v2/wp1-collide.md']);
    assert.deepEqual(both.map((r) => md(r).source_project), ['v2', 'v2']);

    // A Codex edit moves only the Codex row.
    write(path.join(codexV2, 'wp1-collide.md'), codexNote('wp1-collide', 'feedback', 'Codex fact v2', 'Codex body.\n', 'v2'));
    await ingest.runOnce([codexAdapter()]);
    const after = active('wp1-collide');
    assert.equal(after.length, 2);
    assert.equal(after.find((r) => md(r).source === 'codex-memory').object, 'Codex fact v2');
    assert.equal(after.find((r) => md(r).source === 'claude-memory').object, 'Claude fact');
  });

  it('malformed, null, array and scalar metadata are never a native note and never throw', () => {
    const base = { id: 'mem-meta', memory_type: 'feedback', source: 'claude-memory', source_id: null, content: 'Body.\n' };
    for (const metadata of ['{not json', null, undefined, '', JSON.stringify([1, 2]), JSON.stringify('scalar'), JSON.stringify(3)]) {
      assert.equal(buildEntry({ ...base, metadata }, 'Test Owner'), null, `metadata=${JSON.stringify(metadata)}`);
      assert.equal(isEligibleNativeNote({ ...base, metadata }), false);
    }
    assert.equal(buildEntry({ ...base, metadata: JSON.stringify([{ name: 'ok', description: 'd' }]) }, 'Test Owner'), null);
    // A non-string identity field is never coerced into one.
    const entry = buildEntry({
      ...base,
      metadata: JSON.stringify({ name: 'ok', description: 'd', source_id: { a: 1 }, project: { b: 2 }, file: { c: 3 } }),
    }, 'Test Owner');
    assert.equal(entry.metadata.source_id, null);
    assert.equal(entry.metadata.source_project, null);
    assert.notEqual(entry.metadata.source_id, '[object Object]');
  });

  it('Codex deterministic import requires an ordinary note that names and describes itself', () => {
    const codex = (metadata) => ({ id: 'mem-codex', memory_type: 'codex-memory', source: 'codex-memory', source_id: 'n.md', content: 'Body.\n', metadata: JSON.stringify(metadata) });
    const typed = { native_role: 'note', note_type: 'feedback', name: 'n', description: 'd' };
    assert.ok(buildEntry(codex(typed), 'Test Owner'));
    assert.equal(buildEntry(codex({ ...typed, native_role: 'index' }), 'Test Owner'), null);
    assert.equal(buildEntry(codex({ ...typed, native_role: 'summary' }), 'Test Owner'), null);
    assert.equal(buildEntry(codex({ ...typed, native_role: 'rollout' }), 'Test Owner'), null);
    assert.equal(buildEntry(codex({ ...typed, note_type: undefined }), 'Test Owner'), null);
    // All FOUR declared native kinds derive deterministically. A project note is a `work` document,
    // never relabelled as a user preference.
    const projectNote = buildEntry(codex({ ...typed, note_type: 'project' }), 'Test Owner');
    assert.ok(projectNote, 'a declared project note now derives a document');
    assert.equal(projectNote.category, 'work');
    assert.equal(projectNote.metadata.type, 'project');
    assert.equal(buildEntry(codex({ ...typed, note_type: 'reference' }), 'Test Owner').category, 'work');
    // An undeclared / unsupported kind is still refused.
    assert.equal(buildEntry(codex({ ...typed, note_type: 'journal' }), 'Test Owner'), null);
    assert.equal(buildEntry(codex({ ...typed, description: '' }), 'Test Owner'), null);
    assert.equal(buildEntry(codex({ ...typed, name: '' }), 'Test Owner'), null);
    // The codex namespace never imports a non-codex row, and an unknown source namespace is never inferred.
    assert.equal(buildEntry({ ...codex(typed), memory_type: 'feedback' }, 'Test Owner'), null);
    assert.equal(buildEntry({ ...codex(typed), source: 'gemini-memory' }, 'Test Owner'), null);
  });

  it('a row that also cites another source is reported rather than silently retracted', async () => {
    const memory = { id: 'mem-multisource', source: 'codex-memory', source_id: 'wp1-multi.md', memory_type: 'codex-memory', content: 'x', metadata: JSON.stringify({ file: '/abs/wp1-multi.md' }) };
    brain.insertKnowledge({
      category: 'preference', subject: 'Test Owner', predicate: 'wp1-multisource', object: 'shared fact', confidence: 0.7,
      extraction_method: 'memory-file', source_memory_ids: JSON.stringify([memory.id, 'another-memory']),
      metadata_json: JSON.stringify({ source: 'codex-memory', source_id: 'wp1-multi.md', source_project: null, file: '/abs/wp1-multi.md' }),
    });
    const lines = [];
    const origError = console.error;
    console.error = (...args) => lines.push(args.join(' '));
    let count;
    try {
      count = await retractMemoryFileKnowledge(memory);
    } finally {
      console.error = origError;
    }
    assert.equal(count, 0, 'a multi-source row is not the deleted note alone');
    assert.ok(lines.some((line) => line.includes('wp1-multisource') || line.includes('more than one source')), 'the skipped case is reported for audit');
    assert.equal(brain.findKnowledge({ subject: 'Test Owner', predicate: 'wp1-multisource', status: 'active' }).length, 1);
  });

  // A Claude type EDIT is only visible in metadata: ingest's update path patches content + metadata and never
  // the memories row's memory_type column (memories kept its insert-time type). The eligibility test therefore
  // has to read the note's own declared type, or an edited note keeps a stale category forever.
  //
  // The deterministic import now covers ALL FOUR declared kinds, so a feedback -> project edit is a
  // normal successor (a derived DOCUMENT that keeps its own kind), not a retraction. Only a note that stops
  // being a typed note at all — or turns `private: true` — loses its derived row.
  it('a Claude note edited from feedback to project becomes a project document, not a preference', async () => {
    const file = write(path.join(claudeRoot, 'proj-type', 'memory', 'wp1-type-project.md'), claudeNote('wp1-type-project', 'feedback', 'Type edits are visible', 'First.\n'));
    await ingest.runOnce([claudeAdapter()]);
    assert.equal(active('wp1-type-project').length, 1);

    write(file, claudeNote('wp1-type-project', 'project', 'Type edits are visible', 'Second.\n'));
    await ingest.runOnce([claudeAdapter()]);

    const row = notes('claude-memory').find((r) => r.source_id === 'proj-type/wp1-type-project.md');
    assert.equal(row.memory_type, 'feedback', 'the memories row still carries its insert-time type');
    assert.equal(JSON.parse(row.metadata).type, 'project', 'the patched metadata carries the edited type');
    const activeRows = active('wp1-type-project');
    assert.equal(activeRows.length, 1, 'the edited note keeps exactly one active derived row');
    assert.equal(activeRows[0].category, 'work', 'a project document keeps its own category');
    assert.equal(md(activeRows[0]).type, 'project');
  });

  it('a Claude note turned `private: true` retracts the row it derived', async () => {
    const file = write(path.join(claudeRoot, 'proj-type', 'memory', 'wp1-type-private.md'), claudeNote('wp1-type-private', 'feedback', 'Private notes are ineligible', 'First.\n'));
    await ingest.runOnce([claudeAdapter()]);
    assert.equal(active('wp1-type-private').length, 1);

    write(file, '---\nname: wp1-type-private\ndescription: Private notes are ineligible\nmetadata:\n  type: feedback\n  private: true\n---\n\nSecond.\n');
    await ingest.runOnce([claudeAdapter()]);

    assert.equal(active('wp1-type-private').length, 0);
    assert.equal(rows().filter((r) => r.predicate === 'wp1-type-private' && r.status === 'retracted').length, 1);
  });

  it('a project/reference Claude note derives its own kind (never a user preference)', async () => {
    write(path.join(claudeRoot, 'proj-kind', 'memory', 'wp1-kind-ref.md'), claudeNote('wp1-kind-ref', 'reference', 'Reference material', 'Where the docs live.\n'));
    write(path.join(claudeRoot, 'proj-kind', 'memory', 'wp1-kind-proj.md'), claudeNote('wp1-kind-proj', 'project', 'Project context', 'How this repo is laid out.\n'));
    await ingest.runOnce([claudeAdapter()]);
    const ref = active('wp1-kind-ref');
    const proj = active('wp1-kind-proj');
    assert.equal(ref.length, 1);
    assert.equal(proj.length, 1);
    assert.equal(ref[0].category, 'work');
    assert.equal(proj[0].category, 'work');
    assert.equal(md(ref[0]).type, 'reference');
    assert.equal(md(proj[0]).type, 'project');
    // A project/reference document is never stored as a user `preference`.
    assert.notEqual(ref[0].category, 'preference');
    assert.notEqual(proj[0].category, 'preference');
  });

  it('numeric name/description/source id/project are unknown, never stringified into an identity', () => {
    const base = { id: 'mem-numeric', memory_type: 'feedback', source: 'claude-memory', content: 'Body.\n' };
    // A numeric name is not a title: the row derives nothing, rather than a row named "42".
    assert.equal(buildEntry({ ...base, source_id: 123, metadata: JSON.stringify({ type: 'feedback', name: 42, description: 'd' }) }, 'Test Owner'), null);
    assert.equal(isEligibleNativeNote({ ...base, source_id: 123, metadata: JSON.stringify({ type: 'feedback', name: 42, description: 'd' }) }), false);
    // A numeric description is unknown, so the object falls back to the note's first line — never "43".
    const numericObject = buildEntry({ ...base, source_id: 123, metadata: JSON.stringify({ type: 'feedback', name: 'n', description: 43 }) }, 'Test Owner');
    assert.equal(numericObject.object, 'Body.');
    assert.notEqual(numericObject.object, '43');
    // A numeric source id/project/file stays unknown instead of becoming the key "123"/"7"/"9".
    const entry = buildEntry({ ...base, source_id: 123, metadata: JSON.stringify({ type: 'feedback', name: 'n', description: 'd', source_id: 123, project: 7, file: 9 }) }, 'Test Owner');
    assert.equal(entry.metadata.source_id, null);
    assert.equal(entry.metadata.source_project, null);
    assert.equal(entry.metadata.project, null);
    assert.equal(entry.metadata.file, null);
  });

  it('a memory source that disagrees with its metadata namespace is refused, not relabelled', async () => {
    const base = { id: 'mem-conflict', memory_type: 'feedback', source: 'claude-memory', source_id: 'wp1-conflict.md', content: 'Body.\n' };
    const conflict = { ...base, metadata: JSON.stringify({ type: 'feedback', name: 'n', description: 'd', source: 'codex-memory' }) };
    assert.equal(isEligibleNativeNote(conflict), false);
    assert.equal(buildEntry(conflict, 'Test Owner'), null);
    // The row's own source wins when the metadata agrees, or when it declares no namespace at all.
    assert.ok(buildEntry({ ...base, metadata: JSON.stringify({ type: 'feedback', name: 'n', description: 'd', source: 'claude-memory' }) }, 'Test Owner'));
    assert.ok(buildEntry({ ...base, metadata: JSON.stringify({ type: 'feedback', name: 'n', description: 'd' }) }, 'Test Owner'));
    // A conflicting row cannot relabel a codex row as Claude either.
    const codexish = { id: 'mem-conflict-2', memory_type: 'codex-memory', source: 'codex-memory', source_id: 'wp1-conflict.md', content: 'Body.\n', metadata: JSON.stringify({ native_role: 'note', note_type: 'feedback', name: 'n', description: 'd', source: 'claude-memory' }) };
    assert.equal(buildEntry(codexish, 'Test Owner'), null);

    // And a refused identity never scopes a retraction onto the other namespace's row: the codex row that a
    // namespace-less lookup would have matched stays active.
    const other = brain.insertKnowledge({
      category: 'preference', subject: 'Test Owner', predicate: 'wp1-conflict-other', object: 'codex fact', confidence: 0.7,
      extraction_method: 'memory-file', source_memory_ids: JSON.stringify([conflict.id]),
      metadata_json: JSON.stringify({ source: 'codex-memory', source_id: 'wp1-conflict.md', source_project: null }),
    });
    assert.equal(await retractMemoryFileKnowledge(conflict), 0);
    assert.equal(brain.getKnowledge(other.id).status, 'active');
  });

  // The retraction runs before the tick's checkpoint, and a failure has to reach the adapter's error path so
  // the per-adapter cursor does not advance and the same source id is offered again next tick.
  it('a failing retraction leaves the cursor retryable; the next tick retracts and advances', async () => {
    const file = write(path.join(claudeRoot, 'proj-type', 'memory', 'wp1-type-fail.md'), claudeNote('wp1-type-fail', 'feedback', 'Retraction failures are retried', 'First.\n'));
    await ingest.runOnce([claudeAdapter()]);
    assert.equal(active('wp1-type-fail').length, 1);
    const before = shas('claude-memory')['proj-type/wp1-type-fail.md'];
    assert.ok(before, 'the first tick recorded the file revision');

    // `project`/`reference` are eligible kinds now, so the note is turned PRIVATE instead — the one
    // edit that still makes an already-imported typed note ineligible, and therefore exercises the
    // retraction path (and its failure) this test is about.
    write(file, '---\nname: wp1-type-fail\ndescription: Retraction failures are retried\nmetadata:\n  type: feedback\n  private: true\n---\n\nSecond.\n');
    const failing = mock.method(memoryFileKnowledge, 'retractMemoryFileKnowledge', async () => { throw new Error('forced retraction failure'); });
    try {
      await ingest.runOnce([claudeAdapter()]);
    } finally {
      failing.mock.restore();
    }

    assert.match(String(adapterError('claude-memory')), /forced retraction failure/);
    assert.equal(active('wp1-type-fail').length, 1, 'the failed tick left the derived row alone');
    assert.equal(shas('claude-memory')['proj-type/wp1-type-fail.md'], before, 'the cursor did not advance');

    await ingest.runOnce([claudeAdapter()]);
    assert.equal(active('wp1-type-fail').length, 0, 'the retry retracts the row');
    assert.equal(rows().filter((r) => r.predicate === 'wp1-type-fail' && r.status === 'retracted').length, 1);
    assert.notEqual(shas('claude-memory')['proj-type/wp1-type-fail.md'], before, 'the retry advanced the cursor');
  });
});

// A native note whose front-matter description predates a dated update line in its body must render
// that newest line and an as-of date, through the SAME path the agent and the verifier see
// (adapter scan/ingest -> knowledge row -> noteProjectionForRow -> renderNoteRecord). Synthetic text
// only; nothing here reads a real note.
describe('body-current projection: a drifted native note renders its newest update and as-of date', () => {
  const { noteProjectionForRow } = require('../brain/agent-memory-recall');
  const { renderNoteRecord, deliveredNoteText } = require('../context/agent-memory-briefing');
  const { derivedNoteFromRow } = require('../brain/agent-memory-native');

  const driftRoot = path.join(tmpDir, 'wp1-drift-projects');
  const driftAdapter = () => new ClaudeMemoryAdapter({ roots: [driftRoot] });
  const memFile = (name) => path.join(driftRoot, 'proj-drift', 'memory', `${name}.md`);
  const writeNote = (name, description, body) => {
    const file = memFile(name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `---\nname: ${name}\ndescription: ${description}\nmetadata:\n  type: project\n  modified: 2026-12-03T10:00:00.000Z\n---\n\n${body}\n`);
    return file;
  };
  const activeRow = (predicate) => knowledge().find((r) => r.predicate === predicate && r.status === 'active');

  before(async () => {
    // The drifted shape: the description is the earlier plan, the body carries a later update.
    writeNote('wp1-drift', 'plan doc for the switch', 'plan doc for the switch\n\nUpdate 12-03: cutover finished');
    // No body date later than the description: the render must gain no `latest:` line.
    writeNote('wp1-drift-old', 'release note, 12-03', 'release note, 12-03\n\nUpdate 11-20: older note');
    await ingest.runOnce([driftAdapter()]);
  });

  it('regression: the drifted note renders `latest: Update 12-03` and `as of:` end to end', () => {
    const row = activeRow('wp1-drift');
    assert.ok(row, 'the fixture note derived a knowledge row');
    const note = noteProjectionForRow(row);
    assert.ok(note, 'the row projects to a note');
    const render = renderNoteRecord(note).lines.join('\n');
    assert.match(render, /latest: Update 12-03/, render);
    assert.match(render, /as of: /, render);
  });

  it('a note whose body carries no later date renders no `latest:` line', () => {
    const row = activeRow('wp1-drift-old');
    assert.ok(row);
    const render = renderNoteRecord(noteProjectionForRow(row)).lines.join('\n');
    assert.equal(render.includes('latest:'), false, render);
    assert.match(render, /as of: /, render);
  });

  it('a note of another provenance is byte-identical to today', () => {
    const fact = {
      id: 'n-fact', revision: 2, kind: 'fact', summary: 'The green lane is the release lane.',
      why: 'it is the policy', how_to_apply: null,
      scope: { kind: 'repository', id: 'repo-x' }, sources: ['src-1'], provenance: null,
    };
    assert.equal(renderNoteRecord(fact).lines.join('\n'), [
      '- [n-fact r2] fact: The green lane is the release lane.',
      '  why: it is the policy',
      '  scope: repository:repo-x; sources: src-1',
    ].join('\n'));
  });

  // The one flag (MEMDA_NOTE_AS_OF, default ON) restores today's bytes exactly when set to `0`. Set in
  // `before()` and restored in `after()` (never at module top level).
  describe('MEMDA_NOTE_AS_OF=0 restores today\'s bytes', () => {
    let previous;
    before(() => { previous = process.env.MEMDA_NOTE_AS_OF; process.env.MEMDA_NOTE_AS_OF = '0'; });
    after(() => {
      if (previous === undefined) delete process.env.MEMDA_NOTE_AS_OF;
      else process.env.MEMDA_NOTE_AS_OF = previous;
    });

    it('renders the derived-document note exactly as before', () => {
      const row = activeRow('wp1-drift');
      const note = derivedNoteFromRow(row, JSON.parse(row.metadata_json), { scope: null });
      assert.equal(renderNoteRecord({ ...note, id: 'k1', revision: 1, sources: ['m1'] }).lines.join('\n'), [
        '- [k1 r1] project (derived document): plan doc for the switch',
        '  full note: memda_memory_read id=k1',
        '  scope: unknown; sources: m1',
      ].join('\n'));
    });
  });

  it('the offline judge projection carries the SAME as-of and latest lines as the shared builder', () => {
    const row = activeRow('wp1-drift');
    const meta = JSON.parse(row.metadata_json);
    const offline = noteProjectionForRow(row);
    const live = derivedNoteFromRow(row, meta, { scope: null });
    assert.equal(offline.as_of, live.as_of);
    assert.deepEqual(offline.latest_updates, live.latest_updates);
    assert.equal(
      deliveredNoteText(offline),
      deliveredNoteText({ ...live, id: row.id, revision: 1, sources: offline.sources }),
    );
  });
});
