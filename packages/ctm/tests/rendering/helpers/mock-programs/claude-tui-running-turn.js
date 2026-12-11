#!/usr/bin/env node
'use strict';
// Simulates the Claude Code live-turn TUI pattern observed in user screenshots:
//  - A "sticky" status block at the bottom: spinner line + task list with
//    mutating state (✓ / ■ / □) and strikethrough on completed items.
//  - Continuous cursor-up + clear + redraw of that block on an interval.
//  - Between redraws: "tool output" lines appended above, pushing the block
//    down relative to older buffer content.
//  - Fold indicators `⎿` for collapsed tool output with "+N lines" teaser.
//
// These are the exact sequences xterm.js sees from a long Claude Code turn
// that mutates its UI hundreds of times while CTM's output-budget throttler
// is doing its thing. If any cursor-up frame is dropped or reordered, the
// result is duplicate spinner lines / orphaned task items / box-char drift.

const COLS = process.stdout.columns || 120;

// Sticky block height (lines rendered per tick):
//   spinner line + blank + 4 task lines + blank + "esc to interrupt"
const STICKY_LINES = 8;

let renderCount = 0;
let tokenCount = 0;
const spinners = ['✻', '◐', '◓', '◑', '◒', '◐', '◓', '◑'];

// Mutating task list — starts with 2 done, 1 in-progress, 1 pending.
// Tick 5: task 3 completes, task 4 starts.
// Tick 10: task 4 completes.
const tasks = [
  { state: '✓', label: 'Design multi-tab stress test', strike: true },
  { state: '✓', label: 'Write mock programs for fold-indicator test', strike: true },
  { state: '■', label: 'Run thorough rendering tests', strike: false },
  { state: '□', label: 'Report rendering misforms found', strike: false },
];

function renderStickyBlock() {
  renderCount++;
  tokenCount += 220 + Math.floor(Math.random() * 380);

  // Move cursor up to start of sticky block (skip on first render) then clear-to-end.
  if (renderCount > 1) {
    process.stdout.write(`\x1b[${STICKY_LINES}A`);
  }
  process.stdout.write('\x1b[J');

  const spinner = spinners[renderCount % spinners.length];
  const elapsed = `${Math.floor(renderCount / 2)}m ${(renderCount * 3) % 60}s`;
  const kTokens = (tokenCount / 1000).toFixed(1);

  const lines = [];
  // Spinner line — Claude Code format: "✻ Running... (Xm Ys · ↓ Nk tokens · thought for Zs)"
  lines.push(`${spinner} \x1b[1mRunning thorough rendering tests...\x1b[0m (${elapsed} · ↓ ${kTokens}k tokens · thought for 23s)`);
  lines.push('');
  for (const t of tasks) {
    if (t.strike) {
      // Strikethrough + dim for completed tasks (SGR 9 = crossed out, 2 = dim)
      lines.push(`    ✔ \x1b[2m\x1b[9m${t.label}\x1b[0m`);
    } else if (t.state === '■') {
      // In-progress — bold + red-ish (33 = yellow works on all themes)
      lines.push(`    \x1b[1m\x1b[33m■\x1b[0m \x1b[1m${t.label}\x1b[0m`);
    } else {
      lines.push(`    □ \x1b[2m${t.label}\x1b[0m`);
    }
  }
  lines.push('');
  lines.push('\x1b[2m> esc to interrupt\x1b[0m');

  process.stdout.write(lines.join('\r\n') + '\r\n');
}

// Emit marker BEFORE any sticky block so it lands DURABLY in scrollback.
//
// CRITICAL (root cause of prior flake): the live block re-anchors every tick
// with `\x1b[<STICKY_LINES>A` (cursor up) + `\x1b[J` (erase cursor-to-end).
// `\x1b[J` (ED mode 0) erases within the VIEWPORT only — content scrolled
// above the viewport top (i.e. real scrollback) is untouchable. The old layout
// kept ===STICKY_INIT=== at row 1 of the viewport with only a 1-row gap, so a
// cursor-up that clamps to the top followed by clear-to-end repeatedly WIPED
// the marker. The test then timed out waiting for a marker that no longer
// existed (and the mock completes during createSession's ~5 s window, so the
// test never observed the transient marker even once).
//
// Fix: push the marker fully ABOVE the viewport into scrollback before any
// live-block render. A screenful + slack of newlines forces the terminal to
// scroll the marker into scrollback, where no erase-in-display can reach it.
// The default render terminal is ~30 rows; 48 newlines guarantees the scroll
// regardless of exact dims, while xterm's 10000-row scrollback retains it for
// the whole run.
const SCROLL_MARKER_OUT_OF_VIEWPORT = 48;
process.stdout.write('===STICKY_INIT===\r\n' + '\r\n'.repeat(SCROLL_MARKER_OUT_OF_VIEWPORT));
renderStickyBlock();

// Emulate Ink's <Static>-style append: clear the live block, write
// scrollback content, then re-render the live block below. Real Claude
// Code does this so live-block updates and streaming output don't
// interleave visually.
function appendAboveLiveBlock(contentLines) {
  // Clear the sticky block: cursor up N, clear to end of screen.
  process.stdout.write(`\x1b[${STICKY_LINES}A\x1b[J`);
  for (const line of contentLines) process.stdout.write(line + '\r\n');
  renderStickyBlock();
}

// Main loop — interleaves tool-output bursts with sticky-block updates.
let tick = 0;
const MAX_TICKS = 14;
const interval = setInterval(() => {
  tick++;

  // Every 3 ticks, append a burst of "tool output" ABOVE the sticky block
  // using the Ink-style clear-append-re-render pattern.
  if (tick % 3 === 0) {
    appendAboveLiveBlock([
      `\x1b[36m●\x1b[0m Bash(node tests/rendering/helpers/mock-programs/tool-sim-${tick}.js)`,
      `  ⎿  "rows": 43,`,
      `     "overflow": -7,`,
      `     "isClipped": false`,
      `  ⎿  +38 lines (ctrl+o to expand)`,
    ]);
    // appendAboveLiveBlock already re-rendered the sticky block; skip the
    // plain renderStickyBlock() below for this tick.
    if (tick === MAX_TICKS) {
      clearInterval(interval);
    }
    return;
  }

  // Mutate the task list at specific ticks.
  if (tick === 5) {
    tasks[2].state = '✔';
    tasks[2].strike = true;
    tasks[3].state = '■';
  }
  if (tick === 10) {
    tasks[3].state = '✔';
    tasks[3].strike = true;
  }

  renderStickyBlock();

  if (tick >= MAX_TICKS) {
    clearInterval(interval);
    // Final render: all tasks done, no spinner.
    process.stdout.write(`\x1b[${STICKY_LINES}A\x1b[J`);
    const finalLines = [
      `\x1b[32m✔\x1b[0m \x1b[1mAll rendering tests passed.\x1b[0m (final run)`,
      '',
      ...tasks.map(t => `    ✔ \x1b[2m\x1b[9m${t.label}\x1b[0m`),
      '',
      '',
    ];
    process.stdout.write(finalLines.join('\r\n') + '\r\n');
    process.stdout.write('===STICKY_DONE===\r\n');
  }
}, 350);

// Safety auto-exit after 60s in case the test harness hangs.
setTimeout(() => { try { clearInterval(interval); } catch {} process.exit(0); }, 60000);
