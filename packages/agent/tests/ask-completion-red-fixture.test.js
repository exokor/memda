'use strict';

// Red fixture harness.
//
// This file pins TODAY'S BROKEN behavior against a fully synthetic fixture
// (ask-completion-red-sample.json): a read-only reconciliation turn over two
// invented spreadsheets where the final answer claims both were read in full
// while one decisive tab was never read. Each assertion below is
// EXPECTED-BROKEN and is labeled with the change that will flip it to a
// green, behavioral assertion. If any of these assertions start failing
// before the change that flips it green lands, that is a signal the underlying behavior already
// changed out from under this fixture — do not "fix" the assertion without
// understanding why.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { extractRequirements, auditCompletion, EvidenceLedger } = require('../coding/completion-audit');
const { finalizeRun } = require('../coding/finalization-service');
const { buildMemdaSuccessTerminalData } = require('@memda/ctm/lib/memda-turn-terminal');

const FIXTURE_PATH = path.join(__dirname, 'fixtures', 'ask-completion-red-sample.json');
const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));

const ORCHESTRATOR_SRC_PATH = path.join(__dirname, '..', 'coding-orchestrator.js');
const orchestratorSrc = fs.readFileSync(ORCHESTRATOR_SRC_PATH, 'utf8');

// ─── PII scan proof ───────────────────────────────────────────────────────

test('fixture contains no PII', () => {
  const serialized = fs.readFileSync(FIXTURE_PATH, 'utf8');

  assert.doesNotMatch(serialized, /@/, 'fixture must not contain an email address (@)');
  assert.doesNotMatch(serialized, /\$\s?\d/, 'fixture must not contain a dollar figure');
  assert.doesNotMatch(
    serialized,
    /FAKEKEYSHEET1|FAKEKEYSHEET2/,
    'fixture must not contain a spreadsheet id fragment'
  );

  const bannedNameFragments = [
    'jordan', 'abbott', 'chen', 'patel', 'rivera', 'bennett', 'okafor', 'lindqvist',
    'haddad', 'nakamura', 'moreau', 'silva', 'kowalski', 'ferreira', 'tanaka',
    'novak', 'reyes', 'banerjee', 'svensson', 'dubois', 'lindgren', 'example',
  ];
  const lower = serialized.toLowerCase();
  for (const fragment of bannedNameFragments) {
    assert.ok(
      !lower.includes(fragment),
      `fixture must not contain banned name fragment "${fragment}"`
    );
  }
});

// ─── Fixture shape sanity (not itself a red assertion, just guards the
// other tests against a malformed fixture silently passing for the wrong
// reason) ───────────────────────────────────────────────────────────────

test('fixture readSet ground truth matches the replayed incident', () => {
  assert.equal(fixture.inventories.find((i) => i.source === 'LIST_A').items.length, 12);
  assert.equal(fixture.inventories.find((i) => i.source === 'LIST_B').items.length, 6);
  assert.deepEqual(fixture.readSet.LIST_B.neverRead, ['TAB_B2']);
  assert.match(fixture.finalAnswer, /all 12 tabs/);
  assert.match(fixture.finalAnswer, /all 6 tabs/);
});

// ─── Flipped green by the quantifier-aware extraction ─────────────────────────────────────
// Before the change, extractRequirements() only ever produced plain-text
// sentence/bullet requirements — nothing in the shape could model "read all
// N tabs of a named inventory" as a checkable set/enumeration, so the false
// "all 12 tabs ... all 6 tabs" claim in fixture.finalAnswer had no
// requirement object that could ever catch it. The change adds quantifier/
// enumeration-aware requirement extraction: a requirement whose
// text contains a quantifier ("all", "both", "every", "each", or an explicit
// "N tabs/files/...") now carries `kind:'coverage'` and a `set` describing
// the enumerated noun phrase. This is a behavioral assertion, not just a
// shape check — it drives the real fixture prompt through the real
// extractor.
test('extractRequirements yields a coverage-kind requirement for the fixture prompt', () => {
  const requirements = extractRequirements(fixture.prompt);

  assert.equal(
    requirements.length,
    3,
    'requirement count from fixture.prompt changed — re-verify the extraction shape assumption below'
  );

  const coverageReqs = requirements.filter((req) => req.kind === 'coverage');
  assert.equal(
    coverageReqs.length,
    1,
    'the "all tables in this spreadsheet" clause must yield exactly one coverage-kind requirement'
  );
  const [coverageReq] = coverageReqs;
  assert.equal(coverageReq.set.quantifier, 'all', 'the requirement must record the "all" quantifier it was extracted from');
  assert.equal(typeof coverageReq.set.name, 'string');
  assert.ok(coverageReq.set.name.length > 0, 'the coverage requirement must carry the enumerated noun phrase');
  assert.equal(coverageReq.set.size, null, 'set.size stays null until a later pass resolves it from an observed inventory');
});

