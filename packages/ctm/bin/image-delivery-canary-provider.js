#!/usr/bin/env node
'use strict';

if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
let pending = '';
let ordinal = 0;
const open = '\x1b[200~';
const close = '\x1b[201~';

function redraw(text = '') {
  process.stdout.write(`\r\x1b[2K\u276f ${text}`);
}

process.stdout.write('CTM_IMAGE_CANARY_READY\r\n');
redraw();
process.stdin.on('data', (chunk) => {
  pending += chunk.toString('utf8');
  for (;;) {
    const start = pending.indexOf(open);
    if (start < 0) return;
    const end = pending.indexOf(close, start + open.length);
    if (end < 0) return;
    const payload = pending.slice(start + open.length, end).trim();
    pending = pending.slice(end + close.length);
    if (/^\/[^\r\n]+\.(?:png|jpe?g|gif|webp|heic|heif|avif)$/i.test(payload)) {
      ordinal += 1;
      redraw(`[Image #${ordinal}]`);
    }
  }
});
setInterval(() => {}, 60_000);
