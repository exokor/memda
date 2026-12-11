'use strict';
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const { SessionStream, JsonlTailer } = require('../lib/session-stream');
const { createSessionWorkspaceTrackingRuntime } = require('../lib/session-workspace-tracking-runtime');
const { emptyState, reduceWorkspaceActivity, bindWorkspaceActivitySource } = require('../lib/session-workspace-activity');

// --- Test helpers ---

let tmpDir;

before(async () => {
  tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-stream-test-'));
});

after(async () => {
  try { await fsp.rm(tmpDir, { recursive: true, force: true }); } catch {}
});

function makeJsonlLine(type, opts = {}) {
  const ts = opts.timestamp || new Date().toISOString();
  if (type === 'user') {
    return JSON.stringify({
      type: 'user',
      timestamp: ts,
      uuid: opts.uuid || `user-${Date.now()}`,
      message: {
        role: 'user',
        content: opts.content || [{ type: 'text', text: opts.text || 'Hello world' }],
      },
      cwd: opts.cwd,
      gitBranch: opts.gitBranch,
    });
  }
  if (type === 'assistant') {
    return JSON.stringify({
      type: 'assistant',
      timestamp: ts,
      parentUuid: opts.parentUuid || `parent-${Date.now()}`,
      model: opts.model || 'claude-sonnet-4-20250514',
      message: {
        role: 'assistant',
        content: opts.content || [{ type: 'text', text: opts.text || 'Hi there' }],
      },
    });
  }
  if (type === 'tool_result') {
    return JSON.stringify({
      type: 'tool_result',
      timestamp: ts,
      message: {
        role: 'tool',
        content: [{ type: 'text', text: opts.text || 'Tool output here' }],
      },
    });
  }
  return '';
}

async function writeJsonl(filePath, lines) {
  await fsp.writeFile(filePath, lines.join('\n') + '\n');
}

async function appendJsonl(filePath, lines) {
  await fsp.appendFile(filePath, lines.join('\n') + '\n');
}

// The shared poller (default deadline = this tier's hang guard) replaces the file-local
// 1 s Date.now() loop.
const { waitFor } = require('../../../tools/wait-for');

// Typed native Codex `CommandExecution` completion record, in the real provider shape: the narrow
// workspace-activity side channel must carry the executor cwd and byte provenance only — never the
// command, its output or the parsed argv.
function nativeCompletion({ id, cwd, thread = 'codex-native-thread' }) {
  return {
    type: 'event_msg', timestamp: '2026-07-14T11:00:00.000Z',
    payload: {
      type: 'item_completed', thread_id: thread, turn_id: 'native-turn-1',
      started_at_ms: 1792000000000, completed_at_ms: 1792000001000,
      item: {
        type: 'CommandExecution', id, cwd, parsed_cmd: [],
        command: ['/bin/zsh', '-c', 'pwd'],
        source: 'unified_exec_startup', status: 'completed', exit_code: 0,
        aggregated_output: 'native output that must never cross the narrow activity boundary',
      },
    },
  };
}

// --- JsonlTailer tests ---

