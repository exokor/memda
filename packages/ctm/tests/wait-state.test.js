'use strict';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { evaluateWaitState, shouldClearWaitCard, deriveChoiceLabel } = require('../lib/wait-state');
const S = require('../server/state');
const waitStatePart = require('../server/parts/30-wait-state');
const getHeadless = require('../server/parts/08-get-headless');
const envFlags = require('../lib/env-flags');
const { createUsageLimitService } = require('../lib/usage-limit/service');
const { DIALOG_QUIET_MS } = require('../lib/blocking-dialog');

describe('evaluateWaitState (canonical session wait/approval classifier)', () => {
  test('a live Claude approval is kind:approval, live:true (with a fingerprint)', () => {
    const r = evaluateWaitState({ providerId: 'claude-code', viewportText: [
      'Do you want to make this edit to server.js?',
      '❯ 1. Yes',
      '  2. No, and tell Claude what to do differently',
      'Press enter to confirm',
    ].join('\n') });
    assert.equal(r.kind, 'approval');
    assert.equal(r.live, true);
    assert.ok(r.fingerprint, 'has a stable fingerprint');
  });

  test('the regression: a live approval WITH footer beneath it is STILL live', () => {
    const r = evaluateWaitState({ providerId: 'claude-code', viewportText: [
      'Do you want to make this edit to server.js?',
      '❯ 1. Yes',
      '  2. No, and tell Claude what to do differently',
      'Press enter to confirm',
      '? for shortcuts · ← for agents',
    ].join('\n') });
    assert.equal(r.kind, 'approval');
    assert.equal(r.live, true);
  });

  test('approval-shaped prose at the idle composer is a non-live finished turn (no false card)', () => {
    const r = evaluateWaitState({ providerId: 'claude-code', viewportText: [
      'I will review the panel. Do you want to proceed with the merge?',
      '1. Review the diff',
      '2. Merge now',
      '› ',
      'auto mode on (shift+tab to cycle) · esc to interrupt',
    ].join('\n') });
    assert.equal(r.kind, 'finished');
    assert.equal(r.live, false);
  });

  // Regression for the "Approval needed: <session title>" false card: a FINISHED
  // coding session sitting at its composer whose OUTPUT contains numbered prose
  // (2./3./4.) and a prose "Want me to…?" question — no widget, no highlighted
  // selector. Must classify as none so the reconcile owner shows nothing (and so the
  // banner never falls back to the session title for a non-prompt). The composer line
  // carries typed draft text (not a bare prompt). The prose is a synthetic sample.
  test('finished session with prose findings + composer draft is kind:none', () => {
    const r = evaluateWaitState({ providerId: 'claude-code', viewportText: [
      'The sample cache is keyed by name only',
      'Other observations',
      '2. Repeated read (low): the sample config is read twice per tick.',
      '3. The example map grows without a bound (low, latent).',
      '4. The sample poller re-reads a fixed block per changed tick (low).',
      'Want me to apply that on the example/branch branch, re-run the checks, and re-verify?',
      '> Yes, apply the change and re-verify',
      '✻ Cooked for 1m 5s',
    ].join('\n') });
    assert.equal(r.kind, 'none');
    assert.equal(r.live, false);
    assert.equal(r.label, '');
  });

  test('a stale answered approval above a bare composer is a non-live finished turn', () => {
    const r = evaluateWaitState({ providerId: 'claude-code', viewportText: [
      'Do you want to make this edit to server.js?',
      '❯ 1. Yes',
      'Press enter to confirm',
      '❯ ',
      '? for shortcuts',
    ].join('\n') });
    assert.equal(r.kind, 'finished');
    assert.equal(r.live, false);
  });

  test('a highlighted numbered selection menu is kind:choice, live:true', () => {
    const r = evaluateWaitState({ providerId: 'claude-code', viewportText: [
      'How far should this go?',
      '❯ 1. Minimal',
      '  2. Balanced',
      '  3. Thorough',
      'Enter to select · Esc to cancel',
    ].join('\n') });
    assert.equal(r.kind, 'choice');
    assert.equal(r.live, true);
    assert.ok(r.fingerprint.startsWith('choice:'));
  });

  test('Codex model and reasoning settings remain choices but are provider-owned', () => {
    for (const title of ['Select Model', 'Select Reasoning Level for gpt-5.6-sol']) {
      const r = evaluateWaitState({ providerId: 'codex', viewportText: [
        title,
        '  1. Low',
        '> 2. Medium (default)',
        '  3. High',
        'Press enter to confirm or esc to go back',
      ].join('\n') });
      assert.equal(r.kind, 'choice');
      assert.equal(r.live, true);
      assert.equal(r.owner, 'provider');
      assert.equal(r.interaction, 'settings-selector');
    }
  });

  test('Claude /model settings screen remains a choice but is provider-owned', () => {
    const r = evaluateWaitState({ providerId: 'claude-code', viewportText: [
      'Select model',
      'Switch between Claude models. Your pick becomes the default for new sessions.',
      '1. Default (recommended)  Opus 4.8 · Our smartest model for complex tasks',
      '❯ 5. Haiku                  Haiku 4.5 · Fastest for quick answers',
      '● High effort (default) ←/→ to adjust',
      'Enter to set as default · s to use this session only · Esc to cancel',
    ].join('\n') });
    assert.equal(r.kind, 'choice');
    assert.equal(r.live, true);
    assert.equal(r.owner, 'provider');
    assert.equal(r.interaction, 'settings-selector');
  });

  test('an agent numbered question (AskUserQuestion) keeps owner:agent', () => {
    const r = evaluateWaitState({ providerId: 'claude-code', viewportText: [
      'How far should this go?',
      '❯ 1. Minimal',
      '  2. Balanced',
      '  3. Thorough',
      'Enter to select · Esc to cancel',
    ].join('\n') });
    assert.equal(r.kind, 'choice');
    assert.equal(r.owner, 'agent');
  });

  // Lock the classification the rescue-net choice-gate relies on: a Claude
  // ExitPlanMode plan-approval must classify as kind:'choice' (not 'approval'),
  // so the auto-approver and the rescue net both stay hands-off on it.
  test('a Claude ExitPlanMode plan approval is kind:choice (hands-off)', () => {
    const r = evaluateWaitState({ providerId: 'claude-code', viewportText: [
      'Claude has written up a plan and is ready to proceed?',
      '❯ 1. Yes, and use auto mode',
      '  2. Yes, manually approve edits',
      '  3. No, refine with Ultraplan on Claude Code on the web',
      '  4. Tell Claude what to change',
    ].join('\n') });
    assert.equal(r.kind, 'choice');
    assert.equal(r.live, true);
  });

  test('empty / whitespace viewport is kind:none', () => {
    assert.equal(evaluateWaitState({ providerId: 'claude-code', viewportText: '' }).kind, 'none');
    assert.equal(evaluateWaitState({ providerId: 'claude-code', viewportText: '   \n  ' }).kind, 'none');
  });

  // Regression: a Codex EDIT approval must classify as kind:'approval', not
  // 'choice'. The server's shadow-approver choice-gate skips choices, so a
  // mislabeled edit prompt never reached the decision cascade and parked on
  // "Needs You". The detector now reports the explicit edit question as an
  // approval, which this canonical classifier must surface as kind:'approval'.
  test('codex edit approval is kind:approval (not skipped as a choice)', () => {
    const r = evaluateWaitState({ providerId: 'codex', viewportText: [
      '116 +});',
      'Would you like to make the following edits?',
      '› 1. Yes, proceed (y)',
      '  2. Yes, and don\'t ask again for these files (a)',
      '  3. No, and tell Codex what to do differently (esc)',
      'Press enter to confirm or esc to cancel',
      'gpt-5.5 xhigh · ~/ws/project',
    ].join('\n') });
    assert.equal(r.kind, 'approval');
    assert.equal(r.live, true);
    assert.ok(r.fingerprint.startsWith('approval:'));
  });

  test('same prompt yields a stable fingerprint across calls (idempotent set/clear)', () => {
    const frame = ['Do you want to proceed?', '❯ 1. Yes', '  2. No', 'Press enter to confirm'].join('\n');
    const a = evaluateWaitState({ providerId: 'claude-code', viewportText: frame });
    const b = evaluateWaitState({ providerId: 'claude-code', viewportText: frame });
    assert.equal(a.fingerprint, b.fingerprint);
  });
});

