'use strict';

// Restore-path sync reads (the per-restart storm).
//  (a) detectRestoreInterruption's 2MB tail read moves to a read-pool op
//      (restoreInterruptionTail); the pure decision stays on main; pool failure = "no
//      interruption detected" (skip), never a main-thread read.
//  (b) memda-transcript readSessionMeta/readLastUuid become bounded reads (64KB prefix /
//      256KB tail) with a full-read fallback only for files < 1MB.
//  (c) codex rollout resolution: one prebuilt filename-id → path index consulted by
//      findCodexSessionFiles(ByFilename); _readCodexRolloutMetadata memoized by (path, mtimeMs).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { createReadPoolClient } = require('../lib/read-pool-client');
const {
  detectRestoreInterruption,
  detectRestoreInterruptionFromEntries,
  resolveRestoreInterruptionTarget,
  detectRestoreInterruptionFromTail,
  _private: interruptionPrivate,
} = require('../lib/restore-interruption-detector');
const memdaTranscript = require('../lib/memda-transcript');
const sessionHistory = require('../lib/session-history');

function tmpDirSync(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ---------- (a) interruption tail off-thread ----------

test('restoreInterruptionTail worker op returns the same tail entries the sync reader produces', async () => {
  const dir = tmpDirSync('ctm-restore-interruption-');
  const p = path.join(dir, 'session.jsonl');
  const lines = [
    { type: 'user', message: { role: 'user', content: 'do the thing' }, timestamp: '2026-07-01T00:00:00Z' },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash' }], stop_reason: 'tool_use' }, timestamp: '2026-07-01T00:00:01Z' },
  ];
  fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

  const expected = interruptionPrivate._readJsonlTail(p);
  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 10000 });
  try {
    await pool.start();
    const res = await pool.request('restoreInterruptionTail', { path: p });
    assert.deepEqual(res.entries, expected.entries, 'worker tail parses the identical entries');
    assert.equal(res.size, expected.size);
  } finally {
    await pool.close();
  }
});

test('resolveRestoreInterruptionTarget + detectRestoreInterruptionFromTail compose to the same result as detectRestoreInterruption', () => {
  const dir = tmpDirSync('ctm-restore-interruption-compose-');
  const p = path.join(dir, 'session.jsonl');
  fs.writeFileSync(p, JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash' }], stop_reason: 'tool_use' },
    timestamp: '2026-07-01T00:00:01Z',
  }) + '\n');
  const now = Date.now();

  const direct = detectRestoreInterruption({ task: {}, agentType: 'claude', jsonlPath: p, now });
  const target = resolveRestoreInterruptionTarget({ task: {}, agentType: 'claude', jsonlPath: p });
  assert.equal(target.skip, false);
  const tail = interruptionPrivate._readJsonlTail(target.filePath);
  const composed = detectRestoreInterruptionFromTail(target, tail, now);
  assert.deepEqual(composed, direct, 'off-thread decomposition must produce the identical result');
  assert.equal(direct.interrupted, true, 'sanity: a dangling tool_use is an interruption');
});

test('unsupported provider / missing path skip without any file read', () => {
  const unsupported = resolveRestoreInterruptionTarget({ task: {}, agentType: 'shell' });
  assert.deepEqual(unsupported, { skip: true, reason: 'unsupported_provider' });
  const missing = resolveRestoreInterruptionTarget({ task: {}, agentType: 'claude' });
  assert.deepEqual(missing, { skip: true, reason: 'missing_transcript_path' });
});

