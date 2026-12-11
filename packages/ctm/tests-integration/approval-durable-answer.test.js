'use strict';

// Durable answers + rate escalation for the codex+Network+durable-rule
// lane. A matching CTM allow-rule for a codex Network(host) prompt used to
// answer "y" (option-1, "just this once") EVERY time it re-fired. This suite proves:
// 1. providers/codex.js exposes the option vocabulary (once/conversation/
// persistent) without any new prompt parsing, and legacy fields/prompts
// are untouched.
// 2. The keystroke policy: occurrence 1 -> 'y', 2..REPEAT_MAX -> 'a',
// beyond REPEAT_MAX -> no keystroke + exactly one escalation callback.
// 3. getRepeatApprovalState reads the real approval_decisions ledger via a
// real-schema temp DB (isolated CTM_DATA_DIR — never bare initDb()).
// 4. Both flags '0' restores exactly today's behavior (always 'y', no
// escalation) —.
// 5. When the prompt lacks the "for this conversation" option, occurrence 2
// falls back to 'y' instead of inventing a keystroke.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');

// ─── 1. Vocabulary — providers/codex.js parse(), no db/flags involved ──────

describe('providers/codex.js — option vocabulary', () => {
  const codex = require('../providers/codex');

  // Synthetic 4-option prompt text in the provider's real shape.
  const NETWORK_PROMPT = [
    "Do you want to approve network access to 'approval-fixture.example.test'?",
    '',
    '1. Yes, just this once (y)',
    '2. Yes, and allow this host for this conversation (a)',
    '3. Yes, and allow this host in the future (p)',
    '4. No, and tell Codex what to do differently (esc)',
    '',
    'Press enter to confirm or esc to cancel',
  ].join('\n');

  const LEGACY_PROMPT = [
    'Would you like to run the following command?',
    '$ npm test',
    '1. Yes, proceed (y)',
    '2. No, and tell Codex what to do differently (esc)',
    'Press enter to confirm or esc to cancel',
  ].join('\n');

  it('exposes once/conversation/persistent shortcuts for the real 4-option prompt', () => {
    const ctx = codex.parse(NETWORK_PROMPT);
    assert.ok(ctx, 'prompt must parse');
    assert.strictEqual(ctx.toolName, 'Network');
    assert.strictEqual(ctx.onceShortcut, 'y');
    assert.strictEqual(ctx.conversationShortcut, 'a');
    assert.strictEqual(ctx.persistentShortcut, 'p');
    // Legacy fields byte-identical to what today's parser produces for this
    // shape: hasAllowAll true, approveAllShortcut = the FIRST allow-all match
    // ("for this conversation", shortcut 'a') — unchanged by this WP.
    assert.strictEqual(ctx.hasAllowAll, true);
    assert.strictEqual(ctx.approveAllShortcut, 'a');
    assert.strictEqual(ctx.approveShortcut, 'y');
    assert.strictEqual(ctx.networkHost, 'approval-fixture.example.test');
  });

  it('legacy prompts without options 2/3 yield null conversation/persistent shortcuts', () => {
    const ctx = codex.parse(LEGACY_PROMPT);
    assert.ok(ctx);
    assert.strictEqual(ctx.conversationShortcut, null);
    assert.strictEqual(ctx.persistentShortcut, null);
    assert.strictEqual(ctx.onceShortcut, 'y');
    assert.strictEqual(ctx.hasAllowAll, false);
    assert.strictEqual(ctx.approveAllShortcut, null);
  });

  it('snapshot: every pre-existing field is unchanged for the legacy fixture', () => {
    const ctx = codex.parse(LEGACY_PROMPT);
    // added denyDurableShortcut (null on this legacy fixture, which
    // has no durable-deny option) — excluded here the same way onceShortcut/
    // conversationShortcut/persistentShortcut were excluded when added
    // them, so this snapshot keeps proving every OTHER field is unchanged.
    // added threadLabel/environment (both null on this fixture,
    // which has no Thread:/Environment: metadata lines) — excluded the same
    // way.
    const { onceShortcut, conversationShortcut, persistentShortcut, denyDurableShortcut, threadLabel, environment, ...legacyShape } = ctx;
    assert.deepStrictEqual(legacyShape, {
      toolName: 'Bash command',
      command: 'npm test',
      warning: '',
      fullContext: ctx.fullContext,
      hasAllowAll: false,
      approveShortcut: 'y',
      approveAllShortcut: null,
      networkHost: '',
      mcpServer: '',
      mcpTool: '',
      providerId: 'codex',
    });
  });
});

