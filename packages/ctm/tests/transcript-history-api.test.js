'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { serveTranscriptHistoryV2 } = require('../lib/api/transcript-history');

function response() {
  const res = new EventEmitter();
  res.destroyed = false;
  res.writeHead = (status, headers) => { res.status = status; res.headers = headers; };
  res.end = (body) => { res.body = body; };
  return res;
}

test('v2 API clamps inputs and delegates the opaque cursor to the interactive read pool', async () => {
  const req = new EventEmitter();
  const res = response();
  let call;
  await serveTranscriptHistoryV2({
    req, res, sessionId: 'session-1', provider: 'codex', defaultCols: 120,
    dbPath: '/tmp/db', cursorSecret: Buffer.alloc(32, 1), timeoutMs: 15000,
    url: new URL('http://localhost/history?direction=bad&cursor=opaque&maxRows=9999&maxBytes=1&cols=5000'),
    runReadPoolOp: async (...args) => { call = args; return { ok: true, version: 2, rows: [] }; },
  });
  assert.equal(call[0], 'readTranscriptHistoryWindow');
  assert.deepEqual({ direction: call[1].direction, cursor: call[1].cursor,
    maxRows: call[1].maxRows, maxBytes: call[1].maxBytes, cols: call[1].cols },
  { direction: 'older', cursor: 'opaque', maxRows: 500, maxBytes: 4096, cols: 1000 });
  assert.equal(call[2].requestClass, 'interactive');
  assert.equal(res.status, 200);
});

test('v2 API admits multi-source cursors but rejects values beyond the fixed envelope', async () => {
  for (const size of [8192, 16385]) {
    const res = response();
    let delegated = false;
    await serveTranscriptHistoryV2({
      req: new EventEmitter(), res, sessionId: 'fixture',
      url: new URL('http://localhost/history?cursor=' + 'a'.repeat(size)),
      runReadPoolOp: async () => { delegated = true; return { ok: true, version: 2, rows: [] }; },
    });
    assert.equal(delegated, size <= 16384);
    assert.equal(res.status, size <= 16384 ? 200 : 400);
  }
});

test('v2 API forwards a bounded exact anchor only for around with a cursor', async () => {
  const req = new EventEmitter();
  const res = response();
  let payload;
  const url = new URL('http://localhost/history');
  url.searchParams.set('direction', 'around');
  url.searchParams.set('cursor', 'signed-opaque-cursor');
  url.searchParams.set('anchorItemId', 'generation:agent:event-hash:42');
  url.searchParams.set('anchorFragmentOffset', '123');
  await serveTranscriptHistoryV2({
    req, res, url, sessionId: 'session-1',
    runReadPoolOp: async (_op, value) => { payload = value; return { ok: true, version: 2, rows: [] }; },
  });
  assert.equal(res.status, 200);
  assert.equal(payload.anchorItemId, 'generation:agent:event-hash:42');
  assert.equal(payload.anchorFragmentOffset, 123);
});

test('v2 API rejects malformed, unpaired, unbounded, unsigned, or non-around anchors', async () => {
  const invalidQueries = [
    'direction=around&cursor=signed&anchorItemId=id-only',
    'direction=around&cursor=signed&anchorFragmentOffset=0',
    `direction=around&cursor=signed&anchorItemId=${'x'.repeat(1025)}&anchorFragmentOffset=0`,
    'direction=around&cursor=signed&anchorItemId=id&anchorFragmentOffset=-1',
    'direction=around&cursor=signed&anchorItemId=id&anchorFragmentOffset=1.5',
    'direction=around&cursor=signed&anchorItemId=id&anchorFragmentOffset=9007199254740992',
    'direction=around&anchorItemId=id&anchorFragmentOffset=0',
    'direction=older&cursor=signed&anchorItemId=id&anchorFragmentOffset=0',
  ];
  for (const query of invalidQueries) {
    const res = response();
    let delegated = false;
    await serveTranscriptHistoryV2({
      req: new EventEmitter(), res, sessionId: 'fixture',
      url: new URL(`http://localhost/history?${query}`),
      runReadPoolOp: async () => { delegated = true; return { ok: true, version: 2, rows: [] }; },
    });
    assert.equal(delegated, false, query);
    assert.equal(res.status, 400, query);
    assert.equal(JSON.parse(res.body).error, 'invalid_anchor', query);
  }
});

