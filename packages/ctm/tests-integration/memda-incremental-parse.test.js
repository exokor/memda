'use strict';

// Phase 5 (near-realtime import): Memda incremental parse via persisted fold state.
//
// GOLDEN REPLAY: the hard property is that resume-parse (fold state persisted across
// calls, only new bytes read) is DEEP-EQUAL to a one-shot whole-file parse at EVERY
// byte prefix — including mid-line and mid-UTF-8-character growth, permission cards
// resolved many turns after they were requested, error-retry pops that rewrite the
// tail, coding summaries stamped at EOF then superseded, and open-turn synthetic
// activity that must appear/disappear as the turn completes.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

let tmp;
let readMemdaCtmHistory;
let _clearMemdaHistoryCache;
const saved = {};

before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-incr-')));
  saved.CTM_MEMDA_HISTORY_CACHE_MIN_BYTES = process.env.CTM_MEMDA_HISTORY_CACHE_MIN_BYTES;
  process.env.CTM_MEMDA_HISTORY_CACHE_MIN_BYTES = '1'; // make tiny files cacheable → resume path exercised
  delete require.cache[require.resolve('../lib/memda-ctm-history')];
  ({ readMemdaCtmHistory, _clearMemdaHistoryCache } = require('../lib/memda-ctm-history'));
});

after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  if (saved.CTM_MEMDA_HISTORY_CACHE_MIN_BYTES === undefined) delete process.env.CTM_MEMDA_HISTORY_CACHE_MIN_BYTES;
  else process.env.CTM_MEMDA_HISTORY_CACHE_MIN_BYTES = saved.CTM_MEMDA_HISTORY_CACHE_MIN_BYTES;
  delete require.cache[require.resolve('../lib/memda-ctm-history')];
});

const L = (o) => `${JSON.stringify(o)}\n`;
const T = (s) => `2026-07-02T12:${String(s).padStart(2, '0')}:00.000Z`;

// A transcript exercising every construct the fold handles. Includes multibyte
// characters (emoji) so byte-level prefix splits can land inside a character.
function buildFixtureLines() {
  return [
    L({ type: 'user', content: 'first prompt 🎯', timestamp: T(0), uuid: 'u1', parentUuid: null }),
    L({ type: 'memda_part', partType: 'thinking', timestamp: T(1), uuid: 'p1', parentUuid: 'u1' }),
    L({ type: 'memda_part', partType: 'tool_call', timestamp: T(1), uuid: 'tc1', parentUuid: 'p1', data: { id: 't1', name: 'shell', status: 'working' } }),
    L({ type: 'memda_part', partType: 'tool_result', timestamp: T(2), uuid: 'tr1', parentUuid: 'tc1', data: { id: 't1', name: 'shell', status: 'done' } }),
    L({ type: 'memda_part', partType: 'permission_request', timestamp: T(2), uuid: 'pr1', parentUuid: 'tr1', data: { permId: 'perm-1', tool: 'shell', command: 'rm -rf /tmp/x', reason: 'destructive' } }),
    L({ type: 'memda_part', partType: 'text', timestamp: T(3), uuid: 'tx1', parentUuid: 'pr1', data: { text: 'working on it… ✅' } }),
    L({ type: 'assistant', content: 'first answer 🎉', timestamp: T(4), uuid: 'a1', parentUuid: 'tx1' }),
    L({ type: 'user', content: 'second prompt', timestamp: T(5), uuid: 'u2', parentUuid: 'a1', attachments: [{ kind: 'image', path: '/tmp/img.png' }] }),
    // Error-retry shape: system boundary error, then the SAME classified error as assistant.
    L({ type: 'memda_part', partType: 'error', timestamp: T(6), uuid: 'e1', parentUuid: 'u2', data: { message: 'provider exploded' } }),
    L({ type: 'assistant', content: '[Memda error] provider exploded', timestamp: T(7), uuid: 'a2', parentUuid: 'e1' }),
    // Late resolution of the FIRST turn's permission card (crosses many boundaries).
    L({ type: 'memda_part', partType: 'permission_resolved', timestamp: T(8), uuid: 'res1', parentUuid: 'a2', data: { permId: 'perm-1', decision: 'deny', source: 'user' } }),
    L({ type: 'user', content: 'third prompt', timestamp: T(9), uuid: 'u3', parentUuid: 'a2' }),
    L({ type: 'memda_part', partType: 'coding_summary', timestamp: T(10), uuid: 'cs1', parentUuid: 'u3', data: { files: 2, tests: 'green' } }),
    L({ type: 'assistant', content: 'third answer with summary', timestamp: T(11), uuid: 'a3', parentUuid: 'cs1' }),
    // Open turn at EOF: user prompt + thinking, no assistant yet → synthetic open activity.
    L({ type: 'user', content: 'fourth prompt (open)', timestamp: T(12), uuid: 'u4', parentUuid: 'a3' }),
    L({ type: 'memda_part', partType: 'thinking', timestamp: T(13), uuid: 'p4', parentUuid: 'u4' }),
    L({ type: 'memda_part', partType: 'text', timestamp: T(14), uuid: 'tx4', parentUuid: 'p4', data: { text: 'streaming partial…' } }),
  ];
}

