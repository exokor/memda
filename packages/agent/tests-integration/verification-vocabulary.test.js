'use strict';

// Acceptance criteria. This suite covers:
//   No code path writes AGENTS.md without an explicit user action.
//   No string 'verification_unavailable' remains in
//           coding-orchestrator.js or coding/finalization-service.js.
//   The honest footnote names the rung reached, and never contains
//           "stopped before finishing".

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const ORCH_PATH = path.resolve(__dirname, '..', 'coding-orchestrator.js');
const FIN_PATH = path.resolve(__dirname, '..', 'coding', 'finalization-service.js');
// The legacy completion/finalization closure (including the offer call
// below) was moved out of coding-orchestrator.js verbatim into this module —
// that invariant still holds, just not textually in ORCH_PATH anymore.
const FINALIZE_PHASE_PATH = path.resolve(__dirname, '..', 'coding', 'loop', 'finalize-legacy-exchange.js');

// --- grep-assert -----------------------------------------------------
test('no `verification_unavailable` string remains in coding-orchestrator.js or finalization-service.js', () => {
  for (const file of [ORCH_PATH, FIN_PATH]) {
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(
      text.includes('verification_unavailable'),
      false,
      `${file} must not contain the retired 'verification_unavailable' string`,
    );
  }
});

// --- grep-assert across the whole repo --------------------------------
test('no code path writes AGENTS.md outside an explicit user action', () => {
  // coding/agents-md-writer.js is the ONLY module that ever writes
  // AGENTS.md, and a sibling test (tests/agents-md-writer.test.js, "nothing
  // outside this test requires agents-md-writer") already pins that
  // nothing requires it. This test adds an independent, direct check: no
  // fs write call anywhere in the repo names AGENTS.md as its target,
  // outside that writer module and its own tests.
  // Search only Git-tracked JavaScript. Recursive grep over `.` traverses the
  // ignored worktree and dependency copies before the old post-filter sees
  // them; on this checkout it exceeded the integration file's 300 s limit.
  const search = spawnSync('git', ['grep', '-n', '-E', 'AGENTS\\.md', '--', '*.js'], {
    cwd: REPO_ROOT,
    env: sanitizedGitEnv(),
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  });
  assert.ok(search.status === 0 || search.status === 1,
    `git grep failed: ${search.stderr || search.error || search.status}`);
  const hits = search.stdout
    .split('\n')
    .filter(Boolean)
    .filter((line) => !/[\\/]coding[\\/]agents-md-writer\.js:/.test(line))
    // Test fixtures legitimately seed/assert AGENTS.md content on disk —
    // this check is about PRODUCTION code paths, not test setup. The test tiering
    // split tests/ into same-depth siblings tests-integration/ and tests-e2e/.
    .filter((line) => !/(?:^|[\\/])tests(?:-integration|-e2e)?[\\/]/.test(line))
    .filter((line) => /writeFile|createWriteStream|appendFile/.test(line));
  assert.deepEqual(hits, [], `Unexpected AGENTS.md write site(s):\n${hits.join('\n')}`);

  // coding-orchestrator.js's own offer path must call the
  // read-only candidate DERIVER, never the writer. The call itself now lives
  // in the extracted finalize-legacy-exchange.js phase module,
  // so both files are checked together.
  const orchText = fs.readFileSync(ORCH_PATH, 'utf8');
  const finalizePhaseText = fs.readFileSync(FINALIZE_PHASE_PATH, 'utf8');
  assert.equal(orchText.includes('agents-md-writer'), false, 'coding-orchestrator.js must never require the AGENTS.md writer');
  assert.equal(finalizePhaseText.includes('agents-md-writer'), false, 'coding/loop/finalize-legacy-exchange.js must never require the AGENTS.md writer');
  assert.ok(
    orchText.includes('deriveAgentsMdBootstrapCandidates') || finalizePhaseText.includes('deriveAgentsMdBootstrapCandidates'),
    'coding-orchestrator.js (or its extracted finalize-legacy-exchange.js phase) should surface the offer via the read-only deriver',
  );
});

// --- The honest footnote -----------------------------------------------
test('the honest footnote names the rung reached and omits "stopped before finishing"', async () => {
  const orchestrator = require('../coding-orchestrator');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-footnote-'));
  const oldDataDir = process.env.MEMDA_DATA_DIR;
  process.env.MEMDA_DATA_DIR = path.join(cwd, '.memda-data');
  const targetFile = path.join(cwd, 'a.js');
  // Deliberately NO package.json / verify hook / ledger test_run — the run
  // edits a file and hands back with no verification available at all.
  const scripts = [
    [
      { type: 'text_delta', data: { text: 'Applying the fix. ' } },
      { type: 'tool_call', data: { id: 't1', name: 'write_file', input: { file_path: targetFile, content: 'console.log(1)\n' } } },
      { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake' } },
    ],
    [
      { type: 'text_delta', data: { text: 'Done: a.js updated.' } },
      { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake' } },
    ],
  ];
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
    const result = await orchestrator.runAgentLoop('Fix a.js.', {
      cwd,
      provider,
      model: 'fake-1',
      mode: 'build',
      maxTurns: 6,
      interactive: true,
      permissionTimeoutMs: 0,
      headlessPolicy: 'allow',
      persistTranscript: false,
      verify: false,
      // Isolate the verification footnote from the (unrelated)
      // completion-audit gate, which would otherwise also block this
      // minimal fixture on its own "unproven requirement" grounds and
      // legitimately add its own, different stopped-early notice.
      completionAudit: false,
    });
    assert.equal(result.success, true);
    assert.match(result.output, /rung/i, 'footnote must name the rung reached');
    assert.doesNotMatch(result.output, /stopped before finishing/i, 'honest footnote must not read like a stopped-early notice');
  } finally {
    process.env.MEMDA_DATA_DIR = oldDataDir;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
