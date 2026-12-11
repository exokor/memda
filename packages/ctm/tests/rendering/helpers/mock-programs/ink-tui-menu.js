'use strict';
// Mock: simulate Claude Code's Ink TUI menu selection and re-render.
// Reproduces the scenario where selecting a menu option causes garbled output
// because rapid TUI re-renders exceed the server's output budget (64KB/window)
// and frames containing cursor-movement/clearing sequences get dropped.
//
// Phases:
// 1. Output a large table + menu (like Claude Code's plan view)
// 2. Wait for input (simulates user selecting an option)
// 3. Re-render the menu with selection state (cursor up, clear lines, redraw)
// 4. Show "thinking" state after selection

const cols = process.stdout.columns || 120;

// Phase 1: Write a large table (simulating Claude's file plan table)
function writeTable() {
  const divider = '─'.repeat(cols - 4);
  process.stdout.write('\x1b[1;36m┌' + divider + '┐\x1b[0m\n');
  process.stdout.write('\x1b[1;36m│\x1b[0m \x1b[1mFile\x1b[0m' + ' '.repeat(30) +
    '\x1b[1mAction\x1b[0m' + ' '.repeat(15) + '\x1b[1mPurpose\x1b[0m' +
    ' '.repeat(cols - 75) + '\x1b[1;36m│\x1b[0m\n');
  process.stdout.write('\x1b[1;36m├' + divider + '┤\x1b[0m\n');

  const files = [
    ['lib/session-stream.js', 'Create', 'Core SessionStream + JsonlTailer + LLM summary'],
    ['server.js', 'Edit', 'Init, PTY feed, session link, cleanup, API endpoints'],
    ['lib/session-jobs.js', 'Edit', 'Add stream-cleanup scheduler job'],
    ['public/index.html', 'Edit', 'Tooltip rendering, status badge from stream'],
    ['public/js/stream-view.js', 'Create (optional)', 'Conversation view component'],
    ['lib/fs-watcher.js', 'Read-only', 'Existing JsonlWatcher (subscribed to, not modified)'],
    ['approval-agent.js', 'Read-only', 'Reference for API call pattern (base URL, headers)'],
    ['tests/session-stream.test.js', 'Create', 'Unit tests'],
  ];

  for (const [file, action, purpose] of files) {
    const line = `\x1b[1;36m│\x1b[0m ${file}${' '.repeat(Math.max(1, 34 - file.length))}` +
      `\x1b[1m${action}\x1b[0m${' '.repeat(Math.max(1, 22 - action.length))}` +
      purpose;
    // Pad to column width
    const visible = file.length + 1 + Math.max(1, 34 - file.length) +
      action.length + Math.max(1, 22 - action.length) + purpose.length + 3;
    const pad = Math.max(0, cols - visible - 3);
    process.stdout.write(line + ' '.repeat(pad) + ' \x1b[1;36m│\x1b[0m\n');
  }

  process.stdout.write('\x1b[1;36m└' + divider + '┘\x1b[0m\n\n');

  // Add some context text (like Claude's plan description)
  for (let i = 0; i < 10; i++) {
    process.stdout.write(`  \x1b[2m${i + 1}.\x1b[0m This is a detailed description of step ${i + 1} in the implementation plan. ` +
      'It covers multiple aspects including architecture, testing strategy, ' +
      'and deployment considerations that span the full width.\n');
  }
  process.stdout.write('\n');
}

// Phase 2: Write the interactive menu (simulating Claude's "Would you like to proceed?")
// Returns the line count of the menu for cursor repositioning during re-render
function writeMenu() {
  const menuLines = [
    '\x1b[1mClaude has written up a plan and is ready to execute. Would you like to proceed?\x1b[0m',
    '',
    '  \x1b[36m❯\x1b[0m 1. Yes, clear context (19% used) and auto-accept edits (shift+tab)',
    '    2. Yes, auto-accept edits',
    '    3. I\'ll start by exploring the key files mentioned in the plan',
    '    4. Type here to tell Claude what to change',
  ];
  for (const line of menuLines) {
    process.stdout.write(line + '\n');
  }
  return menuLines.length;
}

// Phase 3: Re-render after selection — this is what causes garble when frames are dropped.
// Ink moves cursor up to the start of the menu area, clears each line, and redraws.
function reRenderAfterSelection(menuLineCount) {
  // Move cursor up to the start of the menu
  process.stdout.write(`\x1b[${menuLineCount}A`);

  // Clear and redraw each line (Ink-style re-render)
  const selectedLines = [
    '\x1b[2K\x1b[1mClaude has written up a plan and is ready to execute. Would you like to proceed?\x1b[0m',
    '\x1b[2K',
    '\x1b[2K  \x1b[36m❯\x1b[0m 1. Yes, clear context (19% used) and auto-accept edits (shift+tab)',
    '\x1b[2K    2. Yes, auto-accept edits',
    '\x1b[2K  \x1b[35m●\x1b[0m I\'ll start by exploring the key files mentioned in the plan to understand the current codebase before implementing.',
    '\x1b[2K    4. Type here to tell Claude what to change',
  ];
  for (const line of selectedLines) {
    process.stdout.write(line + '\n');
  }

  // Now the "thinking" state: Ink clears and redraws again
  process.stdout.write(`\x1b[${selectedLines.length}A`);
  const thinkingLines = [
    '\x1b[2K\x1b[2mClaude has written up a plan and is ready to execute.\x1b[0m',
    '\x1b[2K',
    '\x1b[2K  \x1b[35m●\x1b[0m I\'ll start by exploring the key files mentioned in the plan.',
    '\x1b[2K',
    '\x1b[2K  \x1b[33m✱\x1b[0m \x1b[2mThinking...\x1b[0m',
    '\x1b[2K',
  ];
  for (const line of thinkingLines) {
    process.stdout.write(line + '\n');
  }
}

// Phase 4: Write large output to push past the 64KB budget BEFORE the re-render.
// This simulates the scenario where the table output + menu + re-render exceeds budget.
function writePaddingOutput() {
  // Write enough to approach the 64KB budget so the re-render crosses it
  const padding = 'x'.repeat(cols - 2);
  for (let i = 0; i < 80; i++) {
    process.stdout.write(`\x1b[2m${padding}\x1b[0m\n`);
  }
}

// Execute phases
writeTable();
writePaddingOutput();
const menuLines = writeMenu();

// Signal that the menu is displayed
process.stdout.write('===MENU_DISPLAYED===\n');

// Wait for input to trigger re-render (simulates user pressing Enter/selecting)
process.stdin.resume();
process.stdin.once('data', () => {
  reRenderAfterSelection(menuLines + 1); // +1 for the MENU_DISPLAYED line
  process.stdout.write('\n===RERENDER_DONE===\n');
  process.stdout.write('> ');

  // Keep alive for input echo
  process.stdin.on('data', (d) => {
    const input = d.toString().trim();
    if (input === 'exit') {
      process.stdout.write('\nGoodbye!\n');
      process.exit(0);
    }
    process.stdout.write(`echo: ${input}\n> `);
  });
});

// Safety exit
setTimeout(() => process.exit(0), 120000);
