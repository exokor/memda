'use strict';

// Follow-ups: the posture reader is a bounded REVERSE record scan, not a fixed
// 512 KiB tail. This file owns the scanner's byte mechanics (newest-of-two, a UTF-8
// sequence split across a block boundary, the cap accounting + once-per-path warn, and a
// malformed line between EOF and the record) and the LOAD meta-test: 32 concurrent deep reads
// stay bounded and correct. The default-tail-cap-vs-deep-cap case lives in
// tests/claude-model-truth.test.js beside the other getCodexLastTurnContext tests.
//
// Every fixture is built in one temp dir (no in-tree writes) and removed in after().

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const transcriptSource = require('../lib/transcript-source');
const {
  lastTurnContextFromFile,
  getCodexLastTurnContext,
  TAIL_BYTES,
  SCAN_BLOCK_BYTES,
  SCAN_CAP_BYTES,
} = require('../lib/codex-turn-context');

const line = (type, payload, ts) => JSON.stringify({ timestamp: ts, type, payload });
const FILLER = line('event_msg', { type: 'token_count', pad: 'x'.repeat(900) }, '2026-10-08T12:00:00.000Z') + '\n';

// A small JSON line whose total byte length is exactly `need` (so a fixture can land a record
// at an exact byte offset). Returns '' when no length fits (caller then uses a bigger filler).
const padLineOfExactLength = (need) => {
  for (let n = Math.max(0, need - 24); n <= need; n += 1) {
    const candidate = '{"a":"' + 'z'.repeat(n) + '"}\n';
    if (Buffer.byteLength(candidate) === need) return candidate;
  }
  return '';
};

// Writes `file` from an ordered list of segments, filling to each target offset with FILLER
// lines first, so a segment starts at an exact byte offset.
function writeAtOffsets(file, segments) {
  const fd = fs.openSync(file, 'w');
  let written = 0;
  try {
    const fillerBuf = Buffer.from(FILLER);
    for (const { at, data } of segments) {
      while (written + fillerBuf.length <= at) { fs.writeSync(fd, fillerBuf); written += fillerBuf.length; }
      if (written < at) {
        const pad = padLineOfExactLength(at - written);
        if (!pad) throw new Error(`no pad line fits ${at - written} bytes`);
        fs.writeSync(fd, Buffer.from(pad));
        written = at;
      }
      fs.writeSync(fd, Buffer.from(data));
      written += Buffer.byteLength(data);
    }
  } finally {
    fs.closeSync(fd);
  }
}

