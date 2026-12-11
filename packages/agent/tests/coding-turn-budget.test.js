'use strict';

// Guard tests, merged: both files are pure-fn + fake-provider tests against
// coding-orchestrator.js/coding-prompts.js turn-budget accounting and had
// duplicated dataDir/tmpCwd/provider-capture setup — one file, one shared
// fixture, every assertion kept.
//
// ── Defect A ──
// 15 distinct budgets can end a coding run, but only repeatAskCount ever
// reached the model as a number (coding-prompts.js ~333-335) — the turn
// ceiling is enforced by silently withdrawing tools (coding-orchestrator.js
// ~4860-4870), never surfaced as text. A controlled experiment showed the
// turn ceiling (not wall-clock) causes real benchmark failures the model
// could have planned around had it seen the number.
//
// ── Defect B ──
// A run budgeted N turns got one fewer usable TOOL turn than N. On the last
// budgeted round tools were stripped AND the max-steps directive told the
// model to "apply any already-known final edit" — on the one turn it had no
// edit tool. A real benchmark case failed at maxTurns=20 (20/20 turns used, 0
// files changed) and passed at 60 using only 19 — the model needed exactly
// the turn the harness stole.
//
// The fix: reserve one extra tool-less round AFTER the usable tool-turn
// budget for the wrap-up (coding-orchestrator.js WRAPUP_RESERVE_TURNS,
// resolveTurnAccounting), instead of stealing the last usable turn.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-turnbudget-data-'));
process.env.MEMDA_DATA_DIR = dataDir;

const orchestratorPath = require.resolve('../coding-orchestrator');
const { runAgentLoop, resolveTurnAccounting } = require(orchestratorPath);
const { formatTurnBudgetForPrompt } = require('../coding-prompts');

