'use strict';

// The verification ladder resolves ONCE, at finalisation, never
// per turn. Per-turn cost is the prompt render only (coding-prompts.js's
// renderVerificationLadder, which formats an ALREADY-resolved
// context.verificationLadder — it never calls resolveVerificationLadder
// itself).
//
// This is implemented by construction: the
// only resolveVerificationLadder call reachable from the main agentic loop
// (coding-orchestrator.js's runAgentLoopInternal, driving runAgentLoop) is
// inside coding/finalization-service.js's findLedgerVerification, called
// exactly once from finalizeRun at the end of the run. Nothing in the
// per-turn tool loop or prompt-building path (buildAgentSystemPrompt) calls
// it. This test PINS that guarantee with a real call-count assertion driven
// through a multi-turn run, not just a prose claim.
//
// Because require() caches modules by resolved path, and finalization-
// service.js/coding-context.js destructure resolveVerificationLadder from
// './verification-ladder' at their own module-load time, we must patch the
// shared module.exports object BEFORE any consumer is (re)required, so
// every consumer's destructured reference points at the same counting
// wrapper.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function freshOrchestratorWithLadderSpy() {
  const LADDER_PATH = require.resolve('../coding/verification-ladder');
  const CONSUMER_RE = /[\\/](coding-orchestrator\.js|coding-context\.js|coding[\\/]finalization-service\.js|coding[\\/]agents-md-bootstrap\.js|coding[\\/]instruction-service\.js)$/;
  for (const key of Object.keys(require.cache)) {
    if (key === LADDER_PATH || CONSUMER_RE.test(key)) delete require.cache[key];
  }
  const ladderModule = require(LADDER_PATH);
  const real = ladderModule.resolveVerificationLadder;
  const state = { count: 0 };
  ladderModule.resolveVerificationLadder = function counted(...args) {
    state.count += 1;
    return real.apply(this, args);
  };
  const orchestrator = require('../coding-orchestrator');
  return { orchestrator, state };
}

test('a multi-turn run resolves the verification ladder exactly once', async () => {
  const { orchestrator, state } = freshOrchestratorWithLadderSpy();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ladder-once-'));
  const oldDataDir = process.env.MEMDA_DATA_DIR;
  process.env.MEMDA_DATA_DIR = path.join(cwd, '.memda-data');
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({
    name: 'ladder-once-fixture', version: '1.0.0', scripts: { test: 'true' },
  }, null, 2));
  // Distinct note files per read turn: reading the SAME target repeatedly
  // trips an unrelated duplicate-call guard elsewhere in the loop (a real
  // backoff wait, not this test's concern) — varying the target keeps every
  // turn a genuinely distinct, forward-making step.
  for (let i = 0; i < 5; i += 1) fs.writeFileSync(path.join(cwd, `note-${i}.txt`), `note ${i}\n`);
  const targetFile = path.join(cwd, 'a.js');

  // 5 turns of pure narration/read (no edit, no verification tool) followed
  // by 1 edit turn and a final answer — 7 provider round-trips total. Turn
  // count is deliberately > 1 so a per-turn resolution would show up as
  // count > 1; the ladder must resolve only once, at finalization.
  const scripts = [];
  for (let i = 0; i < 5; i += 1) {
    scripts.push([
      { type: 'text_delta', data: { text: `Looking around, step ${i}. ` } },
      { type: 'tool_call', data: { id: `r${i}`, name: 'read_file', input: { file_path: path.join(cwd, `note-${i}.txt`) } } },
      { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake' } },
    ]);
  }
  scripts.push([
    { type: 'text_delta', data: { text: 'Applying the fix now. ' } },
    { type: 'tool_call', data: { id: 'edit1', name: 'write_file', input: { file_path: targetFile, content: 'console.log(1)\n' } } },
    { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake' } },
  ]);
  scripts.push([
    { type: 'text_delta', data: { text: 'Done: a.js updated.' } },
    { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake' } },
  ]);

  let calls = 0;
  const provider = {
    type: 'fake',
    chatStream() {
      const script = scripts[Math.min(calls, scripts.length - 1)];
      calls += 1;
      return (async function* () { for (const evt of script) yield evt; })();
    },
  };
  try {
    const result = await orchestrator.runAgentLoop('Look around, then fix a.js.', {
      cwd,
      provider,
      model: 'fake-1',
      mode: 'build',
      maxTurns: 10,
      interactive: true,
      permissionTimeoutMs: 0,
      headlessPolicy: 'allow',
      persistTranscript: false,
      // completionAudit stays ON (default) — the ledger it builds is
      // exactly what makes the ledger-credit path reach
      // resolveVerificationLadder at all; this test cares about HOW
      // MANY TIMES that resolution happens across many turns, not whether
      // the unrelated completion-audit gate itself passes.
    });
    void result;
    assert.ok(calls >= 6, `expected at least 6 provider round-trips (7 turns), got ${calls}`);
    assert.equal(state.count, 1, `resolveVerificationLadder must be called exactly once per run, was called ${state.count} time(s)`);
  } finally {
    process.env.MEMDA_DATA_DIR = oldDataDir;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('rendering the verification ladder into a prompt does not resolve it (no extra filesystem walk)', () => {
  const { renderVerificationLadder } = require('../coding-prompts');
  const ladderPath = require.resolve('../coding/verification-ladder');
  // Poison the ladder module so any attempt to CALL resolveVerificationLadder
  // during rendering throws — proving renderVerificationLadder only formats
  // an already-resolved object and never re-resolves it.
  delete require.cache[ladderPath];
  const ladderModule = require(ladderPath);
  const poisoned = () => { throw new Error('renderVerificationLadder must never call resolveVerificationLadder'); };
  ladderModule.resolveVerificationLadder = poisoned;
  try {
    const alreadyResolved = {
      rungs: [{ rung: 'R1', tier: 'inferred', command: 'npm run --silent test', cwd: '/tmp/proj', proves: null, expectedSeconds: null, knownFailures: null }],
      resolvedFrom: 'inferred',
      packageRoots: ['/tmp/proj'],
    };
    const text = renderVerificationLadder(alreadyResolved, 'npm run --silent test');
    assert.match(text, /npm run --silent test/);
  } finally {
    delete require.cache[ladderPath];
  }
});
