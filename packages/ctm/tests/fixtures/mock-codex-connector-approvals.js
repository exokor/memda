#!/usr/bin/env node
'use strict';
// Mock Codex CLI that emits a Codex MCP approval prompt. Two shapes are painted:
//   - read/write: the codex_apps (built-in connector / "app") form — the
//     `Allow Google Drive to run tool "<tool>"?` question, whose actor is the
//     connector's DISPLAY NAME, not "the <server> MCP server";
//   - memda: the ordinary MCP-SERVER form — the
//     `Allow the memda MCP server to run tool "<tool>"?` question, whose actor
//     names the server, so extraction yields server `memda` (CTM classifies it
//     from Memda's own declared annotations).
// Both carry the `Calling <qualified>` echo above the widget.
//
// Spawned as a PTY child process by the E2E harness. Its filename deliberately
// contains "codex" (and not "claude") so CTM's `_providerIdFromCmd` maps the
// session to the codex provider, which is the adapter that owns this prompt
// shape (`providers/codex-mcp.js` via `providers/codex.js`).
//
// After painting the widget it puts stdin in raw mode and records every
// received chunk to `--keys-out` (one JSON-escaped line per chunk), so a test
// can prove WHICH option the auto-approver pressed. A carriage return ends the
// prompt: the mock then redraws a "working" screen (so the approver's
// transition verification sees the prompt gone) and exits 0 shortly after.
//
// Usage: node mock-codex-connector-approvals.js --scenario=read|write|memda --keys-out=<abs file>

const fs = require('fs');

const args = process.argv.slice(2);
function argValue(name, fallback) {
  const prefix = `--${name}=`;
  const hit = args.find(a => a.startsWith(prefix));
  return hit === undefined ? fallback : hit.slice(prefix.length);
}

// Per-scenario prompt data. `tool` drives the read/write classification the
// policy sees; `echo` is the "Calling <qualified>" line Codex prints above the
// widget; `question` is the actor line. The read/write scenarios are the
// codex_apps CONNECTOR form (actor = the connector's display name); `memda` is
// the ordinary MCP-SERVER form (actor = "the memda MCP server"), where the
// server is exactly `memda`. `details` are the widget's body rows.
const SCENARIOS = {
  read: {
    tool: 'google_drive.fetch',
    echo: 'codex_apps.google_drive.fetch',
    question: 'Allow Google Drive to run tool "google_drive.fetch"?',
    details: ['fileId: abc', 'name: Sampledoc'],
  },
  write: {
    tool: 'google_drive.update_file',
    echo: 'codex_apps.google_drive.update_file',
    question: 'Allow Google Drive to run tool "google_drive.update_file"?',
    details: ['fileId: abc', 'name: Sampledoc'],
  },
  memda: {
    tool: 'memda_session_reply',
    echo: 'memda.memda_session_reply',
    question: 'Allow the memda MCP server to run tool "memda_session_reply"?',
    details: ['ask_id: ask-1', 'answer: ok'],
  },
};
const scenario = argValue('scenario', 'read');
const keysOut = argValue('keys-out', '');
const spec = SCENARIOS[scenario];
const tool = spec && spec.tool;

if (!spec) {
  process.stderr.write(`[mock-codex-connector] unknown scenario: ${scenario}\n`);
  process.exit(2);
}
if (!keysOut) {
  process.stderr.write('[mock-codex-connector] --keys-out=<file> is required\n');
  process.exit(2);
}

const write = (data) => process.stdout.write(data);

// The widget. CRLF line endings, and the option row carries a "›" selection
// marker (the structural widget signal the headless validator requires).
function paintPrompt() {
  write('\r\n');
  write(`• Calling ${spec.echo}\r\n`);
  write('  └ Show details\r\n');
  write('\r\n');
  write('Field 1/1\r\n');
  write(`${spec.question}\r\n`);
  write('\r\n');
  for (const line of spec.details) write(`${line}\r\n`);
  write('\r\n');
  write('› 1. Allow                    Run the tool and continue\r\n');
  write('  2. Allow for this session   Run the tool and remember this choice for this session\r\n');
  write('  3. Always allow             Run the tool and remember this choice for future tool calls\r\n');
  write('  4. Cancel                   Cancel this tool call\r\n');
  write('enter to submit | esc to cancel\r\n');
}

// After the option is submitted the widget is gone and the tool runs. Real Codex
// repaints the whole screen, so the option block must not remain in the frame the
// approver re-reads to verify the transition: the detectors only look at the last
// ~12 non-empty lines, and a short repaint would leave '› 1. Allow' inside that
// window, read as the SAME live prompt (transition never resolves).
//
// The 'esc to interrupt' footer is the non-approval state the approver's
// transition verification classifies as resolved (busy), and it stays on screen
// long enough (see EXIT_DELAY_MS) for the post-keystroke snapshot to read it.
const EXIT_DELAY_MS = 2500;
function paintRunning() {
  write('\x1b[2J\x1b[H');
  write('\r\n');
  write(`  Running ${spec.echo}\r\n`);
  write('  └ Show details\r\n');
  write('\r\n');
  for (const line of spec.details) write(`${line}\r\n`);
  write('\r\n');
  write('  Reading metadata...\r\n');
  write('  Reading permissions...\r\n');
  write('  Reading content...\r\n');
  write('  Formatting result...\r\n');
  write('  Preparing response...\r\n');
  write('  Finalizing...\r\n');
  write('  Writing output...\r\n');
  write('  Done in 0.4s\r\n');
  write('\r\n');
  write('› \r\n');
  write('  esc to interrupt\r\n');
}

paintPrompt();

if (process.stdin.setRawMode) process.stdin.setRawMode(true);
process.stdin.resume();

let exiting = false;
process.stdin.on('data', (data) => {
  const chunk = data.toString();
  try {
    fs.appendFileSync(keysOut, `${JSON.stringify(chunk)}\n`);
  } catch (err) {
    process.stderr.write(`[mock-codex-connector] keys-out write failed: ${err.message}\n`);
  }
  write(`\r\n[mock-codex-connector] received ${JSON.stringify(chunk)}\r\n`);
  if (exiting) return;
  if (chunk.includes('\r')) {
    exiting = true;
    paintRunning();
    setTimeout(() => process.exit(0), EXIT_DELAY_MS);
  }
});

// Safety net: never outlive the test that spawned us.
setTimeout(() => {
  write('\r\n[mock-codex-connector] Timeout — exiting.\r\n');
  process.exit(1);
}, 60000);
