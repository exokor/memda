'use strict';

// End-to-end coverage of lane approval authority: the EM tier and the Codex lane posture.
//
// WHY THIS FILE EXISTS. The area landed unit-tested (tests/program-ops.test.js drives
// `routeLaneApproval`/`laneApproval` against a fake router). The two PRODUCTION ask sites — the Claude
// PreToolUse park (server/parts/30-wait-state.js `_parkHookApproval`) and the Codex shadow escalation
// (server/approvals.js) — were never exercised end to end, so nothing pinned that the park actually
// routes to the EM, that the EM's real answer door resolves the SAME park, or that the lane row grows
// its `program.approval {tier}` chip. This file drives that whole path on the REAL wiring:
//
//   * the real shared server state (server/state.js) with a real db MODULE (`require('../db')` on a
//     cloned schema — the production `programStoreMutate` writer and `dbFor('programs')` reader),
//   * the real store-backed lane event router (`installLaneEventRouter`, the boot object both ask
//     sites read as `S._laneEventRouter`),
//   * the real hook park (`lib/approval-hook.js#createHookApprovalPark`) so the EM's answer resolves
//     the very promise the park handed back,
//   * the real EM door (`lib/program/program-ops.js#laneApproval`) — never a stub,
//   * the real sessions-payload chip builder (`lib/program/payload-program.js#annotateProgramRows`).
//
// A real Claude TL was NOT launched: the hermetic guard (lib/hermetic-agent-launch-guard.js) refuses a
// live agent CLI in tests, and the rule is no real agent unless it is cheap. The PreToolUse
// park entry point is driven directly with the verdict `decideApproval` returns for an off-goal ask,
// which is exactly the argument the HTTP route (lib/api/permissions.js `handleApprovalHook`) passes it.
//
// The EM timer is the module's own INJECTED clock (`deps.setTimer`) — no test sleeps 10 minutes.
//
// REGRESSION GUARD (the two tests below). The change shipped the Claude park's delivery closure
// (server/parts/30-wait-state.js) calling `S._resolveHookApproval`, a name nothing installs on the
// shared state (server/state.js is a plain Object.create(null)); the function is the module-local
// `_resolveHookApproval`. An EM answering a Claude lane approval threw TypeError out of
// program-ops.js#laneApproval and the parked tool call was never resolved. Unit tests could not see it
// because they inject their own `deliver`. Fixed by calling the module-local function.

const test = require('node:test');
const assert = require('node:assert/strict');

const { withClonedDb } = require('../tests/helpers/temp-db');
const S = require('../server/state');
const waitState = require('../server/parts/30-wait-state');
const approvalHook = require('../lib/approval-hook');
const runtimeApprovals = require('../lib/runtime-approval-recorder');
const laneApprovals = require('../lib/program/lane-approvals');
const programOps = require('../lib/program/program-ops');
const payloadProgram = require('../lib/program/payload-program');
const wsOutbound = require('../server/parts/01-ws-outbound');
const terminalTail = require('../server/parts/28-terminal-tail');
const cachedSnapshot = require('../server/parts/35-cached-snapshot');

const CORE = 'core';
const EM = 'em-e2e-em';
const TL = 'em-e2e-tl';
const AT = '2026-11-13T00:00:00.000Z';

// The verdict shape approval-agent.js#decideApproval returns for an off-goal lane ask (the `ask` half of
// the tier table, NOT owner-tier: reasonCode is not on OWNER_REASON_CODES and no risk class is on
// OWNER_CLASSES). lib/api/permissions.js hands this object straight to `_parkHookApproval`.
const ASK_VERDICT = Object.freeze({
  decision: 'ask',
  terminal: true,
  decidedBy: 'verifier',
  reasonCode: 'verifier_offgoal_side_effect',
  riskLevel: 'high',
  reason: 'Off-goal side effect — escalated for review.',
  label: 'Review: Bash command',
});

function core(dbModule) {
  return dbModule.getDomainDb(CORE);
}