describe('shouldClearWaitCard (reconcile single-clearer gate)', () => {
  const RAISED = 1000;

  // The bug being fixed: an escalation-owned banner on a settled no-widget frame with
  // NO fresh output must be KEPT (a genuine Codex escalation the detector can't see),
  // not dismissed. This is the only combination that must not clear.
  test('escalation-owned + none + no fresh output ⇒ KEEP (the Codex safety case)', () => {
    const r = shouldClearWaitCard({ wsKind: 'none', prevOwner: 'escalation', lastSignificantOutput: RAISED, raisedAt: RAISED });
    assert.equal(r.clear, false);
  });

  test('escalation-owned + fresh output after raise ⇒ CLEAR (agent moved past it)', () => {
    const r = shouldClearWaitCard({ wsKind: 'none', prevOwner: 'escalation', lastSignificantOutput: RAISED + 50, raisedAt: RAISED });
    assert.equal(r.clear, true);
    assert.equal(r.reason, 'fresh-output');
  });

  test('escalation-owned + ready composer (input) ⇒ CLEAR (moved-on)', () => {
    const r = shouldClearWaitCard({ wsKind: 'input', prevOwner: 'escalation', lastSignificantOutput: RAISED, raisedAt: RAISED });
    assert.equal(r.clear, true);
    assert.equal(r.reason, 'moved-on:input');
  });

  test('escalation-owned + finished turn ⇒ CLEAR (moved-on)', () => {
    const r = shouldClearWaitCard({ wsKind: 'finished', prevOwner: 'escalation', lastSignificantOutput: RAISED, raisedAt: RAISED });
    assert.equal(r.clear, true);
    assert.equal(r.reason, 'moved-on:finished');
  });

  test('reconcile-owned + none ⇒ CLEAR (own detector now sees nothing)', () => {
    const r = shouldClearWaitCard({ wsKind: 'none', prevOwner: 'reconcile', lastSignificantOutput: RAISED, raisedAt: RAISED });
    assert.equal(r.clear, true);
    assert.equal(r.reason, 'reconcile-owned-none');
  });

  test('moved-on takes priority in the reason when multiple signals hold', () => {
    const r = shouldClearWaitCard({ wsKind: 'input', prevOwner: 'reconcile', lastSignificantOutput: RAISED + 50, raisedAt: RAISED });
    assert.equal(r.clear, true);
    assert.equal(r.reason, 'moved-on:input');
  });
});

