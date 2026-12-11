'use strict';

// @test-inputs: ../lib/blocking-screen-policy.js ../lib/blocking-screen-classify.js ../lib/env-flags.js ../lib/claude-trust-dialog.js ../lib/input-readiness.js ../lib/usage-limit/adapters/*.js ../workers/state-detectors/*.js ../lib/program/lane-dialog-owner.js ../lib/program/watchdog-lane-steps.js ../lib/program/lane-liveness.js ../lib/program/stage.js ../server/parts/30-wait-state.js fixtures/claude-trust-dialog/before-down.txt fixtures/claude-trust-dialog/after-down.txt fixtures/claude-outside-read-dialog.txt

// WHAT THIS FILE PINS. Before this change every blocking screen was ONE fact (`block_code:'dialog'`, a
// generic EM ledger row, the owner asked at 15 min). That is only right for a dialog an EM can answer: a
// login screen, a settings-trust prompt, or a folder-trust screen whose policy
// answer failed has no EM answer at all, so the 15-min window is pure delay.
//
//   the table          eleven frozen rows, `blockingScreenPolicy` + `blockingScreenOwnerAfterMs`
//   the classifier     text in, kind out — reusing the existing detectors, never a fork
//   the meta-test      every kind the classifier can return has a row; every `policy` row has
//                      a registered answerer; `usage_limit` is never a `policy` row
//   the wait and stage `_blockingWaitFor` stamps `screen_kind`, `laneLiveness` carries it,
//                      `computeLaneStage` exposes it as `dialog_kind`, and fair-compare's own reader
//                      types the defect `dialog_blocked:folder_trust_foreign`
//   the per-kind clock a `0`-tier screen asks on the FIRST tick, a generic dialog keeps the 15-min
//                      EM-first window, the usage-limit menu is never asked here
//   the question text  the folder-trust refusal NAMES its reason, and never a path
//   the flag           off = today's behaviour: the generic kind and 15 min for everything
//
// Tier: unit. In-memory better-sqlite3 for the step; no port, no child process, and no module-top-level
// `process.env` write (the flag is set and restored inside the two tests that exercise it).
// Invented ids only: no machine, host or real session name appears anywhere below.

const assert = require('node:assert/strict');
const { describe, test, after } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const policy = require('../lib/blocking-screen-policy');
const { classifyBlockingScreen } = require('../lib/blocking-screen-classify');
const { laneLiveness } = require('../lib/program/lane-liveness');
const { computeLaneStage } = require('../lib/program/stage');
const { createProgramStore } = require('../lib/storage/program-store');
const { createOwnerQuestions } = require('../lib/program/owner-questions');
const { createLaneDialogOwnerStep } = require('../lib/program/watchdog-lane-steps');
const {
  LANE_DIALOG_OWNER_MS, DIALOG_OWNER_ASKED_KIND, laneDialogOwnerText,
} = require('../lib/program/lane-dialog-owner');
const { getProgram, listLanes } = require('../lib/program/store-read');

const OPEN_DBS = [];
after(() => { for (const db of OPEN_DBS) db.close(); });

// ── the screens ─────────────────────────────────────────────────────────────
// The two trust-dialog fixtures are read from disk so the file and the test can never drift; the rest
// are vendor screens, spelled with their own titles and footers.

const FIXTURES = path.join(__dirname, 'fixtures');
const TRUST_BEFORE = fs.readFileSync(path.join(FIXTURES, 'claude-trust-dialog', 'before-down.txt'), 'utf8');
const TRUST_AFTER = fs.readFileSync(path.join(FIXTURES, 'claude-trust-dialog', 'after-down.txt'), 'utf8');
const OUTSIDE_READ = fs.readFileSync(path.join(FIXTURES, 'claude-outside-read-dialog.txt'), 'utf8');

const LOGIN_SCREEN = [
  'Select login method:', '', '❯ 1. Claude account with subscription', '  2. Anthropic Console account',
  '', 'Enter to confirm · Esc to cancel',
].join('\n');
const SETTINGS_TRUST_SCREEN = [
  'Do you trust the settings in this workspace?', '', '❯ 1. Yes, I trust these settings', '  2. No, exit',
  '', 'Enter to confirm · Esc to cancel',
].join('\n');
const MODEL_SWITCH_SCREEN = [
  'Select model', '', '❯ 1. Opus 4.5', '  2. Sonnet 4.5', '  3. Haiku 4.5', '', 'Enter to confirm · Esc to cancel',
].join('\n');
const USAGE_LIMIT_SCREEN = [
  'What do you want to do?', '', '❯ 1. Stop and wait for limit to reset', '  2. Switch to usage credits',
  '', 'Esc to cancel',
].join('\n');
// The notice text, byte for byte the one tests/program-lane-dialog-lifecycle.test.js drives.
const AUTO_MODE_NOTICE_SCREEN = [
  "We're changing auto mode to no longer charge for classifier requests in Claude Code.",
  "However, this session isn't eligible because your requests go through 127.0.0.1:3459, which isn't compatible with this update.",
  'Enter to continue · Esc to cancel',
].join('\n');
const CODEX_HOOKS_SCREEN = [
  'Hooks need review', '1 hook is new or changed.', 'Hooks can run outside the sandbox after you trust them.',
  '', '❯ 1. Review hooks', '  2. Trust all and continue', "  3. Continue without trusting (hooks won't run)",
  '', 'enter confirm · esc skip',
].join('\n');
const GENERIC_DIALOG_SCREEN = [
  'Waiting on something else entirely.', '', 'Enter to continue · Esc to cancel',
].join('\n');

