'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');
const {
  getStateDetector,
  isSessionAtLivePrompt,
  registerStateDetector,
  listStateDetectors,
  baseDetector,
} = require('../workers/state-detectors');
const { evaluateWaitState } = require('../lib/wait-state');
const {
  STRIP_ANSI_MEMO_LIMIT,
  _clearStripAnsiMemoForTests,
  _stripAnsiMemoForTests,
  stripAnsi,
} = require('../workers/state-detectors/base');

describe('state-detectors registry', () => {
  test('claude-code resolves to the Claude Code detector', () => {
    const d = getStateDetector('claude-code');
    assert.strictEqual(d.id, 'claude-code');
    assert.strictEqual(d.idleDebounceMs, 15000);
    assert.strictEqual(d.restoreReadyRequiresRenderedFrame, true);
  });

  test('codex resolves to the Codex detector', () => {
    const d = getStateDetector('codex');
    assert.strictEqual(d.id, 'codex');
    assert.strictEqual(d.idleDebounceMs, 15000);
  });

  test('codex-mcp resolves to the Codex detector', () => {
    const d = getStateDetector('codex-mcp');
    assert.strictEqual(d.id, 'codex');
    assert.strictEqual(d.idleDebounceMs, 15000);
  });

  test('gemini resolves to the Gemini detector', () => {
    const d = getStateDetector('gemini');
    assert.strictEqual(d.id, 'gemini');
    assert.strictEqual(d.idleDebounceMs, 1500);
    assert.strictEqual(getStateDetector('gemini-cli').id, 'gemini');
  });

  test('opencode resolves to the OpenCode detector', () => {
    const d = getStateDetector('opencode');
    assert.strictEqual(d.id, 'opencode');
    assert.strictEqual(d.idleDebounceMs, 10000);
  });

  test('cursor resolves to the Cursor detector', () => {
    const d = getStateDetector('cursor');
    assert.strictEqual(d.id, 'cursor');
    assert.strictEqual(d.idleDebounceMs, 10000);
  });

  test('unknown provider falls back to base detector', () => {
    const d = getStateDetector('no-such-cli');
    assert.strictEqual(d.id, baseDetector.id);
    assert.strictEqual(d.idleDebounceMs, 1500);
  });

  test('no provider id returns base detector', () => {
    assert.strictEqual(getStateDetector().id, baseDetector.id);
    assert.strictEqual(getStateDetector(null).id, baseDetector.id);
  });

  test('registerStateDetector adds a new provider', () => {
    const dummy = { id: 'dummy', idleDebounceMs: 500, isActiveChunk: () => true, filterOutput: x => x };
    registerStateDetector('dummy-cli', dummy);
    const d = getStateDetector('dummy-cli');
    assert.strictEqual(d.id, 'dummy');
    assert.strictEqual(d.idleDebounceMs, 500);
  });

  test('listStateDetectors exposes registered providers', () => {
    const list = listStateDetectors();
    assert.ok(list.some(e => e.providerId === 'claude-code'));
    assert.ok(list.some(e => e.providerId === 'codex'));
    assert.ok(list.some(e => e.providerId === 'codex-mcp'));
    assert.ok(list.some(e => e.providerId === 'gemini'));
    assert.ok(list.some(e => e.providerId === 'opencode'));
    assert.ok(list.some(e => e.providerId === 'cursor'));
  });
});

