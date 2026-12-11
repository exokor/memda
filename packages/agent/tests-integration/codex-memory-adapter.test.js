'use strict';

// Knowledge graph: Codex memory files as a source.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { cloneDb } = require('../tests/helpers/temp-brain-db');
const brain = require('../brain.js');
const ingest = require('../loops/ingest');
const CodexMemoryAdapter = require('../adapters/codex-memory');
// The current derivation-policy version: asserted against the constant so a bump cannot silently
// break this file. The `1` on an incomplete window stays a literal — it means "no marker yet".
const { KNOWLEDGE_POLICY_VERSION } = require('../adapters/memory-file-adapter');

let tmpDir;
let root;
const NOW = Date.parse('2026-10-06T00:00:00Z');
const day = (n) => new Date(NOW - n * 86400000).toISOString().slice(0, 10);
const rows = () => brain.getDb().prepare("SELECT * FROM memories WHERE source = 'codex-memory'").all();

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-memory-adapter-'));
  cloneDb(tmpDir, { brainModule: brain, name: 'brain.db' });
  root = path.join(tmpDir, 'memories');
  fs.mkdirSync(path.join(root, 'rollout_summaries'), { recursive: true });
  fs.writeFileSync(path.join(root, 'memory_summary.md'), '# Summary\n- one\n');
  fs.writeFileSync(path.join(root, 'git-policy.md'), '# Git\n- never force push\n');
  fs.writeFileSync(path.join(root, 'private-data-denylist.md'), '# Deny\n- secret\n');
  fs.writeFileSync(path.join(root, 'rollout_summaries', '2026-10-01-x.md'), '# x\nsummary x\n');
  fs.writeFileSync(path.join(root, 'rollout_summaries', '2026-10-02-y.md'), '# y\nsummary y\n');
});

