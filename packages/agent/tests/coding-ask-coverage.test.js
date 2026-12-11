'use strict';

// Quantifier/enumeration-aware requirement extraction, the evidence ledger's `read`/
// `inventory` kinds, and `coverageVerdict` — the mechanism that turns a
// broad "all N tabs" claim into a checkable claimed-covered-minus-observed-
// read diff instead of trusting the model's prose.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  EvidenceLedger,
  auditCompletion,
  extractRequirements,
  coverageVerdict,
  summarizeCoverage,
  MAX_REQUIREMENTS,
  resolveInventoryBindings,
} = require('../coding/completion-audit');

const FIXTURE_PATH = path.join(__dirname, 'fixtures', 'ask-completion-red-sample.json');
const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));

const COMPLETION_OWNER_SRC_PATH = path.join(__dirname, '..', 'coding', 'loop', 'completion-audit-owner.js');
const completionOwnerSrc = fs.readFileSync(COMPLETION_OWNER_SRC_PATH, 'utf8');

// Replays the fixture's `inventories` + `readSet` ground truth into a real
// EvidenceLedger via the real recordInventory/recordRead API — this is the
// "helper that replays fixture.toolTrace/readSet" the brief calls for.
// Only the leading whitespace-delimited token of each inventory item is the
// stable item identifier that readSet's clean keys (`TAB_B2`) also use.
function buildLedgerFromFixture(fx, { includeSheetB = true } = {}) {
  const ledger = new EvidenceLedger();
  for (const inv of fx.inventories) {
    if (!includeSheetB && inv.source === 'LIST_B') continue;
    const items = inv.items.map((raw) => String(raw).match(/^\S+/)[0]);
    ledger.recordInventory(inv.source, items);
  }
  for (const [source, sets] of Object.entries(fx.readSet)) {
    if (!includeSheetB && source === 'LIST_B') continue;
    for (const item of [...(sets.readFull || []), ...(sets.sampledOnly || [])]) {
      ledger.recordRead('run_shell', `${source}:${item}`);
    }
  }
  return ledger;
}

// ────────────────────── Coverage verdict ──────────────────────

test('coverageVerdict flags the never-read LIST_B tab as missing, then flips to met once it is read', () => {
  const requirements = extractRequirements(fixture.prompt);
  const coverageReq = requirements.find((req) => req.kind === 'coverage');
  assert.ok(coverageReq, 'sanity: fixture prompt must yield a coverage requirement');

  // Ground truth replay: every inventory item is known; LIST_B:TAB_B2 was
  // never read (fixture.readSet.LIST_B.neverRead).
  const ledgerMissing = buildLedgerFromFixture(fixture);
  const verdictMissing = coverageVerdict(coverageReq, ledgerMissing);
  assert.equal(verdictMissing.unknown, false);
  assert.ok(verdictMissing.missing.includes('TAB_B2'), `expected TAB_B2 in missing, got ${JSON.stringify(verdictMissing.missing)}`);
  assert.ok(!verdictMissing.covered.includes('TAB_B2'));

  // End-to-end through auditCompletion: the coverage requirement is not_done
  // with the missing item named in `why`.
  const auditMissing = auditCompletion(requirements, ledgerMissing, { finalAnswer: 'placeholder' });
  const coverageVerdictEntry = auditMissing.unproven.find((item) => item.requirement.kind === 'coverage');
  assert.ok(coverageVerdictEntry, 'the coverage requirement must be in unproven while TAB_B2 is missing');
  assert.match(coverageVerdictEntry.why, /TAB_B2/);

  // Now replay with TAB_B2 also read (fully covered) — the SAME requirement
  // object, a fresh ledger with the gap closed.
  const ledgerComplete = buildLedgerFromFixture(fixture);
  ledgerComplete.recordRead('run_shell', 'LIST_B:TAB_B2');
  const verdictComplete = coverageVerdict(coverageReq, ledgerComplete);
  assert.equal(verdictComplete.unknown, false);
  assert.deepEqual(verdictComplete.missing, []);
  assert.ok(verdictComplete.covered.includes('TAB_B2'));

  const auditComplete = auditCompletion(requirements, ledgerComplete, { finalAnswer: 'placeholder' });
  const metCoverage = auditComplete.met.find((item) => item.requirement.kind === 'coverage');
  assert.ok(metCoverage, 'the coverage requirement must flip to met once every inventory item has been read');
  assert.equal(metCoverage.verdict, 'met');
});