test('v2 API aborts the worker task when the HTTP request disconnects', async () => {
  const req = new EventEmitter();
  const res = response();
  const serving = serveTranscriptHistoryV2({
    req, res, sessionId: 'session-1', dbPath: '/tmp/db', cursorSecret: Buffer.alloc(32, 2),
    timeoutMs: 15000, url: new URL('http://localhost/history?version=2'),
    runReadPoolOp: (_op, _payload, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason));
    }),
  });
  req.emit('aborted');
  await serving;
  assert.equal(res.status, undefined, 'a disconnected socket is not written after cancellation');
});

test('v2 API validates seek independently from exact anchors', async () => {
  for (const query of [
    'direction=around&cursor=signed&seekRatio=0.5',
    'direction=around&cursor=signed&seekRatio=0',
    'direction=around&cursor=signed&seekRatio=1',
    'direction=around&seekRatio=0.5',
    'direction=older&cursor=signed&seekRatio=0.5',
    'direction=around&cursor=signed&seekRatio=',
    'direction=around&cursor=signed&seekRatio=NaN',
    'direction=around&cursor=signed&seekRatio=1.1',
    'direction=around&cursor=signed&seekRatio=-0.1',
    'direction=around&cursor=signed&seekRatio=0.5&anchorItemId=x&anchorFragmentOffset=0',
  ]) {
    const res = response();
    let payload;
    await serveTranscriptHistoryV2({
      req: new EventEmitter(), res, sessionId: 'fixture', url: new URL(`http://localhost/history?${query}`),
      runReadPoolOp: async (_op, value) => { payload = value; return { ok: true, version: 2, rows: [] }; },
    });
    const valid = /^direction=around&cursor=signed&seekRatio=(0\.5|0|1)$/.test(query);
    assert.equal(res.status, valid ? 200 : 400, query);
    if (valid) assert.equal(payload.seekRatio, Number(new URLSearchParams(query).get('seekRatio')));
    else assert.equal(payload, undefined);
  }
});

// A refusal must carry its cause -- the thrown error's code/message, a
// diagnostic row, and a rate-limited console.warn -- instead of the old catch's blanket
// 'history_window_unavailable' with nothing logged.
test('a refused request carries its code/reason in the body, diagnostic, and rate-limited warn', async (t) => {
  // Fake Date defaults to epoch 0, not real "now" -- start it at the real clock so the
  // module's `now - last < WARN_REARM_MS` rearm check (last defaults to 0 for an unseen
  // session) doesn't spuriously treat epoch-0 as "just warned".
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const diagCalls = [];
  const warnCalls = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnCalls.push(args.join(' '));
  t.after(() => { console.warn = origWarn; });
  const throwingOp = async () => { const e = new Error('boom'); e.code = 'CTM_X_TEST'; throw e; };
  const res1 = response();
  await serveTranscriptHistoryV2({
    req: new EventEmitter(), res: res1, sessionId: 'session-diag-1',
    url: new URL('http://localhost/history'), runReadPoolOp: throwingOp,
    recordSessionDiagnostic: (sessionId, event, details) => diagCalls.push({ sessionId, event, details }),
  });
  assert.equal(res1.status, 503);
  const body1 = JSON.parse(res1.body);
  assert.deepEqual({ ok: body1.ok, state: body1.state, error: body1.error, reason: body1.reason },
    { ok: false, state: 'source-missing', error: 'CTM_X_TEST', reason: 'boom' });
  assert.equal(diagCalls.length, 1);
  assert.equal(diagCalls[0].details.code, 'CTM_X_TEST');
  assert.equal(warnCalls.length, 1);

  // Second throw within 60s: a new diagnostic row, but no second console.warn.
  t.mock.timers.tick(30000);
  const res2 = response();
  await serveTranscriptHistoryV2({
    req: new EventEmitter(), res: res2, sessionId: 'session-diag-1',
    url: new URL('http://localhost/history'), runReadPoolOp: throwingOp,
    recordSessionDiagnostic: (sessionId, event, details) => diagCalls.push({ sessionId, event, details }),
  });
  assert.equal(diagCalls.length, 2);
  assert.equal(warnCalls.length, 1, 'no second warn inside the 60s rearm window');
});

