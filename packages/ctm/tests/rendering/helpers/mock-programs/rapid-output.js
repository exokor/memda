#!/usr/bin/env node
'use strict';
// Streams >1MB of output rapidly to trigger the output budget throttle.
// After all output is sent, prints ===END=== marker.
// The test verifies that after tab-switch + snapshot restore,
// the terminal shows the final state correctly.

const TARGET_BYTES = 1.2 * 1024 * 1024; // 1.2MB
let written = 0;
let lineNum = 0;

function writeBatch() {
  while (written < TARGET_BYTES) {
    lineNum++;
    const line = `LINE-${String(lineNum).padStart(6, '0')}: ${'X'.repeat(100)}\n`;
    process.stdout.write(line);
    written += line.length;
    // Yield to event loop every 10KB to simulate realistic output
    if (written % 10240 < 120) {
      setImmediate(writeBatch);
      return;
    }
  }
  // Final marker
  process.stdout.write('\n===END===\n');
  // Keep alive — test will kill session when done
  setInterval(() => {}, 60000);
  setTimeout(() => process.exit(0), 120000);
}

// `--start-when-file=<path>`: print RAPID-READY, then hold the burst until <path>
// exists. A test that asserts LIVE-output behaviour (flow-control backpressure)
// needs the viewer attached before the 1.2MB is produced; otherwise, under host
// load, the whole burst finishes before the client bootstraps and arrives as a
// seed snapshot, which is exempt from backpressure. A file gate (not stdin) keeps
// the release from counting as recent user input, which suppresses new pauses.
const gateArg = process.argv.find((a) => a.startsWith('--start-when-file='));
if (gateArg) {
  const gatePath = gateArg.slice('--start-when-file='.length);
  process.stdout.write('RAPID-READY\n');
  const poll = setInterval(() => {
    if (!require('fs').existsSync(gatePath)) return;
    clearInterval(poll);
    writeBatch();
  }, 20);
} else {
  writeBatch();
}