// ──────────── No manufactured coverage requirements ───────────

test('the "1. do X. 2. do Y." shape yields zero manufactured coverage requirements', () => {
  const reqs = extractRequirements('1. do alpha. 2. do beta.');
  assert.equal(reqs.length, 2);
  assert.ok(reqs.every((req) => req.kind !== 'coverage'), 'no quantifier words are present — nothing must be manufactured as coverage');
  assert.ok(reqs.every((req) => req.kind === 'sentence' || req.kind === 'bullet'));
});

// ─────────────────── Quantifier-free prompt ───────────────────

test('a quantifier-free prompt is deep-equal to the legacy output modulo the additive kind field', () => {
  const text = 'Update alpha.js retry handling.\nUpdate beta.js cancellation handling.';
  const reqs = extractRequirements(text);
  assert.ok(reqs.length > 0);
  for (const req of reqs) {
    assert.notEqual(req.kind, 'coverage', 'no quantifier words are present in this prompt');
    const { kind, ...legacyShape } = req;
    assert.deepEqual(legacyShape, {
      id: req.id,
      text: req.text,
      status: 'open',
      evidenceRefs: [],
    });
  }
});

// ───────────────── MAX_REQUIREMENTS truncation ────────────────

test('MAX_REQUIREMENTS truncation carries a truncatedCount marker and blocks a clean verdict', () => {
  assert.equal(MAX_REQUIREMENTS, 7);
  const clauses = Array.from({ length: 11 }, (_, i) => `handle item${i} correctly`);
  const prompt = clauses.map((c, i) => `${i + 1}. ${c}`).join(' ');
  const reqs = extractRequirements(prompt);

  assert.equal(reqs.length, 8, 'expected 7 kept requirements + 1 truncation marker');
  const marker = reqs[reqs.length - 1];
  assert.equal(marker.kind, 'coverage');
  assert.equal(marker.truncatedCount, 4, '11 - MAX_REQUIREMENTS(7) = 4 truncated');
  assert.match(marker.text, /^4 further requirements \(truncated\)$/);

  // The tail must never be merged into one requirement text — each of
  // the 7 kept requirements stays its own distinct clause.
  const keptTexts = new Set(reqs.slice(0, 7).map((r) => r.text));
  assert.equal(keptTexts.size, 7);

  // Even with every kept requirement fully evidenced, the truncation marker
  // alone blocks a fully-clean "all met" verdict.
  const ledger = new EvidenceLedger();
  for (let i = 0; i < 7; i += 1) {
    ledger.recordTool(
      { name: 'run_shell', input: { command: `echo done item${i}` } },
      { ok: true, exitCode: 0 }
    );
  }
  const audit = auditCompletion(reqs, ledger, { finalAnswer: 'All done.' });
  assert.equal(audit.ok, false, 'a truncated tail must never yield a clean verified audit');
  const markerVerdict = audit.unproven.find((item) => item.requirement.truncatedCount != null);
  assert.ok(markerVerdict, 'the truncation marker must always land in unproven');
  assert.equal(markerVerdict.verdict, 'not_done');
});

// ─── Flag-off: MEMDA_ASK_COVERAGE='0' reproduces legacy behavior exactly ──