describe('JsonlTailer', () => {
  it('reads all entries from a new file', async () => {
    const file = path.join(tmpDir, 'tailer-1.jsonl');
    await writeJsonl(file, [
      makeJsonlLine('user', { text: 'msg1' }),
      makeJsonlLine('assistant', { text: 'reply1' }),
    ]);
    const tailer = new JsonlTailer();
    const entries = await tailer.readIncremental(file);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].type, 'user');
    assert.equal(entries[1].type, 'assistant');
  });

  it('reads only new entries on subsequent calls', async () => {
    const file = path.join(tmpDir, 'tailer-2.jsonl');
    await writeJsonl(file, [makeJsonlLine('user', { text: 'first' })]);

    const tailer = new JsonlTailer();
    let entries = await tailer.readIncremental(file);
    assert.equal(entries.length, 1);

    // Append more
    await appendJsonl(file, [makeJsonlLine('assistant', { text: 'second' })]);
    entries = await tailer.readIncremental(file);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].type, 'assistant');
  });

  it('handles partial last lines (no trailing newline)', async () => {
    const file = path.join(tmpDir, 'tailer-3.jsonl');
    const line1 = makeJsonlLine('user', { text: 'complete' });
    const partial = '{"type":"assistant","message":{"role":"assistant"'; // incomplete JSON
    await fsp.writeFile(file, line1 + '\n' + partial); // no trailing \n on partial

    const tailer = new JsonlTailer();
    let entries = await tailer.readIncremental(file);
    assert.equal(entries.length, 1); // Only the complete line
    assert.equal(entries[0].type, 'user');

    // Complete the partial line
    const rest = ',"content":[{"type":"text","text":"now complete"}]}}\n';
    await fsp.appendFile(file, rest);
    entries = await tailer.readIncremental(file);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].type, 'assistant');
  });

  it('resets offset on file truncation', async () => {
    const file = path.join(tmpDir, 'tailer-4.jsonl');
    const longContent = makeJsonlLine('user', { text: 'a'.repeat(1000) });
    await writeJsonl(file, [longContent]);

    const tailer = new JsonlTailer();
    await tailer.readIncremental(file);

    // Truncate file (simulate rotation)
    await writeJsonl(file, [makeJsonlLine('user', { text: 'after-truncate' })]);
    const entries = await tailer.readIncremental(file);
    assert.equal(entries.length, 1);
    assert.ok(entries[0].message.content[0].text.includes('after-truncate'));
  });

  it('returns empty for non-existent file', async () => {
    const tailer = new JsonlTailer();
    const entries = await tailer.readIncremental('/tmp/does-not-exist-abc123.jsonl');
    assert.equal(entries.length, 0);
  });

  it('removeCursor clears state', async () => {
    const file = path.join(tmpDir, 'tailer-5.jsonl');
    await writeJsonl(file, [makeJsonlLine('user', { text: 'msg' })]);

    const tailer = new JsonlTailer();
    await tailer.readIncremental(file);
    assert.ok(tailer.getTrackedPaths().includes(file));

    tailer.removeCursor(file);
    assert.ok(!tailer.getTrackedPaths().includes(file));

    // After removing cursor, should re-read from start
    const entries = await tailer.readIncremental(file);
    assert.equal(entries.length, 1);
  });

  it('drains large existing files across the per-read cap', async () => {
    const file = path.join(tmpDir, 'tailer-large.jsonl');
    const lines = [];
    for (let i = 0; i < 1500; i++) {
      lines.push(JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-04-28T13:54:17.100Z',
        payload: { i, filler: 'x'.repeat(1000) },
      }));
    }
    await writeJsonl(file, lines);

    const tailer = new JsonlTailer();
    const entries = await tailer.readAvailable(file);
    assert.equal(entries.length, lines.length);
  });

  it('slices an 8MB drain between ordered incremental chunk callbacks', async () => {
    const lines = [];
    let dataBytes = 0;
    for (let i = 0; dataBytes < 8 * 1024 * 1024; i++) {
      const line = JSON.stringify({ type: 'entry', i, filler: 'x'.repeat(2048) });
      lines.push(line);
      dataBytes += Buffer.byteLength(line) + 1;
    }
    const data = Buffer.from(`${lines.join('\n')}\n`);
    let nowMs = 0;
    let reads = 0;
    const yieldTimes = [];
    const sliceSizes = [];
    let nextExpectedEntry = 0;
    const fakeFs = {
      stat: async () => ({ size: data.length }),
      open: async () => ({
        read: async (buf, offset, length, position) => {
          const copied = data.copy(buf, offset, position, position + length);
          reads += 1;
          nowMs += 30;
          return { bytesRead: copied, buffer: buf };
        },
        close: async () => {},
      }),
    };
    const tailer = new JsonlTailer({
      fsPromises: fakeFs,
      now: () => nowMs,
      yieldTick: async () => { yieldTimes.push(nowMs); },
      sliceEnabled: true,
    });

    const entries = await tailer.readAvailable('/fake/eight-megabytes.jsonl', {
      sliceMs: 25,
      collectEntries: false,
      onSlice: async (batch) => {
        sliceSizes.push(batch.length);
        for (const entry of batch) {
          assert.equal(entry.i, nextExpectedEntry, 'slice callbacks preserve exact file order');
          nextExpectedEntry += 1;
        }
      },
    });

    assert.ok(reads >= 8, `expected at least 8 capped reads, got ${reads}`);
    assert.ok(sliceSizes.length >= 8, 'each read chunk is dispatched incrementally');
    assert.ok(yieldTimes.length >= 7, 'the drain yields between expensive chunks');
    for (let i = 1; i < yieldTimes.length; i++) {
      assert.ok(yieldTimes[i] - yieldTimes[i - 1] <= 50,
        `yield gap ${yieldTimes[i] - yieldTimes[i - 1]}ms exceeds the budget`);
    }
    assert.equal(nextExpectedEntry, lines.length, 'callback receives every parsed entry');
    assert.deepEqual(entries, [], 'streaming drains do not retain the aggregate entry collection');
    assert.ok(Math.max(...sliceSizes) < lines.length, 'only one bounded read-chunk batch is exposed at a time');
    assert.equal(tailer.getCursor('/fake/eight-megabytes.jsonl').partial, '',
      'tailer state retains only the bounded partial-line carry');
  });

  it('flag-off readAvailable preserves the unsliced callback-free drain', async () => {
    let nowMs = 0;
    let yields = 0;
    let callbacks = 0;
    const data = Buffer.from(`${JSON.stringify({ i: 0 })}\n${JSON.stringify({ i: 1 })}\n`);
    const fakeFs = {
      stat: async () => ({ size: data.length }),
      open: async () => ({
        read: async (buf, offset, length, position) => {
          nowMs += 100;
          return { bytesRead: data.copy(buf, offset, position, position + length), buffer: buf };
        },
        close: async () => {},
      }),
    };
    const tailer = new JsonlTailer({
      fsPromises: fakeFs,
      now: () => nowMs,
      yieldTick: async () => { yields += 1; },
      sliceEnabled: false,
    });
    const entries = await tailer.readAvailable('/fake/legacy.jsonl', {
      sliceMs: 1,
      collectEntries: false,
      onSlice: async () => { callbacks += 1; },
    });
    assert.deepEqual(entries.map((entry) => entry.i), [0, 1]);
    assert.equal(yields, 0);
    assert.equal(callbacks, 0);
  });

  it('preserves a 4-byte UTF-8 character split at the 1MB read cap', async () => {
    const file = path.join(tmpDir, 'tailer-utf8-cap.jsonl');
    const prefix = '{"type":"entry","text":"';
    const suffix = '😀"}\n';
    const filler = 'x'.repeat((1024 * 1024) - Buffer.byteLength(prefix) - 1);
    await fsp.writeFile(file, `${prefix}${filler}${suffix}`);

    const tailer = new JsonlTailer();
    const entries = await tailer.readAvailable(file);

    assert.equal(entries.length, 1);
    assert.equal(entries[0].text, `${filler}😀`);
    assert.equal(entries[0].text.includes('\uFFFD'), false);
  });

  it('leaves a temporary EOF at every byte of a 4-byte UTF-8 character unconsumed', async () => {
    const prefix = Buffer.from('{"type":"entry","text":"before ');
    const codepoint = Buffer.from('😀');
    const suffix = Buffer.from(' after"}\n');

    for (let split = 1; split < codepoint.length; split++) {
      const file = path.join(tmpDir, `tailer-utf8-temporary-eof-${split}.jsonl`);
      await fsp.writeFile(file, Buffer.concat([prefix, codepoint.subarray(0, split)]));
      const tailer = new JsonlTailer();

      assert.deepEqual(await tailer.readAvailable(file), [], `split ${split} is not decoded early`);
      assert.equal(tailer.getCursor(file).offset, prefix.length,
        `split ${split} leaves the cursor at the UTF-8 lead byte`);

      await fsp.appendFile(file, Buffer.concat([codepoint.subarray(split), suffix]));
      const entries = await tailer.readAvailable(file);
      assert.equal(entries.length, 1, `split ${split} reconstructs one JSON entry`);
      assert.equal(entries[0].text, 'before 😀 after');
      assert.equal(entries[0].text.includes('\uFFFD'), false);
    }
  });

  it('does not advance when a raced read returns bytesRead=0', async () => {
    const data = Buffer.from(`${JSON.stringify({ type: 'entry', i: 7 })}\n`);
    let returnZero = true;
    const fakeFs = {
      stat: async () => ({ size: data.length }),
      open: async () => ({
        read: async (buf, offset, length, position) => {
          if (returnZero) return { bytesRead: 0, buffer: buf };
          return { bytesRead: data.copy(buf, offset, position, position + length), buffer: buf };
        },
        close: async () => {},
      }),
    };
    const tailer = new JsonlTailer({ fsPromises: fakeFs, sliceEnabled: true });

    assert.deepEqual(await tailer.readAvailable('/fake/replaced.jsonl'), []);
    assert.equal(tailer.getCursor('/fake/replaced.jsonl').offset, 0,
      'truncate/replace race leaves the cursor unchanged');

    returnZero = false;
    const entries = await tailer.readAvailable('/fake/replaced.jsonl');
    assert.deepEqual(entries.map((entry) => entry.i), [7], 'the next call retries from the same byte');
  });

  // ── per-record byte provenance. `byteStart` is inclusive, `byteEnd` is the offset just
  // after the LF, and a blank or invalid line advances the cursor WITHOUT producing a record —
  // so sourceSeq is a real file position, never a fabricated one.
  it('carries exact per-record byte offsets across blank, invalid, multibyte and chunked reads', async () => {
    const file = path.join(tmpDir, 'tailer-provenance.jsonl');
    const lines = [
      JSON.stringify({ i: 0, text: 'first' }),
      '',
      'not json at all',
      JSON.stringify({ i: 1, text: 'emoji 😀 tail' }),
      JSON.stringify({ i: 2, text: 'third' }),
    ];
    const body = `${lines.join('\n')}\n`;
    await fsp.writeFile(file, body);

    // Only a line that PARSES yields a record; a blank and a malformed line advance the cursor
    // without producing one. The spans below are therefore the parseable lines only, and the
    // blank/malformed bytes are asserted separately below.
    const expected = [];
    const skipped = [];
    let cursor = 0;
    for (const line of lines) {
      const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
      let parses = false;
      try { JSON.parse(line); parses = true; } catch { parses = false; }
      if (parses) expected.push([cursor, cursor + lineBytes]);
      else skipped.push([cursor, cursor + lineBytes]);
      cursor += lineBytes;
    }
    assert.deepEqual(skipped, [
      [Buffer.byteLength(lines[0], 'utf8') + 1, Buffer.byteLength(lines[0], 'utf8') + 2],
      [Buffer.byteLength(lines[0], 'utf8') + 2, Buffer.byteLength(lines[0], 'utf8') + 2 + Buffer.byteLength(lines[2], 'utf8') + 1],
    ], 'the blank and malformed lines are counted as bytes, never as records');

    const tailer = new JsonlTailer();
    const records = await tailer.readIncrementalRecords(file);
    assert.equal(records.length, 3, 'blank and invalid lines produce no record');
    assert.deepEqual(records.map((entry) => [entry.provenance.byteStart, entry.provenance.byteEnd]), expected);
    assert.deepEqual(records.map((entry) => entry.provenance.byteStart),
      [expected[0][0], expected[1][0], expected[2][0]],
      'the invalid line advances the cursor without occupying a record span');
    assert.equal(records[1].record.text, 'emoji 😀 tail');
    assert.equal(records[0].provenance.sourceResetReason, null);
    assert.deepEqual(await tailer.readIncrementalRecords(file), [], 'a second read at EOF yields nothing');

    // A read split every 5 bytes must produce the SAME offsets as one full read, and must
    // preserve partial UTF-8 sequences rather than decoding them early.
    const data = Buffer.from(body);
    const chunked = new JsonlTailer({
      fsPromises: {
        stat: async () => ({ size: data.length, ino: 7 }),
        open: async () => ({
          read: async (buf, offset, length, position) => ({
            bytesRead: data.copy(buf, offset, position, position + Math.min(length, 5)), buffer: buf,
          }),
          close: async () => {},
        }),
      },
    });
    const chunkedRecords = [];
    for (let i = 0; i < 400; i++) {
      const batch = await chunked.readIncrementalRecords(file);
      chunkedRecords.push(...batch);
      const current = chunked.getCursor(file);
      if (!batch.length && current && current.offset >= data.length) break;
    }
    assert.deepEqual(chunkedRecords.map((entry) => [entry.provenance.byteStart, entry.provenance.byteEnd]), expected,
      'chunked reads produce the same byte offsets as one full read');
    assert.equal(chunkedRecords[1].record.text, 'emoji 😀 tail', 'no replacement character from a split codepoint');
    // The legacy parsed-record return shape is unchanged for existing consumers.
    const legacyTailer = new JsonlTailer();
    assert.deepEqual((await legacyTailer.readIncremental(file)).map((entry) => entry.i), [0, 1, 2]);
  });

  it('keeps primitive, array and null lines in the legacy parsed shape, with provenance out-of-band', async () => {
    const file = path.join(tmpDir, 'tailer-primitives.jsonl');
    await fsp.writeFile(file, ['{"a":1}', 'null', '42', '"str"', 'true', '[1,2]'].join('\n') + '\n');

    const legacy = await new JsonlTailer().readIncremental(file);
    assert.deepEqual(legacy, [{ a: 1 }, null, 42, 'str', true, [1, 2]],
      'a primitive or null line is still returned by the legacy shape');

    const tailer = new JsonlTailer();
    const records = await tailer.readIncrementalRecords(file);
    assert.equal(records.length, 6);
    assert.deepEqual(records.map((entry) => [entry.provenance.byteStart, entry.provenance.byteEnd]),
      [[0, 8], [8, 13], [13, 16], [16, 22], [22, 27], [27, 33]]);
    assert.equal(records[0].provenance.identityVerified, true, 'a real descriptor/path fence proves identity');
    assert.equal(records[0].provenance.sourceFilePath, file, 'the provenance names the canonical transcript');
    assert.equal(typeof records[0].provenance.readerId, 'string');
    assert.equal(records[0].provenance.resetSerial, 0);
    // Provenance is OUT-OF-BAND: the provider value is never mutated and a primitive has none.
    assert.equal(tailer.getRecordProvenance(records[0].record).byteStart, 0);
    assert.equal(tailer.getRecordProvenance(records[1].record), null, 'a primitive carries no WeakMap provenance');
    assert.equal(Object.prototype.hasOwnProperty.call(records[2].record, 'provenance'), false,
      'a primitive record is never decorated with provider keys');
  });

  it('trims the initial tail seed to a complete line instead of fabricating a record', async () => {
    const file = path.join(tmpDir, 'tailer-prime.jsonl');
    const filler = 'x'.repeat(4096);
    const lines = [];
    for (let i = 0; i < 40; i++) lines.push(JSON.stringify({ i, filler }));
    const body = `${lines.join('\n')}\n`;
    await fsp.writeFile(file, body);

    const tailer = new JsonlTailer();
    await tailer.primeTailCursor(file, 9000);
    const primed = tailer.getCursor(file).offset;
    assert.ok(primed > 0 && primed < Buffer.byteLength(body), 'the seed lands inside the file, not at EOF');
    // The raw `size - tailBytes` offset is NOT a line start; a reader that started there would
    // fabricate a record from a truncated line.
    assert.notEqual(Buffer.from(body).subarray(0, primed).indexOf(0x0a), -1);
    const records = await tailer.readIncrementalRecords(file);
    assert.ok(records.length >= 2, 'complete lines remain after the boundary');
    assert.equal(records[0].provenance.byteStart, primed, 'the first record starts exactly at the primed boundary');
    for (const entry of records) assert.equal(typeof entry.record.i, 'number', 'every line parses whole');
  });

  it('reports source truncation and replacement as an out-of-band generation reset', async () => {
    const file = path.join(tmpDir, 'tailer-reset.jsonl');
    await fsp.writeFile(file, `${JSON.stringify({ i: 0 })}\n${JSON.stringify({ i: 1 })}\n`);
    const tailer = new JsonlTailer();
    await tailer.readIncrementalRecords(file);

    // In-place truncate: the replacement bytes are reported with an explicit reset disposition
    // and re-based offsets, never read as "more bytes" at the old cursor.
    await fsp.writeFile(file, `${JSON.stringify({ i: 9 })}\n`);
    const afterTruncate = await tailer.readIncrementalRecords(file);
    assert.equal(afterTruncate.length, 1);
    assert.equal(afterTruncate[0].record.i, 9);
    assert.equal(afterTruncate[0].provenance.byteStart, 0);
    assert.equal(afterTruncate[0].provenance.sourceResetReason, 'source_truncated');

    // An inode swap is a replaced source, detected from the same stat the reader already takes.
    const fake = Buffer.from(`${JSON.stringify({ i: 1 })}\n`);
    let ino = 1;
    const swapped = new JsonlTailer({
      fsPromises: {
        stat: async () => ({ size: fake.length, ino }),
        open: async () => ({
          read: async (buf, offset, length, position) => ({ bytesRead: fake.copy(buf, offset, position, position + length), buffer: buf }),
          close: async () => {},
        }),
      },
    });
    await swapped.readIncrementalRecords('/fake/swap.jsonl');
    ino = 2;
    const afterSwap = await swapped.readIncrementalRecords('/fake/swap.jsonl');
    assert.equal(afterSwap[0].provenance.sourceResetReason, 'source_replaced');
    assert.equal(afterSwap[0].provenance.byteStart, 0);
  });

  // ── Cursor lifetime: cleanup must never reuse an older serial under the same
  // reader ID. Reader identity is stable for the tailer instance, so a serial must NEVER be reused
  // by a later cursor lifetime: production cleanup (`cleanStale` -> `removeSession` ->
  // `tailer.removeCursor`) followed by a relink recreates the cursor, and a cursor that restarted at
  // the retired serial is refused forever by the runtime's older-serial guard, so the restored tab
  // could never publish its branch again. Everything below runs through the REAL stream side channel
  // (typed Codex `CommandExecution` completions) into ONE owner-bound runtime session, never a
  // fabricated serial sequence.
  it('cursor cleanup never reuses a retired reader generation after relinking', async (t) => {
    const CTM_ID = 'ctm-native-lifecycle';
    const fileA = path.join(tmpDir, 'native-lifecycle-a.jsonl');
    const fileB = path.join(tmpDir, 'native-lifecycle-b.jsonl');
    const workspaceA = 'file:///repo/.worktrees/feature-a/nested/checkout';
    const workspaceA2 = 'file:///repo/.worktrees/feature-a2/nested/checkout';
    const workspaceA3 = 'file:///repo/.worktrees/feature-a3/nested/checkout';
    const workspaceB = 'file:///repo/.worktrees/feature-b/nested/checkout';

    // A1 carries a 4KB output pad so the later in-place A2 rewrite is PROVEN smaller than the bytes
    // already consumed (same inode — only an observed shrink can retire the generation).
    const a1 = nativeCompletion({ id: 'A1', cwd: workspaceA, thread: 'agent-a' });
    a1.payload.item.aggregated_output = `${a1.payload.item.aggregated_output} ${'x'.repeat(4000)}`;
    const a2 = nativeCompletion({ id: 'A2', cwd: workspaceA2, thread: 'agent-a' });
    const b1 = nativeCompletion({ id: 'B1', cwd: workspaceB, thread: 'agent-b' });
    const a3 = nativeCompletion({ id: 'A3', cwd: workspaceA3, thread: 'agent-a' });
    await fsp.writeFile(fileA, `${JSON.stringify(a1)}\n`);
    await fsp.writeFile(fileB, `${JSON.stringify(b1)}\n`);

    const stream = new SessionStream({ jsonlWatcher: null, sessions: new Map(), ringSize: 20 });
    t.after(() => stream.stop());

    // ONE runtime session, with the PURE shared reducer as the owner (no database), and the
    // production attribution guard re-applied at every async boundary.
    const owner = { state: emptyState(CTM_ID, 1) };
    const runtime = createSessionWorkspaceTrackingRuntime({
      beginSessionWorkspaceEpoch: async () => owner.state,
      bindSessionWorkspaceActivitySource: (input, options) => {
        const bound = bindWorkspaceActivitySource(owner.state, input, options);
        if (bound.accepted) owner.state = bound.state;
        return bound;
      },
      applySessionWorkspaceActivity: (event) => {
        const applied = reduceWorkspaceActivity(owner.state, event);
        if (applied.accepted) owner.state = applied.state;
        return applied;
      },
      observeWorkspace: async ({ path: dir }) => ({
        observation: { workspace: { key: `wk:${dir}`, incarnation: 'v2:1:2', root: dir },
          checkout: { kind: 'branch', branch: path.basename(dir) } },
      }),
      isCurrentNativeActivity: (session, attribution) => {
        const linked = stream.getLinkedSource(session.id, attribution.providerSessionId);
        return Boolean(linked) && linked.filePath === attribution.sourceFilePath;
      },
    });
    const session = { id: CTM_ID, cwd: '/repo' };

    // The narrow envelope -> runtime input mapping is the production one (server.js
    // `_observeNativeWorkspaceActivity`): every field comes from the stream's own activity plus the
    // reader's proven provenance, and each delivery promise is collected for explicit settlement.
    const nativeInput = (payload, overrides = {}) => ({
      eventId: payload.activity.eventId, actorId: payload.activity.actorId,
      actorRole: payload.activity.actorRole,
      sourceId: payload.provenance.sourceId, sourceFingerprint: payload.provenance.sourceFingerprint,
      sourceResetReason: payload.provenance.sourceResetReason || null,
      sourceFilePath: payload.provenance.sourceFilePath,
      ino: payload.provenance.ino, readerId: payload.provenance.readerId,
      resetSerial: payload.provenance.resetSerial,
      providerSessionId: payload.providerSessionId,
      identityVerified: payload.provenance.identityVerified === true,
      path: payload.activity.path, evidenceKind: payload.activity.evidenceKind,
      orderingKind: payload.activity.orderingKind, phase: payload.activity.phase,
      observedAt: payload.activity.observedAt, sourceSeq: payload.activity.sourceSeq,
      ...overrides,
    });
    const arrivals = [];
    const pendingDeliveries = [];
    stream.on('workspace-activity', (payload) => {
      arrivals.push(payload);
      pendingDeliveries.push(runtime.observeNativeActivity(session, nativeInput(payload)));
    });
    const settle = async () => {
      // Explicitly settle every delivery this read produced (no sleeps, no polling).
      const fromArrivals = arrivals.length - pendingDeliveries.length;
      const settled = await Promise.all(pendingDeliveries.splice(0));
      return { arrived: arrivals.slice(fromArrivals), settled };
    };

    // 1) A1 (source A, first reader generation) is accepted and selects workspace A.
    stream.linkSession(CTM_ID, 'agent-a', fileA);
    await stream._readAndProcess('agent-a', fileA, { drain: true, rememberStat: true, initial: true });
    const first = await settle();
    assert.equal(first.arrived.length, 1);
    assert.equal(first.arrived[0].provenance.sourceFilePath, fileA);
    assert.equal(first.arrived[0].provenance.identityVerified, true, 'real descriptor/path proof travelled');
    assert.equal(first.arrived[0].activity.path, '/repo/.worktrees/feature-a/nested/checkout');
    assert.equal(first.settled[0].accepted, true, first.settled[0].reason);
    assert.equal(runtime.snapshot(session).selection.path, '/repo/.worktrees/feature-a/nested/checkout');
    const aSourceId = first.arrived[0].provenance.sourceId;
    const a1Serial = first.arrived[0].provenance.resetSerial;
    const a1Epoch = owner.state.sourceBindings[aSourceId].epoch;
    assert.ok(a1Epoch, 'the owner allocated a source generation');
    assert.doesNotMatch(JSON.stringify(arrivals), /aggregated_output|must never cross/,
      'the narrow envelope carries no command or output text');

    // 2) In-place, smaller A2 rewrite of the SAME inode: the reader retires its generation, the owner
    // binds a new epoch for the same physical source, and A2 becomes the latest selection.
    await fsp.writeFile(fileA, `${JSON.stringify(a2)}\n`);
    await stream._readAndProcess('agent-a', fileA, { drain: true, rememberStat: true });
    const second = await settle();
    assert.equal(second.arrived.length, 1);
    const a2Arrival = second.arrived[0];
    assert.equal(a2Arrival.activity.path, '/repo/.worktrees/feature-a2/nested/checkout');
    assert.equal(a2Arrival.provenance.sourceResetReason, 'source_truncated');
    assert.ok(a2Arrival.provenance.resetSerial > a1Serial, 'the observed truncate advanced the reader generation');
    assert.equal(second.settled[0].accepted, true, second.settled[0].reason);
    const a2Epoch = owner.state.sourceBindings[aSourceId].epoch;
    const a2Fingerprint = owner.state.sourceBindings[aSourceId].fingerprint;
    assert.notEqual(a2Epoch, a1Epoch, 'an observed truncate allocates a new owner generation');
    assert.equal(owner.state.sourceCursors[`${aSourceId}\u0000${a2Epoch}`].seq, a2Arrival.activity.sourceSeq);
    assert.equal(runtime.snapshot(session).selection.path, '/repo/.worktrees/feature-a2/nested/checkout');

    // 3) The same CTM session relinks to provider/thread B: B1 selects workspace B and A is unlinked.
    stream.linkSession(CTM_ID, 'agent-b', fileB);
    await stream._readAndProcess('agent-b', fileB, { drain: true, rememberStat: true, initial: true });
    const third = await settle();
    assert.equal(third.arrived.length, 1);
    assert.equal(third.arrived[0].providerSessionId, 'agent-b');
    assert.equal(third.arrived[0].activity.path, '/repo/.worktrees/feature-b/nested/checkout');
    assert.equal(third.settled[0].accepted, true, third.settled[0].reason);
    assert.equal(runtime.snapshot(session).selection.path, '/repo/.worktrees/feature-b/nested/checkout');
    assert.equal(stream.getLinkedSource(CTM_ID, 'agent-a'), null, 'the relink unlinked A');

    // 4) Production stale-session cleanup drops A's CURSOR while the owner keeps its binding...
    assert.equal(stream.cleanStale(-1), 1, 'the unlinked A session is cleaned up');
    assert.equal(stream._tailer.hasCursor(fileA), false, "cleanup removed A's cursor");

    // 5) ...so the relink replays A's old line and delivers the genuinely new A3 through the SAME
    // owner. A burst is coalesced to the latest record, so only A3 can add activity:
    // the durable sequence advances exactly once, and A joins its EXISTING epoch (no churn).
    const seqBeforeRelink = owner.state.nextActivitySeq;
    await appendJsonl(fileA, [JSON.stringify(a3)]);
    stream.linkSession(CTM_ID, 'agent-a', fileA);
    await stream._readAndProcess('agent-a', fileA, { drain: true, rememberStat: true, initial: true });
    const fourth = await settle();
    assert.equal(fourth.arrived.length, 2, 'the restored link replays the pre-cleanup line and the new one');
    assert.deepEqual(fourth.arrived.map((entry) => entry.activity.path),
      ['/repo/.worktrees/feature-a2/nested/checkout', '/repo/.worktrees/feature-a3/nested/checkout']);
    const a2ReplayArrival = fourth.arrived[0];
    const a3Arrival = fourth.arrived[1];
    assert.equal(runtime.snapshot(session).selection.path, '/repo/.worktrees/feature-a3/nested/checkout');
    // The reader identity is unchanged, the recreated serial never reused the retired one, and an
    // unchanged physical source is a JOIN (no reset reason, no new epoch).
    assert.equal(a3Arrival.provenance.readerId, first.arrived[0].provenance.readerId);
    assert.ok(a3Arrival.provenance.resetSerial > a2Arrival.provenance.resetSerial,
      `recreated serial ${a3Arrival.provenance.resetSerial} must exceed the retired ${a2Arrival.provenance.resetSerial}`);
    assert.equal(a2ReplayArrival.provenance.resetSerial, a3Arrival.provenance.resetSerial,
      'the replay and the new line share one recreated reader lifetime');
    assert.equal(a3Arrival.provenance.sourceResetReason, null);
    assert.equal(owner.state.sourceBindings[aSourceId].epoch, a2Epoch, 'A joins its existing epoch');
    assert.equal(owner.state.sourceBindings[aSourceId].fingerprint, a2Fingerprint);
    assert.equal(owner.state.sourceCursors[`${aSourceId}\u0000${a2Epoch}`].seq, a3Arrival.activity.sourceSeq,
      "the owner cursor is exactly A3's real byte position");
    assert.equal(owner.state.nextActivitySeq, seqBeforeRelink + 1, 'exactly one fresh A3 activity');

    // 6) Re-offering already-seen records through the SAME bound owner: the retired reader serial is
    // refused by the fence BEFORE any duplicate check, the accepted generation is a duplicate, and a
    // new id at an already-consumed position is a replay.
    const oldA2Again = await runtime.observeNativeActivity(session, nativeInput(a2Arrival));
    assert.equal(oldA2Again.accepted, false);
    assert.equal(oldA2Again.reason, 'source_binding_changed');
    const a3Again = await runtime.observeNativeActivity(session, nativeInput(a3Arrival));
    assert.equal(a3Again.accepted, false);
    assert.equal(a3Again.reason, 'duplicate_event');
    const a3NewId = await runtime.observeNativeActivity(session,
      nativeInput(a3Arrival, { eventId: 'codex:agent-a:A3-replay:execution-completed' }));
    assert.equal(a3NewId.accepted, false);
    assert.equal(a3NewId.reason, 'source_replay');

    // 7) Every tailer cursor creation path allocates from the same monotonic counter, and a deliberate
    // re-base of an EXISTING cursor keeps its generation.
    const tailer = stream._tailer;
    const fileC = path.join(tmpDir, 'native-lifecycle-c.jsonl');
    await fsp.writeFile(fileC, `${JSON.stringify(nativeCompletion({ id: 'C1', cwd: workspaceA, thread: 'agent-a' }))}\n`);
    tailer.resetCursor(fileC, 0);                          // no prior lifetime: allocate
    const viaResetCursor = tailer.getSourceFence(fileC).resetSerial;
    await tailer.readIncremental(fileC);
    tailer.resetCursor(fileC, 0);                          // existing lifetime: serial preserved
    assert.equal(tailer.getSourceFence(fileC).resetSerial, viaResetCursor);
    tailer.removeCursor(fileC);
    await tailer.readIncremental(fileC);                   // `_cursorFor` recreates the cursor
    const viaCursorFor = tailer.getSourceFence(fileC).resetSerial;
    tailer.removeCursor(fileC);
    await tailer.primeTailCursor(fileC, 8);                // `primeTailCursor` seeds a lifetime
    const viaPrime = tailer.getSourceFence(fileC).resetSerial;
    assert.ok(viaCursorFor > viaResetCursor && viaPrime > viaCursorFor,
      `every creation path allocates a fresh serial (${viaResetCursor}, ${viaCursorFor}, ${viaPrime})`);
    assert.ok(viaResetCursor > a2Arrival.provenance.resetSerial, 'no later lifetime may reuse a retired serial');
  });

  // ── End-of-read shrink: a truncate can land between a read and its end
  // fence. A file that shrinks IN PLACE (same inode) while a read is in flight used to be only
  // half-handled: the raced chunk was dropped, but the cursor kept the size/offset that read was
  // planned from and carried no reset disposition. The shorter file's next record was then published
  // as the SAME reader generation, and the owner — one epoch per reader generation, its cursor still
  // at the old high byte offset — refused the new low offsets as already-consumed (`source_replay`),
  // so the tab never saw the completion that actually rewrote its transcript. Everything below runs
  // real async FileHandles through the production SessionStream/native side channel into ONE
  // owner-bound runtime session, with an explicit one-shot rendezvous that truncates the real file
  // between a read resolving and the reader's end fence (no sleeps, no polling, no fabricated stat).
  it('retires the generation of a file that shrank between a read and its end fence', async (t) => {
    const CTM_ID = 'ctm-native-end-shrink';
    const fileA = path.join(tmpDir, 'native-end-shrink-a.jsonl');
    const fileB = path.join(tmpDir, 'native-end-shrink-b.jsonl');
    const fileC = path.join(tmpDir, 'native-end-shrink-c.jsonl');
    const threadA = 'agent-end-shrink-prime';
    const threadB = 'agent-end-shrink-offset-zero';
    const threadC = 'agent-end-shrink-offset-nonzero';
    const wsA = 'file:///repo/.worktrees/end-shrink-a/nested/checkout';
    const wsA2 = 'file:///repo/.worktrees/end-shrink-a2/nested/checkout';
    const wsB1 = 'file:///repo/.worktrees/end-shrink-b1/nested/checkout';
    const wsB2 = 'file:///repo/.worktrees/end-shrink-b2/nested/checkout';
    const wsC1 = 'file:///repo/.worktrees/end-shrink-c1/nested/checkout';
    const wsC2 = 'file:///repo/.worktrees/end-shrink-c2/nested/checkout';

    // Exactly 4014 bytes: an ordinary (non-native) line at offset 0, so every native completion below
    // starts at a HIGH byte offset — the durable owner cursor sits there — while a rewritten
    // transcript restarts at zero.
    const filler = (fill) => `${JSON.stringify({ filler: fill.repeat(4000) })}\n`;
    const completion = ({ id, cwd, thread, pad }) => {
      const record = nativeCompletion({ id, cwd, thread });
      record.payload.item.aggregated_output = `${record.payload.item.aggregated_output} ${'x'.repeat(pad)}`;
      return `${JSON.stringify(record)}\n`;
    };
    const a2 = nativeCompletion({ id: 'ES-A2', cwd: wsA2, thread: threadA });
    const b2 = nativeCompletion({ id: 'ES-B2', cwd: wsB2, thread: threadB });
    const c2 = nativeCompletion({ id: 'ES-C2', cwd: wsC2, thread: threadC });

    // The tailer's own async I/O is real; `race.pending`, when armed, runs exactly once between the
    // real descriptor `read` resolving and the reader's end fence. The returned handle delegates to
    // the REAL FileHandle, so the fence still sees the real dev/ino/size and identity stays provable.
    const race = { pending: null };
    const fsWithRace = {
      stat: (filePath) => fsp.stat(filePath),
      open: async (filePath, flags) => {
        const fh = await fsp.open(filePath, flags);
        return {
          stat: () => fh.stat(),
          close: () => fh.close(),
          read: async (buf, offset, length, position) => {
            const result = await fh.read(buf, offset, length, position);
            const pending = race.pending;
            if (pending) { race.pending = null; await pending(); }
            return result;
          },
        };
      },
    };

    const tailer = new JsonlTailer({ fsPromises: fsWithRace, latencyProbe: null });
    const stream = new SessionStream({ jsonlWatcher: null, sessions: new Map(), ringSize: 20, tailer });
    t.after(() => stream.stop());

    // ONE runtime session, with the PURE shared reducer as the owner (no database), and the
    // production attribution guard re-applied at every async boundary.
    const owner = { state: emptyState(CTM_ID, 1) };
    const runtime = createSessionWorkspaceTrackingRuntime({
      beginSessionWorkspaceEpoch: async () => owner.state,
      bindSessionWorkspaceActivitySource: (input, options) => {
        const bound = bindWorkspaceActivitySource(owner.state, input, options);
        if (bound.accepted) owner.state = bound.state;
        return bound;
      },
      applySessionWorkspaceActivity: (event) => {
        const applied = reduceWorkspaceActivity(owner.state, event);
        if (applied.accepted) owner.state = applied.state;
        return applied;
      },
      observeWorkspace: async ({ path: dir }) => ({
        observation: { workspace: { key: `wk:${dir}`, incarnation: 'v2:1:2', root: dir },
          checkout: { kind: 'branch', branch: path.basename(dir) } },
      }),
      isCurrentNativeActivity: (session, attribution) => {
        const linked = stream.getLinkedSource(session.id, attribution.providerSessionId);
        return Boolean(linked) && linked.filePath === attribution.sourceFilePath;
      },
    });
    const session = { id: CTM_ID, cwd: '/repo' };
    const nativeInput = (payload, overrides = {}) => ({
      eventId: payload.activity.eventId, actorId: payload.activity.actorId,
      actorRole: payload.activity.actorRole,
      sourceId: payload.provenance.sourceId, sourceFingerprint: payload.provenance.sourceFingerprint,
      sourceResetReason: payload.provenance.sourceResetReason || null,
      sourceFilePath: payload.provenance.sourceFilePath,
      ino: payload.provenance.ino, readerId: payload.provenance.readerId,
      resetSerial: payload.provenance.resetSerial,
      providerSessionId: payload.providerSessionId,
      identityVerified: payload.provenance.identityVerified === true,
      path: payload.activity.path, evidenceKind: payload.activity.evidenceKind,
      orderingKind: payload.activity.orderingKind, phase: payload.activity.phase,
      observedAt: payload.activity.observedAt, sourceSeq: payload.activity.sourceSeq,
      ...overrides,
    });
    const arrivals = [];
    const pendingDeliveries = [];
    stream.on('workspace-activity', (payload) => {
      arrivals.push(payload);
      pendingDeliveries.push(runtime.observeNativeActivity(session, nativeInput(payload)));
    });
    const settle = async () => {
      // Explicitly settle every delivery this read produced (no sleeps, no polling).
      const from = arrivals.length - pendingDeliveries.length;
      const settled = await Promise.all(pendingDeliveries.splice(0));
      return { arrived: arrivals.slice(from), settled };
    };
    const bindingEpochs = () => Object.fromEntries(
      Object.entries(owner.state.sourceBindings).map(([id, binding]) => [id, binding.epoch]));
    const readFile = (filePath, agentSessionId, opts = {}) =>
      stream._readAndProcess(agentSessionId, filePath, { drain: true, rememberStat: true, ...opts });
    // An unchanged file must be a complete no-op: no arrival, no new owner epoch, no new reader
    // generation. This is the "one increment per observed shrink" half of the contract.
    const assertIdleRead = async (filePath, agentSessionId) => {
      const arrivalsBefore = arrivals.length;
      // The stream's CURRENT reader is the one that tailed this file (phase 2 swaps in a fresh one).
      const fenceBefore = stream._tailer.getSourceFence(filePath);
      const epochsBefore = bindingEpochs();
      await readFile(filePath, agentSessionId);
      await settle();
      assert.equal(arrivals.length, arrivalsBefore, 'an unchanged read delivers no activity');
      assert.deepEqual(bindingEpochs(), epochsBefore, 'an unchanged read allocates no new owner epoch');
      const fenceAfter = stream._tailer.getSourceFence(filePath);
      assert.equal(fenceAfter.resetSerial, fenceBefore.resetSerial,
        'an unchanged read allocates no new reader generation');
      assert.equal(fenceAfter.resetReason, fenceBefore.resetReason);
    };

    // 1) Durable owner state from an earlier completion: A1 sits HIGH in the transcript, so this
    //    source's owner cursor is at A1's byte offset and the tab selected workspace A.
    await fsp.writeFile(fileA, `${filler('a')}${completion({ id: 'ES-A1', cwd: wsA, thread: threadA, pad: 4000 })}`);
    stream.linkSession(CTM_ID, threadA, fileA);
    await readFile(fileA, threadA, { initial: true });
    const seeded = await settle();
    assert.equal(seeded.arrived.length, 1, `one durable completion: ${JSON.stringify(seeded.settled)}`);
    assert.equal(seeded.settled[0]?.accepted, true, seeded.settled[0]?.reason);
    assert.equal(seeded.arrived[0].provenance.identityVerified, true, 'real descriptor/path proof travelled');
    assert.equal(seeded.arrived[0].provenance.sourceFilePath, fileA);
    assert.equal(seeded.arrived[0].activity.path, '/repo/.worktrees/end-shrink-a/nested/checkout');
    const a1Arrival = seeded.arrived[0];
    const sourceId = a1Arrival.provenance.sourceId;
    const epochA = owner.state.sourceBindings[sourceId].epoch;
    assert.equal(a1Arrival.provenance.byteStart, 4014, 'the durable completion is a high byte offset');
    assert.equal(owner.state.sourceCursors[`${sourceId}\u0000${epochA}`].seq, a1Arrival.provenance.byteStart,
      'the durable owner cursor sits at that high offset');

    // 2) A FRESH reader (new reader identity, no cursor for this file) primes while the transcript
    //    shrinks in place under the boundary scan. Its end fence proves the shrink, so no scanned
    //    offset is published: the seed is an already-retired, zero-offset generation. The small tail
    //    window is what makes the scan read — the production 2MiB window reaches the same end fence
    //    on a transcript larger than the window.
    const freshTailer = new JsonlTailer({ fsPromises: fsWithRace, latencyProbe: null });
    // The stream resolves record provenance through its OWN reader, so the fresh reader must be it.
    stream._tailer = freshTailer;
    assert.notEqual(freshTailer.readerId, a1Arrival.provenance.readerId, 'a genuinely fresh reader identity');
    race.pending = () => fsp.writeFile(fileA, `${JSON.stringify(a2)}\n`);
    await freshTailer.primeTailCursor(fileA, 100);
    assert.equal(race.pending, null, 'the prime rendezvous fired');
    const primedFence = freshTailer.getSourceFence(fileA);
    assert.ok(primedFence, 'a shrink under the scan seeds a cursor instead of publishing nothing');
    assert.equal(primedFence.resetReason, 'source_truncated',
      'the end fence proved a shrink, so the seed is retired rather than a plain null-reason cursor');
    assert.equal(primedFence.offset, 0, 'no scanned offset is published');
    assert.equal(primedFence.sourceSize, Buffer.byteLength(`${JSON.stringify(a2)}\n`));
    assert.equal(primedFence.identityVerified, true);
    assert.equal(primedFence.resetSerial, 0, "the fresh reader's first allocated generation");
    const arrivalsBeforeReplacement = arrivals.length;
    await readFile(fileA, threadA);
    const replaced = await settle();
    assert.equal(replaced.arrived.length, 1, 'only the replacement completion is delivered');
    assert.equal(arrivals.length, arrivalsBeforeReplacement + 1, 'no raced or repeated completion was delivered');
    assert.equal(replaced.arrived[0].provenance.byteStart, 0, 'the replacement restarts at zero');
    assert.equal(replaced.arrived[0].activity.path, '/repo/.worktrees/end-shrink-a2/nested/checkout');
    assert.equal(replaced.arrived[0].provenance.sourceResetReason, 'source_truncated');
    assert.ok(replaced.arrived[0].provenance.byteStart <= a1Arrival.provenance.byteStart,
      'the replacement restarts at or below the durable high-water mark');
    assert.equal(replaced.settled[0]?.accepted, true,
      `the old high-water mark must not refuse the new generation: ${replaced.settled[0]?.reason}`);
    const epochA2 = owner.state.sourceBindings[sourceId].epoch;
    assert.notEqual(epochA2, epochA, 'a proven end-of-read shrink allocates a new owner generation');
    assert.equal(owner.state.sourceCursors[`${sourceId}\u0000${epochA2}`].seq, 0);
    assert.equal(runtime.snapshot(session).selection.path, '/repo/.worktrees/end-shrink-a2/nested/checkout');
    await assertIdleRead(fileA, threadA);

    // 3) Incremental end-of-read shrink with the cursor at offset ZERO: the read is planned from 0
    //    against the still-full high-offset transcript, and the file shrinks to one short line while
    //    that read is in flight. A `size < offset` test can never see this one, so the proven shrink
    //    itself is the only honest disposition.
    await fsp.writeFile(fileB, `${filler('b')}${completion({ id: 'ES-B1', cwd: wsB1, thread: threadB, pad: 4000 })}`);
    stream.linkSession(CTM_ID, threadB, fileB);
    await readFile(fileB, threadB, { initial: true });
    const b1 = await settle();
    assert.equal(b1.arrived.length, 1, `one durable completion: ${JSON.stringify(b1.settled)}`);
    assert.equal(b1.settled[0]?.accepted, true, b1.settled[0]?.reason);
    const b1Arrival = b1.arrived[0];
    const b1Serial = b1Arrival.provenance.resetSerial;
    const b1Epoch = owner.state.sourceBindings[b1Arrival.provenance.sourceId].epoch;
    assert.equal(b1Arrival.provenance.byteStart, 4014);
    // Deliberately re-base this reader to the start of the transcript, while the durable owner cursor
    // for the source stays at B1's high offset.
    freshTailer.resetCursor(fileB, 0);
    race.pending = () => fsp.writeFile(fileB, `${JSON.stringify(b2)}\n`);
    const arrivalsBeforeBRace = arrivals.length;
    await readFile(fileB, threadB);
    assert.equal(race.pending, null, 'the incremental rendezvous fired');
    assert.equal(arrivals.length, arrivalsBeforeBRace, 'the raced chunk publishes nothing');
    const bFence = freshTailer.getSourceFence(fileB);
    assert.equal(bFence.resetReason, 'source_truncated', 'the raced chunk still retires its generation');
    assert.equal(bFence.offset, 0, 'the stale zero-plan offset is re-based, not kept');
    assert.ok(bFence.resetSerial > b1Serial, `a fresh serial (${bFence.resetSerial} > ${b1Serial})`);
    assert.equal(bFence.identityVerified, true);
    assert.equal(bFence.ino, b1Arrival.provenance.ino, 'an in-place shrink, not a replacement');
    // The next ordinary read re-reads the shorter file as a new generation.
    await readFile(fileB, threadB);
    const bReplaced = await settle();
    assert.equal(bReplaced.arrived.length, 1);
    assert.equal(bReplaced.arrived[0].activity.path, '/repo/.worktrees/end-shrink-b2/nested/checkout');
    assert.equal(bReplaced.arrived[0].provenance.byteStart, 0);
    assert.equal(bReplaced.arrived[0].provenance.sourceResetReason, 'source_truncated');
    assert.equal(bReplaced.arrived[0].provenance.resetSerial, bFence.resetSerial);
    assert.equal(bReplaced.settled[0]?.accepted, true,
      `the old high-water mark must not refuse the new generation: ${bReplaced.settled[0]?.reason}`);
    assert.notEqual(owner.state.sourceBindings[b1Arrival.provenance.sourceId].epoch, b1Epoch);
    await assertIdleRead(fileB, threadB);
    // The retired generation stays retired: this reader's older serial is refused by the fence before
    // any duplicate/replay check.
    const b1Again = await runtime.observeNativeActivity(session, nativeInput(b1Arrival));
    assert.equal(b1Again.accepted, false);
    assert.equal(b1Again.reason, 'source_binding_changed');

    // 4) Incremental end-of-read shrink with a NON-ZERO cursor, where the shrunk file is still LONGER
    //    than that offset — the other case a `size < offset` test cannot see. The cursor must be
    //    re-based to zero with the proven reason, so the replacement record (which sits exactly at the
    //    old offset in the rewritten transcript) is published as a new generation instead of
    //    continuing the old one and being refused as a repeat.
    await fsp.writeFile(fileC, `${filler('c')}${completion({ id: 'ES-C1', cwd: wsC1, thread: threadC, pad: 4000 })}`);
    stream.linkSession(CTM_ID, threadC, fileC);
    await readFile(fileC, threadC, { initial: true });
    const c1 = await settle();
    assert.equal(c1.arrived.length, 1, `one durable completion: ${JSON.stringify(c1.settled)}`);
    assert.equal(c1.settled[0]?.accepted, true, c1.settled[0]?.reason);
    const c1Arrival = c1.arrived[0];
    const c1Serial = c1Arrival.provenance.resetSerial;
    const c1Epoch = owner.state.sourceBindings[c1Arrival.provenance.sourceId].epoch;
    assert.equal(c1Arrival.provenance.byteStart, 4014);
    const rewritten = `${filler('c')}${JSON.stringify(c2)}\n`;
    const rewrittenBytes = Buffer.byteLength(rewritten);
    const fileCBytesBefore = (await fsp.stat(fileC)).size;
    assert.ok(rewrittenBytes > 4014 && rewrittenBytes < fileCBytesBefore,
      `the shrunk transcript (${rewrittenBytes}) is still longer than the offset it truncates under`);
    freshTailer.resetCursor(fileC, 4014);
    race.pending = () => fsp.writeFile(fileC, rewritten);
    const arrivalsBeforeCRace = arrivals.length;
    await readFile(fileC, threadC);
    assert.equal(race.pending, null, 'the incremental rendezvous fired');
    assert.equal(arrivals.length, arrivalsBeforeCRace, 'the raced chunk publishes nothing');
    const cFence = freshTailer.getSourceFence(fileC);
    assert.equal(cFence.resetReason, 'source_truncated');
    assert.equal(cFence.offset, 0, 'a stale non-zero offset is never kept');
    assert.ok(cFence.resetSerial > c1Serial, `a fresh serial (${cFence.resetSerial} > ${c1Serial})`);
    await readFile(fileC, threadC);
    const cReplaced = await settle();
    assert.equal(cReplaced.arrived.length, 1);
    assert.equal(cReplaced.arrived[0].activity.path, '/repo/.worktrees/end-shrink-c2/nested/checkout');
    assert.equal(cReplaced.arrived[0].provenance.byteStart, 4014,
      'the replacement record really is at the OLD offset the stale cursor pointed past');
    assert.equal(cReplaced.arrived[0].provenance.sourceResetReason, 'source_truncated');
    assert.equal(cReplaced.settled[0]?.accepted, true,
      `an offset the old cursor had already passed must not refuse the new generation: ${cReplaced.settled[0]?.reason}`);
    assert.notEqual(owner.state.sourceBindings[c1Arrival.provenance.sourceId].epoch, c1Epoch);
    assert.equal(runtime.snapshot(session).selection.path, '/repo/.worktrees/end-shrink-c2/nested/checkout');
    await assertIdleRead(fileC, threadC);
  });
});