// ── the table ───────────────────────────────────────────────────────────────

describe('the ONE table for every blocking screen', () => {
  test('the eleven rows are frozen, one per blocking screen', () => {
    assert.deepEqual(Object.keys(policy.BLOCKING_SCREEN_POLICY), [
      'folder_trust', 'folder_trust_foreign', 'folder_trust_policy_failed', 'settings_trust', 'login',
      'auto_mode_notice', 'outside_read', 'usage_limit', 'model_switch', 'hooks_review', 'dialog',
    ]);
    const rows = Object.entries(policy.BLOCKING_SCREEN_POLICY);
    for (const [, row] of rows) assert.ok(Object.isFrozen(row), 'every row is frozen');
    assert.ok(Object.isFrozen(policy.BLOCKING_SCREEN_POLICY), 'the table itself is frozen');
    assert.deepEqual(rows.map(([kind, row]) => [kind, row.answer, row.ownerAfterMs]), [
      ['folder_trust', 'policy', policy.POLICY_BACKSTOP_MS],
      ['folder_trust_foreign', 'owner', 0],
      ['folder_trust_policy_failed', 'owner', 0],
      ['settings_trust', 'owner', 0],
      ['login', 'owner', 0],
      ['auto_mode_notice', 'policy', policy.POLICY_BACKSTOP_MS],
      ['outside_read', 'em_then_owner', LANE_DIALOG_OWNER_MS],
      ['usage_limit', 'usage_limit_flow', null],
      ['model_switch', 'em_then_owner', LANE_DIALOG_OWNER_MS],
      ['hooks_review', 'em_then_owner', LANE_DIALOG_OWNER_MS],
      ['dialog', 'em_then_owner', LANE_DIALOG_OWNER_MS],
    ]);
    // The policy answer is capped at <=60 s and the watchdog ticks every 60 s, so
    // 2 min means the policy demonstrably had its chance before the owner is asked.
    assert.equal(policy.POLICY_BACKSTOP_MS, 2 * 60e3);
  });

  test('blockingScreenPolicy names the row and never invents one', () => {
    assert.equal(policy.blockingScreenPolicy('login'), policy.BLOCKING_SCREEN_POLICY.login);
    assert.equal(policy.blockingScreenPolicy(''), policy.BLOCKING_SCREEN_POLICY.dialog);
    assert.equal(policy.blockingScreenPolicy(undefined), policy.BLOCKING_SCREEN_POLICY.dialog);
    assert.equal(policy.blockingScreenPolicy('not_a_kind'), policy.BLOCKING_SCREEN_POLICY.dialog);
    assert.equal(policy.blockingScreenPolicy('Usage_Limit'), policy.BLOCKING_SCREEN_POLICY.dialog, 'kinds are exact');
  });

  // The leaf INLINES the 15-min window instead of requiring
  // lib/program/lane-dialog-owner.js (whose closure reaches db.js). This is the pin: the copy and the
  // module's own export can never drift without a red test.
  test('the leaf’s inlined LANE_DIALOG_OWNER_MS equals lane-dialog-owner’s own value', () => {
    assert.equal(policy.LANE_DIALOG_OWNER_MS, LANE_DIALOG_OWNER_MS);
    assert.equal(policy.LANE_DIALOG_OWNER_MS, 15 * 60e3);
    assert.equal(policy.BLOCKING_SCREEN_POLICY.dialog.ownerAfterMs, LANE_DIALOG_OWNER_MS);
  });

  test('blockingScreenOwnerAfterMs: 0 asks at once, the policy backstop is 2 min, only usage_limit is null', () => {
    for (const kind of ['login', 'settings_trust', 'folder_trust_foreign', 'folder_trust_policy_failed']) {
      assert.equal(policy.blockingScreenOwnerAfterMs(kind), 0, `${kind} is an owner-tier screen`);
    }
    for (const kind of ['folder_trust', 'auto_mode_notice']) {
      assert.equal(policy.blockingScreenOwnerAfterMs(kind), policy.POLICY_BACKSTOP_MS, `${kind} is a policy row`);
    }
    assert.equal(policy.blockingScreenOwnerAfterMs('usage_limit'), null, 'the usage-limit flow owns that question');
    for (const kind of ['dialog', 'outside_read', 'model_switch', 'hooks_review', '']) {
      assert.equal(policy.blockingScreenOwnerAfterMs(kind), LANE_DIALOG_OWNER_MS, `${kind} keeps the EM window`);
    }
  });

  test('with CTM_BLOCKING_SCREEN_POLICY off EVERY kind waits LANE_DIALOG_OWNER_MS', () => {
    const saved = process.env.CTM_BLOCKING_SCREEN_POLICY;
    process.env.CTM_BLOCKING_SCREEN_POLICY = '0';
    try {
      assert.equal(policy.blockingScreenPolicyEnabled(), false);
      for (const kind of Object.keys(policy.BLOCKING_SCREEN_POLICY)) {
        assert.equal(policy.blockingScreenOwnerAfterMs(kind), LANE_DIALOG_OWNER_MS, kind);
      }
      assert.equal(policy.blockingScreenOwnerAfterMs(''), LANE_DIALOG_OWNER_MS);
    } finally {
      if (saved === undefined) delete process.env.CTM_BLOCKING_SCREEN_POLICY;
      else process.env.CTM_BLOCKING_SCREEN_POLICY = saved;
    }
    assert.equal(policy.blockingScreenPolicyEnabled(), true, 'the flag defaults ON in source');
  });
});

