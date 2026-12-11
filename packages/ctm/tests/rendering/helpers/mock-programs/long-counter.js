#!/usr/bin/env node
'use strict';
// Monotonic counter for soak testing.
// Prints an incrementing counter + timestamp every second.
// Tests verify the counter is always increasing (no gaps, no duplicates).

let count = 0;
const interval = setInterval(() => {
  count++;
  const ts = new Date().toISOString();
  process.stdout.write(`COUNT:${count} TIME:${ts}\n`);
}, 1000);

process.stdout.write('long-counter started\n');

process.on('SIGTERM', () => {
  clearInterval(interval);
  process.stdout.write(`long-counter stopped at ${count}\n`);
  process.exit(0);
});

// Safety exit after 1 hour
setTimeout(() => {
  clearInterval(interval);
  process.exit(0);
}, 3600000);