describe('deriveChoiceLabel (question label for choice/AskUserQuestion menus)', () => {
  // A multi-question AskUserQuestion whose question wraps, with the "?" MID-line
  // (not at end). The old fallback only matched a line ENDING in "?", so the label
  // rendered blank/divider.
  test('extracts the question even when "?" is mid-line and the question wraps', () => {
    const frame = [
      ' Model   Approach   Submit →',
      '────────────────────────────────',
      'Which cache eviction policy should the sample service use (the one noted in the runbook)? This is the single knob I keep getting wrong — the eviction bug',
      'fires only under the least-recently-used policy, so I need the exact one to reproduce it deterministically.',
      '',
      '❯ 1. FIFO',
      '     The staging cache uses this.',
      '  2. LRU',
      '     Least-recently-used, with a size bound.',
      '  3. A time-based expiry cache',
      '  4. Whatever the default is',
      '  5. Type something.',
      '  6. Chat about this',
      '',
      'Enter to select · Tab/Arrow keys to navigate · Esc to cancel',
    ].join('\n');
    assert.equal(
      deriveChoiceLabel(frame),
      'Which cache eviction policy should the sample service use (the one noted in the runbook)?',
    );
  });

  test('reassembles a question split across wrapped terminal rows', () => {
    const frame = [
      '────────────',
      'How should I run it to make it',
      'finish successfully?',
      '❯ 1. Reproduce + fix on /ctm-dev',
      '  2. Type something.',
    ].join('\n');
    assert.equal(deriveChoiceLabel(frame), 'How should I run it to make it finish successfully?');
  });

  test('does NOT pull the agent analysis prose above the widget (closest "?" to options wins)', () => {
    const frame = [
      'Is this the right approach? Let me think about the tradeoffs here in detail.',
      'I traced the failure and have a plan.',
      '────────────',
      'Which environment should I target?',
      '❯ 1. /ctm-dev',
      '  2. primary',
    ].join('\n');
    assert.equal(deriveChoiceLabel(frame), 'Which environment should I target?');
  });

  test('falls back to the last meaningful header line when there is no question mark', () => {
    const frame = [
      '────────────',
      'Pick a deployment target',
      '❯ 1. staging',
      '  2. production',
      'Enter to select',
    ].join('\n');
    assert.equal(deriveChoiceLabel(frame), 'Pick a deployment target');
  });

  test('returns "" when the header is only box/divider/footer junk (caller renders a generic label)', () => {
    const frame = [
      '────────────',
      '❯ 1. yes',
      '  2. no',
      'Enter to select · Esc to cancel',
    ].join('\n');
    assert.equal(deriveChoiceLabel(frame), '');
  });

  test('ignores the AskUserQuestion tab row and keyboard-hint footer', () => {
    const frame = [
      ' Model   Approach   Submit →',
      'Which provider should I use?',
      '❯ 1. claude',
      '  2. codex',
      'Tab to navigate · Enter to select',
    ].join('\n');
    assert.equal(deriveChoiceLabel(frame), 'Which provider should I use?');
  });

  test('a live choice menu now carries the question as its label (end-to-end through evaluateWaitState)', () => {
    const frame = [
      'Which provider should I use?',
      '❯ 1. claude',
      '  2. codex',
      '  3. cursor',
      'Enter to select',
    ].join('\n');
    const r = evaluateWaitState({ providerId: 'claude-code', viewportText: frame });
    if (r.kind === 'choice') {
      assert.equal(r.label, 'Which provider should I use?', 'choice label is the question, not blank');
    }
  });
});