describe('lastTurnContextFromFile reverse block scan', () => {
  let dir;
  const origWarn = console.warn;
  const warns = [];

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-turn-scan-'));
    console.warn = (m) => warns.push(String(m));
  });
  after(() => {
    console.warn = origWarn;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('newest of two records wins across blocks, at most 2 range reads', (t) => {
    const file = path.join(dir, 'two-records.jsonl');
    const rec1 = line('turn_context', { model: 'model-at-1MiB' }, '2026-10-08T12:01:00.000Z') + '\n';
    const rec2 = line('turn_context', { model: 'model-at-2MiB' }, '2026-10-08T13:00:00.000Z') + '\n';
    const complete = line('event_msg', { type: 'task_complete', turn_id: null, last_agent_message: 'done' }, '2026-10-08T13:05:00.000Z') + '\n';
    writeAtOffsets(file, [
      { at: 1 * 1024 * 1024 - Buffer.byteLength(rec1), data: rec1 },
      { at: 2 * 1024 * 1024 - Buffer.byteLength(rec2) - Buffer.byteLength(complete), data: rec2 + complete },
      { at: 3 * 1024 * 1024, data: '' },
    ]);
    assert.equal(fs.statSync(file).size, 3 * 1024 * 1024, 'fixture is exactly 3 MiB');
    const reads = t.mock.method(transcriptSource, 'readTranscriptRangeSync');
    try {
      const rec = lastTurnContextFromFile(file, { capBytes: SCAN_CAP_BYTES });
      assert.equal(rec && rec.model, 'model-at-2MiB', 'the newest (2.0 MiB) record wins');
      assert.equal(rec && rec.outcome, 'completed', 'the outcome after the record is still reported');
      assert.equal(rec && rec.observedAtMs, Date.parse('2026-10-08T13:00:00.000Z'));
      const ranges = reads.mock.calls.map((c) => [c.arguments[1], c.arguments[2]]);
      // No turn_context in the last 512 KiB, so the scan must pass the first block before it
      // can find the 2.0 MiB record: first block (512 KiB) + second block (1 MiB) = 2 reads.
      assert.ok(ranges.length <= 2, `at most 2 range reads, got ${JSON.stringify(ranges)}`);
    } finally {
      reads.mock.restore();
    }
  });

  test('a 3-byte UTF-8 character split at the boundary parses intact, with "turn_context" AFTER the cut', () => {
    const file = path.join(dir, 'utf8-straddle.jsonl');
    const euro = Buffer.from('€', 'utf8'); // 3 bytes: e2 82 ac
    // One turn_context line straddles the FIRST block's start boundary: the
    // record sits near the file start and ~512 KiB of filler follows it, so the boundary
    // (size - TAIL_BYTES) cuts the line right after the euro's first byte. The split character
    // AND the whole "turn_context" token (the line's LAST key, non-canonical order) are
    // therefore AFTER the cut, and the euro is payload.cwd's last character -- so a per-half
    // decode that corrupts it to U+FFFD is OBSERVABLE in the returned record: cwd must read
    // "/tmp/€" exactly, which only survives if the torn line is re-read whole as bytes.
    const head = '{"payload":{"model":"m1","effort":"high","cwd":"/tmp/';
    const headBytes = Buffer.from(head, 'utf8');
    const tail = '"},"timestamp":"2026-10-08T12:01:00.000Z","type":"turn_context"}\n';
    const tailBytes = Buffer.from(tail, 'utf8');
    const recLen = headBytes.length + euro.length + tailBytes.length;
    const fd = fs.openSync(file, 'w');
    try {
      const fillerBuf = Buffer.from(FILLER);
      let written = 0;
      const recStart = 3 * fillerBuf.length; // a few filler lines, then the record
      for (let i = 0; i < 3; i += 1) { fs.writeSync(fd, fillerBuf); written += fillerBuf.length; }
      assert.equal(written, recStart);
      fs.writeSync(fd, headBytes);
      fs.writeSync(fd, euro.subarray(0, 1)); // the euro's lead byte: the LAST byte before the cut
      assert.equal(fs.statSync(file).size, recStart + headBytes.length + 1, 'the cut falls right after the euro lead byte');
      fs.writeSync(fd, euro.subarray(1)); // the euro's 2 continuation bytes: AFTER the cut
      fs.writeSync(fd, tailBytes);
      // ~512 KiB of filler after the record, so size - TAIL_BYTES lands exactly at the cut.
      const total = recStart + headBytes.length + 1 + TAIL_BYTES;
      const afterTotal = total - (recStart + recLen);
      const n = Math.max(0, Math.floor((afterTotal - 10) / fillerBuf.length));
      for (let i = 0; i < n; i += 1) fs.writeSync(fd, fillerBuf);
      const pad = padLineOfExactLength(afterTotal - n * fillerBuf.length);
      if (!pad) throw new Error(`no pad line fits ${afterTotal - n * fillerBuf.length} bytes`);
      fs.writeSync(fd, Buffer.from(pad));
      assert.equal(fs.statSync(file).size, total, 'the file is exactly cut + TAIL_BYTES bytes');
    } finally {
      fs.closeSync(fd);
    }
    const size = fs.statSync(file).size;
    const cut = size - TAIL_BYTES; // the first block's start == the cut inside the record
    assert.ok(size > TAIL_BYTES, 'precondition: bigger than the tail window');
    // Preconditions: the boundary falls INSIDE the record line, and the token is AFTER the cut.
    assert.ok(transcriptSource.readTranscriptRangeSync(file, cut, size).toString('utf8').indexOf('"turn_context"') !== -1,
      'the token is in the EOF-side block (after the cut)');
    assert.ok(transcriptSource.readTranscriptRangeSync(file, 0, cut).toString('utf8').indexOf('"turn_context"') === -1,
      'the token is NOT before the cut');
    const rec = lastTurnContextFromFile(file, { capBytes: 2 * SCAN_BLOCK_BYTES });
    assert.ok(rec, 'the straddling record is found');
    assert.equal(rec.model, 'm1', 'the record parses');
    assert.equal(rec.cwd, '/tmp/€', 'the split character decoded intact: cwd is "/tmp/€", not U+FFFD-corrupted');
    assert.equal(rec.effort, 'high');
    assert.equal(rec.observedAtMs, Date.parse('2026-10-08T12:01:00.000Z'));
  });

  // A record straddling a block boundary was lost (the torn half was decoded and scanned
  // alone). The boundary must be allowed to fall ANYWHERE inside the record: every offset below
  // places the first-block boundary `offset` bytes into the record's only turn_context line and
  // must still find it -- whole, with its outcome, which lives in the EOF-side block's `later`.
  test('a record straddling the block boundary is found at every boundary offset', () => {
    const rec = line('turn_context', { model: 'straddle-model', turn_id: 't1', effort: 'high' }, '2026-10-08T12:01:00.000Z') + '\n';
    const recLen = Buffer.byteLength(rec);
    const complete = line('event_msg', { type: 'task_complete', turn_id: 't1' }, '2026-10-08T12:05:00.000Z') + '\n';
    const size = 2 * TAIL_BYTES; // boundary = size - TAIL_BYTES falls mid-file
    const boundary = size - TAIL_BYTES;
    const offsets = [1, 10, Math.floor(recLen / 2), recLen - 2];
    for (const offset of offsets) {
      const file = path.join(dir, `straddle-${offset}.jsonl`);
      writeAtOffsets(file, [
        { at: boundary - offset, data: rec },
        { at: boundary + recLen + 1024, data: complete },
        { at: size, data: '' },
      ]);
      assert.equal(fs.statSync(file).size, size, `offset ${offset}: fixture is exactly ${size} bytes`);
      const found = lastTurnContextFromFile(file, { capBytes: SCAN_CAP_BYTES });
      assert.ok(found, `boundary ${offset} bytes into the record: the record is found`);
      assert.equal(found.model, 'straddle-model', `offset ${offset}: the whole record parsed`);
      assert.equal(found.effort, 'high', `offset ${offset}: a field near the line's end survived the join`);
      assert.equal(found.observedAtMs, Date.parse('2026-10-08T12:01:00.000Z'), `offset ${offset}: the timestamp parsed`);
      assert.equal(found.outcome, 'completed', `offset ${offset}: the outcome after the straddling record still lands`);
      assert.equal(found.error, null, `offset ${offset}: no error`);
    }
  });

  test('a malformed JSON line between EOF and the record is skipped; the outcome still lands', () => {
    const file = path.join(dir, 'malformed.jsonl');
    const rec = line('turn_context', { model: 'm1', turn_id: 't1' }, '2026-10-08T12:01:00.000Z') + '\n';
    const complete = line('event_msg', { type: 'task_complete', turn_id: 't1' }, '2026-10-08T12:05:00.000Z') + '\n';
    writeAtOffsets(file, [
      { at: TAIL_BYTES + 64 * 1024, data: rec + '{"partial": ' + '\n' + complete },
      { at: TAIL_BYTES + 256 * 1024, data: '' },
    ]);
    const found = lastTurnContextFromFile(file, { capBytes: SCAN_CAP_BYTES });
    assert.equal(found && found.model, 'm1');
    assert.equal(found && found.outcome, 'completed', 'the task_complete after the malformed line is still the outcome');
    assert.equal(found && found.error, null);
  });

  test('a 70 MiB record-free file returns null, warns once, and reads exactly the cap (± one block)', (t) => {
    const file = path.join(dir, 'no-record-70m.jsonl');
    const fd = fs.openSync(file, 'w');
    try {
      const chunk = Buffer.from(FILLER.repeat(2000));
      let written = 0;
      while (written < 70 * 1024 * 1024) { fs.writeSync(fd, chunk); written += chunk.length; }
    } finally {
      fs.closeSync(fd);
    }
    assert.ok(fs.statSync(file).size > SCAN_CAP_BYTES, 'precondition: bigger than the cap');
    const reads = t.mock.method(transcriptSource, 'readTranscriptRangeSync');
    const warnedBefore = warns.length;
    try {
      assert.equal(lastTurnContextFromFile(file, { capBytes: SCAN_CAP_BYTES }), null);
      const total = reads.mock.calls.reduce((a, c) => a + (c.arguments[2] - c.arguments[1]), 0);
      assert.ok(total >= SCAN_CAP_BYTES && total <= SCAN_CAP_BYTES + SCAN_BLOCK_BYTES,
        `total bytes read == the cap (± one block): ${total}`);
      const newWarns = warns.slice(warnedBefore).filter((m) => m.includes(path.basename(file)));
      assert.equal(newWarns.length, 1, 'exactly one warn line for this path');
      assert.match(newWarns[0] || '', /no turn_context within 64 MiB of EOF \(size=\d+\) path=/);
      // A second call on the same path: no second warn (once per path per process).
      const warnedBefore2 = warns.length;
      assert.equal(lastTurnContextFromFile(file, { capBytes: SCAN_CAP_BYTES }), null);
      assert.equal(warns.slice(warnedBefore2).filter((m) => m.includes(path.basename(file))).length, 0,
        'no second warn for the same path in the same process');
    } finally {
      reads.mock.restore();
    }
  });
});