// ── the classifier ──────────────────────────────────────────────────────────

describe('classifyBlockingScreen, one verdict per screen', () => {
  const CASES = [
    ['the trust-dialog before-down fixture', TRUST_BEFORE, {}, 'folder_trust'],
    ['the trust-dialog after-down fixture', TRUST_AFTER, {}, 'folder_trust'],
    ['the trust-dialog screen with a foreign refusal', TRUST_BEFORE, { policyFailed: { reason: 'path_not_trusted' } }, 'folder_trust_foreign'],
    ['the trust-dialog screen with a home-dir refusal', TRUST_BEFORE, { policyFailed: { reason: 'home_dir' } }, 'folder_trust_foreign'],
    ['the trust-dialog screen with an unverified policy answer', TRUST_BEFORE, { policyFailed: { reason: 'unverified' } }, 'folder_trust_policy_failed'],
    ['the trust-dialog screen with a caret refusal', TRUST_BEFORE, { policyFailed: { reason: 'caret_unknown' } }, 'folder_trust_policy_failed'],
    ['a foreign folder with no marker, read from the trusted dirs', TRUST_BEFORE, { trustedDirs: ['/tmp/other'], homeDir: '/home/u' }, 'folder_trust_foreign'],
    ['the settings-trust prompt', SETTINGS_TRUST_SCREEN, {}, 'settings_trust'],
    ['the login screen', LOGIN_SCREEN, {}, 'login'],
    ['the /model picker', MODEL_SWITCH_SCREEN, {}, 'model_switch'],
    ['the usage-limit menu', USAGE_LIMIT_SCREEN, {}, 'usage_limit'],
    ['the auto-mode billing notice', AUTO_MODE_NOTICE_SCREEN, {}, 'auto_mode_notice'],
    ['the Codex hooks review', CODEX_HOOKS_SCREEN, {}, 'hooks_review'],
    ['the outside-read prompt', OUTSIDE_READ, {}, 'outside_read'],
    ['an unnamed vendor dialog', GENERIC_DIALOG_SCREEN, {}, 'dialog'],
    ['an empty screen', '', {}, 'dialog'],
    ['whitespace only', '   \n  ', {}, 'dialog'],
  ];
  for (const [name, screenText, extra, expected] of CASES) {
    test(`${name} → ${expected}`, () => {
      assert.equal(classifyBlockingScreen({ providerId: 'claude-code', screenText, ...extra }), expected);
    });
  }

  test('a trusted folder with no failure marker stays the policy tier, not an owner tier', () => {
    // The `_folderTrustKind` third branch asks the trust policy's own decision — a directory the session already
    // trusts is answered by the policy answerer, so the EM/owner is not woken for it.
    assert.equal(
      classifyBlockingScreen({ providerId: 'claude-code', screenText: TRUST_BEFORE, trustedDirs: ['/tmp/fixture-repo'] }),
      'folder_trust',
    );
    assert.equal(classifyBlockingScreen({ providerId: 'claude-code', screenText: TRUST_BEFORE, trustedDirs: [] }), 'folder_trust');
  });

  test('an unknown provider still classifies: the provider-free detectors answer', () => {
    assert.equal(classifyBlockingScreen({ providerId: 'nope', screenText: TRUST_BEFORE }), 'folder_trust');
    assert.equal(classifyBlockingScreen({ providerId: 'nope', screenText: LOGIN_SCREEN }), 'login');
    assert.equal(classifyBlockingScreen({ providerId: 'nope', screenText: GENERIC_DIALOG_SCREEN }), 'dialog');
    assert.equal(classifyBlockingScreen(), 'dialog', 'no argument at all is a generic dialog');
  });

  test('the classifier reads the flag at no point: same verdict with the policy off', () => {
    const saved = process.env.CTM_BLOCKING_SCREEN_POLICY;
    process.env.CTM_BLOCKING_SCREEN_POLICY = '0';
    try {
      assert.equal(classifyBlockingScreen({ providerId: 'claude-code', screenText: LOGIN_SCREEN }), 'login');
      assert.equal(classifyBlockingScreen({ providerId: 'claude-code', screenText: GENERIC_DIALOG_SCREEN }), 'dialog');
    } finally {
      if (saved === undefined) delete process.env.CTM_BLOCKING_SCREEN_POLICY;
      else process.env.CTM_BLOCKING_SCREEN_POLICY = saved;
    }
  });
});

// ── the completeness meta-test ───────────────────────────────────────────────