function tmpCwd(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const MAX_STEPS_PHRASE = 'You are at the last planned coding turn for this run.';

function findMaxStepsDirective(messages) {
  const last = messages[messages.length - 1];
  if (!last) return false;
  const text = Array.isArray(last.content)
    ? last.content.map((c) => (typeof c?.text === 'string' ? c.text : '')).join('\n')
    : String(last.content ?? '');
  return text.includes(MAX_STEPS_PHRASE);
}

// A provider that always makes a tool call, capturing each request's
// `tools` array and `messages` so the test can inspect exactly what every
// provider turn was offered.
function alwaysToolCallProvider(target) {
  const captured = [];
  let calls = 0;
  const provider = {
    type: 'fake',
    capabilities: { tools: true },
    async *chatStream(request) {
      calls += 1;
      captured.push({
        tools: request?.tools || [],
        messages: (request?.messages || []).map((m) => JSON.parse(JSON.stringify(m))),
      });
      yield { type: 'tool_call', data: { id: `edit-${calls}`, name: 'write_file', input: { file_path: target, content: `pass ${calls}\n` } } };
      yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
    },
  };
  return { provider, captured, getCalls: () => calls };
}

// This is the same contract the case below already covers — a run
// budgeted N turns gets exactly N tool turns, then one separate tool-less
// wrap-up round. Kept as one test (not duplicated) per the brief.
test('a run budgeted N turns gets N full tool turns, THEN a separate tool-less wrap-up round', async () => {
  const cwd = tmpCwd('memda-turnreserve-ac3a-');
  const target = path.join(cwd, 'feature.txt');
  const N = 3;
  const { provider, captured, getCalls } = alwaysToolCallProvider(target);
  const toolResultEvents = [];
  try {
    const result = await runAgentLoop('Keep making changes.', {
      cwd,
      provider,
      model: 'fake',
      maxTurns: N,
      headless: true,
      headlessPolicy: 'allow',
      permissionTimeoutMs: 0,
      persistTranscript: false,
      onProgress(event) {
        if (event?.type === 'tool_result') toolResultEvents.push(event);
      },
    });

    assert.equal(getCalls(), N + 1, `expected N+1 (${N + 1}) provider calls, got ${getCalls()}`);
    assert.equal(captured.length, N + 1);

    for (let i = 0; i < N; i += 1) {
      assert.ok(captured[i].tools.length > 0, `turn ${i}: expected tool definitions, got none`);
    }
    const lastCall = captured[N];
    assert.equal(lastCall.tools.length, 0, 'the reserved wrap-up round must carry NO tools');
    assert.ok(findMaxStepsDirective(lastCall.messages), 'the reserved wrap-up round must carry the max-steps wrap-up directive');

    // The adversarial provider still tries write_file in the tool-less reserve.
    // The first N calls must have been admitted; the N+1 call must be rejected
    // before it can overwrite the last usable turn's edit.
    assert.equal(fs.readFileSync(target, 'utf8'), `pass ${N}\n`);
    const reservedToolResult = toolResultEvents.find((event) => event.toolCallId === `edit-${N + 1}`);
    assert.ok(reservedToolResult, 'reserved unoffered tool call must emit its paired result');
    assert.equal(reservedToolResult.id, `edit-${N + 1}`);
    assert.equal(reservedToolResult.blocked, true);
    assert.equal(reservedToolResult.code, 'MEMDA_TOOL_NOT_OFFERED');
    assert.equal(reservedToolResult.result?.code, 'MEMDA_TOOL_NOT_OFFERED');
    const usableToolResults = toolResultEvents.filter((event) => {
      const match = /^edit-(\d+)$/.exec(event.toolCallId || '');
      return match && Number(match[1]) <= N;
    });
    assert.equal(usableToolResults.length, N, 'every usable-turn write must produce a result');
    for (let i = 0; i < N; i += 1) {
      const event = usableToolResults[i];
      assert.equal(event.toolCallId, `edit-${i + 1}`);
      assert.equal(event.error, undefined, `usable turn ${i + 1} must not return an error`);
      assert.equal(event.result?.error, undefined, `usable turn ${i + 1} must not return an error result`);
    }

    // The rejected non-prose reserve leaves the completion audit unproven.
    // A finalization blocker outranks the former follow-up-budget reason.
    assert.equal(result.success, false);
    assert.equal(result.status, 'stopped_early');
    assert.equal(result.stoppedEarly && result.stoppedEarly.reason, 'completion_audit');
    assert.equal(result.finalization?.gates?.find((gate) => gate.name === 'completion_audit')?.pass, false);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('flag-off GUARD: MEMDA_WRAPUP_RESERVE=0 restores the exact pre-reserve accounting', async () => {
  const cwd = tmpCwd('memda-turnreserve-flagoff-');
  const target = path.join(cwd, 'feature.txt');
  const N = 3;
  const { provider, captured, getCalls } = alwaysToolCallProvider(target);
  const prior = process.env.MEMDA_WRAPUP_RESERVE;
  process.env.MEMDA_WRAPUP_RESERVE = '0';
  try {
    await runAgentLoop('Keep making changes.', {
      cwd,
      provider,
      model: 'fake',
      maxTurns: N,
      headless: true,
      headlessPolicy: 'allow',
      permissionTimeoutMs: 0,
      persistTranscript: false,
    });

    // Old behavior: exactly N calls total, tools stripped on the Nth (last)
    // round rather than gaining a reserved (N+1)th round.
    assert.equal(getCalls(), N, `flag off: expected exactly N (${N}) provider calls, got ${getCalls()}`);
    assert.ok(captured[0].tools.length > 0, 'turn 0: expected tool definitions');
    assert.ok(captured[N - 2].tools.length > 0, `turn ${N - 2}: expected tool definitions (last usable round pre-reserve)`);
    assert.equal(captured[N - 1].tools.length, 0, 'flag off: tools must strip on the last usable round (old atFinalBudgetedRound)');
    assert.ok(findMaxStepsDirective(captured[N - 1].messages), 'flag off: the max-steps directive still fires on the stripped round');
  } finally {
    if (prior === undefined) delete process.env.MEMDA_WRAPUP_RESERVE;
    else process.env.MEMDA_WRAPUP_RESERVE = prior;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

// ─── Pure accounting (no 200-round drive) ────────────────────────────

test('resolveTurnAccounting — normal case reserves one round on top of `turns`', () => {
  const acct = resolveTurnAccounting({ turns: 20, absoluteMax: 200, reserveOn: true });
  assert.equal(acct.usable, 20, 'usable tool turns must equal the caller-requested budget');
  assert.equal(acct.total, 21, 'total loop rounds must be usable + 1 reserved round');
  assert.equal(acct.stripAt, 20, 'tools must strip exactly on the reserved round');
});

test('resolveTurnAccounting — degenerate case (turns === absoluteMax) caps the total, eating into usable', () => {
  const acct = resolveTurnAccounting({ turns: 200, absoluteMax: 200, reserveOn: true });
  assert.equal(acct.total, 200, 'total must never exceed absoluteMax');
  assert.equal(acct.usable, 199, 'the reserve eats into usable when turns is already at the ceiling');
  assert.equal(acct.stripAt, 199);
  assert.equal(acct.wasClamped, true, 'the collision with absoluteMax must be reported explicitly, not silently absorbed');
});

// ─── Explicit clamp accounting ────────────────────────────────────────

test('resolveTurnAccounting — requested turns + reserve collide with absoluteMax: wasClamped:true + effective numbers', () => {
  // Requested: 199 usable turns + reserve(1) = 200 total, which is exactly at
  // absoluteMax — no collision, no clamp.
  const noClamp = resolveTurnAccounting({ turns: 199, absoluteMax: 200, reserveOn: true, reserve: 1 });
  assert.equal(noClamp.wasClamped, false, 'requested total exactly at absoluteMax is not a clamp');
  assert.equal(noClamp.usable, 199);

  // Requested: 200 usable turns + reserve(1) = 201 total, which exceeds
  // absoluteMax(200) — this collides and must clamp explicitly.
  const clamped = resolveTurnAccounting({ turns: 200, absoluteMax: 200, reserveOn: true, reserve: 1 });
  assert.equal(clamped.wasClamped, true, 'requested total exceeding absoluteMax must be flagged');
  assert.equal(clamped.total, 200, 'total is capped at absoluteMax');
  assert.equal(clamped.usable, 199, 'effective usable count reflects the clamp, not the originally-requested 200');
  assert.equal(clamped.stripAt, 199);
});

test('the prompt fragment for a clamped run renders the EFFECTIVE (post-clamp) usable count, not the originally-requested one', () => {
  const acct = resolveTurnAccounting({ turns: 200, absoluteMax: 200, reserveOn: true, reserve: 1 });
  assert.equal(acct.wasClamped, true);
  // acct.usable (199) is what coding-orchestrator.js passes as `turns` to
  // formatTurnBudgetForPrompt (see the runAgentLoop call site) — never the
  // originally-requested 200. On the final usable turn (displayed 199 of 199)
  // the fragment must show the effective ceiling.
  const text = formatTurnBudgetForPrompt({ turnIndex: acct.usable - 1, turns: acct.usable });
  assert.match(text, /Turn 199 of 199 \(0 usable tool turns remaining\)/, `expected effective usable (199) in fragment, got: ${text}`);
  assert.doesNotMatch(text, /of 200/, `must not silently show the originally-requested (un-clamped) 200: ${text}`);
});

test('resolveTurnAccounting — Infinity (interactive, no explicit maxTurns) passes through unchanged', () => {
  const acct = resolveTurnAccounting({ turns: Infinity, absoluteMax: Infinity, reserveOn: true });
  assert.equal(acct.total, Infinity);
  assert.equal(acct.usable, Infinity);
  assert.equal(acct.stripAt, Infinity);
});

test('resolveTurnAccounting — flag off reproduces the exact pre-reserve accounting', () => {
  const acct = resolveTurnAccounting({ turns: 20, absoluteMax: 200, reserveOn: false });
  assert.equal(acct.total, 20);
  assert.equal(acct.usable, 20);
  assert.equal(acct.stripAt, 19, 'pre-reserve: strip on the last budgeted round (turns - 1)');
});

// ---- Pure-function tests (formatTurnBudgetForPrompt) ---------------------

test('formatTurnBudgetForPrompt: correct numbers for a mid-run turn', () => {
  const text = formatTurnBudgetForPrompt({ turnIndex: 13, turns: 20 });
  assert.match(text, /Turn 14 of 20 \(6 usable tool turns remaining\)/);
  assert.match(text, /Tools are available through turn 20/);
});

test('formatTurnBudgetForPrompt: correct numbers on the first turn', () => {
  const text = formatTurnBudgetForPrompt({ turnIndex: 0, turns: 5 });
  assert.match(text, /Turn 1 of 5 \(4 usable tool turns remaining\)/);
});

test('formatTurnBudgetForPrompt: correct numbers on the final budgeted turn', () => {
  const text = formatTurnBudgetForPrompt({ turnIndex: 4, turns: 5 });
  assert.match(text, /Turn 5 of 5 \(0 usable tool turns remaining\)/);
});

// ---- reserve-shape wording (default reserveFollows=true) ----------

test('displayed turn N of usable N — tools remain available THROUGH turn N, wrap-up follows', () => {
  const text = formatTurnBudgetForPrompt({ turnIndex: 2, turns: 3 });
  assert.match(text, /Turn 3 of 3 \(0 usable tool turns remaining\)/);
  assert.match(text, /Tools are available through turn 3/, `expected "through turn 3" wording, got: ${text}`);
  assert.match(text, /After turn 3, one tool-less wrap-up round remains/, `expected wrap-up-follows wording, got: ${text}`);
  // The bug this guards: claiming tools are withdrawn AT turn 3 while turn 3
  // (the displayed/last usable turn) still has tools.
  assert.doesNotMatch(text, /at turn 3 your tools are withdrawn/, `must not claim tools withdrawn at turn 3: ${text}`);
});

test('reserveFollows=false (legacy/flag-off) keeps the "withdrawn AT turn N" wording', () => {
  const text = formatTurnBudgetForPrompt({ turnIndex: 2, turns: 3, reserveFollows: false });
  assert.match(text, /at turn 3 your tools are withdrawn/);
  assert.doesNotMatch(text, /Tools are available through turn 3/);
});

test('formatTurnBudgetForPrompt: empty string when turns is Infinity and no deadline', () => {
  const text = formatTurnBudgetForPrompt({ turnIndex: 3, turns: Infinity, deadlineMs: null });
  assert.equal(text, '');
});

test('formatTurnBudgetForPrompt: deadline-only mode renders wall-clock, no turn count', () => {
  const now = 1_000_000;
  const deadlineMs = now + 3 * 60_000 + 20_000; // 3m20s out
  const text = formatTurnBudgetForPrompt({ turnIndex: 2, turns: Infinity, deadlineMs, now });
  assert.match(text, /~3m20s of wall-clock left/);
  assert.doesNotMatch(text, /Turn \d+ of/);
  assert.match(text, /wall-clock deadline hits/);
});

test('formatTurnBudgetForPrompt: the anti-gaming clause is present whenever non-empty', () => {
  const withTurns = formatTurnBudgetForPrompt({ turnIndex: 0, turns: 3 });
  const withDeadline = formatTurnBudgetForPrompt({ turnIndex: 0, turns: Infinity, deadlineMs: Date.now() + 60_000 });
  for (const text of [withTurns, withDeadline]) {
    assert.match(text, /Do not report work as complete solely because budget is low\./);
  }
});

// ---- Integration: fake provider captures messages per turn --------------

function findBudgetFragment(messages) {
  const last = messages[messages.length - 1];
  if (!last) return null;
  const text = Array.isArray(last.content)
    ? last.content.map((c) => (typeof c?.text === 'string' ? c.text : '')).join('\n')
    : String(last.content ?? '');
  const match = text.match(/<budget>[\s\S]*?<\/budget>/);
  return match ? match[0] : null;
}

function budgetCapturingProvider(target, { finishAt } = {}) {
  const captured = [];
  let calls = 0;
  const provider = {
    type: 'fake',
    capabilities: { tools: true },
    async *chatStream(request) {
      calls += 1;
      captured.push((request?.messages || []).map((m) => JSON.parse(JSON.stringify(m))));
      if (calls < finishAt) {
        yield { type: 'tool_call', data: { id: `edit-${calls}`, name: 'write_file', input: { file_path: target, content: `v${calls}\n` } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
      } else {
        yield { type: 'text_delta', data: { text: 'Done.' } };
        yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
      }
    },
  };
  return { provider, captured };
}

test('every provider turn carries the CURRENT turn budget fragment with correct numbers', async () => {
  const cwd = tmpCwd('memda-turnbudget-ac2a-');
  const target = path.join(cwd, 'feature.txt');
  const maxTurns = 3;
  const { provider, captured } = budgetCapturingProvider(target, { finishAt: maxTurns });
  try {
    const result = await runAgentLoop('Implement feature X.', {
      cwd,
      provider,
      model: 'fake',
      maxTurns,
      headless: true,
      headlessPolicy: 'allow',
      permissionTimeoutMs: 0,
      persistTranscript: false,
    });
    assert.ok(captured.length >= 1, 'expected at least one provider call');
    for (let turnIndex = 0; turnIndex < captured.length; turnIndex += 1) {
      const fragment = findBudgetFragment(captured[turnIndex]);
      assert.ok(fragment, `turn ${turnIndex}: expected a budget fragment, got none`);
      const displayedTurn = turnIndex + 1;
      const remaining = Math.max(0, maxTurns - displayedTurn);
      const noun = remaining === 1 ? 'usable tool turn' : 'usable tool turns';
      assert.match(
        fragment,
        new RegExp(`Turn ${displayedTurn} of ${maxTurns} \\(${remaining} ${noun} remaining\\)`),
        `turn ${turnIndex}: numbers wrong in fragment: ${fragment}`,
      );
    }
    assert.equal(result.status !== undefined, true);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('no fragment in any turn when maxTurns is unbounded and there is no deadline', async () => {
  const cwd = tmpCwd('memda-turnbudget-ac2b-');
  const captured = [];
  const provider = {
    type: 'fake',
    capabilities: { tools: true },
    async *chatStream(request) {
      captured.push((request?.messages || []).map((m) => JSON.parse(JSON.stringify(m))));
      yield { type: 'text_delta', data: { text: 'Done.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
    },
  };
  try {
    await runAgentLoop('Answer directly.', {
      cwd,
      provider,
      model: 'fake',
      interactive: true,
      headless: false,
      persistTranscript: false,
    });
    assert.ok(captured.length >= 1, 'expected at least one provider call');
    for (let turnIndex = 0; turnIndex < captured.length; turnIndex += 1) {
      const fragment = findBudgetFragment(captured[turnIndex]);
      assert.equal(fragment, null, `turn ${turnIndex}: expected no budget fragment, got: ${fragment}`);
    }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('GUARD: MEMDA_TURN_BUDGET_PROMPT=0 disables the fragment even with a finite turn budget', async () => {
  const cwd = tmpCwd('memda-turnbudget-guard-');
  const target = path.join(cwd, 'feature.txt');
  const maxTurns = 2;
  const { provider, captured } = budgetCapturingProvider(target, { finishAt: maxTurns });
  const prior = process.env.MEMDA_TURN_BUDGET_PROMPT;
  process.env.MEMDA_TURN_BUDGET_PROMPT = '0';
  try {
    await runAgentLoop('Implement feature X.', {
      cwd,
      provider,
      model: 'fake',
      maxTurns,
      headless: true,
      headlessPolicy: 'allow',
      permissionTimeoutMs: 0,
      persistTranscript: false,
    });
    assert.ok(captured.length >= 1, 'expected at least one provider call');
    for (let turnIndex = 0; turnIndex < captured.length; turnIndex += 1) {
      const fragment = findBudgetFragment(captured[turnIndex]);
      assert.equal(fragment, null, `turn ${turnIndex}: flag=0 should suppress the fragment, got: ${fragment}`);
    }
  } finally {
    if (prior === undefined) delete process.env.MEMDA_TURN_BUDGET_PROMPT;
    else process.env.MEMDA_TURN_BUDGET_PROMPT = prior;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
