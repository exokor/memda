'use strict';

// Review remediation. A code review rejected this branch's original
// evidence-precedence design as two independent false-success paths:
//   (1) coding-orchestrator.js's `verifiedEvidenceCount` counted ALL green
//       authoritative `test_run` ledger entries with no freshness check — a
//       test that passed on turn 2 kept "affirming" a run through 6 more
//       turns of edits.
//   (2) completion-audit.js's `isEvidenceStale` returned "not stale" for any
//       entry with an empty `files` list, so a fileless `run_shell npm test`
//       entry was treated as never stale.
// Composed together, a stale green test could blanket-rescue every unproven
// requirement in finalization-service.js — including a live unfinished todo
// (see the todo-blocking pin in coding-finalization-service.test.js and main's own
// goal-completion-authority.test.js source-shape guard).
//
// main independently converged on the same conclusion and deleted the
// blanket-override apparatus (deterministicEvidenceAffirms,
// reconcileAuditWithVerification) from finalization-service.js entirely —
// this suite (which used to pin that apparatus)
// is replaced by the negative tests below, which pin the ONE
// narrow, principled replacement instead: revision-bound, requirement-scoped
// evidence freshness inside completion-audit.js's EvidenceLedger and
// auditCompletion — never a finalization-level blanket rescue.
//   A live unfinished todo ALWAYS blocks completion; no evidence
//        overrides it (pinned in coding-finalization-service.test.js, not
//        here — there is no evidence path here that could even reach a
//        todo-derived requirement, see auditCompletion's fromTodo branch).
//   Evidence is valid only for the workspace revision it observed. A
//        later successful edit invalidates workspace-scoped (fileless)
//        test/build-run evidence; file-scoped evidence is invalidated by a
//        later edit to those specific files.
//   Evidence closes only the requirement it matches — never a blanket
//        rescue (auditCompletion's per-requirement entriesForRequirement
//        matching, unchanged here — only its staleness check changed).

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  EvidenceLedger,
  auditCompletion,
  isEvidenceFresh,
  isEvidenceStale,
  summarizeCoverage,
} = require('../coding/completion-audit');
const { buildCompletionAuditGate } = require('../coding/finalization-service');

async function withEnv(name, value, fn) {
  const prev = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env[name];
    else process.env[name] = prev;
  }
}

const GREEN_TEST_RESULT = { ok: true, result: { exitCode: 0 } };
const GREEN_EDIT_RESULT = { ok: true, result: { file_path: 'server.js' } };

function requirementFor(text) {
  return { id: 'req-1', text, status: 'open', evidenceRefs: [] };
}

// --- Green test at revision R, then a successful edit (R+1) --------

test('a green test recorded BEFORE a later successful edit cannot close the requirement it matches', () => {
  const ledger = new EvidenceLedger({ now: () => '2024-01-01T00:00:00.000Z' });
  ledger.recordTool({ name: 'run_shell', input: { command: 'npm test' } }, GREEN_TEST_RESULT);
  ledger.recordTool({ name: 'edit_file', input: { file_path: 'server.js' } }, GREEN_EDIT_RESULT);

  const requirement = requirementFor('Confirm npm test still passes');
  const result = auditCompletion([requirement], ledger, { finalAnswer: 'Done.' });
  assert.equal(result.ok, false, 'the stale pre-edit test must not close the requirement');
  assert.equal(result.unproven[0]?.requirement.id, 'req-1');
});

// --- Edit first, then a green test at the current revision ---------

test('a green test recorded AFTER the last successful edit closes the requirement it matches (flag on)', () => {
  const ledger = new EvidenceLedger({ now: () => '2024-01-01T00:00:00.000Z' });
  ledger.recordTool({ name: 'edit_file', input: { file_path: 'server.js' } }, GREEN_EDIT_RESULT);
  ledger.recordTool({ name: 'run_shell', input: { command: 'npm test' } }, GREEN_TEST_RESULT);

  const requirement = requirementFor('Confirm npm test still passes');
  const result = auditCompletion([requirement], ledger, { finalAnswer: 'Done.' });
  assert.equal(result.ok, true, 'a fresh green test recorded after the last edit must close the matching requirement');
  assert.equal(result.met[0]?.requirement.id, 'req-1');
});

