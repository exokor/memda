'use strict';

// finalizeRun's ledger-credit rule
// (coding/finalization-service.js's findLedgerVerification) is unreachable in
// production unless the orchestrator threads THIS run's real
// completionEvidenceLedger and a real InstructionService through to
// finalizeRun. Before the fix, coding-orchestrator.js:6384's finalizeRun call
// passed neither, so a run that had already executed the project's real test
// command inside this turn got ZERO credit for it: the gate independently
// re-derived verification via detectVerificationHooks(cwd, config), which
// (with config.verify explicitly disabled below) finds nothing and reports
// "no_verifier" — never crediting the ledger's own fresh, passing test_run.
//
// This test drives the real orchestrator (runAgentLoop -> finalizeRun),
// never calls finalizeRun directly, and distinguishes the two paths by the
// verification gate's REASON (not just "not a blocker" — both `no_verifier`
// and `verified_from_ledger` are non-blocking, so blocker status
// alone can't tell the fix apart from its absence):
//   - unwired (pre-fix):  verification.reason === 'no_verifier'
//   - wired   (post-fix): verification.reason === 'verified_from_ledger',
//                          crediting the exact ledger entry that ran the
//                          project's real `npm run --silent test`.
// config.verify:false forces the OLD (non-ledger) verification path to find
// nothing (detectVerificationHooks honors config.verify===false), while
// resolveVerificationLadder's inference used by findLedgerVerification
// does NOT consult config.verify at all — so this isolates the ledger path.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('a fresh passing ledger test_run matching a ladder command is credited through the real orchestrator', async () => {
  const orchestrator = require('../coding-orchestrator');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ledger-wiring-'));
  const oldDataDir = process.env.MEMDA_DATA_DIR;
  process.env.MEMDA_DATA_DIR = path.join(cwd, '.memda-data');
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({
    name: 'ledger-wiring-fixture',
    version: '1.0.0',
    scripts: { test: 'true' },
  }, null, 2));
  const targetFile = path.join(cwd, 'a.js');
  const calls = [];
  const scripts = [
    // Round 1: the edit.
    [
      { type: 'text_delta', data: { text: 'Applying the fix now. ' } },
      { type: 'tool_call', data: { id: 't1', name: 'write_file', input: { file_path: targetFile, content: 'console.log(1)\n' } } },
      { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake' } },
    ],
    // Round 2: the model runs the project's REAL test command itself.
    [
      { type: 'text_delta', data: { text: 'Running the project test suite. ' } },
      { type: 'tool_call', data: { id: 't2', name: 'run_shell', input: { command: 'npm run --silent test' } } },
      { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake' } },
    ],
    // Round 3: the completion report.
    [
      { type: 'text_delta', data: { text: 'Done: a.js updated and npm test passes.' } },
      { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake' } },
    ],
  ];
  const provider = {
    type: 'fake',
    chatStream(opts) {
      calls.push(opts);
      const script = scripts[Math.min(calls.length - 1, scripts.length - 1)];
      return (async function* () { for (const evt of script) yield evt; })();
    },
  };
  try {
    const result = await orchestrator.runAgentLoop('Fix a.js and run the test suite.', {
      cwd,
      provider,
      model: 'fake-1',
      mode: 'build',
      maxTurns: 6,
      interactive: true,
      permissionTimeoutMs: 0,
      headlessPolicy: 'allow',
      persistTranscript: false,
      verify: false, // disables the OLD independent-re-run path; the ledger path ignores this.
    });
    assert.equal(result.success, true);
    const verification = result.finalization?.verification || result.gates?.find((g) => g.name === 'verification');
    assert.ok(verification, 'expected a verification gate on the finalization result');
    assert.equal(verification.pass, true, 'verification gate must not be a blocker');
    assert.equal(
      verification.reason,
      'verified_from_ledger',
      `expected credit for the ledger's own fresh test_run, got reason=${verification.reason}`,
    );
    assert.match(String(verification.detail || ''), /npm run --silent test/);
  } finally {
    process.env.MEMDA_DATA_DIR = oldDataDir;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