test('a retryable read-pool code yields state retryable-error', async () => {
  const res = response();
  await serveTranscriptHistoryV2({
    req: new EventEmitter(), res, sessionId: 'session-diag-2',
    url: new URL('http://localhost/history'),
    runReadPoolOp: async () => { const e = new Error('pool busy'); e.code = 'QUEUE_FULL'; throw e; },
  });
  assert.equal(res.status, 503);
  const body = JSON.parse(res.body);
  assert.equal(body.state, 'retryable-error');
});

test('missing recordSessionDiagnostic option does not throw', async () => {
  const res = response();
  await assert.doesNotReject(() => serveTranscriptHistoryV2({
    req: new EventEmitter(), res, sessionId: 'session-diag-3',
    url: new URL('http://localhost/history'),
    runReadPoolOp: async () => { const e = new Error('boom'); e.code = 'CTM_Y_TEST'; throw e; },
  }));
  assert.equal(res.status, 503);
});

test('tz reaches the worker payload as tzOffsetMinutes; an unparseable tz falls back to the default', async () => {
  let payload;
  const capture = async (_op, value) => { payload = value; return { ok: true, version: 2, rows: [] }; };
  await serveTranscriptHistoryV2({
    req: new EventEmitter(), res: response(), sessionId: 'session-tz-1',
    url: new URL('http://localhost/history?tz=-420'), runReadPoolOp: capture,
  });
  assert.equal(payload.tzOffsetMinutes, -420);

  await serveTranscriptHistoryV2({
    req: new EventEmitter(), res: response(), sessionId: 'session-tz-2',
    url: new URL('http://localhost/history?tz=abc'), runReadPoolOp: capture,
  });
  assert.equal(payload.tzOffsetMinutes, -new Date().getTimezoneOffset());
});

test('the session\'s Codex CLI version reaches the worker payload as cliVersion; absent -> empty string', async () => {
  let payload;
  const capture = async (_op, value) => { payload = value; return { ok: true, version: 2, rows: [] }; };
  await serveTranscriptHistoryV2({
    req: new EventEmitter(), res: response(), sessionId: 'session-cli-1', cliVersion: '0.130.1',
    url: new URL('http://localhost/history'), runReadPoolOp: capture,
  });
  assert.equal(payload.cliVersion, '0.130.1');
  await serveTranscriptHistoryV2({
    req: new EventEmitter(), res: response(), sessionId: 'session-cli-2',
    url: new URL('http://localhost/history'), runReadPoolOp: capture,
  });
  assert.equal(payload.cliVersion, '');
});

// The newest page carries the first painted row the transcript file cannot be assumed to hold.
// From the SAME ask, `fence` -- the boundary at the write itself, no slack.
async function serveWithPainted(query, answer, extra) {
  const res = response();
  const asked = [];
  await serveTranscriptHistoryV2({
    req: new EventEmitter(), res, sessionId: 'session-painted', url: new URL('http://localhost/history' + query),
    runReadPoolOp: async () => ({ ok: true, version: 2, rows: ['r'], snapshot: { size: 10, mtimeMs: 1000000 }, ...(extra || {}) }),
    askPaintedAfter: async (sessionId, afterMs, fenceMs) => { asked.push({ sessionId, afterMs, fenceMs }); return answer(); },
  });
  return { res, asked, body: JSON.parse(res.body) };
}

