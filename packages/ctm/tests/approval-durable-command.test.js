'use strict';

// isDurableCodexCommandLane — the codex durable command
// answer. A user-authored 'user-allow' rule matching a codex "Bash command"
// prompt that itself offers Codex's own persist option ("don't ask again …
// in the future") presses that persist keystroke instead of "once" from the
// SECOND occurrence of that prompt within the repeat window — never the
// first time, never for a non-user-allow decidedBy, never under a temp root.
// CTM never writes ~/.codex files itself.

const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert');

// --- mock db (same require.cache-swap pattern as
// tests/approval-verify-recovery.test.js / tests/decide-approval.test.js) ---
const decisionRows = [];
const state = {
  permRules: [],
};
// getRepeatApprovalState is intentionally NOT derived from
// decisionRows/sessionId here — it is a directly-set test fixture value so
// each test can assert the option-scope SELECTION logic (1st vs 2nd+
// occurrence) in isolation, independent of the real per-session dedup/repeat
// bookkeeping (covered elsewhere). Reset in afterEach.
let repeatState = { countWindow: 0, total: 0 };

const mockDb = {
  getSetting: (_key, fallback) => fallback, // isApprovalAutoPaused -> false
  listPermRules: () => state.permRules,
  findApprovalRuleBySignature: () => null,
  listApprovalRules: () => [],
  addApprovalDecision: (row) => { decisionRows.push(row); return decisionRows.length; },
  incrementApprovalRuleMatch: () => {},
  getRepeatApprovalState: () => repeatState,
};

const dbPath = require.resolve('../db');
let savedCache;

before(() => {
  savedCache = require.cache[dbPath];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: mockDb };
});

after(() => {
  require('../lib/pty-approval-scheduler')._setApprovalClock(null);
  if (savedCache) require.cache[dbPath] = savedCache;
  else delete require.cache[dbPath];
});

const approvalAgent = require('../approval-agent');
const { createFakeApprovalClock } = require('./helpers/fake-approval-clock');
// the scheduler's delivery budget runs on a fake
// now/sleep pair (sleep advances the fake now), so no case waits on real time.
require('../lib/pty-approval-scheduler')._setApprovalClock(createFakeApprovalClock());

// approval-agent.js
// no longer writes session.ptyProcess.write directly -- it routes through an injected
// lifecycle PTY writer (server.js wires the real _writeLifecyclePty in production).
// Wire the SAME passthrough shape here so these tests' fake ptyProcess.write mocks still
// observe the byte, exactly like the old direct write did.
approvalAgent.setLifecyclePtyWriter((session, data) => { if (session && session.ptyProcess && typeof session.ptyProcess.write === 'function') session.ptyProcess.write(data); });
const { isTempRootPrefix } = require('../lib/approval-temp-root');

afterEach(() => {
  state.permRules = [];
  decisionRows.length = 0;
  repeatState = { countWindow: 0, total: 0 };
});

// A codex "Would you like to run the following command?" prompt that offers
// Codex's own persist option ("…in the future (p)") alongside the plain
// once/session options — the real shape codex-rs's command-approval overlay
// renders (mirrors tests/approval-verify-recovery.test.js's codexApproval()
// fixture, extended with the durable options).
function codexBashApprovalText(command) {
  return [
    'Would you like to run the following command?',
    '',
    'Reason: run tests',
    '',
    `  $ ${command}`,
    '',
    '› 1. Yes, proceed (y)',
    "  2. Yes, and don't ask again for this command in this session (a)",
    "  3. Yes, and don't ask again for commands like this in the future (p)",
    '  4. No, and tell Codex what to do differently (esc)',
    '',
    'Press enter to confirm or esc to cancel',
  ].join('\n');
}

function codexComposer() {
  return [
    '› Run /review on my current changes',
    '',
    'gpt-5.6-sol medium · ~/ws/project',
  ].join('\n');
}

function fakeSession(id) {
  const writes = [];
  return { id, writes, ptyProcess: { write: (data) => writes.push(data) } };
}

