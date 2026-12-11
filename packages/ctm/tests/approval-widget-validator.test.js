'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const { Terminal } = require('@xterm/headless');

const { validateWidget } = require('../workers/approval-widget-validator');

// Helper: feed data into a headless terminal synchronously (via busy-wait on
// the promise returned by write()). xterm-headless is async but resolves in
// microtasks; we await it explicitly.
async function feed(term, data) {
  await new Promise(resolve => term.write(data, resolve));
}

function mkTerm(cols = 120, rows = 30) {
  return new Terminal({ cols, rows, scrollback: 2000, allowProposedApi: true });
}

describe('approval-widget-validator', () => {

  test('accepts main-screen buffer with colored widget (soft alt-screen)', async () => {
    // Alt-screen is a soft signal — after CTM restart, headless terminal loses
    // alt-screen state but real prompts still need to be detected. A colored
    // "1. Yes" with widget formatting is sufficient.
    const term = mkTerm();
    await feed(term,
      '\x1b[31mDo you want to proceed?\x1b[0m\r\n' +
      '\x1b[32m1. Yes\x1b[0m\r\n' +
      '2. No\r\n'
    );
    const r = validateWidget(term);
    assert.strictEqual(r.valid, true);
    assert.match(r.reason, /ok/);
  });

  test('rejects when "1. Yes" is up in scrollback (not bottom)', async () => {
    const term = mkTerm(80, 10);
    // Enter alt-screen, write "1. Yes" at top, then flood bottom with
    // unrelated lines so the widget line is no longer in the bottom rows.
    await feed(term, '\x1b[?1049h'); // alt screen
    await feed(term, '\x1b[2J\x1b[H'); // clear + home
    await feed(term, '\x1b[32m1. Yes\x1b[0m\r\n');
    // Fill remaining rows with unrelated output
    for (let i = 0; i < 12; i++) {
      await feed(term, `unrelated line ${i}\r\n`);
    }
    const r = validateWidget(term, { bottomRows: 5 });
    assert.strictEqual(r.valid, false);
    assert.strictEqual(r.reason, 'yes-not-at-bottom');
  });

  test('rejects when "1. Yes" is present but unstyled (no widget formatting)', async () => {
    const term = mkTerm(80, 10);
    await feed(term, '\x1b[?1049h\x1b[2J\x1b[H');
    // Plain text with NO ANSI colors and NO selection arrow
    await feed(term, 'Do you want to proceed?\r\n');
    await feed(term, '1. Yes\r\n');
    await feed(term, '2. No\r\n');
    const r = validateWidget(term);
    assert.strictEqual(r.valid, false);
    assert.strictEqual(r.reason, 'no-widget-formatting');
  });

  test('accepts alt-screen + bottom "1. Yes" + ANSI color', async () => {
    const term = mkTerm(80, 5); // small terminal so widget IS at bottom
    await feed(term, '\x1b[?1049h\x1b[2J\x1b[H');
    await feed(term, 'Do you want to proceed?\r\n');
    // Green foreground on the Yes option — this is the "widget formatting"
    await feed(term, '\x1b[32m1. Yes\x1b[0m\r\n');
    await feed(term, '2. No\r\n');
    const r = validateWidget(term);
    assert.strictEqual(r.valid, true, `expected valid, got reason=${r.reason}`);
  });

  test('accepts when "❯" marker is present (strong signal)', async () => {
    const term = mkTerm(80, 5);
    await feed(term, '\x1b[?1049h\x1b[2J\x1b[H');
    await feed(term, 'Do you want to proceed?\r\n');
    // No ANSI color, but a selection arrow is visible — that alone is enough
    await feed(term, '❯ 1. Yes\r\n');
    await feed(term, '  2. No\r\n');
    const r = validateWidget(term);
    assert.strictEqual(r.valid, true, `expected valid, got reason=${r.reason}`);
  });

  test('rejects documentation text mentioning "1. Yes" and "Do you want to proceed?"', async () => {
    // Guard the scenario: fully-formatted assistant chat output in the main buffer
    // (not alt-screen) that mentions "1. Yes" / "Do you want to proceed?" must not
    // be mistaken for a live widget.
    const term = mkTerm(120, 30);
    // Simulate typical Claude Code assistant output in main buffer
    await feed(term, '\x1b[34mdetect()\x1b[0m runs:\r\n');
    await feed(term, '  \x1b[33mBROAD_APPROVAL_RE\x1b[0m = /Do you want to .+\\?/\r\n');
    await feed(term, '  If a line matches "1. Yes" ...\r\n');
    await feed(term, 'Looking at this code carefully:\r\n');
    await feed(term, 'Do you want to see the full implementation?\r\n');
    await feed(term, '1. Yes, show everything\r\n');
    await feed(term, '2. No, just the key parts\r\n');
    const r = validateWidget(term);
    assert.strictEqual(r.valid, false);
    // Rejected because the "1. Yes" line has no ANSI color (plain text docs)
    assert.strictEqual(r.reason, 'no-widget-formatting');
  });

  test('accepts widget when cursor is parked high in viewport (regression: yes-not-at-bottom)', async () => {
    // A real Claude Code prompt parked the cursor high in the viewport (input
    // echo / partial redraw) while the widget rendered far below, at rows
    // 22-26. Anchoring the scan to cursorY narrowed the window UP and missed
    // the option list.
    const term = mkTerm(120, 30);
    await feed(term, '\x1b[?1049h\x1b[2J\x1b[H');
    for (let i = 0; i < 22; i++) await feed(term, `context line ${i}\r\n`);
    await feed(term, 'Do you want to proceed?\r\n');
    await feed(term, '\x1b[36m❯\x1b[0m \x1b[32m1. Yes\x1b[0m\r\n');
    await feed(term, '  \x1b[32m2. Yes, allow reading from packages/ctm/ from this project\x1b[0m\r\n');
    await feed(term, '  3. No\r\n');
    await feed(term, 'Esc to cancel · Tab to amend · ctrl+e to explain');
    // Park the cursor mid-viewport — simulates Claude Code positioning the
    // cursor for input echo while the widget is below.
    await feed(term, '\x1b[6;1H');
    const r = validateWidget(term);
    assert.strictEqual(r.valid, true, `expected valid, got reason=${r.reason}`);
    assert.ok(r.yesRow >= 22, `expected yesRow near widget row, got ${r.yesRow}`);
  });

  test('accepts Codex prompt where option 2 wrapping pushes "1. Yes" above bottom-10', async () => {
    // Codex echoes the full command in option 2 ("Yes, and don't ask again
    // for commands that start with `<command>`"), which can wrap to 10–15
    // rows on a 120-col terminal. The Yes line ends up far above the bottom
    // of the viewport. The validator must use the "Press enter to confirm
    // or esc to cancel" footer as an anchor and scan UPWARD for "1. Yes".
    const term = mkTerm(120, 30);
    await feed(term, '\x1b[?1049h\x1b[2J\x1b[H');
    await feed(term, 'Would you like to run the following command?\r\n\r\n');
    await feed(term, 'Reason: Run a verification step.\r\n\r\n');
    await feed(term, '$ node -e "const x = require(\'foo\'); (async () => {\r\n');
    await feed(term, '  ...long command line 1...\r\n');
    await feed(term, '  ...long command line 2...\r\n');
    await feed(term, '  ...long command line 3...\r\n');
    await feed(term, '})();"\r\n\r\n');
    // Yes option with cyan foreground (Codex's selected-option styling)
    await feed(term, '\x1b[36m> 1. Yes, proceed (y)\x1b[0m\r\n');
    // Option 2 with ~12 wrapped continuation lines, mirroring Codex's behavior
    await feed(term, '  2. Yes, and don\'t ask again for commands that start with `node -e "const\r\n');
    for (let i = 0; i < 11; i++) {
      await feed(term, `    continuation line ${i} of option 2 with embedded command text\r\n`);
    }
    await feed(term, '    ... ` (p)\r\n');
    await feed(term, '  3. No, and tell Codex what to do differently (esc)\r\n\r\n');
    await feed(term, 'Press enter to confirm or esc to cancel');
    const r = validateWidget(term);
    assert.strictEqual(r.valid, true, `expected valid, got reason=${r.reason}`);
    assert.ok(r.yesRow >= 0);
  });

  test('accepts tall Codex prompt when selected Yes line uses only a marker', async () => {
    // Some Codex renders expose the selected option marker in the headless
    // buffer without preserving foreground color. The marker is still on the
    // Yes line, even when option 2 wraps enough to push that line above the
    // bottom-row formatting scan.
    const term = mkTerm(120, 30);
    await feed(term, '\x1b[?1049h\x1b[2J\x1b[8;1H');
    await feed(term, 'Would you like to run the following command?\r\n\r\n');
    await feed(term, 'Reason: Run a verification step.\r\n\r\n');
    await feed(term, '$ lsof -ti :$DEV_CTM_PORT | xargs kill\r\n\r\n');
    await feed(term, '› 1. Yes, proceed (y)\r\n');
    await feed(term, '  2. Yes, and don\'t ask again for commands that start with `lsof\r\n');
    for (let i = 0; i < 8; i++) {
      await feed(term, `    continuation line ${i} of option 2 with embedded command text\r\n`);
    }
    await feed(term, '    ... ` (p)\r\n');
    await feed(term, '  3. No, and tell Codex what to do differently (esc)\r\n\r\n');
    await feed(term, 'Press enter to confirm or esc to cancel');
    const r = validateWidget(term);
    assert.strictEqual(r.valid, true, `expected valid, got reason=${r.reason}`);
  });

  test('accepts a current Codex widget whose selected Yes is more than 40 physical rows above its footer', async () => {
    const term = mkTerm(120, 80);
    await feed(term, '\x1b[?1049h\x1b[2J\x1b[H');
    await feed(term, 'Would you like to run the following command?\r\n\r\n');
    await feed(term, 'Reason: Run a focused verification.\r\n\r\n');
    await feed(term, '$ node -e "bounded fixture"\r\n\r\n');
    await feed(term, '\x1b[36m> 1. Yes, proceed (y)\x1b[0m\r\n');
    await feed(term, '  2. Yes, and don\'t ask again for commands that start with `node -e\r\n');
    for (let i = 0; i < 55; i++) {
      await feed(term, `    wrapped option payload row ${i}\r\n`);
    }
    await feed(term, '    ` (p)\r\n');
    await feed(term, '  3. No, tell Codex what to do differently (esc)\r\n\r\n');
    await feed(term, 'Press enter to confirm or esc to cancel');

    const result = validateWidget(term);
    assert.strictEqual(result.valid, true, `expected valid, got reason=${result.reason}`);
    assert.ok(result.yesRow >= 0);
  });

  test('accepts real Claude Code approval prompt (full widget)', async () => {
    // 12-row terminal; prompt occupies last 7 rows — well within bottom-10 scan
    const term = mkTerm(100, 12);
    await feed(term, '\x1b[?1049h\x1b[2J\x1b[H');
    // Header context
    await feed(term, 'Some context above...\r\n\r\n');
    await feed(term, '\x1b[33m⏺ Bash command\x1b[0m\r\n');
    await feed(term, '  $ ls -la\r\n\r\n');
    // Widget in bottom rows
    await feed(term, 'Do you want to proceed?\r\n');
    await feed(term, '\x1b[36m❯\x1b[0m \x1b[32m1. Yes\x1b[0m\r\n');
    await feed(term, '  2. Yes, and don\'t ask again\r\n');
    await feed(term, '  3. No, tell Claude what to do differently (Esc)\r\n');
    const r = validateWidget(term);
    assert.strictEqual(r.valid, true, `expected valid, got reason=${r.reason}`);
    assert.ok(r.yesRow >= 0);
  });

  test('accepts Cursor Agent "Run this command?" hotkey widget (→ Run (once) (y))', async () => {
    // Cursor has NO numbered options — the confirm row is "→ Run (once) (y)".
    // The "→" selection cursor (or color) supplies widget formatting.
    const term = mkTerm(120, 12);
    await feed(term, '\x1b[?1049h\x1b[2J\x1b[H');
    await feed(term, 'Run this command?\r\n');
    await feed(term, 'Not in allowlist: cd /work/project, git status, git fetch origin main\r\n');
    await feed(term, '\x1b[33m→ Run (once) (y)\x1b[0m\r\n');
    await feed(term, '  Add Shell(cd), Shell(git status) to allowlist? (tab)\r\n');
    await feed(term, '  Auto-run everything (shift+tab)\r\n');
    await feed(term, '  Skip (esc or n)\r\n');
    const r = validateWidget(term);
    assert.strictEqual(r.valid, true, `expected valid, got reason=${r.reason}`);
    assert.ok(r.yesRow >= 0);
  });

  test('rejects Cursor-shaped prose with no selection cursor / color', async () => {
    // Plain documentation that mentions the option but isn't a live widget.
    const term = mkTerm(120, 10);
    await feed(term, 'The cursor CLI shows:\r\n');
    await feed(term, 'Run this command?\r\n');
    await feed(term, 'Run (once) (y)\r\n');
    await feed(term, 'Skip (esc or n)\r\n');
    const r = validateWidget(term);
    assert.strictEqual(r.valid, false);
    assert.strictEqual(r.reason, 'no-widget-formatting');
  });

  test('accepts a Codex connector (codex_apps) MCP approval widget', async () => {
    // Codex's MCP approval question is `Allow {actor} to run tool "{tool}"?`,
    // where the actor is the connector's display name ("Google Drive") rather
    // than the literal "this"/"the" the logical-frame question pattern knew.
    // The widget is otherwise identical: numbered Allow options, a selection
    // cursor on option 1, and the "esc to cancel" footer.
    const term = mkTerm(120, 30);
    await feed(term, '\x1b[?1049h\x1b[2J\x1b[H');
    await feed(term, '\x1b[90m• Calling codex_apps.google_drive.update_file\x1b[0m\r\n');
    await feed(term, '  └ Show details\r\n\r\n');
    await feed(term, 'Field 1/1\r\n');
    await feed(term, 'Allow Google Drive to run tool "google_drive.update_file"?\r\n\r\n');
    await feed(term, 'fileId: abc\r\n');
    await feed(term, 'name: Sampledoc\r\n\r\n');
    await feed(term, '\x1b[36m›\x1b[0m 1. Allow                    Run the tool and continue\r\n');
    await feed(term, '  2. Allow for this session   Run the tool and remember this choice for this session\r\n');
    await feed(term, '  3. Always allow             Run the tool and remember this choice for future tool calls\r\n');
    await feed(term, '  4. Cancel                   Cancel this tool call\r\n');
    await feed(term, 'enter to submit | esc to cancel');
    const r = validateWidget(term);
    assert.strictEqual(r.valid, true, `expected valid, got reason=${r.reason}`);
    assert.ok(r.yesRow >= 0);
  });
});
