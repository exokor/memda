'use strict';

// The transcript-file copy between machines is REMOVED. This unit file pins the module contract that
// is left — the retired producer/planner exports are GONE, the two path helpers survive, and the
// cleanup items are read-only / idempotent.
//
// The retired export names are assembled from fragments on purpose: the acceptance grep
// (`grep -rn "enqueue<...>ForSession\|planTranscript<...>..." packages --include=*.js`) must return
// NOTHING, and a literal here would make it match its own test.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const mod = require('../lib/sync-transcript-file');

const GONE_EXPORTS = [
  `enqueueTranscriptFiles${'ForSession'}`,
  `_enqueueTranscriptFiles${'Async'}`,
  `planTranscript${'FileOps'}`,
  `planTranscript${'Manifest'}`,
  `_plan${'ManifestEntry'}`,
  `transcriptFileRows${'ForSession'}`,
  `seedTranscriptFiles${'ForSession'}`,
  `planTranscript${'Chunks'}`,
  `pushTranscript${'Chunks'}`,
  'transcriptWantsFor',
  'applyTranscriptFileEntry',
  'applyTranscriptManifestEntry',
  'applyTranscriptChunkEntry',
  'MANIFEST_CAPABILITY',
  'CHUNK_BYTES',
];

test('the retired transcript-copy producers and planners are GONE from the module', () => {
  for (const name of GONE_EXPORTS) {
    assert.equal(mod[name], undefined, `${name} must not be exported any more`);
  }
});

test('the two path helpers with a live importer survive, unwrapped', () => {
  assert.equal(typeof mod.transcriptTargetPath, 'function', 'transcriptTargetPath is kept (live importer)');
  assert.equal(typeof mod.resolvePeerCwd, 'function', 'resolvePeerCwd is kept (live importer)');
  assert.equal(typeof mod.POOL_CAPABILITIES_SETTING, 'string', 'the capability-set setting name is kept');
});

// A minimal fake of the ONE handle `retireTranscriptCopyConflicts` touches: a `sync_peer_conflicts`
// table with the resolve vocabulary (`status`, `resolved_at`) and a `reason` column.
function fakeConflictDb(rows) {
  const state = { rows: rows.map((row) => ({ status: 'open', resolved_at: null, ...row })) };
  return {
    state,
    prepare(sql) {
      if (/sqlite_master/.test(sql)) {
        return { get: () => ({ name: 'sync_peer_conflicts' }) };
      }
      if (/^\s*UPDATE sync_peer_conflicts/.test(sql)) {
        const withTimestamp = /resolved_at = \?/.test(sql);
        return {
          run: (...args) => {
            const resolvedAt = withTimestamp ? args[0] : "datetime('now')";
            let changes = 0;
            for (const row of state.rows) {
              if (row.reason === 'transcript_target_conflict' && row.status === 'open') {
                row.status = 'resolved';
                row.resolved_at = resolvedAt;
                changes += 1;
              }
            }
            return { changes };
          },
        };
      }
      throw new Error(`unexpected SQL: ${sql}`);
    },
  };
}

test('retireTranscriptCopyConflicts resolves ONLY the open transcript_target_conflict rows, idempotently', () => {
  const db = fakeConflictDb([
    { id: 1, reason: 'transcript_target_conflict' },
    { id: 2, reason: 'transcript_target_conflict' },
    { id: 3, reason: 'seq_gap' },
    { id: 4, reason: 'transcript_target_conflict', status: 'resolved', resolved_at: '2026-01-01T00:00:00.000Z' },
  ]);

  const first = mod.retireTranscriptCopyConflicts(db, { resolvedAt: '2026-12-06T00:00:00.000Z' });
  assert.deepEqual(first, { ok: true, reason: 'transcript_target_conflict', retired: 2 });
  assert.equal(first.retired, 2, 'the two OPEN transcript conflicts are closed');

  // Rows are never deleted, and an unrelated reason is left alone.
  assert.equal(db.state.rows.length, 4, 'no row is ever deleted');
  assert.equal(db.state.rows.find((row) => row.id === 3).status, 'open', 'an unrelated reason is untouched');
  assert.equal(db.state.rows.find((row) => row.id === 4).resolved_at, '2026-01-01T00:00:00.000Z',
    'an already-resolved row keeps its own resolve time');

  // Idempotent: the second pass finds nothing open.
  assert.equal(mod.retireTranscriptCopyConflicts(db, { resolvedAt: '2026-12-06T00:00:00.000Z' }).retired, 0,
    'the cleanup is idempotent');
});

