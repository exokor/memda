'use strict';

// Completion-audit scope (evidence precedence).
//
// The extractRequirements/splitSentenceRequirements pair can manufacture
// contentless requirements — a real production incident produced
// requirements that were literally the strings "1." and "2." (zero content
// tokens) from a one-line numbered prompt; nothing can ever prove them.
// isAnswerableRequirement (coding/completion-audit.js) already filters these
// at construction time via contentTokens — this suite pins that behaviour
// with the exact incident shape, since the fix predates this suite and had no
// dedicated regression test naming it.
//
// The findUnresolvedDeclarationWindow helper is already sentence-windowed (not a
// raw character window) — this suite adds the missing pinning test: an
// honest caveat scoped to requirement A must not condemn requirement B.
//
// Incident replay: a one-line numbered prompt + a long (>20k char)
// correct answer containing one honest "could not" early on must not return
// ok:false with unproven items that are contentless or cross-condemned.

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  EvidenceLedger,
  auditCompletion,
  extractRequirements,
  isAnswerableRequirement,
  findUnresolvedDeclarationWindow,
} = require('../coding/completion-audit');

// --- requirement extraction ----------------------------------------

test('a one-line numbered prompt shaped like the production incident yields no zero-content requirements', () => {
  // The incident shape: a single-line prompt using inline numbered markers
  // rather than newline-separated bullets, so extraction falls through to
  // sentence splitting, which can strand bare "1."/"2." markers as their own
  // "sentences" before mergeOrphanMarkers re-joins them onto real content.
  const prompt = '1. 2.';
  const requirements = extractRequirements(prompt);
  assert.deepEqual(requirements, [], 'a prompt with no content words at all must extract to zero requirements');
  for (const req of requirements) {
    assert.ok(isAnswerableRequirement(req.text), `requirement "${req.text}" must have content tokens`);
  }
});

test('bare list markers ("-", "*", "a)") never survive as their own requirement', () => {
  for (const marker of ['-', '*', 'a)', '1)', '2.']) {
    const requirements = extractRequirements(marker);
    assert.deepEqual(requirements, [], `bare marker "${marker}" must extract to zero requirements`);
  }
});

test('a real numbered prompt keeps its content requirements, dropping only the contentless markers', () => {
  const prompt = '1. Update the signup validation. 2. Deploy the migration script.';
  const requirements = extractRequirements(prompt);
  assert.ok(requirements.length >= 2, 'both numbered items must survive extraction');
  for (const req of requirements) {
    assert.ok(isAnswerableRequirement(req.text), `requirement "${req.text}" must have content tokens`);
  }
  assert.ok(requirements.some((r) => r.text.includes('signup validation')));
  assert.ok(requirements.some((r) => r.text.includes('migration script')));
});

// --- caveat pinning --------------------------------------------------

test('an honest caveat scoped to requirement A does not mark requirement B not_done', () => {
  const requirementA = { id: 'req-a', text: 'Add retry backoff handling to the payment webhook.' };
  const requirementB = { id: 'req-b', text: 'Update the deployment documentation for the new flag.' };
  // The caveat sentence names requirement A's distinctive tokens ("retry",
  // "backoff", "webhook") and is followed, in a SEPARATE sentence, by an
  // unrelated success statement naming requirement B's distinctive tokens
  // ("deployment", "documentation") — the sentence boundary is what must
  // keep the trigger phrase from reaching across into B's territory.
  const finalAnswer = 'I could not add retry backoff handling to the payment webhook due to a flaky upstream dependency. '
    + 'Separately, the deployment documentation for the new flag has been fully updated and reviewed.';
  const finalAnswerLower = finalAnswer.toLowerCase();

  const windowA = findUnresolvedDeclarationWindow(requirementA, finalAnswerLower);
  const windowB = findUnresolvedDeclarationWindow(requirementB, finalAnswerLower);
  assert.notEqual(windowA, null, 'requirement A\'s own caveat must be found');
  assert.equal(windowB, null, 'requirement B must NOT be condemned by requirement A\'s caveat');

  // End-to-end through auditCompletion: A is not_done (honestly declared),
  // B must be proven/met, not swept into unproven by A's caveat. Evidence
  // for B must be AUTHORITATIVE (a recognized verification command) and
  // token-overlapping with B's requirement text — entriesForRequirement
  // requires both.
  const ledger = new EvidenceLedger();
  ledger.recordTool(
    { name: 'run_shell', input: { command: 'npm test -- deployment documentation flag' }, ok: true },
    { exitCode: 0 },
  );
  const audit = auditCompletion([requirementA, requirementB], ledger, { finalAnswer });
  const unprovenIds = audit.unproven.map((item) => item.requirement.id);
  const metIds = audit.met.map((item) => item.requirement.id);
  assert.ok(unprovenIds.includes('req-a'), 'A must be recorded as unproven (its own honest caveat)');
  assert.ok(!unprovenIds.includes('req-b'), 'B must NOT be condemned by A\'s caveat');
  assert.ok(metIds.includes('req-b'), 'B must be provably met from its own evidence');
});