/** One real program (EM = EM), one real open TL lane (TL), through the production store writer. */
function seedProgram(dbModule, programId) {
  const mutate = (op, args) => dbModule.programStoreMutate(op, args);
  mutate('programCreate', {
    id: programId, title: 'EM E2E', emCtmSessionId: EM, charter: {}, createdAt: AT,
  });
  const ticketId = mutate('programLaneCreate', {
    programId, slug: 'lane-one', title: 'Lane One', laneClass: 'implementation',
    whySession: 'multi_wp', ctmSessionId: TL, createdAt: AT,
  }).ticket_id;
  mutate('programMemberUpsert', { ctmSessionId: TL, programId, role: 'tl', ticketId, joinedAt: AT });
  mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: AT });
  return { programId, ticketId };
}

/**
 * The production state both ask sites read, staked out for an in-process call: a real db module, the
 * real boot router, the real hook park, and no-op sinks for the broadcast/telemetry seams a standalone
 * call cannot own. Mirrors tests-integration/lane-approval-reason.test.js#stakeoutServerState.
 */
function stakeoutServerState(dbModule) {
  const saved = {};
  const keys = [
    'dbModule', 'runtimeApprovals', 'approvalAgent', 'approvalHook', 'escalationGroupKeyForRow',
    '_hookApprovalPark', '_hookParkDecisionRow', '_getAutoApprovalBuffer', 'publishApprovalAttention',
    '_recordStatusEvidence', 'STATUS_EVIDENCE', 'HOOK_PARK_DEADLINE_MS', 'sessions', '_waitStateFp',
    'serverConfig', '_laneEventRouter', 'autoApprovalBuffers', '_settleShadowRuntimeApproval',
    '_recordWaitCleared',
  ];
  for (const key of keys) saved[key] = S[key];

  S.dbModule = dbModule;
  S.runtimeApprovals = runtimeApprovals;
  S.approvalAgent = { escalationCommandParts: () => ({ title: 'Review: Bash command', signature: 'bash' }) };
  S.approvalHook = {
    escalationRecordFromPark: approvalHook.escalationRecordFromPark,
    hookTokenOk: approvalHook.hookTokenOk,
    UNMAPPED_TOOL_REASON_CODE: approvalHook.UNMAPPED_TOOL_REASON_CODE,
  };
  S.escalationGroupKeyForRow = () => '';
  // The REAL park: the EM's answer resolves the very promise this instance handed out.
  S._hookApprovalPark = approvalHook.createHookApprovalPark();
  S._hookParkDecisionRow = new Map();
  S._getAutoApprovalBuffer = () => ({});
  S.publishApprovalAttention = () => ({ seq: 0, state: null });
  S._recordStatusEvidence = () => {};
  S.STATUS_EVIDENCE = { AGENT_WAITING: 'agent_waiting' };
  S.HOOK_PARK_DEADLINE_MS = 1000;
  S.sessions = new Map();
  S.autoApprovalBuffers = new Map();
  S._settleShadowRuntimeApproval = () => {};
  S._recordWaitCleared = () => {};
  S._waitStateFp = { set: () => {}, get: () => null, deleteGeneration: () => {} };
  S.serverConfig = {};
  // the boot-installed store-backed router (server/init/08.js does exactly this line).
  S._laneEventRouter = laneApprovals.installLaneEventRouter(S);

  const savedWs = wsOutbound.recordSessionDiagnostic;
  const savedTerminal = terminalTail.broadcastToSession;
  const savedSnapshot = cachedSnapshot._markTerminalLifecycleChanged;
  wsOutbound.recordSessionDiagnostic = () => {};
  terminalTail.broadcastToSession = () => {};
  cachedSnapshot._markTerminalLifecycleChanged = () => {};

  return () => {
    for (const key of keys) {
      if (saved[key] === undefined) delete S[key]; else S[key] = saved[key];
    }
    wsOutbound.recordSessionDiagnostic = savedWs;
    terminalTail.broadcastToSession = savedTerminal;
    cachedSnapshot._markTerminalLifecycleChanged = savedSnapshot;
  };
}

function runtimeRows(dbModule, approvalId) {
  return core(dbModule)
    .prepare('SELECT * FROM ctm_runtime_approvals WHERE approval_id = ? ORDER BY requested_at_ms')
    .all(approvalId);
}

function programEvents(dbModule, programId, kind) {
  return core(dbModule)
    .prepare('SELECT * FROM program_events WHERE program_id = ? AND kind = ? ORDER BY id ASC')
    .all(programId, kind);
}

