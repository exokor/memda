'use strict';
// Red-first unit guard for lib/mirror-alt-enter-observer.js. A real @xterm/headless Terminal drives the
// genuine CSI `?h` parser hook (same pattern as tests/scrollback-archive-capture.test.js),
// not a stub -- the diagnostic reads term.buffer.normal before xterm applies the switch.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Terminal } = require('@xterm/headless');
const { attachAltEnterObserver } = require('../lib/mirror-alt-enter-observer');
const { CONTENT_SEAM_TEXT } = require('../lib/codex-rollout-snapshot');

function write(term, data) {
  return new Promise((resolve) => term.write(data, resolve));
}

function lines(n, prefix = 'row') {
  let out = '';
  for (let i = 0; i < n; i++) out += `${prefix}-${i}\r\n`;
  return out;
}

test('seed 100 rows + seam marker, then ?1049h -> exactly one event, covered>0, coversSeamMarker:true, seeded reflects isSeeded()', async () => {
  const term = new Terminal({ cols: 40, rows: 45, scrollback: 2000, allowProposedApi: true });
  const diags = [];
  let seeded = true;
  const observer = attachAltEnterObserver(term, {
    sessionId: 'sess-0a',
    isSeeded: () => seeded,
    recordDiagnostic: (event, details) => diags.push({ event, details }),
  });
  await write(term, lines(100));
  await write(term, `${CONTENT_SEAM_TEXT}\r\n`);
  await write(term, '\x1b[?1049h');
  assert.equal(diags.length, 1);
  assert.equal(diags[0].event, 'mirror-alt-enter-covered-rows');
  assert.equal(diags[0].details.sessionId, 'sess-0a');
  assert.ok(diags[0].details.coveredNonBlankRows > 0, `expected coveredNonBlankRows > 0, got ${diags[0].details.coveredNonBlankRows}`);
  assert.equal(diags[0].details.coversSeamMarker, true);
  assert.equal(diags[0].details.seeded, true);
  observer.dispose();
  term.dispose();
});

test('(seeded:false): isSeeded() false is reflected verbatim', async () => {
  const term = new Terminal({ cols: 40, rows: 45, scrollback: 2000, allowProposedApi: true });
  const diags = [];
  const observer = attachAltEnterObserver(term, {
    sessionId: 'sess-0a2',
    isSeeded: () => false,
    recordDiagnostic: (event, details) => diags.push(details),
  });
  await write(term, lines(100));
  await write(term, `${CONTENT_SEAM_TEXT}\r\n`);
  await write(term, '\x1b[?1049h');
  assert.equal(diags.length, 1);
  assert.equal(diags[0].seeded, false);
  observer.dispose();
  term.dispose();
});

test('a second ?1049h while already alternate emits nothing; ?1049l then ?1049h emits again', async () => {
  const term = new Terminal({ cols: 40, rows: 45, scrollback: 2000, allowProposedApi: true });
  const diags = [];
  const observer = attachAltEnterObserver(term, {
    sessionId: 'sess-0b',
    isSeeded: () => true,
    recordDiagnostic: (event, details) => diags.push(details),
  });
  await write(term, lines(100));
  await write(term, '\x1b[?1049h');
  assert.equal(diags.length, 1);
  await write(term, '\x1b[?1049h');
  assert.equal(diags.length, 1, 'no new event while already alternate');
  await write(term, '\x1b[?1049l');
  await write(term, '\x1b[?1049h');
  assert.equal(diags.length, 2, 'one more event after leaving and re-entering alt screen');
  observer.dispose();
  term.dispose();
});

test('the handler never consumes the sequence, and no-op cases emit nothing', async () => {
  const term = new Terminal({ cols: 40, rows: 45, scrollback: 2000, allowProposedApi: true });
  const diags = [];
  const observer = attachAltEnterObserver(term, {
    sessionId: 'sess-0c',
    isSeeded: () => false,
    recordDiagnostic: (event, details) => diags.push(details),
  });
  await write(term, lines(100));
  await write(term, '\x1b[?1049h');
  assert.equal(term.buffer.active.type, 'alternate', 'sequence must still be applied (not consumed)');
  assert.equal(diags.length, 1);
  observer.dispose();
  term.dispose();
});

test('blank normal screen -> no event', async () => {
  const term = new Terminal({ cols: 40, rows: 45, scrollback: 2000, allowProposedApi: true });
  const diags = [];
  const observer = attachAltEnterObserver(term, {
    sessionId: 'sess-0c-blank',
    isSeeded: () => false,
    recordDiagnostic: (event, details) => diags.push(details),
  });
  await write(term, '\x1b[?1049h');
  assert.equal(diags.length, 0);
  assert.equal(term.buffer.active.type, 'alternate');
  observer.dispose();
  term.dispose();
});

test('an unrelated private mode (?25h) -> no event', async () => {
  const term = new Terminal({ cols: 40, rows: 45, scrollback: 2000, allowProposedApi: true });
  const diags = [];
  const observer = attachAltEnterObserver(term, {
    sessionId: 'sess-0c-other-mode',
    isSeeded: () => false,
    recordDiagnostic: (event, details) => diags.push(details),
  });
  await write(term, lines(100));
  await write(term, '\x1b[?25h');
  assert.equal(diags.length, 0);
  assert.equal(term.buffer.active.type, 'normal');
  observer.dispose();
  term.dispose();
});

test('dispose() stops future events', async () => {
  const term = new Terminal({ cols: 40, rows: 45, scrollback: 2000, allowProposedApi: true });
  const diags = [];
  const observer = attachAltEnterObserver(term, {
    sessionId: 'sess-0c-dispose',
    isSeeded: () => false,
    recordDiagnostic: (event, details) => diags.push(details),
  });
  await write(term, lines(100));
  observer.dispose();
  await write(term, '\x1b[?1049h');
  assert.equal(diags.length, 0);
  term.dispose();
});

// Source pin: the worker->server diagnostic relay (server.js) must allowlist all three
// headless diagnostic types through the same recordSessionDiagnostic body -- a renamed
// or dropped entry should fail this test loudly rather than silently drop the diagnostic
// (same pin style as tests/ack-stall-autoheal-wiring.test.js's server-source reads).
test('server.js relays scrollback-archive-blank-burst, scrollback-archive-clear-unavailable, and mirror-alt-enter-covered-rows via one allowlisted Set', () => {
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const setMatch = server.match(/const RELAYED_HEADLESS_DIAGNOSTIC_TYPES = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(setMatch, 'expected a RELAYED_HEADLESS_DIAGNOSTIC_TYPES allowlist in server.js');
  const setBody = setMatch[1];
  for (const type of ['scrollback-archive-blank-burst', 'scrollback-archive-clear-unavailable', 'mirror-alt-enter-covered-rows']) {
    assert.ok(setBody.includes(`'${type}'`), `expected '${type}' in RELAYED_HEADLESS_DIAGNOSTIC_TYPES`);
  }
  assert.match(
    server,
    /if \(RELAYED_HEADLESS_DIAGNOSTIC_TYPES\.has\(msg\.type\)\) \{[\s\S]{0,200}recordSessionDiagnostic\(msg\.sessionId, msg\.type, details\);/,
    'expected the relay branch to forward msg.type (not a hardcoded single event name) to recordSessionDiagnostic',
  );
});