test('flag off (MEMDA_ASK_COVERAGE=0): extraction, truncation, and coverage verdicts are all legacy', (t) => {
  const original = process.env.MEMDA_ASK_COVERAGE;
  process.env.MEMDA_ASK_COVERAGE = '0';
  t.after(() => {
    if (original === undefined) delete process.env.MEMDA_ASK_COVERAGE;
    else process.env.MEMDA_ASK_COVERAGE = original;
  });

  // No kind field at all, even for a quantifier-laden prompt.
  const requirements = extractRequirements(fixture.prompt);
  for (const req of requirements) {
    assert.ok(!('kind' in req), 'flag off: no requirement may carry the additive kind field');
    assert.ok(!('set' in req), 'flag off: no requirement may carry set structure');
  }

  // Truncation reverts to the legacy merge-into-one-requirement behavior.
  const clauses = Array.from({ length: 11 }, (_, i) => `handle item${i} correctly`);
  const prompt = clauses.map((c, i) => `${i + 1}. ${c}`).join(' ');
  const reqs = extractRequirements(prompt);
  assert.equal(reqs.length, 8, 'legacy shape also merges the tail into exactly one extra requirement');
  const tail = reqs[reqs.length - 1];
  assert.ok(!('truncatedCount' in tail), 'flag off: no truncatedCount marker');
  assert.match(tail.text, /item7/);
  assert.match(tail.text, /item10/);

  // With the flag off, a "coverage-shaped" requirement object built by hand
  // still resolves through the ordinary (non-coverage) evidence path — i.e.
  // coverageVerdict is simply never consulted by auditCompletion, because no
  // requirement it extracts ever carries kind:'coverage' to trigger it.
  const ledger = buildLedgerFromFixture(fixture);
  const audit = auditCompletion(requirements, ledger, { finalAnswer: fixture.finalAnswer });
  assert.ok(audit.unproven.every((item) => item.requirement.kind !== 'coverage'));
  assert.ok(audit.met.every((item) => item.requirement.kind !== 'coverage'));
});

// ─── Winnability guard (unit-level, asserted by code path) ────────

test('coverageVerdict is unknown (never a false "missing") with no observed inventory', () => {
  const requirements = extractRequirements(fixture.prompt);
  const coverageReq = requirements.find((req) => req.kind === 'coverage');
  const emptyLedger = new EvidenceLedger();
  const verdict = coverageVerdict(coverageReq, emptyLedger);
  assert.equal(verdict.unknown, true);
  assert.deepEqual(verdict.missing, []);
  assert.deepEqual(verdict.covered, []);
});

// Regression lock: an unknown-coverage verdict must land in
// `unproven`, not `met` — the verdict-truth chain's onlyCannotVerify door
// (finalization-service.js) reads from `unproven` to degrade a run to
// notApplicable/delivered_unverified. Landing it in `met` instead would let
// an EDIT turn whose quantified ask never resolved an inventory come back
// `ok:true` with a cleanly-passing gate — a false-verified risk once anything
// feeds `verified` from this gate.
test('unknown coverage verdict lands in unproven as cannot_verify, never in met', () => {
  const requirements = extractRequirements(fixture.prompt);
  const emptyLedger = new EvidenceLedger();
  const audit = auditCompletion(requirements, emptyLedger, { finalAnswer: 'placeholder' });

  const coverageInUnproven = audit.unproven.filter((item) => item.requirement.kind === 'coverage');
  const coverageInMet = audit.met.filter((item) => item.requirement.kind === 'coverage');

  assert.equal(coverageInMet.length, 0, 'an unresolved coverage requirement must never be classified as met');
  assert.equal(coverageInUnproven.length, 1);
  assert.equal(coverageInUnproven[0].verdict, 'cannot_verify');
  assert.match(coverageInUnproven[0].why, /No observed inventory/);

  // summarizeCoverage scans both met and unproven — it must still count this
  // as `unknown` regardless of which array it landed in.
  const summary = summarizeCoverage(audit);
  assert.ok(summary);
  assert.equal(summary.unknown, 1);
  assert.equal(summary.covered, 0);
  assert.deepEqual(summary.missing, []);
});