/** Park one real PreToolUse ask on the TL lane; returns the park promise and its approval id. */
function parkLaneAsk(session, approvalIdHint) {
  const sessionId = String(session.id);
  const promise = waitState._parkHookApproval(
    session,
    { toolName: 'Bash', command: 'node scripts/land.js submit --json', warning: '', agentType: 'claude' },
    ASK_VERDICT,
    'Review: Bash command',
  );
  const requestId = S._hookApprovalPark.pendingRequestId(sessionId);
  assert.ok(requestId, 'the park must be live before we can answer it');
  const approvalId = approvalIdHint || `hook:${requestId}`;
  return { promise, approvalId, requestId, sessionId };
}

test('a TL lane ask parks at the EM tier — lane.approval to the EM, no owner card', async () => {
  await withClonedDb(async () => {
    const dbModule = require('../db');
    const programId = 'prg-em-e2e-2a';
    const { ticketId } = seedProgram(dbModule, programId);
    const restore = stakeoutServerState(dbModule);
    try {
      const session = { id: TL, clients: [] };
      const { promise, approvalId } = parkLaneAsk(session);
      // The event enqueue is fire-and-forget; let its microtask land.
      await new Promise((r) => setImmediate(r));

      // 1. The runtime approval row exists, pending, carrying the verdict's own reason code.
      const rows = runtimeRows(dbModule, approvalId);
      assert.equal(rows.length, 1, 'exactly one runtime-approval row for the parked ask');
      assert.equal(rows[0].status, 'pending');
      assert.equal(rows[0].reason_code, ASK_VERDICT.reasonCode);

      // 2. Exactly ONE `lane.approval` event, addressed to the EM, carrying what the answer tool needs.
      const approvals = programEvents(dbModule, programId, 'lane.approval');
      assert.equal(approvals.length, 1, 'exactly one lane.approval event');
      assert.equal(approvals[0].target_ctm_session_id, EM);
      const payload = JSON.parse(approvals[0].payload_json);
      assert.equal(payload.approval_id, approvalId);
      assert.equal(payload.ticket_id, ticketId);
      assert.equal(payload.slug, 'lane-one');
      assert.equal(payload.provider, 'claude');
      assert.equal(payload.command, 'node scripts/land.js submit --json');
      assert.equal(payload.reasonCode, ASK_VERDICT.reasonCode);

      // 3. The board/lane chip reads tier em (the same registry).
      assert.deepEqual(laneApprovals.readLaneApproval(ticketId), {
        tier: 'em', approval_id: approvalId, age_s: 0,
      });

      // 4. The session-list payload grows `program.approval {tier, approval_id}` on the TL row only.
      //    The delivery fix added `approval_id` to the stamped chip,
      //    so the client can tell a REAL card (a non-empty id) from an empty one it must render
      //    `delivery_blocked`; here the park carries its own id, so the ordinary EM chip is drawn.
      const rowsOut = payloadProgram.annotateProgramRows([{ sessionId: TL }, { sessionId: EM }], { dbModule, force: true });
      assert.equal(rowsOut[0].program.role, 'tl');
      assert.deepEqual(rowsOut[0].program.approval, { tier: 'em', approval_id: approvalId });
      assert.equal(rowsOut[1].program.role, 'em');
      assert.equal(rowsOut[1].program.approval, undefined, 'an EM row never grows the lane chip');

      // 5. No owner card was raised (and no lane.message is ever sent to the EM), and the park
      //    is still waiting — resolve it so the test does not leak an armed timer.
      assert.equal(programEvents(dbModule, programId, 'lane.message').length, 0);
      assert.equal(S._hookApprovalPark.has(TL), true, 'the park is still waiting for the EM');
      S._hookApprovalPark.resolve(TL, 'ask');
      await promise;
    } finally {
      restore();
    }
  });
});