after(() => {
  try { brain.closeDb(); } catch { /* expected: db may already be closed */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('codex-memory adapter through ingest.runOnce', () => {
  const adapter = () => new CodexMemoryAdapter({ root, now: () => NOW });

  it('ingests the memory files and skips the denylist', async () => {
    await ingest.runOnce([adapter()]);
    const all = rows();
    assert.equal(all.length, 4);
    assert.ok(all.every((r) => r.memory_type === 'codex-memory'));
    assert.ok(!all.some((r) => /denylist/.test(r.source_id)));
  });

  it('the builder journal yields one memory per entry from the last 90 days', async () => {
    fs.writeFileSync(path.join(root, 'builder-journal.md'),
      `# Journal\n## ${day(120)} — Old\nold body\n## ${day(30)} — Recent A\nbody a\n## ${day(2)} — Recent B\nbody b\n`);
    await ingest.runOnce([adapter()]);
    const journal = rows().filter((r) => r.source_id.startsWith('builder-journal/'));
    assert.equal(journal.length, 2);
    assert.equal(rows().length, 6);
  });

  it('think extraction selects the codex memories', () => {
    const picked = brain.listMemories({ extractionRetryable: true }).filter((m) => m.source === 'codex-memory');
    assert.equal(picked.length, 6);
  });
});

// Codex native layout parity — v1 <CODEX_HOME>/memories and v2
// <CODEX_HOME>/memories_v2, generated-artifact roles, typed note descriptors, and per-root deletion safety.
// Adapter-level cases use their own temp worlds (no brain writes); the two ingest cases reset this adapter's
// checkpoint first, because the checkpoint is per adapter name and shared by every test in this file.
describe('codex-memory native layout', () => {
  const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
  const meta = (row) => JSON.parse(row.metadata);
  const mkdirp = (...parts) => { const dir = path.join(...parts); fs.mkdirSync(dir, { recursive: true }); return dir; };
  const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
  const scanById = (adapter) => new Map(adapter.scan().map((item) => [item.source_id, item]));
  // Counts what reconcile would write, so "reconciles once" / "never touches this row" are exact statements
  // rather than row-count inferences.
  function tracker() {
    const t = { updatedIds: [], updates: [], tombstoned: [] };
    return {
      t,
      opts: {
        updateContent: async (_source, sourceId, content) => { t.updatedIds.push(sourceId); t.updates.push(content); },
        tombstone: async (_source, sourceId) => { t.tombstoned.push(sourceId); },
      },
    };
  }
  // The checkpoint and the source rows are keyed by adapter name, so they are shared by every test in this
  // file: an ingest world starts with no cursor and no leftover codex-memory row, and its own ids are then
  // the only ones in play.
  const resetIngestState = () => {
    brain.upsertCheckpoint('ingest:codex-memory', { last_memory_at: null, metadata: JSON.stringify({}) });
    brain.getDb().prepare("DELETE FROM memories WHERE source = 'codex-memory'").run();
  };
  // Reports are asserted, not merely tolerated: a refused subtree must say so rather than look healthy.
  async function withCapturedErrors(fn) {
    const lines = [];
    const origError = console.error;
    console.error = (...args) => lines.push(args.join(' '));
    try {
      return { lines, value: await fn() };
    } finally {
      console.error = origError;
    }
  }

  it('keeps the legacy unprefixed ids for an explicit root and reads only that path', () => {
    const home = mkdirp(tmpDir, 'wp1-explicit');
    const dir = mkdirp(home, 'memories');
    const other = mkdirp(home, 'memories_v2');
    write(path.join(dir, 'wp1-explicit-summary.md'), '# Summary\n- one\n');
    write(path.join(dir, 'rollout_summaries', 'wp1-r.md'), '# r\n');
    write(path.join(other, 'wp1-ignored.md'), '# ignored\n');
    const adapter = new CodexMemoryAdapter({ root: dir, now: () => NOW });
    assert.equal(adapter.root, dir);
    const byId = scanById(adapter);
    assert.deepEqual([...byId.keys()].sort(), ['rollout_summaries/wp1-r.md', 'wp1-explicit-summary.md']);
    assert.equal(meta(byId.get('wp1-explicit-summary.md').memory).native_version, 'v1');
    assert.equal(meta(byId.get('wp1-explicit-summary.md').memory).source_root, dir);
    assert.equal(meta(byId.get('wp1-explicit-summary.md').memory).source_relative_path, 'wp1-explicit-summary.md');
    // An explicit root pointed at memories_v2 still scans only it and still uses unprefixed ids.
    const v2ById = scanById(new CodexMemoryAdapter({ root: other, now: () => NOW }));
    assert.deepEqual([...v2ById.keys()], ['wp1-ignored.md']);
    assert.equal(meta(v2ById.get('wp1-ignored.md').memory).native_version, 'v2');
  });

  it('uses a configured CODEX_HOME and scans both layouts, reporting per-root availability', () => {
    const home = mkdirp(tmpDir, 'wp1-home');
    const v1 = mkdirp(home, 'memories');
    const v2 = mkdirp(home, 'memories_v2');
    write(path.join(v1, 'wp1-v1-note.md'), '# v1\n');
    write(path.join(v2, 'wp1-v2-note.md'), '# v2\n');
    write(path.join(v2, 'builder-journal.md'), `# Journal\n## ${day(6)} — V2 entry\nv2 body\n`);
    const v2JournalId = `v2/builder-journal/${day(6)}/${sha('V2 entry').slice(0, 8)}`;
    const expectedIds = [v2JournalId, 'v2/wp1-v2-note.md', 'wp1-v1-note.md'];
    const prev = process.env.CODEX_HOME;
    process.env.CODEX_HOME = home;
    try {
      const adapter = new CodexMemoryAdapter({ now: () => NOW });
      assert.equal(adapter.root, v1);
      const byId = scanById(adapter);
      assert.deepEqual([...byId.keys()].sort(), expectedIds);
      assert.equal(meta(byId.get('wp1-v1-note.md').memory).native_version, 'v1');
      assert.equal(meta(byId.get('v2/wp1-v2-note.md').memory).native_version, 'v2');
      assert.equal(meta(byId.get('v2/wp1-v2-note.md').memory).source_root, v2);
      assert.deepEqual(adapter.rootStatus(), { [v1]: { root: 'readable', rollout: 'missing' }, [v2]: { root: 'readable', rollout: 'missing' } });
    } finally {
      if (prev === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prev;
    }
    // The codexHome option is the same derivation without touching the process environment.
    const viaOption = new CodexMemoryAdapter({ codexHome: home, now: () => NOW });
    assert.deepEqual([...scanById(viaOption).keys()].sort(), expectedIds);
    // A layout that is simply not on this machine is 'missing', not an error.
    const v1Only = mkdirp(tmpDir, 'wp1-home-v1-only', 'memories');
    write(path.join(v1Only, 'wp1-only.md'), '# only\n');
    const onlyAdapter = new CodexMemoryAdapter({ codexHome: path.dirname(v1Only), now: () => NOW });
    assert.deepEqual([...scanById(onlyAdapter).keys()], ['wp1-only.md']);
    assert.deepEqual(onlyAdapter.rootStatus(), { [v1Only]: { root: 'readable', rollout: 'missing' }, [path.join(path.dirname(v1Only), 'memories_v2')]: { root: 'missing', rollout: 'missing' } });
  });

  it('marks generated summary/index/rollout files and reads only explicitly typed frontmatter', () => {
    const dir = mkdirp(tmpDir, 'wp1-roles', 'memories');
    write(path.join(dir, 'memory_summary.md'), '# Summary\n- startup\n');
    write(path.join(dir, 'MEMORY.md'), '# Index\n- [n](wp1-note.md)\n');
    write(path.join(dir, 'rollout_summaries', 'wp1-rollout.md'), '# task\nevidence\n');
    write(path.join(dir, 'typed.md'), '---\nname: wp1-typed\ndescription: Prefer small diffs\ntype: feedback\nproject: wp1-demo\n---\n\nBody.\n');
    write(path.join(dir, 'prose.md'), '# Prose\nAlways be careful.\n');
    write(path.join(dir, 'feedback-name-only.md'), 'Prose that mentions feedback but has no frontmatter.\n');
    write(path.join(dir, 'untyped-kind.md'), '---\nname: wp1-x\ndescription: y\ntype: other\n---\n\nBody.\n');
    write(path.join(dir, 'typed-no-description.md'), '---\nname: wp1-y\ntype: user\n---\n\nBody.\n');
    write(path.join(dir, 'private.md'), '---\nname: wp1-secret\ndescription: hidden\ntype: user\nprivate: true\n---\n\nsecret\n');
    write(path.join(dir, 'private-data-denylist.md'), '# Deny\n');
    const byId = scanById(new CodexMemoryAdapter({ root: dir, now: () => NOW }));
    const m = (id) => meta(byId.get(id).memory);
    assert.equal(m('memory_summary.md').native_role, 'summary');
    assert.equal(m('MEMORY.md').native_role, 'index');
    assert.equal(m('rollout_summaries/wp1-rollout.md').native_role, 'rollout');
    assert.equal(m('typed.md').native_role, 'note');
    assert.equal(m('typed.md').note_type, 'feedback');
    assert.equal(m('typed.md').name, 'wp1-typed');
    assert.equal(m('typed.md').description, 'Prefer small diffs');
    assert.equal(m('typed.md').project, 'wp1-demo');
    // A generated artifact is never a typed preference.
    assert.equal(m('memory_summary.md').note_type, undefined);
    assert.equal(m('MEMORY.md').note_type, undefined);
    assert.equal(m('rollout_summaries/wp1-rollout.md').note_type, undefined);
    // No type is inferred from prose, from the filename, or from an unrecognized kind.
    assert.equal(m('prose.md').note_type, undefined);
    assert.equal(m('feedback-name-only.md').note_type, undefined);
    assert.equal(m('untyped-kind.md').note_type, undefined);
    assert.equal(m('untyped-kind.md').name, 'wp1-x'); // present in the frontmatter, just not a recognized kind
    assert.equal(m('typed-no-description.md').note_type, undefined);
    assert.ok(!byId.has('private.md'));
    assert.ok(!byId.has('private-data-denylist.md'));
    assert.ok([...byId.values()].every((item) => item.memory.memory_type === 'codex-memory'));
  });

  it('reconciles an edited body exactly once and writes nothing on replay', async () => {
    const dir = mkdirp(tmpDir, 'wp1-edit', 'memories');
    const file = write(path.join(dir, 'wp1-note.md'), '# One\nbody one\n');
    const adapter = new CodexMemoryAdapter({ root: dir, now: () => NOW });
    assert.equal((await adapter.poll()).length, 1);
    assert.deepEqual(await adapter.reconcile(tracker().opts), { updated: 0, tombstoned: 0, scanned: 1 });
    assert.equal(adapter.cursorState().shas['wp1-note.md'], sha('# One\nbody one\n'));
    write(file, '# One\nbody two\n');
    assert.equal((await adapter.poll()).length, 0);
    const edited = tracker();
    assert.deepEqual(await adapter.reconcile(edited.opts), { updated: 1, tombstoned: 0, scanned: 1 });
    assert.deepEqual(edited.t.updatedIds, ['wp1-note.md']);
    assert.deepEqual(edited.t.updates, ['# One\nbody two']);
    assert.equal(adapter.cursorState().shas['wp1-note.md'], sha('# One\nbody two\n'));
    const replay = tracker();
    assert.deepEqual(await adapter.reconcile(replay.opts), { updated: 0, tombstoned: 0, scanned: 1 });
    assert.deepEqual(replay.t, { updatedIds: [], updates: [], tombstoned: [] });
  });

  it('does not advance the cursor when a write fails', async () => {
    const dir = mkdirp(tmpDir, 'wp1-failed', 'memories');
    const file = write(path.join(dir, 'wp1-fail.md'), '# A\n');
    const adapter = new CodexMemoryAdapter({ root: dir, now: () => NOW });
    await adapter.poll();
    await adapter.reconcile(tracker().opts);
    write(file, '# B\n');
    await adapter.poll();
    await assert.rejects(
      adapter.reconcile({ updateContent: async () => { throw new Error('write failed'); } }),
      /write failed/,
    );
    assert.equal(adapter.cursorState().shas['wp1-fail.md'], sha('# A\n'));
  });

  // The versioned derivation upgrade is BOUNDED and RESUMABLE. A cursor written by the
  // pre-upgrade code carries shas and no policy marker, so it owes the upgrade exactly once; each pass
  // re-derives at most 64 unchanged files through the existing updateContent callback, in a stable
  // source-id order, and the marker is written only after the whole window has been walked.
  it('upgrades an unchanged legacy window at most 64 files per pass, resumes after an interruption and converges', async () => {
    const dir = mkdirp(tmpDir, 'wp1-upgrade', 'memories');
    const ids = Array.from({ length: 70 }, (_, i) => `up-${String(i).padStart(3, '0')}.md`);
    for (const id of ids) write(path.join(dir, id), `# ${id}\nbody\n`);
    const seed = new CodexMemoryAdapter({ root: dir, now: () => NOW });
    await seed.poll();
    // Exactly what the pre-upgrade code persisted: one sha per file, no policy marker at all.
    const legacyCursor = { shas: seed.cursorState().shas };
    assert.equal('knowledge_policy_version' in legacyCursor, false);
    assert.equal(Object.keys(legacyCursor.shas).length, 70);

    const pass = async (cursor) => {
      const adapter = new CodexMemoryAdapter({ root: dir, now: () => NOW });
      adapter.loadCursor(cursor);
      await adapter.poll();
      const t = tracker();
      await adapter.reconcile(t.opts);
      return { t: t.t, cursor: adapter.cursorState() };
    };

    const first = await pass(legacyCursor);
    assert.deepEqual(first.t.updatedIds, ids.slice(0, 64), 'one pass re-derives at most 64 unchanged files, in id order');
    assert.equal(first.t.updates.length, 64);
    assert.equal(first.cursor.knowledge_policy_version, 1, 'the window is not complete yet');
    assert.equal(first.cursor.knowledge_upgrade_after, ids[63], 'the checkpoint is the last completed file');

    const second = await pass(first.cursor);
    assert.deepEqual(second.t.updatedIds, ids.slice(64));
    assert.equal(second.cursor.knowledge_policy_version, KNOWLEDGE_POLICY_VERSION, 'the marker completes only after the whole window');
    assert.equal(second.cursor.knowledge_upgrade_after, '');

    const third = await pass(second.cursor);
    assert.deepEqual(third.t.updatedIds, [], 'a completed cursor upgrades nothing');
    assert.equal(third.cursor.knowledge_policy_version, KNOWLEDGE_POLICY_VERSION);

    // An interrupted pass keeps the last COMPLETED id, so the file whose write threw is re-derived first.
    const interrupted = new CodexMemoryAdapter({ root: dir, now: () => NOW });
    interrupted.loadCursor(legacyCursor);
    await interrupted.poll();
    const seen = [];
    await assert.rejects(
      interrupted.reconcile({
        updateContent: async (_source, sourceId) => {
          seen.push(sourceId);
          if (seen.length === 3) throw new Error('upgrade interrupted');
        },
      }),
      /upgrade interrupted/,
    );
    assert.deepEqual(seen, ids.slice(0, 3));
    assert.equal(interrupted.cursorState().knowledge_upgrade_after, ids[1], 'only the completed callbacks are checkpointed');

    const resumed = await pass(interrupted.cursorState());
    assert.equal(resumed.t.updatedIds[0], ids[2], 'the interrupted file is re-derived first');
    assert.deepEqual(resumed.t.updatedIds, ids.slice(2, 66), 'the remaining window continues, still bounded at 64');
    assert.equal(resumed.cursor.knowledge_policy_version, 1);
  });

  it('a missing v1 layout keeps its rows while v2 keeps updating', async () => {
    const home = mkdirp(tmpDir, 'wp1-missing-v1');
    const v1 = mkdirp(home, 'memories');
    const v2 = mkdirp(home, 'memories_v2');
    write(path.join(v1, 'wp1-a.md'), '# A\n');
    const v2file = write(path.join(v2, 'wp1-b.md'), '# B\n');
    const adapter = new CodexMemoryAdapter({ codexHome: home, now: () => NOW });
    await adapter.poll();
    await adapter.reconcile(tracker().opts);
    fs.rmSync(v1, { recursive: true, force: true });
    write(v2file, '# B2\n');
    await adapter.poll();
    const t = tracker();
    assert.deepEqual(await adapter.reconcile(t.opts), { updated: 1, tombstoned: 0, scanned: 1 });
    assert.deepEqual(t.t.updatedIds, ['v2/wp1-b.md']);
    assert.deepEqual(t.t.tombstoned, []);
    assert.equal(adapter.rootStatus()[v1].root, 'missing');
  });

  it('a missing v2 layout keeps its rows while v1 keeps updating', async () => {
    const home = mkdirp(tmpDir, 'wp1-missing-v2');
    const v1 = mkdirp(home, 'memories');
    const v2 = mkdirp(home, 'memories_v2');
    const v1file = write(path.join(v1, 'wp1-a.md'), '# A\n');
    write(path.join(v2, 'wp1-b.md'), '# B\n');
    const adapter = new CodexMemoryAdapter({ codexHome: home, now: () => NOW });
    await adapter.poll();
    await adapter.reconcile(tracker().opts);
    fs.rmSync(v2, { recursive: true, force: true });
    write(v1file, '# A2\n');
    await adapter.poll();
    const t = tracker();
    assert.deepEqual(await adapter.reconcile(t.opts), { updated: 1, tombstoned: 0, scanned: 1 });
    assert.deepEqual(t.t.updatedIds, ['wp1-a.md']);
    assert.deepEqual(t.t.tombstoned, []);
    assert.equal(adapter.rootStatus()[v2].root, 'missing');
  });

  it('removes the last ordinary file of a readable empty root but never a journal entry', async () => {
    const dir = mkdirp(tmpDir, 'wp1-empty', 'memories');
    write(path.join(dir, 'wp1-last.md'), '# Last\n');
    write(path.join(dir, 'builder-journal.md'), `# Journal\n## ${day(5)} — Kept\nkept body\n`);
    const journalId = `builder-journal/${day(5)}/${sha('Kept').slice(0, 8)}`;
    const adapter = new CodexMemoryAdapter({ root: dir, now: () => NOW });
    await adapter.poll();
    await adapter.reconcile(tracker().opts);
    assert.deepEqual(Object.keys(adapter.cursorState().shas).sort(), [journalId, 'wp1-last.md'].sort());
    fs.unlinkSync(path.join(dir, 'wp1-last.md'));
    fs.unlinkSync(path.join(dir, 'builder-journal.md'));
    assert.deepEqual(await adapter.poll(), []);
    assert.equal(adapter.rootStatus()[dir].root, 'readable');
    const t = tracker();
    assert.deepEqual(await adapter.reconcile(t.opts), { updated: 0, tombstoned: 1, scanned: 0 });
    assert.deepEqual(t.t.tombstoned, ['wp1-last.md']);
    assert.ok(adapter.cursorState().shas[journalId] !== undefined);
  });

  it('does not mass-delete when the root is malformed and reports it', async () => {
    const dir = mkdirp(tmpDir, 'wp1-malformed', 'memories');
    write(path.join(dir, 'wp1-keep.md'), '# Keep\n');
    const adapter = new CodexMemoryAdapter({ root: dir, now: () => NOW });
    await adapter.poll();
    await adapter.reconcile(tracker().opts);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.writeFileSync(dir, 'not a directory\n');
    const reported = [];
    const origError = console.error;
    console.error = (...args) => reported.push(args.join(' '));
    try {
      assert.deepEqual(await adapter.poll(), []);
      const t = tracker();
      assert.deepEqual(await adapter.reconcile(t.opts), { updated: 0, tombstoned: 0, scanned: 0 });
      assert.deepEqual(t.t.tombstoned, []);
    } finally {
      console.error = origError;
    }
    assert.equal(adapter.rootStatus()[dir].root, 'unreadable');
    assert.ok(reported.some((line) => line.includes('refusing layout root') && line.includes('not a directory')), 'the unreadable root is reported');
    assert.ok(adapter.cursorState().shas['wp1-keep.md'] !== undefined, 'the recorded row survives');
  });

  it('does not mass-delete when the root is unreadable (EACCES)', { skip: typeof process.getuid === 'function' && process.getuid() === 0 }, async () => {
    const dir = mkdirp(tmpDir, 'wp1-eacces', 'memories');
    write(path.join(dir, 'wp1-keep.md'), '# Keep\n');
    const adapter = new CodexMemoryAdapter({ root: dir, now: () => NOW });
    await adapter.poll();
    await adapter.reconcile(tracker().opts);
    fs.chmodSync(dir, 0o300); // write+execute only: readdir fails EACCES
    try {
      assert.deepEqual(await adapter.poll(), []);
      assert.equal(adapter.rootStatus()[dir].root, 'unreadable');
      const t = tracker();
      assert.deepEqual(await adapter.reconcile(t.opts), { updated: 0, tombstoned: 0, scanned: 0 });
      assert.deepEqual(t.t.tombstoned, []);
    } finally {
      fs.chmodSync(dir, 0o700); // so the suite teardown can remove it
    }
  });

  it('never writes to the native files and never follows a symlink out of the root', async () => {
    const dir = mkdirp(tmpDir, 'wp1-readonly', 'memories');
    write(path.join(dir, 'wp1-note.md'), '# Note\nkeep me\n');
    write(path.join(dir, 'builder-journal.md'), `# Journal\n## ${day(4)} — One\nbody\n`);
    const outside = write(path.join(tmpDir, 'wp1-outside.md'), '# Outside\nsecret\n');
    fs.symlinkSync(outside, path.join(dir, 'wp1-link.md'));
    const files = [path.join(dir, 'wp1-note.md'), path.join(dir, 'builder-journal.md'), outside];
    const snapshot = files.map((file) => {
      const stat = fs.statSync(file);
      return [file, fs.readFileSync(file, 'utf8'), stat.mtimeMs, stat.size];
    });
    const adapter = new CodexMemoryAdapter({ root: dir, now: () => NOW });
    const items = await adapter.poll();
    await adapter.reconcile(tracker().opts);
    assert.ok(!items.some((item) => item.source_id === 'wp1-link.md'));
    assert.ok(!items.some((item) => JSON.parse(item.metadata).file === outside));
    for (const [file, content, mtimeMs, size] of snapshot) {
      assert.equal(fs.readFileSync(file, 'utf8'), content, `${file} content unchanged`);
      const stat = fs.statSync(file);
      assert.equal(stat.mtimeMs, mtimeMs, `${file} mtime unchanged`);
      assert.equal(stat.size, size, `${file} size unchanged`);
    }
  });

  it('ingests both layouts as distinct rows, marks generated files and infers no preference', async () => {
    const home = mkdirp(tmpDir, 'wp1-ingest-home');
    const v1 = mkdirp(home, 'memories');
    const v2 = mkdirp(home, 'memories_v2');
    const v1Summary = '# v1 summary\n- one\n';
    write(path.join(v1, 'memory_summary.md'), v1Summary);
    write(path.join(v2, 'memory_summary.md'), '# v2 summary\n- two\n');
    write(path.join(v2, 'MEMORY.md'), '# Index\n- [n](note.md)\n');
    resetIngestState();
    await ingest.runOnce([new CodexMemoryAdapter({ codexHome: home, now: () => NOW })]);
    const v1Row = rows().find((row) => row.source_id === 'memory_summary.md');
    const v2Row = rows().find((row) => row.source_id === 'v2/memory_summary.md');
    const indexRow = rows().find((row) => row.source_id === 'v2/MEMORY.md');
    assert.ok(v1Row && v2Row && indexRow, 'the same basename in both layouts is two distinct rows');
    assert.equal(v1Row.content, v1Summary.trim());
    assert.equal(JSON.parse(v1Row.metadata).content_sha, sha(v1Summary));
    assert.match(v2Row.content, /v2 summary/);
    assert.equal(JSON.parse(v1Row.metadata).native_role, 'summary');
    assert.equal(JSON.parse(v2Row.metadata).native_role, 'summary');
    assert.equal(JSON.parse(indexRow.metadata).native_role, 'index');
    assert.equal(JSON.parse(indexRow.metadata).note_type, undefined);
    assert.ok([v1Row, v2Row, indexRow].every((row) => row.memory_type === 'codex-memory'));
    // Generated artifacts are source rows, not preference knowledge: nothing here mints a knowledge row.
    assert.equal(brain.getDb().prepare("SELECT COUNT(*) AS c FROM knowledge WHERE extraction_method = 'memory-file'").get().c, 0);
    // A replay through ingest writes no row again.
    await ingest.runOnce([new CodexMemoryAdapter({ codexHome: home, now: () => NOW })]);
    assert.equal(brain.getCheckpoint('ingest:codex-memory').metadata.includes('"memories_ingested":0'), true);
  });

  it('through ingest, an empty readable root tombstones the deleted file and keeps the journal row', async () => {
    const dir = mkdirp(tmpDir, 'wp1-ingest-empty', 'memories');
    write(path.join(dir, 'wp1-ordinary.md'), '# Ordinary\n');
    write(path.join(dir, 'builder-journal.md'), `# Journal\n## ${day(3)} — Kept\nkept body\n`);
    const journalId = `builder-journal/${day(3)}/${sha('Kept').slice(0, 8)}`;
    resetIngestState();
    const adapter = () => new CodexMemoryAdapter({ root: dir, now: () => NOW });
    await ingest.runOnce([adapter()]);
    assert.ok(rows().some((row) => row.source_id === 'wp1-ordinary.md'));
    assert.ok(rows().some((row) => row.source_id === journalId));
    fs.unlinkSync(path.join(dir, 'wp1-ordinary.md'));
    fs.unlinkSync(path.join(dir, 'builder-journal.md'));
    await ingest.runOnce([adapter()]);
    const ordinary = rows().find((row) => row.source_id === 'wp1-ordinary.md');
    assert.equal(ordinary.content, '[unsent]');
    assert.equal(JSON.parse(ordinary.metadata).unsent, 1);
    assert.notEqual(rows().find((row) => row.source_id === journalId).content, '[unsent]');
  });

  // Reads must stay inside the configured roots. listMarkdownFiles only refuses symlinked *entries* below a
  // supplied root, so a configured path that is itself a symlink (or a rollout_summaries that is) has to be
  // refused here — otherwise the helper would happily list the link target.
  it('refuses a symlinked layout root: no import from the outside tree, no tombstone of its rows', async () => {
    const home = mkdirp(tmpDir, 'wp1-symlink-root');
    const dir = mkdirp(home, 'memories');
    const outside = mkdirp(tmpDir, 'wp1-symlink-root-outside');
    write(path.join(dir, 'wp1-real.md'), '# real\n');
    write(path.join(dir, 'rollout_summaries', 'wp1-r.md'), '# rollout\n');
    write(path.join(outside, 'wp1-real.md'), '# outside real\n'); // same id, different content: an update if followed
    write(path.join(outside, 'wp1-outside-only.md'), '# outside only\n'); // an import if followed
    write(path.join(outside, 'rollout_summaries', 'wp1-r.md'), '# outside rollout\n');
    const adapter = new CodexMemoryAdapter({ codexHome: home, now: () => NOW });
    await adapter.poll();
    await adapter.reconcile(tracker().opts);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.symlinkSync(outside, dir);
    const t = tracker();
    const { lines, value } = await withCapturedErrors(async () => ({
      fresh: await adapter.poll(),
      result: await adapter.reconcile(t.opts),
    }));
    assert.deepEqual(value.fresh, [], 'nothing under the symlinked layout is imported');
    assert.deepEqual(value.result, { updated: 0, tombstoned: 0, scanned: 0 });
    assert.deepEqual(t.t.updatedIds, []);
    assert.deepEqual(t.t.tombstoned, []);
    assert.deepEqual(adapter.rootStatus()[dir], { root: 'unreadable', rollout: 'unreadable' });
    assert.ok(lines.some((line) => line.includes('refusing layout root') && line.includes('symlink')));
  });

  it('skips a symlinked rollout directory without opening it and keeps its recorded rows', async () => {
    const dir = mkdirp(tmpDir, 'wp1-symlink-rollout', 'memories');
    const outside = mkdirp(tmpDir, 'wp1-symlink-rollout-outside');
    write(path.join(dir, 'wp1-keep.md'), '# keep\n');
    write(path.join(dir, 'rollout_summaries', 'wp1-r.md'), '# rollout\n');
    write(path.join(outside, 'wp1-r.md'), '# outside rollout\n'); // an update if the link is followed
    write(path.join(outside, 'wp1-outside-r.md'), '# outside new\n'); // an import if the link is followed
    write(path.join(outside, 'outside-marker.md'), '# outside marker\n');
    const adapter = new CodexMemoryAdapter({ root: dir, now: () => NOW });
    await adapter.poll();
    await adapter.reconcile(tracker().opts);
    fs.rmSync(path.join(dir, 'rollout_summaries'), { recursive: true, force: true });
    fs.symlinkSync(outside, path.join(dir, 'rollout_summaries'));
    const t = tracker();
    const { lines, value } = await withCapturedErrors(async () => ({
      fresh: await adapter.poll(),
      result: await adapter.reconcile(t.opts),
    }));
    assert.deepEqual(value.fresh, []);
    assert.ok(!value.fresh.some((item) => item.source_id.includes('outside')), 'no outside marker is imported');
    assert.deepEqual(value.result, { updated: 0, tombstoned: 0, scanned: 1 });
    assert.deepEqual(t.t.updatedIds, []);
    assert.deepEqual(t.t.tombstoned, [], 'the recorded rollout row is not tombstoned');
    assert.equal(adapter.rootStatus()[dir].root, 'readable');
    assert.equal(adapter.rootStatus()[dir].rollout, 'unreadable');
    assert.ok(lines.some((line) => line.includes('refusing rollout directory')));
  });

  it('refuses a rollout path that is a plain file: no import and no tombstone', async () => {
    const dir = mkdirp(tmpDir, 'wp1-rollout-file', 'memories');
    write(path.join(dir, 'wp1-keep.md'), '# keep\n');
    write(path.join(dir, 'rollout_summaries', 'wp1-r.md'), '# rollout\n');
    const adapter = new CodexMemoryAdapter({ root: dir, now: () => NOW });
    await adapter.poll();
    await adapter.reconcile(tracker().opts);
    fs.rmSync(path.join(dir, 'rollout_summaries'), { recursive: true, force: true });
    fs.writeFileSync(path.join(dir, 'rollout_summaries'), 'not a directory\n');
    const t = tracker();
    const { lines, value } = await withCapturedErrors(async () => {
      await adapter.poll();
      return adapter.reconcile(t.opts);
    });
    assert.deepEqual(value, { updated: 0, tombstoned: 0, scanned: 1 });
    assert.deepEqual(t.t.tombstoned, []);
    assert.equal(adapter.rootStatus()[dir].rollout, 'unreadable');
    assert.ok(lines.some((line) => line.includes('refusing rollout directory') && line.includes('not a directory')));
  });

  it('tombstones a rollout entry when its subtree is a readable real directory and the file is gone', async () => {
    const dir = mkdirp(tmpDir, 'wp1-rollout-empty', 'memories');
    write(path.join(dir, 'rollout_summaries', 'wp1-r.md'), '# rollout\n');
    const adapter = new CodexMemoryAdapter({ root: dir, now: () => NOW });
    await adapter.poll();
    await adapter.reconcile(tracker().opts);
    fs.unlinkSync(path.join(dir, 'rollout_summaries', 'wp1-r.md'));
    await adapter.poll();
    const t = tracker();
    assert.deepEqual(await adapter.reconcile(t.opts), { updated: 0, tombstoned: 1, scanned: 0 });
    assert.deepEqual(t.t.tombstoned, ['rollout_summaries/wp1-r.md']);
    assert.equal(adapter.rootStatus()[dir].rollout, 'readable');
  });

  it('keeps rollout rows when the rollout subtree is absent', async () => {
    const dir = mkdirp(tmpDir, 'wp1-rollout-absent', 'memories');
    write(path.join(dir, 'wp1-keep.md'), '# keep\n');
    write(path.join(dir, 'rollout_summaries', 'wp1-r.md'), '# rollout\n');
    const adapter = new CodexMemoryAdapter({ root: dir, now: () => NOW });
    await adapter.poll();
    await adapter.reconcile(tracker().opts);
    fs.rmSync(path.join(dir, 'rollout_summaries'), { recursive: true, force: true });
    await adapter.poll();
    const t = tracker();
    assert.deepEqual(await adapter.reconcile(t.opts), { updated: 0, tombstoned: 0, scanned: 1 });
    assert.deepEqual(t.t.tombstoned, []);
    assert.equal(adapter.rootStatus()[dir].rollout, 'missing');
  });
});
