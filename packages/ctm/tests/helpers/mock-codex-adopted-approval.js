#!/usr/bin/env node
'use strict';

// A synthetic Codex screen that emits nothing between its initial prompt and
// input. The displayed command is never executed. All receipts are fixture-owned.
const fs = require('node:fs');
const [readyFile, keysFile, command = 'ls /tmp', marker = 'adopted-fixture'] = process.argv.slice(2);
if (!readyFile || !keysFile) throw new Error('ready and input receipt paths are required');
process.stdin.setRawMode?.(true);
process.stdin.resume();
const frame = [
  '\x1b[2J\x1b[H', marker, 'Would you like to run the following command?', '',
  'Environment: local', '', 'Reason: Inspect a local fixture', '', `$ ${command}`, '',
  '› 1. Yes, proceed (y)', '  2. No, and tell Codex what to do differently (esc)', '',
  'Press enter to confirm or esc to cancel',
].join('\r\n');
// Publish the receipt atomically: the test polls existsSync(readyFile) and then
// parses it, so a plain writeFileSync could let it read an empty, half-written
// file ("Unexpected end of JSON input").
process.stdout.write(frame, () => {
  const tmp = `${readyFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, marker }));
  fs.renameSync(tmp, readyFile);
});
let submitted = false;
process.stdin.on('data', (data) => {
  fs.appendFileSync(keysFile, `${JSON.stringify(data.toString())}\n`);
  if (submitted || !data.includes(0x79)) return;
  submitted = true;
  process.stdout.write([
    '\x1b[2J\x1b[H', marker, 'ADOPTED_APPROVAL_RECEIVED', '',
    '› Ask Codex to do anything', 'GPT-6 high · /tmp/fixture', '? for shortcuts',
  ].join('\r\n'));
});
