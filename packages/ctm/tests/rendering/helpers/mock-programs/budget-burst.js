'use strict';
// Mock: produce multiple bursts of heavy output with short gaps.
// Simulates Claude Code processing multiple tool results in succession —
// each burst exceeds the 64KB output budget, triggering budget suppression.
// After all bursts, writes a final marker that MUST be visible.

const BURST_SIZE = 80000; // 80KB per burst (exceeds 64KB budget)
const BURST_COUNT = 5;
const GAP_MS = 300; // 300ms gap between bursts (< 2s grace period)

let burst = 0;

function writeBurst() {
  burst++;
  process.stdout.write(`\n===BURST_${burst}_START===\n`);

  // Write ~80KB of formatted output (simulating a tool result)
  const line = `[burst ${burst}] ${'x'.repeat(78)}\n`;
  const linesNeeded = Math.ceil(BURST_SIZE / line.length);
  for (let i = 0; i < linesNeeded; i++) {
    process.stdout.write(line);
  }

  process.stdout.write(`===BURST_${burst}_END===\n`);

  if (burst < BURST_COUNT) {
    setTimeout(writeBurst, GAP_MS);
  } else {
    // Final marker — this MUST be visible after all bursts complete
    setTimeout(() => {
      process.stdout.write('\n===ALL_BURSTS_DONE===\n');
      process.stdout.write('Final output after all budget-exceeding bursts.\n');
      process.stdout.write('===FINAL_MARKER===\n');
      // Keep alive
      setInterval(() => {}, 60000);
    }, 500);
  }
}

writeBurst();

// Safety exit
setTimeout(() => process.exit(0), 120000);