test('flag off: MEMDA_EVIDENCE_PRECEDENCE=0 restores the LEGACY hole — the stale pre-edit test closes the requirement again', () => {
  withEnv('MEMDA_EVIDENCE_PRECEDENCE', '0', () => {
    // Same scenario as the first case (green test, THEN a successful edit). The flag is
    // a rollout escape hatch: off must land on the exact behaviour that
    // shipped before the change (fileless == never stale), never on a third,
    // stricter mode that has run nowhere. This doubles as the proof that the
    // defect is genuinely flag-gated — the defect must re-reproduce here.
    const ledger = new EvidenceLedger({ now: () => '2024-01-01T00:00:00.000Z' });
    ledger.recordTool({ name: 'run_shell', input: { command: 'npm test' } }, GREEN_TEST_RESULT);
    ledger.recordTool({ name: 'edit_file', input: { file_path: 'server.js' } }, GREEN_EDIT_RESULT);

    const requirement = requirementFor('Confirm npm test still passes');
    const result = auditCompletion([requirement], ledger, { finalAnswer: 'Done.' });
    assert.equal(result.ok, true, 'flag off must reproduce the legacy verdict (the known stale-test hole), proving the fix is flag-gated');
  });
});

// --- Fileless green run_shell test, then ANY successful edit -------

test('a fileless green run_shell test entry goes stale the instant ANY successful edit lands', () => {
  const ledger = new EvidenceLedger({ now: () => '2024-01-01T00:00:00.000Z' });
  const testEntry = ledger.recordTool({ name: 'run_shell', input: { command: 'npm test' } }, GREEN_TEST_RESULT);
  assert.equal(isEvidenceFresh(testEntry, ledger), true, 'sanity: fresh immediately after recording, before any edit');

  // The edit does not even need to touch a file this requirement names —
  // a fileless (workspace-scoped) entry is invalidated by ANY
  // later successful edit, unlike file-scoped evidence which is only
  // invalidated by edits to its OWN named files.
  ledger.recordTool({ name: 'edit_file', input: { file_path: 'unrelated.js' } }, { ok: true, result: { file_path: 'unrelated.js' } });
  assert.equal(isEvidenceFresh(testEntry, ledger), false, 'any later successful edit must invalidate the fileless test entry');
  assert.equal(isEvidenceStale(testEntry, ledger), true);

  const requirement = requirementFor('Confirm npm test still passes');
  const result = auditCompletion([requirement], ledger, { finalAnswer: 'Done.' });
  assert.equal(result.ok, false, 'the now-stale test entry must not close the requirement');
});

// --- Fresh green test + a live unfinished todo — todo still blocks -

test('a fresh green test cannot rescue a live unfinished todo', () => {
  const ledger = new EvidenceLedger({ now: () => '2024-01-01T00:00:00.000Z' });
  ledger.recordTool({ name: 'edit_file', input: { file_path: 'server.js' } }, GREEN_EDIT_RESULT);
  ledger.recordTool({ name: 'run_shell', input: { command: 'npm test' } }, GREEN_TEST_RESULT);

  const todos = [{ id: 'todo-1', status: 'in_progress', content: 'finish the migration' }];
  const result = auditCompletion([], ledger, { finalAnswer: 'Done for now.', todos });
  assert.equal(result.ok, false, 'a live unfinished todo must still block even with fresh, matching test evidence elsewhere in the ledger');
  assert.ok(result.unproven.some((item) => item.requirement.fromTodo === true), 'the todo-derived requirement must be the one still unproven');
});

// --- Regression guards: freshness rules unrelated to this change are unchanged -