// --- SessionStream tests ---

describe('SessionStream', () => {
  let stream;
  const mockSessions = new Map();

  beforeEach(() => {
    mockSessions.clear();
    stream = new SessionStream({ jsonlWatcher: null, sessions: mockSessions, ringSize: 10 });
  });

  // Stop each test's stream: an abandoned stream's 2 s summary debounce timer would otherwise
  // fire inside a LATER test and call whatever global.fetch that test installed.
  afterEach(() => {
    stream.stop();
  });

  it('slices production entry processing without changing dispatch order', async () => {
    let nowMs = 0;
    const yields = [];
    const processed = [];
    const entries = Array.from({ length: 12 }, (_, i) => ({ i }));
    const tailer = {
      hasCursor: () => true,
      readAvailable: async (_filePath, options) => {
        assert.equal(options.collectEntries, false,
          'production drains stream batches without retaining the aggregate result');
        await options.onSlice(entries);
        return [];
      },
    };
    const sliced = new SessionStream({
      jsonlWatcher: null,
      sessions: new Map(),
      tailer,
      streamSlice: {
        enabled: true,
        sliceMs: 25,
        now: () => nowMs,
        yieldTick: async () => { yields.push(nowMs); },
      },
    });
    sliced._state.set('agent-sliced', {});
    sliced._processEntry = (_agentId, _state, entry) => {
      processed.push(entry.i);
      nowMs += 10;
    };

    await sliced._readAndProcessOnce('agent-sliced', '/fake/stream.jsonl', { drain: true });

    assert.deepEqual(processed, entries.map((entry) => entry.i));
    assert.ok(yields.length >= 3, 'production dispatch yields within the entry batch');
    assert.ok(yields[0] <= 50, `first production yield was delayed until ${yields[0]}ms`);
    for (let i = 1; i < yields.length; i++) {
      assert.ok(yields[i] - yields[i - 1] <= 50,
        `production dispatch yield gap ${yields[i] - yields[i - 1]}ms exceeds the budget`);
    }
  });

  it('reports bounded real-reader progress and clears it at session boundaries', async () => {
    let nowMs = 1000;
    let cursorOffset = 0;
    const observed = [];
    const tailer = {
      hasCursor: () => true,
      getCursor: () => ({ offset: cursorOffset, partial: '' }),
      removeCursor: () => {},
      readAvailable: async (_filePath, options) => {
        cursorOffset = 4096;
        await options.onSlice([{ type: 'probe', i: 0 }, { type: 'probe', i: 1 }]);
        nowMs += 10;
        cursorOffset = 8192;
        await options.onSlice([{ type: 'probe', i: 2 }]);
        return [];
      },
    };
    const progressStream = new SessionStream({
      sessions: new Map(),
      tailer,
      streamSlice: { enabled: true, now: () => nowMs },
      progressDiagnostics: {
        enabled: true,
        now: () => nowMs,
        recentMs: 50,
        maxEntries: 2,
      },
    });
    const st = progressStream._createSessionState('agent-progress', 'ctm-progress', '/tmp/progress.jsonl');
    progressStream._state.set('agent-progress', st);
    progressStream._ctmToAgent.set('ctm-progress', 'agent-progress');
    progressStream._processEntry = () => {
      observed.push(progressStream.getReadProgress('ctm-progress'));
    };

    await progressStream._readAndProcessOnce('agent-progress', '/tmp/progress.jsonl', { drain: true });

    assert.equal(observed.length, 3);
    assert.ok(observed.every((item) => item.active === true));
    assert.ok(observed.every((item) => item.activeToken));
    assert.deepEqual(observed.map((item) => item.cursor), [4096, 4096, 8192]);
    const complete = progressStream.getReadProgress('ctm-progress');
    assert.equal(complete.active, false);
    assert.equal(complete.recent, true);
    assert.equal(complete.chunksProcessed, 2);
    assert.equal(complete.entriesProcessed, 3);
    assert.equal(complete.cursor, 8192);
    assert.equal(complete.file, 'progress.jsonl');
    assert.equal(complete.agentSessionId, 'agent-progress');
    assert.equal(complete.ctmSessionId, 'ctm-progress');

    nowMs += 51;
    assert.equal(progressStream.getReadProgress('ctm-progress').recent, false);
    assert.equal(progressStream.clearReadProgress('ctm-progress'), true);
    assert.equal(progressStream.getReadProgress('ctm-progress'), null);

    progressStream._state.set('agent-progress', st);
    progressStream._ctmToAgent.set('ctm-progress', 'agent-progress');
    assert.equal(await progressStream.requestDiagnosticRead('ctm-progress'), true);
    progressStream.removeSession('agent-progress');
    assert.equal(progressStream.getReadProgress('agent-progress'), null);
  });

  it('does not retain reader diagnostics unless explicitly enabled', async () => {
    const disabled = new SessionStream({ sessions: new Map() });
    assert.equal(disabled.getReadProgress('missing'), null);
    assert.equal(disabled.clearReadProgress('missing'), false);
    assert.equal(await disabled.requestDiagnosticRead('missing'), false);
    assert.equal(disabled._readProgress, null);
  });

  describe('event processing', () => {
    it('emits user events', (t, done) => {
      const file = path.join(tmpDir, 'stream-events-1.jsonl');
      stream.linkSession('ctm-1', 'agent-1', file);

      stream.on('event', (evt) => {
        assert.equal(evt.type, 'user');
        assert.equal(evt.sessionId, 'agent-1');
        assert.equal(evt.ctmSessionId, 'ctm-1');
        assert.ok(evt.data.text.includes('Hello'));
        done();
      });

      writeJsonl(file, [makeJsonlLine('user', { text: 'Hello' })]).then(() => {
        stream._readAndProcess('agent-1', file);
      });
    });

    it('emits assistant events', (t, done) => {
      const file = path.join(tmpDir, 'stream-events-2.jsonl');
      stream.linkSession('ctm-2', 'agent-2', file);

      stream.on('event', (evt) => {
        if (evt.type === 'assistant') {
          assert.ok(evt.data.text.includes('Response'));
          assert.equal(evt.data.model, 'claude-sonnet-4-20250514');
          done();
        }
      });

      writeJsonl(file, [
        makeJsonlLine('user', { text: 'Question' }),
        makeJsonlLine('assistant', { text: 'Response' }),
      ]).then(() => {
        stream._readAndProcess('agent-2', file);
      });
    });

    it('emits tool_result events', (t, done) => {
      const file = path.join(tmpDir, 'stream-events-3.jsonl');
      stream.linkSession('ctm-3', 'agent-3', file);

      stream.on('event', (evt) => {
        if (evt.type === 'tool_result') {
          assert.ok(evt.data.text.includes('Tool output'));
          done();
        }
      });

      writeJsonl(file, [
        makeJsonlLine('user', { text: 'Run tool' }),
        makeJsonlLine('tool_result', { text: 'Tool output' }),
      ]).then(() => {
        stream._readAndProcess('agent-3', file);
      });
    });

    it('pairs real Claude tool_use and tool_result blocks by call id', async () => {
      const file = path.join(tmpDir, 'stream-claude-tool-pair.jsonl');
      const events = [];
      stream.linkSession('ctm-claude-tools', 'agent-claude-tools', file);
      stream.on('event', (event) => events.push(event));
      await writeJsonl(file, [
        makeJsonlLine('assistant', {
          parentUuid: 'turn-tools',
          content: [{ type: 'tool_use', id: 'tool-call-1', name: 'Read', input: { file_path: 'package.json' } }],
        }),
        makeJsonlLine('user', {
          content: [{ type: 'tool_result', tool_use_id: 'tool-call-1', content: 'package metadata', is_error: false }],
        }),
      ]);
      await stream._readAndProcess('agent-claude-tools', file);
      const started = events.find((event) => event.type === 'tool_use');
      const completed = events.find((event) => event.type === 'tool_result');
      assert.equal(started.toolCallId, 'tool-call-1');
      assert.equal(started.data.toolName, 'Read');
      assert.equal(completed.toolCallId, 'tool-call-1');
      assert.equal(completed.data.toolName, 'Read');
    });

    it('pairs real Codex rollout calls and outputs by call id', async () => {
      const file = path.join(tmpDir, 'stream-codex-tool-pair.jsonl');
      const events = [];
      const agentId = '5e55a136-5e55-70f4-8c87-83a24e011b9f';
      stream.linkSession('ctm-codex-tools', agentId, file);
      stream.on('event', (event) => events.push(event));
      await writeJsonl(file, [
        JSON.stringify({ timestamp: '2026-07-14T10:00:00Z', type: 'response_item', payload: {
          type: 'function_call', name: 'exec_command', call_id: 'codex-call-1', arguments: '{"command":"npm test"}',
        } }),
        JSON.stringify({ timestamp: '2026-07-14T10:00:01Z', type: 'response_item', payload: {
          type: 'function_call_output', call_id: 'codex-call-1', output: '{"output":"tests passed","metadata":{"exit_code":0}}',
        } }),
      ]);
      await stream._readAndProcess(agentId, file);
      const started = events.find((event) => event.type === 'tool_use');
      const completed = events.find((event) => event.type === 'tool_result');
      assert.equal(started.toolCallId, 'codex-call-1');
      assert.equal(started.data.toolName, 'Shell');
      assert.equal(completed.toolCallId, 'codex-call-1');
      assert.equal(completed.data.toolName, 'Shell');
    });

    it('processes Codex rollout user and assistant entries', async () => {
      const file = path.join(tmpDir, 'stream-codex.jsonl');
      const agentId = '5e55a136-5e55-70f4-8c87-83a24e011b9f';
      stream.linkSession('ctm-codex', agentId, file);

      await writeJsonl(file, [
        JSON.stringify({
          timestamp: '2026-04-28T13:54:17.100Z',
          type: 'session_meta',
          payload: { id: agentId, cwd: '/repo', originator: 'codex-tui' },
        }),
        JSON.stringify({
          timestamp: '2026-04-28T13:54:18.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: 'Fix the Codex conversation pane' },
        }),
        JSON.stringify({
          timestamp: '2026-04-28T13:54:19.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Tracing the provider-neutral transcript link.' }],
          },
        }),
      ]);

      await stream._readAndProcess(agentId, file);
      const events = stream.getRecentEvents(agentId);
      assert.equal(events.length, 2);
      assert.equal(events[0].type, 'user');
      assert.equal(events[0].ctmSessionId, 'ctm-codex');
      assert.match(events[0].data.text, /Codex conversation/);
      assert.equal(events[1].type, 'assistant');
      assert.match(events[1].data.text, /provider-neutral/);

      const summary = stream.getSummary(agentId, 3);
      assert.ok(summary);
      assert.match(summary.lastPrompt, /Codex conversation pane/);
    });

    it('emits Codex task_complete as a live lifecycle event without replacing assistant status anchor', async () => {
      const file = path.join(tmpDir, 'stream-codex-task-complete.jsonl');
      const agentId = '5e55a136-5e55-70f4-8c87-83a24e011b9f';
      const events = [];
      stream.linkSession('ctm-codex-complete', agentId, file);
      stream.on('event', (evt) => events.push(evt));

      await writeJsonl(file, [
        JSON.stringify({
          timestamp: new Date(Date.now() - 60000).toISOString(),
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'The terminal answer should remain recoverable.' }],
          },
        }),
        JSON.stringify({
          timestamp: new Date(Date.now() - 59000).toISOString(),
          type: 'event_msg',
          payload: {
            type: 'task_complete',
            turn_id: 'turn-1',
            last_agent_message: 'The terminal answer should remain recoverable.',
            duration_ms: 1234,
          },
        }),
      ]);

      await stream._readAndProcess(agentId, file);
      const complete = events.find((evt) => evt.type === 'turn_complete');
      assert.ok(complete);
      assert.equal(complete.source, 'codex-jsonl');
      assert.equal(complete.ctmSessionId, 'ctm-codex-complete');
      assert.equal(complete.data.turnId, 'turn-1');
      assert.match(complete.data.text, /remain recoverable/);

      const ring = stream.getRecentEvents(agentId);
      assert.equal(ring[ring.length - 1].type, 'assistant');
      assert.equal(ring.filter((evt) => evt.type === 'assistant').length, 1);
    });

    it('stores Codex task_complete final text as an assistant fallback when response_item is absent', async () => {
      const file = path.join(tmpDir, 'stream-codex-task-complete-only.jsonl');
      const agentId = '5e55a136-5e55-70f4-8c87-83a24e011b9f';
      const events = [];
      stream.linkSession('ctm-codex-complete-only', agentId, file);
      stream.on('event', (evt) => events.push(evt));

      await writeJsonl(file, [
        JSON.stringify({
          timestamp: '2026-05-17T03:39:50.161Z',
          type: 'event_msg',
          payload: {
            type: 'task_complete',
            turn_id: 'turn-final',
            last_agent_message: 'Fixed the final summary import path.',
            duration_ms: 4321,
          },
        }),
      ]);

      await stream._readAndProcess(agentId, file);
      const ring = stream.getRecentEvents(agentId);
      assert.equal(ring.length, 1);
      assert.equal(ring[0].type, 'assistant');
      assert.equal(ring[0].data.finalSource, 'task_complete');
      assert.match(ring[0].data.text, /final summary/);
      assert.ok(events.some((evt) => evt.type === 'turn_complete'));

      const summary = stream.getSummary(agentId, 3);
      assert.ok(summary.recentTurns.some((turn) => turn.role === 'assistant' && /final summary/.test(turn.text)));
    });

    it('deduplicates Codex user echoes from event_msg and response_item', async () => {
      const file = path.join(tmpDir, 'stream-codex-dedup.jsonl');
      const agentId = '5e55a136-5e55-70f4-8c87-83a24e011b9f';
      stream.linkSession('ctm-codex-dedup', agentId, file);

      await writeJsonl(file, [
        JSON.stringify({
          timestamp: '2026-04-28T13:54:18.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: 'Fix the Codex conversation pane' },
        }),
        JSON.stringify({
          timestamp: '2026-04-28T13:54:18.100Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Fix the Codex conversation pane' }],
          },
        }),
      ]);

      await stream._readAndProcess(agentId, file);
      const userEvents = stream.getRecentEvents(agentId).filter(e => e.type === 'user');
      assert.equal(userEvents.length, 1);
      assert.match(userEvents[0].data.text, /Codex conversation pane/);
    });

    // Conversation-view: the control record is emitted as a
    // non-human user event (it is context the model saw); what must never happen
    // is it becoming the session's LATEST PROMPT.
    it('emits Codex turn_aborted records as non-human rows, never as the latest prompt', async () => {
      const file = path.join(tmpDir, 'stream-codex-turn-aborted.jsonl');
      const agentId = '5e55660c-5e55-7e8e-857f-5e4d082d4f0f';
      stream.linkSession('ctm-codex-aborted', agentId, file);

      await writeJsonl(file, [
        JSON.stringify({
          timestamp: '2026-05-18T19:32:42.276Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{
              type: 'input_text',
              text: '<turn_aborted>\nThe user interrupted the previous turn on purpose.\n</turn_aborted>',
            }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-05-18T19:32:42.280Z',
          type: 'event_msg',
          payload: {
            type: 'turn_aborted',
            turn_id: '5e55660c-5e55-7e8e-857f-5e4d082d4f0f',
            reason: 'interrupted',
          },
        }),
        JSON.stringify({
          timestamp: '2026-05-18T19:42:40.634Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Continue with the real design' }],
          },
        }),
      ]);

      await stream._readAndProcess(agentId, file);
      const userEvents = stream.getRecentEvents(agentId).filter(e => e.type === 'user');
      assert.equal(userEvents.length, 2, 'the control record is kept as context');
      assert.match(userEvents[0].data.text, /turn_aborted/);
      assert.match(userEvents[1].data.text, /real design/);

      const summary = stream.getSummary(agentId, 3);
      assert.match(summary.latestPrompt.text, /real design/);
      assert.doesNotMatch(summary.latestPrompt.text, /turn_aborted|interrupted/i);
    });

    it('drains a large restored Codex rollout on initial link', async () => {
      const file = path.join(tmpDir, 'stream-codex-large-rollout.jsonl');
      const agentId = '5e5537c3-5e55-76d4-8fcc-61685021e20e';
      const finalTs = '2026-04-28T19:21:02.381Z';
      const lines = [];
      for (let i = 0; i < 1500; i++) {
        lines.push(JSON.stringify({
          timestamp: '2026-04-28T13:54:17.100Z',
          type: 'session_meta',
          payload: { id: agentId, cwd: '/repo', originator: 'codex-tui', filler: 'x'.repeat(1000) },
        }));
      }
      lines.push(JSON.stringify({
        timestamp: finalTs,
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Latest restored rollout event.' }],
        },
      }));
      await writeJsonl(file, lines);

      stream.linkSession('ctm-codex-large', agentId, file);
      const events = await waitFor(() => {
        const recent = stream.getRecentEvents(agentId);
        return recent.length ? recent : null;
      }, { intervalMs: 20, label: 'restored rollout event' });
      assert.equal(events.length, 1);
      assert.equal(events[0].type, 'assistant');
      assert.match(events[0].data.text, /Latest restored/);

      const [status] = stream.getAllStatuses().filter(s => s.sessionId === agentId);
      assert.equal(status.eventCount, 1);
      assert.equal(status.lastActivity, new Date(finalTs).getTime());
    });

    it('captures ScheduleWakeup as a scheduled wake', async () => {
      const file = path.join(tmpDir, 'stream-sched-wake.jsonl');
      stream.linkSession('ctm-sw', 'agent-sw', file);
      await writeJsonl(file, [
        makeJsonlLine('assistant', { content: [
          { type: 'text', text: 'looping' },
          { type: 'tool_use', name: 'ScheduleWakeup', input: { delaySeconds: 1500, reason: 'scheduled check' } },
        ]}),
      ]);
      await stream._readAndProcess('agent-sw', file);
      const sw = stream.getScheduledWake('agent-sw');
      assert.ok(sw, 'expected a scheduled wake');
      assert.equal(sw.reason, 'scheduled check');
      assert.equal(sw.at - sw.rowAt, 1500 * 1000);
    });
  });

  describe('deduplication', () => {
    it('replaces assistant events with same parentUuid', async () => {
      const file = path.join(tmpDir, 'stream-dedup.jsonl');
      stream.linkSession('ctm-d', 'agent-d', file);

      const parentId = 'parent-dedup-1';
      await writeJsonl(file, [
        makeJsonlLine('user', { text: 'Q' }),
        makeJsonlLine('assistant', { text: 'partial response', parentUuid: parentId }),
        makeJsonlLine('assistant', { text: 'full response here', parentUuid: parentId }),
      ]);

      await stream._readAndProcess('agent-d', file);
      const events = stream.getRecentEvents('agent-d');
      const assistantEvents = events.filter(e => e.type === 'assistant');
      assert.equal(assistantEvents.length, 1);
      assert.ok(assistantEvents[0].data.text.includes('full response'));
    });
  });

  describe('ring buffer', () => {
    it('evicts oldest events when over ringSize', async () => {
      const file = path.join(tmpDir, 'stream-ring.jsonl');
      stream.linkSession('ctm-r', 'agent-r', file);

      // Ring size is 10, write 15 events
      const lines = [];
      for (let i = 0; i < 15; i++) {
        lines.push(makeJsonlLine('user', { text: `msg-${i}`, uuid: `uuid-${i}` }));
      }
      await writeJsonl(file, lines);
      await stream._readAndProcess('agent-r', file);

      const events = stream.getRecentEvents('agent-r');
      assert.equal(events.length, 10);
      assert.ok(events[0].data.text.includes('msg-5')); // Oldest should be msg-5
      assert.ok(events[9].data.text.includes('msg-14')); // Newest should be msg-14
    });
  });

  describe('getSummary', () => {
    it('returns summary and lastPrompt from ring buffer', async () => {
      const file = path.join(tmpDir, 'stream-summary.jsonl');
      stream.linkSession('ctm-s', 'agent-s', file);

      await writeJsonl(file, [
        makeJsonlLine('user', { text: 'First question' }),
        makeJsonlLine('assistant', { text: 'First answer', parentUuid: 'p1' }),
        makeJsonlLine('user', { text: 'Second question' }),
        makeJsonlLine('assistant', { text: 'Second answer', parentUuid: 'p2' }),
        makeJsonlLine('user', { text: 'Third question' }),
      ]);
      await stream._readAndProcess('agent-s', file);

      const summary = stream.getSummary('agent-s', 3);
      assert.ok(summary);
      assert.equal(summary.turnCount, 3);
      assert.ok(summary.lastPrompt.includes('Third question'));
      assert.deepEqual(summary.recentTurns.map(turn => turn.text), [
        'Second question',
        'Second answer',
        'Third question',
      ]);
      assert.equal(summary.summary, null); // No LLM summary yet
    });

    it('returns null for unknown session', () => {
      assert.equal(stream.getSummary('nonexistent'), null);
    });

    it('displayPrompt skips ack-only prompts and surfaces a content-rich one', async () => {
      const stream2 = new SessionStream({ ringSize: 50 });
      const file = path.join(tmpDir, 'stream-ack-skip.jsonl');
      stream2.linkSession('ctm-ack', 'agent-ack', file);
      // Sequence: a real prompt, then several useless acknowledgments. The
      // tooltip should pick the real prompt, not "/example:mode yes, go ahead".
      await writeJsonl(file, [
        makeJsonlLine('user', { text: 'Why does the auto-approver miss prompts when the cursor is parked high in the viewport?' }),
        makeJsonlLine('assistant', { text: 'Investigating...', parentUuid: 'p1' }),
        makeJsonlLine('user', { text: 'go ahead' }),
        makeJsonlLine('user', { text: '/example:mode yes, go ahead' }),
        makeJsonlLine('user', { text: 'ok' }),
      ]);
      await stream2._readAndProcess('agent-ack', file);
      const summary = stream2.getSummary('agent-ack', 3);
      assert.ok(summary);
      // lastPrompt is still the latest (back-compat for callers wanting raw)
      assert.ok(/ok|go ahead|yes/i.test(summary.lastPrompt), `lastPrompt should be the latest, got: ${summary.lastPrompt}`);
      // displayPrompt should be the real question, not the ack
      assert.ok(summary.displayPrompt, 'displayPrompt should not be null');
      assert.ok(/auto-approver/i.test(summary.displayPrompt),
        `displayPrompt should pick the content-rich prompt, got: ${summary.displayPrompt}`);
    });

    it('_isContentRich filters bare acks and skill-prefixed acks', () => {
      const s = new SessionStream({});
      // Acks → false
      for (const ack of ['yes', 'ok', 'go ahead', 'continue', 'do it', 'thanks',
        'merge', 'commit', 'push', 'proceed', 'YES.', 'sounds good',
        '/example:mode yes, go ahead', '/tl-commit to main', '/cmd ok',
        '/skill continue', '$example-mode yes, go ahead', '$tl-commit to main']) {
        assert.equal(s._isContentRich(ack), false, `expected ack to be filtered: ${ack}`);
      }
      // Real intent → true
      for (const real of [
        'Fix the auto-approver gate-miss bug',
        'why does the validator reject when cursor is high',
        'add a regression test for the cursor scenario',
        '/example:mode take a look at the session summary tooltip',
        '$example-mode take a look at the session summary tooltip',
      ]) {
        assert.equal(s._isContentRich(real), true, `expected content-rich: ${real}`);
      }
    });

    it('_pickContentRichPrompt walks back to find the most recent rich prompt', () => {
      const s = new SessionStream({});
      const cache = [
        'Investigate the validator gate-miss bug in production',
        'go ahead',
        '/example:mode yes, go ahead',
        'ok',
      ];
      const picked = s._pickContentRichPrompt(cache);
      assert.ok(picked);
      assert.match(picked, /validator gate-miss/);
    });

    it('keeps full prompt evidence and labels prompt fallback intent', async () => {
      const file = path.join(tmpDir, 'stream-long-prompt.jsonl');
      const longPrompt = 'Investigate the active session tooltip fallback. ' + 'The summary must preserve intent detail. '.repeat(30);
      const stream2 = new SessionStream({ ringSize: 20 });
      stream2.linkSession('ctm-long', 'agent-long', file);

      await writeJsonl(file, [
        makeJsonlLine('user', { text: longPrompt }),
        makeJsonlLine('assistant', { text: 'I found the tooltip is cutting prompt evidence too early.', parentUuid: 'p-long' }),
      ]);
      await stream2._readAndProcess('agent-long', file);

      const summary = stream2.getSummary('agent-long', 3);
      assert.ok(summary);
      assert.equal(summary.summary, null);
      assert.equal(summary.intent.source, 'prompt-fallback');
      assert.equal(summary.intent.confidence, 'medium');
      assert.ok(summary.displayPrompt.length > 300, 'displayPrompt should not be capped at the old 200/300 char limits');
      assert.ok(summary.intent.fullPrompt.includes('preserve intent detail'));
    });

    it('rejects raw-prompt summaries before they outrank prompt fallback', async () => {
      const file = path.join(tmpDir, 'stream-bad-summary.jsonl');
      const stream2 = new SessionStream({ ringSize: 20 });
      stream2.linkSession('ctm-bad-summary', 'agent-bad-summary', file);

      await writeJsonl(file, [
        makeJsonlLine('user', { text: 'Why do the resume controls behave oddly across long sessions?' }),
      ]);
      await stream2._readAndProcess('agent-bad-summary', file);
      const st = stream2._state.get('agent-bad-summary');
      st.cachedSummary = {
        text: '$example-mode continue with the remaining example steps please',
        model: 'ollama:test',
        timestamp: Date.now(),
      };

      const summary = stream2.getSummary('agent-bad-summary', 3);
      assert.ok(summary);
      assert.equal(summary.summary, null);
      assert.equal(summary.intent.source, 'prompt-fallback');
      assert.match(summary.intent.text, /resume controls/);
    });

    it('demotes stale AI summaries behind the latest content-rich prompt', async () => {
      const file = path.join(tmpDir, 'stream-stale-ai-summary.jsonl');
      const stream2 = new SessionStream({ ringSize: 20 });
      stream2.linkSession('ctm-stale-summary', 'agent-stale-summary', file);

      await writeJsonl(file, [
        makeJsonlLine('user', {
          text: 'Review ExampleMail template handling in the v2 email send path.',
          timestamp: '2026-05-01T10:00:00.000Z',
        }),
      ]);
      await stream2._readAndProcess('agent-stale-summary', file);
      const st = stream2._state.get('agent-stale-summary');
      const firstSnapshot = stream2._promptCacheSnapshot(st);
      st.cachedSummary = {
        text: 'Reviewing ExampleMail template handling in v2 email send path',
        model: 'mock:fast',
        timestamp: Date.parse('2026-05-01T10:00:02.000Z'),
        promptTimestamp: firstSnapshot.latestTimestamp,
        promptCount: firstSnapshot.promptCount,
        promptHash: firstSnapshot.promptHash,
      };

      await appendJsonl(file, [
        makeJsonlLine('user', {
          text: 'Now fix the session tooltip so current tasks refresh after new prompts.',
          timestamp: '2026-05-01T10:01:00.000Z',
          uuid: 'stale-user-2',
        }),
      ]);
      await stream2._readAndProcess('agent-stale-summary', file);

      const summary = stream2.getSummary('agent-stale-summary', 3);
      assert.equal(summary.currentTask.source, 'latest-prompt');
      assert.equal(summary.currentTask.freshness, 'updating');
      assert.match(summary.currentTask.text, /session tooltip/);
      assert.equal(summary.intent.source, 'latest-prompt');
      assert.equal(summary.aiSummary.status, 'updating');
      assert.match(summary.aiSummary.text, /ExampleMail/);
      stream2.stop();
    });

    it('keeps fresh AI summaries primary when they cover the current prompt cache', async () => {
      const file = path.join(tmpDir, 'stream-fresh-ai-summary.jsonl');
      const stream2 = new SessionStream({ ringSize: 20 });
      stream2.linkSession('ctm-fresh-summary', 'agent-fresh-summary', file);

      await writeJsonl(file, [
        makeJsonlLine('user', { text: 'Fix active-session tooltip summary freshness after prompt changes.' }),
      ]);
      await stream2._readAndProcess('agent-fresh-summary', file);
      const st = stream2._state.get('agent-fresh-summary');
      const snapshot = stream2._promptCacheSnapshot(st);
      st.cachedSummary = {
        text: 'Fixing active-session tooltip summary freshness',
        model: 'mock:fast',
        timestamp: Date.now(),
        promptTimestamp: snapshot.latestTimestamp,
        promptCount: snapshot.promptCount,
        promptHash: snapshot.promptHash,
      };

      const summary = stream2.getSummary('agent-fresh-summary', 3);
      assert.equal(summary.currentTask.source, 'ai-summary');
      assert.equal(summary.currentTask.freshness, 'fresh');
      assert.equal(summary.intent.source, 'ai-summary');
      assert.equal(summary.aiSummary.status, 'fresh');
      assert.match(summary.currentTask.text, /tooltip summary freshness/);
      stream2.stop();
    });

    it('summarizes progress from assistant events after the user intent', async () => {
      const file = path.join(tmpDir, 'stream-progress.jsonl');
      const stream2 = new SessionStream({ ringSize: 50 });
      stream2.linkSession('ctm-progress', 'agent-progress', file);

      await writeJsonl(file, [
        makeJsonlLine('user', { text: 'The example widget panel loses its heading after a resize.' }),
        makeJsonlLine('assistant', { text: 'The example widget panel confirmed the heading came from an empty cache entry.', parentUuid: 'p-progress-1' }),
        makeJsonlLine('assistant', { text: 'I added regressions for the empty cache entry and the double resize.', parentUuid: 'p-progress-2' }),
        makeJsonlLine('assistant', { text: 'I am running the focused example tests now.', parentUuid: 'p-progress-3' }),
      ]);
      await stream2._readAndProcess('agent-progress', file);

      const summary = stream2.getSummary('agent-progress', 3);
      assert.ok(summary.progress);
      assert.equal(summary.progress.source, 'assistant-events');
      assert.equal(summary.progress.phase, 'verifying');
      assert.ok(summary.progress.bullets.some(b => /empty cache entry/i.test(b)));
      assert.ok(summary.progress.bullets.some(b => /regressions/i.test(b)));
      assert.match(summary.progress.summary, /focused example tests/i);
    });

    it('skips operational setup chatter when building progress bullets', async () => {
      const file = path.join(tmpDir, 'stream-progress-operational.jsonl');
      const stream2 = new SessionStream({ ringSize: 50 });
      stream2.linkSession('ctm-progress-operational', 'agent-progress-operational', file);

      await writeJsonl(file, [
        makeJsonlLine('user', { text: 'Improve the active session tooltip so it explains intent and progress.' }),
        makeJsonlLine('assistant', { text: 'I\u2019ll use the example probe harness to verify the current widget layout on an isolated copy.', parentUuid: 'p-operational-0' }),
        makeJsonlLine('assistant', { text: 'The dev server reports no free port, so I will skip the sweep and let it fail visibly.', parentUuid: 'p-operational-1' }),
        makeJsonlLine('assistant', { text: 'The dev copy loaded the example fixtures, which lets me inspect long-running renders. I am going to sample the layout endpoint next.', parentUuid: 'p-operational-2' }),
        makeJsonlLine('assistant', { text: 'I implemented structured summary sections that separate the recorded intent from progress toward it.', parentUuid: 'p-operational-3' }),
      ]);
      await stream2._readAndProcess('agent-progress-operational', file);

      const summary = stream2.getSummary('agent-progress-operational', 3);
      assert.ok(summary.progress);
      assert.deepEqual(summary.progress.bullets, [
        'I implemented structured summary sections that separate the recorded intent from progress toward it.',
      ]);
      assert.equal(summary.progress.next, null);
      assert.match(summary.progress.summary, /structured summary/);
    });

    it('preserves lastPrompt through tool_result churn', async () => {
      const smallStream = new SessionStream({ ringSize: 5 });
      const file = path.join(tmpDir, 'stream-churn.jsonl');
      smallStream.linkSession('ctm-churn', 'agent-churn', file);

      // Write a real user text prompt, then flood with tool_result-only messages
      const lines = [makeJsonlLine('user', { text: 'fix the login bug' })];
      for (let i = 0; i < 20; i++) {
        // tool_result user messages have no text blocks
        lines.push(JSON.stringify({
          type: 'user', timestamp: new Date().toISOString(),
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: 'ok' }] },
        }));
      }
      await writeJsonl(file, lines);
      await smallStream._readAndProcess('agent-churn', file);

      const summary = smallStream.getSummary('agent-churn', 3);
      assert.ok(summary);
      // The real prompt should survive even though the ring buffer has been churned
      assert.ok(summary.lastPrompt, 'lastPrompt should not be null after tool_result churn');
      assert.ok(summary.lastPrompt.includes('fix the login bug'), `Expected prompt text, got: ${summary.lastPrompt}`);
    });
  });

  describe('getSummary two-layer merge', () => {
    it('supplements ring buffer with DB data when ring is insufficient', async () => {
      const mockDb = {
        getSessionRowMetadata: (id) => {
          if (id === 'agent-merge') {
            return {
              messages_len: 3,
              messages: '[]',
              _fixtureMessages: [
                { role: 'user', text: 'DB turn 1', timestamp: '2026-01-01T00:00:00Z' },
                { role: 'assistant', text: 'DB reply 1', timestamp: '2026-01-01T00:00:01Z' },
                { role: 'user', text: 'DB turn 2', timestamp: '2026-01-01T00:00:02Z' },
              ],
              first_message: 'DB turn 1',
            };
          }
          return undefined;
        },
        getSessionMessagesPage: () => ({
          messages: [
            { role: 'user', text: 'DB turn 1', timestamp: '2026-01-01T00:00:00Z' },
            { role: 'assistant', text: 'DB reply 1', timestamp: '2026-01-01T00:00:01Z' },
            { role: 'user', text: 'DB turn 2', timestamp: '2026-01-01T00:00:02Z' },
          ],
          total: 3,
        }),
      };
      const dbStream = new SessionStream({
        jsonlWatcher: null, sessions: mockSessions, ringSize: 10, dbModule: mockDb,
        summaryPageLoader: async (id, options) => mockDb.getSessionMessagesPage(id, options),
      });
      const file = path.join(tmpDir, 'stream-merge.jsonl');
      dbStream.linkSession('ctm-merge', 'agent-merge', file);

      // Ring buffer has only 1 turn
      await writeJsonl(file, [makeJsonlLine('user', { text: 'Ring turn' })]);
      await dbStream._readAndProcess('agent-merge', file);

      dbStream.getSummary('agent-merge', 5);
      await dbStream._awaitDbSummaryPage('agent-merge');
      const summary = dbStream.getSummary('agent-merge', 5);
      assert.ok(summary);
      assert.ok(summary.turnCount > 1, `Expected merged turns > 1, got ${summary.turnCount}`);
      assert.ok(summary.lastPrompt.includes('Ring turn'));
      assert.ok(summary.recentTurns.some(turn => turn.text.includes('DB reply 1')));
      assert.ok(summary.recentTurns.some(turn => turn.text.includes('Ring turn')));
    });

    it('giant-session summary uses a BOUNDED off-thread page, never the full materialize', async () => {
      // 1000 durable messages, blob-free meta row (the production shape). The summary needs only
      // the last few turns, so it must read a bounded window via getSessionMessagesPage and MUST
      // NOT call getSessionMessagesArray (the full materialize that froze the loop).
      const big = [];
      for (let i = 0; i < 1000; i++) {
        big.push({
          role: i % 2 === 0 ? 'user' : 'assistant',
          text: (i % 2 === 0 ? 'q' : 'a') + i,
          timestamp: new Date(Date.parse('2026-01-01T00:00:00Z') + i * 1000).toISOString(),
        });
      }
      let arrayCalls = 0; const pageLimits = [];
      const mockDb = {
        getSessionRowConversation: () => undefined,
        getSessionRowMetadata: (id) => (id === 'agent-big'
          ? { ctm_session_id: 'agent-big', messages_len: big.length, imported_at: '2026-01-01T01:00:00Z' }
          : undefined),
        loadRecentMessages: (id, { limit = 200 } = {}) => {
          pageLimits.push(limit);
          if (id !== 'agent-big') return { messages: [], total: 0 };
          const start = Math.max(0, big.length - limit);
          return { messages: big.slice(start), total: big.length, has_more: start > 0, next_offset: limit };
        },
        getSessionMessagesPage: () => { throw new Error('main-thread COUNT page must not run'); },
        getSessionMessagesArray: () => { arrayCalls++; throw new Error('full materialize must not run for a summary'); },
      };
      const dbStream = new SessionStream({
        jsonlWatcher: null, sessions: mockSessions, ringSize: 10, dbModule: mockDb,
        summaryPageLoader: async (id, options) => mockDb.loadRecentMessages(id, options),
      });
      dbStream.linkSession('ctm-big', 'agent-big', null); // empty ring → durable turns load
      dbStream.getSummary('agent-big', 3);
      await dbStream._awaitDbSummaryPage('agent-big');
      const summary = dbStream.getSummary('agent-big', 3);
      assert.ok(summary, 'summary built');
      assert.equal(arrayCalls, 0, 'getSessionMessagesArray (full materialize) never called');
      assert.ok(pageLimits.length > 0, 'bounded getSessionMessagesPage was used');
      assert.ok(pageLimits.every(l => l > 0 && l <= 1000), 'bounded limit, not the whole array');
      assert.ok(summary.recentTurns.some(t => t.text === 'a999'), 'newest assistant turn present');
      assert.ok(summary.recentTurns.some(t => t.text === 'q998'), 'newest user turn present');
    });

    it('summary does not perform a full read when the bounded row page is empty', () => {
      const mockDb = {
        getSessionRowConversation: () => undefined,
        getSessionRowMetadata: (id) => (id === 'agent-legacy'
          ? { ctm_session_id: 'agent-legacy', messages_len: 2, messages: '[]' }
          : undefined),
        getSessionMessagesPage: () => ({ messages: [], total: 0 }),
      };
      const dbStream = new SessionStream({ jsonlWatcher: null, sessions: mockSessions, ringSize: 10, dbModule: mockDb });
      dbStream.linkSession('ctm-legacy', 'agent-legacy', null);
      const summary = dbStream.getSummary('agent-legacy', 3);
      assert.ok(summary);
      assert.deepEqual(summary.recentTurns, []);
    });

    it('falls back to first_message when ring and messages are empty', async () => {
      const mockDb = {
        getSessionRowMetadata: (id) => {
          if (id === 'agent-firstmsg') {
            return { messages: '[]', first_message: 'Hello from first_message' };
          }
          return undefined;
        },
      };
      const dbStream = new SessionStream({ jsonlWatcher: null, sessions: mockSessions, ringSize: 10, dbModule: mockDb });
      dbStream.linkSession('ctm-firstmsg', 'agent-firstmsg', null);

      const summary = dbStream.getSummary('agent-firstmsg', 3);
      assert.ok(summary);
      assert.ok(summary.lastPrompt.includes('Hello from first_message'));
    });

    it('uses durable conversation prompts when the hot prompt cache is stale', async () => {
      const oldTs = Date.parse('2026-05-10T10:00:00.000Z');
      const newTs = Date.parse('2026-05-10T10:05:00.000Z');
      const mockDb = {
        getSessionConversationSourceIds: () => ['agent-db-fresh'],
        getSessionRowMetadata: (id) => {
          if (id !== 'agent-db-fresh') return undefined;
          return {
            messages_len: 3,
            messages: '[]',
            _fixtureMessages: [
              { role: 'user', text: 'Fix the old tooltip summary.', timestamp: new Date(oldTs).toISOString() },
              { role: 'assistant', text: 'I found the stale cache path.', timestamp: new Date(oldTs + 30_000).toISOString() },
              { role: 'user', text: 'Update the Overview page summary architecture now.', timestamp: new Date(newTs).toISOString() },
            ],
            first_message: 'Fix the old tooltip summary.',
          };
        },
        getSessionMessagesPage: () => ({
          messages: [
            { role: 'user', text: 'Fix the old tooltip summary.', timestamp: new Date(oldTs).toISOString() },
            { role: 'assistant', text: 'I found the stale cache path.', timestamp: new Date(oldTs + 30_000).toISOString() },
            { role: 'user', text: 'Update the Overview page summary architecture now.', timestamp: new Date(newTs).toISOString() },
          ],
          total: 3,
        }),
      };
      const dbStream = new SessionStream({
        jsonlWatcher: null, sessions: mockSessions, ringSize: 10, dbModule: mockDb,
        summaryPageLoader: async (id, options) => mockDb.getSessionMessagesPage(id, options),
      });
      dbStream.linkSession('ctm-db-fresh', 'agent-db-fresh', null);
      const st = dbStream._state.get('agent-db-fresh');
      st.userPromptCache = [{ text: 'Fix the old tooltip summary.', timestamp: oldTs }];
      st.cachedSummary = {
        text: 'Fixing old tooltip summary freshness',
        model: 'mock-summary',
        timestamp: oldTs + 60_000,
        promptTimestamp: oldTs,
        promptCount: 1,
      };

      dbStream.getSummary('agent-db-fresh', 3);
      await dbStream._awaitDbSummaryPage('agent-db-fresh');
      const summary = dbStream.getSummary('agent-db-fresh', 3);
      assert.ok(summary);
      assert.equal(summary.lastPrompt, 'Update the Overview page summary architecture now.');
      assert.equal(summary.currentTask.text, 'Update the Overview page summary architecture now.');
      assert.equal(summary.currentTask.source, 'latest-prompt');
      assert.equal(summary.aiSummary.status, 'stale');
      assert.ok(st.userPromptCache.some(entry => entry.text === 'Update the Overview page summary architecture now.'));
    });

    it('does not let stale last_user_content outrank hot stream prompts', async () => {
      const stalePrompt = 'What is this?\n\n[Image #1: "/tmp/old-image.jpg"]';
      const hotPrompt = 'Design image attachment review UX for Conversation and Review pages.';
      const staleTs = Date.parse('2026-05-17T05:29:59.000Z');
      const hotTs = Date.parse('2026-05-17T16:45:54.000Z');
      const importedTs = Date.parse('2026-05-17T17:00:00.000Z');
      const mockDb = {
        getSessionConversationSourceIds: () => ['agent-db-stale-preview'],
        getSessionRowMetadata: (id) => {
          if (id !== 'agent-db-stale-preview') return undefined;
          return {
            imported_at: new Date(importedTs).toISOString(),
            last_user_content: stalePrompt,
            messages: JSON.stringify([
              { role: 'user', text: stalePrompt, timestamp: new Date(staleTs).toISOString() },
              { role: 'assistant', text: 'It looks like an example photo.', timestamp: new Date(staleTs + 20_000).toISOString() },
            ]),
            first_message: stalePrompt,
          };
        },
      };
      const dbStream = new SessionStream({ jsonlWatcher: null, sessions: mockSessions, ringSize: 10, dbModule: mockDb });
      const file = path.join(tmpDir, 'stream-stale-preview-hot-tail.jsonl');
      dbStream.linkSession('ctm-db-stale-preview', 'agent-db-stale-preview', file);

      await writeJsonl(file, [
        makeJsonlLine('user', { text: hotPrompt, timestamp: new Date(hotTs).toISOString() }),
      ]);
      await dbStream._readAndProcess('agent-db-stale-preview', file);

      const st = dbStream._state.get('agent-db-stale-preview');
      const timer = dbStream._summaryTimers.get('agent-db-stale-preview');
      if (timer) {
        clearTimeout(timer);
        dbStream._summaryTimers.delete('agent-db-stale-preview');
      }
      st.cachedSummary = {
        text: 'Identify and describe the image content from the provided file path.',
        model: 'deepseek:deepseek-v4-pro',
        timestamp: importedTs,
        promptTimestamp: staleTs,
        promptCount: 1,
        promptHash: dbStream._promptCacheHash([stalePrompt]),
      };

      const summary = dbStream.getSummary('agent-db-stale-preview', 6);
      assert.ok(summary);
      assert.equal(summary.lastPrompt, hotPrompt);
      assert.equal(summary.latestPrompt.text, hotPrompt);
      assert.equal(summary.currentTask.text, hotPrompt);
      assert.equal(summary.currentTask.source, 'latest-prompt');
      assert.equal(summary.aiSummary.status, 'stale');
      assert.ok(summary.recentTurns.some(turn => turn.role === 'user' && turn.text === hotPrompt));
    });

    it('merges newer durable turns even when the hot ring already has enough turns', async () => {
      const mockDb = {
        getSessionConversationSourceIds: () => ['agent-db-newer-final'],
        getSessionRowMetadata: (id) => {
          if (id !== 'agent-db-newer-final') return undefined;
          return {
            imported_at: '2026-05-17T03:40:05.000Z',
            messages_len: 3,
            messages: '[]',
            _fixtureMessages: [
              { role: 'user', text: 'Investigate why the final summary is missing.', timestamp: '2026-05-17T03:35:00.000Z' },
              { role: 'assistant', text: 'I found that the hot ring can be stale.', timestamp: '2026-05-17T03:36:00.000Z' },
              { role: 'assistant', text: 'Fixed the final summary merge path.', timestamp: '2026-05-17T03:39:50.161Z' },
            ],
            first_message: 'Investigate why the final summary is missing.',
          };
        },
        getSessionMessagesPage: () => ({
          messages: [
            { role: 'user', text: 'Investigate why the final summary is missing.', timestamp: '2026-05-17T03:35:00.000Z' },
            { role: 'assistant', text: 'I found that the hot ring can be stale.', timestamp: '2026-05-17T03:36:00.000Z' },
            { role: 'assistant', text: 'Fixed the final summary merge path.', timestamp: '2026-05-17T03:39:50.161Z' },
          ],
          total: 3,
        }),
      };
      const dbStream = new SessionStream({
        jsonlWatcher: null, sessions: mockSessions, ringSize: 10, dbModule: mockDb,
        summaryPageLoader: async (id, options) => mockDb.getSessionMessagesPage(id, options),
      });
      const file = path.join(tmpDir, 'stream-newer-db-final.jsonl');
      dbStream.linkSession('ctm-db-newer-final', 'agent-db-newer-final', file);

      await writeJsonl(file, [
        makeJsonlLine('assistant', { text: 'Old assistant status anchor.', parentUuid: 'old-a', timestamp: '2026-05-17T03:30:00.000Z' }),
        makeJsonlLine('user', { text: 'Old prompt that filled the ring.', timestamp: '2026-05-17T03:31:00.000Z' }),
        makeJsonlLine('assistant', { text: 'Early progress only.', parentUuid: 'old-b', timestamp: '2026-05-17T03:32:00.000Z' }),
      ]);
      await dbStream._readAndProcess('agent-db-newer-final', file);

      dbStream.getSummary('agent-db-newer-final', 3);
      await dbStream._awaitDbSummaryPage('agent-db-newer-final');
      const summary = dbStream.getSummary('agent-db-newer-final', 3);
      assert.ok(summary);
      assert.ok(
        summary.recentTurns.some(turn => turn.role === 'assistant' && turn.text === 'Fixed the final summary merge path.'),
        `expected durable final in recentTurns: ${JSON.stringify(summary.recentTurns)}`
      );
      assert.equal(summary.recentTurns[summary.recentTurns.length - 1].text, 'Fixed the final summary merge path.');
    });

    it('uses last_user_content as the cheap durable prompt source', async () => {
      const oldTs = Date.parse('2026-05-10T10:00:00.000Z');
      const mockDb = {
        getSessionConversationSourceIds: () => ['agent-db-last-user'],
        getSessionRowMetadata: (id) => {
          if (id !== 'agent-db-last-user') return undefined;
          return {
            last_user_content: 'Refresh the Overview summary from durable conversation state.',
            first_message: 'Old overview task.',
            imported_at: '2026-05-10T10:07:00.000Z',
          };
        },
      };
      const dbStream = new SessionStream({ jsonlWatcher: null, sessions: mockSessions, ringSize: 10, dbModule: mockDb });
      dbStream.linkSession('ctm-db-last-user', 'agent-db-last-user', null);
      const st = dbStream._state.get('agent-db-last-user');
      st.userPromptCache = [{ text: 'Old overview task.', timestamp: oldTs }];

      const summary = dbStream.getSummary('agent-db-last-user', 3);
      assert.ok(summary);
      assert.equal(summary.lastPrompt, 'Refresh the Overview summary from durable conversation state.');
      assert.equal(summary.currentTask.text, 'Refresh the Overview summary from durable conversation state.');
      assert.ok(st.userPromptCache.some(entry => entry.text === 'Refresh the Overview summary from durable conversation state.'));
    });

    it('works without dbModule (ring buffer only)', async () => {
      const file = path.join(tmpDir, 'stream-nodb.jsonl');
      const noDbStream = new SessionStream({ jsonlWatcher: null, sessions: mockSessions, ringSize: 10 });
      noDbStream.linkSession('ctm-nodb', 'agent-nodb', file);

      await writeJsonl(file, [makeJsonlLine('user', { text: 'Only ring' })]);
      await noDbStream._readAndProcess('agent-nodb', file);

      const summary = noDbStream.getSummary('agent-nodb', 5);
      assert.ok(summary);
      assert.equal(summary.turnCount, 1);
      assert.ok(summary.lastPrompt.includes('Only ring'));
    });
  });

  describe('status', () => {
    it('returns running after PTY activity', async () => {
      const file = path.join(tmpDir, 'stream-status.jsonl');
      mockSessions.set('ctm-st', { _claudeSessionId: 'agent-st' });
      stream.linkSession('ctm-st', 'agent-st', file);

      stream.feedPtyActivity('ctm-st');
      assert.equal(stream.getStatus('agent-st'), 'running');
    });

    it('returns unknown for untracked session', () => {
      assert.equal(stream.getStatus('no-such-session'), 'unknown');
    });

    it('returns waiting after assistant with no tool_use and quiet >5s', async () => {
      const file = path.join(tmpDir, 'stream-status-waiting.jsonl');
      stream.linkSession('ctm-wait', 'agent-wait', file);

      await writeJsonl(file, [
        makeJsonlLine('user', { text: 'Do something' }),
        makeJsonlLine('assistant', { text: 'Here is my response', parentUuid: 'wait-p1' }),
      ]);
      await stream._readAndProcess('agent-wait', file);

      // Set last activity to >5s ago (past PTY_ACTIVE_WINDOW_MS) but <30s (not idle yet)
      const st = stream._state.get('agent-wait');
      st.lastActivity = Date.now() - 10000;
      st.lastPtyActivity = 0;
      st.lastJsonlActivity = Date.now() - 15000;

      assert.equal(stream.getStatus('agent-wait'), 'waiting');
    });

    it('returns idle after long inactivity', async () => {
      const file = path.join(tmpDir, 'stream-status-idle.jsonl');
      stream.linkSession('ctm-idle', 'agent-idle', file);

      // Manually set lastActivity to 60s ago
      const st = stream._state.get('agent-idle');
      st.lastActivity = Date.now() - 60000;
      st.lastPtyActivity = 0;
      st.lastJsonlActivity = 0;

      assert.equal(stream.getStatus('agent-idle'), 'idle');
    });

    it('does not mark historical JSONL replay as currently running', async (t) => {
      // Fake Date: the replayed entry's age and the status window are read exactly.
      const NOW = 1_790_000_000_000;
      t.mock.timers.enable({ apis: ['Date'], now: NOW });
      const file = path.join(tmpDir, 'stream-status-historical.jsonl');
      stream.linkSession('ctm-hist', 'agent-hist', file);

      const old = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      await writeJsonl(file, [
        makeJsonlLine('user', { text: 'Old prompt', timestamp: old }),
        makeJsonlLine('assistant', { text: 'Old response', parentUuid: 'hist-p1', timestamp: old }),
      ]);
      await stream._readAndProcess('agent-hist', file);

      const st = stream._state.get('agent-hist');
      assert.equal(st.lastActivity, NOW - 60 * 60 * 1000, 'activity is the replayed entry timestamp, an hour old');
      assert.notEqual(stream.getStatus('agent-hist'), 'running');
    });

    it('keeps live JSONL entries running when their timestamp is current', async () => {
      const file = path.join(tmpDir, 'stream-status-live-jsonl.jsonl');
      stream.linkSession('ctm-live-jsonl', 'agent-live-jsonl', file);

      await writeJsonl(file, [
        makeJsonlLine('user', { text: 'Fresh prompt' }),
      ]);
      await stream._readAndProcess('agent-live-jsonl', file);

      assert.equal(stream.getStatus('agent-live-jsonl'), 'running');
    });
  });

  describe('feedPtyActivity', () => {
    it('emits status change on transition', async () => {
      const file = path.join(tmpDir, 'stream-pty.jsonl');
      stream.linkSession('ctm-pty', 'agent-pty', file);

      // Make it idle first
      const st = stream._state.get('agent-pty');
      st.lastActivity = Date.now() - 60000;
      st.lastPtyActivity = 0;
      st.lastJsonlActivity = 0;

      const statusChanges = [];
      stream.on('status', (evt) => statusChanges.push(evt));

      stream.feedPtyActivity('ctm-pty');
      assert.equal(statusChanges.length, 1);
      assert.equal(statusChanges[0].oldStatus, 'idle');
      assert.equal(statusChanges[0].newStatus, 'running');
    });

    it('does nothing for unlinked CTM session', () => {
      const statusChanges = [];
      stream.on('status', (evt) => statusChanges.push(evt));

      assert.equal(stream._ctmToAgent.has('nonexistent-ctm'), false, 'sanity: session is genuinely unlinked');
      assert.doesNotThrow(() => stream.feedPtyActivity('nonexistent-ctm'));

      assert.equal(stream._ctmToAgent.has('nonexistent-ctm'), false, 'must not create a mapping for an unknown session');
      assert.equal(statusChanges.length, 0, 'must not emit a status event for a session that was never linked');
    });
  });

  describe('subscribe/unsubscribe', () => {
    it('subscribe receives events, unsubscribe stops them', async () => {
      const file = path.join(tmpDir, 'stream-sub.jsonl');
      stream.linkSession('ctm-sub', 'agent-sub', file);

      const received = [];
      const unsub = stream.subscribe('agent-sub', (evt) => received.push(evt));

      await writeJsonl(file, [makeJsonlLine('user', { text: 'Sub test' })]);
      await stream._readAndProcess('agent-sub', file);
      assert.equal(received.length, 1);

      unsub();
      await appendJsonl(file, [makeJsonlLine('user', { text: 'After unsub' })]);
      await stream._readAndProcess('agent-sub', file);
      assert.equal(received.length, 1); // No new events after unsub
    });
  });

  describe('linkSession and removeSession', () => {
    it('linkSession registers mapping and removeSession cleans up', async () => {
      const file = path.join(tmpDir, 'stream-link.jsonl');
      await writeJsonl(file, [makeJsonlLine('user', { text: 'test' })]);

      stream.linkSession('ctm-link', 'agent-link', file);
      assert.ok(stream._state.has('agent-link'));
      assert.ok(stream.getTrackedSessions().includes('agent-link'));

      const statusChanges = [];
      stream.on('status', (evt) => statusChanges.push(evt));

      stream.removeSession('agent-link');
      assert.ok(!stream._state.has('agent-link'));
      assert.ok(!stream.getTrackedSessions().includes('agent-link'));
      // Should have emitted 'exited' status
      assert.equal(statusChanges.length, 1);
      assert.equal(statusChanges[0].newStatus, 'exited');
    });

    it('relinking a CTM session clears the previous agent owner', () => {
      stream.linkSession('ctm-relink', 'agent-old', null);
      stream.linkSession('ctm-relink', 'agent-new', null);

      const oldStatus = stream.getAllStatuses().find(s => s.sessionId === 'agent-old');
      const newStatus = stream.getAllStatuses().find(s => s.sessionId === 'agent-new');

      assert.equal(oldStatus.ctmSessionId, null);
      assert.equal(newStatus.ctmSessionId, 'ctm-relink');

      stream.feedPtyActivity('ctm-relink');
      assert.equal(stream._state.get('agent-old').lastActivity, 0);
      assert.ok(stream._state.get('agent-new').lastActivity > 0);
    });

    it('initial linkSession reads only the hot tail of large existing JSONL files', async () => {
      const file = path.join(tmpDir, 'stream-large-initial-tail.jsonl');
      const filler = JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-05-02T20:00:00.000Z',
        payload: { filler: 'x'.repeat(10_000) },
      });
      await writeJsonl(file, [
        makeJsonlLine('user', { text: 'old-head' }),
        ...Array.from({ length: 260 }, () => filler),
        makeJsonlLine('user', { text: 'recent-tail' }),
      ]);

      const seen = [];
      stream.on('event', (evt) => seen.push(evt.data?.text || ''));
      stream.linkSession('ctm-large-tail', 'agent-large-tail', file);

      await waitFor(() => seen.includes('recent-tail'), { intervalMs: 20, label: 'recent tail event' });
      assert.ok(seen.includes('recent-tail'));
      assert.ok(!seen.includes('old-head'));
    });

    it('coalesces overlapping reads for the same JSONL', async () => {
      const file = path.join(tmpDir, 'stream-coalesced.jsonl');
      stream.linkSession('ctm-coalesced', 'agent-coalesced', null);

      let active = 0;
      let maxActive = 0;
      let calls = 0;
      // A deferred the test releases, not a 30 ms delay: the first read stays inside
      // readAvailable until all three overlapping reads have been issued.
      let releaseFirstRead;
      const firstReadGate = new Promise(resolve => { releaseFirstRead = resolve; });
      stream._tailer.readAvailable = async () => {
        calls++;
        active++;
        maxActive = Math.max(maxActive, active);
        await firstReadGate;
        active--;
        return [];
      };

      const reads = Promise.all([
        stream._readAndProcess('agent-coalesced', file, { drain: true }),
        stream._readAndProcess('agent-coalesced', file, { drain: true }),
        stream._readAndProcess('agent-coalesced', file, { drain: true }),
      ]);
      await waitFor(() => calls >= 1, { intervalMs: 5, label: 'first read entered readAvailable' });
      releaseFirstRead();
      await reads;

      assert.equal(maxActive, 1);
      assert.equal(calls, 2);
    });
  });

  describe('getAllStatuses', () => {
    it('returns all tracked sessions', async () => {
      const file1 = path.join(tmpDir, 'stream-all-1.jsonl');
      const file2 = path.join(tmpDir, 'stream-all-2.jsonl');
      await writeJsonl(file1, [makeJsonlLine('user', { text: 'a' })]);
      await writeJsonl(file2, [makeJsonlLine('user', { text: 'b' })]);

      stream.linkSession('ctm-a1', 'agent-a1', file1);
      stream.linkSession('ctm-a2', 'agent-a2', file2);

      const statuses = stream.getAllStatuses();
      assert.equal(statuses.length, 2);
      assert.ok(statuses.some(s => s.sessionId === 'agent-a1'));
      assert.ok(statuses.some(s => s.sessionId === 'agent-a2'));
    });
  });

  describe('cleanStale', () => {
    it('removes non-CTM sessions that are inactive', () => {
      stream.linkSession(null, 'standalone-1', null);
      const st = stream._state.get('standalone-1');
      st.lastActivity = Date.now() - 60 * 60 * 1000; // 1 hour ago

      const cleaned = stream.cleanStale(30 * 60 * 1000);
      assert.equal(cleaned, 1);
      assert.ok(!stream._state.has('standalone-1'));
    });

    it('does not remove CTM-linked sessions', () => {
      stream.linkSession('ctm-keep', 'agent-keep', null);
      const st = stream._state.get('agent-keep');
      st.lastActivity = Date.now() - 60 * 60 * 1000;

      const cleaned = stream.cleanStale(30 * 60 * 1000);
      assert.equal(cleaned, 0);
      assert.ok(stream._state.has('agent-keep'));
    });
  });

  describe('_cleanUserText', () => {
    it('strips system XML tags', () => {
      const result = stream._cleanUserText('Hello <system-reminder>noise</system-reminder> world');
      assert.equal(result, 'Hello  world');
    });

    it('extracts skill invocation with args', () => {
      const text = '<command-message>tl-commit</command-message>\n<command-name>/tl-commit</command-name>' +
        '<command-args>fix the bug in server.js</command-args>' +
        'Base directory for this skill: /path/to/skill\n\n# Skill Title\n\nLong skill body...';
      const result = stream._cleanUserText(text);
      assert.equal(result, '/tl-commit fix the bug in server.js');
    });

    it('returns empty for bare skill invocation without args', () => {
      const text = '<command-message>tl-commit</command-message>\n<command-name>/tl-commit</command-name>' +
        'Base directory for this skill: /path/to/skill\n\n# Skill Title\n\nLong skill body...';
      const result = stream._cleanUserText(text);
      assert.equal(result, '');
    });

    it('strips dollar skill prefixes and keeps the user intent', () => {
      const result = stream._cleanUserText('$example-mode take a look at the session summary tooltip');
      assert.equal(result, 'take a look at the session summary tooltip');
    });

    it('strips leading acknowledgement prefixes before substantive intent', () => {
      const result = stream._cleanUserText('go ahead. fix the session summary fallback prompt');
      assert.equal(result, 'fix the session summary fallback prompt');
    });

    it('strips dollar skill and leading acknowledgement together', () => {
      const result = stream._cleanUserText('$example-mode go ahead. fix the session summary fallback prompt');
      assert.equal(result, 'fix the session summary fallback prompt');
    });

    it('returns empty for bare dollar skill invocations', () => {
      const result = stream._cleanUserText('$ctm-dev');
      assert.equal(result, '');
    });

    it('filters framework preamble lines', () => {
      const result = stream._cleanUserText('Base directory for this skill: /path/to/skill');
      assert.equal(result, '');
    });

    it('filters session continuation preamble', () => {
      const result = stream._cleanUserText('This session is being continued from a previous conversation that ran out of context.');
      assert.equal(result, '');
    });

    it('discards entire /compact synthetic message (preamble + Summary: block)', () => {
      // Without this guard, only the first preamble line was stripped, leaving
      // "Summary:\n1. Primary Request..." in userPromptCache. That poisoned the
      // LLM summary input, causing Haiku to echo "Summary:" as the cached
      // tooltip text.
      const text = 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary:\n1. Primary Request and Intent:\n   - User asked for X.\n   - User asked for Y.\n2. Files Modified: server.js';
      const result = stream._cleanUserText(text);
      assert.equal(result, '');
    });

    it('discards Compacted standalone marker', () => {
      const result = stream._cleanUserText('Compacted.\n\nSummary:\n1. User did X.');
      assert.equal(result, '');
    });

    it('discards CLI-injected slash-command body (Base directory prefix)', () => {
      // After a slash command, the CLI emits two user JSONL entries: the meta
      // (with command-message tags, handled separately) and the entire skill
      // body inlined. The body always starts with "Base directory for this
      // skill:" and is multiple kilobytes — not user intent.
      const text = 'Base directory for this skill: /Users/example-x/.claude/skills/foo\n\n# Skill Title\n\nLong skill body text...\n\nARGUMENTS: do the thing';
      const result = stream._cleanUserText(text);
      assert.equal(result, '');
    });

    it('strips caveat preamble and keeps real text after it', () => {
      const text = 'Caveat: The messages below were generated by the user while running local commands. DO NOT respond.\n\nfix the bug in server.js';
      const result = stream._cleanUserText(text);
      assert.equal(result, 'fix the bug in server.js');
    });

    it('strips caveat when it is the only content', () => {
      const result = stream._cleanUserText('Caveat: The messages below were generated by the user while running local commands.');
      assert.equal(result, '');
    });

    it('strips multiple preamble lines from mixed content', () => {
      const text = 'Set model to claude-sonnet-4-20250514\nContinue from where you left off.\n\nactual user request here';
      const result = stream._cleanUserText(text);
      assert.equal(result, 'actual user request here');
    });

    it('returns cleaned regular user text', () => {
      const result = stream._cleanUserText('fix the bug in server.js');
      assert.equal(result, 'fix the bug in server.js');
    });
  });

  describe('_sanitizeSummary', () => {
    it('strips bare "Summary:" prefix', () => {
      assert.equal(stream._sanitizeSummary('Summary: Working on auth flow'), 'Working on auth flow');
    });

    it('returns empty for "Summary:" alone', () => {
      assert.equal(stream._sanitizeSummary('Summary:'), '');
    });

    it('returns empty for "Summary: "', () => {
      assert.equal(stream._sanitizeSummary('Summary: '), '');
    });

    it('strips wrapping quotes', () => {
      assert.equal(stream._sanitizeSummary('"User is debugging"'), 'User is debugging');
    });

    it('strips both prefix and quotes', () => {
      assert.equal(stream._sanitizeSummary('Summary: "Refactoring tests"'), 'Refactoring tests');
    });

    it('preserves real summary content unchanged', () => {
      assert.equal(stream._sanitizeSummary('Adding regression test for JWT expiry'), 'Adding regression test for JWT expiry');
    });

    it('returns empty for whitespace-only', () => {
      assert.equal(stream._sanitizeSummary('   \n  '), '');
      assert.equal(stream._sanitizeSummary(''), '');
      assert.equal(stream._sanitizeSummary(null), '');
    });
  });

  describe('base64 blob stripping', () => {
    // Helper: build a user-event JSONL line with the given content blocks and
    // process it through the stream. Returns the contentBlocks array as
    // persisted in the ring buffer.
    async function processBlocks(suffix, blocks) {
      const file = path.join(tmpDir, `stream-blob-${suffix}.jsonl`);
      const ctmId = `ctm-blob-${suffix}`;
      const agentId = `agent-blob-${suffix}`;
      stream.linkSession(ctmId, agentId, file);
      await writeJsonl(file, [
        JSON.stringify({
          type: 'user',
          timestamp: new Date().toISOString(),
          uuid: `blob-uuid-${suffix}`,
          message: { role: 'user', content: blocks },
        }),
      ]);
      await stream._readAndProcess(agentId, file);
      const events = stream.getRecentEvents(agentId);
      assert.equal(events.length, 1, `expected 1 event for ${suffix}`);
      return events[0].data.contentBlocks;
    }

    async function processEvent(suffix, blocks) {
      const file = path.join(tmpDir, `stream-image-event-${suffix}.jsonl`);
      const ctmId = `ctm-image-event-${suffix}`;
      const agentId = `agent-image-event-${suffix}`;
      stream.linkSession(ctmId, agentId, file);
      await writeJsonl(file, [
        JSON.stringify({
          type: 'user',
          timestamp: new Date().toISOString(),
          uuid: `image-event-uuid-${suffix}`,
          message: { role: 'user', content: blocks },
        }),
      ]);
      await stream._readAndProcess(agentId, file);
      const events = stream.getRecentEvents(agentId);
      assert.equal(events.length, 1, `expected 1 event for ${suffix}`);
      return events[0];
    }

    it('replaces base64 image blobs with size references', async () => {
      const blobData = 'A'.repeat(1000);
      const blocks = await processBlocks('png', [
        { type: 'text', text: 'See image' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: blobData } },
      ]);
      assert.equal(blocks[0].type, 'text');
      assert.equal(blocks[1].type, 'image_ref');
      assert.equal(blocks[1].size, 1000);
      assert.ok(!blocks[1].data); // No base64 data stored
    });

    it('preserves an image placeholder in stream text without storing base64 text', async () => {
      const event = await processEvent('placeholder', [
        { type: 'text', text: 'Describe this' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'I'.repeat(128) } },
      ]);
      assert.equal(event.data.text, 'Describe this\n[Image #1]');
      assert.ok(!event.data.text.includes('IIII'));
      assert.equal(event.data.contentBlocks[1].type, 'image_ref');
    });

    it('strips JPEG, GIF, and WebP base64 blobs preserving their media_type', async () => {
      for (const mediaType of ['image/jpeg', 'image/gif', 'image/webp']) {
        const data = 'B'.repeat(500);
        const blocks = await processBlocks(mediaType.replace('/', '-'), [
          { type: 'image', source: { type: 'base64', media_type: mediaType, data } },
        ]);
        assert.equal(blocks[0].type, 'image_ref', `${mediaType} should strip to image_ref`);
        assert.equal(blocks[0].media_type, mediaType, `${mediaType} preserved`);
        assert.equal(blocks[0].size, 500);
        assert.ok(!blocks[0].data);
      }
    });

    it('strips multiple images interleaved with text in one message', async () => {
      const blocks = await processBlocks('multi', [
        { type: 'text', text: 'first' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'P'.repeat(100) } },
        { type: 'text', text: 'middle' },
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'J'.repeat(200) } },
        { type: 'text', text: 'last' },
      ]);
      assert.equal(blocks.length, 5);
      assert.equal(blocks[0].type, 'text');
      assert.equal(blocks[1].type, 'image_ref');
      assert.equal(blocks[1].size, 100);
      assert.equal(blocks[1].media_type, 'image/png');
      assert.equal(blocks[2].type, 'text');
      assert.equal(blocks[3].type, 'image_ref');
      assert.equal(blocks[3].size, 200);
      assert.equal(blocks[3].media_type, 'image/jpeg');
      assert.equal(blocks[4].type, 'text');
    });

    it('handles empty base64 data (size=0, no crash)', async () => {
      const blocks = await processBlocks('empty-data', [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: '' } },
      ]);
      assert.equal(blocks[0].type, 'image_ref');
      assert.equal(blocks[0].size, 0);
    });

    it('handles missing source.data without crashing (size=0)', async () => {
      const blocks = await processBlocks('missing-data', [
        { type: 'image', source: { type: 'base64', media_type: 'image/png' } }, // no `data` field
      ]);
      assert.equal(blocks[0].type, 'image_ref');
      assert.equal(blocks[0].size, 0);
    });

    it('passes through non-base64-source images unchanged (e.g. URL source)', async () => {
      // Defensive: stripBase64Blobs only collapses base64 sources. A
      // URL-source image should pass through untouched so any future renderer
      // can resolve it.
      const blocks = await processBlocks('url-source', [
        { type: 'image', source: { type: 'url', url: 'https://example.com/cat.png' } },
      ]);
      assert.equal(blocks[0].type, 'image');
      assert.equal(blocks[0].source.type, 'url');
      assert.equal(blocks[0].source.url, 'https://example.com/cat.png');
    });

    it('passes through image blocks with malformed source unchanged', async () => {
      // No source field at all — defensive: don't crash, don't strip.
      const blocks = await processBlocks('no-source', [
        { type: 'image' },
      ]);
      assert.equal(blocks[0].type, 'image');
      assert.equal(blocks[0].source, undefined);
    });

    it('handles tool_result blocks alongside images without affecting them', async () => {
      // Real Claude assistant turns mix tool_use + tool_result + image. The
      // strip must only touch top-level base64 image blocks.
      const blocks = await processBlocks('mixed-tool', [
        { type: 'tool_use', id: 'tu_1', name: 'web_fetch', input: { url: 'x' } },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'Z'.repeat(50) } },
      ]);
      assert.equal(blocks[0].type, 'tool_use');
      assert.equal(blocks[0].id, 'tu_1');
      assert.equal(blocks[1].type, 'image_ref');
      assert.equal(blocks[1].size, 50);
    });

    it('handles realistic large image (800KB, near the per-read cap)', async () => {
      // Real screenshot pasted into Claude Code is often 200KB-1MB base64.
      // Cap headroom: JsonlTailer.MAX_READ_BYTES is 1MB per incremental read,
      // and the line includes the JSON envelope, so we test at 800KB which
      // comfortably fits.
      const data = 'X'.repeat(800_000);
      const blocks = await processBlocks('large', [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data } },
      ]);
      assert.equal(blocks[0].type, 'image_ref');
      assert.equal(blocks[0].size, 800_000);
      assert.ok(!blocks[0].data);
    });

    it('does not crash on JSONL lines that exceed the 1MB per-read cap', async () => {
      // Defensive: a 1.5MB JSONL line is larger than the 1MiB per-read cap, so one pass reads the
      // head and stashes the partial chunk. The link deliberately passes NO jsonl path: linking a
      // file launches an initial background DRAIN that would race the explicit pass and change the
      // ordering this test pins. The file is written complete first, then read exactly once.
      const file = path.join(tmpDir, 'stream-blob-oversized.jsonl');
      const ctmId = 'ctm-blob-oversized';
      const agentId = 'agent-blob-oversized';
      stream.linkSession(ctmId, agentId, null);
      const data = 'X'.repeat(1_500_000); // 1.5MB > 1MB read cap
      await writeJsonl(file, [
        JSON.stringify({
          type: 'user',
          timestamp: new Date().toISOString(),
          uuid: 'oversized-uuid',
          message: {
            role: 'user',
            content: [
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data } },
            ],
          },
        }),
      ]);
      // One explicit pass over the un-capped read path: still one 1MiB window, so the line never
      // completes and the function must not throw or emit a partial row.
      await stream._readAndProcess(agentId, file, { drain: false });
      assert.equal(stream.getRecentEvents(agentId).length, 0,
        'a line the single window could not complete produces no event');
      const partial = stream._tailer.getCursor(file).partial;
      assert.ok(partial.length > 0, 'the incomplete tail is retained in the cursor, not dropped');
      // The next explicit read completes exactly one row — and the 1.5MB base64 blob is stripped.
      await stream._readAndProcess(agentId, file, { drain: false });
      const events = stream.getRecentEvents(agentId);
      assert.equal(events.length, 1);
      assert.equal(events[0].type, 'user');
      assert.doesNotMatch(JSON.stringify(events[0]), /X{1000}/,
        'the oversized base64 payload never reaches the ring buffer');
      const blocks = events[0].data.contentBlocks;
      assert.equal(blocks[0].size, 1_500_000);
      assert.ok(!blocks[0].data);
    });
  });

  describe('text truncation', () => {
    it('truncates text longer than 50KB', async () => {
      const file = path.join(tmpDir, 'stream-truncate.jsonl');
      stream.linkSession('ctm-trunc', 'agent-trunc', file);

      const longText = 'X'.repeat(60000);
      await writeJsonl(file, [makeJsonlLine('user', { text: longText })]);
      await stream._readAndProcess('agent-trunc', file);

      const events = stream.getRecentEvents('agent-trunc');
      assert.equal(events.length, 1);
      assert.ok(events[0].data.text.length <= 51300); // 50KB + truncation suffix
      assert.ok(events[0].data.text.endsWith('(60000 chars)'));
    });
  });

  describe('LLM summary fallback', () => {
    it('uses configured Memda summary provider before legacy fallbacks', async () => {
      const origKey = process.env.ANTHROPIC_API_KEY;
      const origFetch = global.fetch;
      process.env.ANTHROPIC_API_KEY = '';
      global.fetch = async () => { throw new Error('legacy fallback should not run'); };
      let calls = 0;
      try {
        const file = path.join(tmpDir, 'stream-configured-provider.jsonl');
        const configuredStream = new SessionStream({
          ringSize: 20,
          summaryProvider: async ({ turnsText, sysPrompt }) => {
            calls++;
            assert.match(turnsText, /DeepSeek provider card/);
            assert.match(sysPrompt, /Prioritize the latest prompt/);
            return { text: 'Fixing DeepSeek provider model persistence', model: 'deepseek:deepseek-v4-pro' };
          },
        });
        configuredStream.linkSession('ctm-configured', 'agent-configured', file);
        await writeJsonl(file, [
          makeJsonlLine('user', { text: 'Fix the DeepSeek provider card so the selected model persists.' }),
        ]);
        await configuredStream._readAndProcess('agent-configured', file);
        await waitFor(() => configuredStream.getSummary('agent-configured')?.summarySource === 'deepseek:deepseek-v4-pro', { intervalMs: 25, label: 'summary generated' });

        const summary = configuredStream.getSummary('agent-configured');
        assert.equal(calls, 1);
        assert.ok(summary);
        assert.equal(summary.summarySource, 'deepseek:deepseek-v4-pro');
        assert.equal(summary.intent.source, 'ai-summary');
        assert.match(summary.summary, /DeepSeek provider model/);
      } finally {
        if (origKey) process.env.ANTHROPIC_API_KEY = origKey;
        else delete process.env.ANTHROPIC_API_KEY;
        global.fetch = origFetch;
      }
    });

    it('weights the latest prompt first in configured summary input', async () => {
      const origKey = process.env.ANTHROPIC_API_KEY;
      const origFetch = global.fetch;
      process.env.ANTHROPIC_API_KEY = '';
      global.fetch = async () => { throw new Error('legacy fallback should not run'); };
      let seenInput = null;
      try {
        const file = path.join(tmpDir, 'stream-latest-weighted-summary.jsonl');
        const configuredStream = new SessionStream({
          ringSize: 20,
          summaryProvider: async ({ turnsText, sysPrompt }) => {
            seenInput = { turnsText, sysPrompt };
            return { text: 'Refreshing stale session tooltip summaries', model: 'mock:latest-first' };
          },
        });
        configuredStream.linkSession('ctm-latest-weighted', 'agent-latest-weighted', file);
        await writeJsonl(file, [
          makeJsonlLine('user', { text: 'Investigate stale summary cards for active sessions.', uuid: 'latest-weighted-1' }),
          makeJsonlLine('user', { text: 'Use ctm-dev to verify the tooltip current task refreshes live.', uuid: 'latest-weighted-2' }),
          makeJsonlLine('user', { text: 'Fix the tooltip to prioritize this latest prompt.', uuid: 'latest-weighted-3' }),
        ]);
        await configuredStream._readAndProcess('agent-latest-weighted', file);
        const timer = configuredStream._summaryTimers.get('agent-latest-weighted');
        if (timer) {
          clearTimeout(timer);
          configuredStream._summaryTimers.delete('agent-latest-weighted');
        }
        await configuredStream._generateSummary('agent-latest-weighted', configuredStream._state.get('agent-latest-weighted'));

        assert.ok(seenInput);
        assert.match(seenInput.turnsText, /^Latest prompt:\nFix the tooltip to prioritize this latest prompt\./);
        assert.match(seenInput.turnsText, /Recent context:\n1\. Investigate stale summary cards/);
        assert.ok(seenInput.turnsText.indexOf('Latest prompt:') < seenInput.turnsText.indexOf('Recent context:'));
        assert.match(seenInput.sysPrompt, /Use older prompts only as context/);
        const summary = configuredStream.getSummary('agent-latest-weighted');
        assert.equal(summary.aiSummary.status, 'fresh');
        assert.equal(summary.currentTask.source, 'ai-summary');
        configuredStream.stop();
      } finally {
        if (origKey) process.env.ANTHROPIC_API_KEY = origKey;
        else delete process.env.ANTHROPIC_API_KEY;
        global.fetch = origFetch;
      }
    });

    it('retries old prompt fallback summaries after configured provider becomes available', async () => {
      const file = path.join(tmpDir, 'stream-fallback-retry.jsonl');
      const retryStream = new SessionStream({ ringSize: 20 });
      retryStream.linkSession('ctm-retry-summary', 'agent-retry-summary', file);
      await writeJsonl(file, [
        makeJsonlLine('user', { text: 'Investigate why old hovercards stay on prompt fallback.' }),
      ]);
      await retryStream._readAndProcess('agent-retry-summary', file);
      const st = retryStream._state.get('agent-retry-summary');
      st.cachedSummary = {
        text: 'Investigate why old hovercards stay on prompt fallback.',
        model: 'fallback',
        timestamp: Date.now() - 120000,
      };
      st.lastSummaryAttempt = Date.now() - 120000;
      retryStream._summaryProvider = async () => ({
        text: 'Recovering stale hovercard summary with configured provider',
        model: 'deepseek:deepseek-v4-pro',
      });

      const before = retryStream.getSummary('agent-retry-summary');
      assert.equal(before.intent.source, 'prompt-fallback');
      await waitFor(() => retryStream.getSummary('agent-retry-summary')?.intent?.source === 'ai-summary', { intervalMs: 25, label: 'summary generated' });

      const after = retryStream.getSummary('agent-retry-summary');
      assert.equal(after.intent.source, 'ai-summary');
      assert.equal(after.summarySource, 'deepseek:deepseek-v4-pro');
      assert.match(after.summary, /Recovering stale hovercard/);
    });

    it('generates heuristic fallback summary when both cloud and local model fail', async () => {
      const origKey = process.env.ANTHROPIC_API_KEY;
      const origFetch = global.fetch;
      process.env.ANTHROPIC_API_KEY = '';
      // Mock fetch so Ollama is unreachable too — forces the heuristic
      // _fallbackSummary path. Without this, dev boxes with Ollama
      // running would generate a real local summary and the assertion
      // on "What is the meaning" would fail.
      global.fetch = async () => { throw new Error('mocked: no network'); };
      try {
        const file = path.join(tmpDir, 'stream-fallback.jsonl');
        stream.linkSession('ctm-fb', 'agent-fb', file);

        await writeJsonl(file, [
          makeJsonlLine('user', { text: 'What is the meaning of life?' }),
        ]);
        await stream._readAndProcess('agent-fb', file);

        // Wait for debounce + generation
        await waitFor(() => stream.getSummary('agent-fb')?.summary, { intervalMs: 25, label: 'summary generated' });

        const summary = stream.getSummary('agent-fb');
        assert.ok(summary);
        assert.ok(summary.summary, 'Expected heuristic fallback summary text');
        assert.ok(summary.summary.includes('What is the meaning'));
      } finally {
        if (origKey) process.env.ANTHROPIC_API_KEY = origKey;
        else delete process.env.ANTHROPIC_API_KEY;
        global.fetch = origFetch;
      }
    });

    it('falls through to local Ollama when cloud is unavailable', async () => {
      const origKey = process.env.ANTHROPIC_API_KEY;
      const origFetch = global.fetch;
      process.env.ANTHROPIC_API_KEY = '';
      const calls = [];
      global.fetch = async (url) => {
        calls.push(String(url));
        if (String(url).endsWith('/api/tags')) {
          return { ok: true, json: async () => ({ models: [{ name: 'gemma4:e4b' }] }) };
        }
        if (String(url).endsWith('/api/chat')) {
          return { ok: true, json: async () => ({ message: { content: 'User is debugging the validator gate-miss' } }) };
        }
        throw new Error('unexpected fetch URL: ' + url);
      };
      try {
        const file = path.join(tmpDir, 'stream-ollama.jsonl');
        stream.linkSession('ctm-ollama', 'agent-ollama', file);
        await writeJsonl(file, [
          makeJsonlLine('user', { text: 'Investigate why the validator rejects valid prompts' }),
        ]);
        await stream._readAndProcess('agent-ollama', file);
        await waitFor(() => stream.getSummary('agent-ollama')?.summary, { intervalMs: 25, label: 'summary generated' });
        const summary = stream.getSummary('agent-ollama');
        assert.ok(summary);
        assert.ok(summary.summary, 'Expected Ollama-generated summary');
        assert.match(summary.summary, /validator gate-miss/);
        assert.ok(calls.some((u) => u.endsWith('/api/tags')), 'should probe ollama tags');
        assert.ok(calls.some((u) => u.endsWith('/api/chat')), 'should call ollama chat');
      } finally {
        if (origKey) process.env.ANTHROPIC_API_KEY = origKey;
        else delete process.env.ANTHROPIC_API_KEY;
        global.fetch = origFetch;
      }
    });

    it('OAuth tokens (sk-ant-oat-) skip cloud and route to Ollama', async () => {
      const origKey = process.env.ANTHROPIC_API_KEY;
      const origFetch = global.fetch;
      process.env.ANTHROPIC_API_KEY = 'sk-ant-oat01-fake-token-not-for-real-use';
      const cloudUrls = [];
      global.fetch = async (url) => {
        const u = String(url);
        if (u.includes('api.anthropic.com')) {
          cloudUrls.push(u);
          return { ok: false, status: 401, json: async () => ({}) };
        }
        if (u.endsWith('/api/tags')) {
          return { ok: true, json: async () => ({ models: [{ name: 'gemma4:e4b' }] }) };
        }
        if (u.endsWith('/api/chat')) {
          return { ok: true, json: async () => ({ message: { content: 'A summary from local model' } }) };
        }
        throw new Error('unexpected fetch URL: ' + u);
      };
      try {
        const file = path.join(tmpDir, 'stream-oauth.jsonl');
        stream.linkSession('ctm-oa', 'agent-oa', file);
        await writeJsonl(file, [
          makeJsonlLine('user', { text: 'Why does the heredoc lose stdin in zsh subshells' }),
        ]);
        await stream._readAndProcess('agent-oa', file);
        await waitFor(() => stream.getSummary('agent-oa')?.summary, { intervalMs: 25, label: 'summary generated' });
        const summary = stream.getSummary('agent-oa');
        assert.ok(summary?.summary);
        assert.match(summary.summary, /local model/);
        assert.equal(cloudUrls.length, 0, 'cloud tier must be skipped for OAuth tokens');
      } finally {
        if (origKey) process.env.ANTHROPIC_API_KEY = origKey;
        else delete process.env.ANTHROPIC_API_KEY;
        global.fetch = origFetch;
      }
    });
  });

  describe('1MB read cap', () => {
    it('caps a single incremental read at 1MB', async () => {
      const file = path.join(tmpDir, 'stream-1mb-cap.jsonl');
      stream.linkSession('ctm-cap', 'agent-cap', file);

      // Write > 1MB of JSONL data (each line ~120 bytes, need ~9000 lines)
      const lines = [];
      for (let i = 0; i < 10000; i++) {
        lines.push(makeJsonlLine('user', { text: `msg-${i}-${'x'.repeat(80)}`, uuid: `cap-${i}` }));
      }
      await writeJsonl(file, lines);

      // Read via tailer directly — first read should be capped
      const tailer = new JsonlTailer();
      const firstBatch = await tailer.readIncremental(file);
      const stat = await fsp.stat(file);
      if (stat.size > 1024 * 1024) {
        // File is larger than 1MB, so first read should NOT get all entries
        assert.ok(firstBatch.length < 10000, `Expected < 10000 entries in first read, got ${firstBatch.length}`);

        // Second read should get more
        const secondBatch = await tailer.readIncremental(file);
        assert.ok(secondBatch.length > 0, 'Second read should get remaining entries');
      }
    });
  });

  describe('LLM summary with mocked fetch', () => {
    it('generates LLM summary when API key is set and fetch succeeds', async () => {
      const origKey = process.env.ANTHROPIC_API_KEY;
      const origFetch = global.fetch;
      process.env.ANTHROPIC_API_KEY = 'test-key-123';
      try {
        // Mock fetch to return a successful Haiku response
        global.fetch = async (url, opts) => ({
          ok: true,
          json: async () => ({
            content: [{ type: 'text', text: 'Debugging CSS grid layout in dashboard' }],
          }),
        });

        const file = path.join(tmpDir, 'stream-llm-summary.jsonl');
        stream.linkSession('ctm-llm', 'agent-llm', file);

        await writeJsonl(file, [
          makeJsonlLine('user', { text: 'Fix the CSS grid layout' }),
        ]);
        await stream._readAndProcess('agent-llm', file);

        // Wait for debounce (2s) + generation
        await waitFor(() => stream.getSummary('agent-llm')?.summary, { intervalMs: 25, label: 'summary generated' });

        const summary = stream.getSummary('agent-llm');
        assert.ok(summary);
        assert.ok(summary.summary, 'Expected LLM summary text');
        assert.ok(summary.summary.includes('CSS grid'));
      } finally {
        if (origKey) process.env.ANTHROPIC_API_KEY = origKey;
        else delete process.env.ANTHROPIC_API_KEY;
        global.fetch = origFetch;
      }
    });
  });

  describe('debounce coalescing', () => {
    it('coalesces rapid user events into a single summary generation', async (t) => {
      // FAKE: the summary debounce is a global setTimeout (lib/session-stream.js
      // _debounceSummary, SUMMARY_DEBOUNCE_MS = 2000), so tick() fires every due timer
      // synchronously and the generation count is exact.
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const origKey = process.env.ANTHROPIC_API_KEY;
      const origFetch = global.fetch;
      process.env.ANTHROPIC_API_KEY = 'test-key-456';
      try {
        // Stubbed only so no real network is reached. global.fetch is process-wide: another
        // session's summary generation on the shared stream can call it during this test, so a
        // fetch count is not a coalescing measure — the per-session generation count below is.
        global.fetch = async () => {
          return {
            ok: true,
            json: async () => ({
              content: [{ type: 'text', text: 'Summary after coalescing' }],
            }),
          };
        };

        const file = path.join(tmpDir, 'stream-debounce.jsonl');
        stream.linkSession('ctm-deb', 'agent-deb', file);

        let generations = 0;
        let generation = null;
        const realGenerate = stream._generateSummary.bind(stream);
        stream._generateSummary = (agentSessionId, st) => {
          const run = realGenerate(agentSessionId, st);
          if (agentSessionId === 'agent-deb') { generations++; generation = run; }
          return run;
        };

        // Fire 3 user events rapidly (within debounce window)
        await writeJsonl(file, [makeJsonlLine('user', { text: 'msg1', uuid: 'deb-1' })]);
        await stream._readAndProcess('agent-deb', file);
        await appendJsonl(file, [makeJsonlLine('user', { text: 'msg2', uuid: 'deb-2' })]);
        await stream._readAndProcess('agent-deb', file);
        await appendJsonl(file, [makeJsonlLine('user', { text: 'msg3', uuid: 'deb-3' })]);
        await stream._readAndProcess('agent-deb', file);

        // Nothing fires inside the debounce window; at the window every due timer fires
        // synchronously inside tick(), so an uncoalesced timer would count here too.
        t.mock.timers.tick(1999);
        assert.equal(generations, 0, 'no summary generation inside the debounce window');
        t.mock.timers.tick(1);
        assert.equal(generations, 1, 'the three events coalesce into ONE summary generation');
        // Let the single generation finish, then a further window must fire nothing.
        await generation;
        t.mock.timers.tick(10_000);
        assert.equal(generations, 1, 'no second generation after the debounce window');
      } finally {
        if (origKey) process.env.ANTHROPIC_API_KEY = origKey;
        else delete process.env.ANTHROPIC_API_KEY;
        global.fetch = origFetch;
      }
    });
  });

  describe('reconcile', () => {
    it('reads new content on file change', async () => {
      const file = path.join(tmpDir, 'stream-reconcile.jsonl');
      await writeJsonl(file, [makeJsonlLine('user', { text: 'initial' })]);
      stream.linkSession('ctm-rec', 'agent-rec', file);
      // Poll for linkSession's initial async read to settle (a fixed delay flakes
      // under load when the read hasn't completed yet).
      const beforeCount = await waitFor(() => stream.getRecentEvents('agent-rec').length,
        { intervalMs: 50, label: 'initial linkSession read' });
      assert.ok(beforeCount >= 1);

      // Append without triggering watcher
      await appendJsonl(file, [makeJsonlLine('assistant', { text: 'new', parentUuid: 'rec-p1' })]);

      // Update known size to trigger reconcile
      const st = stream._state.get('agent-rec');
      st.lastKnownSize = 0; // Force re-read

      await stream.reconcile();
      assert.ok(stream.getRecentEvents('agent-rec').length > beforeCount);
    });

    it('checks tracked files in bounded round-robin batches', async () => {
      const batchStream = new SessionStream({ ringSize: 10 });
      const files = [];
      for (let i = 0; i < 5; i++) {
        const file = path.join(tmpDir, `stream-reconcile-batch-${i}.jsonl`);
        await writeJsonl(file, [makeJsonlLine('user', { text: `batch ${i}` })]);
        files.push(file);
        const agentId = `agent-batch-${i}`;
        const st = batchStream._createSessionState(agentId, `ctm-batch-${i}`, file);
        st.lastKnownSize = 0;
        st.lastKnownMtime = 0;
        batchStream._state.set(agentId, st);
      }

      const processed = [];
      batchStream._readAndProcess = async (agentId) => { processed.push(agentId); };

      const first = await batchStream.reconcile({ maxSessions: 2, maxChunksPerSession: 1 });
      assert.deepEqual(processed, ['agent-batch-0', 'agent-batch-1']);
      assert.deepEqual(first, { checked: 2, changed: 2, total: 5, partial: true });

      const second = await batchStream.reconcile({ maxSessions: 2, maxChunksPerSession: 1 });
      assert.deepEqual(processed, ['agent-batch-0', 'agent-batch-1', 'agent-batch-2', 'agent-batch-3']);
      assert.deepEqual(second, { checked: 2, changed: 2, total: 5, partial: true });

      const third = await batchStream.reconcile({ maxSessions: 'invalid', maxChunksPerSession: 'invalid' });
      assert.deepEqual(processed, ['agent-batch-0', 'agent-batch-1', 'agent-batch-2', 'agent-batch-3', 'agent-batch-4']);
      assert.deepEqual(third, { checked: 1, changed: 1, total: 5, partial: false });
    });
  });
});