// Strip volatile per-parse identity that legitimately differs between parser
// instances (none currently — synthetic keys are deterministic) — kept as a seam.
const normalize = (history) => JSON.parse(JSON.stringify(history));

describe('memda incremental parse (persisted fold state)', () => {
  it('resume-parse equals one-shot parse at EVERY byte prefix (incl. mid-line/mid-char cuts)', () => {
    const full = Buffer.from(buildFixtureLines().join(''), 'utf8');
    const growing = path.join(tmp, 'grow.jsonl');
    // Byte cut points: every ~37 bytes (lands mid-line and inside multibyte chars),
    // plus every exact line boundary, plus the full length.
    const cuts = new Set([full.length]);
    for (let b = 37; b < full.length; b += 37) cuts.add(b);
    let off = 0;
    for (const line of buildFixtureLines()) { off += Buffer.byteLength(line); cuts.add(off); }
    const sortedCuts = [...cuts].sort((a, b) => a - b);

    let step = 0;
    for (const cut of sortedCuts) {
      fs.writeFileSync(growing, full.subarray(0, cut));
      const incremental = readMemdaCtmHistory(growing); // resumes persisted fold state
      const oneShotPath = path.join(tmp, `oneshot-${step}.jsonl`);
      fs.writeFileSync(oneShotPath, full.subarray(0, cut));
      const oneShot = readMemdaCtmHistory(oneShotPath); // fresh path → cold parse
      assert.deepStrictEqual(
        normalize(incremental),
        normalize(oneShot),
        `divergence at byte prefix ${cut}/${full.length} (step ${step})`,
      );
      step++;
    }
    assert.ok(step > 20, `replay covered ${step} prefixes`);
  });

  it('a permission card resolved AFTER the state was persisted mutates the earlier card', () => {
    const lines = buildFixtureLines();
    const file = path.join(tmp, 'perm.jsonl');
    // Stop right before the resolution line.
    const preResolve = lines.slice(0, 10).join('');
    fs.writeFileSync(file, preResolve);
    const before_ = readMemdaCtmHistory(file);
    const cardBefore = before_.find((m) => m.metadata && m.metadata.permission);
    assert.equal(cardBefore.metadata.permission.status, 'expired');

    fs.appendFileSync(file, lines[10]); // permission_resolved (deny)
    const after_ = readMemdaCtmHistory(file);
    const cardAfter = after_.find((m) => m.metadata && m.metadata.permission);
    assert.equal(cardAfter.metadata.permission.status, 'resolved');
    assert.equal(cardAfter.metadata.permission.decision, 'deny');
  });

  it('same-size re-read serves the memoized history (no re-parse divergence)', () => {
    const file = path.join(tmp, 'memo.jsonl');
    fs.writeFileSync(file, buildFixtureLines().join(''));
    const a = readMemdaCtmHistory(file);
    const b = readMemdaCtmHistory(file);
    assert.deepStrictEqual(normalize(a), normalize(b));
  });

  it('a truncated/rewritten file invalidates the fold state (tail guard) and re-parses cold', () => {
    const lines = buildFixtureLines();
    const file = path.join(tmp, 'rewrite.jsonl');
    fs.writeFileSync(file, lines.join(''));
    readMemdaCtmHistory(file); // prime state

    // Rewrite: DIFFERENT content, LARGER size (so size-only guards would pass).
    const rewritten = [
      L({ type: 'user', content: 'totally different conversation with much much longer padding text to exceed the prior size', timestamp: T(30), uuid: 'z1', parentUuid: null }),
      L({ type: 'assistant', content: 'different answer', timestamp: T(31), uuid: 'z2', parentUuid: 'z1' }),
      ...lines.slice(0, 6),
    ].join('');
    fs.writeFileSync(file, rewritten);
    const history = readMemdaCtmHistory(file);
    const fresh = path.join(tmp, 'rewrite-oneshot.jsonl');
    fs.writeFileSync(fresh, rewritten);
    assert.deepStrictEqual(normalize(history), normalize(readMemdaCtmHistory(fresh)),
      'rewritten file must cold-reparse, not resume against a stale prefix');
    assert.ok(
      history.some((m) => typeof m.content === 'string' && m.content.startsWith('totally different')),
      'rewritten content present (stale resume would have missed it)',
    );
  });

  it('shrunken file (compaction) re-parses cold', () => {
    const lines = buildFixtureLines();
    const file = path.join(tmp, 'shrink.jsonl');
    fs.writeFileSync(file, lines.join(''));
    readMemdaCtmHistory(file); // prime
    fs.writeFileSync(file, lines.slice(0, 3).join('')); // shrink
    const history = readMemdaCtmHistory(file);
    const fresh = path.join(tmp, 'shrink-oneshot.jsonl');
    fs.writeFileSync(fresh, lines.slice(0, 3).join(''));
    assert.deepStrictEqual(normalize(history), normalize(readMemdaCtmHistory(fresh)));
  });

  it('legacy unstamped runtime events replay deterministically from journal time', () => {
    const lines = [
      L({ type: 'user', content: 'run it', timestamp: T(20), uuid: 'legacy-u1' }),
      L({ type: 'assistant', content: 'finished', timestamp: T(21), uuid: 'legacy-a1' }),
      L({ type: 'memda_part', seq: 8, partType: 'runtime_event', data: {
        kind: 'event', type: 'task_failed', data: { error: 'provider unavailable' },
      } }),
      L({ type: 'user', content: 'next turn', timestamp: T(22), uuid: 'legacy-u2' }),
    ];
    const file = path.join(tmp, 'legacy-unstamped.jsonl');
    fs.writeFileSync(file, lines.slice(0, 2).join(''));
    readMemdaCtmHistory(file); // persist a checkpoint after turn teardown
    fs.appendFileSync(file, lines.slice(2).join(''));
    const incremental = readMemdaCtmHistory(file);

    const coldPath = path.join(tmp, 'legacy-unstamped-cold.jsonl');
    fs.writeFileSync(coldPath, lines.join(''));
    const cold = readMemdaCtmHistory(coldPath);
    assert.deepStrictEqual(normalize(incremental), normalize(cold));

    const maxJournalTimestamp = Date.parse(T(22));
    for (const row of cold) {
      if (!row.timestamp) continue;
      assert.ok(Date.parse(row.timestamp) <= maxJournalTimestamp, `${row.uuid} sampled replay wall clock`);
    }
    const diagnostic = cold.find((row) => row.runtimeDiagnostic);
    assert.equal(diagnostic.timestamp, T(21));
  });
});