test('the completion owner only seeds todos from a resolvable (non-unknown) coverage verdict', () => {
  // Source-shape corroboration that the winnability guard from the brief
  // ("seed ONLY from non-unknown coverage verdicts... never seed from
  // `unknown` coverage, sentence requirements, or the truncation marker") is
  // actually wired into the seed function, not just described in a comment.
  const seedFnMatch = completionOwnerSrc.match(
    /const seedCoverageTodos = \(\) => \{[\s\S]*?\n  \};/
  );
  assert.ok(seedFnMatch, 'seedCoverageTodos must exist in completion-audit-owner.js');
  const seedFnSrc = seedFnMatch[0];

  assert.match(
    seedFnSrc,
    /requirement\.kind === 'coverage' && requirement\.set && requirement\.truncatedCount == null/,
    'seeding must only consider real (non-marker) coverage requirements'
  );
  assert.match(
    seedFnSrc,
    /if \(verdict\.unknown\) continue;/,
    'seeding must skip unresolvable (unknown) coverage verdicts entirely — the winnability guard'
  );
  assert.match(
    seedFnSrc,
    /seeded\.length >= 10/,
    'seeding must stay capped at 10 todos'
  );

  // The only new continuation mechanism is arming the EXISTING todo gate —
  // seeding never calls control.continue/control.stop itself, and never
  // introduces a new stop/nudge reason string.
  assert.doesNotMatch(seedFnSrc, /control\.(continue|stop)/, 'seeding must not drive the loop directly — only the existing todo gate does');
  assert.match(seedFnSrc, /todos = \[\.\.\.todos, \.\.\.seeded\];/, 'seeding must arm the owner todo list, not a parallel mechanism');
});

// Merged from tests/inventory-binding.test.js (≥ 80 % surface
// pair).
//
// Binds a recorded
// `inventory` ledger entry to a single coverage requirement when the
// requirement's own text unambiguously names the inventory's source
// identifier (normalized case-insensitive substring match — the same
// convention entriesForRequirement already uses for file evidence). An
// inventory whose source matches zero or more-than-one coverage
// requirements stays in the global pool exactly as before (no
// fabricated coverage: binding never REMOVES coverage a requirement would
// otherwise have had).

// Two quantified asks, each naming a distinct source token — the same
// LIST_A_URL/LIST_B_URL placeholder convention the synthetic fixture uses,
// so extractRequirements produces two genuine kind:'coverage' requirements
// (not hand-built objects).
const TWO_COVERAGE_PROMPT = 'Take a deep look at all tables in this spreadsheet: LIST_A_URL. '
  + 'Review every tab in the reconciliation workbook: LIST_B_URL.';

function buildLedgerFromFixtureInventories(fx) {
  const ledger = new EvidenceLedger();
  for (const inv of fx.inventories) {
    const items = inv.items.map((raw) => String(raw).match(/^\S+/)[0]);
    ledger.recordInventory(inv.source, items);
  }
  return ledger;
}

test('LIST_B inventory binds to the reconciliation-shaped requirement, not the LIST_A requirement', () => {
  const reqs = extractRequirements(TWO_COVERAGE_PROMPT);
  const coverageReqs = reqs.filter((r) => r.kind === 'coverage');
  assert.equal(coverageReqs.length, 2, 'sanity: prompt must yield two distinct coverage requirements');
  const reqA = coverageReqs.find((r) => r.text.includes('LIST_A_URL'));
  const reqB = coverageReqs.find((r) => r.text.includes('LIST_B_URL'));
  assert.ok(reqA && reqB);

  const ledger = buildLedgerFromFixtureInventories(fixture);
  const bindings = resolveInventoryBindings(coverageReqs, ledger);
  const invA = ledger.entries.find((e) => e.kind === 'inventory' && e.source === 'LIST_A');
  const invB = ledger.entries.find((e) => e.kind === 'inventory' && e.source === 'LIST_B');
  assert.equal(bindings.get(invA.id), reqA, 'LIST_A inventory must bind to the LIST_A-naming requirement');
  assert.equal(bindings.get(invB.id), reqB, 'LIST_B inventory must bind to the reconciliation (LIST_B) requirement');

  // Only LIST_B's items resolve reqB's coverage set — LIST_A's items must
  // NOT leak into reqB's verdict once bound.
  const cvB = coverageVerdict(reqB, ledger, bindings);
  assert.equal(cvB.unknown, false);
  const sheetBItems = fixture.inventories.find((i) => i.source === 'LIST_B').items
    .map((raw) => String(raw).match(/^\S+/)[0]);
  for (const item of sheetBItems) {
    assert.ok(cvB.missing.includes(item) || cvB.covered.includes(item), `${item} must be tracked in reqB's verdict`);
  }
  const sheetAItems = fixture.inventories.find((i) => i.source === 'LIST_A').items
    .map((raw) => String(raw).match(/^\S+/)[0]);
  for (const item of sheetAItems) {
    assert.ok(!cvB.missing.includes(item) && !cvB.covered.includes(item), `LIST_A item ${item} must not leak into reqB`);
  }
});