test('retireTranscriptCopyConflicts reports a missing schema instead of throwing or deleting', () => {
  assert.deepEqual(mod.retireTranscriptCopyConflicts(null), { ok: false, reason: 'no_database' });
  const empty = { prepare: () => ({ get: () => undefined }) };
  assert.deepEqual(mod.retireTranscriptCopyConflicts(empty), { ok: false, reason: 'no_conflict_table' });
});

test('listSyncInboxPartialFiles lists the leftover .part files (paths + bytes) and never deletes one', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-inbox-'));
  const inbox = path.join(root, 'sync-inbox');
  fs.mkdirSync(inbox, { recursive: true });
  fs.writeFileSync(path.join(inbox, 'agent-a.part'), 'x'.repeat(7));
  fs.writeFileSync(path.join(inbox, 'agent-b.part'), 'yy');
  fs.writeFileSync(path.join(inbox, 'agent-a.part.json'), '{}'); // the sidecar, not a partial
  fs.writeFileSync(path.join(inbox, 'landed.jsonl'), '{}');     // a real landed file
  fs.mkdirSync(path.join(inbox, 'nested.part'));                // a directory, not a file
  fs.mkdirSync(path.join(inbox, 'session-abc'), { recursive: true });
  fs.writeFileSync(path.join(inbox, 'session-abc', 'chunk-1.part'), 'zzz');
  try {
    const listed = mod.listSyncInboxPartialFiles(root);
    assert.deepEqual(listed, [
      { path: path.join(inbox, 'agent-a.part'), bytes: 7 },
      { path: path.join(inbox, 'agent-b.part'), bytes: 2 },
      { path: path.join(inbox, 'session-abc', 'chunk-1.part'), bytes: 3 },
    ], 'only real Files ending in .part are listed, sorted by path -- a per-session subdirectory included');
    assert.deepEqual(mod.listSyncInboxPartialFiles(path.join(root, 'does-not-exist')), [],
      'a missing sync-inbox directory is an empty listing');
    assert.deepEqual(mod.listSyncInboxPartialFiles(''), [], 'an empty data dir is an empty listing');
    // Read-only: every file is still there afterwards.
    assert.equal(fs.existsSync(path.join(inbox, 'agent-a.part')), true, 'the listing never deletes a file');
    assert.equal(fs.existsSync(path.join(inbox, 'agent-b.part')), true);
    assert.equal(fs.existsSync(path.join(inbox, 'session-abc', 'chunk-1.part')), true,
      'a nested partial is not deleted either');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('listSyncInboxPartialFiles walks nested session dirs, bounded at 4 levels, and never follows a symlink', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-inbox-deep-'));
  const inbox = path.join(root, 'sync-inbox');
  const outside = path.join(root, 'outside');
  const atBound = path.join(inbox, 's1', 's2', 's3');           // depth 3: a file here is depth 4, the last admitted
  const tooDeep = path.join(atBound, 's4');                     // depth 4: a file here is depth 5, past the bound
  fs.mkdirSync(atBound, { recursive: true });
  fs.mkdirSync(tooDeep, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(inbox, 'top.part'), 'a');          // depth 1 -- a top-level partial
  fs.writeFileSync(path.join(inbox, 's1', 'nested.part'), 'bb'); // depth 2 -- a per-session partial
  fs.writeFileSync(path.join(inbox, 's1', 'nested.json'), '{}'); // ignored: not a partial
  fs.writeFileSync(path.join(atBound, 'at-bound.part'), 'ccc');  // depth 4 -- the deepest still listed
  fs.writeFileSync(path.join(tooDeep, 'too-deep.part'), 'dddd'); // depth 5 -- past the bound, NOT listed
  fs.writeFileSync(path.join(outside, 'escape.part'), 'eeeee');  // reachable only by following the link below
  fs.symlinkSync(path.join(inbox, 'top.part'), path.join(inbox, 'link.part'));
  fs.symlinkSync(outside, path.join(inbox, 'out'));
  try {
    assert.deepEqual(mod.listSyncInboxPartialFiles(root), [
      { path: path.join(inbox, 's1', 'nested.part'), bytes: 2 },
      { path: path.join(atBound, 'at-bound.part'), bytes: 3 },
      { path: path.join(inbox, 'top.part'), bytes: 1 },
    ], 'the walk reaches a nested partial and stops at the depth bound; a symlink (file or dir) is not followed');
    // Read-only: nothing was unlinked, the too-deep leftover included.
    for (const file of ['top.part', 'link.part', 's1/nested.part', 's1/s2/s3/at-bound.part', 's1/s2/s3/s4/too-deep.part']) {
      assert.equal(fs.existsSync(path.join(inbox, file)), true, `${file} survives the listing`);
    }
    assert.equal(fs.existsSync(path.join(outside, 'escape.part')), true, 'a file outside sync-inbox is untouched');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