describe('the table, the classifier and the answerer registry agree', () => {
  const CLASSIFIER_CASES = [
    [TRUST_BEFORE, {}], [TRUST_BEFORE, { policyFailed: { reason: 'path_not_trusted' } }],
    [TRUST_BEFORE, { policyFailed: { reason: 'unverified' } }], [SETTINGS_TRUST_SCREEN, {}],
    [LOGIN_SCREEN, {}], [MODEL_SWITCH_SCREEN, {}], [USAGE_LIMIT_SCREEN, {}],
    [AUTO_MODE_NOTICE_SCREEN, {}], [CODEX_HOOKS_SCREEN, {}], [OUTSIDE_READ, {}],
    [GENERIC_DIALOG_SCREEN, {}], ['', {}],
  ];

  test('every kind the classifier can return has a row, and every row is reachable', () => {
    const kinds = Object.keys(policy.BLOCKING_SCREEN_POLICY);
    const seen = new Set();
    for (const [screenText, extra] of CLASSIFIER_CASES) {
      const kind = classifyBlockingScreen({ providerId: 'claude-code', screenText, ...extra });
      assert.ok(kinds.includes(kind), `${kind} must be a row of the table`);
      seen.add(kind);
    }
    // The eight kinds a real screen reaches; the other three rows are reached by the
    // classifier only through the paths above (`folder_trust`/`folder_trust_*` share one fixture).
    for (const kind of ['folder_trust', 'folder_trust_foreign', 'folder_trust_policy_failed', 'settings_trust',
      'login', 'model_switch', 'usage_limit', 'auto_mode_notice', 'hooks_review', 'outside_read', 'dialog']) {
      assert.ok(seen.has(kind), `${kind} is reachable by the classifier`);
    }
    assert.equal(seen.size, kinds.length, 'and no row is unreachable');
  });

  test('every `policy` row has a registered answerer, and no other row has one', () => {
    const answered = new Set(policy.POLICY_ANSWERERS.map((answerer) => answerer.kind));
    for (const [kind, row] of Object.entries(policy.BLOCKING_SCREEN_POLICY)) {
      assert.equal(
        row.answer === 'policy', answered.has(kind),
        `${kind}: answer='${row.answer}' and registered=${answered.has(kind)} must agree`,
      );
    }
    assert.deepEqual([...answered].sort(), ['auto_mode_notice', 'folder_trust']);
  });

  test('ONLY `usage_limit_flow` may leave ownerAfterMs null', () => {
    // The never-stall hole this closes: a row with `ownerAfterMs: null` answers "this step never asks",
    // so if that row's own flow never fires (a policy answerer that never settles, a screen whose
    // answerer is never reached) the lane sits there with nobody asked — the stall this closes.
    // A kind that can be classified must therefore always have a finite owner threshold, except the one
    // flow that owns its own question (lib/program/usage-limit-owner.js).
    for (const [kind, row] of Object.entries(policy.BLOCKING_SCREEN_POLICY)) {
      if (row.answer === 'usage_limit_flow') {
        assert.equal(row.ownerAfterMs, null, `${kind} is the flow-owned row`);
        continue;
      }
      assert.equal(
        typeof row.ownerAfterMs, 'number',
        `${kind} (answer='${row.answer}') must carry a finite owner threshold, not ${JSON.stringify(row.ownerAfterMs)}`,
      );
      assert.ok(Number.isFinite(row.ownerAfterMs) && row.ownerAfterMs >= 0, `${kind}: ${row.ownerAfterMs} is a finite ms >= 0`);
    }
    // And with the flag ON, that is what the wiring hands the step for every row.
    for (const kind of Object.keys(policy.BLOCKING_SCREEN_POLICY)) {
      const ms = policy.blockingScreenOwnerAfterMs(kind);
      if (policy.BLOCKING_SCREEN_POLICY[kind].answer === 'usage_limit_flow') assert.equal(ms, null, kind);
      else assert.ok(typeof ms === 'number' && ms >= 0, `${kind}: ${ms}`);
    }
  });

  test('every answerer writes only Down/Enter, and Enter is guarded', () => {
    // The keystroke allowlist: the two bytes a caret can be moved with and confirmed with. A digit, a
    // tab or an escape would be a second decision CTM is not entitled to make.
    for (const answerer of policy.POLICY_ANSWERERS) {
      assert.ok(answerer.name && answerer.source, `${answerer.kind} names its answerer and its file`);
      assert.ok(Array.isArray(answerer.writes) && answerer.writes.length > 0, `${answerer.kind} writes something`);
      for (const bytes of answerer.writes) {
        assert.ok(['\x1b[B', '\r'].includes(bytes), `${answerer.kind} writes ${JSON.stringify(bytes)} — outside the allowlist`);
      }
      assert.ok(['confirm', 'fingerprint'].includes(answerer.enterGuard), `${answerer.kind} guards its Enter`);
      assert.ok(answerer.labels.length > 0, `${answerer.kind} names the lifecycle labels it writes under`);
    }
  });

  test('the usage-limit menu is owned by its own flow — never a policy answerer, never this step', () => {
    assert.equal(policy.BLOCKING_SCREEN_POLICY.usage_limit.answer, 'usage_limit_flow');
    assert.equal(policy.blockingScreenPolicy('usage_limit').ownerAfterMs, null);
    assert.equal(policy.POLICY_ANSWERERS.some((answerer) => answerer.kind === 'usage_limit'), false);
    // No policy presses the usage-credits option, so the menu is not even a `policy` row.
    assert.notEqual(policy.BLOCKING_SCREEN_POLICY.usage_limit.answer, 'policy');
  });
});

// ── the raise, the liveness and the stage ────────────────────────────────────

