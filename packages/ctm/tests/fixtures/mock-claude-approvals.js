#!/usr/bin/env node
'use strict';
// Mock CLI that simulates Claude Code's approval prompts.
// Spawned as a PTY child process by the E2E test harness.
// Emits ANSI-formatted approval prompts, waits for keystroke input,
// then emits the next prompt. Exits after all scenarios complete.
//
// Usage: node mock-claude-approvals.js [--scenario=all|bash|edit|risky|allowall|backtoback]

const scenarios = {
  bash: {
    label: 'Simple Bash command',
    output() {
      write('\x1b[1m\u23FA Bash command\x1b[0m\r\n');
      write('  ls /tmp\r\n');
      write('\r\n');
      write('Do you want to proceed?\r\n');
      write('\r\n');
      write('1. Yes\r\n');
      write('2. No\r\n');
    },
    afterApproval() {
      write('\r\n  file1.txt  file2.txt  file3.txt\r\n\r\n');
    },
  },
  edit: {
    label: 'Edit file',
    output() {
      write('\x1b[1m\u23FA Edit\x1b[0m\r\n');
      write('  src/index.js\r\n');
      write('\r\n');
      write('  \x1b[32m+ const newLine = true;\x1b[0m\r\n');
      write('\r\n');
      write('Do you want to make this edit to src/index.js?\r\n');
      write('\r\n');
      write('1. Yes\r\n');
      write('2. Yes, allow all edits in src/ during this session\r\n');
      write('3. No\r\n');
    },
    afterApproval() {
      write('\r\n  \x1b[32m\u2714 Edit applied\x1b[0m\r\n\r\n');
    },
  },
  risky: {
    label: 'Risky Bash command (should escalate)',
    output() {
      write('\x1b[1m\u23FA Bash command\x1b[0m\r\n');
      write('  rm -rf /home/user/important\r\n');
      write('\r\n');
      write('  \x1b[33mThis command could delete files.\x1b[0m\r\n');
      write('\r\n');
      write('Do you want to proceed?\r\n');
      write('\r\n');
      write('1. Yes\r\n');
      write('2. No\r\n');
    },
    afterApproval() {
      write('\r\n  Removing files...\r\n\r\n');
    },
  },
  allowall: {
    label: 'Bash with allow-all option',
    output() {
      write('\x1b[1m\u23FA Bash command\x1b[0m\r\n');
      write('  git status\r\n');
      write('\r\n');
      write('Do you want to proceed?\r\n');
      write('\r\n');
      write('1. Yes\r\n');
      write("2. Yes, and don't ask again for: git status\r\n");
      write('3. No\r\n');
    },
    afterApproval() {
      write('\r\n  On branch main\r\n  nothing to commit\r\n\r\n');
    },
  },
  create: {
    label: 'Write/create file',
    output() {
      write('\x1b[1m\u23FA Write\x1b[0m\r\n');
      write('  /tmp/test-output.js\r\n');
      write('\r\n');
      write("  console.log('hello');\r\n");
      write('\r\n');
      write('Do you want to create /tmp/test-output.js?\r\n');
      write('\r\n');
      write('1. Yes\r\n');
      write('2. No\r\n');
    },
    afterApproval() {
      write('\r\n  \x1b[32m\u2714 File created\x1b[0m\r\n\r\n');
    },
  },
};

function write(data) {
  // Transform plain "1. Yes" into a colored widget line + ensure alt-screen
  // is active, so the headless worker's Phase 1+2 widget validator accepts
  // these prompts as real widgets. The legacy mock output didn't include
  // widget formatting, but real Claude Code always does.
  if (!write._altScreenEntered) {
    process.stdout.write('\x1b[?1049h\x1b[2J\x1b[H');
    write._altScreenEntered = true;
  }
  // Add colored prefix + green to "1. Yes" lines (only the exact line, not others)
  if (/^1\.\s*Yes\b/.test(data.trim())) {
    process.stdout.write('\x1b[36m❯\x1b[0m \x1b[32m' + data.replace(/\r?\n$/, '') + '\x1b[0m\r\n');
    return;
  }
  process.stdout.write(data);
}

// Parse args
const args = process.argv.slice(2);
const scenarioArg = (args.find(a => a.startsWith('--scenario=')) || '--scenario=all').split('=')[1];

const scenarioOrder = scenarioArg === 'all'
  ? ['bash', 'edit', 'create', 'allowall', 'risky']
  : [scenarioArg];

let currentIdx = 0;

function runNext() {
  if (currentIdx >= scenarioOrder.length) {
    write('\r\n[mock-claude] All scenarios complete.\r\n');
    process.exit(0);
    return;
  }

  const name = scenarioOrder[currentIdx];
  const scenario = scenarios[name];
  if (!scenario) {
    write(`\r\n[mock-claude] Unknown scenario: ${name}\r\n`);
    process.exit(1);
    return;
  }

  write(`\r\n[mock-claude] Scenario: ${scenario.label}\r\n\r\n`);
  scenario.output();
}

// Wait for keystroke input
process.stdin.setRawMode && process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (data) => {
  const ch = data.toString();
  if (ch === '\x1b') {
    // Esc = cancel
    write('\r\n[mock-claude] Cancelled by user.\r\n');
    process.exit(0);
    return;
  }
  // Accept '1', '2', or '3' as responses
  if ('123'.includes(ch[0])) {
    const scenario = scenarios[scenarioOrder[currentIdx]];
    write(`\r\n[mock-claude] Received: ${ch[0]}\r\n`);
    if (scenario && scenario.afterApproval) scenario.afterApproval();
    currentIdx++;
    // Provider-confirmed resolution requires a current Claude composer after
    // the approval disappears. Keep it visible through CTM's verification
    // window before advancing/exiting.
    write('\r\n❯ \r\n');
    write('  auto mode on · shift+tab to cycle · ? for shortcuts\r\n');
    setTimeout(runNext, 1000);
    return;
  }
  // '\r' alone is ignored (enter key after number)
});

// Start first scenario
write('[mock-claude] Starting mock Claude Code approval simulator\r\n');
runNext();

// Timeout safety
setTimeout(() => {
  write('\r\n[mock-claude] Timeout — exiting.\r\n');
  process.exit(1);
}, 30000);
