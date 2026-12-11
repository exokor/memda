#!/usr/bin/env node
'use strict';

const SYNC_ON = '\x1b[?2026h';
const SYNC_OFF = '\x1b[?2026l';

function frame(label, prompt, opts = {}) {
  const clear = opts.full ? '\x1b[2J\x1b[3J\x1b[H' : '';
  return [
    SYNC_ON,
    clear,
    '\x1b[1;1H\x1b[KClaude Code composer redraw regression',
    '\x1b[3;1H\x1b[K',
    label,
    '\x1b[37;1H\x1b[K› ',
    prompt,
    '\x1b[39;1H\x1b[K⏵ plan mode on (shift+tab to cycle) · * for agents',
    SYNC_OFF,
  ].join('');
}

async function main() {
  // Boot banner, then the frame burst in the SAME batch: the spec's verdict
  // (claude-tui-sticky-block.spec.js "coalesces obsolete synchronized Claude
  // composer frames") is a content property of one output batch — every complete
  // synchronized frame before the LAST full-screen-clear frame is dropped
  // (lib/coalesce-sync-frames.js:105-142) — so the 300 ms window this used to
  // hold open between the banner and the burst changed nothing the test asserts.
  process.stdout.write('===CLAUDE_COMPOSER_BOOT===\r\n');

  // 16 stale frames keep the burst (~3.2 KB) inside one 4 KiB pty read. At 24 frames it was 4.6 KB
  // and a loaded host could split it, so a mid-burst batch reached the browser uncoalesced.
  const staleFrames = [];
  for (let i = 0; i < 16; i += 1) {
    staleFrames.push(frame(`CLAUDE_STALE_FRAME_${i}`, `push it stale-${i}`));
  }

  process.stdout.write(
    staleFrames.join('') +
    frame('CLAUDE_LATEST_PROMPT_READY', 'push it_take', { full: true })
  );

  setInterval(() => {}, 60000);
}

main().catch((err) => {
  process.stderr.write(String(err && err.stack || err) + '\n');
  process.exit(1);
});