test('the EM\'s real allow answers the parked call; a non-EM caller is refused', async () => {
  await withClonedDb(async () => {
    const dbModule = require('../db');
    const programId = 'prg-em-e2e-2b';
    const { ticketId } = seedProgram(dbModule, programId);
    const restore = stakeoutServerState(dbModule);
    try {
      const session = { id: TL, clients: [] };
      const { promise, approvalId } = parkLaneAsk(session);
      await new Promise((r) => setImmediate(r));
      // The production deps shape (lib/api/programs.js#programOpsDeps): a raw core HANDLE plus the
      // store writer, not the db module.
      const deps = {
        db: core(dbModule),
        mutate: (op, args) => dbModule.programStoreMutate(op, args),
        router: S._laneEventRouter,
      };

      // A caller that is not the EM's program EM is refused, and the approval stays pending.
      await assert.rejects(
        () => programOps.laneApproval({ callerSessionId: TL, ticketId, approvalId, decision: 'allow' }, deps),
        (error) => error.code === 'not_em',
      );
      assert.ok(laneApprovals.pendingLaneApproval(approvalId), 'a refusal leaves the approval pending');

      // The EM's own door delivers through the park's own callback.
      const out = await programOps.laneApproval(
        { callerSessionId: EM, ticketId, approvalId, decision: 'allow' }, deps,
      );
      assert.equal(out.ok, true);
      assert.equal(out.delivered, true);

      // The parked HTTP call proceeds with 'allow'.
      assert.equal(await promise, 'allow');

      // The runtime row settles terminal with the EM's decision.
      //
      // `decision_actor` is the ASK-time decider, paired with `reason_code` (why the call was deferred).
      // The resolver (the EM) is recorded on the resolved runtime
      // EVENT (`decidedBy: 'em'`, lib/runtime-approval-recorder.js), not in that column.
      const rows = runtimeRows(dbModule, approvalId);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].status, 'approved');
      assert.equal(rows[0].phase, 'terminal');
      assert.equal(rows[0].policy_decision, 'allow', 'the EM\'s allow is the policy decision on the row');
      assert.equal(rows[0].decision_actor, ASK_VERDICT.decidedBy, 'the ASK-time decider; the EM is on the resolved event');
      assert.equal(rows[0].reason_code, ASK_VERDICT.reasonCode, 'the stamped reason survives the resolve');

      // The lane chip is gone once the approval is settled.
      assert.equal(laneApprovals.readLaneApproval(ticketId), null);
      assert.equal(S._hookApprovalPark.has(TL), false);
    } finally {
      restore();
    }
  });
});

test('the EM\'s deny refuses the call and passes its note to the lane as one lane.message', async () => {
  await withClonedDb(async () => {
    const dbModule = require('../db');
    const programId = 'prg-em-e2e-deny';
    const { ticketId } = seedProgram(dbModule, programId);
    const restore = stakeoutServerState(dbModule);
    try {
      const session = { id: TL, clients: [] };
      const { promise, approvalId } = parkLaneAsk(session);
      await new Promise((r) => setImmediate(r));
      const deps = {
        db: core(dbModule),
        mutate: (op, args) => dbModule.programStoreMutate(op, args),
        router: S._laneEventRouter,
      };

      const out = await programOps.laneApproval(
        { callerSessionId: EM, ticketId, approvalId, decision: 'deny', note: 'not in your envelope' }, deps,
      );
      assert.equal(out.ok, true);
      assert.equal(out.delivered, true);
      assert.equal(await promise, 'deny');

      const messages = programEvents(dbModule, programId, 'lane.message');
      assert.equal(messages.length, 1, 'the deny carries exactly one lane.message');
      assert.equal(messages[0].target_ctm_session_id, TL);
      assert.match(JSON.parse(messages[0].payload_json).text, /not in your envelope/);

      const rows = runtimeRows(dbModule, approvalId);
      assert.equal(rows[0].status, 'denied');
      assert.equal(rows[0].phase, 'terminal');
      assert.equal(rows[0].policy_decision, 'deny');
      // As in the allow case: decision_actor is the ASK-time decider.
      assert.equal(rows[0].decision_actor, ASK_VERDICT.decidedBy);
    } finally {
      restore();
    }
  });
});

