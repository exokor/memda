#!/usr/bin/env node
'use strict';

// Reproduces a Claude Code approval/tool transition with a long wrapped Bash
// line. The mock intentionally clears the live block using the row count from
// its original PTY width. If CTM locally refits/resizes the terminal while the
// block is active, xterm reflows the wrapped command and the later cursor-up
// clear can leave stale command fragments behind.

const longCommand =
  '/Applications/Google\\ Chrome.app/Contents/MacOS/Google\\ Chrome ' +
  '--headless --disable-gpu --no-pdf-header-footer ' +
  '--print-to-pdf="$PWD/Sample-Deck.pdf" "file://$PWD/Sample-Deck.html" ' +
  '2>&1 | grep -E "(bytes|ERROR)" | head -3 && rm -f preview/slide-*.png && ' +
  'pdftoppm -r 90 Sample-Deck.pdf preview/slide && ' +
  Array.from({ length: 10 }, (_, i) => `echo render-pass-${i}-with-extra-long-argument-for-wrap-stability-check`).join(' && ');

function stripAnsi(value) {
  return String(value || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

function wrappedRows(value, cols) {
  const visible = stripAnsi(value).replace(/\r/g, '');
  return Math.max(1, Math.ceil(Math.max(1, visible.length) / cols));
}

const fs = require('node:fs');
const path = require('node:path');
const { waitFor } = require('../../../../../../tools/wait-for');
const controlDir = process.argv[2];
if (!controlDir) throw new Error('Expected test-owned phase control directory');
process.stdin.resume();

async function run() {
  await waitFor(() => fs.existsSync(path.join(controlDir, 'paint')), { timeoutMs: 60000, label: 'initial geometry accepted' });
  const initialCols = Math.max(40, process.stdout.columns || 82);
  const toolLine = `● Bash(${longCommand})`;
  const waitingLine = '  ⎿ Waiting…';
  const liveRows = wrappedRows(toolLine, initialCols) + wrappedRows(waitingLine, initialCols);
  process.stdout.write('===CLAUDE_LONG_APPROVAL_READY===\r\n');
  process.stdout.write(toolLine + '\r\n');
  process.stdout.write(waitingLine + '\r\n');
  await waitFor(() => fs.existsSync(path.join(controlDir, 'redraw')), { timeoutMs: 60000, label: 'narrower geometry accepted' });
  process.stdout.write(`\x1b[${liveRows}A\x1b[J`);
  process.stdout.write('Bash1744970 bytes written to file /tmp/ctm-render/Sample-Deck.pdf\r\n15\r\n===CLAUDE_LONG_APPROVAL_DONE===\r\n');
}
run().catch(error => { process.stderr.write(String(error.stack || error)); process.exitCode = 1; process.stdin.pause(); });