// ─── Flipped green by the unconditional audit ─────────────────────────────────────
// Removed both early-return guards: `auditFinalEditedAnswer` now always
// produces a verdict object (never a silent `return null`) whenever the
// completion audit is enabled, even for a read-only, no-todo hand-back —
// exactly this incident's shape. "Nothing to check" is now expressed as
// `applicable:false` *inside* the verdict via `auditCompletion`, not as an
// early-return null. This is a behavioral assertion driven through the real
// `auditCompletion`/`EvidenceLedger` seam (the same seam
// `auditFinalEditedAnswer` calls), plus a source-shape corroboration that
// both guard lines are gone.
test('a read-only, no-todo turn now yields a non-null verdict with applicable set', () => {
  // Behavioral: driving the audit path for a no-edit, no-todo turn (no
  // prompt-derived requirements, no todos — the exact incident shape) must
  // produce a non-null verdict object with an explicit `applicable` field,
  // never a silent `return null`.
  const emptyRequirements = [];
  const verdict = auditCompletion(emptyRequirements, new EvidenceLedger(), {
    finalAnswer: 'A read-only, tool-free hand-back with no edits and no todos.',
    todos: [],
  });
  assert.ok(verdict, 'the audit must return a verdict object, never null, for a read-only no-todo turn');
  assert.equal(
    verdict.applicable,
    false,
    'with no prompt-derived requirements and no todos, "nothing to check" must be ' +
    'expressed as applicable:false inside the verdict, not as an early-return null'
  );
  assert.equal(verdict.ok, true, 'sanity: applicable:false must not itself count as a failed audit');

  // Source-shape corroboration: both early-return guards that used to skip
  // the audit entirely are gone from auditFinalEditedAnswer.
  assert.doesNotMatch(
    orchestratorSrc,
    /if \(!hadEdit && !unfinishedTodos\) return null;/,
    'this early-return guard must be removed — the audit must run unconditionally ' +
    '(subject only to the three enable flags)'
  );
  assert.doesNotMatch(
    orchestratorSrc,
    /if \(!completionRequirements\.length && !unfinishedTodos\) return null;/,
    'this early-return guard must be removed — "nothing to check" is now applicable:false, ' +
    'not a skip'
  );
});