test('an EM that does not answer inside the window falls through to the owner path', async () => {
  await withClonedDb(async () => {
    const dbModule = require('../db');
    const programId = 'prg-em-e2e-2c';
    const { ticketId } = seedProgram(dbModule, programId);
    const restore = stakeoutServerState(dbModule);
    try {
      let fire = null;
      let escalated = null;
      // its own injected clock: no test sleeps LANE_APPROVAL_EM_TIMEOUT_MS.
      const out = laneApprovals.routeLaneApproval({
        session: { id: TL },
        approvalId: 'hook:em-e2e-timeout',
        verdict: ASK_VERDICT,
        command: 'node scripts/land.js submit --json',
        provider: 'claude',
        deps: {
          db: dbModule,
          router: S._laneEventRouter,
          setTimer: (fn) => { fire = fn; return { unref() {} }; },
          clearTimer: () => {},
          lane: laneApprovals.laneOfSession(TL, { db: dbModule }),
          onTimeout: (info) => { escalated = info; },
        },
      });
      assert.equal(out.tier, 'em');
      assert.equal(out.routed, true);
      assert.equal(typeof fire, 'function');
      assert.equal(laneApprovals.LANE_APPROVAL_EM_TIMEOUT_MS, 600000);

      fire();
      await new Promise((r) => setImmediate(r));

      assert.ok(escalated, 'the owner escalation (raiseCard) must run on the EM timeout');
      assert.equal(escalated.ticketId, ticketId);
      assert.equal(laneApprovals.readLaneApproval(ticketId), null, 'the lane is no longer parked on the EM');
      // The fall-through sends the EM nothing — the owner card is the record.
      assert.equal(programEvents(dbModule, programId, 'lane.message').length, 0, 'the EM is sent nothing on the fall-through');
    } finally {
      restore();
    }
  });
});

// ---- folded from tests-integration/codex-lane-argv.test.js (test-file-count ceiling) ----
// Kept in its own block so its module-scope names stay private to these cases.
{

// @test-inputs: ../lib/program/lane-launch.js ../lib/codex-sandbox-args.js ../lib/launch-model-override.js

// A Codex program lane is
// launched with an EXPLICIT, config-independent posture — never whatever the owner's personal
// ~/.codex/config.toml happens to say:
//
//   --sandbox workspace-write --ask-for-approval on-request
//   -c features.default_mode_request_user_input=false (a lane never asks the user)
//   --add-dir <git common dir> (commits from a worktree)
//
// Each appears EXACTLY ONCE, on the local and the routed path, and stays a no-op when the operator's
// CTM_CODEX_SANDBOX=1 launch-param injection runs afterwards (the shared injector refuses to add a
// second posture). The Claude lane argv is byte-identical to before this change.
//
// Tier: integration. The git-common-dir read is injected everywhere except the resolver's own tests,
// which spawn a real `git` against a throwaway fixture — so this file lives in tests-integration/ and
// every git spawn routes its env through tools/git-test-env.js#sanitizedGitEnv (an inherited
// GIT_DIR would otherwise make a fixture `git init` operate on the REAL gitdir).

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  buildLaneArgv, launchLaneSession, gitCommonDirOf, CODEX_ASK_USER_INPUT_OFF,
} = require('../lib/program/lane-launch');
const { injectCodexSandboxArgs } = require('../lib/codex-sandbox-args');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const COMMON_DIR = '/tmp/lane-repo/.git';
const BASE = { ticketId: 'lane_abc', title: 'oss/lane-a', cwd: '/repo', briefText: 'do the thing' };

function count(args, token) {
  return args.filter((a) => a === token).length;
}

function fakeDeps(resolveGitCommonDir = async () => COMMON_DIR, over = {}) {
  const calls = { created: [], submitted: [], leadRoutes: [] };
  const deps = {
    createSession: async (msg) => { calls.created.push(msg); return { id: msg.id }; },
    submitPrompt: async (args) => { calls.submitted.push(args); return { ok: true }; },
    writeLeadRoute: async (args) => { calls.leadRoutes.push(args); return args; },
    newSessionId: () => 'sess-0001',
    resolveGitCommonDir,
    ...over,
  };
  return { deps, calls };
}

// --- the pure argv

