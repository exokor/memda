'use strict';

// A compaction journal's repoKey must
// resolve through repo-identity.js's --git-common-dir collapse
// (coding/repo-identity.js) at the two coding-orchestrator.js call sites
// that feed session-journal.js's `source_channel` (maybeCompactCodingContext
// / runManualCodingCompaction), and session-journal.js must never silently
// stringify a non-string repoKey into the literal "[object Object]".
//
// Correction: the earlier belief that coding memory "already crosses
// worktrees" was WRONG — each checkout keyed the SAME repo separately. This
// suite proves the ACTUAL current (pre-fix) keying behaviour is per-worktree
// via a real temp git repo + `git worktree add`, not an assumption.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const { maybeCompactCodingContext, runManualCodingCompaction } = require('../coding-orchestrator');
const {
  buildJournalEntry,
  buildJournalSegment,
  resolveJournalRepoKey,
  migrateJournalRepoKeys,
} = require('../coding/session-journal');
const { renderProjectMemory } = require('../coding/project-memory');
const repoIdentity = require('../coding/repo-identity');

function git(args, cwd) {
  return execFileSync('git', args, { env: sanitizedGitEnv(), cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeLinkedWorktreeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-repo-key-'));
  const main = path.join(root, 'main');
  const linked = path.join(root, 'linked');
  fs.mkdirSync(main);
  git(['init'], main);
  git(['config', 'user.email', 'fixture@example.invalid'], main);
  git(['config', 'user.name', 'Fixture'], main);
  fs.writeFileSync(path.join(main, 'README.md'), 'fixture\n');
  git(['add', 'README.md'], main);
  git(['commit', '-m', 'fixture'], main);
  git(['worktree', 'add', '-b', 'linked-fixture', linked], main);
  return {
    root,
    main,
    linked,
    cleanup() {
      try { git(['worktree', 'remove', '--force', linked], main); } catch {}
      repoIdentity.clearRepoIdentityCache();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

// A capturing journal dispatcher: mirrors coding/session-journal.js's
// createInlineJournalDispatcher shape but records the built row instead of
// writing to a real brain, so tests can inspect the exact repoKey /
// source_channel the compaction pipeline produced.
function makeCapturingDispatcher() {
  const entries = [];
  const segments = [];
  return {
    entries,
    segments,
    dispatchEntry(entry) { entries.push(entry); return Promise.resolve({ id: `entry-${entries.length}` }); },
    dispatchSegment(segment) { segments.push(segment); return Promise.resolve({ id: `segment-${segments.length}` }); },
  };
}

function fakeCompactionService() {
  return {
    observeUsage() {},
    shouldPrune() { return false; },
    shouldCompact() { return true; },
    async compact(inputMessages) {
      return {
        compacted: true,
        messages: inputMessages,
        metadata: { compactionId: 'fixture-compaction' },
        tokensBeforeCompaction: 1000,
        tokensAfterCompaction: 200,
      };
    },
  };
}

async function flushMicrotasks() {
  // scheduleCommittedJournal -> scheduleJournalSegment's dispatchOffThread
  // schedules via setImmediate and is not awaited by the compaction
  // transaction — give it a turn before asserting on captured rows.
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

// ---------------------------------------------------------------------------
// Two linked worktrees of one repo produce the same
// repo_key AND the same source_channel.
// ---------------------------------------------------------------------------

test('maybeCompactCodingContext gives linked worktrees the same journal-segment repoKey/source_channel', async (t) => {
  const fixture = makeLinkedWorktreeRepo();
  t.after(() => fixture.cleanup());

  async function compactFrom(cwd) {
    const dispatcher = makeCapturingDispatcher();
    const messages = [
      { role: 'user', content: 'turn one' },
      { role: 'assistant', content: 'answer one' },
      { role: 'user', content: 'turn two' },
      { role: 'assistant', content: 'answer two' },
    ];
    await maybeCompactCodingContext({
      messages,
      compactionService: fakeCompactionService(),
      sessionId: 'sess-compaction',
      cwd,
      opts: { compactionDurability: 'ephemeral', journalDispatcher: dispatcher },
    });
    await flushMicrotasks();
    assert.equal(dispatcher.segments.length, 1, 'compaction must have scheduled exactly one journal segment');
    return dispatcher.segments[0].source_channel;
  }

  const mainKey = await compactFrom(fixture.main);
  const linkedKey = await compactFrom(fixture.linked);

  assert.equal(mainKey, fs.realpathSync(fixture.main), 'repoKey must be the canonical repo root, not the worktree cwd');
  assert.equal(linkedKey, mainKey, 'a linked worktree must resolve to the SAME repo_key/source_channel as the main checkout');
});

test('runManualCodingCompaction (/compact) gives linked worktrees the same journal-segment repoKey — the live manual-/compact bug', async (t) => {
  // coding/command-registry.js's /compact handler passes `opts: request` (the
  // raw chat request) straight through — it never sets opts.repoKey or
  // opts._journalRepoKey. Before this fix that meant every manual /compact
  // journal segment was keyed by the bare worktree cwd.
  const fixture = makeLinkedWorktreeRepo();
  t.after(() => fixture.cleanup());

  async function compactFrom(cwd) {
    const dispatcher = makeCapturingDispatcher();
    const result = await runManualCodingCompaction({
      messages: [
        { role: 'user', content: 'turn one' },
        { role: 'assistant', content: 'answer one' },
        { role: 'user', content: 'turn two' },
        { role: 'assistant', content: 'answer two' },
        { role: 'user', content: '/compact' },
      ],
      compactionService: fakeCompactionService(),
      llm: { type: 'claude' },
      modelId: 'claude-opus-4-8',
      opts: { compactionDurability: 'ephemeral', journalDispatcher: dispatcher }, // NOT opts.repoKey — matches the real /compact caller
      sid: 'sess-manual-compact',
      cwd,
      transcript: null,
      emitProgress: () => {},
      runtimeMode: { id: 'coding-command' },
    });
    assert.equal(result.success, true);
    await flushMicrotasks();
    assert.equal(dispatcher.segments.length, 1, 'manual /compact must have scheduled exactly one journal segment');
    return dispatcher.segments[0].source_channel;
  }

  const mainKey = await compactFrom(fixture.main);
  const linkedKey = await compactFrom(fixture.linked);

  assert.equal(linkedKey, mainKey, 'manual /compact on a linked worktree must key the journal the same as the main checkout');
});

// ---------------------------------------------------------------------------
// No repo_key / source_channel can be a stringified object
// — the writer rejects non-strings.
// ---------------------------------------------------------------------------

test('an object opts.repoKey is rejected at the coding-orchestrator call site, never silently stringified', async () => {
  const dispatcher = makeCapturingDispatcher();
  const messages = [
    { role: 'user', content: 'turn one' },
    { role: 'assistant', content: 'answer one' },
    { role: 'user', content: 'turn two' },
    { role: 'assistant', content: 'answer two' },
  ];
  await assert.rejects(
    () => maybeCompactCodingContext({
      messages,
      compactionService: fakeCompactionService(),
      sessionId: 'sess-bad-repokey',
      cwd: process.cwd(),
      opts: { compactionDurability: 'ephemeral', journalDispatcher: dispatcher, repoKey: { malicious: true } },
    }),
    /journal repoKey must be a string/,
  );
  assert.equal(dispatcher.segments.length, 0, 'no journal segment may be written for a rejected repoKey');
});

test('an object opts.repoKey fails the manual /compact turn instead of writing "[object Object]"', async () => {
  const dispatcher = makeCapturingDispatcher();
  const result = await runManualCodingCompaction({
    messages: [
      { role: 'user', content: 'turn one' },
      { role: 'assistant', content: 'answer one' },
      { role: 'user', content: 'turn two' },
      { role: 'assistant', content: 'answer two' },
      { role: 'user', content: '/compact' },
    ],
    compactionService: fakeCompactionService(),
    llm: { type: 'claude' },
    modelId: 'claude-opus-4-8',
    opts: { compactionDurability: 'ephemeral', journalDispatcher: dispatcher, repoKey: { malicious: true } },
    sid: 'sess-manual-bad-repokey',
    cwd: process.cwd(),
    transcript: null,
    emitProgress: () => {},
    runtimeMode: { id: 'coding-command' },
  });
  // runManualCodingCompaction's runCompactionTransaction call is wrapped in a
  // try/catch (coding-orchestrator.js ~2420-2481) — the thrown TypeError
  // surfaces as a failed turn, not a crash, but the turn must fail loud
  // rather than ever persist a stringified object.
  assert.equal(result.success, false);
  assert.match(result.stderr, /journal repoKey must be a string/);
  assert.equal(dispatcher.segments.length, 0, 'no journal segment may be written for a rejected repoKey');
});

test('session-journal.js rejects a non-string repoKey directly (buildJournalEntry / buildJournalSegment)', () => {
  assert.throws(() => resolveJournalRepoKey({ malicious: true }), /journal repoKey must be a string/);
  assert.throws(() => resolveJournalRepoKey(['a', 'b']), /journal repoKey must be a string \(got array\)/);
  assert.equal(resolveJournalRepoKey(undefined), '');
  assert.equal(resolveJournalRepoKey(''), '');
  assert.equal(resolveJournalRepoKey('/repo'), '/repo');

  assert.throws(
    () => buildJournalEntry({
      runId: 'run-1', sessionId: 'session-1', repoKey: { malicious: true }, terminalStatus: 'done',
    }),
    /journal repoKey must be a string/,
  );
  assert.throws(
    () => buildJournalSegment({
      runId: 'run-1', sessionId: 'session-1', compactionId: 'c-1', repoKey: { malicious: true },
    }),
    /journal repoKey must be a string/,
  );

  // Confirm the literal defect string can never appear even indirectly
  // (e.g. via a caller that catches and re-serializes).
  let caught = null;
  try {
    buildJournalEntry({ runId: 'r', sessionId: 's', repoKey: { toString() { return '[object Object]'; } }, terminalStatus: 'done' });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof TypeError);
});

// ---------------------------------------------------------------------------
// Existing rows keyed by worktree path remain retrievable
// after the change — a fixture DB seeded the OLD way, read through the NEW
// code path.
// ---------------------------------------------------------------------------

test('migrateJournalRepoKeys rewrites an old worktree-keyed row so renderProjectMemory (the real, unmodified read path) finds it again', (t) => {
  const fixture = makeLinkedWorktreeRepo();
  t.after(() => fixture.cleanup());

  // Seed exactly the OLD (pre-fix) way: source_channel = the worktree's own
  // path (what coding-orchestrator.js used to fall back to), not the
  // canonical repo root.
  const oldRow = {
    id: 'old-row-1',
    source: 'memda-coding',
    source_channel: fixture.linked,
    memory_type: 'coding_journal',
    archived_at: null,
    metadata: JSON.stringify({ repoKey: fixture.linked, sessionId: 'old-session', terminalStatus: 'done', request: 'old work' }),
    content: 'old journal content',
    timestamp: '2026-01-01T00:00:00.000Z',
  };

  const rows = [oldRow];
  const fakeDb = {
    prepare(sql) {
      if (/SELECT id, source_channel, metadata FROM memories/.test(sql)) {
        return { all: () => rows.filter((r) => r.source === 'memda-coding' && r.source_channel) };
      }
      if (/UPDATE memories SET source_channel/.test(sql)) {
        return {
          run: (sourceChannel, metadata, id) => {
            const row = rows.find((r) => r.id === id);
            if (row) { row.source_channel = sourceChannel; row.metadata = metadata; }
          },
        };
      }
      throw new Error(`unexpected SQL in fixture: ${sql}`);
    },
  };
  const fakeBrain = { getDb: () => fakeDb };

  // The canonical key a fresh turn on THIS repo would compute today (matches
  // what maybeCompactCodingContext/runManualCodingCompaction now resolve).
  const canonicalKey = repoIdentity.canonicalRepoKey(fixture.main);

  // Before migration: the real, unmodified read path (renderProjectMemory's
  // exact source_channel === repoKey match) does NOT find the old row when
  // queried with the new canonical key.
  const before = renderProjectMemory(rows, { repoKey: canonicalKey });
  assert.equal(before, '', 'pre-migration, an old worktree-keyed row must not spuriously match under the canonical key');

  const summary = migrateJournalRepoKeys(fakeBrain);
  assert.equal(summary.scanned, 1);
  assert.equal(summary.updated, 1);
  assert.equal(summary.errors, 0);
  assert.equal(rows[0].source_channel, canonicalKey, 'migration must rewrite source_channel to the canonical key');
  assert.equal(JSON.parse(rows[0].metadata).repoKey, canonicalKey, 'migration must mirror the canonical key into metadata.repoKey too');

  // After migration: the SAME unmodified read path now finds it.
  const after = renderProjectMemory(rows, { repoKey: canonicalKey });
  assert.match(after, /old work/, 'post-migration, the old row must be retrievable through the real project-memory read path');
});

test('migrateJournalRepoKeys is best-effort and non-destructive when the old path can no longer be resolved', () => {
  const rows = [{
    id: 'orphan-row',
    source: 'memda-coding',
    source_channel: '/this/worktree/no/longer/exists/on/disk',
    memory_type: 'coding_journal',
    metadata: JSON.stringify({ repoKey: '/this/worktree/no/longer/exists/on/disk' }),
  }];
  const fakeDb = {
    prepare(sql) {
      if (/SELECT/.test(sql)) return { all: () => rows };
      if (/UPDATE/.test(sql)) return { run: () => { throw new Error('must not be called for an unresolvable row'); } };
      throw new Error('unexpected SQL');
    },
  };
  const summary = migrateJournalRepoKeys({ getDb: () => fakeDb });
  assert.equal(summary.scanned, 1);
  assert.equal(summary.updated, 0);
  assert.equal(summary.skipped, 1);
  assert.equal(rows[0].source_channel, '/this/worktree/no/longer/exists/on/disk', 'an unresolvable row must be left exactly as it was, never corrupted');
});

// ---------------------------------------------------------------------------
// repo-identity.js is called, not re-implemented.
// ---------------------------------------------------------------------------

test('maybeCompactCodingContext calls coding/repo-identity.js\'s canonicalRepoKey (spy), and never spawns git directly itself', async (t) => {
  const fixture = makeLinkedWorktreeRepo();
  t.after(() => fixture.cleanup());

  const original = repoIdentity.canonicalRepoKey;
  let calls = 0;
  repoIdentity.canonicalRepoKey = (...args) => { calls += 1; return original(...args); };
  t.after(() => { repoIdentity.canonicalRepoKey = original; });

  const dispatcher = makeCapturingDispatcher();
  await maybeCompactCodingContext({
    messages: [
      { role: 'user', content: 'turn one' },
      { role: 'assistant', content: 'answer one' },
      { role: 'user', content: 'turn two' },
      { role: 'assistant', content: 'answer two' },
    ],
    compactionService: fakeCompactionService(),
    sessionId: 'sess-spy',
    cwd: fixture.linked,
    opts: { compactionDurability: 'ephemeral', journalDispatcher: dispatcher },
  });

  assert.ok(calls >= 1, 'the fix must call repo-identity.js\'s canonicalRepoKey, not re-derive the repo root itself');
});

test('coding-orchestrator.js and coding/session-journal.js do not re-implement --git-common-dir resolution', () => {
  const fs2 = require('node:fs');
  const orchestrator = fs2.readFileSync(path.join(__dirname, '..', 'coding-orchestrator.js'), 'utf8');
  const sessionJournal = fs2.readFileSync(path.join(__dirname, '..', 'coding', 'session-journal.js'), 'utf8');
  for (const [name, text] of [['coding-orchestrator.js', orchestrator], ['coding/session-journal.js', sessionJournal]]) {
    assert.doesNotMatch(text, /execFileSync\(\s*['"]git['"]/, `${name} must not shell out to git directly (that's repo-identity.js's job)`);
    assert.doesNotMatch(text, /['"]--show-toplevel['"]|['"]--git-common-dir['"]/, `${name} must not re-derive git rev-parse flags itself`);
  }
  assert.match(orchestrator, /require\(['"]\.\/coding\/repo-identity['"]\)/, 'coding-orchestrator.js must call repo-identity.js');
});
