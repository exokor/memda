#!/usr/bin/env node
'use strict';
// Emit synthetic Claude-Code-shaped PTY byte streams for the rendering fixtures.
// The output mirrors the *shape* of a real Claude Code stream (sync-update CSI,
// 24-bit color, cursor-forward layout, fold indicators) without any real session
// text. Run: node make-cc-fixtures.js <outdir>
const fs = require('fs');
const path = require('path');

const SYNC_ON = '\x1b[?2026h';
const SYNC_OFF = '\x1b[?2026l';
const ACCENT = (r, g, b) => `\x1b[38;2;${r};${g};${b}m`;
const DIM = '\x1b[38;2;153;153;153m';
const BOLD = '\x1b[1m';
const BOLD_OFF = '\x1b[22m';
const RESET = '\x1b[39m';
const CR = '\r\n';

// A small block-glyph banner, the way the TUI opens a turn.
const BANNER = [
  `${ACCENT(215, 119, 87)} ▐▛███▜▌${BOLD}Claude Code${BOLD_OFF} ${DIM}v2.1.69${RESET}`,
  `${ACCENT(215, 119, 87)}▝▜█████▛▘${DIM}Opus 4.6 (1M context) · Subscription${RESET}`,
  `${ACCENT(215, 119, 87)} ▘▘▝▝${DIM}~/ws/project${RESET}`,
].join(CR);

const PROMPT = 'Summarise the sample project, list three risks, and propose a short plan.';
const PANEL_ROW = (text) => `\x1b[48;2;55;55;55m\x1b[38;2;255;255;255m${text.padEnd(116)}\x1b[39m\x1b[49m`;

function welcomePanel() {
  const rows = [];
  rows.push(`${'\\'}x`.length ? '' : ''); // no-op guard, keeps the row shape explicit
  rows.push(PANEL_ROW(`❯ ${PROMPT}`));
  for (let i = 0; i < 14; i += 1) rows.push(PANEL_ROW(''.padEnd(116)));
  rows.push(CR);
  rows.push(`${DIM}Welcome to Opus 4.6${RESET}`);
  return rows.join(CR);
}

// One assistant beat: a narration line and a tool line with a fold indicator.
function beat(n) {
  const out = [];
  out.push(CR);
  out.push(`${ACCENT(215, 119, 87)}⏺ ${BOLD}Read${BOLD_OFF} src/sample/module-${n}.js`);
  out.push(`⎿  Read 1 file (ctrl+o to expand)`);
  out.push(CR);
  out.push(`  ${DIM}export function step${n}(input) {${RESET}`);
  out.push(`  ${DIM}  return input == null ? null : input * ${n};${RESET}`);
  out.push(`  ${DIM}}${RESET}`);
  out.push(CR);
  out.push(`${ACCENT(215, 119, 87)}⏺ ${BOLD}Bash${BOLD_OFF} npm test -- --grep "step${n}"`);
  out.push(`⎿  ${n} passing (${n * 40}ms)`);
  out.push(CR);
  return out.join(CR);
}

function startupBytes() {
  const parts = [SYNC_ON, CR, CR, BANNER, CR, CR, welcomePanel(), CR];
  for (let i = 1; i <= 6; i += 1) parts.push(beat(i), CR);
  parts.push(CR, `${ACCENT(215, 119, 87)}⏺ Done. I kept the change small and added tests.`, CR);
  parts.push(SYNC_OFF);
  return Buffer.from(parts.join(''), 'utf8');
}

function toolTurnBytes(targetBytes) {
  const parts = [SYNC_ON, CR, CR, BANNER, CR, CR, `${DIM}❯ ${PROMPT}${RESET}`, CR, CR];
  let i = 0;
  // Grow the stream until it is at least the target size, in the redraw-heavy shape of
  // an Ink TUI (it re-emits earlier rows with cursor-forward positioning).
  for (;;) {
    for (let k = 0; k < 20; k += 1) {
      i += 1;
      parts.push(beat(i));
      parts.push(`\x1b[3C${DIM}(frame ${i})${RESET}`, CR);
    }
    const size = Buffer.byteLength(parts.join(''), 'utf8');
    if (size >= targetBytes) break;
  }
  parts.push(CR, `${ACCENT(215, 119, 87)}⏺ Finished the sample change. 12 files touched, all tests green.`, CR);
  parts.push(SYNC_OFF);
  return Buffer.from(parts.join(''), 'utf8');
}

const outDir = process.argv[2];
if (!outDir) { console.error('usage: make-cc-fixtures.js <outdir>'); process.exit(2); }
fs.mkdirSync(outDir, { recursive: true });
const startup = startupBytes();
fs.writeFileSync(path.join(outDir, 'startup.ansi'), startup);
fs.writeFileSync(path.join(outDir, 'truecolor-output.ansi'), startup);
fs.writeFileSync(path.join(outDir, 'tool-turn.ansi'), toolTurnBytes(81920));
console.log('startup.ansi', startup.length, 'truecolor-output.ansi', startup.length, 'tool-turn.ansi', toolTurnBytes(81920).length);
