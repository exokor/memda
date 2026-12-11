'use strict';
// window.TerminalProjectionWriteAdapter.apply
// (public/js/terminal/runtime-15.js _terminalRawWriteTracked) is the SOLE funnel every RIS/ESC[3J
// write to a live terminal passes through (terminal-write-lint enforces it), so it is the one place
// that can truthfully record "did this write drop the client's scrollback, and by how much".
// This pins: a destructive write (contains \x1bc or \x1b[3J) that actually shrinks buffer.active.length
// emits a `buffer-length-drop` client-diag beacon; one that doesn't shrink it (buffer already empty)
// emits nothing.
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const TerminalWriteOutcome = require('../public/js/terminal-write-outcome');

const runtime15 = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-15.js'), 'utf8')
  + fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-15-b.js'), 'utf8');

function functionSource(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} is missing`);
  const brace = source.indexOf('{', start);
  let depth = 0;
  for (let index = brace; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}' && --depth === 0) return source.slice(start, index + 1);
  }
  throw new Error(`unterminated ${name}`);
}

function constSource(source, name) {
  const match = source.match(new RegExp(`const ${name}\\s*=\\s*[^;]+;`));
  assert.ok(match, `${name} is missing`);
  return match[0];
}

function buildContext({ sent, buf, writeAfter }) {
  const context = {
    state: { sessions: new Map(), ws: { readyState: 1 }, _socketGeneration: 3 },
    send: (msg) => sent.push(msg),
    window: {
      TerminalWriteOutcome,
      TerminalProjectionWriter: {
        write: (_term, _data, cb) => { writeAfter(); cb(); },
      },
    },
    TERMINAL_WRITE_TIMEOUT_MS: 2000,
    setTimeout,
    clearTimeout,
    _terminalRenderStartWrite: () => null,
    _terminalRenderFinishWrite: () => {},
    _markTerminalProgrammaticScroll: () => {},
    _requestTerminalPaintNudge: () => {},
    _trackTerminalSyncModeAfterWrite: () => {},
    _maybeForceCodexComposerReflowNudge: () => {},
    _flowNoteApplied: () => {},
    _flowResyncDrained: () => {},
    _terminalPresentationIntegration: { noteParsed: () => {}, rebuild: () => false },
    _requestStateSyncKeyframe: () => {},
  };
  vm.createContext(context);
  vm.runInContext(
    `${constSource(runtime15, 'TERMINAL_BUFFER_LENGTH_DROP_DIAG_THROTTLE_MS')}\n`
    + `${constSource(runtime15, 'TERMINAL_WRITE_SOURCES_CARRYING_IDENTITY')}\n`
    + `${functionSource(runtime15, '_terminalWriteIsDestructive')}\n`
    + `${functionSource(runtime15, '_noteTerminalBufferLengthDrop')}\n`
    + `${functionSource(runtime15, '_terminalRawWriteTracked')}\n`
    + 'this.rawWrite = _terminalRawWriteTracked;',
    context,
  );
  return context;
}

test('a RIS write on a populated buffer emits buffer-length-drop', async () => {
  const sent = [];
  const buf = { active: { length: 500, rows: 24 } };
  const session = { _id: 's1', term: { buffer: buf }, writer: { _writeGeneration: 1 } };
  const context = buildContext({ sent, buf, writeAfter: () => { buf.active.length = 24; } });

  const status = await context.rawWrite(session, '\x1bc\x1b[3J', 'terminal-bootstrap');
  assert.equal(status, 'complete');
  assert.equal(sent.length, 1, 'a real buffer collapse emits exactly one beacon');
  assert.equal(sent[0].type, 'client-diag');
  assert.equal(sent[0].id, 's1');
  assert.equal(sent[0].event, 'buffer-length-drop');
  // The beacon is built inside the vm sandbox realm, so its object literal has a different
  // Object.prototype than this file's -- compare fields individually rather than deepStrictEqual.
  assert.equal(sent[0].details.from, 500);
  assert.equal(sent[0].details.to, 24);
  assert.equal(sent[0].details.reason, 'terminal-bootstrap');
  assert.equal(sent[0].details.seq, 0);
  assert.equal(sent[0].details.socketGeneration, 3);
});

test('a RIS write on an already-empty buffer emits nothing', async () => {
  const sent = [];
  const buf = { active: { length: 24, rows: 24 } };
  const session = { _id: 's2', term: { buffer: buf }, writer: { _writeGeneration: 1 } };
  const context = buildContext({ sent, buf, writeAfter: () => { /* stays at rows -- no drop */ } });

  const status = await context.rawWrite(session, '\x1bc\x1b[3J', 'terminal-bootstrap');
  assert.equal(status, 'complete');
  assert.equal(sent.length, 0, 'no beacon when the buffer was already at (or below) rows');
});

test('a non-destructive write never checks/emits, even if length happens to shrink', async () => {
  const sent = [];
  const buf = { active: { length: 500, rows: 24 } };
  const session = { _id: 's3', term: { buffer: buf }, writer: { _writeGeneration: 1 } };
  const context = buildContext({ sent, buf, writeAfter: () => { buf.active.length = 24; } });

  const status = await context.rawWrite(session, 'ordinary output, no RIS or ESC[3J', 'terminal-write');
  assert.equal(status, 'complete');
  assert.equal(sent.length, 0, 'only \\x1bc / \\x1b[3J payloads are treated as destructive');
});

test('the beacon is rate-limited to one per session per 5s', async () => {
  const sent = [];
  const buf = { active: { length: 500, rows: 24 } };
  const session = { _id: 's4', term: { buffer: buf }, writer: { _writeGeneration: 1 } };
  const context = buildContext({ sent, buf, writeAfter: () => { buf.active.length = 24; } });

  await context.rawWrite(session, '\x1bc\x1b[3J', 'terminal-bootstrap');
  buf.active.length = 500; // a second populated->collapsed drop within the throttle window
  await context.rawWrite(session, '\x1bc\x1b[3J', 'terminal-bootstrap');
  assert.equal(sent.length, 1, 'the second drop within 5s is not re-beaconed');
});

test('no beacon when the session is not connected (state.ws not open)', async () => {
  const sent = [];
  const buf = { active: { length: 500, rows: 24 } };
  const session = { _id: 's5', term: { buffer: buf }, writer: { _writeGeneration: 1 } };
  const context = buildContext({ sent, buf, writeAfter: () => { buf.active.length = 24; } });
  context.state.ws = { readyState: 0 };

  await context.rawWrite(session, '\x1bc\x1b[3J', 'terminal-bootstrap');
  assert.equal(sent.length, 0);
});

// A real buffer wipe must null the
// identity-seam anchor -- it has no meaning until the next attach snapshot re-establishes
// it (a stale anchor would open a hole or duplicate at the archive/live seam). Same
// funnel/harness as the beacon tests above: the SOLE site every RIS/ESC[3J write passes
// through. 'reflow' carries no identity of its own (unlike 'attach'/'terminal-bootstrap',
// see the source-exemption tests below), so it exercises the general nulling path.
test('a real buffer collapse nulls session._archiveRow0', async () => {
  const sent = [];
  const buf = { active: { length: 500, rows: 24 } };
  const session = { _id: 's6', term: { buffer: buf }, writer: { _writeGeneration: 1 }, _archiveRow0: 12345 };
  const context = buildContext({ sent, buf, writeAfter: () => { buf.active.length = 24; } });

  await context.rawWrite(session, '\x1bc\x1b[3J', 'reflow');
  assert.equal(session._archiveRow0, null, 'the identity anchor is invalidated by the real wipe');
});

test('no real drop (buffer already at rows) leaves session._archiveRow0 untouched', async () => {
  const sent = [];
  const buf = { active: { length: 24, rows: 24 } };
  const session = { _id: 's7', term: { buffer: buf }, writer: { _writeGeneration: 1 }, _archiveRow0: 999 };
  const context = buildContext({ sent, buf, writeAfter: () => { /* stays at rows -- no drop */ } });

  await context.rawWrite(session, '\x1bc\x1b[3J', 'reflow');
  assert.equal(session._archiveRow0, 999, 'no genuine drop -- the identity is still valid');
});

test('a non-destructive write never touches session._archiveRow0, even if length happens to shrink', async () => {
  const sent = [];
  const buf = { active: { length: 500, rows: 24 } };
  const session = { _id: 's8', term: { buffer: buf }, writer: { _writeGeneration: 1 }, _archiveRow0: 42 };
  const context = buildContext({ sent, buf, writeAfter: () => { buf.active.length = 24; } });

  await context.rawWrite(session, 'ordinary output, no RIS or ESC[3J', 'terminal-write');
  assert.equal(session._archiveRow0, 42, 'only a destructive write can invalidate the identity anchor');
});

test('the identity anchor is nulled by a real drop even when the session is not connected', async () => {
  const sent = [];
  const buf = { active: { length: 500, rows: 24 } };
  const session = { _id: 's9', term: { buffer: buf }, writer: { _writeGeneration: 1 }, _archiveRow0: 7 };
  const context = buildContext({ sent, buf, writeAfter: () => { buf.active.length = 24; } });
  context.state.ws = { readyState: 0 };

  await context.rawWrite(session, '\x1bc\x1b[3J', 'reflow');
  assert.equal(sent.length, 0, 'the diagnostic beacon still requires a live connection');
  assert.equal(session._archiveRow0, null, 'but the identity invalidation is unconditional -- not a diagnostic');
});

// 'attach'/'terminal-bootstrap' are the two source strings that
// carry their own fresh identity (see TERMINAL_WRITE_SOURCES_CARRYING_IDENTITY's decision
// table in runtime-15.js) -- replaces an earlier one-shot `_archiveRow0FreshForNextWrite`
// field entirely; these two tests pin the exemption directly against the real function.
test('an attach-sourced destructive write does NOT null session._archiveRow0', async () => {
  const sent = [];
  const buf = { active: { length: 500, rows: 24 } };
  const session = { _id: 's10', term: { buffer: buf }, writer: { _writeGeneration: 1 }, _archiveRow0: 321 };
  const context = buildContext({ sent, buf, writeAfter: () => { buf.active.length = 24; } });

  await context.rawWrite(session, '\x1bc\x1b[3J', 'attach');
  assert.equal(session._archiveRow0, 321, 'the attach snapshot already set this value moments ago -- must survive its own write');
});

test('a terminal-bootstrap destructive write does NOT null session._archiveRow0', async () => {
  const sent = [];
  const buf = { active: { length: 500, rows: 24 } };
  const session = { _id: 's11', term: { buffer: buf }, writer: { _writeGeneration: 1 }, _archiveRow0: 654 };
  const context = buildContext({ sent, buf, writeAfter: () => { buf.active.length = 24; } });
  await context.rawWrite(session, '\x1bc\x1b[3J', 'terminal-bootstrap');
  assert.equal(session._archiveRow0, 654, 'a bootstrap base install is always followed by an attach snapshot');
});

// A 'base' terminal-bootstrap result now
// carries its OWN worker-computed archiveRow0 (public/index.html _handleTerminalBootstrapResult
// sets s._archiveRow0 from wire.archiveRow0 immediately BEFORE this write runs) instead of relying
// on a follow-up 'attach' snapshot (an earlier rationale, since corrected -- most seed paths never
// send one). This pins the same funnel-table exemption from the OTHER side: a value the bootstrap
// itself JUST set (not a stale pre-existing one) must still survive its own destructive write.
test('a terminal-bootstrap-sourced archiveRow0 set immediately before the write survives it', async () => {
  const sent = [];
  const buf = { active: { length: 500, rows: 24 } };
  const session = { _id: 's12', term: { buffer: buf }, writer: { _writeGeneration: 1 } };
  const context = buildContext({ sent, buf, writeAfter: () => { buf.active.length = 24; } });
  // Mirrors _handleTerminalBootstrapResult's own ordering: set s._archiveRow0 from the bootstrap
  // result's own field, THEN issue the destructive write, exactly as index.html does.
  session._archiveRow0 = 11660;

  await context.rawWrite(session, '\x1bc\x1b[3J', 'terminal-bootstrap');
  assert.equal(session._archiveRow0, 11660, 'the value the bootstrap itself just set must survive its own write, without a follow-up attach');
});

// A custom parser handler (registerOscHandler/registerCsiHandler/registerDcsHandler/
// registerEscHandler) that throws would propagate out of xterm's parser loop and stop it from
// scheduling _innerWrite again -- the same dead-ack shape a throwing term.write callback causes
// (see terminal-projection-writer.test.js). Every non-vendor registration must pass its handler
// through guardParserHandler so a throw is caught, reported, and returns false instead of
// killing the parser loop.
test('every register(Osc|Csi|Dcs|Esc)Handler call in runtime-15.js passes its handler through guardParserHandler', () => {
  assert.ok(/function guardParserHandler\s*\(/.test(runtime15), 'guardParserHandler helper is missing');
  const calls = [...runtime15.matchAll(/\.register(?:Osc|Csi|Dcs|Esc)Handler\s*\(/g)];
  assert.ok(calls.length > 0, 'expected at least one parser handler registration');
  for (const call of calls) {
    const afterCallStart = call.index + call[0].length;
    // Find the matching close paren for this register*Handler( call so we can check its
    // argument list (not just the next few characters) for guardParserHandler(.
    let depth = 1;
    let index = afterCallStart;
    while (depth > 0 && index < runtime15.length) {
      if (runtime15[index] === '(') depth += 1;
      else if (runtime15[index] === ')') depth -= 1;
      index += 1;
    }
    const argsText = runtime15.slice(afterCallStart, index - 1);
    assert.ok(
      /guardParserHandler\s*\(/.test(argsText),
      `${call[0]} call does not pass its handler through guardParserHandler(: ...${argsText.slice(0, 80)}`,
    );
  }
});