test('REGRESSION: a fileless entry of a kind other than test_run/build_run is unaffected (out of scope)', () => {
  const ledger = new EvidenceLedger({ now: () => '2024-01-01T00:00:00.000Z' });
  const entry = ledger.recordTool({ name: 'check_url', input: { url: 'https://example.com' } }, { ok: true, result: { statusCode: 200 } });
  assert.equal(entry.kind, 'url_check');
  ledger.recordTool({ name: 'edit_file', input: { file_path: 'server.js' } }, GREEN_EDIT_RESULT);
  assert.equal(isEvidenceFresh(entry, ledger), true, 'non test_run/build_run fileless kinds keep the legacy never-stale reading');
});

test('REGRESSION: file-scoped freshness is unchanged — an edit to a DIFFERENT file does not stale a file-scoped test entry', () => {
  const ledger = new EvidenceLedger({ now: () => '2024-01-01T00:00:00.000Z' });
  const entry = ledger.recordTool(
    { name: 'run_shell', input: { command: 'npm test', file_path: 'server.js' } },
    GREEN_TEST_RESULT,
  );
  assert.deepEqual(entry.files, ['server.js']);
  ledger.recordTool({ name: 'edit_file', input: { file_path: 'other.js' } }, { ok: true, result: { file_path: 'other.js' } });
  assert.equal(isEvidenceFresh(entry, ledger), true, 'a file-scoped entry is only invalidated by an edit to ITS OWN named files');
});

// ─── Requirement-scoped read/inventory (review remediation) ─────
//
// What remained of the review after the code deleted the blanket
// rescues: PROVE that read/inventory evidence closes only the requirement it
// matches — a read, inventory, build, or test must never rescue an unrelated
// requirement, and ambiguous matching must fail CLOSED (the requirement
// stays unproven with a concise reason, never a broadened "whole request"
// match). The cases below exercise exactly this against the CURRENT
// EvidenceLedger.entriesForRequirement / coverageVerdict / buildCompletion-
// AuditGate implementation, unmodified by this suite — all four pass against
// the code as it stood before this suite was written, which IS the proof:
// That rule was already load-bearing, just unpinned.

// --- A read of file A never closes a requirement about file B ------

test('a recordRead of file A cannot close a requirement asking about file B', () => {
  const ledger = new EvidenceLedger({ now: () => '2024-01-01T00:00:00.000Z' });
  ledger.recordRead('read_file', 'fileA.js');

  const requirement = requirementFor('Update fileB.js with the new retry config.');
  const result = auditCompletion([requirement], ledger, { finalAnswer: 'Done.' });
  assert.equal(result.ok, false, 'a read of an unrelated file must not close the requirement');
  assert.equal(result.unproven[0]?.requirement.id, 'req-1');
  assert.equal(result.unproven[0]?.why, 'no matching work or evidence was recorded');
});

test('a real read_file TOOL CALL against file A cannot close a requirement about file B', () => {
  const ledger = new EvidenceLedger({ now: () => '2024-01-01T00:00:00.000Z' });
  ledger.recordTool(
    { name: 'read_file', input: { file_path: 'fileA.js' }, ok: true },
    { file_path: 'fileA.js' },
  );

  const requirement = requirementFor('Update fileB.js with the new retry config.');
  const result = auditCompletion([requirement], ledger, { finalAnswer: 'Done.' });
  assert.equal(result.ok, false, 'a read_file tool call naming an unrelated file must not close the requirement');
  assert.equal(result.unproven[0]?.requirement.id, 'req-1');
});

// --- An inventory that proves 9 of 10 requested items -------------

