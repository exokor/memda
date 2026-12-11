// Byte-level regression for the invariant the scrollback-garble fix depends on:
// when wide-authored bytes get written into a NARROWER client terminal (the
// multi-viewer / resize-race CHA-clamp case), stranded-fragment garble bakes into
// the buffer — and a full RESET + restore from a snapshot serialized at the client's
// width (what handleReconcile + _restoreSnapshotData do, fed by the clean server
// headless) SCRUBS that garble WITHOUT a SIGWINCH, so it cannot re-emit/duplicate
// the just-finished content (the old redraw-everywhere dup bug).
//
// This is the @xterm/headless proof that motivated the fix in public/index.html
// (_claudeScrollbackHasStrandedRightFragment → reconcile). Pure JS/wasm, no CTM
// server, no browser, no sqlite.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { Terminal } = require('@xterm/headless');
const { SerializeAddon } = require('@xterm/addon-serialize');

const WIDE = 80;   // the width the bytes are authored for (the PTY/primary width)
const NARROW = 40; // a viewer that was at a different width when the bytes arrived

function mkTerm(cols, rows = 12) {
  const t = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 1000 });
  const ser = new SerializeAddon();
  t.loadAddon(ser);
  return { t, ser };
}
const write = (t, s) => new Promise((r) => t.write(s, r));
function dump(t) {
  const b = t.buffer.active;
  const out = [];
  for (let i = 0; i < b.length; i++) {
    const ln = b.getLine(i);
    if (ln) { const s = ln.translateToString(true); if (s.length) out.push(s); }
  }
  return out;
}
// CHA-clamp stranded-fragment signature: content, a wide blank gap, then a tiny
// tail or a rule remnant marooned on the right.
function strandedCount(lines) {
  let n = 0;
  for (const ln of lines) {
    if (/\S {4,}\S{1,3}$/.test(ln)) n++;
    if (/\S {4,}[─━═]+\s*$/.test(ln)) n++;
  }
  return n;
}
function authoredWide() {
  const cha = (col) => `\x1b[${col}G`;
  return [
    'Tip: Use /agents to optimize specific tasks. Eg. Architect, Writer\r\n',
    'second line of finished output that will scroll into history here\r\n',
    `╭${'─'.repeat(6)} ctm-example-remediation ${cha(WIDE)}─\r\n`,
    `│ have you updated the rule ctm-perf?${cha(WIDE)}│\r\n`,
  ].join('');
}

test('reconcile (reset+restore from clean headless) scrubs baked width-garble without duplicating', async () => {
  // Server-authoritative headless mirror at the WIDE PTY width — always fed bytes at
  // its own width, so it is structurally clean.
  const { t: head, ser: headSer } = mkTerm(WIDE);
  await write(head, authoredWide());

  // A viewer at NARROW when the WIDE-authored bytes arrive → bakes garble.
  const { t: client } = mkTerm(NARROW);
  await write(client, headSer.serialize());
  const baked = dump(client);
  assert.ok(strandedCount(baked) > 0, 'wide-into-narrow must bake stranded-fragment garble');

  // BAD path: a SIGWINCH re-emit appended without a reset duplicates content.
  await write(client, 'Tip: Use /agents to optimize specific tasks. Eg. Architect, Writer\r\n');
  assert.ok(dump(client).filter((l) => l.includes('Writer')).length > 1, 'append-without-reset duplicates (the redraw dup bug)');

  // FIX path: resize the clean headless to the client width, serialize, RESET the
  // client, restore. The garble is scrubbed and the content appears exactly once.
  head.resize(NARROW, head.rows);
  await new Promise((r) => setTimeout(r, 0));
  const cleanNarrow = headSer.serialize();
  client.reset();
  await write(client, cleanNarrow);
  const healed = dump(client);
  assert.equal(strandedCount(healed), 0, 'reset+restore from the clean headless must scrub all stranded fragments');
  assert.equal(healed.filter((l) => l.includes('Writer')).length, 1, 'reconcile must NOT duplicate the just-finished content');
});