function harnessOptions(before, after) {
  return {
    snapshotProvider: async () => before,
    verifySnapshotProvider: async () => after,
    verifyDelayMs: 1,
    scheduleTimeoutMs: 1000,
  };
}

function allowRule(pattern = 'Bash(ls:*)') {
  return [{ rule: pattern, list_type: 'allow' }];
}

describe('codex durable command answer', () => {
  it('first occurrence of a user-allow codex Bash prompt answers "once"', async () => {
    state.permRules = allowRule();
    const command = 'ls -la /Users/example/ws/project';
    const text = codexBashApprovalText(command);
    const session = fakeSession('ac6a');
    repeatState = { countWindow: 0, total: 0 }; // 1st occurrence

    const result = await approvalAgent.handleApprovalCheck(
      session.id, session, text, () => {}, 'codex', null,
      harnessOptions(text, codexComposer()),
    );

    assert.strictEqual(result.handled, true);
    assert.strictEqual(result.reasonCode, 'same_prompt');
    assert.deepStrictEqual(session.writes, ['y'], 'first occurrence presses the plain "once" keystroke, not persist');
    const row = decisionRows.at(-1);
    assert.strictEqual(row.decidedBy, 'user-allow');
    assert.deepStrictEqual(row.approvalOptions, ['allow_once']);
  });

  it('second occurrence in-window answers the persist option; the ledger row records optionScope:\'future\'', async () => {
    state.permRules = allowRule();
    const command = 'ls -la /Users/example/ws/project';
    const text = codexBashApprovalText(command);
    // A distinct sessionId sidesteps this file's own 3s dedup window (keyed
    // on sessionId+fingerprint) — repeatState below is what actually drives
    // the occurrence-count branch under test.
    const session = fakeSession('ac6b');
    repeatState = { countWindow: 1, total: 1 }; // 2nd occurrence in-window

    const result = await approvalAgent.handleApprovalCheck(
      session.id, session, text, () => {}, 'codex', null,
      harnessOptions(text, codexComposer()),
    );

    assert.strictEqual(result.handled, true);
    assert.deepStrictEqual(session.writes, ['p'], 'second occurrence presses codex\'s own persist keystroke');
    const row = decisionRows.at(-1);
    assert.strictEqual(row.decidedBy, 'user-allow');
    assert.deepStrictEqual(row.approvalOptions, ['allow_persist_provider']);
  });

  it('decidedBy that is not exactly \'user-allow\' never selects persist (table test)', () => {
    // Reachable AND unreachable-via-decideApproval decidedBy values from the
    // exclusion list (auto, rule (learned), heuristic, verifier,
    // ai-rescue) — the guard is tested directly (_isDurableCodexCommandLane)
    // so every one of them is covered, not only the ones decideApproval's
    // kernel can actually pair with decision:'allow'.
    const context = { toolName: 'Bash command', command: 'ls -la', providerId: 'codex' };
    const interaction = { approval: { options: [{ scope: 'once' }, { scope: 'future' }] } };
    const excludedDecidedBy = ['auto', 'rule', 'heuristic', 'verifier', 'ai-rescue', 'rescue-rule', 'posture', 'blocklist', 'read-only'];
    for (const decidedBy of excludedDecidedBy) {
      assert.strictEqual(
        approvalAgent._isDurableCodexCommandLane('codex', context, decidedBy, interaction),
        false,
        `decidedBy="${decidedBy}" must never enter the durable command lane`,
      );
    }
    // Sanity: the ONE decidedBy value that IS allowed.
    assert.strictEqual(
      approvalAgent._isDurableCodexCommandLane('codex', context, 'user-allow', interaction),
      true,
    );
  });

  it('(end-to-end): a non-user-allow allow decision (decidedBy \'read-only\') never presses persist', async () => {
    // No matching perm rule -> decideApproval's kernel resolves this safe,
    // read-only command as decidedBy='read-only' (every clause is a
    // read-only command with in-scope redirects) — not 'user-allow'.
    state.permRules = [];
    const command = 'ls -la /Users/example/ws/project/some-other-dir';
    const text = codexBashApprovalText(command);
    const session = fakeSession('ac6c-auto');
    repeatState = { countWindow: 5, total: 5 }; // well past the 2nd occurrence

    const result = await approvalAgent.handleApprovalCheck(
      session.id, session, text, () => {}, 'codex', null,
      harnessOptions(text, codexComposer()),
    );

    assert.strictEqual(result.handled, true);
    assert.deepStrictEqual(session.writes, ['y'], 'a non-user-allow allow decision never presses the persist keystroke');
    const row = decisionRows.at(-1);
    assert.strictEqual(row.decidedBy, 'read-only');
    assert.deepStrictEqual(row.approvalOptions, undefined, 'approval_option_flags is only stamped on the durable command lane');
  });

  it('a prefix under /private/tmp never selects persist, even on a 2nd occurrence', async () => {
    state.permRules = allowRule('Bash(cat:*)');
    const command = 'cat /private/tmp/scratch-9182/build.log';
    const text = codexBashApprovalText(command);
    const session = fakeSession('ac6d');
    repeatState = { countWindow: 3, total: 3 }; // well past the 2nd occurrence

    // Sanity: this fixture command is actually recognized as temp-root scoped.
    assert.strictEqual(isTempRootPrefix(command), true);

    const result = await approvalAgent.handleApprovalCheck(
      session.id, session, text, () => {}, 'codex', null,
      harnessOptions(text, codexComposer()),
    );

    assert.strictEqual(result.handled, true);
    assert.deepStrictEqual(session.writes, ['y'], 'a temp-root prefix never presses the persist keystroke');
    const row = decisionRows.at(-1);
    assert.strictEqual(row.decidedBy, 'user-allow');
    assert.deepStrictEqual(row.approvalOptions, undefined, 'approval_option_flags is only stamped on the durable command lane');
  });

  it('the lane never engages for a Network prompt (toolName gate, regression guard)', () => {
    const context = { toolName: 'Network', command: 'example.com', providerId: 'codex' };
    const interaction = { approval: { options: [{ scope: 'once' }, { scope: 'future' }] } };
    assert.strictEqual(
      approvalAgent._isDurableCodexCommandLane('codex', context, 'user-allow', interaction),
      false,
    );
  });

  it('the lane never engages when the prompt does not itself offer a \'future\' option', () => {
    const context = { toolName: 'Bash command', command: 'ls -la', providerId: 'codex' };
    const interaction = { approval: { options: [{ scope: 'once' }] } }; // no persist option offered
    assert.strictEqual(
      approvalAgent._isDurableCodexCommandLane('codex', context, 'user-allow', interaction),
      false,
    );
  });

  it('flag gate: _isDurableCodexCommandLane is a no-op when CTM_APPROVAL_DURABLE_COMMAND=0', () => {
    // Isolated module instance so this does not perturb the flag read by every
    // other test in this file (that module-level const is captured once, at
    // require time).
    const original = process.env.CTM_APPROVAL_DURABLE_COMMAND;
    process.env.CTM_APPROVAL_DURABLE_COMMAND = '0';
    delete require.cache[require.resolve('../approval-agent')];
    let freshApprovalAgent;
    try {
      freshApprovalAgent = require('../approval-agent');
      const context = { toolName: 'Bash command', command: 'ls -la', providerId: 'codex' };
      const interaction = { approval: { options: [{ scope: 'once' }, { scope: 'future' }] } };
      assert.strictEqual(
        freshApprovalAgent._isDurableCodexCommandLane('codex', context, 'user-allow', interaction),
        false,
      );
    } finally {
      if (original === undefined) delete process.env.CTM_APPROVAL_DURABLE_COMMAND;
      else process.env.CTM_APPROVAL_DURABLE_COMMAND = original;
      delete require.cache[require.resolve('../approval-agent')];
    }
  });
});