test('an inventory proving 9 of 10 requested items reports exactly the one missing item', () => {
  const ledger = new EvidenceLedger({ now: () => '2024-01-01T00:00:00.000Z' });
  const items = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet'];
  ledger.recordInventory('report.csv', items);
  for (const item of items.slice(0, 9)) ledger.recordRead('read_row', item); // every item except 'juliet'

  const requirement = {
    id: 'req-coverage',
    text: 'Read all 10 items in report.csv.',
    status: 'open',
    evidenceRefs: [],
    kind: 'coverage',
    set: { name: 'items', quantifier: 'N', size: 10 },
  };
  const result = auditCompletion([requirement], ledger, { finalAnswer: '' });
  assert.equal(result.ok, false, 'a genuine coverage gap must leave the audit unproven');
  const entry = result.unproven.find((item) => item.requirement.id === 'req-coverage');
  assert.ok(entry, 'the coverage requirement must appear in unproven');
  assert.equal(entry.verdict, 'not_done');
  assert.deepEqual(entry.missing, ['juliet'], 'exactly and only the unread item must be named as missing');
  assert.ok(entry.why.includes('juliet'), 'the why text must name the missing item');

  // summarizeCoverage's `covered` counter only totals fully-met coverage
  // requirements (verdict 'met') — a partial gap (verdict 'not_done') is
  // reported purely through `missing`, by design (see summarizeCoverage in
  // completion-audit.js). The load-bearing assertion for this change is that the
  // gap surfaces AND names exactly the missing item, not a partial count.
  const summary = summarizeCoverage(result);
  assert.deepEqual(summary.missing, ['juliet'], 'summarizeCoverage must name exactly the missing item');
  assert.equal(summary.coverageReqs, 1);
});

// --- Evidence matching exactly one of two requirements -------------

test('evidence matching exactly one of two requirements moves only that one to met', () => {
  const ledger = new EvidenceLedger({ now: () => '2024-01-01T00:00:00.000Z' });
  ledger.recordTool({ name: 'run_shell', input: { command: 'npm test -- login flow' } }, GREEN_TEST_RESULT);

  const reqLogin = { id: 'req-login', text: 'Verify the login flow works end to end.', status: 'open', evidenceRefs: [] };
  const reqMarketing = { id: 'req-marketing', text: 'Update the marketing homepage banner copy.', status: 'open', evidenceRefs: [] };
  const result = auditCompletion([reqLogin, reqMarketing], ledger, { finalAnswer: 'Done.' });

  const metIds = result.met.map((item) => item.requirement.id);
  const unprovenIds = result.unproven.map((item) => item.requirement.id);
  assert.ok(metIds.includes('req-login'), 'the requirement the evidence actually matches must be met');
  assert.ok(!metIds.includes('req-marketing'), 'the same evidence must not close an unrelated requirement');
  assert.ok(unprovenIds.includes('req-marketing'), 'the unrelated requirement must stay unproven');
  assert.ok(!unprovenIds.includes('req-login'));
});

// --- No verifier configured + no matching ledger evidence ----------

test('no configured verifier and no matching evidence never yields an affirmative pass that names evidence', () => {
  const ledger = new EvidenceLedger({ now: () => '2024-01-01T00:00:00.000Z' });
  const requirement = requirementFor('Confirm the payments webhook handles retries.');
  const auditResult = auditCompletion([requirement], ledger, { finalAnswer: 'Done.' });
  assert.equal(auditResult.ok, false, 'sanity: no evidence at all was recorded for this requirement');

  const verificationGate = { name: 'verification', pass: true, notApplicable: true, evidence: null, detail: 'not-applicable' };

  const gateNoOwnership = buildCompletionAuditGate(auditResult, verificationGate, {
    ownsTrackedSourceChanges: false,
    readEvidenceCount: 0,
  });
  assert.equal(gateNoOwnership.pass, true);
  assert.equal(
    gateNoOwnership.notApplicable,
    true,
    'with no verifier configured, no owned changes, and no read evidence, the gate must be notApplicable at most — never an affirmative pass that names evidence'
  );
  assert.equal(gateNoOwnership.detail, 'no adjudication capability');

  // ownsTrackedSourceChanges:true removes the noAdjudicationCapability door
  // entirely — an unproven requirement over tracked source changes must be a
  // genuine block, not amnestied just because no verifier was configured.
  const gateOwned = buildCompletionAuditGate(auditResult, verificationGate, {
    ownsTrackedSourceChanges: true,
    readEvidenceCount: 0,
  });
  assert.equal(gateOwned.pass, false, 'owning tracked source changes with unproven requirements must be a genuine block');
  assert.equal(gateOwned.notApplicable, undefined);
});