describe('evaluateWaitState — box-bordered choice menus (regression: stale banner over choice)', () => {
  test('a box-bordered AskUserQuestion classifies as choice, not none', () => {
    const r = evaluateWaitState({ providerId: 'claude-code', viewportText: [
      '╭─────────────────────────────────────────────╮',
      '│ ☐ Example menu scope                         │',
      '│ How broadly should the agent auto-approve?   │',
      '│ ❯ 1. Standard (recommended)                  │',
      '│   2. Broad                                   │',
      '│   3. Basic                                   │',
      '│   4. Point elsewhere now                     │',
      '╰─────────────────────────────────────────────╯',
      'Enter to select · ↑/↓ to navigate · Esc to cancel',
    ].join('\n') });
    assert.equal(r.kind, 'choice');
    assert.ok(/auto-approve/i.test(r.label), 'label is the question, not box junk');
  });
});

// ─── Codex hook-consent menu ────
// evaluateWaitState is the canonical live/adopted path (lib/wait-state.js): it composes the SAME
// provider detector, so a hook-consent menu must surface as a live choice card from the live frame
// alone -- no resume attempt, no generation, no synthesized prompt.
const CODEX_HOOK_REVIEW = [
  'Hooks need review',
  '1 hook is new or changed.',
  'Hooks can run outside the sandbox after you trust them.',
  '',
  '\u276f 1. Review hooks',
  '  2. Trust all and continue',
  "  3. Continue without trusting (hooks won't run)",
  '',
  'enter confirm \u00b7 esc skip',
].join('\n');

const CODEX_HOOK_REVIEW_WITH_MODEL_CHROME = `${CODEX_HOOK_REVIEW}\ngpt-5.6-sol xhigh \u00b7 ~/ws/project`;

describe('evaluateWaitState on the codex hook-consent menu', () => {
  test('a live hook-consent menu is kind:choice, live:true — never finished/ready', () => {
    for (const text of [CODEX_HOOK_REVIEW, CODEX_HOOK_REVIEW_WITH_MODEL_CHROME]) {
      const r = evaluateWaitState({ providerId: 'codex', viewportText: text });
      assert.equal(r.kind, 'choice');
      assert.equal(r.live, true, 'the menu is on the live frame — the card must be shown');
      assert.match(r.fingerprint, /^choice:/);
      // The provider prose above the options ("Hooks can run outside the sandbox after you trust
      // them.") must never become the card caption — the canonical title does (same string the resume
      // classifier uses; one owner).
      assert.equal(r.label, 'Codex hooks need review');
    }
  });

  test('re-evaluating one unchanged menu yields one identity (no card churn)', () => {
    const first = evaluateWaitState({ providerId: 'codex', viewportText: CODEX_HOOK_REVIEW });
    const second = evaluateWaitState({ providerId: 'codex', viewportText: CODEX_HOOK_REVIEW });
    assert.equal(second.fingerprint, first.fingerprint);
    assert.equal(second.kind, first.kind);
  });

  test('the same frame is not a menu for a provider that never paints it', () => {
    // Provider-scoped recognition: the hook menu is Codex chrome. A non-codex detector must not be
    // handed a hook authority it can never have painted.
    const r = evaluateWaitState({ providerId: 'gemini', viewportText: CODEX_HOOK_REVIEW });
    assert.notEqual(r.kind, 'approval');
  });
});