// --- incident replay -------------------------------------------------

test('incident replay: one-line numbered prompt + long correct answer with one early honest caveat does not produce contentless or cross-condemned unproven items', () => {
  const prompt = '1. Refactor the retry queue to use exponential backoff. 2. Add a metrics counter for dropped jobs.';
  const requirements = extractRequirements(prompt);
  assert.ok(requirements.length >= 2, 'both numbered items must survive extraction');
  for (const req of requirements) {
    assert.ok(isAnswerableRequirement(req.text), 'no requirement in this audit may be contentless');
  }

  // Build a long (>20k char), otherwise-correct final answer. The single
  // honest caveat ("could not") sits early (well inside the first 1,000
  // characters), scoped to the retry-queue requirement only. Everything
  // after it is unrelated narrative padding plus, crucially, an explicit
  // and unambiguous statement that the metrics counter work is done.
  const caveat = 'I could not finish refactoring the retry queue to use exponential backoff because the upstream '
    + 'scheduler library does not expose a hook for jittered delays in this version. ';
  const metricsStatement = 'Separately, the metrics counter for dropped jobs has been added, wired into the '
    + 'existing dashboard, and verified with a unit test that asserts the counter increments on a dropped job. ';
  const padding = 'This paragraph documents unrelated context about the surrounding system architecture and does not reference either requirement directly. '.repeat(160);
  const finalAnswer = `${caveat}${metricsStatement}${padding}`;
  assert.ok(finalAnswer.length > 20000, `final answer must exceed 20k chars, got ${finalAnswer.length}`);

  const ledger = new EvidenceLedger();
  ledger.recordTool(
    { name: 'edit_file', input: { file_path: 'metrics.js' }, ok: true },
    { file_path: 'metrics.js' },
  );
  ledger.recordTool(
    { name: 'run_shell', input: { command: 'npm test -- metrics dropped-jobs counter' }, ok: true },
    { exitCode: 0 },
  );

  const audit = auditCompletion(requirements, ledger, { finalAnswer });

  // No contentless requirement anywhere in the audit's own requirement set.
  for (const item of [...audit.met, ...audit.unproven]) {
    assert.ok(isAnswerableRequirement(item.requirement.text), `requirement "${item.requirement.text}" must not be contentless`);
  }

  // The retry-queue requirement is the ONLY one allowed to be unproven (it
  // has an honest, requirement-scoped caveat). The metrics-counter
  // requirement must not be cross-condemned by it.
  const retryReq = requirements.find((r) => r.text.toLowerCase().includes('retry queue'));
  const metricsReq = requirements.find((r) => r.text.toLowerCase().includes('metrics counter'));
  assert.ok(retryReq, 'retry-queue requirement must have survived extraction');
  assert.ok(metricsReq, 'metrics-counter requirement must have survived extraction');

  const unprovenIds = audit.unproven.map((item) => item.requirement.id);
  assert.ok(unprovenIds.includes(retryReq.id), 'the retry-queue requirement must be honestly unproven');
  assert.ok(!unprovenIds.includes(metricsReq.id), 'the metrics-counter requirement must NOT be cross-condemned by the retry-queue caveat');
});