test('source guard: the restore loop awaits the off-thread detector; pool failure yields no-interruption (never a main read)', () => {
  const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.match(source, /await _detectRestoreInterruptionOffThread\(\{/, 'restoreNext must use the off-thread wrapper');
  const fnStart = source.indexOf('async function _detectRestoreInterruptionOffThread(');
  assert.notEqual(fnStart, -1);
  const fnBody = source.slice(fnStart, source.indexOf('\nasync function _buildRecentSessionsOffThread', fnStart));
  assert.match(fnBody, /onFail: \(\) => \(\{ interrupted: false, reason: 'offthread_unavailable'/,
    'pool failure must resolve to "no interruption", not a main-thread tail read');
  // The only detectRestoreInterruption call inside the wrapper is the explicit env-gated legacy path.
  assert.match(fnBody, /CTM_RESTORE_INTERRUPTION_OFFLOAD === '0'/, 'legacy on-main path must be opt-out only');
});

// ---------- (b) bounded memda-transcript reads ----------

test('readSessionMeta parity — first-line meta, meta-missing, empty file', async () => {
  const dir = tmpDirSync('ctm-transcript-meta-');
  const sessionId = '22222222-2222-4222-8222-222222222222';

  // Normal transcript: meta first line.
  const p1 = memdaTranscript.sessionPath(dir, sessionId);
  const meta = memdaTranscript.createSession(p1, { sessionId, label: 'bounded read test' });
  memdaTranscript.appendUserMessage(p1, { sessionId, text: 'hello', parentUuid: meta.uuid });
  // Appends are queued on the async per-file appender by default; drain
  // before reading the file back.
  await memdaTranscript.flushAll();
  const got = memdaTranscript.readSessionMeta(p1);
  assert.ok(got && got.type === 'session_meta' && got.sessionId === sessionId);

  // Meta missing entirely.
  const p2 = path.join(dir, 'no-meta.jsonl');
  fs.writeFileSync(p2, JSON.stringify({ type: 'user', uuid: 'u-1' }) + '\n');
  assert.equal(memdaTranscript.readSessionMeta(p2), null);

  // Empty file.
  const p3 = path.join(dir, 'empty.jsonl');
  fs.writeFileSync(p3, '');
  assert.equal(memdaTranscript.readSessionMeta(p3), null);

  // Missing file.
  assert.equal(memdaTranscript.readSessionMeta(path.join(dir, 'nope.jsonl')), null);
});

test('readLastUuid parity — normal, malformed tail, empty, missing', () => {
  const dir = tmpDirSync('ctm-transcript-lastuuid-');
  const p1 = path.join(dir, 't.jsonl');
  fs.writeFileSync(p1, [
    JSON.stringify({ type: 'session_meta', uuid: 'uuid-meta' }),
    JSON.stringify({ type: 'user', uuid: 'uuid-user' }),
    JSON.stringify({ type: 'assistant', uuid: 'uuid-assistant' }),
  ].join('\n') + '\n');
  assert.equal(memdaTranscript.readLastUuid(p1), 'uuid-assistant');

  // Malformed last line is skipped, previous valid uuid wins.
  fs.appendFileSync(p1, '{"broken json\n');
  assert.equal(memdaTranscript.readLastUuid(p1), 'uuid-assistant');

  const p2 = path.join(dir, 'empty.jsonl');
  fs.writeFileSync(p2, '');
  assert.equal(memdaTranscript.readLastUuid(p2), '');
  assert.equal(memdaTranscript.readLastUuid(path.join(dir, 'nope.jsonl')), '');
});

test('giant synthesized transcript — meta found via bounded prefix, last uuid via bounded tail (no full read)', () => {
  const dir = tmpDirSync('ctm-transcript-giant-');
  const p = path.join(dir, 'giant.jsonl');
  const sessionId = '33333333-3333-4333-8333-333333333333';
  const metaLine = JSON.stringify({ type: 'session_meta', sessionId, uuid: 'uuid-meta' });
  // ~4MB of filler rows between meta (line 1) and the tail.
  const filler = JSON.stringify({ type: 'memda_part', uuid: 'uuid-filler', data: { blob: 'x'.repeat(1024) } });
  const tailLine = JSON.stringify({ type: 'assistant', uuid: 'uuid-last' });
  const chunks = [metaLine];
  for (let i = 0; i < 4000; i++) chunks.push(filler);
  chunks.push(tailLine);
  fs.writeFileSync(p, chunks.join('\n') + '\n');
  const size = fs.statSync(p).size;
  assert.ok(size > 2 * 1024 * 1024, `fixture must exceed the bounded windows (size=${size})`);

  // Spy on readFileSync: the bounded readers must never fall back to a full read for a giant file.
  const originalReadFileSync = fs.readFileSync;
  const fullReads = [];
  fs.readFileSync = (fp, ...args) => {
    if (String(fp) === p) fullReads.push(fp);
    return originalReadFileSync(fp, ...args);
  };
  try {
    assert.equal(memdaTranscript.readSessionMeta(p).uuid, 'uuid-meta');
    assert.equal(memdaTranscript.readLastUuid(p), 'uuid-last');
  } finally {
    fs.readFileSync = originalReadFileSync;
  }
  assert.equal(fullReads.length, 0, 'giant file must be served from the bounded windows only');
});

test('small file (<1MB) with meta outside the 64KB prefix falls back to the full read', () => {
  const dir = tmpDirSync('ctm-transcript-late-meta-');
  const p = path.join(dir, 'late-meta.jsonl');
  // ~128KB of filler BEFORE the meta line: bounded prefix misses it, file is < 1MB → fallback.
  const filler = JSON.stringify({ type: 'memda_part', uuid: 'uuid-filler', data: { blob: 'y'.repeat(1024) } });
  const rows = [];
  for (let i = 0; i < 120; i++) rows.push(filler);
  rows.push(JSON.stringify({ type: 'session_meta', sessionId: 'late', uuid: 'uuid-late-meta' }));
  fs.writeFileSync(p, rows.join('\n') + '\n');
  const size = fs.statSync(p).size;
  assert.ok(size > 64 * 1024 && size < 1024 * 1024, `fixture must sit between the prefix bound and the fallback cap (size=${size})`);
  const meta = memdaTranscript.readSessionMeta(p);
  assert.ok(meta && meta.sessionId === 'late', 'small-file fallback must still find a late meta row');
});

// ---------- (c) codex rollout index + metadata memo ----------

function writeRollout(dir, threadId, ts) {
  const name = `rollout-${ts}-${threadId}.jsonl`;
  const p = path.join(dir, name);
  fs.writeFileSync(p, [
    JSON.stringify({ type: 'session_meta', timestamp: '2026-07-01T00:00:00Z', payload: { id: threadId, cwd: '/tmp/x', timestamp: '2026-07-01T00:00:00Z' } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'hi there' } }),
  ].join('\n') + '\n');
  return p;
}

test('prebuilt index answers findCodexSessionFilesByFilename with zero readdirSync', async () => {
  const root = tmpDirSync('ctm-rollout-index-');
  const day = path.join(root, '2026', '07', '01');
  fs.mkdirSync(day, { recursive: true });
  const threadId = '44444444-4444-4444-8444-444444444444';
  const rolloutPath = writeRollout(day, threadId, '2026-07-01T00-00-00');

  sessionHistory._resetCodexRolloutIndexForTests();
  sessionHistory._resetCodexRolloutMetadataMemoForTests();

  // Point the search roots at our fixture tree via the explicit sessionsRoot param.
  const before = sessionHistory.findCodexSessionFilesByFilename(threadId, root);
  assert.deepEqual(before, [rolloutPath], 'sanity: the legacy walk finds the rollout');

  // Build the index over a homeDir whose ~/.codex/sessions IS our fixture: codexSessionSearchRoots
  // derives roots from homeDir, so create the expected layout.
  const home = tmpDirSync('ctm-rollout-index-home-');
  const sessionsDir = path.join(home, '.codex', 'sessions', '2026', '07', '01');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const homedRollout = writeRollout(sessionsDir, threadId, '2026-07-01T00-00-00');
  await sessionHistory.prebuildCodexRolloutIndex(home);
  assert.ok(sessionHistory._codexRolloutIndexFresh(home), 'index must be fresh after prebuild');

  const originalReaddirSync = fs.readdirSync;
  let walked = 0;
  fs.readdirSync = (...args) => { walked++; return originalReaddirSync(...args); };
  let found;
  try {
    found = sessionHistory.findCodexSessionFilesByFilename(threadId, null, home);
  } finally {
    fs.readdirSync = originalReaddirSync;
  }
  assert.deepEqual(found, [homedRollout], 'index-backed lookup returns the same rollout');
  assert.equal(walked, 0, 'a fresh index must answer without any readdirSync tree walk');

  // An id absent from the index falls through to the legacy walk (no false negatives).
  const missingId = '55555555-5555-4555-8555-555555555555';
  const missing = sessionHistory.findCodexSessionFilesByFilename(missingId, null, home);
  assert.deepEqual(missing, [], 'unknown id resolves empty via the legacy walk');
  sessionHistory._resetCodexRolloutIndexForTests();
});

test('_readCodexRolloutMetadata memo — hit on second call, miss on mtime bump', () => {
  const dir = tmpDirSync('ctm-rollout-memo-');
  const threadId = '66666666-6666-4666-8666-666666666666';
  const p = writeRollout(dir, threadId, '2026-07-01T00-00-00');

  sessionHistory._resetCodexRolloutMetadataMemoForTests();

  const originalOpenSync = fs.openSync;
  let opens = 0;
  fs.openSync = (...args) => { opens++; return originalOpenSync(...args); };
  try {
    const first = sessionHistory.readCodexRolloutMetadata(p);
    assert.ok(first && first.id === threadId, 'sanity: metadata parses');
    const opensAfterFirst = opens;
    assert.ok(opensAfterFirst > 0, 'first read opens the file');

    const second = sessionHistory.readCodexRolloutMetadata(p);
    assert.equal(opens, opensAfterFirst, 'memo hit: second same-mtime read must not reopen the file');
    assert.deepEqual(second, first, 'memoized row is identical');

    // mtime bump invalidates.
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(p, future, future);
    const third = sessionHistory.readCodexRolloutMetadata(p);
    assert.ok(opens > opensAfterFirst, 'mtime bump must re-read the file');
    assert.deepEqual(third, first, 'content unchanged → same parsed row');
  } finally {
    fs.openSync = originalOpenSync;
    sessionHistory._resetCodexRolloutMetadataMemoForTests();
  }
});

// Grow `p` past the 512KB metadata window by appending filler events. The header (session_meta on
// line 1, then the first user message) stays exactly where it was — which is the whole point.
function padRolloutPastWindow(p) {
  const filler = JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'x'.repeat(512) } }) + '\n';
  const chunks = [];
  while (chunks.length * filler.length < 600 * 1024) chunks.push(filler);
  fs.appendFileSync(p, chunks.join(''));
  assert.ok(fs.statSync(p).size > 512 * 1024, 'fixture must exceed the 512KB metadata window');
}

