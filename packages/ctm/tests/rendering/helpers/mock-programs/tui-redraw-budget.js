#!/usr/bin/env node
'use strict';
// Simulates Ink TUI redraws interleaved with heavy output to trigger
// CTM's output budget mechanism. Tests that cursor-up + clear + redraw
// sequences survive budget drops without duplicating content.
//
// Pattern: Ink renders a status block (3 lines), then heavy output
// pushes the budget over 64KB, then Ink redraws the status.
// If cursor-up sequences get dropped, the redraw appends below
// instead of overwriting, producing visible duplication.

const cols = process.stdout.columns || 120;

// Ink-style status block: uses cursor-up + clear-to-end to overwrite in place.
let statusBlockLines = 3;
let renderCount = 0;

function renderStatusBlock(label, detail) {
  renderCount++;
  // Move cursor up to start of status block (skip on first render)
  if (renderCount > 1) {
    process.stdout.write(`\x1b[${statusBlockLines}A`); // cursor up N lines
  }
  // Clear from cursor to end of screen
  process.stdout.write('\x1b[J');
  // Write new status block
  const lines = [
    `\x1b[1m+ ${label}\x1b[0m (render #${renderCount})`,
    `  \x1b[2m${detail}\x1b[0m`,
    `\x1b[2m> esc to interrupt\x1b[0m`,
  ];
  process.stdout.write(lines.join('\r\n') + '\r\n');
  statusBlockLines = lines.length;
}

// Phase 1: Initial render
renderStatusBlock('Searching...', 'reading 1 file');
process.stdout.write('===TUI_PHASE1===\r\n');

// Phase 2: Generate heavy output to trigger budget (>64KB)
setTimeout(() => {
  // First, "finish" the search — render new status
  renderStatusBlock('Thinking...', '1.2k tokens');

  // Emit a large Claude-style response that exceeds 64KB budget.
  // This pushes through the budget and causes frames to drop.
  // 800 lines * ~134 bytes = ~107KB > 64KB budget.
  const responseLine = 'The implementation looks correct. '.repeat(4) + '\r\n';
  let totalBytes = 0;
  for (let i = 0; i < 800; i++) {
    process.stdout.write(responseLine);
    totalBytes += responseLine.length;
  }

  // Phase 3: After heavy output, Ink redraws the status block.
  // If budget dropped the earlier cursor-up sequences, this redraw's
  // cursor-up won't go far enough — it'll append below instead of overwriting.
  setTimeout(() => {
    renderStatusBlock('Searching...', 'pattern in 2 files');

    // More output
    for (let i = 0; i < 50; i++) {
      process.stdout.write('Additional analysis line ' + i + '\r\n');
    }

    // Final status render
    setTimeout(() => {
      renderStatusBlock('Done', 'completed successfully');
      process.stdout.write('===TUI_COMPLETE===\r\n');
      // Keep alive for test assertions
      setTimeout(() => process.exit(0), 120000);
    }, 200);
  }, 100);
}, 500);