// The LOAD meta-test: the deep scan must stay bounded under concurrency. 32 distinct fixtures
// whose ONLY record sits 6 MiB before EOF are read concurrently; each read must find its record
// and the total bytes read must stay under 32 x 7 MiB (each file needs 512 KiB + 6 x 1 MiB,
// ~6.5 MiB; the 7 MiB budget leaves ~0.5 MiB of slack per file for the torn-line re-read).
// One temp dir, small runtime: 32 x 10 MiB of writes only.
test('load: 32 concurrent deep reads find their records with bounded total bytes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-turn-scan-load-'));
  const files = [];
  // The only record sits 6 MiB before EOF: a 10 MiB file with the record at offset 4 MiB.
  const fileBytes = 10 * 1024 * 1024;
  const recordsAt = fileBytes - 6 * 1024 * 1024;
  try {
    for (let i = 0; i < 32; i += 1) {
      const file = path.join(dir, `load-${i}.jsonl`);
      writeAtOffsets(file, [
        { at: recordsAt, data: line('turn_context', { model: `model-${i}` }, '2026-10-08T12:01:00.000Z') + '\n' },
        { at: fileBytes, data: '' },
      ]);
      files.push(file);
    }
    const orig = transcriptSource.readTranscriptRangeSync;
    const stats = { calls: 0, bytes: 0 };
    transcriptSource.readTranscriptRangeSync = function patched(p, start, end) {
      stats.calls += 1;
      stats.bytes += end - start;
      return orig.call(this, p, start, end);
    };
    let results;
    try {
      results = await Promise.all(files.map((file) => Promise.resolve().then(() => lastTurnContextFromFile(file, { capBytes: SCAN_CAP_BYTES }))));
    } finally {
      transcriptSource.readTranscriptRangeSync = orig;
    }
    for (let i = 0; i < results.length; i += 1) {
      assert.ok(results[i], `fixture ${i} found its record`);
      assert.equal(results[i].model, `model-${i}`, `fixture ${i} returns ITS OWN record`);
    }
    const budget = 32 * 7 * 1024 * 1024;
    assert.ok(stats.bytes <= budget, `total bytes read ${stats.bytes} <= ${budget} (${stats.calls} range reads)`);
    assert.ok(stats.calls <= 32 * 10, `reads stay block-shaped: ${stats.calls} range reads for 32 files`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The thread-level wrapper passes the cap through to every rollout file (the read-pool worker's
// wantTurnContext path): a head-only record is invisible at the default cap and found at the
// deep cap, and the record shape stays EXACTLY today's (no scan field).
test('getCodexLastTurnContext passes capBytes through and keeps the record shape', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-turn-scan-thread-'));
  const thread = '5e55081b-5e55-caab-df86-e9f838236a03';
  const sessionHistory = require('../lib/session-history');
  try {
    const dir = path.join(home, '.codex', 'sessions', '2026', '10', '08');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `rollout-2026-10-08T12-00-00-${thread}.jsonl`);
    const head = line('session_meta', { id: thread }, '2026-10-08T12:00:00.000Z') + '\n'
      + line('turn_context', { model: 'gpt-5.6-sol' }, '2026-10-08T12:01:00.000Z') + '\n';
    fs.writeFileSync(file, head + FILLER.repeat(Math.ceil((600 * 1024) / FILLER.length)));
    assert.ok(fs.statSync(file).size > TAIL_BYTES, 'precondition: bigger than the tail window');
    assert.equal(getCodexLastTurnContext(thread, home), null, 'the default cap keeps today\'s behaviour');
    assert.deepEqual(getCodexLastTurnContext(thread, home, { capBytes: SCAN_CAP_BYTES }), {
      model: 'gpt-5.6-sol', effort: null, observedAtMs: Date.parse('2026-10-08T12:01:00.000Z'), turnId: null,
      outcome: 'pending', error: null, cwd: null, approvalPolicy: null, sandbox: null, allowedDomains: null,
    }, 'the deep call returns today\'s exact record shape (no scan field)');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    sessionHistory._resetCodexRolloutIndexForTests();
  }
});