test('an uncursored answer carries paintedAfter { epoch, index } asked with the file mtime − 2 s; null when every known row is older', async () => {
  const hit = await serveWithPainted('', () => ({ known: true, epoch: 3, paintedAfter: 120 }));
  assert.deepEqual(hit.asked, [{ sessionId: 'session-painted', afterMs: 998000, fenceMs: 1000000 }]);
  assert.deepEqual(hit.body.paintedAfter, { epoch: 3, index: 120 });
  assert.equal(hit.res.status, 200);
  const none = await serveWithPainted('', () => ({ known: true, epoch: 3, paintedAfter: null }));
  assert.deepEqual(none.body.paintedAfter, { epoch: 3, index: null });
});

test('paintedAfter carries the fence the host answered with; no fence key when the host does not answer with one', async () => {
  const fenced = await serveWithPainted('', () => ({ known: true, epoch: 3, paintedAfter: 5, paintedFence: 9 }));
  assert.deepEqual(fenced.body.paintedAfter, { epoch: 3, index: 5, fence: 9 });
  const older = await serveWithPainted('', () => ({ known: true, epoch: 3, paintedAfter: 5 }));
  assert.deepEqual(older.body.paintedAfter, { epoch: 3, index: 5 });
  const never = await serveWithPainted('', () => ({ known: true, epoch: 3, paintedAfter: 5, paintedFence: null }));
  assert.deepEqual(never.body.paintedAfter, { epoch: 3, index: 5, fence: null });
});

test('no field when the host has no recorder, does not answer in time or throws; the page is never failed for it', async () => {
  for (const [name, answer] of [
    ['no recorder', () => ({ known: false, epoch: 0, paintedAfter: null })],
    ['timeout', () => ({ known: false, unavailable: true })],
    ['rejects', async () => { throw new Error('host gone'); }],
    ['nothing', () => null],
  ]) {
    const r = await serveWithPainted('', answer);
    assert.equal(r.res.status, 200, name);
    assert.equal(r.body.ok, true, name);
    assert.equal('paintedAfter' in r.body, false, name);
  }
});

test('a cursored request, a refused answer and an answer without snapshot.mtimeMs never ask the host', async () => {
  const cursored = await serveWithPainted('?cursor=opaque', () => ({ known: true, epoch: 3, paintedAfter: 1 }));
  assert.deepEqual(cursored.asked, []);
  assert.equal('paintedAfter' in cursored.body, false);
  const noMtime = await serveWithPainted('', () => ({ known: true, epoch: 3, paintedAfter: 1 }), { snapshot: { generation: 'g' } });
  assert.deepEqual(noMtime.asked, []);
  const refused = await serveWithPainted('', () => ({ known: true, epoch: 3, paintedAfter: 1 }), { ok: false, state: 'cursor-expired' });
  assert.deepEqual(refused.asked, []);
});

test('the painted-rows reader forwards afterMs to the host op and only then', async () => {
  const { createPaintedRowsReader } = require('../lib/api/painted-rows');
  for (const [query, expectAfter, expectFence] of [
    [{ epoch: 1, from: 0, count: 1, afterMs: 5000, fenceMs: 7000 }, true, true],
    [{ epoch: 1, from: 0, count: 1, afterMs: 5000 }, true, false],
    [{ epoch: 1, from: 0, count: 1 }, false, false],
  ]) {
    const worker = new EventEmitter();
    const posted = [];
    worker.postMessage = (msg) => { posted.push(msg); setImmediate(() => worker.emit('message', { type: 'painted-read-result', sessionId: 'sess-a', requestId: msg.requestId, known: true, epoch: 1, top: 3, pinned: 0, floor: 0, from: 0, rows: [], paintedAfter: null })); };
    const reply = await createPaintedRowsReader({ headlessWorker: worker, timeoutMs: 1000 })('sess-a', query);
    assert.equal(reply.known, true);
    assert.equal('afterMs' in posted[0], expectAfter);
    if (expectAfter) assert.equal(posted[0].afterMs, 5000);
    assert.equal('fenceMs' in posted[0], expectFence);
    if (expectFence) assert.equal(posted[0].fenceMs, 7000);
  }
});