test('a Codex lane argv carries the feature pin, the sandbox flags and the git common dir exactly once', () => {
  const { args } = buildLaneArgv({ harness: 'codex-cli', model: 'gpt-6.1-sol', gitCommonDir: COMMON_DIR });
  assert.equal(count(args, '--sandbox'), 1);
  assert.equal(args[args.indexOf('--sandbox') + 1], 'workspace-write');
  assert.equal(count(args, '--ask-for-approval'), 1);
  assert.equal(args[args.indexOf('--ask-for-approval') + 1], 'on-request');
  // the pin, in its `-c` spelling, ahead of the model flag.
  assert.equal(count(args, 'features.default_mode_request_user_input=false'), 1);
  assert.equal(args[args.indexOf('features.default_mode_request_user_input=false') - 1], '-c');
  assert.ok(args.indexOf('features.default_mode_request_user_input=false') < args.indexOf('-m'),
    'the feature pin is a global option and precedes the model flag');
  assert.equal(count(args, '--add-dir'), 1);
  assert.equal(args[args.indexOf('--add-dir') + 1], COMMON_DIR);
  // Nothing else was invented.
  assert.equal(count(args, '-m'), 1);
  assert.deepEqual(args, [
    '--sandbox', 'workspace-write', '--ask-for-approval', 'on-request',
    '-c', 'features.default_mode_request_user_input=false',
    '-m', 'gpt-6.1-sol', '--add-dir', COMMON_DIR,
  ]);
});

test('a Codex lane with no resolvable git common dir simply omits --add-dir', () => {
  const { args, applied } = buildLaneArgv({ harness: 'codex-cli', model: 'gpt-6.1-sol', gitCommonDir: '' });
  assert.equal(applied, true);
  assert.equal(count(args, '--add-dir'), 0);
  assert.ok(args.includes('features.default_mode_request_user_input=false'));
  assert.ok(args.includes('--sandbox'));
});

test('the effort -c still lands after the model flag, and --add-dir stays last', () => {
  const { args } = buildLaneArgv({ harness: 'codex-cli', model: 'gpt-6.1-sol', effort: 'high', gitCommonDir: COMMON_DIR });
  assert.deepEqual(args.slice(args.indexOf('-m')), ['-m', 'gpt-6.1-sol', '-c', 'model_reasoning_effort=high', '--add-dir', COMMON_DIR]);
  assert.equal(count(args, 'features.default_mode_request_user_input=false'), 1);
});

test('the Claude lane argv is byte-identical to today\'s', () => {
  // The pin: exactly what buildLaneArgv produced before, for a bare and an effort-carrying lane.
  assert.deepEqual(buildLaneArgv({ harness: 'claude-code', model: 'm1' }), { args: ['--model', 'm1'], applied: true, reason: '' });
  assert.deepEqual(buildLaneArgv({ harness: 'claude-code', model: 'm1', effort: 'low' }),
    { args: ['--model', 'm1', '--effort', 'low'], applied: true, reason: '' });
  // A Claude lane never grows a Codex flag, even when a git common dir is handed in.
  const claude = buildLaneArgv({ harness: 'claude-code', model: 'm1', gitCommonDir: COMMON_DIR });
  for (const token of ['--sandbox', '--ask-for-approval', '--add-dir', '-c']) {
    assert.equal(claude.args.includes(token), false, token);
  }
});

test('the feature pin constant is the argv pair', () => {
  assert.deepEqual([...CODEX_ASK_USER_INPUT_OFF], ['-c', 'features.default_mode_request_user_input=false']);
});

// --- on the launch paths

test('the launched (local) Codex lane argv carries every flag', async () => {
  const { deps, calls } = fakeDeps();
  const result = await launchLaneSession({ ...BASE, harness: 'codex-cli', model: 'gpt-6.1-sol' }, deps);
  assert.equal(result.ok, true);
  const args = calls.created[0].args;
  assert.equal(count(args, '--sandbox'), 1);
  assert.equal(count(args, '--ask-for-approval'), 1);
  assert.equal(count(args, 'features.default_mode_request_user_input=false'), 1);
  assert.equal(count(args, '--add-dir'), 1);
  assert.equal(args[args.indexOf('--add-dir') + 1], COMMON_DIR);
});

test('a ROUTED Codex lane gets the same flags (the route rides the same argv)', async () => {
  const { deps, calls } = fakeDeps();
  const result = await launchLaneSession({
    ...BASE, harness: 'codex-cli', model: 'deepseek-v4p1-flash', route: 'portkey-int-example-dev-modal',
  }, deps);
  assert.equal(result.ok, true);
  assert.equal(calls.leadRoutes.length, 1);
  const args = calls.created[0].args;
  assert.equal(count(args, '--sandbox'), 1);
  assert.equal(count(args, '--ask-for-approval'), 1);
  assert.equal(count(args, 'features.default_mode_request_user_input=false'), 1);
  assert.equal(count(args, '--add-dir'), 1);
  assert.equal(args[args.indexOf('-m') + 1], 'deepseek-v4p1-flash');
});