// ─── Usage-limit wait claim ───
// The wait path asks the usage-limit claim BEFORE the generic dialog / lane-menu paths, so a
// Claude or Codex session parked at its limit screen carries `dialog_kind:'usage_limit'` plus the
// `episodeKey` the API's resume verb takes. A provider with no adapter (Gemini) and a
// `CTM_USAGE_LIMIT=0` box keep today's classification byte for byte.
//
// `_usageLimitWaitFor` is driven directly: it is the ONE seam reconcile consults, and its only
// server-side inputs are `S.usageLimitService` (built here with fake deps, exactly as server/init/03.js
// builds it) and the headless row mirror (`getHeadless._getHeadlessRows`, stubbed here — no PTY, no
// listener, no DB, no real timer). The clean decode/join work belongs to the adapters, tested in
// tests/usage-limit-claude-adapter.test.js / -codex-adapter.test.js; what is under test HERE is that
// the claim is reached at all, is shaped like a wait, and is refused for the providers CTM does not own.

// 20:00:00Z == 12:00 America/Los_Angeles, the instant the service tests pin.
const UL_NOW = Date.UTC(2026, 10, 26, 20, 0, 0);
const UL_QUIET = DIALOG_QUIET_MS + 1;

const CLAUDE_LIMIT_MENU = [
  "You've hit your session limit · resets 3:45pm",
  '',
  'What do you want to do?',
  '❯ 1. Stop and wait for limit to reset',
  '  2. Wait here, then continue automatically',
  '  3. Switch to usage credits',
  '',
  'Enter to confirm · Esc to cancel',
].join('\n');

const CLAUDE_LIMIT_COMPOSER = [
  "You've hit your weekly limit · resets Nov 30, 11am (America/Los_Angeles)",
  '❯ ',
].join('\n');

// The documented Codex message, laid out the way an 80-column terminal wraps it (mid-word, no
// separator inserted) above Codex's composer row.
const CODEX_LIMIT_WRAPPED = [
  "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to p",
  'urchase more credits or try again at 1:36 PM. To continue this session, run codex',
  'resume 11111111-2222-3333-4444-555555555555',
  '› ',
].join('\n');

const GEMINI_NUMBERED_MENU = [
  'Choose how to proceed',
  '❯ 1. Continue with the plan',
  '  2. Revise the plan',
  'Enter to select',
].join('\n');

function ulRows(text) {
  return String(text).split('\n').map((line) => ({ text: line, wrapped: false, dim: false }));
}