// ─── 2/4/5. Decision-kernel keystroke policy (via handleApprovalCheck) ─────

const NETWORK_PROMPT = [
  "Do you want to approve network access to 'approval-fixture.example.test'?",
  '',
  '1. Yes, just this once (y)',
  '2. Yes, and allow this host for this conversation (a)',
  '3. Yes, and allow this host in the future (p)',
  '4. No, and tell Codex what to do differently (esc)',
  '',
  'Press enter to confirm or esc to cancel',
].join('\n');

const NETWORK_PROMPT_NO_CONVERSATION = [
  "Do you want to approve network access to 'approval-fixture.example.test'?",
  '',
  '1. Yes, just this once (y)',
  '2. No, and tell Codex what to do differently (esc)',
  '',
  'Press enter to confirm or esc to cancel',
].join('\n');

const VERIFIED_TRANSITION = 'Codex is working\nesc to interrupt';

function makeMockDb() {
  const ledger = [];
  const rescuePatterns = new Map();
  return {
    _ledger: ledger,
    findApprovalRuleBySignature: () => null,
    listApprovalRules: () => [],
    listPermRules: () => [{ rule: 'Network(approval-fixture.example.test)', list_type: 'allow', always_ask: 0 }],
    addApprovalDecision: (input = {}) => {
      ledger.push({
        sessionId: String(input.sessionId || ''),
        permissionContextId: String(input.permissionContextId || ''),
        decision: input.decision,
        createdAtMs: Date.now(),
      });
      return ledger.length;
    },
    incrementApprovalRuleMatch: () => {},
    upsertApprovalRule: () => {},
    findActiveApprovalAiRefinementRules: () => [],
    listApprovalAiRefinementRules: () => [],
    getApprovalAiRefinementRule: () => null,
    saveApprovalAiRefinementRule: (row) => row,
    saveApprovalAiRefinementWarning: (row) => row,
    getApprovalRescuePattern: (fp) => rescuePatterns.get(fp) || null,
    saveApprovalRescuePattern: (row) => { rescuePatterns.set(row.fingerprint, row); return row; },
    // CTM_PRIMARY_PORT_FROM_TEST: auto-approval-verifier.js reads
    // `getSetting('auto_approval_verifier_enabled', true)` -- a blanket
    // `(_key, fallback) => fallback` mock can never turn this off (it always echoes
    // the CALLER's own default), so every driveOccurrence() here silently ran the
    // real goal-aligned verifier (runBuiltinVerifier -> callBackgroundLlm ->
    // lib/memda-client.js POSTing to the primary Memda) even though none of this
    // file's tests are about the verifier -- exactly the hermeticity gap the guard
    // exists to catch (decide-approval.test.js already defaults this to false for
    // the same reason). Force it off here; every other setting keeps the fallback.
    getSetting: (key, fallback) => (key === 'auto_approval_verifier_enabled' ? false : fallback),
    // Real db.js semantics, reimplemented against the in-memory ledger above —
    // full integration coverage of the real function lives in the "real-schema
    // temp DB" describe block below.
    getRepeatApprovalState: (sessionId, fingerprint, { windowMs = 600000 } = {}) => {
      const since = Date.now() - windowMs;
      const rows = ledger.filter((r) => r.sessionId === String(sessionId || '')
        && r.permissionContextId === String(fingerprint || '')
        && r.decision === 'approved');
      return {
        countWindow: rows.filter((r) => r.createdAtMs >= since).length,
        total: rows.length,
      };
    },
  };
}

function makeSession(id) {
  const writes = [];
  return { id, _outputBytesCounter: 0, ptyProcess: { write: (d) => writes.push(d) }, _writes: writes };
}