test('appending to a LIVE (>512KB) rollout must not re-read — the append cannot reach the header', () => {
  // THE regression. Codex rollouts are append-only: every event lands at the END and bumps mtime,
  // while the 512KB header window this function reads is frozen. The old memo keyed on mtime, so a
  // streaming session invalidated it on EVERY event and re-read + JSON.parse'd 512KB per call on the
  // main thread. On the live primary all six actively-written rollouts were past the window (median
  // 63MB), so the memo never hit for the sessions that call it most — surfacing as multi-second
  // `(unknown)` main-loop freezes at ~8% CPU (off-CPU in blocking file I/O).
  const dir = tmpDirSync('ctm-rollout-append-');
  const threadId = '77777777-7777-4777-8777-777777777777';
  const p = writeRollout(dir, threadId, '2026-07-01T00-00-00');
  padRolloutPastWindow(p);

  sessionHistory._resetCodexRolloutMetadataMemoForTests();

  const originalOpenSync = fs.openSync;
  let opens = 0;
  fs.openSync = (...args) => { opens++; return originalOpenSync(...args); };
  try {
    const first = sessionHistory.readCodexRolloutMetadata(p);
    assert.ok(first && first.id === threadId, 'sanity: metadata parses from the big rollout');
    const opensAfterFirst = opens;
    assert.ok(opensAfterFirst > 0, 'first read opens the file');

    // Simulate the live session streaming: append events and bump mtime, as codex does constantly.
    for (let i = 0; i < 3; i++) {
      fs.appendFileSync(p, JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: `later ${i}` } }) + '\n');
      const future = new Date(Date.now() + 5000 * (i + 1));
      fs.utimesSync(p, future, future);

      const again = sessionHistory.readCodexRolloutMetadata(p);
      assert.deepEqual(again, first, 'the header is unchanged, so the row must be identical');
    }
    assert.equal(
      opens, opensAfterFirst,
      'appends past a full window must NOT re-open the file — they cannot change the header',
    );
  } finally {
    fs.openSync = originalOpenSync;
    sessionHistory._resetCodexRolloutMetadataMemoForTests();
  }
});

