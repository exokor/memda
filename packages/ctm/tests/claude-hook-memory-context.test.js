'use strict';

// Unit tests for the hook memory-context path: the bounded conversation tail.
//
// Two seams are pinned here, both WITHOUT a server or a spawned hook (so this stays a unit test)
// * bin/claude-hook.js#memoryContextTail — the tail reader. `fs` is injectable, so
// the read bound is proved with a spy rather than a 50 MB file.
// * lib/agent-memory-broker.js — the tail is re-bounded and crosses to Memda as the recall
// argument `context_tail`, and is ABSENT when no caller sent one.
//
// Nothing here writes inside the repo: transcripts live under os.tmpdir.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { memoryContextTail, HOOK_RESPONSE_TIMEOUT_MS, MEMORY_HOOK_RESPONSE_TIMEOUT_MS } = require('../bin/claude-hook');
const brokerModule = require('../lib/agent-memory-broker');
const ingressApi = require('../lib/api/ingress');

const CHUNK_BYTES = 65536;
const TAIL_MAX_BYTES = 2097152;
const MAX_CHARS = 4000;

// A temp directory per suite, cleaned up at process exit.
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memctx-'));
process.on('exit', () => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ } });

let seq = 0;
function transcriptFile(lines) {
  seq += 1;
  const file = path.join(tmpRoot, `transcript-${seq}.jsonl`);
  fs.writeFileSync(file, lines.join('\n'));
  return file;
}

// A fixed-size fs whose reads are recorded but whose bytes are all zero — for proving the READ BOUND
// without allocating a 50 MB buffer.
function spyingFs(size) {
  const calls = [];
  return {
    calls,
    openSync: () => 42,
    fstatSync: () => ({ size }),
    readSync: (fd, buffer, offset, length, position) => { calls.push({ length, position }); return length; },
    closeSync: () => {},
  };
}

// A real byte-serving fs: every read is recorded AND copied out of `buf`, so a reader that spans chunk
// boundaries sees the true file. This is what proves the backward chunked read.
function bufferSpy(buf) {
  const calls = [];
  return {
    calls,
    openSync: () => 42,
    fstatSync: () => ({ size: buf.length }),
    readSync: (fd, dest, offset, length, position) => {
      calls.push({ length, position });
      buf.copy(dest, offset, position, Math.min(position + length, buf.length));
      return length;
    },
    closeSync: () => {},
  };
}