test('the launched cwd is what the git common dir is resolved from', async () => {
  const seen = [];
  const { deps } = fakeDeps(async (cwd) => { seen.push(cwd); return COMMON_DIR; });
  await launchLaneSession({ ...BASE, harness: 'codex-cli', model: 'gpt-6.1-sol', cwd: '/some/lane/cwd' }, deps);
  assert.deepEqual(seen, ['/some/lane/cwd']);
});

test('a Claude lane launch never asks for the git common dir (no extra git read)', async () => {
  const seen = [];
  const { deps } = fakeDeps(async (cwd) => { seen.push(cwd); return COMMON_DIR; });
  await launchLaneSession({ ...BASE, harness: 'claude-code', model: 'claude-opus-5-5' }, deps);
  assert.deepEqual(seen, []);
});

// --- the CTM_CODEX_SANDBOX=1 dedupe ---------------------------------------------------------------

test('CTM_CODEX_SANDBOX=1 adds nothing — the shared injector sees the lane posture already set', () => {
  // lib/create/resolve-launch-params.js runs this exact call when CTM_CODEX_SANDBOX=1. A lane argv
  // already carrying `--sandbox` must come back untouched, or the lane would launch with the posture
  // twice (`_hasOwnPolicy` is the one guard for it — codex-sandbox-args.js#injectCodexSandboxArgs).
  for (const laneArgs of [
    buildLaneArgv({ harness: 'codex-cli', model: 'm1', gitCommonDir: COMMON_DIR }).args,
    buildLaneArgv({ harness: 'codex-cli', model: 'm1', effort: 'high', gitCommonDir: COMMON_DIR }).args,
  ]) {
    const injected = injectCodexSandboxArgs(laneArgs, { enabled: true });
    assert.equal(injected.injected, false);
    assert.equal(injected.reason, 'operator-set-policy');
    assert.deepEqual(injected.args, laneArgs);
    assert.equal(count(injected.args, '--sandbox'), 1);
    assert.equal(count(injected.args, '--ask-for-approval'), 1);
    assert.equal(count(injected.args, 'features.default_mode_request_user_input=false'), 1);
    assert.equal(count(injected.args, '--add-dir'), 1);
  }
});

// --- the git common dir resolver ------------------------------------------------------------------

test('gitCommonDirOf: a blank cwd or a non-repository directory resolves to no --add-dir', async () => {
  assert.equal(await gitCommonDirOf(''), '');
  assert.equal(await gitCommonDirOf(null), '');
  assert.equal(await gitCommonDirOf('/definitely-not-a-repo-or-path-1234'), '');
  assert.equal(await gitCommonDirOf(os.tmpdir()), '');
});

test('gitCommonDirOf: this repository resolves to an ABSOLUTE common dir', async () => {
  const repoRoot = path.resolve(__dirname, '..');
  const dir = await gitCommonDirOf(repoRoot);
  assert.ok(dir, 'a repository cwd must resolve');
  assert.ok(path.isAbsolute(dir), `expected an absolute path, got ${dir}`);
  assert.ok(fs.existsSync(dir), `expected ${dir} to exist`);
});

test('gitCommonDirOf: a fresh repository resolves to its own absolute .git, from any subdirectory', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lane-argv-'));
  try {
    try {
      execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore', env: sanitizedGitEnv() });
    } catch {
      t.skip('git is unavailable in this environment');
      return;
    }
    const fromRoot = await gitCommonDirOf(dir);
    assert.ok(path.isAbsolute(fromRoot), `expected an absolute path, got ${fromRoot}`);
    assert.equal(path.basename(fromRoot), '.git');
    // The COMMON dir is the same answer from anywhere inside the repository.
    const sub = path.join(dir, 'nested');
    fs.mkdirSync(sub);
    assert.equal(await gitCommonDirOf(sub), fromRoot);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
}