test('a SMALL rollout that grows still re-reads — the append DOES land inside the window', () => {
  // The other half of the contract. Below the window, appended bytes genuinely enter the region the
  // parser reads (a title signal can show up on a later line), so growth must still invalidate.
  // Getting this wrong would trade a freeze for a correctness bug.
  const dir = tmpDirSync('ctm-rollout-small-');
  const threadId = '88888888-8888-4888-8888-888888888888';
  const p = writeRollout(dir, threadId, '2026-07-01T00-00-00');
  assert.ok(fs.statSync(p).size < 512 * 1024, 'fixture is below the window');

  sessionHistory._resetCodexRolloutMetadataMemoForTests();

  const originalOpenSync = fs.openSync;
  let opens = 0;
  fs.openSync = (...args) => { opens++; return originalOpenSync(...args); };
  try {
    const first = sessionHistory.readCodexRolloutMetadata(p);
    const opensAfterFirst = opens;
    assert.equal(sessionHistory.readCodexRolloutMetadata(p), first, 'unchanged file: memo hit');
    assert.equal(opens, opensAfterFirst, 'sanity: an unchanged small file is still memoized');

    // A title arriving on a later line is INSIDE the window for a small file, so it must be seen.
    fs.appendFileSync(p, JSON.stringify({ type: 'turn_context', payload: { custom_title: 'renamed later' } }) + '\n');
    const after = sessionHistory.readCodexRolloutMetadata(p);
    assert.ok(opens > opensAfterFirst, 'growth below the window must re-read');
    assert.equal(after.id, threadId, 'still the same session');
  } finally {
    fs.openSync = originalOpenSync;
    sessionHistory._resetCodexRolloutMetadataMemoForTests();
  }
});

