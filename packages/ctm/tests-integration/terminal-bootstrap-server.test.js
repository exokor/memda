'use strict';

const { after, before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { connectTerminalWebSocket } = require('../tests/ws-terminal-handshake');
const { startServer } = require('../tests/helpers/server-fixture');
const { extractFunctionSource } = require('../tests/helpers/source-slice');
const { headlessMissingReplies } = require('../lib/headless-missing-reply');
const { normalizeSnapshotScrollbackRows } = require('../lib/terminal-snapshot-options');
const { SessionHostManager, HeadlessTerminalRouter } = require('../lib/session-host-manager');
const { Terminal } = require('@xterm/headless');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');

const ROOT = path.resolve(__dirname, '..');
// handleTerminalBootstrap moved VERBATIM out of server.js into lib/terminal-attach-geometry.js
// (its server.js bindings now read as `_deps.<name>`; the bootstrap gate helpers it calls stayed in
// server.js). The pins below slice that body out by name and bound it on the next declaration, so the
// moved module is composed IN FRONT of server.js: the moved declaration is found first, and each
// `\nfunction <next>` end-boundary still resolves to the server.js declaration that follows it.
const MOVED_WS_MODULE_SOURCE = fs.readFileSync(path.join(ROOT, 'lib', 'terminal-attach-geometry.js'), 'utf8')
  .replace(/\b_deps\./g, '')
  .replace(/\nmodule\.exports = [\s\S]*$/, '');
const SERVER_SOURCE = MOVED_WS_MODULE_SOURCE + '\n' + require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');

let server;
let DATA_DIR;
let WS_URL;

// Waits for the first WebSocket message matching `predicate`. Only the message or a terminal
// event ends the wait: the socket closing or erroring rejects at once with a label, and the
// sole timer is the file's hang guard (tools/wait-for.js hangGuardMsFor), never a verdict.
function onMessage(ws, predicate, seen = []) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(hangGuard);
      ws.off('message', listener);
      ws.off('close', onClose);
      ws.off('error', onError);
    };
    const fail = (why) => {
      cleanup();
      reject(new Error(`${why} waiting for WebSocket message seen=${JSON.stringify(seen)}\n${server.getLog().slice(-2000)}`));
    };
    const hangGuard = setTimeout(() => fail('hang guard expired'), hangGuardMsFor());
    const onClose = (code) => fail(`socket closed (code ${code})`);
    const onError = (error) => fail(`socket error (${error && error.message})`);
    const listener = (raw) => {
      let message;
      try { message = JSON.parse(raw.toString()); } catch { return; }
      seen.push({ type: message.type, id: message.id || '', seq: message.seq, baseSeq: message.baseSeq, reason: message.reason || '' });
      if (!predicate(message)) return;
      cleanup();
      resolve(message);
    };
    ws.on('message', listener);
    ws.on('close', onClose);
    ws.on('error', onError);
  });
}

