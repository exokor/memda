'use strict';
// A synthetic "Claude/Codex-like" TUI: on EVERY keystroke it repaints a full-screen view (N content
// rows) plus a bordered composer box, and parks the cursor INSIDE the box (a `│` border to its right —
// so the client's `cursorAtLineEnd` predict-guard sees a non-blank cell after the cursor, exactly like
// the real composer). Used to measure state-sync typing latency for a heavy per-keystroke redraw,
// without needing real Claude auth/tokens. Rows default to 40; override with arg[0].
const CONFIGURED_ROWS = Math.max(8, Number(process.argv[2]) || 40);
const W = 60;
let s = '';

function paint() {
  // Real TUIs repaint to the current PTY grid after SIGWINCH. Keeping the launch-time row count
  // here made a 48-row fixture write into CTM's measured 44-row browser grid after activation,
  // turning every keystroke into an artificial four-row scroll storm instead of a viewport redraw.
  const rows = Math.max(8, Number(process.stdout.rows) || CONFIGURED_ROWS);
  let o = '\x1b[2J\x1b[H'; // clear + home (full repaint, like a TUI)
  for (let i = 0; i < rows - 3; i++) o += `content line ${i} ----------------------------\r\n`;
  o += '╭' + '─'.repeat(W) + '╮\r\n';
  const inner = (' > ' + s);
  o += '│' + inner + ' '.repeat(Math.max(0, W - inner.length)) + '│\r\n';
  o += '╰' + '─'.repeat(W) + '╯';
  // Park the cursor right after the typed text, INSIDE the box (border char to its right).
  o += `\x1b[${rows - 1};${2 + (' > ' + s).length}H`;
  process.stdout.write(o);
}

try { process.stdin.setRawMode(true); } catch {}
process.stdin.resume();
process.stdin.on('data', (d) => {
  for (const ch of d.toString()) {
    if (ch === '\r' || ch === '\n') s = '';
    else if (ch === '\x7f' || ch === '\b') s = s.slice(0, -1);
    else if (ch >= ' ') s += ch;
  }
  paint();
});
paint();
setInterval(() => {}, 1e9);