describe('memoryContextTail reads a bounded tail in 64 KiB chunks, newest turns kept', () => {
  it('reads at most 2 MiB of a 50 MB transcript, in 64 KiB chunks, starting at the tail (fs spy)', () => {
    const size = 50 * 1024 * 1024;
    const spy = spyingFs(size);
    const result = memoryContextTail('/does/not/matter.jsonl', { fs: spy });
    assert.equal(spy.calls.length, TAIL_MAX_BYTES / CHUNK_BYTES, 'exactly 32 chunks — the 2 MiB bound, never the 50 MB file');
    assert.equal(spy.calls[0].position, size - CHUNK_BYTES, 'the first read is the FINAL chunk: the read starts at the tail');
    let bytes = 0;
    for (const call of spy.calls) { bytes += call.length; assert.equal(call.length, CHUNK_BYTES, 'every chunk is 64 KiB'); }
    assert.equal(bytes, TAIL_MAX_BYTES, 'exactly the measured 2 MiB bound is read before giving up');
    assert.equal(result, undefined, 'an all-zero (garbage) tail yields no field');
  });

  it('finds the newest 3 turns even when they sit 1.5 MiB back, in at most 32 chunks', () => {
    const turnLines = [
      '{"type":"user","message":{"role":"user","content":"BACK-USER"}}',
      '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"BACK-ASSIST"}]}}',
      '{"type":"user","message":{"role":"user","content":"BACK-THREE"}}',
    ].join('\n') + '\n';
    let filler = '';
    for (let n = 0; Buffer.byteLength(filler, 'utf8') < 1.5 * 1024 * 1024; n += 1) {
      filler += `{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t${n}","content":"R${n}"}]}}\n`;
    }
    // The 3 text turns are the OLDEST bytes; ~1.5 MiB of newer tool_result lines follow them to EOF.
    const buf = Buffer.from(turnLines + filler, 'utf8');
    const spy = bufferSpy(buf);
    const tail = memoryContextTail('/x.jsonl', { fs: spy });
    assert.equal(tail, 'USER: BACK-USER\nASSISTANT: BACK-ASSIST\nUSER: BACK-THREE', 'the backward read walks back to the turns');
    assert.ok(spy.calls.length <= 32, `at most 32 chunks to reach 1.5 MiB back, got ${spy.calls.length}`);
  });

  it('reads exactly ONE chunk when the 3 newest turns are inside the final 64 KiB', () => {
    const lines = [
      '{"type":"user","message":{"role":"user","content":"ONE"}}',
      '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"TWO"}]}}',
      '{"type":"user","message":{"role":"user","content":"THREE"}}',
    ];
    let filler = '';
    for (let n = 0; Buffer.byteLength(filler, 'utf8') < 3 * 1024 * 1024; n += 1) {
      filler += `{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"x${n}","content":"Y"}]}}\n`;
    }
    // Filler first (older), the 3 turns last (newest): they sit inside the final chunk, so one read suffices.
    const spy = bufferSpy(Buffer.from(filler + lines.join('\n'), 'utf8'));
    const tail = memoryContextTail('/x.jsonl', { fs: spy });
    assert.equal(tail, 'USER: ONE\nASSISTANT: TWO\nUSER: THREE');
    assert.equal(spy.calls.length, 1, 'the newest chunk alone holds all three turns — no earlier chunk is read');
  });

  it('keeps a multibyte character that is split across a chunk boundary intact', () => {
    const turn = '{"type":"user","message":{"role":"user","content":"caf\u00e9 \u00e9t\u00e9 \u00e9l\u00e8ve"}}';
    const turnBytes = Buffer.byteLength(turn, 'utf8');
    // Find a cut point that lands INSIDE a 2-byte character, then place the chunk boundary there.
    const raw = Buffer.from(turn, 'utf8');
    const cut = raw.indexOf(0xc3) + 1;
    assert.ok(cut > 0 && cut < turnBytes);
    const post = 'Z'.repeat(CHUNK_BYTES - (turnBytes - cut) - 1);
    const spy = bufferSpy(Buffer.from(`${turn}\n${post}`, 'utf8'));
    const tail = memoryContextTail('/x.jsonl', { fs: spy });
    assert.equal(tail, 'USER: caf\u00e9 \u00e9t\u00e9 \u00e9l\u00e8ve', 'no U+FFFD from a split character');
    assert.equal(spy.calls.length, 2);
  });

  it('parses a turn that is split across a chunk boundary', () => {
    const turn = '{"type":"user","message":{"role":"user","content":"SPLITACROSS"}}';
    // Push EOF so the turn straddles the final-chunk boundary: half of it in the last chunk, half before.
    const post = 'Z'.repeat(CHUNK_BYTES - Math.floor(turn.length / 2));
    const spy = bufferSpy(Buffer.from(`${turn}\n${post}`, 'utf8'));
    const tail = memoryContextTail('/x.jsonl', { fs: spy });
    assert.equal(tail, 'USER: SPLITACROSS', 'the partial leading line is carried across the boundary, then parsed');
    assert.equal(spy.calls.length, 2, 'one chunk reaches the boundary, the next finishes the split line');
  });

  it('keeps the newest 3 USER/ASSISTANT text turns and excludes tool_use/tool_result', () => {
    const file = transcriptFile([
      '{"type":"user","message":{"role":"user","content":"FIRSTPROMPT"}}',
      '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"SECONDTEXT"}]}}',
      '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"TOOLRESULT"}]}}',
      '{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Bash","input":{}}]}}',
      '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"THIRDTEXT"}]}}',
      '{"type":"user","message":{"role":"user","content":"FOURTHPROMPT"}}',
      '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"FIFTHTEXT"}]}}',
      '{"type":"summary","summary":"NOT A TURN"}',
    ]);
    const tail = memoryContextTail(file);
    assert.equal(tail, 'ASSISTANT: THIRDTEXT\nUSER: FOURTHPROMPT\nASSISTANT: FIFTHTEXT', 'the newest three TEXT turns, newest last');
    assert.equal(tail.includes('FIRSTPROMPT'), false, 'the oldest turns are dropped');
    assert.equal(tail.includes('SECONDTEXT'), false);
    assert.equal(tail.includes('TOOLRESULT'), false, 'tool_result is never a text turn');
    assert.equal(tail.includes('Bash'), false, 'tool_use is never a text turn');
  });

  it('caps the whole tail at 4,000 chars, newest kept', () => {
    const file = transcriptFile([
      `{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"${'A'.repeat(3000)}"}]}}`,
      `{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"${'B'.repeat(3000)}"}]}}`,
    ]);
    const tail = memoryContextTail(file);
    assert.equal(tail.length, MAX_CHARS, 'never more than the measured cap');
    assert.ok(tail.endsWith('B'.repeat(200)), 'the newest turn is what survives the cut');
  });

  it('a string-content user turn is read; an empty prompt/transcript path is not', () => {
    assert.equal(memoryContextTail(transcriptFile(['{"type":"user","message":{"role":"user","content":"plain"}}'])), 'USER: plain');
    assert.equal(memoryContextTail(''), undefined);
    assert.equal(memoryContextTail(null), undefined);
    assert.equal(memoryContextTail(undefined), undefined);
  });
});