// ── the real SessionStream tail delivers native completed executions on the narrow
// workspace-activity side channel, in file byte order, before any display/message filtering.
describe('SessionStream native workspace activity', () => {
  it('moves A -> B -> A through the real tailer without parsing the command', async () => {
    const file = path.join(tmpDir, 'native-rollout.jsonl');
    const records = [
      nativeCompletion({ id: 'exec-a1', cwd: 'file:///repo/.worktrees/feature-A/nested/checkout' }),
      nativeCompletion({ id: 'exec-b1', cwd: 'file:///repo/.worktrees/feature-B/nested/checkout' }),
      nativeCompletion({ id: 'exec-a2', cwd: 'file:///repo/.worktrees/feature-A/nested/checkout' }),
    ];
    await fsp.writeFile(file, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);

    const stream = new SessionStream({ jsonlWatcher: null, sessions: new Map(), ringSize: 20 });
    const delivered = [];
    const display = [];
    stream.on('workspace-activity', (payload) => delivered.push(payload));
    stream.on('event', (evt) => display.push(evt));
    const state = stream._createSessionState('codex-native-thread', 'ctm-native', file);
    stream._state.set('codex-native-thread', state);

    await stream._readAndProcessOnce('codex-native-thread', file, { drain: true, initial: true });

    assert.deepEqual(delivered.map((entry) => entry.activity.path), [
      '/repo/.worktrees/feature-A/nested/checkout',
      '/repo/.worktrees/feature-B/nested/checkout',
      '/repo/.worktrees/feature-A/nested/checkout',
    ]);
    const seqs = delivered.map((entry) => entry.activity.sourceSeq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), 'ordering is the durable byte position');
    assert.equal(new Set(delivered.map((entry) => entry.activity.eventId)).size, 3, 'A -> B -> A is not deduplicated');
    assert.ok(delivered.every((entry) => entry.activity.orderingKind === 'completion-observed'));
    assert.ok(delivered.every((entry) => entry.activity.actorRole === 'foreground'));
    assert.ok(delivered.every((entry) => /^[0-9a-f]{64}$/.test(entry.provenance.sourceFingerprint)));
    assert.match(delivered[0].provenance.sourceId, /^codex:codex-native-thread/);
    // The reader's own attribution travels with every record: canonical transcript path, the real
    // inode the fingerprint was derived from, and the reader generation fence.
    assert.ok(delivered.every((entry) => entry.provenance.sourceFilePath === file));
    assert.ok(delivered.every((entry) => entry.provenance.identityVerified === true));
    assert.ok(delivered.every((entry) => Number.isInteger(entry.provenance.ino) && entry.provenance.ino > 0));
    assert.ok(delivered.every((entry) => entry.provenance.readerId === delivered[0].provenance.readerId));
    assert.ok(delivered.every((entry) => entry.provenance.resetSerial === 0));
    assert.ok(delivered.every((entry) => entry.provenance.sourceResetReason === null));
    assert.doesNotMatch(JSON.stringify(delivered), /aggregated_output|\/bin\/zsh|parsed_cmd/);
    assert.deepEqual(display, [], 'the side channel adds no display/ring event');
  });

  it('delivers the same durable source position after a restart so the owner can fence a replay', async () => {
    const file = path.join(tmpDir, 'native-restart.jsonl');
    const records = [nativeCompletion({ id: 'exec-r1', cwd: 'file:///repo/.worktrees/feature-R' })];
    await fsp.writeFile(file, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);

    const first = new SessionStream({ jsonlWatcher: null, sessions: new Map(), ringSize: 20 });
    const firstDelivered = [];
    first.on('workspace-activity', (payload) => firstDelivered.push(payload));
    const firstState = first._createSessionState('codex-native-thread', 'ctm-native', file);
    first._state.set('codex-native-thread', firstState);
    await first._readAndProcessOnce('codex-native-thread', file, { drain: true, initial: true });
    assert.equal(firstDelivered.length, 1);

    // Restart: a brand new stream (fresh tailer) hydrates the same canonical source. The delivery
    // carries the SAME durable byte position and event id, so the owner's source cursor — not the
    // fresh in-memory reader — is what refuses a replay.
    const restarted = new SessionStream({ jsonlWatcher: null, sessions: new Map(), ringSize: 20 });
    const restartedDelivered = [];
    restarted.on('workspace-activity', (payload) => restartedDelivered.push(payload));
    const restartedState = restarted._createSessionState('codex-native-thread', 'ctm-native', file);
    restarted._state.set('codex-native-thread', restartedState);
    await restarted._readAndProcessOnce('codex-native-thread', file, { drain: true, initial: true });
    assert.equal(restartedDelivered.length, 1);
    assert.equal(restartedDelivered[0].activity.sourceSeq, firstDelivered[0].activity.sourceSeq);
    assert.equal(restartedDelivered[0].activity.eventId, firstDelivered[0].activity.eventId);
    assert.equal(restartedDelivered[0].provenance.sourceFingerprint, firstDelivered[0].provenance.sourceFingerprint);
  });

  it('does not claim activity for a record from another native thread', async () => {
    const file = path.join(tmpDir, 'native-foreign.jsonl');
    await fsp.writeFile(file, `${JSON.stringify(nativeCompletion({ id: 'exec-f', cwd: 'file:///repo/nested', thread: 'other-thread' }))}\n`);
    const stream = new SessionStream({ jsonlWatcher: null, sessions: new Map(), ringSize: 20 });
    const delivered = [];
    const rejections = [];
    stream.on('workspace-activity', (payload) => delivered.push(payload));
    stream.on('workspace-activity-rejected', (payload) => rejections.push(payload));
    const state = stream._createSessionState('codex-native-thread', 'ctm-native', file);
    stream._state.set('codex-native-thread', state);
    await stream._readAndProcessOnce('codex-native-thread', file, { drain: true, initial: true });
    assert.deepEqual(delivered, []);
    assert.deepEqual(rejections.map((entry) => entry.reason), ['provider_thread_mismatch']);
  });

  it('carries the reader reset fence on every record of the replacement generation', async () => {
    const file = path.join(tmpDir, 'native-reset.jsonl');
    const filler = JSON.stringify({ type: 'session_meta', payload: { filler: 'x'.repeat(4000) } });
    await fsp.writeFile(file, `${filler}\n`);
    const stream = new SessionStream({ jsonlWatcher: null, sessions: new Map(), ringSize: 20 });
    const delivered = [];
    stream.on('workspace-activity', (payload) => delivered.push(payload));
    const state = stream._createSessionState('codex-native-thread', 'ctm-native', file);
    stream._state.set('codex-native-thread', state);
    await stream._readAndProcessOnce('codex-native-thread', file, { drain: true, initial: true });
    assert.deepEqual(delivered, [], 'the pre-reset generation holds no completion');

    // Truncate in place. The replacement generation starts with an IRRELEVANT record: the reset
    // disposition must survive it rather than being attached to only the first parsed record.
    await fsp.writeFile(file, `${JSON.stringify({ type: 'session_meta', payload: { id: 'y' } })}\n${JSON.stringify(nativeCompletion({ id: 'exec-after-reset', cwd: 'file:///repo/.worktrees/feature-R' }))}\n`);
    await stream._readAndProcessOnce('codex-native-thread', file, { drain: true });
    assert.equal(delivered.length, 1, 'the completion after the reset is delivered');
    assert.equal(delivered[0].provenance.sourceResetReason, 'source_truncated');
    assert.equal(delivered[0].provenance.resetSerial, 1, 'the generation counter advanced exactly once');
    assert.equal(delivered[0].activity.path, '/repo/.worktrees/feature-R');
    assert.equal(delivered[0].activity.sourceSeq, Buffer.byteLength(`${JSON.stringify({ type: 'session_meta', payload: { id: 'y' } })}\n`),
      'the byte position is re-based inside the new generation');
  });

  it('keeps a reader generation fence stable across an empty read', async () => {
    const file = path.join(tmpDir, 'native-empty-read.jsonl');
    await fsp.writeFile(file, `${JSON.stringify(nativeCompletion({ id: 'exec-e1', cwd: 'file:///repo/.worktrees/feature-E' }))}\n`);
    const stream = new SessionStream({ jsonlWatcher: null, sessions: new Map(), ringSize: 20 });
    const delivered = [];
    stream.on('workspace-activity', (payload) => delivered.push(payload));
    const state = stream._createSessionState('codex-native-thread', 'ctm-native', file);
    stream._state.set('codex-native-thread', state);
    await stream._readAndProcessOnce('codex-native-thread', file, { drain: true, initial: true });
    const firstFence = { readerId: delivered[0].provenance.readerId, resetSerial: delivered[0].provenance.resetSerial };
    // An empty read changes nothing: the same reader generation is reported afterwards.
    await stream._readAndProcessOnce('codex-native-thread', file, { drain: true });
    assert.equal(delivered.length, 1);
    assert.equal(stream._tailer.getSourceFence(file).readerId, firstFence.readerId);
    assert.equal(stream._tailer.getSourceFence(file).resetSerial, firstFence.resetSerial);
  });
});