before(async () => {
  DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-terminal-bootstrap-'));
  // The fixture child OWNS its Memda transcript root. packages/shared/memda-sessions-dir.js throws
  // MEMDA_SESSIONS_DIR_REQUIRED_IN_TESTS the moment a test server resolves the sessions dir to
  // the live ~/.memda/sessions -- an inherited runner data dir hides that locally, and the
  // export renames the key, so this file states its own sessions dir under DATA_DIR rather than
  // relying on the ambient environment. after()'s recursive DATA_DIR removal covers it.
  const sessionsDir = path.join(DATA_DIR, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  // Boots via the shared server-fixture on the port the
  // scheduler leased for this file (H-3: never Math.random() a port).
  server = await startServer({
    dataDir: DATA_DIR,
    env: { MEMDA_SESSIONS_DIR: sessionsDir },
    readyTimeoutMs: hangGuardMsFor(),
  });
  WS_URL = `ws://127.0.0.1:${server.port}`;
});

after(async () => {
  if (server) {
    await server.stop();
    server = null;
  }
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

test('bootstrap keeps a bounded absolute lifetime across serialize, ACK, install, and flush, and detaches a failed provisional route', () => {
  assert.match(SERVER_SOURCE, /const TERMINAL_BOOTSTRAP_ABSOLUTE_LIFETIME_MS = 30_000/);
  assert.match(SERVER_SOURCE, /const TERMINAL_BOOTSTRAP_ACK_TIMEOUT_MS = 15_000/);
  assert.match(SERVER_SOURCE, /const TERMINAL_BOOTSTRAP_INSTALL_TIMEOUT_MS = 5_000/);
  assert.match(SERVER_SOURCE, /const TERMINAL_BOOTSTRAP_FLUSH_TIMEOUT_MS = 5_000/);
  assert.match(SERVER_SOURCE,
    /absoluteDeadlineAt: Date\.now\(\) \+ TERMINAL_BOOTSTRAP_ABSOLUTE_LIFETIME_MS/);
  const armStart = SERVER_SOURCE.indexOf('function _armTerminalBootstrapGateDeadline');
  const arm = SERVER_SOURCE.slice(armStart, SERVER_SOURCE.indexOf('\nfunction ', armStart + 1));
  assert.match(arm, /phase === 'serializing'/);
  assert.match(arm, /phase === 'await-ack'/);
  assert.match(arm, /phase === 'installing'/);
  assert.match(arm, /Math\.min\([\s\S]*absoluteDeadlineAt/);
  const clearStart = SERVER_SOURCE.indexOf('function _clearTerminalBootstrapGate');
  const clear = SERVER_SOURCE.slice(clearStart, SERVER_SOURCE.indexOf('\nfunction ', clearStart + 1));
  assert.match(clear, /gate\.provisionalAttached/);
  assert.match(clear, /_detachTerminalBootstrapSocket\(session, id, ws\)/);
  assert.match(SERVER_SOURCE, /gate\.provisionalAttached = true/);
  const handleStart = SERVER_SOURCE.indexOf('function handleTerminalBootstrap(ws, msg)');
  const handle = SERVER_SOURCE.slice(handleStart, SERVER_SOURCE.indexOf('\nfunction handleTerminalBootstrapAck', handleStart));
  const subscribeAt = handle.indexOf("_subscribeStateSyncClient(ws, request.id, 'terminal-bootstrap-route'");
  const serializeAt = handle.indexOf("type: 'serialize-bootstrap'");
  assert.ok(subscribeAt >= 0 && subscribeAt < serializeAt,
    'input route must be attached before visual serialization starts');
  const flushedStart = SERVER_SOURCE.indexOf("if (msg.type === 'terminal-bootstrap-flushed')");
  const flushed = SERVER_SOURCE.slice(flushedStart, SERVER_SOURCE.indexOf("if (msg.type === 'state-sync-client-rejected')", flushedStart));
  assert.match(flushed, /detachProvisional: msg\.accepted !== true/);
  assert.match(flushed, /_terminalProcessGeneration\(session\) !== gate\.processGeneration/);
  assert.match(flushed, /parseTerminalBootstrapFlushComplete/);
});

// A cold `mode:'base'` bootstrap used to
// hardcode `scrollback: 0` in its `serialize-bootstrap` postMessage to the headless worker, so
// the base reply was the VIEWPORT ONLY -- the rows still held in the mirror's own scrollback
// landed in neither the client buffer nor the durable archive, and a reloaded tab had nothing to
// scroll to. The posted scrollback must be the same normalized client cap `handleAttach` already
// uses (session._snapshotScrollbackRows, falling back to the library default), never a literal 0.
test('terminal-bootstrap posts the normalized client scrollback cap to the worker, not a hardcoded 0 (reload regression)', () => {
  const handleStart = SERVER_SOURCE.indexOf('function handleTerminalBootstrap(ws, msg)');
  const handle = SERVER_SOURCE.slice(handleStart, SERVER_SOURCE.indexOf('\nfunction handleTerminalBootstrapAck', handleStart));
  const postAt = handle.indexOf("type: 'serialize-bootstrap'");
  assert.ok(postAt >= 0, 'serialize-bootstrap postMessage must exist in handleTerminalBootstrap');
  const post = handle.slice(Math.max(0, postAt - 20), postAt + 400);
  assert.match(post, /scrollback:\s*normalizeSnapshotScrollbackRows\(session\._snapshotScrollbackRows\)/,
    'a cold base bootstrap must post the same normalized client cap handleAttach uses, never a hardcoded 0');
  assert.doesNotMatch(post, /scrollback:\s*0\b/,
    'scrollback: 0 starves the mirror scrollback from the base result (the reload regression)');
});

test('bootstrap reports every unavailable or invalid transition instead of silently stranding a cold client', () => {
  assert.match(SERVER_SOURCE, /function _sendTerminalBootstrapFailed/);
  for (const reason of ['session-not-found', 'session-not-live', 'session-exited', 'serialize-invalid', 'deadline', 'process-replaced']) {
    assert.match(SERVER_SOURCE, new RegExp(`['"]${reason}['"]`), reason);
  }
  const clearStart = SERVER_SOURCE.indexOf('function _clearTerminalBootstrapGate');
  const clear = SERVER_SOURCE.slice(clearStart, SERVER_SOURCE.indexOf('\nfunction ', clearStart + 1));
  assert.match(clear, /_sendTerminalBootstrapFailed/);
  const handleStart = SERVER_SOURCE.indexOf('function handleTerminalBootstrap(ws, msg)');
  const handle = SERVER_SOURCE.slice(handleStart, SERVER_SOURCE.indexOf('\nfunction handleTerminalBootstrapAck', handleStart));
  assert.match(handle, /processGeneration/);
  assert.match(handle, /_terminalProcessGeneration\(currentSession\)/);
  const ackStart = SERVER_SOURCE.indexOf('function handleTerminalBootstrapAck(ws, msg)');
  const ack = SERVER_SOURCE.slice(ackStart, SERVER_SOURCE.indexOf('\nfunction handleDetach', ackStart));
  assert.match(ack, /process-replaced/);
});

test('bootstrap emits exact route-ready before its flush; input sent after ready routes once', async (t) => {
  const ws = await connectTerminalWebSocket(WS_URL, hangGuardMsFor());
  t.after(() => { try { ws.close(); } catch {} });
  const seen = [];
  const received = [];
  const recordWire = (raw) => {
    try { received.push(JSON.parse(raw.toString())); } catch {}
  };
  ws.on('message', recordWire);
  t.after(() => ws.off('message', recordWire));
  const label = `bootstrap-cat-${Date.now()}`;
  const createdPromise = onMessage(ws, message => message.type === 'created' && message.label === label, seen);
  ws.send(JSON.stringify({ type: 'create', label, cmd: '/bin/cat', args: [], cwd: '/tmp', cols: 80, rows: 24 }));
  const created = await createdPromise;
  const id = created.id;

  const resultPromise = onMessage(ws, message => message.type === 'terminal-bootstrap-result' && message.id === id, seen);
  const bootstrapRequest = { type: 'terminal-bootstrap', id, lastAppliedSeq: 0, knownProcessGeneration: 0 };
  ws.send(JSON.stringify(bootstrapRequest));
  ws.send(JSON.stringify(bootstrapRequest));
  const result = await resultPromise;
  assert.deepEqual(Object.keys(result).sort(), ['ansi', 'archiveRow0', 'baseSeq', 'cols', 'gridRevision', 'id', 'mode', 'mouse', 'rows', 'surfaceEpoch', 'type']); // a base result carries the identity anchor; + gridRevision/surfaceEpoch; + mouse
  assert.equal(result.mode, 'base');
  assert.equal(result.id, id);
  assert.ok(Number.isSafeInteger(result.baseSeq) && result.baseSeq >= 0);
  assert.ok(Number.isSafeInteger(result.cols) && result.cols > 0);
  assert.ok(Number.isSafeInteger(result.rows) && result.rows > 0);
  assert.equal(typeof result.ansi, 'string');
  // A bare `/bin/cat` never enables mouse tracking, so the bootstrap result truthfully reports
  // 'none' -- the live proof that an IDLE session (no frame produced since bootstrap) still gets
  // a real mirror-read mouse state instead of the field being absent (the gap this fix closes).
  assert.deepEqual(result.mouse, { tracking: 'none', encoding: 'x10' });
  assert.ok(Buffer.byteLength(JSON.stringify(result), 'utf8') <= 256 * 1024);
  for (const forbidden of ['activationEpoch', 'grantToken', 'payloadSerial', 'historySeedId', 'keyframe', 'parts']) {
    assert.equal(Object.hasOwn(result, forbidden), false, `bootstrap result excludes ${forbidden}`);
  }
  const readyPromise = onMessage(ws, message => message.type === 'terminal-bootstrap-ready' && message.id === id, seen);
  const flushCompletePromise = onMessage(ws, message => message.type === 'terminal-bootstrap-flush-complete' && message.id === id, seen);
  ws.send(JSON.stringify({ type: 'terminal-bootstrap-ack', id, baseSeq: result.baseSeq }));
  const ready = await readyPromise;
  assert.deepEqual(ready, { type: 'terminal-bootstrap-ready', id, baseSeq: result.baseSeq },
    'ready is an exact route proof, not an activation envelope');
  const framePromise = onMessage(ws, message => message.type === 'frame' && message.id === id, seen);
  ws.send(JSON.stringify({
    type: 'input', id, data: 'after-ready-route\n', inputChannel: 'terminal',
    resumeGeneration: created.resumeGeneration, processGeneration: created.processGeneration,
    clientMessageId: `bootstrap-after-ready-${Date.now()}`,
  }));
  const frame = await framePromise;
  assert.equal(frame.seq, result.baseSeq + 1, 'first post-bootstrap frame advances exactly once');
  assert.equal(frame.baseSeq, result.baseSeq, 'first post-bootstrap frame starts at bootstrap base');
  const delivered = JSON.stringify(frame);
  assert.match(delivered, /after-ready-route/, 'post-ready input reaches the PTY');
  const flushComplete = await flushCompletePromise;
  assert.deepEqual(Object.keys(flushComplete).sort(), ['baseSeq', 'id', 'throughSeq', 'type']);
  assert.equal(flushComplete.baseSeq, result.baseSeq);
  assert.ok(flushComplete.throughSeq >= result.baseSeq, 'flush completion never predates its bootstrap baseline');
  assert.equal(received.filter(message => message.type === 'terminal-bootstrap-ready' && message.id === id).length, 1,
    'one bootstrap transaction has one route-ready proof');
  // Causal barrier: ready, the first live frame, and flush-complete all follow the result on this
  // socket, so a duplicate result for this one request would already have been received.
  assert.equal(
    received.filter(message => message.type === 'terminal-bootstrap-result' && message.id === id).length,
    1,
    'one bootstrap request produces exactly one bootstrap result',
  );
});

test('active output is held while bootstrap awaits ACK and releases as one ordered catch-up', async (t) => {
  const ws = await connectTerminalWebSocket(WS_URL, hangGuardMsFor());
  t.after(() => { try { ws.close(); } catch {} });
  const received = [];
  const tailText = [];
  ws.on('message', raw => {
    let message;
    try { message = JSON.parse(raw.toString()); } catch { return; }
    received.push(message);
    if (message.type === 'terminal-tail' && message.text) tailText.push(String(message.text));
  });
  const label = `bootstrap-burst-${Date.now()}`;
  const createdPromise = onMessage(ws, message => message.type === 'created' && message.label === label);
  ws.send(JSON.stringify({
    type: 'create', label, cmd: '/bin/sh', args: ['-c', 'sleep 2; printf pre-ack; sleep 1; printf during-ack'],
    cwd: '/tmp', cols: 80, rows: 24,
  }));
  const created = await createdPromise;
  // A barrier instead of a 3.25 s real-time window: the terminal-tail lane is an independent
  // observer of the SAME mirror (it is driven by the session:output mark and reads the mirror after
  // the feed is applied), so a tail that carries the burst proves the server had both writes before
  // the ACK. The frame lane's decision for those bytes is therefore already taken when the absence
  // below is asserted, and the wait is bounded by the hang guard, not by a bet on child scheduling.
  ws.send(JSON.stringify({ type: 'subscribe-terminal-tail', sessionId: created.id }));
  const resultPromise = onMessage(ws, message => message.type === 'terminal-bootstrap-result' && message.id === created.id);
  ws.send(JSON.stringify({ type: 'terminal-bootstrap', id: created.id, lastAppliedSeq: 0, knownProcessGeneration: 0 }));
  const result = await resultPromise;
  const framesAtResult = received.filter(message => message.type === 'frame' && message.id === created.id).length;
  await waitFor(() => tailText.some(text => text.includes('during-ack')), { label: 'the mirror holds the whole burst' });
  assert.equal(received.filter(message => message.type === 'frame' && message.id === created.id).length, framesAtResult,
    'no additional frame may cross after the base result while ACK is pending');
  const framePromise = onMessage(ws, message => message.type === 'frame' && message.id === created.id);
  ws.send(JSON.stringify({ type: 'terminal-bootstrap-ack', id: created.id, baseSeq: result.baseSeq }));
  const frame = await framePromise;
  assert.equal(frame.seq, result.baseSeq + 1);
  assert.equal(frame.baseSeq, result.baseSeq);
  // The barrier above is what makes this meaningful: the release is composed after both writes had
  // landed, so the one catch-up frame must carry the whole burst -- not just its first half.
  assert.match(JSON.stringify(frame), /pre-ackduring-ack/, 'the released catch-up carries the whole burst');
});

// A reconnect that states it already holds more buffer than the
// viewport (clientBufferLength > rows) must never get the RIS-based mode:'base' that would
// wipe that populated client scrollback -- it must get mode:'keyframe' instead, whose ansi is
// a positioned repaint (CUP+SGR0+EL2) with no RIS (\x1bc) and no scrollback-clearing ESC[3J.
test('clientBufferLength > rows composes mode:keyframe with no RIS/ESC[3J', async (t) => {
  const ws = await connectTerminalWebSocket(WS_URL, hangGuardMsFor());
  t.after(() => { try { ws.close(); } catch {} });
  const label = `bootstrap-keyframe-${Date.now()}`;
  const createdPromise = onMessage(ws, message => message.type === 'created' && message.label === label);
  ws.send(JSON.stringify({ type: 'create', label, cmd: '/bin/cat', args: [], cwd: '/tmp', cols: 80, rows: 24 }));
  const created = await createdPromise;
  const id = created.id;

  const resultPromise = onMessage(ws, message => message.type === 'terminal-bootstrap-result' && message.id === id);
  ws.send(JSON.stringify({
    type: 'terminal-bootstrap', id, lastAppliedSeq: 0, knownProcessGeneration: 0, clientBufferLength: 10_000,
  }));
  const result = await resultPromise;
  assert.equal(result.mode, 'keyframe', 'clientBufferLength > rows must answer keyframe, not base');
  assert.deepEqual(Object.keys(result).sort(), ['ansi', 'baseSeq', 'cols', 'gridRevision', 'id', 'mode', 'mouse', 'rows', 'surfaceEpoch', 'type']); // + gridRevision/surfaceEpoch; + mouse
  assert.equal(result.ansi.includes('\x1bc'), false, 'no RIS');
  assert.equal(result.ansi.includes('\x1b[3J'), false, 'no scrollback clear');
  assert.ok(Buffer.byteLength(JSON.stringify(result), 'utf8') <= 256 * 1024);

  const readyPromise = onMessage(ws, message => message.type === 'terminal-bootstrap-ready' && message.id === id);
  ws.send(JSON.stringify({ type: 'terminal-bootstrap-ack', id, baseSeq: result.baseSeq }));
  await readyPromise;
});

// A keyframe bootstrap is a REPAINT, and a repaint is not complete
// until the cursor is placed. Compose the defect directly: drive a real PTY whose final cursor is NOT
// at the end of the last painted row (print three rows, then move up 2 / left 5), ask for a keyframe
// bootstrap (clientBufferLength > rows), then replay result.ansi into a fresh @xterm/headless Terminal
// at the result's own dims. The repaint used to leave the browser cursor at the end of the last
// painted row ('charlie'), one row below and to the right of the mirror's real cursor -- and no later
// frame corrects it, because the emitter reserves the bootstrap baseline from this same grid.
test('a keyframe bootstrap places the cursor at the mirror cursor, not the end of the last painted row', async (t) => {
  const ws = await connectTerminalWebSocket(WS_URL, hangGuardMsFor());
  t.after(() => { try { ws.close(); } catch {} });
  const received = [];
  const tailText = [];
  ws.on('message', raw => {
    let message;
    try { message = JSON.parse(raw.toString()); } catch { return; }
    received.push(message);
    if (message.type === 'terminal-tail' && message.text) tailText.push(String(message.text));
  });
  const label = `bootstrap-cursor-${Date.now()}`;
  const createdPromise = onMessage(ws, message => message.type === 'created' && message.label === label);
  // The PTY prints three rows, then CUU 2 / CUB 5: the mirror's cursor lands at row 1, col 3 --
  // nowhere near the end of the last painted row (row 3, col 8).
  ws.send(JSON.stringify({
    type: 'create', label, cmd: '/bin/sh',
    args: ['-c', "printf 'alpha\\r\\nbravo\\r\\ncharlie\\033[2A\\033[5D'; sleep 30"],
    cwd: '/tmp', cols: 80, rows: 24,
  }));
  const created = await createdPromise;
  const id = created.id;

  // Barrier: the terminal-tail lane observes the SAME mirror, so a tail carrying 'charlie' proves the
  // whole byte run (escapes included) was applied before the bootstrap below is answered.
  ws.send(JSON.stringify({ type: 'subscribe-terminal-tail', sessionId: id }));
  await waitFor(() => tailText.some(text => text.includes('charlie')), { label: 'the mirror holds the printed rows' });

  const resultPromise = onMessage(ws, message => message.type === 'terminal-bootstrap-result' && message.id === id);
  ws.send(JSON.stringify({
    type: 'terminal-bootstrap', id, lastAppliedSeq: 0, knownProcessGeneration: 0, clientBufferLength: 10_000,
  }));
  const result = await resultPromise;
  assert.equal(result.mode, 'keyframe', 'clientBufferLength > rows must answer keyframe');

  // The mirror's cursor, read off an xterm fed the identical byte stream (the mirror is the same
  // xterm). It is deliberately NOT at the end of the last painted row.
  const mirrorTerm = new Terminal({ cols: result.cols, rows: result.rows, scrollback: 100, allowProposedApi: true });
  await new Promise(resolve => mirrorTerm.write('alpha\r\nbravo\r\ncharlie\x1b[2A\x1b[5D', resolve));
  const mirrorBuf = mirrorTerm.buffer.active;
  const mirrorCursor = { row: mirrorBuf.cursorY + 1, col: mirrorBuf.cursorX + 1 };
  assert.deepEqual(mirrorCursor, { row: 1, col: 3 },
    'fixture precondition: the mirror cursor is up-left of the last painted row, not on it');

  // Replay the bootstrap ansi into a fresh client at the same dims: it must land on the
  // mirror cursor. Before the cursor tail it landed on ('charlie' end) = row 3, col 8.
  const clientTerm = new Terminal({ cols: result.cols, rows: result.rows, scrollback: 100, allowProposedApi: true });
  await new Promise(resolve => clientTerm.write(result.ansi, resolve));
  const clientBuf = clientTerm.buffer.active;
  assert.deepEqual(
    { row: clientBuf.cursorY + 1, col: clientBuf.cursorX + 1 },
    mirrorCursor,
    'the keyframe bootstrap must end at the mirror cursor',
  );
});

// The ONE proven gap in this area -- a fresh page or
// post-restart resume attaches via terminal-bootstrap, and until now that reply carried no mouse
// state at all, so an IDLE session (no frame produced since the app enabled tracking) left the
// client's wheel with nothing to route on. This drives a real PTY that enables 1003 (any-motion)
// + 1006 (SGR) exactly like Claude Code's fullscreen renderer, waits for the mirror to observe it
// (a live frame), then requests bootstrap on a FRESH connection with no lastAppliedSeq -- the same
// shape a reload sends -- and proves the mirror's mouse state rides the very first bootstrap reply.
test('terminal-bootstrap result carries the mirror mouse state for an app that enabled 1003+1006 (reload/idle gap)', async (t) => {
  const ws = await connectTerminalWebSocket(WS_URL, hangGuardMsFor());
  t.after(() => { try { ws.close(); } catch {} });
  const label = `bootstrap-mouse-${Date.now()}`;
  const createdPromise = onMessage(ws, message => message.type === 'created' && message.label === label);
  ws.send(JSON.stringify({
    type: 'create', label, cmd: '/bin/sh',
    args: ['-c', 'printf "\\033[?1003h\\033[?1006h"; sleep 30'],
    cwd: '/tmp', cols: 80, rows: 24,
  }));
  const created = await createdPromise;
  const id = created.id;
  // Wait for the legacy tui-mode byte-scan to see the enable sequence -- proof the bytes reached
  // the server's pty-data handler, which feeds the SAME raw chunk to the headless worker (a
  // single-threaded FIFO message queue) in that same synchronous handler call, strictly before
  // this reply is sent -- so no extra wait is needed for the mirror to have already queued it
  // ahead of the serialize-bootstrap request below. A pure mode-enable produces no visible-cell
  // diff, so no 'frame' is ever emitted for it (there is nothing else to wait on here).
  await onMessage(ws, message => message.type === 'tui-mode' && message.id === id);

  const resultPromise = onMessage(ws, message => message.type === 'terminal-bootstrap-result' && message.id === id);
  ws.send(JSON.stringify({ type: 'terminal-bootstrap', id, lastAppliedSeq: 0, knownProcessGeneration: 0 }));
  const result = await resultPromise;
  assert.deepEqual(result.mouse, { tracking: 'any', encoding: 'sgr' },
    'an idle session that already enabled 1003+1006 must report it on the FIRST bootstrap reply, not wait for a frame');
});

// Phone terminal tail push: a subscribed client must see the
// screen change from the normal PTY flush path, without ever polling. The server marks the tail dirty with
// the payload-free 'session:tail-dirty' event from flushOutput; the throttled listener re-reads and pushes.
describe('terminal tail push', () => {
  let tailWs;
  let sessionId;
  const frames = [];

  function send(msg) { tailWs.send(JSON.stringify(msg)); }
  // A closed/errored tail socket is terminal: abort every pending wait at once with a label
  // instead of polling to the hang guard. Only the frame or that terminal event ends a wait.
  const tailSocketDown = new AbortController();
  function waitForFrame(predicate, label) {
    return waitFor(() => frames.find(predicate) || false, { intervalMs: 10, label, signal: tailSocketDown.signal });
  }
  function tailFrames() { return frames.filter((m) => m.type === 'terminal-tail' && m.id === sessionId); }

  before(async () => {
    tailWs = await connectTerminalWebSocket(WS_URL, hangGuardMsFor());
    tailWs.on('close', (code) => tailSocketDown.abort(new Error(`tail socket closed (code ${code})`)));
    tailWs.on('error', (error) => tailSocketDown.abort(error));
    tailWs.on('message', (raw) => {
      let message;
      try { message = JSON.parse(raw.toString()); } catch { return; /* non-JSON frame */ }
      frames.push(message);
      // This fixture receives ordinary terminal frames as well as tail pushes.
      // Retire each delivery's in-flight frame, as a browser client does; otherwise
      // the next output can arrive only after the unrelated lost-ACK watchdog.
      if (message.type === 'frame' || message.type === 'frame-v2') {
        send({ type: 'ack', id: message.id, seq: message.seq, gridRevision: message.gridRevision || 0 });
      }
    });
    send({ type: 'create', label: 'tail-push', cmd: '/bin/sh', args: [], cols: 100, rows: 30, cwd: DATA_DIR });
    const created = await waitForFrame((m) => m.type === 'created', 'created');
    sessionId = created.id;
  });

  after(async () => {
    try {
      if (tailWs && sessionId && tailWs.readyState === 1) send({ type: 'kill', id: sessionId });
    } catch { /* socket already closed */ }
    try { if (tailWs) tailWs.close(); } catch { /* already closed */ }
  });

  test('a subscribed client gets a terminal-tail push when the shell prints', async () => {
    send({ type: 'subscribe-terminal-tail', id: sessionId });
    const init = await waitForFrame((m) => m.type === 'terminal-tail' && m.id === sessionId, 'init terminal-tail');
    send({ type: 'input', id: sessionId, data: 'echo TAILPUSH_1\n' });
    const pushed = await waitForFrame(
      (m) => m.type === 'terminal-tail' && m.id === sessionId && m.seq > init.seq && String(m.text).includes('TAILPUSH_1'),
      'terminal-tail containing TAILPUSH_1',
    );
    assert.ok(pushed.seq > init.seq);
  });

  test('2,000 output batches coalesce to a handful of tail frames and the last one is complete', async () => {
    const before = tailFrames().length;
    // 2,000 lines, a short sleep every 20 so the PTY delivers many separate small batches over ~a few seconds.
    send({ type: 'input', id: sessionId, data: 'i=0; while [ $i -lt 2000 ]; do echo TAILBURST_$i; i=$((i+1)); [ $((i % 20)) -eq 0 ] && sleep 0.04; done; echo TAILDONE\n' });
    await waitForFrame((m) => m.type === 'terminal-tail' && m.id === sessionId && String(m.text).includes('TAILDONE'), 'final frame with TAILDONE');
    const received = tailFrames().length - before;
    // 100 sleeps of 40 ms put the burst in >= 100 separate PTY batches; the 350 ms throttle must coalesce them
    // to far fewer frames. The bound is a frame COUNT (never one per batch), not a wall-clock measurement.
    const bound = 60;
    assert.ok(received <= bound, `received ${received} tail frames (bound ${bound})`);
    const last = tailFrames().at(-1);
    assert.ok(String(last.text).includes('TAILDONE'));
  });

  test('with no subscriber, output creates no tail state', async () => {
    send({ type: 'unsubscribe-terminal-tail', id: sessionId });
    const mark = frames.length;
    // The quoted "" keeps the typed command's tty echo from matching: only the command's real output does.
    send({ type: 'input', id: sessionId, data: 'echo TAILPUSH_NO""SUB\n' });
    // The preceding 2,000-line burst can leave the ordinary WS output behind
    // terminal-tail's headless snapshot on a busy host. This is a delivery
    // barrier, not a 2-second performance contract.
    try {
      await waitForFrame(
        (m) => m.type !== 'terminal-tail' && m.id === sessionId && JSON.stringify(m).includes('TAILPUSH_NOSUB'),
        'the shell output reaches the client while unsubscribed',
      );
    } catch (error) {
      error.message += `; received=${JSON.stringify(frames.slice(mark).filter((m) => m.id === sessionId)).slice(-4096)}`;
      throw error;
    }
    // Re-subscribing is the next positive event: its 'init' frame arrives after any (wrongly) pushed frame,
    // so every tail frame since the unsubscribe must be the init pair this subscribe causes, never a live push.
    send({ type: 'subscribe-terminal-tail', id: sessionId });
    await waitFor(() => frames.slice(mark).find((m) => m.type === 'terminal-tail' && m.id === sessionId && m.reason === 'init') || false,
      { intervalMs: 10, label: 're-subscribe init frame', signal: tailSocketDown.signal });
    assert.ok(frames.slice(mark).filter((m) => m.type === 'terminal-tail' && m.id === sessionId).every((m) => m.reason === 'init'), 'no live terminal-tail frame is pushed without a subscriber');
  });

  test('a tail frame carries composer state and no choice for a plain shell', async () => {
    send({ type: 'subscribe-terminal-tail', id: sessionId });
    const frame = await waitForFrame(
      (m) => m.type === 'terminal-tail' && m.id === sessionId && m.reason === 'init' && m.composer,
      'terminal-tail with composer',
    );
    assert.strictEqual(frame.choice, null);
    assert.deepStrictEqual(Object.keys(frame.composer).sort(), ['empty', 'text']);
    assert.strictEqual(typeof frame.composer.empty, 'boolean');
    assert.ok(frame.rows.every((row) => typeof row.dim === 'boolean'), 'every row carries a dim flag');
  });
});

// ---- the missing-reply gate ------
//
// A bootstrap request for a session whose host holds NO state must reach the client as a failure at
// once, not after the serializing phase's 3 s deadline -- "missing" and "hung host" must not be the
// same 3 s to a cold client.
//
// This proves both halves, in order:
//   1. HOST side: a real pool child answers `serialize-bootstrap` for a session it holds no state for
//      with exactly the reply the shared table publishes (lib/headless-missing-reply.js), and the
//      router's retired-lineage path answers the same way -- the request is ANSWERED, never dropped.
//   2. SERVER side: that reply, handed to the real gate listener extracted from server.js's
//      handleTerminalBootstrap, clears the gate with reason 'serialize-invalid' immediately. The
//      negative control is the older generic reply ('serialize-bootstrap-result'), which the gate
//      ignores: its timer stays armed and firing it (on a MOCK clock -- no wall-clock sleep, and no
//      real 3 s wait anywhere in this file) produces exactly the production symptom, reason='deadline'.

// The gate's own code, extracted from server.js and run on a mock clock. Only the dependencies the
// paths under test actually touch are supplied; the timer object is the seam that shows whether the
// 3 000 ms phase deadline was cleared or is still waiting to fire.
function createBootstrapGateHarness() {
  const timers = [];
  const sent = [];
  const sessionId = 'bootstrap-gate-session';
  const session = {
    id: sessionId, type: 'claude', clients: [], _launchPlanGeneration: 7,
    ptyProcess: { pid: 4242 },
  };
  const sessions = new Map([[sessionId, session]]);
  const ws = { readyState: 1, clientId: 'client-bootstrap-gate', socketGeneration: 3 };
  const headlessWorker = new EventEmitter();
  headlessWorker.posted = [];
  headlessWorker.postMessage = (message) => { headlessWorker.posted.push(message); return true; };
  let nextTimerId = 1;
  // The gate's deadline arithmetic reads the clock TWICE for one arming — `gate.phaseStartedAt =
  // Date.now()`, then `remaining = Math.max(0, deadline - Date.now())` — so on a REAL clock the
  // remaining time is 2 999 ms for a 3 000 ms phase cap whenever the millisecond boundary falls
  // between those two reads: an inherent, load-dependent flake, not a production fault. Freeze ONLY
  // the VM's `Date.now` (one constant instant, so both reads agree and `remaining` is exactly the
  // cap); `Date` itself — construction, parse, UTC — stays the real one, so any other Date use in the
  // extracted production functions behaves exactly as it does on the server. Nothing global is faked,
  // the real pool-child half below keeps the real clock, and no threshold is widened and nothing sleeps.
  /* fake-clock: VM-local static now freezes only the gate's own deadline arithmetic */
  const fakeNowMs = 1_700_000_000_000;
  const fakeDate = new Proxy(Date, {
    get: (target, property) => (property === 'now' ? () => fakeNowMs : Reflect.get(target, property)),
  });
  const context = {
    console, Date: fakeDate, Math, Number, String, Boolean, Object, Array, Map, Set, JSON, Error, Promise,
    setTimeout: (fn, delay) => { const id = nextTimerId++; timers.push({ id, fn, delay, cleared: false }); return id; },
    clearTimeout: (id) => { for (const timer of timers) if (timer.id === id) timer.cleared = true; },
    sessions,
    headlessWorker,
    isMemdaLikeSession: () => false,
    isSubscribed: (socket, id) => Boolean(socket.viewing && socket.viewing.has(id)),
    _sessionHasViewer: () => false,
    _postWorkerClientDetached: () => {},
    _detachTerminalBootstrapSocket: () => {},
    _recordClientAttachDiagnostic: () => {},
    _subscribeStateSyncClient: () => true,
    _replayRestoreWakeVerdict: () => {},
    _impliedView: () => {},
    _reportWorkerIpc: () => {},
    _terminalProcessGeneration: (value) => Number(value && value._launchPlanGeneration || 0),
    recordSessionDiagnostic: () => {},
    _restoreInProgress: false,
    _wsSend: (socket, payload, meta) => { sent.push({ payload, meta }); return 'SENT'; },
    parseTerminalBootstrapRequest: (message) => {
      if (!message || typeof message.id !== 'string' || !message.id) throw new TypeError('id must be a nonempty string');
      return {
        id: message.id,
        lastAppliedSeq: Number(message.lastAppliedSeq) || 0,
        knownProcessGeneration: Number(message.knownProcessGeneration) || 0,
        focused: message.focused === true,
        clientBufferLength: message.clientBufferLength,
      };
    },
    CTM_INTERACTIVE_SERIALIZE_TIMEOUT_MS: 3000,
    normalizeSnapshotScrollbackRows,
    TERMINAL_BOOTSTRAP_ABSOLUTE_LIFETIME_MS: 30_000,
    TERMINAL_BOOTSTRAP_ACK_TIMEOUT_MS: 15_000,
    TERMINAL_BOOTSTRAP_INSTALL_TIMEOUT_MS: 5_000,
    TERMINAL_BOOTSTRAP_FLUSH_TIMEOUT_MS: 5_000,
    truncateBootstrapAnsi: (data, compose) => ({ ansi: compose(data) }),
    composeTerminalBootstrapResult: (fields) => ({ type: 'terminal-bootstrap-result', ...fields }),
    parseTerminalBootstrapFlushComplete: (fields) => fields,
  };
  vm.createContext(context);
  vm.runInContext([
    extractFunctionSource(SERVER_SOURCE, '_terminalBootstrapGatesFor', { kind: 'function' }).text,
    extractFunctionSource(SERVER_SOURCE, '_sendTerminalBootstrapFailed', { kind: 'function' }).text,
    extractFunctionSource(SERVER_SOURCE, '_armTerminalBootstrapGateDeadline', { kind: 'function' }).text,
    extractFunctionSource(SERVER_SOURCE, '_clearTerminalBootstrapGate', { kind: 'function' }).text,
    extractFunctionSource(SERVER_SOURCE, 'handleTerminalBootstrap', { kind: 'function' }).text,
    'this.startBootstrap = handleTerminalBootstrap;',
  ].join('\n'), context);
  return {
    sessionId,
    headlessWorker,
    start() {
      context.startBootstrap(ws, { type: 'terminal-bootstrap', id: sessionId, lastAppliedSeq: 0, knownProcessGeneration: 0 });
    },
    gateRequest() { return headlessWorker.posted.find((message) => message.type === 'serialize-bootstrap'); },
    // The listener the gate hung on the host's message stream -- what a real reply arrives on.
    deliver(reply) { headlessWorker.listeners('message')[0](reply); },
    armedTimers() { return timers.filter((timer) => !timer.cleared); },
    failureReasons() {
      return sent.filter((entry) => entry.payload.type === 'terminal-bootstrap-failed').map((entry) => entry.payload.reason);
    },
  };
}

test('the missing reply clears the gate with serialize-invalid at once; the generic reply waits out the 3 000 ms deadline', async (t) => {
  // ---- half 1: the host side answers ---------------------------------------------------------
  const sessionId = 'bootstrap-missing-session';
  const requestId = 'bootstrap-missing-request';
  const manager = new SessionHostManager({ usePool: true, logger: { log() {}, warn() {} } });
  t.after(() => manager.terminateAll());
  const poolReplies = [];
  manager.on('headless-message', (message) => poolReplies.push(message));
  const poolChild = manager._ensurePool();
  assert.ok(poolChild, 'the pool child must fork for this proof to be about the real host');
  let poolReady = false;
  poolChild.on('message', (message) => { if (message && message.type === 'ready') poolReady = true; });
  await waitFor(() => poolReady, { intervalMs: 20, label: 'pool child did not report ready' });
  assert.equal(manager._postToPool({
    type: 'headless',
    sessionId,
    message: { type: 'serialize-bootstrap', sessionId, requestId },
  }), true);
  await waitFor(() => poolReplies.some((message) => message.requestId === requestId),
    { intervalMs: 20, label: 'pool child silently dropped the serialize-bootstrap' });
  const hostReply = poolReplies.find((message) => message.requestId === requestId);
  assert.deepEqual(hostReply, {
    type: 'serialized', sessionId, requestId, data: '', cols: 0, rows: 0, fp: '', bootstrap: null, missing: true,
  });
  assert.deepEqual(hostReply, headlessMissingReplies({ type: 'serialize-bootstrap', sessionId, requestId })[0],
    'the pool host answers from the shared table, not from a second copy of the shapes');

  // The router's retired-lineage path (lib/session-host-manager.js postMessage -> _emitHostedRouteMissing)
  // answers identically, and never falls through to the legacy worker.
  const legacyWorker = new EventEmitter();
  legacyWorker.postMessage = () => { throw new Error('a retired hosted lineage must never fall through to the legacy worker'); };
  legacyWorker.terminate = () => {};
  const routerManager = new SessionHostManager({ usePool: true });
  routerManager._poolLineage.add(sessionId);
  const router = new HeadlessTerminalRouter({ legacyWorker, sessionHostManager: routerManager });
  t.after(() => router.terminate());
  const routerReplies = [];
  router.on('message', (message) => routerReplies.push(message));
  assert.equal(router.postMessage({ type: 'serialize-bootstrap', sessionId, requestId: 'router-missing-request' }), false);
  assert.deepEqual(routerReplies,
    [headlessMissingReplies({ type: 'serialize-bootstrap', sessionId, requestId: 'router-missing-request' })[0]]);

  // ---- half 2: the server gate clears immediately on it, and waits on the old reply -----------
  const control = createBootstrapGateHarness();
  control.start();
  const controlRequest = control.gateRequest();
  assert.ok(controlRequest, 'the gate posts its serialize-bootstrap to the host');
  assert.equal(control.headlessWorker.posted.length, 1, 'exactly one serialize-bootstrap is posted');
  assert.equal(controlRequest.sessionId, control.sessionId);
  assert.deepEqual(control.failureReasons(), [], 'nothing is reported before the host answers');
  const armed = control.armedTimers();
  assert.equal(armed.length, 1, 'the serializing phase arms exactly one deadline');
  assert.equal(armed[0].delay, 3000, '...and it is the 3 000 ms CTM_INTERACTIVE_SERIALIZE_TIMEOUT_MS phase cap');
  // Negative control: the older generic answer. The gate matches on type+requestId only, so this
  // reply is invisible and the client waits -- the exact production symptom (reason=deadline, phase=serializing).
  control.deliver({ type: 'serialize-bootstrap-result', sessionId: control.sessionId, requestId: controlRequest.requestId, missing: true, unsupported: true });
  assert.deepEqual(control.failureReasons(), [], 'the old generic reply is ignored by the gate');
  assert.equal(control.armedTimers().length, 1, 'so its 3 000 ms deadline is still armed, waiting to fire');
  control.armedTimers()[0].fn(); // fire it on the MOCK clock: no wall-clock sleep, no real 3 s wait
  assert.deepEqual(control.failureReasons(), ['deadline'], 'an ignored answer ends in the deadline failure');

  // The missing reply, in the shape the real host just produced above.
  const proof = createBootstrapGateHarness();
  proof.start();
  const proofRequest = proof.gateRequest();
  proof.deliver(headlessMissingReplies({
    type: 'serialize-bootstrap', sessionId: proof.sessionId, requestId: proofRequest.requestId,
  })[0]);
  assert.deepEqual(proof.failureReasons(), ['serialize-invalid'],
    'an honest missing answer is reported as serialize-invalid, never as a hung host');
  assert.deepEqual(proof.armedTimers(), [], 'and the 3 000 ms deadline is cleared -- the client is not made to wait');
  assert.deepEqual(proof.headlessWorker.posted.filter((message) => message.type === 'terminal-bootstrap-cancel').length, 1,
    'the abandoned gate cancels the worker-side bootstrap exactly once');
});