describe('the kind reaches the lane stage, so fair-compare types the defect', () => {
  /** The wait the reconcile raises for a screen, through the server's own producer. */
  function raiseWait(session) {
    // Required lazily: the wait-state part installs boot-side bindings and a DB-request guard at load,
    // which a test that never touches it must not pay for.
    const waitState = require('../server/parts/30-wait-state');
    return waitState._blockingWaitFor(session, 'claude-code', TRUST_BEFORE, { kind: 'none' }, 60_000);
  }

  /** The session record the raise leaves behind, as server/parts/30-wait-state.js#reconcileSessionWaitState builds it. */
  function sessionOnWait(wait) {
    return {
      id: 'sess-lane-policy-fixture',
      _providerId: 'claude-code',
      ptyProcess: {},
      _waitingForInput: true,
      _waitingForInputReason: 'dialog',
      _blockingDialog: {
        dialog_id: wait.dialog_id,
        excerpt: wait.excerpt,
        detected_at: Date.parse('2026-11-28T12:00:00.000Z'),
        screen_kind: wait.screen_kind,
        screen_reason: wait.screen_reason,
      },
    };
  }

  test('a folder-trust refusal is stamped on the wait with its reason', () => {
    const wait = raiseWait({ id: 's', _providerId: 'claude-code', ptyProcess: {}, _blockingScreenPolicyFailed: { reason: 'path_not_trusted' } });
    assert.equal(wait.screen_kind, 'folder_trust_foreign');
    assert.equal(wait.screen_reason, 'path_not_trusted');
    assert.ok(wait.dialog_id, 'the wait still keys its dialog');
  });

  test('a folder-trust screen with no failure marker is the policy tier', () => {
    const wait = raiseWait({ id: 's', _providerId: 'claude-code', ptyProcess: {} });
    assert.equal(wait.screen_kind, 'folder_trust');
    assert.equal(wait.screen_reason, undefined, 'no refusal, no reason');
  });

  test('with the flag off the wait is the old wait, byte for byte', () => {
    const saved = process.env.CTM_BLOCKING_SCREEN_POLICY;
    process.env.CTM_BLOCKING_SCREEN_POLICY = '0';
    try {
      const wait = raiseWait({ id: 's', _providerId: 'claude-code', ptyProcess: {}, _blockingScreenPolicyFailed: { reason: 'path_not_trusted' } });
      assert.deepEqual(Object.keys(wait).sort(), ['dialog_id', 'excerpt', 'footer']);
    } finally {
      if (saved === undefined) delete process.env.CTM_BLOCKING_SCREEN_POLICY;
      else process.env.CTM_BLOCKING_SCREEN_POLICY = saved;
    }
  });

  test('the liveness carries the kind BESIDE dialog_kind, and the stage exposes it as dialog_kind', () => {
    const session = sessionOnWait(raiseWait({ id: 's', _providerId: 'claude-code', ptyProcess: {}, _blockingScreenPolicyFailed: { reason: 'path_not_trusted' } }));
    const liveness = laneLiveness(session);
    assert.equal(liveness.state, 'live');
    assert.equal(liveness.block_code, 'dialog');
    assert.equal(liveness.screen_kind, 'folder_trust_foreign');
    assert.equal(liveness.screen_reason, 'path_not_trusted');
    const stage = computeLaneStage({ ctmSessionId: session.id }, [], () => false, 'running', liveness);
    // The exact stage a folder_trust_foreign lane now shows: the excerpt, the id, and the kind.
    assert.deepEqual(stage, {
      stage: 'blocked',
      block_code: 'dialog',
      dialog: session._blockingDialog.excerpt,
      dialog_id: session._blockingDialog.dialog_id,
      dialog_kind: 'folder_trust_foreign',
    });
  });

  test('fair-compare’s own reader types the defect dialog_blocked:folder_trust_foreign', () => {
    // The consumer, not a copy of it: `trackDialogBlock` is what runTask feeds `dialogDefectResult`, whose
    // `setupDefects` is the literal `dialog_blocked:<kind>`.
    const { trackDialogBlock } = require('../bin/lib/fair-compare/runner');
    const session = sessionOnWait(raiseWait({ id: 's', _providerId: 'claude-code', ptyProcess: {}, _blockingScreenPolicyFailed: { reason: 'path_not_trusted' } }));
    const stage = computeLaneStage({ ctmSessionId: session.id }, [], () => false, 'running', laneLiveness(session));
    const block = trackDialogBlock(null, { stage }, 1_700_000_000_000);
    assert.equal(block.kind, 'folder_trust_foreign');
    assert.equal(`dialog_blocked:${block.kind}`, 'dialog_blocked:folder_trust_foreign');
    assert.equal(block.dialogId, session._blockingDialog.dialog_id);
  });

  test('a lane-menu wait that names its own dialog_kind is not re-classified', () => {
    // The `outside_read` / `choice` waits already carry `dialog_kind` from `_detectLaneMenuWait`; the
    // stage keeps today's shape for them (its flat `dialog_kind` comes from `liveness.screen_kind`, which
    // such a wait never carries), so no unowned stage test moves.
    const session = {
      id: 's', _providerId: 'claude-code', ptyProcess: {},
      _waitingForInput: true, _waitingForInputReason: 'dialog',
      _blockingDialog: { dialog_id: 'd-menu', excerpt: 'x', dialog_kind: 'choice' },
    };
    const liveness = laneLiveness(session);
    assert.equal(liveness.dialog_kind, 'choice');
    assert.equal(liveness.screen_kind, null);
    assert.deepEqual(computeLaneStage({ ctmSessionId: 's' }, [], () => false, 'running', liveness), {
      stage: 'blocked', block_code: 'dialog', dialog: 'x', dialog_id: 'd-menu',
    });
  });

  test('with the flag off the stage is the old stage, even with a failure marker', () => {
    const saved = process.env.CTM_BLOCKING_SCREEN_POLICY;
    process.env.CTM_BLOCKING_SCREEN_POLICY = '0';
    try {
      const session = {
        id: 's', _providerId: 'claude-code', ptyProcess: {},
        _waitingForInput: true, _waitingForInputReason: 'dialog',
        _blockingDialog: { dialog_id: 'd', excerpt: 'x' },
      };
      const stage = computeLaneStage({ ctmSessionId: 's' }, [], () => false, 'running', laneLiveness(session));
      assert.equal(Object.prototype.hasOwnProperty.call(stage, 'dialog_kind'), false);
    } finally {
      if (saved === undefined) delete process.env.CTM_BLOCKING_SCREEN_POLICY;
      else process.env.CTM_BLOCKING_SCREEN_POLICY = saved;
    }
  });
});

