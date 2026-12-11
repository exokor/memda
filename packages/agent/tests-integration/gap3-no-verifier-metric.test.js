'use strict';

// GAP 3: coding/goal/goal-controller.js:1085-1089 emits
// `code_changes_no_verifier` when a goal-driven run changes code-ish
// artifacts (source_code/test_code/config) but no safe verifier exists for
// them. The non-goal finalization path in coding-orchestrator.js reaches
// the exact same outcome (verificationGate.unverified === true, reason
// 'no_verifier') but never emitted the metric — a case skipped by two earlier changes
// in a row. This test proves the mirrored emission fires, using the same
// "no package.json / no verify hook / edits a real file" fixture as
// tests-integration/verification-vocabulary.test.js's coverage (which already proves
// the run reaches reason:'no_verifier' through the real orchestrator).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('coding-orchestrator finalization emits code_changes_no_verifier when code changed but no verifier exists', async () => {
  const lifecycleTelemetryModule = require('../coding/lifecycle-telemetry');
  const originalGet = lifecycleTelemetryModule.getCodingLifecycleTelemetry;
  const metrics = [];
  lifecycleTelemetryModule.getCodingLifecycleTelemetry = () => ({
    emit() { return true; },
    increment(name, value, labels) { metrics.push({ name, value, labels }); return true; },
  });

  const orchestrator = require('../coding-orchestrator');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-gap3-no-verifier-'));
  const oldDataDir = process.env.MEMDA_DATA_DIR;
  process.env.MEMDA_DATA_DIR = path.join(cwd, '.memda-data');
  const targetFile = path.join(cwd, 'a.js');
  // Deliberately NO package.json / verify hook / ledger test_run — the run
  // edits a real source file and hands back with no verification available.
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
      completionAudit: false,
    });
    assert.equal(result.success, true);
    const hits = metrics.filter((m) => m.name === 'code_changes_no_verifier');
    assert.equal(hits.length, 1, `expected exactly one code_changes_no_verifier metric, got: ${JSON.stringify(metrics)}`);
    assert.equal(hits[0].value, 1);
    assert.equal(hits[0].labels.artifactClass, 'source_code');
  } finally {
    lifecycleTelemetryModule.getCodingLifecycleTelemetry = originalGet;
    process.env.MEMDA_DATA_DIR = oldDataDir;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
