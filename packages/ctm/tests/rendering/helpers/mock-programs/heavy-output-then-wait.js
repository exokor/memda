'use strict';
// Mock: produce heavy terminal output (simulating a code review), then wait for input.
// This simulates a Claude Code session that runs a long task (like /tl-commit),
// produces lots of formatted output, then returns to the prompt waiting for input.

const cols = process.stdout.columns || 120;

// Phase 1: Simulate review output (~80KB of formatted text)
function writeTLReview() {
  const sections = [
    '\x1b[1;36m=== Review Results ===\x1b[0m\n\n',
    '\x1b[1mSecurity & PII Scan: PASS\x1b[0m\n',
    '- No hardcoded secrets, API keys, or credentials\n',
    '- No PII (emails, phone numbers, real names)\n',
    '- No SQL injection risks\n',
    '- No XSS, command injection, or path traversal issues\n\n',
    '\x1b[1mNoted (non-blocking)\x1b[0m\n\n',
  ];

  // Write header sections
  for (const s of sections) {
    process.stdout.write(s);
  }

  // Write many review items (simulating detailed code review)
  for (let i = 0; i < 50; i++) {
    process.stdout.write(
      `\x1b[33m- [P${(i % 5) + 1}]\x1b[0m file${i}.js \u2014 ` +
      'Intentional design choice. '.repeat(3 + (i % 4)) +
      'Good.\n'
    );
  }

  process.stdout.write('\n\x1b[1mNo Issues Found\x1b[0m\n\n');
  process.stdout.write('All changes are clean. The diff covers 4 logical concerns:\n\n');

  // Write numbered items with long descriptions
  for (let i = 1; i <= 8; i++) {
    process.stdout.write(
      `${i}. \x1b[1m${['Server resilience', 'HTTP fallback', 'New test files', 'Config changes',
        'Database migration', 'API endpoint', 'Frontend update', 'Build system'][i-1]}\x1b[0m: ` +
      'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(2 + (i % 3)) +
      '\n'
    );
  }

  // Write a simulated git diff section
  process.stdout.write('\n\x1b[1;32mReady to commit.\x1b[0m Let me stage everything.\n\n');
  process.stdout.write('\x1b[90m$ git add -u && git add packages/ctm/tests/sessions\x1b[0m\n');

  // Write more output to simulate the git operations
  for (let i = 0; i < 30; i++) {
    process.stdout.write(
      `  \x1b[32m+\x1b[0m ${'modified-file-' + i + '.js'.padEnd(40)} | ` +
      `${Math.floor(Math.random() * 100)} ${'+'} ${'insertions(+), '} ` +
      `${Math.floor(Math.random() * 20)} ${'deletions(-)'}\n`
    );
  }

  process.stdout.write('\n\x1b[1m30 files changed, 847 insertions(+), 192 deletions(-)\x1b[0m\n\n');
}

// Phase 2: Simulate alt-screen TUI (like Claude's Ink interface)
function simulateTUI() {
  // Enter alt screen
  process.stdout.write('\x1b[?1049h');
  // Enable mouse reporting (like Ink does)
  process.stdout.write('\x1b[?1000h\x1b[?1006h');

  // Write some TUI content
  process.stdout.write('\x1b[H\x1b[2J'); // Clear screen
  process.stdout.write('\x1b[1;1H\x1b[1;36mClaude Opus 4.6\x1b[0m\n');
  process.stdout.write('\x1b[2;1HThinking...\n');

  // Simulate TUI activity for a bit
  let tick = 0;
  const tuiInterval = setInterval(() => {
    tick++;
    const spinners = ['|', '/', '-', '\\'];
    process.stdout.write(`\x1b[2;1H${spinners[tick % 4]} Processing... (${tick}s)`);
    if (tick >= 3) {
      clearInterval(tuiInterval);
      exitTUI();
    }
  }, 1000);
}

// Phase 3: Exit TUI and return to normal mode
function exitTUI() {
  // Disable mouse reporting
  process.stdout.write('\x1b[?1006l\x1b[?1000l');
  // Exit alt screen
  process.stdout.write('\x1b[?1049l');

  // Write final output (visible in normal screen)
  process.stdout.write('\n\x1b[1;32mCommit created successfully.\x1b[0m\n');
  process.stdout.write('\x1b[90m[main abc1234] fix(ctm): terminal input responsiveness\x1b[0m\n');
  process.stdout.write('\n===WAITING_FOR_INPUT===\n');
  process.stdout.write('> ');

  // Keep alive, waiting for input
  process.stdin.resume();
  process.stdin.on('data', (d) => {
    const input = d.toString().trim();
    if (input === 'exit') {
      process.stdout.write('\nGoodbye!\n');
      process.exit(0);
    }
    process.stdout.write(`echo: ${input}\n> `);
  });
}

// Wait until the browser terminal is attached before producing the burst. The
// ready marker is persisted by CTM, while the input handshake guarantees the
// scrollback itself is rendered by xterm instead of racing session creation.
process.stdout.write('===READY_FOR_HEAVY_OUTPUT===\n> ');
process.stdin.resume();
process.stdin.once('data', () => {
  writeTLReview();
  setTimeout(() => simulateTUI(), 500);
});

// Safety exit
setTimeout(() => process.exit(0), 120000);