test('prompts, leadPrompt and leadPromptState pass through the v2 API unchanged', async () => {
  const worker = {
    ok: true, version: 2, source: 'transcript', state: 'ready', rows: ['› hi', 'a'], items: [],
    prompts: [{ row: 0, text: 'hi' }], leadPrompt: { text: 'earlier prompt', rowsAbove: null }, leadPromptState: 'found',
  };
  const res = response();
  await serveTranscriptHistoryV2({
    req: new EventEmitter(), res, sessionId: 'session-1', provider: 'claude',
    url: new URL('http://localhost/history?cursor=opaque'),
    runReadPoolOp: async () => structuredClone(worker),
  });
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.deepEqual(body.prompts, worker.prompts);
  assert.deepEqual(body.leadPrompt, worker.leadPrompt);
  assert.equal(body.leadPromptState, 'found');
  assert.deepEqual(body, worker, 'no field is added, renamed or dropped on the way out');
});

// The Codex lanes' `kind` comes from the row's role, and a
// row without a role is 'text' (verbatim provider text), never 'tool'.
const KIND_VALUES = ['prompt', 'text', 'tool', 'chrome', 'blank'];

test('Codex table lane: kind from the row role; no role is text, an unknown role is tool, empty is blank', () => {
  const { historyRowKindOfRole } = require('../lib/transcript-history-window');
  assert.deepEqual([
    historyRowKindOfRole('user', 'hello'),
    historyRowKindOfRole('assistant', 'hello'),
    historyRowKindOfRole('', 'hello'),
    historyRowKindOfRole(undefined, 'hello'),
    historyRowKindOfRole('system', 'hello'),
    historyRowKindOfRole('tool', 'hello'),
    historyRowKindOfRole('user', ''),
  ], ['prompt', 'text', 'text', 'text', 'tool', 'tool', 'blank']);
  assert.ok([
    historyRowKindOfRole('user', 'hello'), historyRowKindOfRole('assistant', 'hello'),
    historyRowKindOfRole(undefined, 'hello'), historyRowKindOfRole('system', 'hello'),
    historyRowKindOfRole('user', ''),
  ].every((kind) => KIND_VALUES.includes(kind)));
});

// ===========================================================================
// seam-refresh-painted-after: the painted-row proof belongs to the WINDOW
// (the newest one), not to the request shape. The client's ladder re-asks page 0 one second later CURSORED
// (direction=newer, `refreshSeamPage`), i.e. the SAME newest window that the uncursored entry probes -- a cursored
// answer that reaches the transcript's tail must carry the same proof, or the client joins the painted region at
// its contiguous start and un-anchored rows appear below page 0.
// ===========================================================================

test('seam-refresh-painted-after: a CURSORED answer whose window reaches the tail (newerCursor null) carries paintedAfter { epoch, index }, asked at the file mtime − 2 s', async () => {
  const tail = await serveWithPainted('?cursor=opaque&direction=newer', () => ({ known: true, epoch: 3, paintedAfter: 120 }), { newerCursor: null });
  assert.deepEqual(tail.asked, [{ sessionId: 'session-painted', afterMs: 998000, fenceMs: 1000000 }], 'the same ask as the uncursored entry landing: mtime − PAINT_AFTER_WRITE_MS, fenced at mtime');
  assert.deepEqual(tail.body.paintedAfter, { epoch: 3, index: 120 });
  assert.equal(tail.res.status, 200);
  // index null travels unchanged: the transcript holds every row painted before its last write.
  const every = await serveWithPainted('?cursor=opaque&direction=newer', () => ({ known: true, epoch: 3, paintedAfter: null }), { newerCursor: null });
  assert.deepEqual(every.body.paintedAfter, { epoch: 3, index: null });
});