// ── the per-kind owner clock and its question ────────────────────────────────

describe('the per-kind owner clock and its question', () => {
  const EM = 'sess-em-policy-fixture';
  const LANE_SESSION = 'sess-lane-policy-fixture';
  const PROGRAM_LABEL = 'Program Blocking Screen Policy';
  const LANE_SLUG = 'lane-blocking-screen-policy';
  const AT_MS = Date.parse('2026-11-28T12:00:00.000Z');
  const MIN = 60_000;

  /** A log that keeps the suite's output clean while still recording what the step reported. */
  function silentLog() {
    const lines = [];
    return {
      lines,
      info: (...args) => lines.push({ level: 'info', args }),
      warn: (...args) => lines.push({ level: 'warn', args }),
      error: (...args) => lines.push({ level: 'error', args }),
      log: (...args) => lines.push({ level: 'log', args }),
    };
  }

  /** One program with ONE lane recorded, plus the session record the step reads. */
  function makeWorld() {
    const db = new Database(':memory:');
    OPEN_DBS.push(db);
    const store = createProgramStore({ getCoreDb: () => db });
    store.ensureOnce(db);
    const programId = store.mutate('programCreate', {
      slug: 'prog-blocking-screen-policy', title: PROGRAM_LABEL, emCtmSessionId: EM,
      charterJson: '{"goal_md":"ship"}', createdAt: '2026-11-28T00:00:00.000Z',
    }).id;
    store.mutate('programLaneCreate', {
      programId, slug: LANE_SLUG, title: `Program/${LANE_SLUG}`, laneClass: 'implementation',
      whySession: 'multi_wp', ctmSessionId: LANE_SESSION, createdAt: '2026-11-28T00:00:00.000Z',
    });
    store.mutate('programMemberUpsert', {
      ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: '2026-11-28T00:00:00.000Z',
    });
    const lane = listLanes(db, programId)[0];
    const session = {
      id: LANE_SESSION, _providerId: 'claude-code', ptyProcess: {},
      _waitingForInput: true, _waitingForInputReason: 'dialog', _blockingDialog: null,
    };
    return { db, store, programId, lane, session, sessions: { [LANE_SESSION]: session } };
  }

  /**
   * Raise a blocking wait on the world's lane — the record `_blockingWaitFor` + the raise
   * produce, written here so the step can be driven with each kind.
   */
  function raise(world, { dialogId = 'dlg-1', excerpt = 'Enter to continue · Esc to cancel', kind = '', reason = '', at = AT_MS }) {
    world.session._waitingForInput = true;
    world.session._waitingForInputReason = 'dialog';
    world.session._blockingDialog = {
      dialog_id: dialogId, excerpt, detected_at: at,
      ...(kind ? { screen_kind: kind } : {}),
      ...(reason ? { screen_reason: reason } : {}),
    };
  }

  /** The step over the REAL producers: liveness, the program read and the owner-question store. */
  function makeStep(world) {
    const questions = createOwnerQuestions({
      store: (op, args) => world.store.mutate(op, args),
      db: world.db,
      nowMs: () => AT_MS,
    });
    const log = silentLog();
    const step = createLaneDialogOwnerStep({
      db: world.db,
      store: (op, args) => world.store.mutate(op, args),
      laneLiveness: (id) => laneLiveness(world.sessions[String(id)]),
      dialogDetectedAtMs: (id) => {
        const session = world.sessions[String(id)];
        const dialog = session && session._blockingDialog;
        return dialog ? dialog.detected_at : null;
      },
      programInfoFor: (programId) => {
        const program = getProgram(world.db, programId);
        return program ? { label: program.label, emCtmSessionId: program.emCtmSessionId } : null;
      },
      openOwnerQuestion: (args) => questions.open(args),
      log,
    });
    return { step, log };
  }

  function openQuestions(world) {
    return world.db.prepare('SELECT * FROM owner_questions ORDER BY asked_at_ms ASC, rowid ASC').all();
  }

  function receipts(world) {
    return world.db.prepare('SELECT * FROM program_events WHERE program_id = ? AND kind = ? ORDER BY id ASC')
      .all(String(world.programId), DIALOG_OWNER_ASKED_KIND);
  }

  test('a login screen asks the owner on the FIRST tick, not after 15 min', async () => {
    const world = makeWorld();
    const { step, log } = makeStep(world);
    raise(world, { dialogId: 'dlg-login', kind: 'login', at: AT_MS });

    assert.equal(await step(world.lane, null, [], AT_MS), 'asked');
    const asked = openQuestions(world);
    assert.equal(asked.length, 1);
    assert.equal(asked[0].asker_session_id, EM);
    assert.equal(receipts(world).length, 1, 'the receipt is durable, so the next tick stays quiet');
    assert.equal(await step(world.lane, null, [], AT_MS + 60 * MIN), 'none');
    assert.equal(openQuestions(world).length, 1, 'ONE question per dialog_id');
    assert.equal(log.lines.filter((line) => line.level === 'error').length, 0);
  });

  test('a settings-trust screen asks on the first tick too', async () => {
    const world = makeWorld();
    const { step } = makeStep(world);
    raise(world, { dialogId: 'dlg-settings', kind: 'settings_trust', at: AT_MS });
    assert.equal(await step(world.lane, null, [], AT_MS), 'asked');
    assert.equal(openQuestions(world).length, 1);
  });

  test('a generic dialog keeps the 15-minute EM-first window', async () => {
    const world = makeWorld();
    const { step } = makeStep(world);
    raise(world, { dialogId: 'dlg-generic', kind: 'dialog', at: AT_MS });

    assert.equal(await step(world.lane, null, [], AT_MS + 14 * MIN + 59_000), 'none');
    assert.equal(openQuestions(world).length, 0);
    assert.equal(await step(world.lane, null, [], AT_MS + 15 * MIN), 'asked');
    assert.equal(openQuestions(world).length, 1);
  });

  test('a wait that names NO kind keeps the 15-minute window', async () => {
    const world = makeWorld();
    const { step } = makeStep(world);
    raise(world, { dialogId: 'dlg-unnamed', at: AT_MS });
    assert.equal(await step(world.lane, null, [], AT_MS + 14 * MIN), 'none');
    assert.equal(await step(world.lane, null, [], AT_MS + 15 * MIN), 'asked');
  });

  test('the usage-limit menu is never asked here, however long it sits', async () => {
    const world = makeWorld();
    const { step } = makeStep(world);
    raise(world, { dialogId: 'dlg-limit', kind: 'usage_limit', at: AT_MS - 60 * MIN });
    world.session._blockingDialog.dialog_kind = 'usage_limit'; // the wait's own refusal clause
    for (let tick = 0; tick < 5; tick += 1) {
      assert.equal(await step(world.lane, null, [], AT_MS + tick * MIN), 'none');
    }
    assert.equal(openQuestions(world).length, 0);
    assert.equal(receipts(world).length, 0);
  });

  // This WAS "a policy-tier folder trust is never asked here either" — the hole.
  // A `policy` row may hold the screen only while the answerer has a chance; POLICY_BACKSTOP_MS (2 min)
  // is the bound, because the policy answer is capped at ≤60 s and the watchdog ticks every 60 s.
  test('a policy-tier folder trust is NOT asked at 1 min and IS asked at 2 min', async () => {
    const world = makeWorld();
    const { step } = makeStep(world);
    raise(world, { dialogId: 'dlg-backstop', kind: 'folder_trust', at: AT_MS });

    assert.equal(await step(world.lane, null, [], AT_MS + MIN - 1), 'none');
    assert.equal(openQuestions(world).length, 0, 'inside the backstop the policy answerer still owns the screen');

    assert.equal(await step(world.lane, null, [], AT_MS + 2 * MIN), 'asked');
    const asked = openQuestions(world);
    assert.equal(asked.length, 1);
    assert.equal(receipts(world).length, 1);
    // A backstopped POLICY kind keeps the generic sentence — it describes how long the lane has waited,
    // which is what the backstop is: the policy demonstrably had its chance and did not take it.
    assert.match(asked[0].question_text.split('\n')[0], /has been blocked on this dialog for 2 min:$/);
  });

  // The same dialog_id can CHANGE kind under the answerer: folder_trust while the policy is trying,
  // folder_trust_policy_failed once the policy wrote the refusal marker. The second kind is an
  // `owner` row (`ownerAfterMs: 0`) and a kind change re-arms its clock from the change — but the
  // durable receipt is still per dialog_id, so the owner is asked ONCE, not once per kind.
  test('folder_trust → folder_trust_policy_failed on the SAME dialog_id asks at once, and only once', async () => {
    const world = makeWorld();
    const { step } = makeStep(world);
    raise(world, { dialogId: 'dlg-flip', excerpt: TRUST_BEFORE, kind: 'folder_trust', at: AT_MS });
    assert.equal(await step(world.lane, null, [], AT_MS + 30_000), 'none', '30 s in, the policy still owns the screen');
    assert.equal(openQuestions(world).length, 0);
    assert.equal(receipts(world).length, 0);

    // The SAME dialog_id is now a policy FAILURE — the answerer never settled it. Owner row, at once.
    raise(world, { dialogId: 'dlg-flip', excerpt: TRUST_BEFORE, kind: 'folder_trust_policy_failed', reason: 'caret_unknown', at: AT_MS });
    assert.equal(await step(world.lane, null, [], AT_MS + 60_000), 'asked');
    assert.equal(openQuestions(world).length, 1);
    assert.equal(receipts(world).length, 1, 'the receipt is durable, so the next tick stays quiet');

    assert.equal(await step(world.lane, null, [], AT_MS + 90 * MIN), 'none');
    assert.equal(openQuestions(world).length, 1, 'ONE question per dialog_id, even across the kind change');
  });

  test('a policy-failed folder trust asks at once and the question NAMES the reason', async () => {
    const world = makeWorld();
    const { step } = makeStep(world);
    raise(world, { dialogId: 'dlg-failed', excerpt: TRUST_BEFORE, kind: 'folder_trust_policy_failed', reason: 'caret_unknown', at: AT_MS });

    assert.equal(await step(world.lane, null, [], AT_MS), 'asked');
    const asked = openQuestions(world);
    assert.equal(asked.length, 1);
    assert.match(asked[0].question_text, /could not be answered by CTM's folder-trust policy \(caret_unknown\)/);
    // The reason is an ENUM TOKEN, never the refused path — asserted on the head sentence, which is
    // the part this change writes. The excerpt below it is the verbatim screen, whose text is the
    // vendor's (it names the workspace); nothing here adds to it.
    const head = asked[0].question_text.split('\n')[0];
    assert.equal(head, `Lane ${LANE_SLUG} (program ${PROGRAM_LABEL}) could not be answered by CTM's folder-trust policy (caret_unknown):`);
    assert.doesNotMatch(head, /\/tmp\/fixture-repo/);
    assert.ok(asked[0].question_text.length <= 1_000, 'the surface ceiling holds');
  });

  test('a FOREIGN folder trust says so, with its own reason', async () => {
    const world = makeWorld();
    const { step } = makeStep(world);
    raise(world, { dialogId: 'dlg-foreign', excerpt: TRUST_BEFORE, kind: 'folder_trust_foreign', reason: 'path_not_trusted', at: AT_MS });
    assert.equal(await step(world.lane, null, [], AT_MS), 'asked');
    assert.match(openQuestions(world)[0].question_text, /could not be answered by CTM's folder-trust policy \(path_not_trusted\)/);
  });

  test('the login screen says whose screen it is', async () => {
    const world = makeWorld();
    const { step } = makeStep(world);
    raise(world, { dialogId: 'dlg-login-2', excerpt: LOGIN_SCREEN, kind: 'login', at: AT_MS });
    assert.equal(await step(world.lane, null, [], AT_MS), 'asked');
    assert.match(openQuestions(world)[0].question_text, /is on Claude Code's login screen:/);
  });

  test('a KIND CHANGE on the same dialog_id re-arms the new kind’s threshold', async () => {
    const world = makeWorld();
    const { step } = makeStep(world);
    // The screen was the policy tier (no owner question at all) and the policy answer then FAILED.
    raise(world, { dialogId: 'dlg-change', excerpt: TRUST_BEFORE, kind: 'folder_trust', at: AT_MS - 20 * MIN });
    assert.equal(await step(world.lane, null, [], AT_MS - 19 * MIN), 'none');
    world.session._blockingDialog.screen_kind = 'folder_trust_policy_failed';
    world.session._blockingDialog.screen_reason = 'write_failed';
    assert.equal(await step(world.lane, null, [], AT_MS), 'asked');
    assert.equal(openQuestions(world).length, 1);
  });

  test('with the flag off a login screen waits the 15-min EM window like everything else', async () => {
    const saved = process.env.CTM_BLOCKING_SCREEN_POLICY;
    process.env.CTM_BLOCKING_SCREEN_POLICY = '0';
    try {
      const world = makeWorld();
      const { step } = makeStep(world);
      raise(world, { dialogId: 'dlg-login-off', kind: 'login', at: AT_MS });
      assert.equal(await step(world.lane, null, [], AT_MS + 14 * MIN), 'none');
      assert.equal(openQuestions(world).length, 0);
      assert.equal(await step(world.lane, null, [], AT_MS + 15 * MIN), 'asked');
      assert.equal(openQuestions(world).length, 1);
    } finally {
      if (saved === undefined) delete process.env.CTM_BLOCKING_SCREEN_POLICY;
      else process.env.CTM_BLOCKING_SCREEN_POLICY = saved;
    }
  });
});

// ── the question text, per kind ─────────────────────────────────────────────

describe('laneDialogOwnerText per kind', () => {
  const ARGS = Object.freeze({ slug: 'lane-x', programLabel: 'Program X', ageMin: 15, excerpt: 'Enter to continue · Esc to cancel' });

  test('an owner-tier kind says what the screen IS, not how long the EM has had it', () => {
    assert.match(laneDialogOwnerText({ ...ARGS, kind: 'login' }), /\) is on Claude Code's login screen:/);
    assert.match(laneDialogOwnerText({ ...ARGS, kind: 'settings_trust' }), /is asking whether to trust the settings in this program:/);
  });

  test('the folder-trust pair names the refusal reason in parentheses', () => {
    assert.match(laneDialogOwnerText({ ...ARGS, kind: 'folder_trust_foreign', reason: 'home_dir' }),
      /could not be answered by CTM's folder-trust policy \(home_dir\):/);
    assert.match(laneDialogOwnerText({ ...ARGS, kind: 'folder_trust_policy_failed', reason: 'unverified' }),
      /could not be answered by CTM's folder-trust policy \(unverified\):/);
    // No reason (or a reason on a kind that does not name one) never invents an empty pair of brackets.
    assert.doesNotMatch(laneDialogOwnerText({ ...ARGS, kind: 'folder_trust_foreign' }), /\(\)/);
    assert.doesNotMatch(laneDialogOwnerText({ ...ARGS, kind: 'login', reason: 'caret_unknown' }), /caret_unknown/);
  });

  test('a generic kind keeps the generic sentence, byte for byte', () => {
    for (const kind of ['dialog', 'outside_read', 'model_switch', 'hooks_review', '']) {
      assert.match(laneDialogOwnerText({ ...ARGS, kind }), /\) has been blocked on this dialog for 15 min:/);
    }
    assert.match(laneDialogOwnerText({ ...ARGS, kind: 'folder_trust' }), /has been blocked on this dialog for 15 min:/);
    assert.match(laneDialogOwnerText({ ...ARGS, kind: 'not_a_kind' }), /has been blocked on this dialog for 15 min:/);
  });

  test('every kind keeps the two closing sentences, the key list and the 1,000-char ceiling', () => {
    for (const kind of Object.keys(policy.BLOCKING_SCREEN_POLICY)) {
      const text = laneDialogOwnerText({ ...ARGS, kind, reason: 'caret_unknown' });
      assert.match(text, /^Lane lane-x \(program Program X\) /);
      assert.match(text, /Its EM can send: .*\. Which key should it send\?$/);
      assert.ok(text.length >= 20 && text.length <= 1_000, `${kind}: ${text.length}`);
      assert.doesNotMatch(text, /\/tmp\//, 'no path ever rides the question');
    }
  });
});