test('a NEGATIVE result on a big rollout is never frozen — a transient failure must not poison it', () => {
  // Only a positive result earns the frozen key. `null` can be transient (a .zst that failed to
  // materialize, an unreadable file under I/O pressure), and the frozen key never changes again —
  // so caching a null under it would dead-end that rollout for the life of the process. Nulls stay
  // on the exact key, so the next append retries them.
  const dir = tmpDirSync('ctm-rollout-negative-');
  const p = path.join(dir, 'rollout-2026-07-01T00-00-00-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jsonl');
  // Big, past the window, but no session_meta anywhere in it => _readCodexRolloutMetadata -> null.
  fs.writeFileSync(p, (JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'x'.repeat(512) } }) + '\n').repeat(1200));
  assert.ok(fs.statSync(p).size > 512 * 1024, 'fixture is past the window');

  sessionHistory._resetCodexRolloutMetadataMemoForTests();
  try {
    assert.equal(sessionHistory.readCodexRolloutMetadata(p), null, 'no session_meta => null');

    // Now the header arrives (or the transient read failure clears). Rewrite the file WITH a valid
    // header. If the null had been frozen under the immutable key, this would still return null.
    const threadId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    fs.writeFileSync(p, [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-07-01T00:00:00Z', payload: { id: threadId, cwd: '/tmp/x', timestamp: '2026-07-01T00:00:00Z' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'hi there' } }),
    ].join('\n') + '\n');
    padRolloutPastWindow(p);

    const recovered = sessionHistory.readCodexRolloutMetadata(p);
    assert.ok(recovered && recovered.id === threadId, 'a cached null must not dead-end the rollout');
  } finally {
    sessionHistory._resetCodexRolloutMetadataMemoForTests();
  }
});

test('crossing the window boundary re-reads once, then freezes', () => {
  // The handoff between the two key regimes: size-keyed below the window, identity-keyed at/above.
  const dir = tmpDirSync('ctm-rollout-cross-');
  const threadId = '99999999-9999-4999-8999-999999999999';
  const p = writeRollout(dir, threadId, '2026-07-01T00-00-00');

  sessionHistory._resetCodexRolloutMetadataMemoForTests();
  const originalOpenSync = fs.openSync;
  let opens = 0;
  fs.openSync = (...args) => { opens++; return originalOpenSync(...args); };
  try {
    const small = sessionHistory.readCodexRolloutMetadata(p);
    const opensSmall = opens;

    padRolloutPastWindow(p);                       // now >= the window
    const big = sessionHistory.readCodexRolloutMetadata(p);
    assert.ok(opens > opensSmall, 'crossing the boundary re-reads once');
    assert.deepEqual(big, small, 'header is still the header — same row');
    const opensBig = opens;

    fs.appendFileSync(p, JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'more' } }) + '\n');
    sessionHistory.readCodexRolloutMetadata(p);
    assert.equal(opens, opensBig, 'past the boundary, further appends never re-read');
  } finally {
    fs.openSync = originalOpenSync;
    sessionHistory._resetCodexRolloutMetadataMemoForTests();
  }
});

test('source guard: the restore orchestrator prebuilds the codex rollout index before the loop', () => {
  const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const prebuildIdx = source.indexOf('await prebuildCodexRolloutIndex()');
  const loopIdx = source.indexOf("_perfWrap('restore:next-session'");
  assert.ok(prebuildIdx !== -1, 'prebuildCodexRolloutIndex must be awaited in the restore orchestration');
  assert.ok(loopIdx !== -1 && prebuildIdx < loopIdx, 'index prebuild must happen before the restore loop definition/start');
});
