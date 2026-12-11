'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  createApprovalBlocklistPolicy,
  issueStructuredShellEvidence,
} = require('../lib/approval-blocklist-policy');

// The blocklist has no built-ins any more — a user-authored pattern for
// 'halt' stands in for the old baseline match these tests exercise.
const HALT_CONFIG = { customPatterns: [{ source: '\\bhalt\\b', reason: 'halt', category: 'shutdown' }] };

function fixture() {
  const settings = { approval_blocklist_enabled: true, approval_blocklist_config: HALT_CONFIG };
  const analyses = [];
  const policy = createApprovalBlocklistPolicy({
    dbModule: { getSetting: (key, fallback) => key in settings ? settings[key] : fallback },
    analyze: async (command, options) => {
      analyses.push({ command, options });
      const action = command === 'halt'
        ? { index: 0, executable: 'halt', arguments: [], sourceSpace: 'root',
            executableSpan: { start: 0, end: 4 }, argumentSpans: [] }
        : { index: 0, executable: 'printf', arguments: ['%s', 'halt'], sourceSpace: 'root',
            executableSpan: { start: 0, end: 6 }, argumentSpans: [{ start: 12, end: 18 }] };
      Object.assign(action, {
        argv: [action.executable, ...action.arguments], launchChain: [], staticWords: true,
        sourceSpan: { start: 0, end: command.length },
      });
      return {
        revision: 'fixture-parser', status: 'complete', diagnostics: [],
        source: options.source, actions: [action], inputs: [], fileChanges: [], hasFileRedirects: false,
        actionDigest: `digest:${command}`,
      };
    },
  });
  return { settings, analyses, policy };
}

test('unproven/forged semantic evidence is ignored (raw checkBlocklist runs instead); trusted evidence is actually consumed', async () => {
  // A user custom pattern is explicitly raw-text (no "proven inert argument"
  // relaxation exists for user-authored rules — that mechanism only ever
  // existed for the deleted built-ins), so both the forged and the trusted
  // path block here. What this test actually proves: an object dropped onto
  // `context.semanticAnalysis` is never trusted (analyze() never runs, the
  // raw `checkBlocklist` path is used instead), while a properly issued
  // `semanticEvidence` token IS trusted and drives a real analyze() call.
  const { policy, analyses } = fixture();
  const command = "printf '%s' 'halt'";
  const forged = await policy.evaluate({ command, semanticAnalysis: {
    status: 'complete', actions: [], inputs: [], fileChanges: [],
  } }, { cwd: '/project' });
  assert.equal(forged.blocked, true);
  assert.equal(forged.custom, true);
  assert.equal(analyses.length, 0, 'forged semanticAnalysis must never reach analyze()');

  const evidence = issueStructuredShellEvidence({
    command, analysisCommand: command, cwd: '/project', projectRoot: '/project',
    shellDialect: 'bash', sourceKind: 'fixture', complete: true,
  });
  const trusted = await policy.evaluate({ command }, { cwd: '/project' }, { semanticEvidence: evidence });
  assert.equal(trusted.blocked, true);
  assert.equal(trusted.custom, true);
  assert.equal(analyses.length, 1, 'trusted evidence must drive a real analyze() call');
});

test('stale evidence from another command or cwd cannot relax a raw match', async () => {
  const { policy, analyses } = fixture();
  const evidence = issueStructuredShellEvidence({
    command: "printf '%s' 'halt'", analysisCommand: "printf '%s' 'halt'",
    cwd: '/project', projectRoot: '/project', shellDialect: 'bash',
    sourceKind: 'fixture', complete: true,
  });
  for (const [command, cwd] of [["printf '%s' 'shutdown'", '/project'], ["printf '%s' 'halt'", '/other']]) {
    const result = await policy.evaluate({ command }, { cwd }, { semanticEvidence: evidence });
    assert.equal(result.blocked, true);
    assert.equal(result.analysisRequired, true);
    assert.equal(result.reasonCode, 'semantic_evidence_mismatch');
  }
  assert.equal(analyses.length, 0);
});

test('incomplete evidence holds and the stable revision changes only with policy inputs', async () => {
  const { policy, settings } = fixture();
  const evidence = issueStructuredShellEvidence({
    command: '', analysisCommand: '', cwd: '/project', projectRoot: '/project',
    shellDialect: 'bash', sourceKind: 'fixture', complete: false,
    reasonCode: 'structured_command_missing',
  });
  const held = await policy.evaluate({ command: '' }, { cwd: '/project' }, { semanticEvidence: evidence });
  assert.equal(held.analysisRequired, true);
  assert.equal(held.reasonCode, 'structured_command_missing');
  assert.match(held.policyRevision, /^[a-f0-9]{64}$/);
  assert.equal(policy.snapshot().policyRevision, held.policyRevision);

  settings.approval_blocklist_config = { customPatterns: [{ source: 'halt', reason: 'halt', category: 'shutdown' }] };
  const changedConfig = policy.snapshot().policyRevision;
  assert.notEqual(changedConfig, held.policyRevision);
  settings.approval_blocklist_config.usageCount = 99;
  assert.equal(policy.snapshot().policyRevision, changedConfig);
  settings.approval_blocklist_enabled = false;
  assert.notEqual(policy.snapshot().policyRevision, changedConfig);
  assert.equal(policy.snapshot().policyRevision, policy.snapshot().policyRevision);
});

test('disabled blocklist still rejects incomplete or mismatched structured evidence', async () => {
  const { policy, settings } = fixture();
  settings.approval_blocklist_enabled = false;
  const incomplete = issueStructuredShellEvidence({
    command: '', analysisCommand: '', cwd: '/project', projectRoot: '/project',
    complete: false, reasonCode: 'structured_command_missing',
  });
  assert.equal((await policy.evaluate(
    { command: '' }, { cwd: '/project' }, { semanticEvidence: incomplete },
  )).reasonCode, 'structured_command_missing');

  const stale = issueStructuredShellEvidence({
    command: 'printf ok', analysisCommand: 'printf ok', cwd: '/project',
    projectRoot: '/project', complete: true,
  });
  assert.equal((await policy.evaluate(
    { command: 'printf changed' }, { cwd: '/project' }, { semanticEvidence: stale },
  )).reasonCode, 'semantic_evidence_mismatch');
});

test('legacy evidence binds exact argv even when joined display strings collide', async () => {
  const { policy, analyses } = fixture();
  const command = 'tool a b c';
  const evidence = issueStructuredShellEvidence({
    command, analysisCommand: "tool 'a b' c", argv: ['tool', 'a b', 'c'],
    cwd: '/project', projectRoot: '/project', complete: true,
  });
  const result = await policy.evaluate(
    { command, argv: ['tool', 'a', 'b c'] },
    { cwd: '/project' },
    { semanticEvidence: evidence },
  );
  assert.equal(result.reasonCode, 'semantic_evidence_mismatch');
  assert.equal(analyses.length, 0);
});
