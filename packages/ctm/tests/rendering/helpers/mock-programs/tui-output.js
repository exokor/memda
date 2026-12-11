#!/usr/bin/env node
'use strict';
// Produces realistic terminal output matching Claude Code's Ink/React TUI patterns.
// Exercises: box-drawing chars, wide characters, 24-bit color, cursor positioning,
// multi-line tool-use blocks, progress indicators, and approval prompts.

const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const ITALIC = '\x1b[3m';

// 24-bit true color (matches Claude Code's palette)
const CLR = {
  blue: '\x1b[38;2;96;165;250m',
  green: '\x1b[38;2;166;227;161m',
  yellow: '\x1b[38;2;249;226;175m',
  red: '\x1b[38;2;243;139;168m',
  purple: '\x1b[38;2;203;166;247m',
  gray: '\x1b[38;2;147;153;178m',
  white: '\x1b[38;2;205;214;244m',
  bgDark: '\x1b[48;2;30;30;46m',
  bgTool: '\x1b[48;2;49;50;68m',
};

// Box-drawing characters (these are the ones that cause misalignment if not rendered as correct width)
const BOX = {
  tl: '\u256d', tr: '\u256e', bl: '\u2570', br: '\u256f',
  h: '\u2500', v: '\u2502',
  heavy_h: '\u2501', heavy_v: '\u2503',
  dbl_h: '\u2550', dbl_v: '\u2551',
  tl_dbl: '\u2554', tr_dbl: '\u2557', bl_dbl: '\u255a', br_dbl: '\u255d',
};

function writeLine(text) {
  process.stdout.write(text + '\n');
}

function drawBox(title, content, width = 80) {
  const innerW = width - 2;
  writeLine(`${CLR.gray}${BOX.tl}${BOX.h.repeat(innerW)}${BOX.tr}${RESET}`);
  if (title) {
    const padded = ` ${title} `;
    const remaining = innerW - padded.length;
    writeLine(`${CLR.gray}${BOX.v}${BOLD}${CLR.blue}${padded}${RESET}${CLR.gray}${' '.repeat(Math.max(0, remaining))}${BOX.v}${RESET}`);
    writeLine(`${CLR.gray}${BOX.v}${BOX.h.repeat(innerW)}${BOX.v}${RESET}`);
  }
  for (const line of content) {
    const stripped = line.replace(/\x1b\[[0-9;]*m/g, '');
    const pad = innerW - stripped.length;
    writeLine(`${CLR.gray}${BOX.v}${RESET}${line}${' '.repeat(Math.max(0, pad))}${CLR.gray}${BOX.v}${RESET}`);
  }
  writeLine(`${CLR.gray}${BOX.bl}${BOX.h.repeat(innerW)}${BOX.br}${RESET}`);
}

// --- Scenario 1: Tool Use Block (like Claude's Read/Write/Bash tool use) ---
// Kept to a single content line (plus the box's own border/title/separator
// rows) so the whole fixture stays well under the 30-row viewport — the
// client no longer eagerly replays pre-attach scrollback, so every asserted
// cell must land inside the live bootstrap frame instead of relying on a
// scrolled-off-screen replay.
function renderToolUseBlock() {
  writeLine(`${CLR.purple}${BOLD}  Claude${RESET} is thinking...`);

  // Tool use header
  drawBox('Read file: src/components/App.tsx', [
    `${CLR.green}  1 ${CLR.gray}|${RESET} import React from 'react';`,
  ]);
}

// --- Scenario 2: Markdown-style output with mixed widths ---
// Trimmed to the heading + table rows the specs actually assert on.
function renderMarkdownOutput() {
  writeLine(`  ${BOLD}## Key Findings${RESET}`);

  // Table (this is where alignment breaks if wide chars are wrong)
  const header = `  ${CLR.gray}| File${' '.repeat(28)}| Priority | Status   |${RESET}`;
  writeLine(header);
  writeLine(`  ${CLR.gray}|${RESET} src/auth/jwt.ts${' '.repeat(17)}${CLR.gray}|${RESET} ${CLR.yellow}Medium${RESET}   ${CLR.gray}|${RESET} ${CLR.green}Done${RESET}     ${CLR.gray}|${RESET}`);
}

// --- Scenario 3: Wide characters (CJK) that MUST be 2 cells wide ---
// Trimmed to the ASCII/CJK pair the alignment assertion reads.
function renderWideChars() {
  // These should each take 2 cells
  writeLine('  ASCII:  |ABCDEFGH|  (8 chars, 8 cells)');
  writeLine('  CJK:    |\u4f60\u597d\u4e16\u754c|  (4 chars, 8 cells)');
}

// --- Output all scenarios ---
// Kept to well under the 30-row viewport: the client only holds a
// bootstrap base frame plus live output in term.buffer.active, so every cell
// a rendering spec inspects must arrive as part of that live frame rather
// than a scrolled-off pre-attach replay.
function main() {
  writeLine('===TUI_OUTPUT_START===');

  renderToolUseBlock();
  renderMarkdownOutput();
  renderWideChars();

  writeLine('===TUI_OUTPUT_COMPLETE===');

  // Keep alive for testing
  setInterval(() => {}, 60000);
  setTimeout(() => process.exit(0), 120000);
}

main();