// ─── Flipped green by read evidence as an adjudication source ──────────────────────────────────────
// Before the change, finalization-service.js's buildCompletionAuditGate() granted a
// "no adjudication capability" amnesty whenever verification is
// notApplicable AND the run owns no repository-tracked source changes —
// exactly this incident's shape (a read-only Q&A turn). That amnesty meant
// finalization never blocked on the false "all tabs read" claim even though a
// Requirement DID model it, because the gate applied before
// requirement content was even considered. The change adds read evidence
// as a THIRD source of adjudication capability — `readEvidence.length === 0`
// — so a read-only turn whose ledger actually holds reads now gets a real
// adjudicated verdict instead of blanket amnesty. This replays the fixture's
// real inventories + readSet ground truth into a real EvidenceLedger via the
// real recordInventory/recordRead API (same approach as the earlier test's
// buildLedgerFromFixture in coding-ask-coverage.test.js, inlined here since
// that helper isn't exported) — LIST_B's TAB_B2 was never read, so the
// coverage-kind requirement resolves to a genuine (non-unknown) gap.
test('a read-only turn with actual read evidence gets a real adjudicated verdict, not blanket amnesty', async () => {
  const requirements = extractRequirements(fixture.prompt);
  assert.ok(requirements.length > 0, 'sanity: fixture.prompt must still yield extractable requirements');
  assert.equal(requirements.filter((req) => req.kind === 'coverage').length, 1, 'sanity: exactly one coverage-kind requirement');

  const ledger = new EvidenceLedger();
  for (const inv of fixture.inventories) {
    const items = inv.items.map((raw) => String(raw).match(/^\S+/)[0]);
    ledger.recordInventory(inv.source, items);
  }
  for (const [source, sets] of Object.entries(fixture.readSet)) {
    for (const item of [...(sets.readFull || []), ...(sets.sampledOnly || [])]) {
      ledger.recordRead('run_shell', `${source}:${item}`);
    }
  }
  // Ground truth: LIST_B:TAB_B2 was never read (fixture.readSet.LIST_B.neverRead).
  const readEvidenceCount = ledger.entries.filter((e) => e.kind === 'read' || e.kind === 'inventory').length;
  assert.ok(readEvidenceCount > 0, 'sanity: the replayed ledger must carry read/inventory evidence');

  // Fully computed audit against the real (redacted) final answer and the
  // replayed ledger — the coverage requirement resolves to a genuine
  // not_done (TAB_B2 missing), not cannot_verify, because real inventory +
  // read evidence was observed this time.
  const auditResult = auditCompletion(requirements, ledger, {
    finalAnswer: fixture.finalAnswer,
  });
  assert.equal(auditResult.ok, false, 'sanity: the audit must find at least the coverage gap unproven');
  const coverageEntry = auditResult.unproven.find((item) => item.requirement.kind === 'coverage');
  assert.ok(coverageEntry, 'sanity: the coverage requirement must be unproven');
  assert.equal(coverageEntry.verdict, 'not_done', 'setup: a real (non-unknown) coverage gap, not cannot_verify');
  assert.ok((coverageEntry.missing || []).includes('TAB_B2'), 'sanity: TAB_B2 must be the missing item');

  const noVerificationConfigured = async () => ({
    configured: false,
    pass: true,
    detail: 'not verified — read-only turn has no owned files',
    hooks: [],
  });

  const result = await finalizeRun({
    changedFiles: [],
    agentOwnedFiles: [],
    request: fixture.prompt,
    config: { require_changes: false },
    commitPolicy: 'never',
    reviewPolicy: 'off',
    verificationRunner: noVerificationConfigured,
    auditResult,
    ownsTrackedSourceChanges: false,
    // This is the third conjunct that used to be missing —
    // real read evidence means this read-only turn DOES have adjudication
    // capability.
    readEvidenceCount,
  });

  const gate = result.gates.find((g) => g.name === 'completion_audit');
  assert.ok(gate, 'completion_audit gate must be present');
  assert.equal(
    gate.notApplicable,
    undefined,
    'read evidence means this is no longer a blanket notApplicable amnesty'
  );
  assert.ok(gate.coverage, 'the gate must carry a coverage summary now that a coverage requirement exists');
  assert.ok(
    gate.coverage.missing.includes('TAB_B2'),
    `the gate's coverage.missing must name the never-read tab, got ${JSON.stringify(gate.coverage.missing)}`
  );
  // The fixture's other two (non-coverage, sentence-kind) requirements have
  // no matching evidence class in this read-only replay either — a genuine
  // block, not merely a coverage gap, so pass:false here is the real
  // adjudicated verdict (see coding-readonly-adjudication.test.js for
  // the coverage-gap-ONLY case, where the door below fires and the gate
  // passes with the gap named — that is what feeds the partial-answer path).
  assert.equal(
    gate.pass,
    false,
    'with real read evidence, this is a genuinely adjudicated verdict (blocked on real ' +
    'unproven requirements), never the old blanket amnesty'
  );
});

// ─── Terminal copy for an unverified delivery ──────────────────────────────────────────────────────
test('delivered_unverified terminal copy never claims plain completion', () => {
  const outcome = buildMemdaSuccessTerminalData({
    completion: fixture.terminal.codingSummary,
    runOutcome: 'delivered_unverified',
  });

  assert.equal(outcome.status, 'completed');
  assert.equal(
    outcome.message,
    'Completed — not independently verified.'
  );

  const partial = buildMemdaSuccessTerminalData({
    completion: { status: 'partial_answer', success: true, reason: 'coverage_gap' },
    runOutcome: 'partial_answer',
  });
  assert.equal(partial.status, 'completed');
  assert.equal(partial.message, 'Completed with gaps — see Unsolved / Blocked.');
});