test('seam-refresh-painted-after: an answer that still has a newerCursor is not the newest window -- no paintedAfter, no host ask, cursored or not', async () => {
  // A cursored answer with a newerCursor is an OLDER window (or a `newer` page that did not reach the tail): the client
  // never joins the painted rows against it, so the host is not asked -- one ask per landing, not per request.
  const older = await serveWithPainted('?cursor=opaque&direction=older', () => ({ known: true, epoch: 3, paintedAfter: 1 }), { newerCursor: 'x' });
  assert.deepEqual(older.asked, []);
  assert.equal('paintedAfter' in older.body, false);
  const shortNewer = await serveWithPainted('?cursor=opaque&direction=newer', () => ({ known: true, epoch: 3, paintedAfter: 1 }), { newerCursor: 'x' });
  assert.deepEqual(shortNewer.asked, []);
  assert.equal('paintedAfter' in shortNewer.body, false);
  // The rule is the window, not the request: an answer that reports a newerCursor is not the tail even uncursored.
  const uncursored = await serveWithPainted('', () => ({ known: true, epoch: 3, paintedAfter: 1 }), { newerCursor: 'x' });
  assert.deepEqual(uncursored.asked, []);
  assert.equal('paintedAfter' in uncursored.body, false);
});

test('seam-refresh-painted-after: the proof does not survive a refused answer or one without snapshot.mtimeMs, cursored or not', async () => {
  const refusedTail = await serveWithPainted('?cursor=opaque&direction=newer', () => ({ known: true, epoch: 3, paintedAfter: 1 }), { ok: false, state: 'cursor-expired', newerCursor: null });
  assert.deepEqual(refusedTail.asked, []);
  assert.equal('paintedAfter' in refusedTail.body, false);
  const noMtimeTail = await serveWithPainted('?cursor=opaque&direction=newer', () => ({ known: true, epoch: 3, paintedAfter: 1 }), { snapshot: { generation: 'g' }, newerCursor: null });
  assert.deepEqual(noMtimeTail.asked, []);
  assert.equal('paintedAfter' in noMtimeTail.body, false);
});

test('Codex raw lane: every item carries kind from the unit role, and its copy of the mapping agrees with the table lane', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { getRawCodexHistoryWindow, historyRowKindOfRole: rawKind } = require('../lib/raw-codex-history-window');
  const { historyRowKindOfRole: tableKind } = require('../lib/transcript-history-window');
  // The raw lane cannot require the table lane (the table lane requires it), so the mapping is duplicated
  // there: hold the two copies to the same answer.
  for (const role of [undefined, '', 'user', 'assistant', 'system', 'tool', 'a_role_nobody_writes']) {
    for (const content of ['', 'a row']) {
      assert.equal(rawKind(role, content), tableKind(role, content), `${JSON.stringify(role)}/${JSON.stringify(content)}`);
    }
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-kind-'));
  try {
    const file = path.join(dir, 'rollout.jsonl');
    fs.writeFileSync(file, [
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello there' }] } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hi, I will help' }] } },
      { type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"command":["ls"]}', call_id: 'c1' } },
      { type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'file.txt' } },
    ].map((record) => `${JSON.stringify(record)}\n`).join(''));
    const page = getRawCodexHistoryWindow([{ jsonl_path: file, provider: 'codex' }], {
      sessionId: 'sess-kind', provider: 'codex', cursorSecret: 'r'.repeat(40),
      cols: 80, maxRows: 200, maxBytes: 256 * 1024, direction: 'older',
    });
    assert.equal(page.ok, true);
    assert.equal(page.items.length, page.rows.length);
    assert.ok(page.items.every((item) => KIND_VALUES.includes(item.kind)), JSON.stringify(page.items.map((item) => item.kind)));
    // The prompt row, the assistant reply row and the two tool rows, in fixture order.
    assert.deepEqual(page.items.map((item) => item.provenance.role).slice(0, 7),
      ['user', 'user', 'user', 'assistant', 'assistant', 'system', 'system']);
    assert.equal(page.items[0].kind, 'prompt');
    assert.equal(page.items[3].kind, 'text');
    assert.equal(page.items[5].kind, 'tool');
    // A separator row is blank whatever role the unit carried (here: the prompt's and the reply's own roles).
    assert.deepEqual(page.items.map((item) => item.kind === 'blank'), page.items.map((item) => item.content === ''));
    assert.ok(page.items.filter((item) => item.kind === 'blank').length >= 3);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