describe('memoryContextTail omits the field and never throws on a bad transcript', () => {
  it('a missing file gives no field and no throw', () => {
    assert.equal(memoryContextTail(path.join(tmpRoot, 'nope-missing.jsonl')), undefined);
  });

  it('a truncated JSON line is skipped, and the valid turns beside it survive', () => {
    const file = transcriptFile([
      '{"type":"user","message":{"role":"user","content":"KEPT"}}',
      '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"cut off',
    ]);
    assert.equal(memoryContextTail(file), 'USER: KEPT');
  });

  it('a binary garbage tail gives no field and no throw', () => {
    seq += 1;
    const file = path.join(tmpRoot, `binary-${seq}.jsonl`);
    fs.writeFileSync(file, Buffer.from([0x00, 0xff, 0xfe, 0x01, 0x7f, 0x80, 0x00, 0xde, 0xad, 0xbe, 0xef]));
    assert.equal(memoryContextTail(file), undefined);
  });

  it('a directory (an unreadable path) gives no field and no throw', () => {
    assert.equal(memoryContextTail(tmpRoot), undefined);
  });
});

// ── the broker re-bounds the tail and forwards it as `context_tail` ───────────────────────
function fakeClock(start = 1_000_000) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) { seq += 1; timers.set(seq, { fn, at: now + ms }); return seq; },
    clearTimeout(id) { timers.delete(id); },
    pending: () => timers.size,
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at <= now) { timers.delete(id); timer.fn(); }
      }
    },
  };
}

function identity() {
  return {
    session_id: 'sess-1', provider_session_id: 'prov-1', repository_id: '/repo/ctm',
    memory_repository_id: null, process_generation: 7, client: 'claude',
  };
}

// The REAL transport seam with only its HTTP call replaced: `captures[i].params.arguments` is exactly
// the JSON-RPC tool-argument object that would go on the wire.
function capturingTransport(captures) {
  return brokerModule.createMemdaRecall({
    port: 3457,
    token: 'tok',
    requestJson: async (pathname, options) => {
      captures.push({ pathname, params: JSON.parse(JSON.stringify(options.body.params)) });
      return { status: 200, json: { jsonrpc: '2.0', id: 1, result: { structuredContent: { status: 'ok', prompt_context: 'ctx', included_ids: ['m1'] } } } };
    },
  });
}

function claim(overrides = {}) {
  return {
    ctm_session_id: 'sess-1',
    provider_session_id: 'prov-1',
    process_generation: 7,
    client: 'claude',
    prompt: 'what did we decide about the commit gate?',
    ...overrides,
  };
}

describe('the broker forwards the re-bounded tail as context_tail', () => {
  it('re-bounds the tail to 4,000 chars and sends it as context_tail', async () => {
    const captures = [];
    const broker = brokerModule.createAgentMemoryBroker({
      clock: fakeClock(),
      resolveSession: async () => identity(),
      recall: capturingTransport(captures),
    });
    const tail = `USER: oldest ${'O'.repeat(9000)}ASSISTANT: newest`;
    const result = await broker.prepare(claim({ context: tail }));
    assert.equal(result.status, 'ok');
    const args = captures[0].params.arguments;
    assert.equal(args.context_tail.length, MAX_CHARS, 're-bounded to the measured 4,000 chars');
    assert.equal(args.context_tail, tail.slice(tail.length - MAX_CHARS), 'newest kept');
  });

  it('sends NO context_tail key when the caller sent no context', async () => {
    const captures = [];
    const broker = brokerModule.createAgentMemoryBroker({
      clock: fakeClock(),
      resolveSession: async () => identity(),
      recall: capturingTransport(captures),
    });
    await broker.prepare(claim());
    assert.equal(Object.prototype.hasOwnProperty.call(captures[0].params.arguments, 'context_tail'), false,
      'a turn with no tail is byte-identical to the request without one');
  });

  it('an EXPLICIT recall (no context_tail argument) sends no context_tail field at all', async () => {
    const captures = [];
    const recall = capturingTransport(captures);
    const result = await recall({
      query: 'q', budget: 1800, limit: 5, parent_agent_session_id: 'prov-1', client: 'claude',
      signal: new AbortController().signal,
    });
    assert.equal(result.status, 'ok');
    assert.equal(Object.prototype.hasOwnProperty.call(captures[0].params.arguments, 'context_tail'), false);
  });

  it('only a non-empty STRING tail crosses; a malformed value is dropped, never sent raw', async () => {
    for (const [value, forwarded] of [[7, false], [{}, false], [[], false], [null, false], ['', false], ['USER: hi', true]]) {
      const captures = [];
      const recall = capturingTransport(captures);
      await recall({ query: 'q', budget: 1800, limit: 5, parent_agent_session_id: 'prov-1', context_tail: value, signal: new AbortController().signal });
      const args = captures[0].params.arguments;
      assert.equal(Object.prototype.hasOwnProperty.call(args, 'context_tail'), forwarded, JSON.stringify(value));
      if (forwarded) assert.equal(args.context_tail, value);
    }
  });
});

