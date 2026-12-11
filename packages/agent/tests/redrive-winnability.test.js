'use strict';

// Tests for assessRedriveWinnability.
//
// Sibling to tests/turn-truth-red-fixture.test.js (its redrive-matrix
// integration scenarios, flipped GREEN by this change, live there). This file
// covers assessRedriveWinnability's own unit contract: each reason branch,
// the todo exemption, and the positive provable case.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  assessRedriveWinnability,
  computeAvailableToolClasses,
  computeAvailableToolClassesWithCapabilities,
  evidenceClassForRequirement,
  EVIDENCE_CLASS_TOOL_NAMES,
  EvidenceLedger,
} = require('../coding/completion-audit');

const HOST_CAPABILITIES_PATH = require.resolve('../coding/host-capabilities');

// ─── env discipline (CLAUDE.md: never set process.env at module top level) ──
// The integration tests below drive the real orchestrator loop via
// runAgentLoop(), which touches the working-set brain — isolate it exactly
// like tests/turn-truth-red-fixture.test.js does.
let originalMemdaDataDir;
let workDataDir = null;
test.before(() => {
  originalMemdaDataDir = process.env.MEMDA_DATA_DIR;
  workDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-redrive-winnability-data-'));
  process.env.MEMDA_DATA_DIR = workDataDir;
});
test.after(() => {
  if (originalMemdaDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
  else process.env.MEMDA_DATA_DIR = originalMemdaDataDir;
  if (workDataDir) fs.rmSync(workDataDir, { recursive: true, force: true }); // expected: best-effort tmp cleanup
});
require('../coding-orchestrator'); // populate require cache before runAgentLoop() calls below

function makeUnprovenItem({ kind = 'sentence', fromTodo = false, text = 'confirm feature X works' } = {}) {
  return {
    requirement: { id: 'req_1', text, kind, fromTodo },
    verdict: 'not_done',
    why: 'the final answer declares this requirement unresolved',
  };
}

// ─── evidenceClassForRequirement / computeAvailableToolClasses ─────────────

test('evidenceClassForRequirement: coverage-kind requirements map to the coverage class', () => {
  const item = makeUnprovenItem({ kind: 'coverage' });
  assert.equal(evidenceClassForRequirement(item), 'coverage');
});

test('evidenceClassForRequirement: plain sentence/bullet requirements map to the generic verification class', () => {
  assert.equal(evidenceClassForRequirement(makeUnprovenItem({ kind: 'sentence' })), 'verification');
  assert.equal(evidenceClassForRequirement(makeUnprovenItem({ kind: 'bullet' })), 'verification');
  assert.equal(evidenceClassForRequirement(makeUnprovenItem({ kind: undefined })), 'verification');
});

test('computeAvailableToolClasses: derives classes from registered tool names via EVIDENCE_CLASS_TOOL_NAMES', () => {
  assert.deepEqual(
    [...computeAvailableToolClasses(['write_file', 'run_shell'])].sort(),
    ['coverage', 'verification'],
    'run_shell backs both the verification and coverage classes'
  );
  assert.deepEqual([...computeAvailableToolClasses(['write_file'])], [], 'no verification/coverage-class tool present');
  assert.deepEqual(
    [...computeAvailableToolClasses(['browser_screenshot'])],
    ['verification'],
    'screenshot tool only backs the verification class'
  );
});

test('EVIDENCE_CLASS_TOOL_NAMES is exported as the single source of truth for the mapping', () => {
  assert.ok(EVIDENCE_CLASS_TOOL_NAMES.verification.includes('run_shell'));
  assert.ok(EVIDENCE_CLASS_TOOL_NAMES.coverage.includes('run_shell'));
});

// ─── assessRedriveWinnability: reason branches ──────────────────────────────

test('assessRedriveWinnability: no unproven items -> winnable:false, reason:"" (nothing to redrive on)', () => {
  const result = assessRedriveWinnability({ unproven: [] });
  assert.equal(result.winnable, false);
  assert.deepEqual(result.provable, []);
  assert.deepEqual(result.unprovable, []);
  assert.equal(result.reason, '');
});

test('assessRedriveWinnability: reason "no_tool_for_evidence" when no registered tool can produce the needed evidence class', () => {
  const unproven = [makeUnprovenItem()];
  const result = assessRedriveWinnability({
    unproven,
    availableToolClasses: new Set(), // no tools registered at all
    finalizationSupplied: new Set(),
  });
  assert.equal(result.winnable, false);
  assert.equal(result.reason, 'no_tool_for_evidence');
  assert.equal(result.unprovable.length, 1);
  assert.equal(result.provable.length, 0);
});

test('assessRedriveWinnability: reason "finalization_supplies" when the evidence class is something reconcileAuditWithVerification already rescues', () => {
  const unproven = [makeUnprovenItem()];
  const result = assessRedriveWinnability({
    unproven,
    availableToolClasses: new Set(['verification']), // tool IS available...
    finalizationSupplied: new Set(['verification']),  // ...but finalization supplies it anyway
  });
  assert.equal(result.winnable, false);
  assert.equal(result.reason, 'finalization_supplies');
  assert.equal(result.unprovable.length, 1);
  assert.equal(result.provable.length, 0);
});

test('assessRedriveWinnability: reason "no_new_evidence_last_redrive" when a prior redrive happened and the ledger has not grown since', () => {
  const unproven = [makeUnprovenItem()];
  const ledger = new EvidenceLedger();
  ledger.recordTool({ name: 'run_shell', ok: true }, {}, {});
  ledger.recordTool({ name: 'run_shell', ok: true }, {}, {});
  assert.equal(ledger.entries.length, 2);

  const result = assessRedriveWinnability({
    unproven,
    ledger,
    priorRedriveLedgerCount: 2, // no growth since the previous redrive attempt
    availableToolClasses: new Set(['verification']),
    finalizationSupplied: new Set(),
  });
  assert.equal(result.winnable, false);
  assert.equal(result.reason, 'no_new_evidence_last_redrive');
  // The item really was structurally provable (tool present, not
  // finalization-supplied) — it just moves from provable to unprovable due
  // to the stagnant-ledger rule, corroborating the reason precisely.
  assert.equal(result.unprovable.length, 1);
  assert.equal(result.provable.length, 0);
});

test('assessRedriveWinnability: the ledger-growth rule does not block a FIRST redrive (priorRedriveLedgerCount=0 means no prior redrive happened)', () => {
  const unproven = [makeUnprovenItem()];
  const ledger = new EvidenceLedger();
  ledger.recordTool({ name: 'edit_file', ok: true }, {}, {});
  const result = assessRedriveWinnability({
    unproven,
    ledger,
    priorRedriveLedgerCount: 0,
    availableToolClasses: new Set(['verification']),
    finalizationSupplied: new Set(),
  });
  assert.equal(result.winnable, true, 'the growth check is skipped entirely when no prior redrive happened');
});

// ─── Positive provable case ──────────────────────────────────────────

test('assessRedriveWinnability: winnable:true when a tool exists, the class is not finalization-supplied, and the ledger has grown since the prior redrive', () => {
  const unproven = [makeUnprovenItem()];
  const ledger = new EvidenceLedger();
  ledger.recordTool({ name: 'edit_file', ok: true }, {}, {});
  ledger.recordTool({ name: 'run_shell', ok: true }, {}, {}); // grew since the prior redrive

  const result = assessRedriveWinnability({
    unproven,
    ledger,
    priorRedriveLedgerCount: 1,
    availableToolClasses: new Set(['verification']),
    finalizationSupplied: new Set(), // NOT rescued by finalization this run
  });
  assert.equal(result.winnable, true);
  assert.equal(result.provable.length, 1);
  assert.equal(result.unprovable.length, 0);
  assert.equal(result.reason, '');
});

// ─── TODO exemption ──────────────────────────────────────────────────────

test('assessRedriveWinnability: TODO-derived unproven items are exempt entirely — never provable, never unprovable, never affect the verdict', () => {
  const todoItem = makeUnprovenItem({ fromTodo: true, text: 'finish item 2' });
  const result = assessRedriveWinnability({
    unproven: [todoItem],
    availableToolClasses: new Set(), // would otherwise be "no_tool_for_evidence"
    finalizationSupplied: new Set(['verification']), // would otherwise be "finalization_supplies"
  });
  assert.equal(result.winnable, false, 'a todo-only unproven set has nothing NON-todo to redrive on');
  assert.deepEqual(result.provable, []);
  assert.deepEqual(result.unprovable, [], 'the todo item must not land in EITHER array');
  assert.equal(result.reason, '', 'no per-item reason was ever computed for the exempt todo item');
});

test('assessRedriveWinnability: a mixed set assesses only the non-todo items — a provable non-todo item wins regardless of the todo item alongside it', () => {
  const todoItem = makeUnprovenItem({ fromTodo: true, text: 'finish item 2' });
  const provableItem = makeUnprovenItem({ text: 'confirm feature Y works' });
  const result = assessRedriveWinnability({
    unproven: [todoItem, provableItem],
    availableToolClasses: new Set(['verification']),
    finalizationSupplied: new Set(),
  });
  assert.equal(result.winnable, true);
  assert.equal(result.provable.length, 1);
  assert.equal(result.provable[0], provableItem);
  assert.deepEqual(result.unprovable, []);
});

test('assessRedriveWinnability: default args (no ledger/tool-classes supplied) never throw and never redrive', () => {
  const result = assessRedriveWinnability({ unproven: [makeUnprovenItem()] });
  assert.equal(result.winnable, false);
  assert.equal(result.reason, 'no_tool_for_evidence');
});

// ─── Integration tests for assessRedriveWinnability
// ────────────────────────────────────────────────────
//
// These drive the REAL orchestrator loop end-to-end via runAgentLoop() (same
// pattern as tests/turn-truth-red-fixture.test.js's redrive-matrix rows) —
// unlike the unit tests above, which only exercise assessRedriveWinnability()
// in isolation. All four cover coding-orchestrator.js's redrive/stop-reason
// region (~:4863-4900 noProgressRedrive, ~:5057-5116 the completion-audit
// redrive branch, ~:5231-5280 stop-reason precedence, ~:5442-5478 the
// finalization blocker precedence + "clean gates ⇒ success" revert).

function noSnapshotCost() {
  return {
    async captureStepStart() { return { boundaryId: 'test-boundary' }; },
    async captureToolInput() { return null; },
    async captureStepFinish() { return { boundaryId: 'test-boundary', turnDiff: null }; },
  };
}

// ─── Monotonic ceiling under a livelock (alternating tool/todo activity)

// noProgressRedriveStreak resets on ANY tool call; completionAuditRedrives
// resets on ANY completed todo (coding-orchestrator.js ~:3979-3982,
// ~:3778-3781). This provider alternates between the two reset triggers so
// NEITHER per-branch counter ever climbs to its own cap (3 / 25) — the exact
// doom-loop shape observed. Only the monotonic
// `redriveTotal` ceiling (never reset within the run) can stop it.
function makeLivelockProvider(totalTodos = 12) {
  let calls = 0;
  let completed = 0;
  return {
    provider: {
      type: 'fake',
      capabilities: { tools: true },
      async *chatStream() {
        calls += 1;
        if (calls === 1) {
          // Turn 1: an edit (streamHadEdit=true) + seed every todo pending.
          yield { type: 'tool_call', data: { id: 'edit-1', name: 'write_file', input: { file_path: 'partial.txt', content: 'ok' } } };
          const todos = Array.from({ length: totalTodos }, (_, i) => ({ id: `t${i}`, content: `step ${i}`, status: 'pending' }));
          yield { type: 'tool_call', data: { id: 'todo-1', name: 'update_todos', input: { todos } } };
          yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
          return;
        }
        if (calls % 2 === 0) {
          // Even calls: no tool calls, unresolved hand-back — drives a
          // completion-audit redrive (noProgressRedrive('completion_audit')).
          yield { type: 'text_delta', data: { text: 'Still working through the plan — not done yet.' } };
          yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
          return;
        }
        // Odd calls (after the first): complete ONE more todo than last time
        // — real, demonstrable progress that resets BOTH per-branch counters
        // (coding-orchestrator.js onTodos callback), but never resets
        // redriveTotal.
        completed = Math.min(completed + 1, totalTodos);
        const todos = Array.from({ length: totalTodos }, (_, i) => ({
          id: `t${i}`, content: `step ${i}`, status: i < completed ? 'completed' : 'pending',
        }));
        yield { type: 'tool_call', data: { id: `todo-${calls}`, name: 'update_todos', input: { todos } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
      },
    },
    getCalls: () => calls,
  };
}

test('alternating tool-call/todo-completion activity cannot push total redrives past 8', { timeout: 60000 }, async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-livelock-'));
  const { runAgentLoop } = require('../coding-orchestrator');
  const { provider, getCalls } = makeLivelockProvider();
  const progress = [];
  try {
    const result = await runAgentLoop('Work through every step of the plan.', {
      cwd,
      provider,
      model: 'fake',
      // Generous — if the ceiling did NOT bind, this livelock would run
      // right up to this cap; the assertions below prove it stops FAR
      // short, via the ceiling, not via max_turns.
      maxTurns: 20,
      interactive: true,
      reviewThread: false,
      permissionTimeoutMs: 0,
      headlessPolicy: 'allow',
      persistTranscript: false,
      snapshotService: noSnapshotCost(),
      onProgress: (event) => progress.push(event),
    });

    // The loop stops via the redriveTotal ceiling (proven below via the
    // progress-event trail), never max_turns. The FINAL reported reason is
    // a durable finalization blocker, not 'no_progress_redrive' — this is
    // the blocker-precedence fix correctly composing with the ceiling: the
    // ceiling's job is only to STOP the loop (never exceed 8 redrives); most
    // of the seeded todos are still unfinished when it does, so
    // finalization's completion_audit gate genuinely blocks, and that real
    // blocker outranks the loop-mechanism reason that stopped it (exactly
    // the precedence tested directly in the blocker-precedence tests below) — an
    // honest reason either way, never "ran out of budget".
    assert.equal(result.status, 'stopped_early');
    // Pre-existing at HEAD this asserted 'verification_failed' (and was
    // already broken there too — HEAD actually produced the now-retired
    // 'verification_unavailable' string). The comment directly above
    // already documents the real, correct blocker: the completion_audit
    // gate (unfinished todos remain), never verification — no verify
    // command is configured in this fixture, so the verification gate is
    // not-applicable/unverified and never blocks. blockerReason mirrors
    // blocker.name for any non-'verification' gate, so the honest reason
    // reported here is 'completion_audit', matching the sanity check on
    // the next line.
    assert.equal(result.stoppedEarly && result.stoppedEarly.reason, 'completion_audit');
    const completionAuditGate = (result.finalization && result.finalization.gates || []).find((g) => g.name === 'completion_audit');
    assert.ok(completionAuditGate && completionAuditGate.pass === false, 'sanity: the completion_audit gate is the real blocker here (unfinished todos remain)');
    assert.ok(getCalls() < 60, `sanity: must stop well short of maxTurns (60) — got ${getCalls()} calls`);

    // Count actual redrive attempts (the "Completion audit requested more
    // evidence" progress message fires once per noProgressRedrive() call on
    // this path) — must be exactly the ceiling, never more.
    const redriveAttempts = progress.filter((e) => e.message === 'Completion audit requested more evidence');
    assert.equal(redriveAttempts.length, 8, 'exactly 8 redrives fired before the ceiling stopped the run');

    // The final progress event that actually trips the stop must report the
    // ceiling explicitly (detail.ceilingTripped / detail.redriveTotal), not
    // the per-branch streak (which was reset moments earlier by the
    // alternating todo-completion turn).
    const tripEvent = progress.find((e) => e.detail && e.detail.ceilingTripped === true);
    assert.ok(tripEvent, 'a ceiling-tripped progress event must have fired');
    assert.equal(tripEvent.detail.redriveTotal, 8);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('flag off (MEMDA_REDRIVE_WINNABLE=0): the SAME livelock is byte-identical legacy — no ceiling, only the per-branch caps apply', { timeout: 60000 }, async () => {
  const original = process.env.MEMDA_REDRIVE_WINNABLE;
  process.env.MEMDA_REDRIVE_WINNABLE = '0';
  try {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-livelock-flagoff-'));
    const { runAgentLoop } = require('../coding-orchestrator');
    // Only 12 todos are seeded — with the ceiling disabled the alternating
    // reset pattern would otherwise run until every todo is completed (12
    // completion turns) or maxTurns, whichever comes first. Keep maxTurns
    // tight so a flag-off regression (ceiling silently still active) would
    // show up as a SHORTER run instead of silently passing.
    const { provider, getCalls } = makeLivelockProvider(12);
    const progress = [];
    try {
      const result = await runAgentLoop('Work through every step of the plan.', {
        cwd,
        provider,
        model: 'fake',
        maxTurns: 8,
        interactive: true,
        reviewThread: false,
        permissionTimeoutMs: 0,
        headlessPolicy: 'allow',
        persistTranscript: false,
        snapshotService: noSnapshotCost(),
        onProgress: (event) => progress.push(event),
      });
      const redriveAttempts = progress.filter((e) => e.message === 'Completion audit requested more evidence');
      assert.ok(redriveAttempts.length > 2, `flag off: no ceiling — must exceed 2 redrives (this livelock only stops when every todo completes or maxTurns), got ${redriveAttempts.length}`);
      const ceilingEvent = progress.find((e) => e.detail && e.detail.ceilingTripped === true);
      assert.equal(ceilingEvent, undefined, 'flag off: the ceiling must never trip');
      void result; void getCalls;
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  } finally {
    if (original === undefined) delete process.env.MEMDA_REDRIVE_WINNABLE;
    else process.env.MEMDA_REDRIVE_WINNABLE = original;
  }
});

// ─── blocker > cap > mechanism precedence, for a run that STILL stops via a
// mechanism counter ──────────────────────────────────────────────

// A genuinely "winnable" redrive in the sense that matters here: the
// todo-continuation path (unlike the plain completion-audit path) is never
// gated by assessRedriveWinnability at all (coding-orchestrator.js ~:5042
// `!stillHasUnfinishedTodos` — "the todo-continuation path is explicitly out
// of scope" per the comment there) — every redrive attempt is accepted and
// model-actionable by construction, so a model that simply never finishes
// the pending todo trips noProgressRedriveStreak for real (3 consecutive
// no-tool hand-backs), a genuine mechanism stop, not a soft-accept.
function makeMechanismPlusBlockerProvider() {
  let calls = 0;
  return {
    provider: {
      type: 'fake',
      capabilities: { tools: true },
      async *chatStream() {
        calls += 1;
        if (calls === 1) {
          yield { type: 'tool_call', data: { id: 'edit-1', name: 'write_file', input: { file_path: 'broken.js', content: 'module.exports = false;\n' } } };
          yield { type: 'tool_call', data: { id: 'todo-1', name: 'update_todos', input: { todos: [{ id: 't1', content: 'confirm feature X works', status: 'pending' }] } } };
          yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
          return;
        }
        yield { type: 'text_delta', data: { text: 'Still working on it — feature X is not confirmed yet.' } };
        yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
      },
    },
    getCalls: () => calls,
  };
}

test('a finalization blocker outranks a mechanism reason the loop already computed', { timeout: 60000 }, async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-blocker-precedence-'));
  const { runAgentLoop } = require('../coding-orchestrator');
  const { provider, getCalls } = makeMechanismPlusBlockerProvider();
  try {
    const result = await runAgentLoop('Implement feature X and confirm it works.', {
      cwd,
      provider,
      model: 'fake',
      maxTurns: 10,
      interactive: true,
      reviewThread: false,
      // A configured, FAILING verify hook — an independent, genuine
      // finalization blocker unrelated to which loop mechanism stopped it.
      verifyHooks: ['node -e "console.error(\'verification failed\'); process.exit(3)"'],
      permissionTimeoutMs: 0,
      headlessPolicy: 'allow',
      persistTranscript: false,
      snapshotService: noSnapshotCost(),
    });

    // Sanity: the loop itself really did stop via the mechanism counter
    // (3 consecutive no-tool hand-backs against the never-completed todo) —
    // NOT via maxTurns and NOT via an unwinnable-redrive soft-accept.
    assert.equal(getCalls(), 4, 'edit turn + exactly 3 no-tool redrives before the streak trips');

    // The precedence fix: despite the loop's own mechanism reason
    // (no_progress_redrive) being computed FIRST (before finalization even
    // runs), the real finalization blocker — verification_failed — wins.
    assert.equal(result.status, 'stopped_early');
    assert.equal(result.stoppedEarly && result.stoppedEarly.reason, 'verification_failed');
    assert.notEqual(result.stoppedEarly && result.stoppedEarly.reason, 'no_progress_redrive');

    const verificationGate = (result.finalization && result.finalization.gates || []).find((g) => g.name === 'verification');
    assert.ok(verificationGate, 'sanity: the verification gate must be present');
    assert.equal(verificationGate.pass, false, 'sanity: verification genuinely failed this run');
    const completionAuditGate = (result.finalization && result.finalization.gates || []).find((g) => g.name === 'completion_audit');
    assert.ok(completionAuditGate, 'sanity: the completion_audit gate also failed (the pending todo never resolved) — TWO real blockers exist, verification still wins as blockers[0]');
    assert.equal(completionAuditGate.pass, false);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('flag off (MEMDA_REDRIVE_WINNABLE=0): legacy `||` — the earlier-computed mechanism reason wins instead', { timeout: 60000 }, async () => {
  const original = process.env.MEMDA_REDRIVE_WINNABLE;
  process.env.MEMDA_REDRIVE_WINNABLE = '0';
  try {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-blocker-precedence-flagoff-'));
    const { runAgentLoop } = require('../coding-orchestrator');
    const { provider } = makeMechanismPlusBlockerProvider();
    try {
      const result = await runAgentLoop('Implement feature X and confirm it works.', {
        cwd,
        provider,
        model: 'fake',
        maxTurns: 10,
        interactive: true,
        reviewThread: false,
        verifyHooks: ['node -e "console.error(\'verification failed\'); process.exit(3)"'],
        permissionTimeoutMs: 0,
        headlessPolicy: 'allow',
        persistTranscript: false,
        snapshotService: noSnapshotCost(),
      });
      assert.equal(result.status, 'stopped_early');
      assert.equal(
        result.stoppedEarly && result.stoppedEarly.reason,
        'no_progress_redrive',
        'flag off: the earlier `||` chain keeps the mechanism reason set before finalization ran, masking the real verification_failed blocker'
      );
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  } finally {
    if (original === undefined) delete process.env.MEMDA_REDRIVE_WINNABLE;
    else process.env.MEMDA_REDRIVE_WINNABLE = original;
  }
});

// ─── Clean gates ⇒ success ───────────────────────────────────────

// Completion audit is disabled here so finalization's completion_audit gate
// is entirely absent (never a nondeterministic pass/fail from text-evidence
// matching) — this test isolates the "mechanism counter tripped, but every
// gate that DID run passed" shape, driven via the promise-rejected re-drive
// branch (never touches completion-audit at all in-loop either).
function makePromiseRejectedProvider() {
  let calls = 0;
  return {
    provider: {
      type: 'fake',
      capabilities: { tools: true },
      async *chatStream() {
        calls += 1;
        if (calls === 1) {
          yield { type: 'tool_call', data: { id: 'edit-1', name: 'write_file', input: { file_path: 'ok.txt', content: 'ok' } } };
          yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
          return;
        }
        // Matches isIncompleteToolFreeActionPromise — "I will implement..." —
        // an unfulfilled promise with zero tool calls, every turn.
        yield { type: 'text_delta', data: { text: 'I will implement the fix now.' } };
        yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
      },
    },
    getCalls: () => calls,
  };
}

test('clean gates ⇒ success — a mechanism-only stop is delivered as success once finalization vouches for it', { timeout: 60000 }, async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-clean-gates-'));
  const { runAgentLoop } = require('../coding-orchestrator');
  const { provider, getCalls } = makePromiseRejectedProvider();
  try {
    const result = await runAgentLoop('Fix the bug.', {
      cwd,
      provider,
      model: 'fake',
      maxTurns: 10,
      interactive: true,
      reviewThread: false,
      completionAudit: false,
      permissionTimeoutMs: 0,
      headlessPolicy: 'allow',
      persistTranscript: false,
      snapshotService: noSnapshotCost(),
      verifyHooks: ['node -e "process.exit(0)"'],
    });

    // Sanity: the mechanism counter really did trip mid-run (3 consecutive
    // unfulfilled-promise redrives), not maxTurns.
    assert.equal(getCalls(), 4, 'edit turn + exactly 3 promise-rejected redrives before the streak trips');
    assert.ok(result.finalization, 'sanity: finalization ran');
    assert.deepEqual(result.finalization.blockers, [], 'sanity: every gate that ran passed — nothing blocked');

    // The revert: despite the loop stopping via a mechanism reason, clean
    // gates deliver the run as success.
    assert.equal(result.success, true);
    assert.equal(result.stoppedEarly, null);
    assert.notEqual(result.status, 'stopped_early');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('flag off (MEMDA_REDRIVE_WINNABLE=0): the SAME clean run stays failed — legacy behavior never reverts a mechanism stop', { timeout: 60000 }, async () => {
  const original = process.env.MEMDA_REDRIVE_WINNABLE;
  process.env.MEMDA_REDRIVE_WINNABLE = '0';
  try {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-clean-gates-flagoff-'));
    const { runAgentLoop } = require('../coding-orchestrator');
    const { provider } = makePromiseRejectedProvider();
    try {
      const result = await runAgentLoop('Fix the bug.', {
        cwd,
        provider,
        model: 'fake',
        maxTurns: 10,
        interactive: true,
        reviewThread: false,
        completionAudit: false,
        permissionTimeoutMs: 0,
        headlessPolicy: 'allow',
        persistTranscript: false,
        snapshotService: noSnapshotCost(),
      });
      assert.equal(result.success, false, 'flag off: no revert — the mechanism stop still fails the run, exactly like today');
      assert.equal(result.status, 'stopped_early');
      assert.equal(result.stoppedEarly && result.stoppedEarly.reason, 'no_progress_redrive');
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  } finally {
    if (original === undefined) delete process.env.MEMDA_REDRIVE_WINNABLE;
    else process.env.MEMDA_REDRIVE_WINNABLE = original;
  }
});

// ─── Genuine caps still cap ──────────────────────────────────────────────

test('genuine caps still cap: a rejected follow-up reports budget exhaustion, never success', { timeout: 60000 }, async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-genuine-cap-'));
  const { runAgentLoop } = require('../coding-orchestrator');
  let calls = 0;
  const provider = {
    type: 'fake',
    capabilities: { tools: true },
    async *chatStream() {
      calls += 1;
      // Always calls a tool with fresh content — real, ongoing progress,
      // never a hand-back, never a redrive. At the turn edge, the provider's
      // requested continuation is rejected by the canonical budget owner.
      yield { type: 'tool_call', data: { id: `c${calls}`, name: 'write_file', input: { file_path: 'out.txt', content: `pass ${calls}\n` } } };
      yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
    },
  };
  // Interactive runs soft-extend `turns` at the cap edge when still making
  // progress — disable it so maxTurns is a hard bound,
  // exactly like tests/coding-finalization-integration.test.js does.
  const originalCodingTurnContinue = process.env.MEMDA_CODING_TURN_CONTINUE;
  process.env.MEMDA_CODING_TURN_CONTINUE = '0';
  try {
    const result = await runAgentLoop('Keep making changes.', {
      cwd,
      provider,
      model: 'fake',
      maxTurns: 2,
      interactive: true,
      reviewThread: false,
      completionAudit: false,
      permissionTimeoutMs: 0,
      headlessPolicy: 'allow',
      persistTranscript: false,
      snapshotService: noSnapshotCost(),
    });
    assert.equal(result.status, 'stopped_early');
    assert.equal(result.stoppedEarly && result.stoppedEarly.reason, 'followup_budget_exhausted');
    assert.equal(result.success, false, 'a genuine cap keeps failing regardless of gate health');
  } finally {
    if (originalCodingTurnContinue === undefined) delete process.env.MEMDA_CODING_TURN_CONTINUE;
    else process.env.MEMDA_CODING_TURN_CONTINUE = originalCodingTurnContinue;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

// ─── computeAvailableToolClassesWithCapabilities — capability, not
// tool names ─────────────────────────────────────────────────────────────
//
// computeAvailableToolClasses() (sync, unchanged above) only checks whether
// a tool is REGISTERED. A registered-but-unrunnable tool (e.g.
// browser_screenshot on a host where browser.headless is 'unavailable')
// makes an impossible requirement look 'provable' to assessRedriveWinnability,
// which then redrives for evidence that can never arrive — the same bug
// class computeAvailableToolClasses was written to fix. This block covers
// the capability-aware sibling that closes that gap.
//
// registerCapability() on an id that already exists overwrites the spec in
// place (host-capabilities.js's own documented behavior) and clears any
// cached verdict for that id — deleting HOST_CAPABILITIES_PATH from
// require.cache afterward restores the REAL built-in 'browser.headless'
// spec (its module-level registerCapability() calls re-run on next
// require()), so this override never leaks into any other test/file that
// requires host-capabilities.js later.
// Registers a browser.headless double, then RESOLVES it before running `fn`.
//
// The resolve step is load-bearing, not ceremony. availableEvidenceClasses()
// is cached-only on the run-loop path — it never spawns a probe, because doing
// so put a Chrome launch and an HTTP request on the critical path of every
// coding turn. An UNPROBED capability therefore
// reads as available: absent knowledge must not suppress. So a test that wants
// the "capability is known unavailable" behaviour has to make it known first,
// exactly as production does — a tool fails, and that failure forces a
// re-probe (stream-processor's _refreshHostCapabilityForTool).
function withMockedBrowserHeadless(state, fn) {
  // eslint-disable-next-line global-require, import/no-dynamic-require
  const hostCapabilities = require(HOST_CAPABILITIES_PATH);
  hostCapabilities.registerCapability({
    id: 'browser.headless',
    tools: ['browser_screenshot', 'browser_smoke_test'],
    evidenceClasses: ['verification'],
    probe: async () => ({
      state,
      reason: state === 'unavailable' ? 'binary_missing' : '',
      detail: state === 'unavailable'
        ? 'No Chromium-based browser found at standard install paths.'
        : 'Headless Chrome at /usr/bin/chromium produced a DOM artifact.',
      remedy: state === 'unavailable' ? 'Install Chrome, Chromium, Edge, or Brave, or set MEMDA_CHROME_PATH.' : '',
      evidence: ['test double'],
      limitations: [],
    }),
  });
  return Promise.resolve()
    .then(() => hostCapabilities.getCapability('browser.headless', { force: true }))
    .then(() => fn())
    .finally(() => { delete require.cache[HOST_CAPABILITIES_PATH]; });
}

test('browser_screenshot registered but capability unavailable, run_shell absent -> verification is ABSENT', async () => {
  const classes = await withMockedBrowserHeadless('unavailable', () => (
    computeAvailableToolClassesWithCapabilities(['browser_screenshot'])
  ));
  assert.ok(!classes.has('verification'), `expected verification to be absent, got: ${[...classes]}`);
});

test('one-line revert: computeAvailableToolClasses (registered-only, capability-blind) reports verification present for the SAME input — proving the capability-aware variant is the one doing real work', () => {
  // Same tool list as the case above, run through the OLD,
  // registered-only function: it reports 'verification' present regardless
  // of host capability, which is exactly the bug this pins. Reverting the
  // orchestrator call site from computeAvailableToolClassesWithCapabilities
  // back to computeAvailableToolClasses reproduces this line for real.
  const classes = computeAvailableToolClasses(['browser_screenshot']);
  assert.ok(classes.has('verification'), 'sanity: the registered-only function is capability-blind by design');
});

test('assessRedriveWinnability with those availableToolClasses reports reason "no_tool_for_evidence" and does not mark the item provable', async () => {
  const availableToolClasses = await withMockedBrowserHeadless('unavailable', () => (
    computeAvailableToolClassesWithCapabilities(['browser_screenshot'])
  ));
  const unproven = [makeUnprovenItem({ text: 'confirm the screenshot proves the layout' })];
  const result = assessRedriveWinnability({
    unproven,
    availableToolClasses,
    finalizationSupplied: new Set(),
  });
  assert.equal(result.winnable, false);
  assert.equal(result.reason, 'no_tool_for_evidence');
  assert.equal(result.provable.length, 0);
  assert.equal(result.unprovable.length, 1);
});

test('regression: with browser.headless available, computeAvailableToolClassesWithCapabilities agrees with computeAvailableToolClasses', async () => {
  const withCapabilities = await withMockedBrowserHeadless('available', () => (
    computeAvailableToolClassesWithCapabilities(['browser_screenshot', 'write_file'])
  ));
  const registeredOnly = computeAvailableToolClasses(['browser_screenshot', 'write_file']);
  assert.deepEqual([...withCapabilities].sort(), [...registeredOnly].sort());
});

test('run_shell present -> verification is available regardless of browser.headless state (run_shell has no registered capability)', async () => {
  const unavailable = await withMockedBrowserHeadless('unavailable', () => (
    computeAvailableToolClassesWithCapabilities(['run_shell'])
  ));
  assert.ok(unavailable.has('verification'), 'run_shell backs verification unconditionally, even when browser.headless is unavailable');

  const available = await withMockedBrowserHeadless('available', () => (
    computeAvailableToolClassesWithCapabilities(['run_shell'])
  ));
  assert.ok(available.has('verification'));
});
