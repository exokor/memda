#!/usr/bin/env node
'use strict';
// Emit the Codex-shaped startup/query byte streams for the rendering fixtures.
//
// These are NOT recordings: every byte is the literal terminal handshake a ratatui-based TUI
// (Codex, gitui, bottom) writes at startup. xterm.js must consume all of it silently — if CTM's
// PTY pipeline strips or splits it, the tool freezes waiting for a reply that never comes
// (see tests/rendering/scenarios/synthetic-codex-dsr-query.spec.js).
//
//   \x1b[?2004h  bracketed paste on
//   \x1b[>7u     kitty keyboard protocol: push flags 7
//   \x1b[?1004h  focus reporting on
//   \x1b[6n      Device Status Report: how big is the cursor position?
//   \x1b[?u      kitty keyboard protocol: query current flags
//   \x1b[c       Device Attributes: what terminal are you?
//   \x1b]10;?\x1b\\  OSC 10: what is the foreground colour?
//
// Run: node make-fixtures.js [outdir]
const fs = require('fs');
const path = require('path');

const QUERY_EXCHANGE = [
  '\x1b[?2004h', // bracketed paste
  '\x1b[>7u',    // kitty keyboard: push flags
  '\x1b[?1004h', // focus reporting
  '\x1b[6n',     // cursor position report
  '\x1b[?u',     // kitty keyboard: query flags
  '\x1b[c',      // primary device attributes
  '\x1b]10;?\x1b\\', // foreground colour
].join('');

const FIXTURES = {
  // The startup handshake a ratatui TUI writes before its first paint.
  'dsr-query.bin': QUERY_EXCHANGE,
};

function main() {
  const outDir = process.argv[2] || __dirname;
  fs.mkdirSync(outDir, { recursive: true });
  for (const [name, body] of Object.entries(FIXTURES)) {
    const bytes = Buffer.from(body, 'latin1');
    fs.writeFileSync(path.join(outDir, name), bytes);
    process.stdout.write(`${name}: ${bytes.length} bytes\n`);
  }
}

main();