// ── the private tail never reaches a non-memory consumer ──────────────────────────────────
//
// NOTE ON PLACEMENT: this case belongs in
// tests-integration/api-ingress-route.test/init/01.js, but that file sits EXACTLY at
// the 1500-line file-size cap (0 headroom: lint/file-size.config.json), and its sibling init/02.js
// (which already hosts the `memory_query` telemetry test) is not a file this change owns. So the
// strip is pinned here, in this package's own unit suite, driving the REAL lib/api/ingress.js
// handleClaudeHook over a fake req/res — the same seam, without the integration harness dependency.
function fakeResponse() {
  const res = new EventEmitter();
  res.status = 0;
  res.writableEnded = false;
  res.destroyed = false;
  res.writeHead = function writeHead(status, headers) { this.status = status; this.headers = headers || null; return this; };
  res.end = function end(body) { this.body = String(body || ''); this.writableEnded = true; this.emit('finish'); return this; };
  return res;
}

describe('memory_context is stripped from every non-memory consumer', () => {
  it('the audited telemetry payload carries neither memory_query nor memory_context', async () => {
    const observed = [];
    ingressApi.configure({
      isLocalhost: () => true,
      telemetryReceiver: { hookClaude: (route, payload) => { observed.push([route, payload]); return { matched: true }; } },
      observeHookCwd: () => {},
    });
    const req = new EventEmitter();
    req.method = 'POST';
    req.destroyed = false;
    req.destroy = () => { req.destroyed = true; };
    const res = fakeResponse();
    ingressApi.handleClaudeHook(req, res, new URL('http://localhost/hook/claude/start'));
    req.emit('data', Buffer.from(JSON.stringify({
      ctm_id: 'sess-1',
      session_id: 'prov-1',
      process_generation: 7,
      hook_event_name: 'UserPromptSubmit',
      prompt_head: 'AUDIT FIELD',
      memory_query: 'PRIVATE QUERY',
      memory_context: 'PRIVATE TAIL',
    })));
    req.emit('end');
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(res.status, 200);
    assert.deepEqual(observed.map(([route]) => route), ['start'], 'the telemetry receiver is still handed the turn');
    const payload = observed[0][1];
    assert.equal(payload.prompt_head, 'AUDIT FIELD', 'the ordinary audit fields are unchanged');
    assert.equal('memory_query' in payload, false, 'the private recall query never reaches telemetry');
    assert.equal('memory_context' in payload, false, 'the private conversation tail never reaches telemetry');
    assert.equal(JSON.stringify(payload).includes('PRIVATE'), false, 'no private prompt content rides any audit field');
  });
});

// ── the hook's OUTER socket timeout covers the
// recall deadline ──
//
// The route `start` (Claude's UserPromptSubmit) waits for CTM's response, and CTM composes that response
// only after the recall's own deadline (lib/agent-memory-broker.js#DEFAULT_DEADLINE_MS, now 7,152 ms).
// The request is idle for its whole duration, so `post`'s socket timeout is a TOTAL bound: if it were at
// or under the broker deadline the recall would be cut off and no briefing delivered.
describe('the hook response timeout is the outer bound over the broker deadline', () => {
  it('the start route waits 8,152 ms, at least 1,000 ms above the broker default deadline (7,152 ms)', () => {
    assert.equal(MEMORY_HOOK_RESPONSE_TIMEOUT_MS, 8152);
    assert.ok(MEMORY_HOOK_RESPONSE_TIMEOUT_MS - brokerModule.DEFAULT_DEADLINE_MS >= 1000,
      `start-route timeout ${MEMORY_HOOK_RESPONSE_TIMEOUT_MS} must exceed the broker deadline ${brokerModule.DEFAULT_DEADLINE_MS} by >= 1,000`);
  });
  it('every other route keeps the 2,000 ms default (a wedged CTM never holds a non-memory hook longer)', () => {
    assert.equal(HOOK_RESPONSE_TIMEOUT_MS, 2000);
  });
});