describe('usage-limit wait claim', () => {
  let savedEnv;
  let savedRows;
  let savedService;
  // The row mirror the claim reads; each test sets the frame it wants read.
  let rowsFor = () => null;

  // The service exactly as server/init/03.js composes it: the REAL flags module (so CTM_USAGE_LIMIT
  // is honoured), the real adapter registry, and recorded side effects instead of writes.
  function installService() {
    S.usageLimitService = createUsageLimitService({
      flags: envFlags,
      // The quiet bound and the delay are injected by the server (server/init/03.js) so
      // lib/usage-limit/service.js itself requires nothing db-adjacent; here they are the real value
      // the wait path uses and a resolved promise.
      dialogQuietMs: DIALOG_QUIET_MS,
      delay: () => Promise.resolve(),
      machineId: () => 'test-box',
      timeZone: 'America/Los_Angeles',
      now: () => UL_NOW,
      getSession: () => null,                       // only the resumer reads this; the claim does not
      readScreen: () => ({ text: '', rows: null }),
      writeKey: () => {},
      submitPrompt: () => {},
      providerOf: (session) => (session && (session._providerId || session.providerId)) || null,
      kindOf: () => 'other',
      runCommand: (_file, _args, _options, cb) => { if (typeof cb === 'function') cb(null, '{}'); },
      env: {},
      report: () => {},
    });
    return S.usageLimitService;
  }

  before(() => {
    savedEnv = process.env.CTM_USAGE_LIMIT;
    delete process.env.CTM_USAGE_LIMIT;
    savedRows = getHeadless._getHeadlessRows;
    getHeadless._getHeadlessRows = async () => rowsFor();
    savedService = S.usageLimitService;
    installService();
  });

  after(() => {
    if (savedEnv === undefined) delete process.env.CTM_USAGE_LIMIT;
    else process.env.CTM_USAGE_LIMIT = savedEnv;
    if (savedRows === undefined) delete getHeadless._getHeadlessRows;
    else getHeadless._getHeadlessRows = savedRows;
    S.usageLimitService = savedService;
  });

  test('a Claude session at its limit MENU is dialog_kind:usage_limit with an episodeKey', async () => {
    installService();
    rowsFor = () => ulRows(CLAUDE_LIMIT_MENU);
    const wait = await waitStatePart._usageLimitWaitFor(
      { id: 'sess-claude-menu', _providerId: 'claude-code' }, 'claude-code', CLAUDE_LIMIT_MENU, UL_QUIET,
    );
    assert.ok(wait, 'the claim is taken for a provider CTM owns');
    assert.equal(wait.dialog_kind, 'usage_limit');
    assert.match(wait.episodeKey, /^[0-9a-f]{64}$/);
    assert.equal(wait.dialog_id, `usage_limit:${wait.episodeKey}`);
    // The excerpt is the service's TYPED line -- never the painted menu rows.
    assert.equal(wait.excerpt, 'Claude Code session limit · resets 3:45pm');
    assert.ok(!wait.excerpt.includes('\n'));
    assert.ok(!wait.excerpt.includes('Stop and wait'));
    // The same claim is served to the API: one episode, keyed by the episodeKey on the card.
    assert.equal(S.usageLimitService.list().length, 1);
    assert.equal(S.usageLimitService.list()[0].key, wait.episodeKey);
  });

  test('a Claude session at its limit message over a composer is usage_limit too', async () => {
    installService();
    rowsFor = () => ulRows(CLAUDE_LIMIT_COMPOSER);
    const wait = await waitStatePart._usageLimitWaitFor(
      { id: 'sess-claude-composer', _providerId: 'claude-code' }, 'claude-code', CLAUDE_LIMIT_COMPOSER, UL_QUIET,
    );
    assert.ok(wait);
    assert.equal(wait.dialog_kind, 'usage_limit');
    assert.match(wait.episodeKey, /^[0-9a-f]{64}$/);
    assert.equal(wait.excerpt, 'Claude Code weekly limit · resets Nov 30, 11am (America/Los_Angeles)');
  });

  test('a Codex session at the documented limit message is usage_limit', async () => {
    installService();
    rowsFor = () => ulRows(CODEX_LIMIT_WRAPPED);
    const wait = await waitStatePart._usageLimitWaitFor(
      { id: 'sess-codex', _providerId: 'codex' }, 'codex', CODEX_LIMIT_WRAPPED, UL_QUIET,
    );
    assert.ok(wait, 'the XML-free screen-only Codex adapter still claims its own limit screen');
    assert.equal(wait.dialog_kind, 'usage_limit');
    assert.match(wait.episodeKey, /^[0-9a-f]{64}$/);
    // The reset phrase survives the mid-word wrap, and the excerpt stays one typed line.
    assert.equal(wait.excerpt, 'Codex limit · resets try again at 1:36 PM');
    assert.ok(!wait.excerpt.includes('chatgpt.com'));
    assert.ok(!wait.excerpt.includes('\n'));
  });

  test('an UNREADABLE row mirror still claims the screen on its text alone', async () => {
    installService();
    rowsFor = () => null; // the mirror read failed -> `rows: null`
    const wait = await waitStatePart._usageLimitWaitFor(
      { id: 'sess-claude-norows', _providerId: 'claude-code' }, 'claude-code', CLAUDE_LIMIT_MENU, UL_QUIET,
    );
    assert.ok(wait, 'the Claude adapter decides on text alone; a null rows read is not "no fact"');
    assert.equal(wait.dialog_kind, 'usage_limit');
  });

  test('a Gemini session at a numbered menu is refused by the claim and stays choice', async () => {
    installService();
    rowsFor = () => ulRows(GEMINI_NUMBERED_MENU);
    const wait = await waitStatePart._usageLimitWaitFor(
      { id: 'sess-gemini', _providerId: 'gemini' }, 'gemini', GEMINI_NUMBERED_MENU, UL_QUIET,
    );
    assert.equal(wait, null, 'a provider with no adapter is not ours');
    assert.deepEqual(S.usageLimitService.list(), [], 'and it opened no episode');
    // ... so the frame keeps today's classification, byte for byte.
    assert.equal(evaluateWaitState({ providerId: 'gemini', viewportText: GEMINI_NUMBERED_MENU }).kind, 'choice');
  });

  test("CTM_USAGE_LIMIT='0' refuses the claim, and the frame falls back to choice", async () => {
    installService();
    rowsFor = () => ulRows(CLAUDE_LIMIT_MENU);
    const previous = process.env.CTM_USAGE_LIMIT;
    try {
      process.env.CTM_USAGE_LIMIT = '0';
      const wait = await waitStatePart._usageLimitWaitFor(
        { id: 'sess-off', _providerId: 'claude-code' }, 'claude-code', CLAUDE_LIMIT_MENU, UL_QUIET,
      );
      assert.equal(wait, null);
      assert.deepEqual(S.usageLimitService.list(), []);
      assert.equal(evaluateWaitState({ providerId: 'claude-code', viewportText: CLAUDE_LIMIT_MENU }).kind, 'choice');
    } finally {
      if (previous === undefined) delete process.env.CTM_USAGE_LIMIT;
      else process.env.CTM_USAGE_LIMIT = previous;
    }
  });

  test('a frame that has not been quiet for DIALOG_QUIET_MS is never claimed', async () => {
    installService();
    rowsFor = () => ulRows(CLAUDE_LIMIT_MENU);
    const wait = await waitStatePart._usageLimitWaitFor(
      { id: 'sess-loud', _providerId: 'claude-code' }, 'claude-code', CLAUDE_LIMIT_MENU, DIALOG_QUIET_MS - 1,
    );
    assert.equal(wait, null, 'the claim rides the same quiet gate as the generic dialog path');
  });

  test('a live turn above the limit line is not a claim', async () => {
    installService();
    const busy = ['✻ Thinking… (18s · ↓ 1.2k tokens)', "You've hit your weekly limit · resets Nov 30, 11am"].join('\n');
    rowsFor = () => ulRows(busy);
    const wait = await waitStatePart._usageLimitWaitFor(
      { id: 'sess-busy', _providerId: 'claude-code' }, 'claude-code', busy, UL_QUIET,
    );
    assert.equal(wait, null);
  });

  // ---------------------------------------------------------------------------------------------
  // The ORDERING, through the real reconcile
  // ---------------------------------------------------------------------------------------------

  /**
   * The handful of `server/state.js` boot bindings `reconcileSessionWaitState` reads, installed the
   * same counted-fakes way tests/blocking-dialog.test.js does. Only what a plain (non-lane) Claude
   * session reaches is bound: the viewport reader, the wait-state map, the diagnostic sink and the
   * server broadcast.
   */
  function installReconcileBindings(viewport) {
    S.serverConfig = S.serverConfig || {};
    S.stripTerminalReplies = require('../lib/terminal-query-protocol').stripReplies;
    S._stripAnsiMemo = new Map();
    S.getStateDetector = require('../workers/state-detectors').getStateDetector;
    S.getAgentCapabilities = require('../lib/agent-capabilities').getAgentCapabilities;
    S.observedTimeInfo = require('../lib/activity-time').observedTimeInfo;
    S._heartbeatDirtyQueue = { mark: () => true };
    S._broadcastReasonStats = { noteCoalesced: () => {} };
    S.runTurnClosedFanout = () => {};
    S._mainDbCensus = { runOutsideRequestZone: (fn) => fn() };
    S.queueEngine = { wake: () => {} };
    S.outputIsMouseProvoked = require('../public/js/mouse-input-class').outputIsMouseProvoked;
    S._recordStatusEvidence = () => {};
    S.isStatusFrameCurrentForGeneration = () => true;
    S.deriveChoiceLabel = () => null;
    S._promptIntentCache = new Map();
    S._promptIntentInflight = new Set();
    S.ownerAskOutbox = null;
    S._mediaStore = null;
    S.RESUME_PROJECTION_RECONCILE_ENABLED = false;
    S.shouldRepublishResumeProjection = () => false;
    S.serializeResumeAttempt = () => null;
    S.evaluateWaitState = evaluateWaitState;
    S.shouldClearWaitCard = shouldClearWaitCard;
    S.shouldSupersedeEscalation = require('../lib/wait-state').shouldSupersedeEscalation;
    S.terminalChoice = { extractTerminalChoice: () => null };
    S.promptIntent = {};
    S.dbModule = null;
    S.sessions = new Map();
    S.idleNotifyState = new Map();
    S._waitStateFp = require('../lib/generation-scoped-map').createGenerationScopedMap();
    S.autoApprovalBuffers = new Map();
    S._hookApprovalPark = new Map();
    S._promptIntentPending = new Map();
    S.RESUME_PHASE = { AWAITING_USER: 'awaiting_user' };
    S.errorSink = { report: () => {} };
    S.wss = { clients: new Set() };
    S._settleShadowRuntimeApproval = () => {};
    S.publishApprovalAttention = () => {};
    S._recordWaitCleared = () => {};
    S._handleApprovalDetection = () => {};
    S._approvalAttentionFrame = () => null;
    S._sessionDiagnosticCoalescer = { record: () => false };
    S.sessionDiagnostics = { record: () => null };
    S.statusRuntime = { closeEventForSource: () => null, verdictFor: () => ({ status: 'unknown' }) };
    S._statusBindings = {
      currentWaitViewport: (session, text) => ({ read: 'ok', branch: 'test', text }),
      readWaitViewport: async () => (typeof viewport === 'function' ? viewport() : viewport),
      holdsBlockingWait: () => false,
      keepBlockingWait: () => false,
      cardKeyFor: (session, kind) => `${kind}:card`,
      cardSeenTwice: () => true,
      cardGoneTwice: () => true,
      scheduleWaitEvaluation: () => {},
      clearStaleApprovalWait: () => false,
      recordSessionDiagnostic: () => {},
      _getHeadlessViewportText: async () => (typeof viewport === 'function' ? viewport() : viewport),
    };
    return S;
  }

  test('a limit MENU that would otherwise be a generic `choice` raises dialog_kind usage_limit', async () => {
    installService();
    rowsFor = () => ulRows(CLAUDE_LIMIT_MENU);
    // The frame on its own is a generic numbered choice — the limit wording is NOT what the classifier
    // keys on. So the card the reconcile raises is decided by WHO IS ASKED FIRST, not by the frame.
    assert.equal(evaluateWaitState({ providerId: 'claude-code', viewportText: CLAUDE_LIMIT_MENU }).kind, 'choice');

    const S2 = installReconcileBindings(CLAUDE_LIMIT_MENU);
    const session = {
      id: 'sess-ul-order', type: 'pty', ptyProcess: {}, cmd: 'claude', _providerId: 'claude-code',
      status: 'running', lastPtyActivity: Date.now() - 31_000, _launchPlanGeneration: 1,
    };
    S2.sessions.set(session.id, session);

    const result = await waitStatePart.reconcileSessionWaitState(session.id);

    assert.equal(result.raised, true, `the limit screen must raise a card (got ${JSON.stringify(result)})`);
    assert.equal(session._waitingForInput, true);
    // The card is the BLOCKING DIALOG wait (the usage-limit claim), not the `choice` card the frame
    // would have produced on its own.
    assert.equal(session._waitingForInputReason, 'dialog');
    assert.equal(session._blockingDialog.dialog_kind, 'usage_limit');
    assert.match(session._blockingDialog.episodeKey, /^[0-9a-f]{64}$/);
    assert.equal(session._blockingDialog.dialog_id, `usage_limit:${session._blockingDialog.episodeKey}`);
    assert.equal(session._blockingDialog.excerpt, 'Claude Code session limit · resets 3:45pm');
    // ... and the same claim is what the API serves.
    assert.equal(S.usageLimitService.list().length, 1);
    assert.equal(S.usageLimitService.list()[0].key, session._blockingDialog.episodeKey);
  });
});