// Loads a fresh approval-agent + lib/approval-admission + providers module
// graph under the given env overrides (both flag-gated modules read their
// flags at require time — see approver-user-backoff.test.js for the same
// reload pattern). Also installs the given mock db in ../db's require.cache
// slot BEFORE the graph is required, and returns { agent, mockDb, restore }.
function loadIsolated(envOverrides = {}) {
  const modulePaths = ['../approval-agent', '../lib/approval-admission', '../providers', '../providers/codex'];
  const dbPath = require.resolve('../db');
  const savedDbCache = require.cache[dbPath];
  const savedModuleCaches = modulePaths.map((p) => [require.resolve(p), require.cache[require.resolve(p)]]);
  const savedEnv = {};
  for (const [key, value] of Object.entries(envOverrides)) {
    savedEnv[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const p of modulePaths) delete require.cache[require.resolve(p)];
  const mockDb = makeMockDb();
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: mockDb };

  const approvalAgent = require('../approval-agent');
  // Approval bytes go through the lifecycle
  // PTY writer seam; production wires it in server.js, this harness wires it to the fake PTY.
  approvalAgent.setLifecyclePtyWriter((s, d) => s.ptyProcess.write(d));
  const escalations = [];
  approvalAgent.setApprovalRepeatEscalationHandler((aggregate) => {
    escalations.push(aggregate);
    return true;
  });

  function restore() {
    if (savedDbCache) require.cache[dbPath] = savedDbCache;
    else delete require.cache[dbPath];
    for (const [p, cache] of savedModuleCaches) {
      if (cache) require.cache[p] = cache;
      else delete require.cache[p];
    }
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  return { agent: approvalAgent, mockDb, escalations, restore };
}

async function driveOccurrence(agent, sessionId, session, promptText, providerId = 'codex') {
  agent.clearSessionDedup(sessionId); // prompt recurs ~5s later — the 3s dedupe must not swallow it
  let broadcastMsg = null;
  const { handled } = await agent.handleApprovalCheck(
    sessionId, session, promptText, (_sid, _sess, msg) => { broadcastMsg = msg; },
    providerId, null,
    {
      verifyDelayMs: 1,
      // No scheduleTimeoutMs: the scheduler's derived production budget (7.8 s,
      // lib/approval-budget.js:50) bounds the two 1 ms samples; the deadline is
      // not this case's subject.
      snapshotProvider: async () => promptText,
      verifySnapshotProvider: async () => VERIFIED_TRANSITION,
    },
  );
  return { handled, broadcastMsg };
}

describe('keystroke policy — durable answers ON (default)', () => {
  let ctx;
  before(() => { ctx = loadIsolated({ CTM_APPROVAL_REPEAT_MAX: '3', CTM_APPROVAL_REPEAT_WINDOW_MS: '600000' }); });
  after(() => ctx.restore());

  it('occurrence 1 -> y, 2..3 -> a, 4th -> no keystroke + exactly one escalation', async () => {
    const sessionId = 'repeat' + Date.now();
    const session = makeSession(sessionId);

    const r1 = await driveOccurrence(ctx.agent, sessionId, session, NETWORK_PROMPT);
    assert.strictEqual(r1.handled, true);
    assert.deepStrictEqual(session._writes, ['y'], 'occurrence 1 answers the once-shortcut');

    const r2 = await driveOccurrence(ctx.agent, sessionId, session, NETWORK_PROMPT);
    assert.strictEqual(r2.handled, true);
    assert.deepStrictEqual(session._writes, ['y', 'a'], 'occurrence 2 answers the conversation-scoped shortcut');

    const r3 = await driveOccurrence(ctx.agent, sessionId, session, NETWORK_PROMPT);
    assert.strictEqual(r3.handled, true);
    assert.deepStrictEqual(session._writes, ['y', 'a', 'a'], 'occurrence 3 (== REPEAT_MAX) still answers a');

    // Pre-change (base): this would send a 4th identical "y". Post-change: no
    // keystroke at all, and exactly one escalation callback fires with count.
    const r4 = await driveOccurrence(ctx.agent, sessionId, session, NETWORK_PROMPT);
    assert.strictEqual(r4.handled, true, 'handled == the escalation handler ran (stub returns true)');
    assert.deepStrictEqual(session._writes, ['y', 'a', 'a'], 'occurrence 4 (> REPEAT_MAX) sends NO keystroke');
    assert.strictEqual(ctx.escalations.length, 1, 'exactly one escalation aggregate');
    assert.strictEqual(ctx.escalations[0].count, 4);
    assert.strictEqual(ctx.escalations[0].fingerprint, ctx.escalations[0].fingerprint); // stable, non-empty
    assert.ok(ctx.escalations[0].fingerprint);
  });

  it('reset after window expiry: a fresh window starts back at y', async (t) => {
    // getRepeatApprovalState's window check is a plain Date.now() comparison against the
    // ledger's stored timestamps (no setTimeout involved) — advance the mocked Date instead
    // of a real 1100ms sleep to let the 1000ms window lapse.
    t.mock.timers.enable({ apis: ['Date'] });
    const sessionId = 'window' + Date.now();
    const session = makeSession(sessionId);
    // approval-agent.js floors CTM_APPROVAL_REPEAT_WINDOW_MS at 1000ms (a
    // deliberate safety clamp against an accidentally-near-zero window) — use
    // the floor value so this test still runs fast.
    const isolated = loadIsolated({ CTM_APPROVAL_REPEAT_MAX: '1', CTM_APPROVAL_REPEAT_WINDOW_MS: '1000' });
    try {
      const r1 = await driveOccurrence(isolated.agent, sessionId, session, NETWORK_PROMPT);
      assert.strictEqual(r1.handled, true);
      assert.deepStrictEqual(session._writes, ['y']);
      t.mock.timers.tick(1100); // let the 1000ms window lapse
      const r2 = await driveOccurrence(isolated.agent, sessionId, session, NETWORK_PROMPT);
      assert.strictEqual(r2.handled, true);
      assert.deepStrictEqual(session._writes, ['y', 'y'], 'new window: occurrence resets to 1 -> y again');
    } finally {
      isolated.restore();
    }
  });
});

describe('— safety rails', () => {
  it('fallback: prompt lacking the conversation option answers y at occurrence 2', async () => {
    const isolated = loadIsolated({});
    try {
      const sessionId = 'fallback' + Date.now();
      const session = makeSession(sessionId);
      const r1 = await driveOccurrence(isolated.agent, sessionId, session, NETWORK_PROMPT_NO_CONVERSATION);
      assert.strictEqual(r1.handled, true);
      assert.deepStrictEqual(session._writes, ['y']);
      const r2 = await driveOccurrence(isolated.agent, sessionId, session, NETWORK_PROMPT_NO_CONVERSATION);
      assert.strictEqual(r2.handled, true);
      assert.deepStrictEqual(session._writes, ['y', 'y'], 'never invents "a" when the prompt does not offer it');
    } finally {
      isolated.restore();
    }
  });

  it("flags '0': 4 identical y answers, no escalation (exact pre-behavior)", async () => {
    const isolated = loadIsolated({
      CTM_APPROVAL_DURABLE_ANSWER: '0',
      CTM_APPROVAL_REPEAT_ESCALATE: '0',
      CTM_APPROVAL_REPEAT_MAX: '3',
    });
    try {
      const sessionId = 'flagsoff' + Date.now();
      const session = makeSession(sessionId);
      for (let i = 0; i < 4; i++) {
        // eslint-disable-next-line no-await-in-loop
        const r = await driveOccurrence(isolated.agent, sessionId, session, NETWORK_PROMPT);
        assert.strictEqual(r.handled, true);
      }
      assert.deepStrictEqual(session._writes, ['y', 'y', 'y', 'y']);
      assert.strictEqual(isolated.escalations.length, 0, 'escalation handler never fires with the flag off');
    } finally {
      isolated.restore();
    }
  });

  it('non-Network codex prompts are unaffected by the durable-answer lane', async () => {
    const isolated = loadIsolated({});
    try {
      const sessionId = 'nonnetwork' + Date.now();
      const session = makeSession(sessionId);
      isolated.mockDb.listPermRules = () => [{ rule: 'Bash(node:*)', list_type: 'allow', always_ask: 0 }];
      const text = [
        'Would you like to run the following command?',
        '$ node -e "1"',
        '1. Yes, proceed (y)',
        '2. Yes, and allow this host for this conversation (a)',
        '3. No, and tell Codex what to do differently (esc)',
        'Press enter to confirm or esc to cancel',
      ].join('\n');
      for (let i = 0; i < 4; i++) {
        // eslint-disable-next-line no-await-in-loop
        const r = await driveOccurrence(isolated.agent, sessionId, session, text);
        assert.strictEqual(r.handled, true);
      }
      assert.deepStrictEqual(session._writes, ['y', 'y', 'y', 'y'], 'non-Network tool never enters the repeat/escalate lane');
      assert.strictEqual(isolated.escalations.length, 0);
    } finally {
      isolated.restore();
    }
  });
});

// ─── 3. getRepeatApprovalState — real-schema temp DB ────────────────────────

describe('db.js getRepeatApprovalState — real-schema temp DB', () => {
  let dir;
  let db;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-repeat'));
    assert.ok(!dir.includes('Dropbox'), 'refusing to initialize a DB under a Dropbox-synced path');
    process.env.CTM_DATA_DIR = dir;
    process.env.CTM_DEV_INSTANCE = '1';
    delete require.cache[require.resolve('../db')];
    db = require('../db');
    db.initDb();
  });
  after(() => {
    try { db.closeDb?.(); } catch { /* best-effort */ }
    delete require.cache[require.resolve('../db')];
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('counts approved decisions in-window, filtered by session+fingerprint', () => {
    db.addApprovalDecision({ sessionId: 's1', decision: 'approved', decidedBy: 'other', riskLevel: 'low', permissionContextId: 'fp-a' });
    db.addApprovalDecision({ sessionId: 's1', decision: 'approved', decidedBy: 'other', riskLevel: 'low', permissionContextId: 'fp-a' });
    db.addApprovalDecision({ sessionId: 's1', decision: 'approved', decidedBy: 'other', riskLevel: 'low', permissionContextId: 'fp-b' });
    db.addApprovalDecision({ sessionId: 's2', decision: 'approved', decidedBy: 'other', riskLevel: 'low', permissionContextId: 'fp-a' });
    db.addApprovalDecision({ sessionId: 's1', decision: 'escalated', decidedBy: 'other', riskLevel: 'low', permissionContextId: 'fp-a' });

    const state = db.getRepeatApprovalState('s1', 'fp-a', { windowMs: 600000 });
    assert.strictEqual(state.countWindow, 2, 'only s1+fp-a+approved rows count');
    assert.strictEqual(state.total, 2);

    const stateB = db.getRepeatApprovalState('s1', 'fp-b', { windowMs: 600000 });
    assert.strictEqual(stateB.countWindow, 1);

    const stateNone = db.getRepeatApprovalState('s1', 'fp-missing', { windowMs: 600000 });
    assert.deepStrictEqual(stateNone, { countWindow: 0, total: 0 });
  });

  it('respects the window: rows older than windowMs are excluded', () => {
    const raw = db.getDomainDb('telemetry');
    const id = db.addApprovalDecision({ sessionId: 's3', decision: 'approved', decidedBy: 'other', riskLevel: 'low', permissionContextId: 'fp-old' });
    // Backdate the row past the window.
    raw.prepare("UPDATE approval_decisions SET created_at = datetime('now', '-2 hours') WHERE id = ?").run(id);
    const state = db.getRepeatApprovalState('s3', 'fp-old', { windowMs: 600000 });
    assert.strictEqual(state.countWindow, 0, 'row is outside the 10-min window');
    assert.strictEqual(state.total, 1, 'total is unwindowed');
  });

  it('EXPLAIN QUERY PLAN uses the existing session index (no table scan; no new index added)', () => {
    const raw = db.getDomainDb('telemetry');
    const plan = raw.prepare(
      "EXPLAIN QUERY PLAN SELECT COUNT(*) AS c FROM approval_decisions WHERE session_id = ? AND permission_context_id = ? AND decision = 'approved' AND created_at >= ?",
    ).all('s1', 'fp-a', '2020-01-01 00:00:00');
    const detail = plan.map((row) => row.detail).join(' | ');
    // The plan is a session-scoped index seek on
    // idx_approval_decisions_session (session_id=?), not a SCAN. A new covering
    // index is added only when EXPLAIN shows a table scan; it does not here.
    assert.ok(/USING INDEX idx_approval_decisions_session/.test(detail), `expected an index search, got: ${detail}`);
    assert.ok(!/^SCAN\b/.test(detail), `expected no full table scan, got: ${detail}`);
  });

  it('empty/missing sessionId or fingerprint never counts all decisions', () => {
    assert.deepStrictEqual(db.getRepeatApprovalState('', 'fp-a', { windowMs: 600000 }), { countWindow: 0, total: 0 });
    assert.deepStrictEqual(db.getRepeatApprovalState('s1', '', { windowMs: 600000 }), { countWindow: 0, total: 0 });
    assert.deepStrictEqual(db.getRepeatApprovalState(null, null, { windowMs: 600000 }), { countWindow: 0, total: 0 });
  });
});
