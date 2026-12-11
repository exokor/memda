#!/usr/bin/env node
'use strict';
// Reproduces a reported budget-snapshot race: a Claude
// Code turn where CTM's 64KB output budget triggered a snapshot, and writes
// straddling the snapshot window either vanished (grace-phase redraws lost)
// or duplicated in scrollback (pre-snapshot bytes replayed after the
// authoritative snapshot reset).
//
// CTM's output-budget path (server.js): when a single flush batch crosses
// 64KB, raw WS output is suppressed for a 200ms cooldown, then a clean
// snapshot is serialized from the headless worker and sent to clients.
//
// Two bugs this mock hunts (both now fixed):
//   (a) Block-level duplication: client's in-flight chunkedWrite continued
//       pouring pre-snapshot bytes into the terminal after term.reset(),
//       leaving BASELINE/COOLDOWN/GRACE each visible at two row-groups.
//   (b) Silent drop of post-capture writes: bytes arriving between the
//       serialize request being posted to the worker and the snapshot being
//       delivered to clients were dropped — grace-phase cursor-addressed
//       redraws vanished, leaving the client stuck on cooldown-era state.
//
// Timeline:
//   1. 72KB burst (exceeds 64KB budget, triggers cooldown).
//   2. Clear-screen + paint baseline at rows 5/6/7/15 (partial-column writes,
//      left intact to preserve the old user-visible symptom of stale tails).
//   3. T=50ms (during cooldown): Ink-style \x1b[H\x1b[J + full redraw with
//      cooldown content. These writes feed the headless term and should end
//      up in the snapshot.
//   4. T=~250ms: cooldown expires, serialize posted to worker, snapshot sent.
//   5. T=500ms (post-serialize-request window): grace-phase redraw. Must
//      reach the client via the server's post-snapshot buffer.
//   6. T=2800ms: RACE_DONE marker emitted past all race windows.
//
// Pass condition: each marker appears at most once in the client buffer, and
// the final row-5 content is '* FINAL' (grace-era), not '* Imp fs.js'
// (cooldown-era).

function csi(s) { return '\x1b[' + s; }

// 1. Fire the burst FIRST — primes _outputBudgetUsed > 64KB.
const BURST_LINES = 900;
const BURST_LINE = 'X'.repeat(80) + '\n';
for (let i = 0; i < BURST_LINES; i++) process.stdout.write(BURST_LINE);
process.stdout.write('=== BURST DONE ===\r\n');

// 2. Immediately clear + paint baseline in the viewport. This all happens
//    WHILE budget is still pending (cooldown hasn't elapsed).
process.stdout.write(csi('2J'));          // clear entire screen
process.stdout.write(csi('H'));           // cursor home
process.stdout.write('=== BASELINE ===\r\n');
process.stdout.write(csi('5;1H'));        // row 5
process.stdout.write(' '.repeat(40) + '|o120s' + '+'.repeat(30) + '---');
process.stdout.write(csi('6;1H'));
process.stdout.write(' '.repeat(40) + '| 190 ' + '+'.repeat(30));
process.stdout.write(csi('7;1H'));
process.stdout.write('      i     e          e      d');
// Park cursor OUT of the active re-render zone.
process.stdout.write(csi('15;1H'));

// 3. During cooldown (budget still pending): Ink-style redraw — cursor home +
//    clear-to-end-of-screen, then full redraw. This matches real Claude Code's
//    <Static>/<Box> rendering pattern: each tick wipes the live block before
//    re-drawing it. Without the clear, leftover baseline chars at col 40+ would
//    survive the partial-column overwrite — that's terminal emulation 101, not
//    a CTM bug. The budget-race bug we're hunting is: does the full redraw
//    REACH the client at all?
setTimeout(() => {
  process.stdout.write(csi('H') + csi('J'));           // home + clear-to-end-of-screen
  process.stdout.write('=== BASELINE ===\r\n');         // re-paint static header
  process.stdout.write(csi('5;1H') + '* Imp fs.js');
  process.stdout.write(csi('6;1H') + '└ test.js');
  process.stdout.write(csi('7;1H') + '  285 ins');
  process.stdout.write(csi('15;1H'));
  process.stdout.write('=== COOLDOWN DONE ===\r\n');
}, 50);

// 4. Past the snapshot (200ms cooldown elapses around T=200ms): same Ink-style
//    redraw — home + clear + re-paint. Grace writes here MUST reach the client
//    after the snapshot lands; any race that drops them leaves the client
//    stuck on cooldown-era content.
setTimeout(() => {
  process.stdout.write(csi('H') + csi('J'));
  process.stdout.write('=== BASELINE ===\r\n');
  process.stdout.write(csi('5;1H') + '* FINAL');
  process.stdout.write(csi('6;1H') + '└ final');
  process.stdout.write(csi('7;1H') + '  final');
  process.stdout.write(csi('16;1H'));
  process.stdout.write('=== GRACE DONE ===\r\n');
}, 500);

// 5. Final marker far below the re-render zone, after grace fully expires.
setTimeout(() => {
  process.stdout.write(csi('20;1H'));
  process.stdout.write('=== RACE_DONE ===\r\n');
}, 2800);

// Stay alive so the tab doesn't auto-exit.
setInterval(() => {}, 3600000);
// Safety exit after 60s.
setTimeout(() => process.exit(0), 60000);