// (phone approval): onEscalationLabel records what the escalation label was
// built from, once per non-allow decision. Instrumentation only -- never a decision input.
describe('escalation-label diagnostic (phone approval)', () => {
  const longCommand = `rm -rf /Users/example/ws/project/${'deep-dir/'.repeat(80)}target`;

  function askText(command) { return codexBashApprovalText(command); }
  // A matching user deny rule is a deterministic non-allow decision (no verifier/model hop).
  function denyRule() { return [{ rule: 'Bash(rm:*)', list_type: 'deny' }]; }

  it('a non-allow decision calls onEscalationLabel exactly once with bounded string fields', async () => {
    state.permRules = denyRule();
    const text = askText(longCommand);
    const session = fakeSession('esc-6a');
    const calls = [];
    const result = await approvalAgent.handleApprovalCheck(
      session.id, session, text, () => {}, 'codex', null,
      { ...harnessOptions(text, codexComposer()), onEscalationLabel: (e) => calls.push(e) },
    );
    assert.strictEqual(result.decidedBy, 'user-deny', 'fixture must be a non-allow (escalated) decision');
    assert.strictEqual(calls.length, 1);
    const e = calls[0];
    for (const k of ['providerId', 'toolName', 'title', 'signature', 'contextHead']) {
      assert.strictEqual(typeof e[k], 'string', `${k} is a string`);
    }
    assert.strictEqual(e.providerId, 'codex');
    assert.ok(e.title.length > 0 && e.title.length <= 160, `title bound (${e.title.length})`);
    assert.ok(e.signature.length > 0 && e.signature.length <= 200, `signature bound (${e.signature.length})`);
    assert.ok(e.contextHead.length > 0 && e.contextHead.length <= 400, `contextHead bound (${e.contextHead.length})`);
  });

  it('an allow decision never calls onEscalationLabel', async () => {
    state.permRules = allowRule();
    const text = codexBashApprovalText('ls -la /Users/example/ws/project');
    const session = fakeSession('esc-6b');
    const calls = [];
    const result = await approvalAgent.handleApprovalCheck(
      session.id, session, text, () => {}, 'codex', null,
      { ...harnessOptions(text, codexComposer()), onEscalationLabel: (e) => calls.push(e) },
    );
    assert.strictEqual(result.handled, true);
    assert.strictEqual(calls.length, 0);
  });

  it('a throwing onEscalationLabel does not change the result', async () => {
    state.permRules = denyRule();
    const text = askText(longCommand);
    const plainSession = fakeSession('esc-6c-plain');
    const plain = await approvalAgent.handleApprovalCheck(
      plainSession.id, plainSession, text, () => {}, 'codex', null,
      harnessOptions(text, codexComposer()),
    );
    const labelCalls = [];
    const throwingSession = fakeSession('esc-6c-throw');
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    let thrown;
    try {
      thrown = await approvalAgent.handleApprovalCheck(
        throwingSession.id, throwingSession, text, () => {}, 'codex', null,
        { ...harnessOptions(text, codexComposer()), onEscalationLabel: (e) => { labelCalls.push(e); throw new Error('boom'); } },
      );
    } finally { console.warn = origWarn; }
    assert.strictEqual(plain.decidedBy, 'user-deny', 'fixture must be a non-allow (escalated) decision');
    assert.strictEqual(labelCalls.length, 1, 'the throwing callback was actually invoked');
    assert.strictEqual(thrown.handled, plain.handled);
    assert.strictEqual(thrown.reasonCode, plain.reasonCode);
    assert.strictEqual(thrown.decidedBy, plain.decidedBy);
    assert.strictEqual(thrown.auditDecision, plain.auditDecision);
    assert.deepStrictEqual(throwingSession.writes, plainSession.writes);
    assert.ok(warnings.some(w => w.includes('escalation-label diagnostic failed: boom')), 'failure is reported, not swallowed');
  });
});
