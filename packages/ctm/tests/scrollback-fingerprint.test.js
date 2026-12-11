// TDD for the scrollback-content-aware fingerprint: a stranded scrollback fragment that
// persists under the in-place keyframe path.
//
// Root cause: the terminal fingerprint hashed only the VISIBLE grid + scrollback LENGTH,
// never scrollback CONTENT. A stranded fragment CHA-clamped IN-PLACE into a scrollback row
// (e.g. `\x1b[30G─` — a stray rule char dropped at a high column, NO new line) leaves both
// the viewport AND the row count (scrollbackLen) unchanged. So the fingerprint MATCHED, and
// Option A's keyframe idempotency-skip skipped applying the clean keyframe → garble never healed.
//
// Fix: fold a bounded recent-scrollback CONTENT tail into fingerprintRows, symmetrically on
// server (lib/terminal-fingerprint.js + headless-term-service.viewportFingerprint) and client
// (public/js/terminal-reconciler.js).

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { Terminal } = require('@xterm/headless');
const { fingerprintRows } = require('../lib/terminal-fingerprint');
const { viewportFingerprint } = require('../lib/headless-term-service');

// ---- 1. pure fingerprintRows: scrollback CONTENT must matter ----
test('fingerprintRows: identical viewport but different scrollback tail → different fp', () => {
  const viewport = ['prompt> ready', 'idle'];
  const meta = { cols: 40, rows: 2, scrollbackLen: 300 };
  const clean = fingerprintRows(viewport, { ...meta, scrollbackTail: ['│ have you updated the rule', 'normal history line'] });
  const baked = fingerprintRows(viewport, { ...meta, scrollbackTail: ['│ have you updated   ─', 'normal history line'] });
  assert.notStrictEqual(clean, baked, 'a stranded fragment in the scrollback tail must change the fingerprint');
});

test('fingerprintRows: identical viewport AND identical scrollback tail → same fp (no false flash)', () => {
  const viewport = ['prompt> ready', 'idle'];
  const tail = ['line a', 'line b', 'line c'];
  const meta = { cols: 40, rows: 2, scrollbackLen: 300, scrollbackTail: tail };
  assert.strictEqual(fingerprintRows(viewport, meta), fingerprintRows(viewport, { ...meta, scrollbackTail: tail.slice() }),
    'identical content must produce identical fingerprints (else the keyframe repaints/flashes when clean)');
});

test('fingerprintRows: a tail row can never collide with a viewport row at the same index', () => {
  const a = fingerprintRows(['X'], { cols: 4, rows: 1, scrollbackLen: 1, scrollbackTail: [] });
  const b = fingerprintRows([''], { cols: 4, rows: 1, scrollbackLen: 1, scrollbackTail: ['X'] });
  assert.notStrictEqual(a, b, 'viewport vs scrollback-tail rows must be namespaced in the hash');
});

test('fingerprintRows: absent scrollbackTail behaves like the old viewport+len fingerprint', () => {
  // Back-compat sanity: omitting the tail must not throw and must still distinguish viewports.
  const a = fingerprintRows(['hello'], { cols: 10, rows: 1, scrollbackLen: 0 });
  const b = fingerprintRows(['world'], { cols: 10, rows: 1, scrollbackLen: 0 });
  assert.notStrictEqual(a, b);
  assert.strictEqual(a, fingerprintRows(['hello'], { cols: 10, rows: 1, scrollbackLen: 0 }));
});

// ---- 2. end-to-end with real @xterm/headless: SAME-LENGTH in-place scrollback corruption ----
const NARROW = 40, ROWS = 12;
const write = (t, s) => new Promise((r) => t.write(s, r));
function mk(cols) { return new Terminal({ cols, rows: ROWS, allowProposedApi: true, scrollback: 1000 }); }
const viewportText = (t) => { const b = t.buffer.active; const o = []; for (let i = 0; i < ROWS; i++) { const ln = b.getLine(b.viewportY + i); o.push(ln ? ln.translateToString(true).replace(/\s+$/, '') : ''); } return o.join('\n'); };

// 17 logical lines (rows=12 → ~5 scroll into history); optionally CHA-clamp a stray rule char
// IN-PLACE into line 1 (no newline added → identical row count), the stranded-fragment signature.
function body(corrupt) {
  let s = '';
  for (let i = 0; i < 17; i++) {
    s += (i === 1 && corrupt) ? `row ${i} text\x1b[30G─\r\n` : `row ${i} text\r\n`;
  }
  return s;
}

test('viewportFingerprint: in-place scrollback corruption (same row count, viewport clean) diverges', async () => {
  const clean = mk(NARROW); await write(clean, body(false));
  const baked = mk(NARROW); await write(baked, body(true));

  // The exact case the old fingerprint could not see: identical row count AND identical viewport.
  assert.strictEqual(baked.buffer.active.length, clean.buffer.active.length, 'precondition: identical row counts (scrollbackLen matches)');
  assert.strictEqual(viewportText(baked), viewportText(clean), 'precondition: viewports identical (corruption is in scrollback)');

  assert.notStrictEqual(viewportFingerprint(baked), viewportFingerprint(clean),
    'scrollback-aware fingerprint must detect the in-place scrollback corruption despite a matching viewport+length');
});

test('viewportFingerprint: two clean identical terminals match (no false divergence)', async () => {
  const a = mk(NARROW); const b = mk(NARROW);
  await write(a, body(false));
  await write(b, body(false));
  assert.strictEqual(viewportFingerprint(a), viewportFingerprint(b),
    'identical content (viewport + scrollback) must match — no spurious keyframe repaint/flash');
});

// ---- 3. client↔server fingerprint parity on a REAL terminal with baked scrollback content ----
test('client clientFingerprint === server viewportFingerprint on the same real buffer (incl. scrollback tail)', async () => {
  const fs = require('node:fs'); const path = require('node:path'); const vm = require('node:vm');
  const sandbox = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/terminal-reconciler.js'), 'utf8'), sandbox);
  const clientFingerprint = sandbox.window.TerminalReconciler.clientFingerprint;
  // A real @xterm/headless Terminal exposes the same buffer.active API the client reads, so we can
  // feed ONE terminal (with a baked in-scrollback fragment) to BOTH implementations and assert parity.
  const term = mk(NARROW);
  await write(term, body(true));
  assert.strictEqual(clientFingerprint(term), viewportFingerprint(term),
    'client and server fingerprints must be byte-identical (incl. the scrollback tail) or the keyframe skip desyncs');
});