test('detector stripAnsi uses a bounded 8-entry LRU without changing ANSI-aware predicate inputs', () => {
  _clearStripAnsiMemoForTests();
  const values = Array.from({ length: STRIP_ANSI_MEMO_LIMIT + 3 }, (_, index) =>
    `\x1b[${index + 1};2H\x1b[31mframe-${index}\x1b[0m`);
  const first = stripAnsi(values[0]);
  assert.equal(stripAnsi(values[0]), first);
  assert.equal(_stripAnsiMemoForTests().size, 1);
  for (const value of values.slice(1)) stripAnsi(value);
  assert.equal(_stripAnsiMemoForTests().size, STRIP_ANSI_MEMO_LIMIT);
  assert.equal(_stripAnsiMemoForTests().has(values[0]), false, 'oldest value is evicted');
  assert.equal(stripAnsi(values.at(-1)), `frame-${values.length - 1}`);

  const server = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const detectorFan = server.slice(
    server.indexOf('function _isActivePtyChunk'),
    server.indexOf('function _hasBufferedBusyStatusPtyEvidence'),
  );
  assert.doesNotMatch(detectorFan, /stripAnsi\(/,
    'server must retain raw ANSI for detector predicates that inspect cursor controls');
});

test('CTM_CLASSIFY_TAIL_BOUND=0 restores uncached detector stripping', () => {
  const { execFileSync } = require('node:child_process');
  const modulePath = require.resolve('../workers/state-detectors/base');
  const output = execFileSync(process.execPath, ['-e', `
    const base = require(${JSON.stringify(modulePath)});
    base.stripAnsi('\\x1b[31mhello\\x1b[0m');
    base.stripAnsi('\\x1b[31mhello\\x1b[0m');
    process.stdout.write(String(base._stripAnsiMemoForTests().size));
  `], {
    env: { ...process.env, CTM_CLASSIFY_TAIL_BOUND: '0' },
    encoding: 'utf8',
  });
  assert.equal(output, '0');
});

describe('baseDetector.isActiveChunk', () => {
  test('empty / null → inactive', () => {
    assert.strictEqual(baseDetector.isActiveChunk(''), false);
    assert.strictEqual(baseDetector.isActiveChunk(null), false);
    assert.strictEqual(baseDetector.isActiveChunk(undefined), false);
  });

  test('short whitespace → inactive', () => {
    assert.strictEqual(baseDetector.isActiveChunk('  \n'), false);
    assert.strictEqual(baseDetector.isActiveChunk('\r\n'), false);
  });

  test('spinner glyph chunks → inactive', () => {
    // Single braille spinner char + cursor-back
    assert.strictEqual(baseDetector.isActiveChunk('\x1b[1G⠁'), false);
    assert.strictEqual(baseDetector.isActiveChunk('⠂'), false);
  });

  test('real content → active', () => {
    assert.strictEqual(baseDetector.isActiveChunk('Hello world'), true);
    assert.strictEqual(baseDetector.isActiveChunk('Reading file foo.js\n'), true);
    assert.strictEqual(baseDetector.isActiveChunk('\x1b[31mError\x1b[0m: stuff'), true);
  });

  test('bare ANSI color with short payload → inactive (still <= 2 chars)', () => {
    assert.strictEqual(baseDetector.isActiveChunk('\x1b[32m*\x1b[0m'), false);
  });
});

describe('claude-code detector', () => {
  test('treats a Claude screen repaint as ready but not startup permission warnings', () => {
    const d = getStateDetector('claude-code');
    const permissionWarning = '\x1b[38;5;214mPermission allow rule (managed policy settings): '
      + 'Write(/tmp/**) is not matched by file permission checks - only Edit(path) rules are.\x1b[0m\r\n';
    const synchronizedWarning = '\x1b[?2026h' + permissionWarning + '\x1b[?2026l';
    const cursorAddressedWarning = '\x1b[1;1H\x1b[2J' + permissionWarning;
    const readyFrame = '\x1b[?2026h\x1b[1;1H\x1b[2JClaude Code'
      + '\x1b[23;1H\x1b[K> \x1b[24;1H\x1b[K? for shortcuts';

    assert.strictEqual(d.isRenderedFrameChunk(permissionWarning), false);
    assert.strictEqual(d.isRenderedFrameChunk(synchronizedWarning), false);
    assert.strictEqual(d.isRenderedFrameChunk(cursorAddressedWarning), false);
    assert.strictEqual(d.isRenderedFrameChunk(readyFrame), true);
  });

  test('treats Claude horizontal-addressed composer paint as ready without a full-screen clear', () => {
    const d = getStateDetector('claude-code');
    const composerPaint = [
      '\x1b[1G\x1b[38;2;180;190;220m› \x1b[39m',
      '\r\n\x1b[3Gauto mode on (shift+tab to cycle) · esc to interrupt',
      '\x1b[31G',
    ].join('');

    assert.strictEqual(d.isRenderedFrameChunk(composerPaint), true);
  });

  test('suppresses idle redraw fragments', () => {
    const d = getStateDetector('claude-code');
    assert.strictEqual(d.isActiveChunk('\x1b[8A\x1b[J\x1b[38;2;153;153;153m✻\x1b[39m'), false);
    assert.strictEqual(d.isActiveChunk('\x1b[23;2H\x1b[0m\x1b[49m\x1b[KRunning'), false);
    assert.strictEqual(d.isActiveChunk('\x1b[23;2H\x1b[0m\x1b[49m\x1b[KRunni'), false);
    assert.strictEqual(d.isActiveChunk('\x1b[1A\x1b[JRunning...'), false);
    assert.strictEqual(d.isActiveChunk('\x1b[23;2H\x1b[Kesc to interrupt'), false);
    assert.strictEqual(d.isActiveChunk('\x1b[23;2H\x1b[K(ctrl+o to expand)'), false);
    assert.strictEqual(d.isActiveChunk('\x1b[8A\x1b[J\x1b[2m> esc to interrupt\x1b[0m'), false);
    assert.strictEqual(d.isActiveChunk('\x1b[23;2H\x1b[K⏵⏵ accept edits on (shift+tab to cycle) · esc to interrupt · ctrl+t to show task'), false);
    assert.strictEqual(d.isActiveChunk('\x1b[23;2H\x1b[K⏵⏵ auto mode on (shift+tab to cycle)'), false);
    assert.strictEqual(d.isActiveChunk('\x1b[23;2H\x1b[Kctrl+t to show tasks'), false);
    assert.strictEqual(d.isActiveChunk('\x1b[23;2H\x1b[K? for shortcuts'), false);
    assert.strictEqual(d.isActiveChunk('\x1b[22;2H\x1b[KNative installation exists but ~/.local/bin is not in your PATH. Run:'), false);
    assert.strictEqual(d.isActiveChunk("\x1b[23;2H\x1b[Kecho 'export PATH=\"$HOME/.local/bin:$PATH\"' >> ~/.zshrc && source ~/.zshrc"), false);
  });

  test('suppresses full Claude Code idle prompt redraws', () => {
    const d = getStateDetector('claude-code');
    const idleRedraw = '\x1b[?2026h' +
      '\x1b[37;1H\x1b[K› ' +
      '\x1b[39;1H\x1b[K* Worked for 1m 51s' +
      '\x1b[41;1H\x1b[K⏵⏵ accept edits on (shift+tab to cycle) · esc to interrupt · * for agents';
    const idleRedrawWithDraft = '\x1b[?2026h' +
      '\x1b[37;1H\x1b[K› $example-mode check the output of this session' +
      '\x1b[39;1H\x1b[K⏵⏵ accept edits on (shift+tab to cycle) · esc to interrupt';
    assert.strictEqual(d.isActiveChunk(idleRedraw), false);
    assert.strictEqual(d.isStatusOnlyChunk(idleRedraw), true);
    assert.strictEqual(d.isBusyStatusChunk(idleRedraw), false);
    assert.strictEqual(d.isActiveChunk(idleRedrawWithDraft), false);
    assert.strictEqual(d.isStatusOnlyChunk(idleRedrawWithDraft), true);
  });

  test('keeps real Claude Code output active', () => {
    const d = getStateDetector('claude-code');
    assert.strictEqual(d.isActiveChunk('\x1b[23;2H\x1b[0m\x1b[49m\x1b[KRead 1 file'), true);
    assert.strictEqual(d.isActiveChunk('\x1b[23;2H\x1b[0m\x1b[49m\x1b[KSearched for 2 patterns'), true);
    assert.strictEqual(d.isActiveChunk('\x1b[1A\x1b[JRead server.js'), true);
    assert.strictEqual(d.isActiveChunk('\x1b[23;2H\x1b[KError: command failed'), true);
    assert.strictEqual(d.isActiveChunk('\x1b[8A\x1b[J✻ Running example checks... (0m 3s · ↓ 1.2k tokens · thought for 23s)'), true);
    assert.strictEqual(d.isActiveChunk('\x1b[23;2H\x1b[K✻ Rendering sample screenshots... (1m 33s · ↓ 330 tokens · almost done thinking)'), true);
    assert.strictEqual(d.isActiveChunk('\x1b[23;2H\x1b[K☐ Capture sample baseline screenshots'), true);
  });

  test('classifies the resume-from-summary startup menu as a choice, not stranded null', () => {
    const d = getStateDetector('claude-code');
    const resumeMenu = [
      'This session is 6d old and 113.2k tokens.',
      'Resuming the full session will consume a substantial portion of your usage limits. We recommend resuming from a summary.',
      '❯ 1. Resume from summary (recommended)',
      '  2. Resume full session as-is',
      "  3. Don't ask me again",
      'Enter to confirm · Esc to cancel',
    ].join('\n');
    // The trailing "Don't ask me again" option must NOT trip the yes/no-approval
    // demotion — otherwise the whole menu strands as null (neither approval nor choice)
    // and never reaches the Needs-You / mobile choice-card path.
    assert.deepStrictEqual(d.detectWaitingInput(resumeMenu), { reason: 'choice' });
    assert.strictEqual(evaluateWaitState({ providerId: 'claude-code', viewportText: resumeMenu }).kind, 'choice');
  });

  test('still classifies a genuine yes/no tool approval as an approval', () => {
    const d = getStateDetector('claude-code');
    const approval = [
      'Do you want to proceed?',
      '❯ 1. Yes',
      '  2. Yes, and don’t ask again for bash commands',
      '  3. No, and tell Claude what to do differently',
      'Enter to confirm · Esc to cancel',
    ].join('\n');
    assert.deepStrictEqual(d.detectWaitingInput(approval), { reason: 'approval' });
  });

  test('detectInteractionOwnership: the provider-native /model picker is provider-owned', () => {
    const d = getStateDetector('claude-code');
    const modelScreen = [
      'Select model',
      'Switch between Claude models. Your pick becomes the default for new sessions.',
      '',
      '1. Default (recommended)  Opus 4.8 · Our smartest model for complex tasks',
      '❯ 5. Haiku                  Haiku 4.5 · Fastest for quick answers',
      '',
      '● High effort (default) ←/→ to adjust',
      '',
      'Enter to set as default · s to use this session only · Esc to cancel',
    ].join('\n');
    assert.deepStrictEqual(d.detectInteractionOwnership(modelScreen), {
      owner: 'provider',
      type: 'settings-selector',
    });
  });

  test('detectInteractionOwnership: an AskUserQuestion numbered menu stays agent-owned', () => {
    const d = getStateDetector('claude-code');
    const askUserQuestion = [
      'Which environment should I target?',
      '❯ 1. Staging',
      '  2. Production',
      'Enter to select · Esc to cancel',
    ].join('\n');
    assert.equal(d.detectInteractionOwnership(askUserQuestion), null);
  });

  test('detectInteractionOwnership: a permission prompt stays agent-owned', () => {
    const d = getStateDetector('claude-code');
    const approval = [
      'Do you want to proceed?',
      '❯ 1. Yes',
      '  2. No, and tell Claude what to do differently',
      'Enter to confirm · Esc to cancel',
    ].join('\n');
    assert.equal(d.detectInteractionOwnership(approval), null);
  });

  test('detectInteractionOwnership: an ExitPlanMode plan card stays agent-owned', () => {
    const d = getStateDetector('claude-code');
    const planCard = [
      'Ready to code?',
      "Here is Claude's plan:",
      '1. Refactor the parser',
      '2. Add tests',
      '❯ 1. Yes, proceed',
      '  2. No, keep planning',
      'Enter to confirm · Esc to cancel',
    ].join('\n');
    assert.equal(d.detectInteractionOwnership(planCard), null);
  });

  test('detectInteractionOwnership: a plain composer screen is not an overlay', () => {
    const d = getStateDetector('claude-code');
    const composer = [
      '› ',
      'auto mode on (shift+tab to cycle) · esc to interrupt',
    ].join('\n');
    assert.equal(d.detectInteractionOwnership(composer), null);
  });
});

describe('codex detector', () => {
  test('keeps Codex Working status LINES active; a bare 3-letter fragment is no longer evidence', () => {
    const d = getStateDetector('codex');
    // The busy LINE is the channel: any full "Working ..." row, compact timer, or background-terminal wait.
    assert.strictEqual(d.isActiveChunk('\x1b[23;2H\x1b[0m\x1b[49m\x1b[KWorking'), true);
    assert.strictEqual(d.isActiveChunk('\x1b[23;2H\x1b[0m\x1b[49m\x1b[KWorking 5'), true);
    assert.strictEqual(d.isActiveChunk('\x1b[23;2H\x1b[0m\x1b[49m\x1b[KWorking (6m16s • esc to interrupt)'), true);
    assert.strictEqual(d.isActiveChunk('\x1b[23;2H\x1b[0m\x1b[49m\x1b[K• Working (12s • esc to interrupt)'), true);
    assert.strictEqual(d.isActiveChunk('\x1b[23;2H\x1b[KWaiting for background terminal (15m 01s · esc to interrupt)'), true);
    // A multi-row status-region repaint that carries a Working row stays active (row structure preserved).
    assert.strictEqual(d.isActiveChunk('\x1b[?2026h\x1b[23;2H\x1b[Kking\x1b[24;2H\x1b[KWorking\x1b[25;2H\x1b[KWo7'), true);
    // The deleted loose fragment matcher: "king" / "Wo7" alone are TUI chrome, not agent work.
    assert.strictEqual(d.isActiveChunk('\x1b]0;⠏ tools\x07\x1b[?2026h\x1b[23;2H\x1b[0m\x1b[49m\x1b[Kking'), false);
    assert.strictEqual(d.isActiveChunk('\x1b[23;2H\x1b[0m\x1b[49m\x1b[KWo7'), false);
    assert.strictEqual(d.hasCodexBusyStatusFragment, undefined, 'the 3-letter fragment matcher is deleted');
  });

  test('suppresses Codex spinner-only redraw fragments', () => {
    const d = getStateDetector('codex');
    assert.strictEqual(d.isActiveChunk('\x1b[23;2H\x1b[0m\x1b[49m\x1b[K•◦g'), false);
    assert.strictEqual(d.isActiveChunk('\x1b[23;2H\x1b[0m\x1b[49m\x1b[KWo'), false);
  });

  test('suppresses Codex idle prompt redraws and passive skill diagnostics', () => {
    const d = getStateDetector('codex');
    const idleRedraw = '\x1b[?2026h\x1b[41;2H\x1b[0m\x1b[m\x1b[K' +
      '\x1b[43;1H\x1b[1m›\x1b[43;3H\x1b[22m\x1b[2mRun /review on my current changes' +
      '\x1b[45;1H  gpt-5.5 xhigh fast · ~/ws/project';
    assert.strictEqual(d.isActiveChunk(idleRedraw), false);
    assert.strictEqual(d.isStatusOnlyChunk(idleRedraw), true);
    assert.strictEqual(d.isBusyStatusChunk(idleRedraw), false);
    assert.strictEqual(d.isActiveChunk('Skipped loading 1 skill(s) due to invalid SKILL.md files.\n'), false);
    assert.strictEqual(d.isStatusOnlyChunk('Skipped loading 1 skill(s) due to invalid SKILL.md files.\n'), true);
    assert.strictEqual(
      d.isActiveChunk('/Users/example-test/skills/example-skill/SKILL.md: invalid description: exceeds maximum length of 1024 characters\n'),
      false
    );
  });

  test('suppresses a full-screen idle composer repaint whose history contains -ing/work words', () => {
    // Regression: a real Codex full-screen repaint (triggered by a resize/reflow
    // nudge) lands as one coalesced batch containing the conversation history ABOVE
    // the idle composer. The history almost always contains an ordinary word like
    // "coding"/"going"/"rendering"/"work", whose 3-letter substrings (wor/ork/rki/
    // ing) tripped the (now deleted) LOOSE hasCodexBusyStatusFragment gate in isCodexIdlePromptRedraw,
    // so the idle repaint was mis-scored active=true and flipped idle Codex sessions
    // to "Running". The composer has a
    // prompt + model footer and NO "Working … esc to interrupt" line, so it is idle.
    const d = getStateDetector('codex');
    const idleRepaintWithHistory = '\x1b[?2026h' +
      '\x1b[1;1H\x1b[K• Ran the rendering tests and finished coding the fix' +
      '\x1b[2;1H\x1b[K  Everything is going well, the work is done' +
      '\x1b[43;1H\x1b[1m›\x1b[43;3H\x1b[22m\x1b[2mRun /review on my current changes' +
      '\x1b[45;1H  gpt-5.5 xhigh · ~/ws/project';
    assert.strictEqual(d.isCodexIdlePromptRedraw(idleRepaintWithHistory), true);
    assert.strictEqual(d.isActiveChunk(idleRepaintWithHistory), false);
    assert.strictEqual(d.isStatusOnlyChunk(idleRepaintWithHistory), true);
    assert.strictEqual(d.isBusyStatusChunk(idleRepaintWithHistory), false);

    // Guard: the SAME shape but with a live "Working … esc to interrupt" line is
    // genuinely busy and must stay active (do not reintroduce "stuck Running").
    const busyRepaintWithHistory = '\x1b[?2026h' +
      '\x1b[1;1H\x1b[K• Ran the rendering tests, still coding' +
      '\x1b[43;1H\x1b[1m›\x1b[43;3H\x1b[22m\x1b[2m' +
      '\x1b[44;1H\x1b[K• Working (12s • esc to interrupt)' +
      '\x1b[45;1H  gpt-5.5 xhigh · ~/ws/project';
    assert.strictEqual(d.isCodexIdlePromptRedraw(busyRepaintWithHistory), false);
    assert.strictEqual(d.isActiveChunk(busyRepaintWithHistory), true);
  });

  test('isRenderedFrameChunk: an IDLE load-done composer paint counts as a rendered frame (unlike isActiveChunk)', () => {
    // A silent Codex resume emits nothing while it reads its rollout into memory, then paints its
    // composer. That load-done paint is an IDLE redraw — isActiveChunk (rightly) rejects it, so the
    // server's runtime-activity path can't clear _resumeLoading and the client resume overlay would
    // hang forever. isRenderedFrameChunk is the "codex is alive / finished loading" signal that DOES
    // count an idle composer paint, so the overlay can dismiss.
    const d = getStateDetector('codex');
    const idleRedraw = '\x1b[?2026h\x1b[41;2H\x1b[0m\x1b[m\x1b[K' +
      '\x1b[43;1H\x1b[1m›\x1b[43;3H\x1b[22m\x1b[2mRun /review on my current changes' +
      '\x1b[45;1H  gpt-5.5 xhigh fast · ~/ws/project';
    assert.strictEqual(d.isActiveChunk(idleRedraw), false);        // idle → not "activity"
    assert.strictEqual(d.isRenderedFrameChunk(idleRedraw), true);  // …but codex DID paint → load done

    const idleRepaintWithHistory = '\x1b[?2026h' +
      '\x1b[1;1H\x1b[K• Ran the rendering tests and finished coding the fix' +
      '\x1b[43;1H\x1b[1m›\x1b[43;3H\x1b[22m\x1b[2mRun /review on my current changes' +
      '\x1b[45;1H  gpt-5.5 xhigh · ~/ws/project';
    assert.strictEqual(d.isRenderedFrameChunk(idleRepaintWithHistory), true);

    // A busy frame is also a rendered frame (the runtime path already catches it; harmless overlap).
    const busyRepaint = '\x1b[?2026h\x1b[23;2H\x1b[0m\x1b[49m\x1b[K• Working (12s • esc to interrupt)';
    assert.strictEqual(d.isRenderedFrameChunk(busyRepaint), true);
  });

  test('isRenderedFrameChunk: line-oriented startup chrome / blanks do NOT count (no premature dismiss)', () => {
    // The dismiss must wait for codex's real TUI frame. MCP/skill startup diagnostics are printed
    // line-oriented (no cursor addressing), so they must NOT clear the resume-load flag early and
    // blank the tab while the rollout is still loading. Empty / cursor-only chunks are excluded too.
    const d = getStateDetector('codex');
    assert.strictEqual(d.isRenderedFrameChunk('Skipped loading 1 skill(s) due to invalid SKILL.md files.\n'), false);
    assert.strictEqual(d.isRenderedFrameChunk('/Users/example-test/skills/foo/SKILL.md: invalid description\n'), false);
    assert.strictEqual(d.isRenderedFrameChunk(''), false);
    assert.strictEqual(d.isRenderedFrameChunk('   \n\r\n'), false);
    // Cursor-addressed but no real text (cursor-shape repaint) → not a content frame.
    const cursorShapeRepaint = '\x1b[?2026h\x1b[20;2H\x1b[0m\x1b[49m\x1b[K\x1b[21;2H\x1b[0m\x1b[49m\x1b[K\x1b[0 q\x1b[?25h';
    assert.strictEqual(d.isRenderedFrameChunk(cursorShapeRepaint), false);
  });

  test('does not treat a composer cursor-shape repaint as activity (DECSCUSR strip)', () => {
    // Real Codex composer-region repaint (rows 20-24) wrapped in a sync update,
    // ending with a DECSCUSR cursor-shape "\x1b[0 q" (CSI with a space intermediate).
    // stripAnsi previously missed that form, leaving a stray "q"/"0 q" that read as
    // printable content and scored the repaint active=true. There is no real text
    // here — it must be non-active.
    const d = getStateDetector('codex');
    const cursorShapeRepaint = '\x1b[?2026h' +
      '\x1b[20;2H\x1b[0m\x1b[49m\x1b[K\x1b[21;2H\x1b[0m\x1b[49m\x1b[K' +
      '\x1b[22;34H\x1b[0m\x1b[49m\x1b[K\x1b[23;2H\x1b[0m\x1b[49m\x1b[K' +
      '\x1b[24;60H\x1b[0m\x1b[49m\x1b[K\x1b[39m\x1b[49m\x1b[0m\x1b[0 q\x1b[?25h\x1b[22;3H\x1b[?2026l';
    assert.strictEqual(d.isActiveChunk(cursorShapeRepaint), false);
  });

  test('classifies Codex status-only redraw fragments separately', () => {
    const d = getStateDetector('codex');
    assert.strictEqual(d.isStatusOnlyChunk('\x1b[23;2H\x1b[0m\x1b[49m\x1b[KWorking'), true);
    assert.strictEqual(d.isBusyStatusChunk('\x1b[23;2H\x1b[0m\x1b[49m\x1b[KWorking'), true);
    assert.strictEqual(d.isStatusOnlyChunk('\x1b[23;2H\x1b[0m\x1b[49m\x1b[KWorking 5'), true);
    assert.strictEqual(d.isBusyStatusChunk('\x1b[23;2H\x1b[0m\x1b[49m\x1b[KWorking 5'), true);
    assert.strictEqual(d.isStatusOnlyChunk('\x1b[23;2H\x1b[0m\x1b[49m\x1b[KWorking (6m16s • esc to interrupt)'), true);
    assert.strictEqual(d.isBusyStatusChunk('\x1b[23;2H\x1b[0m\x1b[49m\x1b[KWorking (6m16s • esc to interrupt)'), true);
    assert.strictEqual(d.isStatusOnlyChunk('\x1b[23;2H\x1b[0m\x1b[49m\x1b[K• Working (12s • esc to interrupt)'), true);
    assert.strictEqual(d.isBusyStatusChunk('\x1b[23;2H\x1b[0m\x1b[49m\x1b[K• Working (12s • esc to interrupt)'), true);
    assert.strictEqual(d.isStatusOnlyChunk('\x1b[23;2H\x1b[KWaiting for background terminal (15m 01s · esc to interrupt)'), true);
    assert.strictEqual(d.isBusyStatusChunk('\x1b[23;2H\x1b[KWaiting for background terminal (15m 01s · esc to interrupt)'), true);
    assert.strictEqual(d.isStatusOnlyChunk('\x1b[23;2H\x1b[0m\x1b[49m\x1b[K•◦g'), true);
    assert.strictEqual(d.isBusyStatusChunk('\x1b[23;2H\x1b[0m\x1b[49m\x1b[K•◦g'), false);
    assert.strictEqual(d.isStatusOnlyChunk('Reading file server.js\n'), false);
  });

  test('Codex free-form status headers (Compacting context, Reconnecting…) are busy, not a ready composer', () => {
    const d = getStateDetector('codex');
    const row = (s) => '\x1b[23;2H\x1b[0m\x1b[49m\x1b[K' + s;
    for (const line of [
      '◦ Compacting context (1m 19s • esc to interrupt)',
      'Compacting context (0s • esc to interrupt)',
      'Compacting context (59s • esc to interrupt)',
      'Compacting context (59m 59s • esc to interrupt)',
      '• Compacting context (1h 01m 01s • esc to interrupt)',
      'Reconnecting… (3s • esc to interrupt)',
      'Compacting context (4s • esc to interrupt) · 1 background terminal running · /ps to view · /stop to close',
    ]) {
      assert.strictEqual(d.isBusyStatusChunk(row(line)), true, line);
      assert.strictEqual(d.isStatusOnlyChunk(row(line)), true, line);
      assert.strictEqual(d.isActiveChunk(row(line)), true, line);
      assert.strictEqual(d.textHasCodexBusyStatus(line), true, line);
      assert.strictEqual(d.detectActivelyGenerating(line), true, line);
    }
    // Existing Working shapes stay busy.
    for (const line of ['Working (6m16s • esc to interrupt)', '• Working (12s • esc to interrupt)', 'Working 5', 'Working']) {
      assert.strictEqual(d.isBusyStatusChunk(row(line)), true, line);
    }
    // The compacting frame with the composer + footer below is NOT a ready/finished composer.
    const frame = ['◦ Compacting context (1m 19s • esc to interrupt)', '  └ Making room to continue.', '',
      '• Messages to be submitted at end of turn', '  ↳ deep dive', '', '› Ask Codex to do anything', '',
      '  GPT-6.1-Sol high · ~/ws/project/.claude/worktrees/memda · memda'].join('\n');
    assert.strictEqual(d.detectReadyComposer(frame), false);
    assert.strictEqual(d.detectTurnFinished(frame), false);
    assert.strictEqual(d.detectActivelyGenerating(frame), true);
    // Same frame minus the status line IS a finished composer (unchanged).
    const idle = frame.split('\n').slice(2).join('\n');
    assert.strictEqual(d.detectReadyComposer(idle), true);
    assert.strictEqual(d.detectTurnFinished(idle), true);
    // Negatives: prose and the bare composer are not busy.
    for (const line of [
      'The Working group (5s • note) esc to interrupt later',
      'Ask Codex to do anything',
      'Compacting context (soon • esc to interrupt)',
      '(5s • esc to interrupt)',
      '› Compacting context (5s • esc to interrupt)',
    ]) {
      assert.strictEqual(d.textHasCodexBusyStatus(line), false, line);
      assert.strictEqual(d.isBusyStatusChunk(row(line)), false, line);
    }
  });

  test('keeps real Codex output active', () => {
    const d = getStateDetector('codex');
    assert.strictEqual(d.isActiveChunk('Reading file server.js\n'), true);
    assert.strictEqual(d.isActiveChunk('\x1b[31mError\x1b[0m: failed'), true);
    // CONTRACT CHANGE (positive-evidence classifier): a cursor-addressed
    // region repaint with ordinary words but NO live busy-status line is TUI
    // chrome, not agent work. While codex genuinely works, the "Working …
    // esc to interrupt" status row repaints continuously (strict-matched per
    // chunk and reassembled across chunk splits by the server's rolling
    // busy-evidence buffer), so running detection does not depend on chunks
    // like this one.
    assert.strictEqual(d.isActiveChunk('\x1b[23;2H\x1b[0m\x1b[49m\x1b[Kfix bug'), false);
    assert.strictEqual(d.isStatusOnlyChunk('\x1b[23;2H\x1b[0m\x1b[49m\x1b[Kfix bug'), true);
  });

  test('suppresses idle TUI chrome repaints (MCP startup / welcome / keyboard negotiation)', () => {
    // Three idle TUI chrome shapes: none contains agent work, so none may score
    // activeChunk=true and hold the sidebar on "Running" for the codex hold.
    const d = getStateDetector('codex');

    // 1. Keyboard-protocol negotiation (modifyOtherKeys / kitty query).
    //    stripAnsi previously missed `>`-prefixed private CSI sequences,
    //    leaving "[>4;0m[>7u" as printable content.
    const keyboardNegotiation = '\x1b[>4;0m\x1b[>7u';
    assert.strictEqual(d.isActiveChunk(keyboardNegotiation), false);

    // 2. Welcome-box frame repaint (box-drawing rows, reverse-index scroll).
    const welcomeBox = '\x1b[?2026h\x1b[1;32r\x1b[1;1H\x1bM\x1bM\x1bM\x1bM\x1bM\x1bM\x1bM\x1bM\x1b[r\x1b[1;8r\x1b[1;1H\r\n' +
      '\x1b[39;49m\x1b[K\x1b[2m╭─────────────────────────────────────────────╮\x1b[39m\x1b[49m\x1b[0m\r\n';
    assert.strictEqual(d.isActiveChunk(welcomeBox), false);

    // 3. MCP startup-status repaint — codex painting its sample tool servers
    //    ("example-widget-mcp", "sample-catalogue") into its status region while MCP
    //    servers spin up. Cursor-addressed, wrapped in a sync update, real words, no
    //    busy line. SYNTHETIC frame (not captured from any terminal).
    const mcpStartupRepaint = '\x1b[?2026h\x1b[6;3H\x1b[0m\x1b[49m\x1b[K\x1b[7;41H\x1b[0m\x1b[49m\x1b[K' +
      '\x1b[8;3H\x1b[0m\x1b[49m\x1b[K\x1b[9;18H\x1b[0m\x1b[49m\x1b[K' +
      '\x1b[10;3H\x1b[0m\x1b[49m\x1b[K' +
      '\x1b[7;9H\x1b[2mexample\x1b[7;17Hwidget\x1b[7;24Hmcp\x1b[22m,\x1b[7;28Hsample\x1b[7;35Hcatalogue' +
      '\x1b[39m\x1b[49m\x1b[0m\x1b[0 q\x1b[?25h\x1b[9;2H\x1b[?2026l';
    assert.strictEqual(d.isActiveChunk(mcpStartupRepaint), false);
    assert.strictEqual(d.isStatusOnlyChunk(mcpStartupRepaint), true);
    assert.strictEqual(d.isBusyStatusChunk(mcpStartupRepaint), false);

    // 4. The same full-frame split failure mode: the HISTORY-carrying chunk of
    //    a frame repaint (no prompt, no footer, no busy line in this chunk).
    const splitFrameHistoryChunk = '\x1b[?2026h' +
      '\x1b[1;1H\x1b[K• Ran the rendering tests and finished coding the fix' +
      '\x1b[2;1H\x1b[K  Everything is going well, the work is done';
    assert.strictEqual(d.isActiveChunk(splitFrameHistoryChunk), false);
    assert.strictEqual(d.isStatusOnlyChunk(splitFrameHistoryChunk), true);

    // Guards: genuine busy evidence in the SAME shapes must stay active.
    const splitFrameWithBusyLine = '\x1b[?2026h' +
      '\x1b[1;1H\x1b[K• Ran the rendering tests, still coding' +
      '\x1b[44;1H\x1b[K• Working (12s • esc to interrupt)';
    assert.strictEqual(d.isActiveChunk(splitFrameWithBusyLine), true);
    assert.strictEqual(d.isStatusOnlyChunk(splitFrameWithBusyLine), false);
  });

  test('detectTurnFinished recognizes the idle ready composer', () => {
    const d = getStateDetector('codex');
    const idle = [
      '— Worked for 13m 18s —',
      '',
      '› Use /skills to list available skills',
      '',
      'gpt-5.5 xhigh · ~/ws/project/.claude/worktrees/codex-remote',
    ].join('\n');
    assert.strictEqual(d.detectTurnFinished(idle), true);
    // Works on a raw cursor-addressed redraw tail too.
    const idleRedraw = '\x1b[?2026h\x1b[43;1H\x1b[1m›\x1b[43;3H\x1b[22m\x1b[2mUse /skills to list available skills' +
      '\x1b[45;1H  gpt-5.5 xhigh · ~/ws/project';
    assert.strictEqual(d.detectTurnFinished(idleRedraw), true);
  });

  test('detectTurnFinished is false while a Working status line is present', () => {
    const d = getStateDetector('codex');
    const working = [
      '› Implement the fix',
      '• Working (12s • esc to interrupt)',
      'gpt-5.5 xhigh · ~/ws/project',
    ].join('\n');
    assert.strictEqual(d.detectTurnFinished(working), false);
  });

  test('detectTurnFinished is false for a pending approval/choice (even with footer)', () => {
    const d = getStateDetector('codex');
    const approval = [
      'Would you like to run the following command?',
      '$ rm -rf build',
      '› 1. Yes, proceed (y)',
      '  2. No, tell Codex what to do differently (esc)',
      'Press enter to confirm or esc to cancel',
      'gpt-5.5 xhigh · ~/ws/project',
    ].join('\n');
    assert.strictEqual(d.detectTurnFinished(approval), false);
  });

  // Regression: a Codex session was marked idle/"Needs You" while its screen still
  // showed a live "Working (… • esc to interrupt)" line. Root cause: when a
  // backgrounded `exec` terminal is live, Codex appends " · N background terminal(s)
  // running · /ps to view · /stop to close" onto the SAME line as "esc to interrupt)".
  // The busy-line regex was end-anchored right after "esc to interrupt", so this
  // composite line matched neither detectTurnFinished's busy-guard nor
  // detectActivelyGenerating — detectTurnFinished read the still-painted composer as
  // "finished" AND the generating-gate (server.js _providerActivelyGenerating) failed
  // to suppress it. These fixtures pin the composite shape.
  test('detectTurnFinished/detectActivelyGenerating: Working+background-terminal footer on one line is NOT finished (routing regression)', () => {
    const d = getStateDetector('codex');
    const snippet1 = [
      '• Working (2m 0s • esc to interrupt) · 1 background terminal running · /ps to view · /stop to close',
      '› Example prompt',
      '  gpt-5.6-sol medium · ~/ws/project/...',
    ].join('\n');
    assert.strictEqual(d.detectTurnFinished(snippet1), false, 'must not read as a finished/idle composer');
    assert.strictEqual(d.detectActivelyGenerating(snippet1), true, 'must be recognized as actively generating');

    // The second fixture: a per-tool trace line ("└ network access to …")
    // sits directly above the composer instead of the Working line in this 3-line
    // tail excerpt. The full viewport the real detector runs against still carries
    // the persistent Working+background-terminal status bar somewhere in it (Codex
    // repaints it as a fixed row); wherever it appears, the fix must still catch it.
    const snippet2WithFullStatusBar = [
      '• Working (2m 5s • esc to interrupt) · 1 background terminal running · /ps to view · /stop to close',
      '  └ network access to https://example.com:443',
      '› Example prompt',
      '  gpt-5.6-sol medium · ~/ws/project/...',
    ].join('\n');
    assert.strictEqual(d.detectTurnFinished(snippet2WithFullStatusBar), false);
    assert.strictEqual(d.detectActivelyGenerating(snippet2WithFullStatusBar), true);

    // The compact "Working <duration>" status form must survive the same trailing
    // background-terminal footer segment.
    const compactWithFooter = 'Working 45s · 2 background terminals running · /ps to view · /stop to close';
    assert.strictEqual(d.textHasCodexBusyStatus(compactWithFooter), true);
  });

  // Guard the other direction: a genuinely idle Codex composer with NO Working line
  // (even one that happens to mention "background terminal" in unrelated prose, or
  // shows the running-badge count via codexBackgroundTerminalCount from a stale
  // footer) must still resolve to finished/idle so real idle-notify is unaffected.
  test('a genuinely idle composer (no Working line) still reads as finished, even with background-terminal-shaped footer text nearby', () => {
    const d = getStateDetector('codex');
    const idleWithNoBackgroundTerminal = [
      '› Run /review on my current changes',
      '  gpt-5.5 xhigh · ~/ws/project',
    ].join('\n');
    assert.strictEqual(d.detectTurnFinished(idleWithNoBackgroundTerminal), true);
    assert.strictEqual(d.detectActivelyGenerating(idleWithNoBackgroundTerminal), false);

    // Ordinary prose beginning with "working" (no parens, no esc-to-interrupt, no
    // bullet-separated footer directly after) must not false-positive as busy.
    assert.strictEqual(d.textHasCodexBusyStatus('Working on the fix now'), false);
    assert.strictEqual(d.textHasCodexBusyStatus('working session details'), false);
  });

  test('detectTurnFinished is false without the model footer (plain shell prompt)', () => {
    const d = getStateDetector('codex');
    assert.strictEqual(d.detectTurnFinished('› just some text with no footer'), false);
    assert.strictEqual(d.detectTurnFinished(''), false);
  });
});

describe('opencode detector', () => {
  test('suppresses prompt/footer redraws and passive skill diagnostics', () => {
    const d = getStateDetector('opencode');
    const redraw = '\x1b[?2026h\x1b[23;2H\x1b[K> Run /review on my current changes' +
      '\x1b[24;2H\x1b[Kgpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/opencode';
    assert.strictEqual(d.isActiveChunk(redraw), false);
    assert.strictEqual(d.isStatusOnlyChunk(redraw), true);
    assert.strictEqual(d.isBusyStatusChunk(redraw), false);
    assert.deepStrictEqual(d.detectWaitingInput(redraw), { reason: 'input' });
    assert.strictEqual(d.isActiveChunk('Skipped loading 1 skill(s) due to invalid SKILL.md files.\n'), false);
  });

  test('keeps real OpenCode output and busy status active', () => {
    const d = getStateDetector('opencode');
    assert.strictEqual(d.isActiveChunk('Reading package.json\n'), true);
    assert.strictEqual(d.isActiveChunk('\x1b[23;2H\x1b[KWorking (12s · esc to interrupt)'), true);
    assert.strictEqual(d.isBusyStatusChunk('\x1b[23;2H\x1b[KWorking (12s · esc to interrupt)'), true);
    assert.strictEqual(d.isActiveChunk('\x1b[23;2H\x1b[KWaiting for background terminal (15m 01s · esc to interrupt)'), true);
    assert.strictEqual(d.isBusyStatusChunk('\x1b[23;2H\x1b[KWaiting for background terminal (15m 01s · esc to interrupt)'), true);
  });
});

describe('cursor detector', () => {
  test('suppresses prompt/footer redraws while keeping Composing busy status active', () => {
    const d = getStateDetector('cursor');
    const idleRedraw = '\x1b[?2026h' +
      '\x1b[37;2H\x1b[K› Add a follow-up' +
      '\x1b[40;2H\x1b[KComposer 2.5 Fast · ~/ws/project/.claude/worktrees/agent · agent';
    const busyRedraw = '\x1b[?2026h\x1b[41;2H\x1b[KComposing (12s · ctrl+c to stop)';
    const backgroundTerminalRedraw = '\x1b[?2026h\x1b[41;2H\x1b[KWaiting for background terminal (15m 01s · esc to interrupt)';
    assert.strictEqual(d.isActiveChunk(idleRedraw), false);
    assert.strictEqual(d.isStatusOnlyChunk(idleRedraw), true);
    assert.strictEqual(d.isBusyStatusChunk(idleRedraw), false);
    assert.deepStrictEqual(d.detectWaitingInput(idleRedraw), { reason: 'input' });
    assert.strictEqual(d.isActiveChunk(busyRedraw), true);
    assert.strictEqual(d.isStatusOnlyChunk(busyRedraw), true);
    assert.strictEqual(d.isBusyStatusChunk(busyRedraw), true);
    assert.strictEqual(d.isActiveChunk(backgroundTerminalRedraw), true);
    assert.strictEqual(d.isStatusOnlyChunk(backgroundTerminalRedraw), true);
    assert.strictEqual(d.isBusyStatusChunk(backgroundTerminalRedraw), true);
  });

  test('suppresses split Cursor Agent idle welcome/composer redraws', () => {
    const d = getStateDetector('cursor');
    const idleWelcome = '\x1b[?2026h' +
      '\x1b[4;1H\x1b[KCursor Agent' +
      '\x1b[5;1H\x1b[Kv2026.05.28-a70ca7c' +
      '\x1b[6;1H\x1b[KUse /plan to iterate on an implementation plan before code changes.' +
      '\x1b[10;1H\x1b[K→ Plan, search, build anything' +
      '\x1b[14;1H\x1b[KComposer 2.5 Fast' +
      '\x1b[15;1H\x1b[K~/ws/project/.claude/worktrees/agent · agent';
    assert.deepStrictEqual(d._test.printableLines(idleWelcome), [
      'Cursor Agent',
      'v2026.05.28-a70ca7c',
      'Use /plan to iterate on an implementation plan before code changes.',
      '→ Plan, search, build anything',
      'Composer 2.5 Fast',
      '~/ws/project/.claude/worktrees/agent · agent',
    ]);
    assert.strictEqual(d.isActiveChunk(idleWelcome), false);
    assert.strictEqual(d.isStatusOnlyChunk(idleWelcome), true);
    assert.strictEqual(d.isBusyStatusChunk(idleWelcome), false);
    assert.deepStrictEqual(d.detectWaitingInput(idleWelcome), { reason: 'input' });
  });

  test('keeps real Cursor output active', () => {
    const d = getStateDetector('cursor');
    assert.strictEqual(d.isActiveChunk('Reading package.json\n'), true);
    assert.strictEqual(d.isActiveChunk('\x1b[23;2H\x1b[KError: Something went wrong. Please try again.'), true);
  });
});

describe('gemini detector', () => {
  test('suppresses Gemini TUI redraw fragments', () => {
    const d = getStateDetector('gemini');
    assert.strictEqual(d.isActiveChunk('\x1b[?2026h\x1b[23;2H\x1b[KThinking...'), false);
    assert.strictEqual(d.isActiveChunk('\x1b[23;2H\x1b[Kesc to cancel'), false);
    assert.strictEqual(d.isActiveChunk('\x1b[3A\x1b[Kctrl+c to quit'), false);
  });

  test('keeps real Gemini output active', () => {
    const d = getStateDetector('gemini');
    assert.strictEqual(d.isActiveChunk('Reading package.json\n'), true);
    assert.strictEqual(d.isActiveChunk('\x1b[23;2H\x1b[KPatched app.js'), true);
  });
});

describe('live-prompt detection (banner gate)', () => {
  // The exact reported false-positive: a Codex session finished/idle at its
  // composer, merge prose above, the passive "tell the model what to do
  // differently" interrupt line (NOT the "tell Codex" widget), model footer.
  const codexFinished = [
    'merged into main as 1a2b3c4d',
    'Verified:',
    'Conversation interrupted - tell the model what to do differently.',
    '1. rerun the example sweep. 2. why does the cleanup miss some items?',
    '> Write tests for @filename',
    'gpt-5.5 xhigh · ~/ws/project/.claude/worktrees/models',
  ].join('\n');
  const codexApproval = [
    'Would you like to run the following command?',
    'rm -rf build/',
    '> 1. Yes',
    '  2. No',
    'Press enter to confirm or esc to cancel',
    'gpt-5.5 xhigh · ~/ws/project',
  ].join('\n');
  const claudeApproval = [
    'Do you want to make this edit to server.js?',
    '❯ 1. Yes',
    '  2. No, and tell Claude what to do differently',
    'Press enter to confirm',
  ].join('\n');
  const claudeProseWithFooter = [
    'I will review the panel. Do you want to proceed with the merge?',
    '1. Review the diff',
    '2. Merge now',
    '› ',
    'auto mode on (shift+tab to cycle) · esc to interrupt',
  ].join('\n');

  test('codex finished/idle composer is NOT a live prompt', () => {
    const d = getStateDetector('codex');
    assert.strictEqual(d.detectWaitingInput(codexFinished), null);
    assert.strictEqual(d.detectTurnFinished(codexFinished), true);
    assert.deepStrictEqual(isSessionAtLivePrompt('codex', codexFinished), { live: false, reason: null });
  });

  test('codex real run-command widget IS a live approval', () => {
    const d = getStateDetector('codex');
    assert.deepStrictEqual(d.detectWaitingInput(codexApproval), { reason: 'approval' });
    assert.strictEqual(d.detectTurnFinished(codexApproval), false);
    assert.deepStrictEqual(isSessionAtLivePrompt('codex', codexApproval), { live: true, reason: 'approval' });
  });

  test('codex busy (Working) never reads as waiting even with command prose', () => {
    const d = getStateDetector('codex');
    const busy = 'Would you like to run the following command? (explaining)\nWorking (5s) • esc to interrupt';
    assert.strictEqual(d.detectWaitingInput(busy), null);
  });

  // Regression: a Codex EDIT approval ("Would you like to make the following
  // edits?") is a tool-permission approval, NOT a user-choice menu. Before the
  // fix, only the run-command question was recognized as 'approval'; the edit /
  // permissions / network / MCP questions fell through to the confirm-footer
  // branch and were reported as 'choice', so the shadow approver's choice-gate
  // skipped them and they sat as "Needs You" forever (never auto-approved).
  test('codex edit-approval widget IS a live approval, not a choice', () => {
    const d = getStateDetector('codex');
    const codexEditApproval = [
      '84 +    const inTok = Number(usage.input_tokens) || 0;',
      '116 +});',
      'Would you like to make the following edits?',
      '› 1. Yes, proceed (y)',
      '  2. Yes, and don\'t ask again for these files (a)',
      '  3. No, and tell Codex what to do differently (esc)',
      'Press enter to confirm or esc to cancel',
      'gpt-5.5 xhigh · ~/ws/project',
    ].join('\n');
    assert.deepStrictEqual(d.detectWaitingInput(codexEditApproval), { reason: 'approval' });
    assert.strictEqual(d.detectTurnFinished(codexEditApproval), false);
    assert.deepStrictEqual(isSessionAtLivePrompt('codex', codexEditApproval), { live: true, reason: 'approval' });
  });

  // A Codex connector (codex_apps) MCP approval — "Allow Google Drive to
  // run tool …?" with an echo line that has no "({...})" suffix — is a
  // tool-permission approval too. Before the fix the MCP widget check found no
  // (server, tool) pair, so the prompt fell through to the conservative
  // 'choice' branch and was never auto-reviewed.
  test('codex connector (codex_apps) approval widget IS a live approval, not a choice', () => {
    const d = getStateDetector('codex');
    const codexConnectorApproval = [
      '• Calling codex_apps.google_drive.update_file',
      '  └ Show details',
      '',
      'Field 1/1',
      'Allow Google Drive to run tool "google_drive.update_file"?',
      '',
      'fileId: abc',
      'name: Sampledoc',
      '',
      '› 1. Allow                    Run the tool and continue',
      '  2. Allow for this session   Run the tool and remember this choice for this session',
      '  3. Always allow             Run the tool and remember this choice for future tool calls',
      '  4. Cancel                   Cancel this tool call',
      'enter to submit | esc to cancel',
    ].join('\n');
    assert.deepStrictEqual(d.detectWaitingInput(codexConnectorApproval), { reason: 'approval' });
    assert.strictEqual(d.detectTurnFinished(codexConnectorApproval), false);
    assert.deepStrictEqual(isSessionAtLivePrompt('codex', codexConnectorApproval), { live: true, reason: 'approval' });
  });

  // Regression: a run-command approval whose command is LONG (a `node -e "…"` one-liner)
  // wraps across many viewport rows, pushing "Would you like to run the following
  // command?" above the 10-line bottom tail while the confirm footer still anchors the
  // bottom. detectWaitingInput saw only the footer in the tail and reported 'choice' →
  // the shadow approver's choice-gate SKIPPED it → a rule-approvable `Bash(node:*)`
  // command parked on "Needs You" forever. Classification must be length-INDEPENDENT
  // (the question's distance from the footer is unbounded).
  test('codex run-approval with a tall wrapped command IS an approval, not a choice', () => {
    const d = getStateDetector('codex');
    const tallNodeApproval = [
      'Would you like to run the following command?',
      'Reason: run a long script outside the sandbox so the GPU is reachable?',
      "$ node -e \"const {runExampleJob}=require('./scripts/example-job');",
      "runExampleJob({suite:'example-suite', model:'example-model',",
      "adapterPath:'/tmp/example-run/adapters/x',",
      "metadata:{datasetVersion:'example-dataset-v1', adapterHash:'000000'},",
      "ids:['item-001','item-003'], repeats:1, timeoutMs:600000, record:true,",
      "resultsDir:'/tmp/example-results'}).then(r=>console.log(JSON",
      ".stringify(r,null,2))).catch(e=>{console.error(e.stack); process.exit(1);});\"",
      '1. Yes, proceed (y)',
      "2. Yes, and don't ask again for commands that start with `node -e` (p)",
      '3. No, and tell Codex what to do differently (esc)',
      'Press enter to confirm or esc to cancel',
    ].join('\n');
    assert.deepStrictEqual(d.detectWaitingInput(tallNodeApproval), { reason: 'approval' });
    assert.deepStrictEqual(isSessionAtLivePrompt('codex', tallNodeApproval), { live: true, reason: 'approval' });
  });

  // The sub-agent-thread widget is a genuine 3-option menu where "No" is
  // option 3 and the durable-allow label (option 2) is far longer than 80 chars —
  // the old CODEX_YESNO_MENU_RE (`1. Yes` … `2. No` within an 80-char window)
  // matched neither shape. Must still be recognized as a live approval, with and
  // without surrounding churn (spinner frames / "Working" lines).
  test('codex sub-agent-thread 3-option widget IS a live approval (fixture + withChurn)', () => {
    const d = getStateDetector('codex');
    const widget = require('../tests/fixtures/codex-threaded-widget');
    assert.deepStrictEqual(d.detectWaitingInput(widget.text), { reason: 'approval' });
    assert.strictEqual(d.detectTurnFinished(widget.text), false);
    assert.deepStrictEqual(isSessionAtLivePrompt('codex', widget.text), { live: true, reason: 'approval' });

    const churned = widget.withChurn('some earlier tool output line', 'gpt-5.5 xhigh · ~/ws/project');
    assert.deepStrictEqual(d.detectWaitingInput(churned), { reason: 'approval' });

    assert.deepStrictEqual(d.detectWaitingInput(widget.legacyFooterText), { reason: 'approval' });
  });

  // Length-independence: even when the wrapped command is 50+ rows (question far
  // beyond any fixed-line window), the approval question is still found within the
  // current widget block, so it stays an 'approval'. This is the case a magic
  // `slice(-40)` window would silently miss.
  test('codex run-approval with a 50-row command is STILL an approval (no fixed-window miss)', () => {
    const d = getStateDetector('codex');
    const huge = [
      'Would you like to run the following command?',
      'Reason: massive generated migration',
      '$ node -e "',
      ...Array.from({ length: 50 }, (_, i) => `  step_${i}(); // wrapped continuation row ${i} of a very long one-liner`),
      '"',
      '1. Yes, proceed (y)',
      '2. No, and tell Codex what to do differently (esc)',
      'Press enter to confirm or esc to cancel',
    ].join('\n');
    assert.deepStrictEqual(d.detectWaitingInput(huge), { reason: 'approval' });
  });

  // Even if the question scrolls clean off the captured frame, the OPTION LIST
  // (pinned to the footer at the bottom) reveals it is an approval: a Yes/proceed
  // option means "approve the proposed action", not a user choice.
  test('codex approval recognized from the Yes/proceed option when the question is gone', () => {
    const d = getStateDetector('codex');
    const optionOnly = [
      ...Array.from({ length: 30 }, (_, i) => `output line ${i} of a long scrolled command result`),
      '1. Yes, proceed (y)',
      "2. Yes, and don't ask again (a)",
      '3. No, and tell Codex what to do differently (esc)',
      'Press enter to confirm or esc to cancel',
    ].join('\n');
    assert.deepStrictEqual(d.detectWaitingInput(optionOnly), { reason: 'approval' });
  });

  // Floor: a confirm footer whose options are DOMAIN VALUES (a genuine user choice,
  // not Yes/proceed/approve) with no approval question reports the conservative
  // 'choice' — the shadow approver must NOT auto-press a user-facing selection.
  test('codex confirm footer with non-yes/no option values stays a choice', () => {
    const d = getStateDetector('codex');
    const realChoice = [
      ...Array.from({ length: 20 }, (_, i) => `analysis line ${i}`),
      'Which model should handle this?',
      '1. Kimi / Moonshot',
      '2. DeepSeek',
      '3. Claude Opus',
      'Press enter to confirm or esc to cancel',
    ].join('\n');
    assert.deepStrictEqual(d.detectWaitingInput(realChoice), { reason: 'choice' });
  });

  test('codex permissions / network / MCP approval questions are live approvals', () => {
    const d = getStateDetector('codex');
    const grant = [
      'Would you like to grant these permissions?',
      '› 1. Yes', '  2. No',
      'Press enter to confirm or esc to cancel',
    ].join('\n');
    const network = [
      'Do you want to approve network access?',
      '› 1. Yes', '  2. No',
      'Press enter to confirm or esc to cancel',
    ].join('\n');
    const mcp = [
      'context7 needs your approval.',
      '› 1. Yes', '  2. No',
      'Press enter to confirm or esc to cancel',
    ].join('\n');
    assert.deepStrictEqual(d.detectWaitingInput(grant), { reason: 'approval' });
    assert.deepStrictEqual(d.detectWaitingInput(network), { reason: 'approval' });
    assert.deepStrictEqual(d.detectWaitingInput(mcp), { reason: 'approval' });
  });

  test('codex MCP submit-widget approval is approval, not a generic choice', () => {
    const codexMcpApproval = [
      'Calling codebase-memory-mcp.search_graph({"project":"example-project","query":"example query","limit":30})',
      '',
      'Field 1/1',
      'Allow the codebase-memory-mcp MCP server to run tool "search_graph"?',
      '',
      '› 1. Allow',
      '  2. Allow for this session',
      '  3. Always allow',
      '  4. Cancel',
      'enter to submit | esc to cancel',
      'gpt-5.5 xhigh · ~/ws/project',
    ].join('\n');

    const d = getStateDetector('codex');
    assert.deepStrictEqual(d.detectWaitingInput(codexMcpApproval), { reason: 'approval' });
    assert.strictEqual(d.detectTurnFinished(codexMcpApproval), false);
    assert.deepStrictEqual(isSessionAtLivePrompt('codex', codexMcpApproval), { live: true, reason: 'approval' });
    assert.deepStrictEqual(isSessionAtLivePrompt('codex-mcp', codexMcpApproval), { live: true, reason: 'approval' });
    assert.strictEqual(evaluateWaitState({ providerId: 'codex', viewportText: codexMcpApproval }).kind, 'approval');
    assert.strictEqual(evaluateWaitState({ providerId: 'codex-mcp', viewportText: codexMcpApproval }).kind, 'approval');
  });

  test('codex submit-widget Allow menu without MCP identity stays a choice', () => {
    const d = getStateDetector('codex');
    const genericAllowMenu = [
      'Which browser permission should this profile use?',
      '› 1. Allow screenshots only',
      '  2. Allow accessibility only',
      '  3. Cancel',
      'enter to submit | esc to cancel',
    ].join('\n');

    assert.deepStrictEqual(d.detectWaitingInput(genericAllowMenu), { reason: 'choice' });
    assert.strictEqual(evaluateWaitState({ providerId: 'codex', viewportText: genericAllowMenu }).kind, 'choice');
  });

  test('claude real approval widget IS a live approval', () => {
    const d = getStateDetector('claude-code');
    assert.deepStrictEqual(d.detectWaitingInput(claudeApproval), { reason: 'approval' });
    assert.deepStrictEqual(isSessionAtLivePrompt('claude-code', claudeApproval), { live: true, reason: 'approval' });
  });

  test('claude approval-shaped PROSE with composer footer is NOT a live prompt', () => {
    const d = getStateDetector('claude-code');
    assert.strictEqual(d.detectWaitingInput(claudeProseWithFooter), null);
    assert.deepStrictEqual(isSessionAtLivePrompt('claude-code', claudeProseWithFooter), { live: false, reason: null });
  });

  test('claude idle composer: detectReadyComposer true, not a live prompt', () => {
    const d = getStateDetector('claude-code');
    assert.strictEqual(d.detectReadyComposer('› \n? for shortcuts'), true);
    assert.deepStrictEqual(isSessionAtLivePrompt('claude-code', '› \n? for shortcuts'), { live: false, reason: null });
  });

  // Regression: the recurring "card only shows after restart" bug. A LIVE approval
  // widget can render with the idle/working footer still painted beneath it; the old
  // blanket "footer anywhere ⇒ not a prompt" veto dropped it. Position-aware detection
  // keeps it live because there is no bare composer prompt below the widget.
  test('claude live approval WITH footer beneath it is STILL a live approval', () => {
    const d = getStateDetector('claude-code');
    const claudeApprovalWithFooter = [
      'Do you want to make this edit to server.js?',
      '❯ 1. Yes',
      '  2. No, and tell Claude what to do differently',
      'Press enter to confirm',
      '? for shortcuts · ← for agents',
    ].join('\n');
    assert.deepStrictEqual(d.detectWaitingInput(claudeApprovalWithFooter), { reason: 'approval' });
  });

  // Inverse guard: an ALREADY-ANSWERED approval sitting in scrollback with the agent
  // back at its bare composer below it must NOT read as a live prompt.
  test('claude stale approval above a bare composer is NOT a live prompt', () => {
    const d = getStateDetector('claude-code');
    const staleAboveComposer = [
      'Do you want to make this edit to server.js?',
      '❯ 1. Yes',
      'Press enter to confirm',
      '❯ ',
      '? for shortcuts',
    ].join('\n');
    assert.strictEqual(d.detectWaitingInput(staleAboveComposer), null);
  });

  // Regression: a multi-option "next step" menu whose QUESTION happens to contain
  // approval phrasing ("...How do you want to proceed?") AND whose footer says
  // "Esc to cancel" was misread as a yes/no approval. That rendered Approve/Deny
  // (which inject '1'/Esc) on a 5-option menu, and the approval label path — which
  // looks for a COMMAND — came back blank ("Approval needed:" with no text). The
  // discriminator: the menu options are NOT yes/no-flavored, so it is a CHOICE.
  test('claude non-yes/no numbered menu with approval-phrased question is a CHOICE', () => {
    const d = getStateDetector('claude-code');
    const menu = [
      'The redraw keeps repainting the status line on every tick. How do you want to proceed?',
      '❯ 1. Investigate + fix the repaint',
      '  2. Just quiet the noisy line',
      '  3. Just the diagnosis for now',
      '  4. Type something',
      '  5. Chat about this',
      'Enter to select · ↑/↓ to navigate · Esc to cancel',
    ].join('\n');
    assert.deepStrictEqual(d.detectWaitingInput(menu), { reason: 'choice' });
    assert.deepStrictEqual(isSessionAtLivePrompt('claude-code', menu), { live: true, reason: 'choice' });
  });

  // Guard: a yes/no menu must STAY an approval even when its question uses the same
  // "proceed" phrasing — the options (Yes/No) are the tell, not the question text.
  test('claude yes/no menu with "proceed" question stays an approval', () => {
    const d = getStateDetector('claude-code');
    const approval = [
      'Do you want to proceed with the merge?',
      '❯ 1. Yes',
      '  2. No',
      'Press enter to confirm · esc to cancel',
    ].join('\n');
    assert.deepStrictEqual(d.detectWaitingInput(approval), { reason: 'approval' });
  });

  // Guard: a bare confirm (question + confirm footer, NO numbered menu) stays an
  // approval — the multi-choice reroute must not swallow these.
  test('claude bare confirm prompt (no menu) stays an approval', () => {
    const d = getStateDetector('claude-code');
    const confirm = 'Do you want to proceed?\nPress enter to confirm · esc to cancel';
    assert.deepStrictEqual(d.detectWaitingInput(confirm), { reason: 'approval' });
  });

  test('unknown provider / no detector hook → hide-unless-confident (not live)', () => {
    assert.deepStrictEqual(isSessionAtLivePrompt('bash', claudeApproval), { live: false, reason: null });
    assert.deepStrictEqual(isSessionAtLivePrompt(undefined, codexApproval), { live: false, reason: null });
  });
});

describe('claude detectActivelyGenerating (working "esc to interrupt" footer)', () => {
  // A long, output-quiet tool turn keeps the composer painted; the only thing that
  // tells "working" from "idle awaiting input" is the "esc to interrupt" footer,
  // which Claude shows ONLY while generating / a tool is running. Without this the
  // bare-`❯` idle-notify mislabels an active turn as "Needs You".
  test('working footer with esc to interrupt → generating', () => {
    const d = getStateDetector('claude-code');
    const working = [
      '* Fermenting… (2m 52s ↓ 7.5k tokens)',
      '❯ ',
      '─────────────────────────────',
      '⏵⏵ auto mode on (shift+tab to cycle) · 1 shell · esc to interrupt · ↓ to manage',
    ].join('\n');
    assert.strictEqual(d.detectActivelyGenerating(working), true);
  });

  test('genuinely idle composer (no esc to interrupt) → NOT generating', () => {
    const d = getStateDetector('claude-code');
    const idle = [
      '❯ ',
      '─────────────────────────────',
      '⏵⏵ auto mode on (shift+tab to cycle) · ? for shortcuts',
    ].join('\n');
    assert.strictEqual(d.detectActivelyGenerating(idle), false);
  });

  test('empty / blank input → NOT generating', () => {
    const d = getStateDetector('claude-code');
    assert.strictEqual(d.detectActivelyGenerating(''), false);
    assert.strictEqual(d.detectActivelyGenerating('   \n  '), false);
  });

  // After Claude backgrounds a sub-agent the MAIN turn goes output-quiet and the
  // "esc to interrupt" footer disappears (the footer shows "← for agents · ↓ to
  // manage" instead), yet the session is still WORKING — it paints a live
  // "Waiting for N background agent(s) to finish" status line until the agent
  // returns. Without treating that line as generating, the bare-`❯` composer
  // idle-notify mislabels the waiting session "Needs You".
  test('waiting on a backgrounded agent (no esc to interrupt) → generating', () => {
    const d = getStateDetector('claude-code');
    const waiting = [
      '⎿  Backgrounded agent (↓ to manage · ctrl+o to expand)',
      '',
      '* Waiting for 1 background agent to finish',
      '',
      '❯ continue with the rest of the plans once Plan 1 is reviewed',
      '─────────────────────────────',
      '⏵⏵ auto mode on (shift+tab to cycle) ← for agents · ↓ to manage',
    ].join('\n');
    assert.strictEqual(d.detectActivelyGenerating(waiting), true);
  });

  test('waiting on multiple backgrounded agents → generating', () => {
    const d = getStateDetector('claude-code');
    const waiting = [
      '* Waiting for 3 background agents to finish',
      '❯ ',
      '⏵⏵ auto mode on (shift+tab to cycle) ← for agents · ↓ to manage',
    ].join('\n');
    assert.strictEqual(d.detectActivelyGenerating(waiting), true);
  });

  test('a stale "waiting for background agent" far up in scrollback does not count (tail-only)', () => {
    const d = getStateDetector('claude-code');
    const lines = ['Waiting for 1 background agent to finish'];
    for (let i = 0; i < 20; i++) lines.push('done line ' + i);
    lines.push('❯ ');
    lines.push('? for shortcuts');
    assert.strictEqual(d.detectActivelyGenerating(lines.join('\n')), false);
  });

  test('a stale esc-to-interrupt far up in scrollback does not count (tail-only)', () => {
    const d = getStateDetector('claude-code');
    const lines = ['esc to interrupt'];
    for (let i = 0; i < 20; i++) lines.push('done line ' + i);
    lines.push('❯ ');
    lines.push('? for shortcuts');
    assert.strictEqual(d.detectActivelyGenerating(lines.join('\n')), false);
  });
});

// Every coding agent paints its composer continuously, so the global
// IDLE_PROMPT_PATTERNS (❯ / →▶ / $#%) can match a busy session's composer and
// raise a false "Needs You" during a long, output-quiet turn. The fix makes the
// server's generating-gate provider-generic: each detector exposes
// detectActivelyGenerating so its OWN busy signal suppresses the idle-notify.
describe('detectActivelyGenerating is provider-generic (Needs-You-while-working guard)', () => {
  test('codex: "Working … esc to interrupt" busy status → generating', () => {
    const d = getStateDetector('codex');
    const working = ['user message echoed here', '› ', 'Working (12s) • esc to interrupt'].join('\n');
    assert.strictEqual(d.detectActivelyGenerating(working), true);
  });
  test('codex: idle composer (ready footer, no Working line) → NOT generating', () => {
    const d = getStateDetector('codex');
    const idle = ['› ', 'gpt-5.2-codex  high  ·  ~/ws/project'].join('\n');
    assert.strictEqual(d.detectActivelyGenerating(idle), false);
    assert.strictEqual(d.detectActivelyGenerating(''), false);
  });

  test('cursor: "Generating … esc to interrupt" → generating; idle → not', () => {
    const d = getStateDetector('cursor');
    const working = ['› ', '● Generating response… (esc to interrupt)'].join('\n');
    const idle = ['› ', 'composer-2.5 · ~/ws/project'].join('\n');
    assert.strictEqual(d.detectActivelyGenerating(working), true);
    assert.strictEqual(d.detectActivelyGenerating(idle), false);
  });

  test('opencode: "Working … esc to cancel" → generating; idle → not', () => {
    const d = getStateDetector('opencode');
    const working = ['❯ ', '● Working on it… (esc to cancel)'].join('\n');
    const idle = ['❯ ', 'claude-sonnet · ~/ws/project'].join('\n');
    assert.strictEqual(d.detectActivelyGenerating(working), true);
    assert.strictEqual(d.detectActivelyGenerating(idle), false);
  });

  test('gemini: working interrupt hint → generating; idle "press enter to send" → not', () => {
    const d = getStateDetector('gemini');
    const working = ['› ', 'Thinking… (esc to cancel)'].join('\n');
    const idle = ['› ', 'press enter to send'].join('\n');
    assert.strictEqual(d.detectActivelyGenerating(working), true);
    assert.strictEqual(d.detectActivelyGenerating(idle), false);
  });
  test('gemini: standalone spinner line → generating; verb in prose → not (no over-suppress)', () => {
    const d = getStateDetector('gemini');
    assert.strictEqual(d.detectActivelyGenerating(['✦ Thinking...'].join('\n')), true);
    // The word "working" inside a printed sentence must NOT read as generating.
    const prose = ['I am working on the fix and will run the tests next.', '› ', 'press enter to send'].join('\n');
    assert.strictEqual(d.detectActivelyGenerating(prose), false);
  });

  test('claude: long status-only turn with a backgrounded agent → generating (the long-running Needs-You bug)', () => {
    const d = getStateDetector('claude-code');
    // A frame that paints only a spinner/token status line, with
    // the "esc to interrupt · ← for agents" footer.
    // It emits no "words", so the server's word-output clear never fires — the fix
    // relies on this reading as generating so the stale 'input' wait is cleared.
    const wrangling = [
      '✻ Wrangling… (1m 05s · 8.0k tokens)',
      '  ⎿ Read: src/example.js',
      '❯ ',
      '⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt · ctrl+t to hide tasks · ← for agents',
    ].join('\n');
    assert.strictEqual(d.detectActivelyGenerating(wrangling), true);
    // Background-agent variant: the "esc to interrupt" footer is gone (← for agents only),
    // but the live "Waiting for N background agents to finish" status line proves work.
    const bgWait = [
      'Waiting for 2 background agents to finish',
      '❯ ',
      '⏵⏵ auto mode on (shift+tab to cycle) · ↓ to manage · ← for agents',
    ].join('\n');
    assert.strictEqual(d.detectActivelyGenerating(bgWait), true);
    // Genuine idle composer (no esc-to-interrupt, no background-wait) → NOT generating,
    // so a real "Needs You" still fires.
    const idle = ['❯ ', '? for shortcuts'].join('\n');
    assert.strictEqual(d.detectActivelyGenerating(idle), false);
  });

  test('every detector exposes detectActivelyGenerating', () => {
    for (const id of ['claude-code', 'codex', 'cursor', 'opencode', 'gemini']) {
      assert.strictEqual(typeof getStateDetector(id).detectActivelyGenerating, 'function', id);
    }
  });
});

describe('claude-code detector — box-bordered menus (regression: stale banner over choice)', () => {
  test('detectWaitingInput reads a box-bordered numbered menu as choice', () => {
    const d = getStateDetector('claude-code');
    const r = d.detectWaitingInput([
      '│ How broadly should the agent auto-approve?   │',
      '│ ❯ 1. Standard (recommended)                  │',
      '│   2. Broad                                   │',
      '│   3. Basic                                   │',
      '│   4. Point elsewhere now                     │',
      'Enter to select · ↑/↓ to navigate · Esc to cancel',
    ].join('\n'));
    assert.ok(r && r.reason === 'choice', 'border-prefixed options still read as a choice menu');
  });
});

describe('codex detector — background-terminal footer (running badge)', () => {
  const d = getStateDetector('codex');
  test('reports the count from the "N background terminal running" footer', () => {
    assert.strictEqual(
      d.codexBackgroundTerminalCount('◦ Working (45m 36s • esc to interrupt) · 1 background terminal running · /ps to view · /stop to close'),
      1,
    );
    assert.strictEqual(d.codexBackgroundTerminalCount('· 2 background terminals running ·'), 2);
  });
  test('idle composer with no background terminal ⇒ 0', () => {
    assert.strictEqual(
      d.codexBackgroundTerminalCount('› Run /review on my current changes\n  gpt-5.5 xhigh · ~/ws/project'),
      0,
    );
  });
  test('survives ANSI + flattened whitespace in the footer', () => {
    const ansi = '\x1b[2m\x1b[38;5;244m · \x1b[0m1 background terminal\n   running · /ps\x1b[0m';
    assert.strictEqual(d.codexBackgroundTerminalCount(ansi), 1);
  });
  test('empty / non-codex text ⇒ 0 (never throws)', () => {
    assert.strictEqual(d.codexBackgroundTerminalCount(''), 0);
    assert.strictEqual(d.codexBackgroundTerminalCount(null), 0);
    assert.strictEqual(d.codexBackgroundTerminalCount('just some prose about background terminals'), 0);
  });
});

describe('codex detector — spinner-tick chunk (ratatui digit-only repaint)', () => {
  const d = getStateDetector('codex');
  // ratatui re-emits only the changed digit cells each second (wrapped in ?2026h..?2026l),
  // never the busy words — so the text-based busy match misses it and the server needs a
  // distinct "this is a live spinner tick" signal to renew busy evidence.
  const TICK = '\x1b[?2026h\x1b[23;2H9\x1b[?2026l';
  const TICK_K = '\x1b[23;2H\x1b[K8'; // alt cursor-addressed form: position + erase-line + the changed digit cell
  const WORKING = '\x1b[?2026h\x1b[23;2HWorking (10m 28s • esc to interrupt)\x1b[?2026l';
  const IDLE_COMPOSER = '› Find and fix a bug in @filename\ngpt-5.5 xhigh · ~/ws/project';

  test('a digit-only tick IS a spinner tick, but NOT active and NOT busy (those stay unchanged)', () => {
    assert.strictEqual(d.isCodexSpinnerTickChunk(TICK), true);
    assert.strictEqual(d.isCodexSpinnerTickChunk(TICK_K), true);
    assert.strictEqual(d.isActiveChunk(TICK), false);
    assert.strictEqual(d.isBusyStatusChunk(TICK), false);
    assert.strictEqual(d.detectActivelyGenerating(TICK), false);
  });

  test('a full "Working … esc to interrupt" line seeds via detectActivelyGenerating', () => {
    assert.strictEqual(d.detectActivelyGenerating(WORKING), true);
  });

  test('the idle composer is NOT a spinner tick (turn-finished frame, so the window must clear)', () => {
    assert.strictEqual(d.isCodexSpinnerTickChunk(IDLE_COMPOSER), false);
    assert.strictEqual(d.detectTurnFinished(IDLE_COMPOSER), true);
  });

  test('non-status prose / empty ⇒ not a spinner tick (never throws)', () => {
    assert.strictEqual(d.isCodexSpinnerTickChunk(''), false);
    assert.strictEqual(d.isCodexSpinnerTickChunk('some normal output line here'), false);
  });
});