test('an ambiguous identifier (matches >1 coverage requirement) stays global — no fabricated narrowing', () => {
  const reqs = extractRequirements(TWO_COVERAGE_PROMPT);
  const coverageReqs = reqs.filter((r) => r.kind === 'coverage');
  const ledger = new EvidenceLedger();
  // 'tab' is a substring of both "tables" (reqA) and "tab in the
  // reconciliation" (reqB) — ambiguous on purpose.
  ledger.recordInventory('TAB', ['ITEM_1', 'ITEM_2']);
  const bindings = resolveInventoryBindings(coverageReqs, ledger);
  const inv = ledger.entries.find((e) => e.kind === 'inventory');
  assert.equal(bindings.get(inv.id), null, 'ambiguous source must stay unbound (global)');

  // Global means BOTH requirements still see the inventory's items — no
  // coverage is fabricated (removed) by the ambiguity.
  for (const req of coverageReqs) {
    const cv = coverageVerdict(req, ledger, bindings);
    assert.equal(cv.unknown, false);
    assert.deepEqual([...cv.missing].sort(), ['ITEM_1', 'ITEM_2']);
  }
});

test('unknown:true is preserved end-to-end through auditCompletion when no inventory resolves a requirement', () => {
  const reqs = extractRequirements(TWO_COVERAGE_PROMPT);
  const emptyLedger = new EvidenceLedger();
  const audit = auditCompletion(reqs, emptyLedger, { finalAnswer: 'placeholder' });
  const coverageUnproven = audit.unproven.filter((item) => item.requirement.kind === 'coverage');
  assert.equal(coverageUnproven.length, 2);
  assert.ok(coverageUnproven.every((item) => item.verdict === 'cannot_verify'));
});

test('calling coverageVerdict without a bindings arg is legacy-identical (global scope for every inventory)', () => {
  const reqs = extractRequirements(TWO_COVERAGE_PROMPT);
  const coverageReqs = reqs.filter((r) => r.kind === 'coverage');
  const ledger = buildLedgerFromFixtureInventories(fixture);
  const reqA = coverageReqs.find((r) => r.text.includes('LIST_A_URL'));
  // No bindings arg at all — every inventory (LIST_A and LIST_B) must be
  // in-scope for reqA, exactly as before.
  const cv = coverageVerdict(reqA, ledger);
  assert.equal(cv.unknown, false);
  const allItems = fixture.inventories.flatMap((inv) => inv.items.map((raw) => String(raw).match(/^\S+/)[0]));
  assert.equal(cv.missing.length + cv.covered.length, allItems.length);
});

// End-to-end through auditCompletion via the synthetic fixture prompt
// (single coverage requirement) — binding must not regress the existing
// behavior when there is only one coverage requirement to bind to.
test('single-coverage-requirement fixture prompt behaves exactly as before the binding change', () => {
  const requirements = extractRequirements(fixture.prompt);
  const ledgerMissing = buildLedgerFromFixtureInventories(fixture);
  for (const [source, sets] of Object.entries(fixture.readSet)) {
    for (const item of [...(sets.readFull || []), ...(sets.sampledOnly || [])]) {
      ledgerMissing.recordRead('run_shell', `${source}:${item}`);
    }
  }
  const auditMissing = auditCompletion(requirements, ledgerMissing, { finalAnswer: 'placeholder' });
  const coverageVerdictEntry = auditMissing.unproven.find((item) => item.requirement.kind === 'coverage');
  assert.ok(coverageVerdictEntry, 'the coverage requirement must still be unproven while TAB_B2 is missing');
  assert.match(coverageVerdictEntry.why, /TAB_B2/);
});
