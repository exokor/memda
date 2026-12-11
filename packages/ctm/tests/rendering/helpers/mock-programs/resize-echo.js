#!/usr/bin/env node
'use strict';
// Prints terminal dimensions on startup and whenever SIGWINCH is received.
// Used to verify that resize propagation from client -> server -> PTY works.

function printDimensions() {
  const cols = process.stdout.columns || '?';
  const rows = process.stdout.rows || '?';
  process.stdout.write(`DIMS:${cols}x${rows}\n`);
}

process.stdout.write('resize-echo started\n');
printDimensions();

process.on('SIGWINCH', () => {
  printDimensions();
});

// Keep alive — test will kill us
setInterval(() => {}, 60000);

// Safety exit
setTimeout(() => {
  process.stdout.write('resize-echo timeout\n');
  process.exit(0);
}, 120000);
