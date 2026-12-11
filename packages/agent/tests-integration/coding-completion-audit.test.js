'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { useTempMemdaSessionsDir } = require('../tests/helpers/temp-memda-sessions');
const {
  EvidenceLedger,
  auditCompletion,
  buildCompletionAuditNudge,
  extractRequirements,
  todosToRequirements,
  isAnswerableRequirement,
  mergeOrphanMarkers,
  contentTokens,
  explicitlyDeclaresUnresolved,
  findTriggerOffsets,
  computeDistinctiveTokenSets,
} = require('../coding/completion-audit');

let memdaSessionsStorage;
test.before(() => {
  memdaSessionsStorage = useTempMemdaSessionsDir();
});
test.after(() => {
  memdaSessionsStorage.cleanup();
});

// ─── Requirement extraction must never emit an unanswerable requirement ───

test('extractRequirements re-joins orphan list markers instead of emitting them standalone', () => {
  const reqs = extractRequirements('1. do alpha. 2. do beta.');
  assert.equal(reqs.length, 2);
  assert.ok(reqs.every((r) => r.text !== '1.' && r.text !== '2.'));
  assert.match(reqs[0].text, /alpha/);
  assert.match(reqs[1].text, /beta/);
});

test('extractRequirements never returns a requirement with zero content tokens', () => {
  const cases = {
    'single-line numbered prose': '1. do alpha. 2. do beta.',
    'multi-line bullet list': '- do alpha\n- do beta',
    'one bare sentence': 'Fix payment retry handling.',
    'empty string': '',
    'only punctuation/markers': '1. 2. 3.',
  };
  for (const [label, text] of Object.entries(cases)) {
    const reqs = extractRequirements(text);
    for (const req of reqs) {
      assert.ok(contentTokens(req.text).size > 0, `${label}: requirement "${req.text}" has zero content tokens`);
    }
  }
});

test('extractRequirements returns [] when zero answerable requirements remain', () => {
  assert.deepEqual(extractRequirements('1. 2. 3.'), []);
  assert.deepEqual(extractRequirements(''), []);
});

test('isAnswerableRequirement mirrors contentTokens presence', () => {
  assert.equal(isAnswerableRequirement('do alpha'), true);
  assert.equal(isAnswerableRequirement('1.'), false);
  assert.equal(isAnswerableRequirement(''), false);
});

test('mergeOrphanMarkers joins a bare marker onto the following clause', () => {
  assert.deepEqual(mergeOrphanMarkers(['1.', 'do alpha.', '2.', 'do beta.']), ['1. do alpha.', '2. do beta.']);
  assert.deepEqual(mergeOrphanMarkers(['do alpha.', 'do beta.']), ['do alpha.', 'do beta.']);
  assert.deepEqual(mergeOrphanMarkers(['1.']), ['1.']);
});

test('successful external action with artifact URL is evidence_cited', () => {
  const ledger = new EvidenceLedger();
  ledger.recordTool({ name: 'run_shell', input: { command: 'gws docs create notes' } }, {
    ok: true,
    created: true,
    url: 'https://docs.example.test/notes',
  });
  const audit = auditCompletion([{ id: 'doc', text: 'Create the notes document' }], ledger);
  assert.equal(audit.ok, true);
  assert.equal(audit.met[0].verdict, 'evidence_cited');
  assert.equal(audit.met[0].artifactRef, 'https://docs.example.test/notes');
});

test('fileless test evidence does not satisfy unrelated work', () => {
  const ledger = new EvidenceLedger();
  ledger.recordTool({ name: 'run_shell', input: { command: 'npm test' } }, { ok: true, exitCode: 0 });
  const audit = auditCompletion([{ id: 'doc', text: 'Create the notes document' }], ledger);
  assert.equal(audit.ok, false);
  assert.equal(audit.unproven[0].verdict, 'not_done');
});

test('todo requirements stay evidence immune', () => {
  const ledger = new EvidenceLedger();
  ledger.recordTool({ name: 'run_shell', input: { command: 'npm test notes' } }, { ok: true, exitCode: 0 });
  const audit = auditCompletion([], ledger, { todos: [{ id: 'notes', content: 'Test notes', status: 'in_progress' }] });
  assert.equal(audit.ok, false);
  assert.equal(audit.unproven[0].verdict, 'not_done');
});
const { runAgentLoop } = require('../coding-orchestrator');

test('completion audit requires requirement-linked authoritative evidence', () => {
  const reqs = extractRequirements('Implement feature X.');
  const ledger = new EvidenceLedger({ now: () => '2026-01-01T00:00:00.000Z' });
  let audit = auditCompletion(reqs, ledger);
  assert.equal(audit.ok, false);
  assert.match(buildCompletionAuditNudge(audit), /Completion audit/);

  ledger.recordTool({ name: 'run_shell', input: { command: 'npm test feature' } }, { exitCode: 0 });
  audit = auditCompletion(reqs, ledger);
  assert.equal(audit.ok, true);
});

test('completion audit does not apply file-scoped evidence to unrelated requirements', () => {
  const reqs = extractRequirements([
    'Update alpha.js retry handling.',
    'Update beta.js cancellation handling.',
  ].join('\n'));
  const ledger = new EvidenceLedger({ now: () => '2026-01-01T00:00:00.000Z' });
  ledger.recordTool(
    { name: 'run_shell', input: { command: 'npm test -- alpha.test.js' } },
    { exitCode: 0, files: ['alpha.js'] }
  );

  const audit = auditCompletion(reqs, ledger);
  assert.equal(audit.ok, false);
  assert.equal(audit.met.length, 1);
  assert.equal(audit.unproven.length, 1);
  assert.match(audit.unproven[0].requirement.text, /beta\.js/);
});

test('explicit unresolved final answer remains not_done', () => {
  const reqs = extractRequirements('Fix payment retry handling.');
  const audit = auditCompletion(reqs, new EvidenceLedger(), {
    finalAnswer: 'Unresolved: payment retry handling is blocked by missing credentials.',
  });
  assert.equal(audit.ok, false);
  assert.equal(audit.unproven[0].verdict, 'not_done');
});

// ─── An "unresolved" declaration must be scoped to the requirement it disclaims ───

// Shared builder: a neutral-filler answer with a single "could not" trigger
// near the front, and a distinctive marker word placed at a controllable
// offset — used to prove the proximity requirement.
function buildProximityAnswer({ markerOffsetPastTrigger }) {
  const prefix = 'The rollout proceeded according to plan and every check passed cleanly. '; // 74 chars, no trigger/marker words
  let answer = '';
  while (answer.length < 420) answer += prefix;
  answer = answer.slice(0, 420);
  const trigger = 'During the review we could not verify a minor formatting nuance. ';
  answer += trigger;
  const triggerCharOffset = answer.toLowerCase().indexOf('could not');
  while (answer.length < triggerCharOffset + markerOffsetPastTrigger) answer += prefix;
  answer += 'The gyroscope calibration subsystem finished successfully. ';
  while (answer.length < 20000) answer += prefix;
  return { answer: answer.toLowerCase(), triggerCharOffset };
}

test('explicitlyDeclaresUnresolved returns false when the requirement\'s distinctive tokens are far from the trigger', () => {
  const { answer, triggerCharOffset } = buildProximityAnswer({ markerOffsetPastTrigger: 5200 });
  assert.ok(triggerCharOffset < 465 + 200, `sanity: trigger stays near offset ~465, got ${triggerCharOffset}`);
  const markerOffset = answer.indexOf('gyroscope');
  assert.ok(markerOffset > 5000, `sanity: marker sits after offset 5000, got ${markerOffset}`);
  assert.ok(answer.length > 19000, 'sanity: answer is ~20,000 characters');
  assert.equal((answer.match(/could not/g) || []).length, 1, 'sanity: exactly one "could not"');

  const requirement = { text: 'Calibrate the gyroscope subsystem correctly.' };
  assert.equal(explicitlyDeclaresUnresolved(requirement, answer), false);
});

test('explicitlyDeclaresUnresolved returns true when the requirement\'s distinctive tokens share the trigger\'s sentence', () => {
  // Fix: proximity is scoped to the SENTENCE containing the trigger, not
  // a raw character window — so the marker must sit in the same sentence
  // (no '.', '!', '?', or newline between it and the trigger), not merely
  // within windowChars of it.
  const prefix = 'The rollout proceeded according to plan and every check passed cleanly. ';
  let answer = '';
  while (answer.length < 420) answer += prefix;
  answer = answer.slice(0, 420);
  answer += 'During the review we could not verify the gyroscope calibration subsystem, a minor formatting nuance. ';
  const padding = 'the rollout continued smoothly and every unrelated step passed. ';
  while (answer.length < 20000) answer += padding;
  answer = answer.toLowerCase();
  assert.equal((answer.match(/could not/g) || []).length, 1, 'sanity: exactly one "could not"');
  assert.ok(answer.length > 19000, 'sanity: answer is ~20,000 characters');

  const requirement = { text: 'Calibrate the gyroscope subsystem correctly.' };
  assert.equal(explicitlyDeclaresUnresolved(requirement, answer), true);
});

test('explicitlyDeclaresUnresolved still respects windowChars as a hard cap within a pathological run-on sentence', () => {
  // Guard against the sentence-boundary fix silently reintroducing an
  // unbounded scan: a single sentence with no punctuation at all must still
  // be capped at windowChars either side of the trigger.
  const filler = 'xyzzy plugh wibble wobble flurb grommet '; // no sentence punctuation
  let prefix = '';
  while (prefix.length < 5000) prefix += filler;
  let answer = `${prefix}we could not verify it today `;
  while (answer.length < 10000) answer += filler;
  answer += 'gyroscope calibration subsystem check';
  answer = answer.toLowerCase();
  assert.equal((answer.match(/could not/g) || []).length, 1, 'sanity: exactly one "could not"');
  assert.ok(!answer.includes('.') && !answer.includes('\n'), 'sanity: no sentence boundary anywhere in the answer');

  const requirement = { text: 'Calibrate the gyroscope subsystem correctly.' };
  assert.equal(explicitlyDeclaresUnresolved(requirement, answer), false,
    'a run-on sentence must not restore the unbounded old behaviour; windowChars still caps the scan');
});

test('explicitlyDeclaresUnresolved ignores a token shared by half or more of the requirement set', () => {
  const requirements = [
    { text: 'Update the gizmo unicorn connector.' },
    { text: 'Update the gizmo falcon relay.' },
    { text: 'Update the gizmo badger sensor.' },
    { text: 'Update the gizmo otter valve.' },
  ];
  const answer = 'the project could not resolve the gizmo entirely today.';
  const distinctiveTokenSets = computeDistinctiveTokenSets(requirements);

  // Sanity: without the shared-token exclusion, the naive fallback (a
  // requirement's own tokens) DOES flip true on the strength of "gizmo"
  // alone — this is the defect the test guards against.
  for (const requirement of requirements) {
    assert.equal(explicitlyDeclaresUnresolved(requirement, answer), true,
      'sanity: unscoped tokens falsely match on the shared noun');
  }

  requirements.forEach((requirement, i) => {
    assert.equal(
      explicitlyDeclaresUnresolved(requirement, answer, { distinctiveTokens: distinctiveTokenSets[i] }),
      false,
      `requirement "${requirement.text}" must not flip true on the shared token alone`
    );
  });
});

test('explicitlyDeclaresUnresolved scans every trigger occurrence, not just the first', () => {
  const answer = 'could not verify item one. '.padEnd(1000, 'x ') + 'the widget subsystem was blocked by a dependency.';
  const requirement = { text: 'Ship the widget subsystem correctly.' };
  // The FIRST trigger ("could not", near offset 0) is far from "widget";
  // the SECOND trigger ("blocked", near the end) is right next to it.
  assert.equal(explicitlyDeclaresUnresolved(requirement, answer.toLowerCase()), true);
});

test('findTriggerOffsets locates every trigger occurrence in the answer', () => {
  const answer = 'first we were blocked, then later we could not proceed, and finally it was unable to finish.';
  const offsets = findTriggerOffsets(answer);
  assert.equal(offsets.length, 3);
  for (const { start, end } of offsets) {
    assert.ok(end > start);
    assert.ok(/blocked|could not|unable/.test(answer.slice(start, end)));
  }
});

test('a single stray "could not" no longer marks unrelated requirements not_done end-to-end', () => {
  // Synthetic reproduction of the real-run shape this suite pins:
  // a numbered 3-clause prompt, ~238 non-verification tool calls (attempted
  // but not authoritative evidence), and a ~21,000-char final answer with
  // exactly one "could not" that is NOT near any requirement's distinctive
  // tokens. No real content — invented topic words only.
  const clauseA = 'ship the aurora borealis module correctly';
  const clauseB = 'validate the delta echobridge payloads';
  // note: deliberately no quantifier word here ("all"/"both"/"every"/
  // "each"/"N <noun>") — this test is exercising the proximity-scoped
  // disclaim fix, not coverage extraction; a quantifier here would
  // route this clause through the coverage path (an unresolvable
  // coverage ask is legitimately unproven/cannot_verify) and confound the
  // "nothing here is falsely disclaimed" assertion below with an unrelated,
  // also-legitimate "nothing here is falsely CLAIMED COVERED" concern.
  const clauseC = 'log the foxtrot gateway request continuously';
  const prompt = `1. ${clauseA}. 2. ${clauseB}. ${clauseC}`;
  const reqs = extractRequirements(prompt);
  assert.equal(reqs.length, 3, 'sanity: yields exactly the 3 answerable clauses');

  const ledger = new EvidenceLedger({ now: () => '2026-01-01T00:00:00.000Z' });
  const topics = ['aurora borealis module', 'delta echobridge payloads', 'foxtrot gateway request'];
  for (let i = 0; i < 238; i += 1) {
    const topic = topics[i % topics.length];
    if (i % 2 === 0) {
      ledger.recordTool(
        { name: 'run_shell', input: { command: `echo reviewing ${topic} implementation details` } },
        { ok: true, exitCode: 0 }
      );
    } else {
      ledger.recordTool(
        { name: 'write_file', input: { file_path: `notes/${i}.txt`, content: `working notes on ${topic}` } },
        { ok: true }
      );
    }
  }

  // ~21,000-char final answer. The one "could not" sits in a neutral
  // preamble; a good distance later, the answer separately narrates each
  // clause's own topic (a realistic model report DOES reuse its task's
  // vocabulary) — but those mentions are never within windowChars of the
  // trigger. Deliberately avoid any accidental substring overlap between the
  // neutral filler and the clause tokens ("ship/aurora/borealis/module/
  // correctly", "validate/delta/echobridge/payloads", "every/foxtrot/
  // gateway/request") — e.g. "requested"/"everything" would falsely
  // substring-match "request"/"every".
  const preamble = 'I finished the assigned work today and could not immediately confirm one unrelated cosmetic nit, but the rest checked out fine. ';
  const padding = 'All of it was reviewed carefully and the overall rollout looks healthy. ';
  const gap = 1200; // » windowChars(400), so these mentions sit outside the proximity window
  let finalAnswer = preamble;
  while (finalAnswer.length < gap) finalAnswer += padding;
  finalAnswer += 'Regarding the aurora borealis module, incremental updates landed along the way. ';
  while (finalAnswer.length < 2 * gap) finalAnswer += padding;
  finalAnswer += 'For the delta echobridge payloads, adjustments were also made throughout. ';
  while (finalAnswer.length < 3 * gap) finalAnswer += padding;
  finalAnswer += 'Every foxtrot gateway request was likewise touched during this pass. ';
  while (finalAnswer.length < 21000) finalAnswer += padding;
  assert.equal((finalAnswer.match(/could not/g) || []).length, 1, 'sanity: exactly one "could not"');
  assert.ok(finalAnswer.length > 20900 && finalAnswer.length < 21500, 'sanity: ~21,000 chars');
  const lowerAnswer = finalAnswer.toLowerCase();
  const triggerOffset = lowerAnswer.indexOf('could not');
  for (const word of ['aurora', 'echobridge', 'foxtrot']) {
    const wordOffset = lowerAnswer.indexOf(word);
    assert.ok(wordOffset - triggerOffset > 400, `sanity: "${word}" sits outside the 400-char proximity window`);
  }

  const audit = auditCompletion(reqs, ledger, { finalAnswer });
  assert.equal(audit.ok, true, `expected ok:true; unproven=${JSON.stringify(audit.unproven.map((u) => u.requirement.text))}`);
  assert.equal(audit.unproven.length, 0);

  // Contrast: reproduce the PRE-FIX pipeline directly against the SAME
  // prompt, ledger, and final answer (not by mutating the module) to show
  // the fix — not incidental test setup — is what changes the outcome. This
  // mirrors (a) the old global explicitlyDeclaresUnresolved — no proximity,
  // "one shared word > 4 chars anywhere in the whole answer" — and (b)
  // bypasses orphan-marker merge/answerable-requirement filter, since
  // both defects compounded in the real failure. Do not wire this into the
  // module — it exists only for this one comparison assertion.
  function oldBuggyExplicitlyDeclaresUnresolved(requirement, finalAnswerLower) {
    const words = String(requirement.text || '').toLowerCase().split(/\W+/).filter((w) => w.length > 4).slice(0, 4);
    return /\b(blocked|unresolved|could not|couldn't|not able|unable)\b/.test(finalAnswerLower)
      && words.some((word) => finalAnswerLower.includes(word));
  }
  function simulateOldAudit(fragmentTexts, evidenceLedger, finalAnswerLower) {
    const unproven = [];
    const met = [];
    for (const text of fragmentTexts) {
      const requirement = { text };
      if (oldBuggyExplicitlyDeclaresUnresolved(requirement, finalAnswerLower)) {
        unproven.push({ requirement, verdict: 'not_done', why: 'declared unresolved (pre-fix, global match)' });
        continue;
      }
      const evidence = evidenceLedger.entriesForRequirement(requirement);
      if (evidence.length > 0) {
        met.push({ requirement, verdict: 'proven' });
        continue;
      }
      const attempted = evidenceLedger.entriesForRequirement(requirement, { authoritativeOnly: false });
      if (attempted.length > 0) {
        met.push({ requirement, verdict: 'cannot_verify' });
        continue;
      }
      unproven.push({ requirement, verdict: 'not_done', why: 'no matching work or evidence was recorded' });
    }
    return { ok: unproven.length === 0, met, unproven };
  }

  // Bypass: raw sentence split of the same prompt, no orphan-merge, no
  // answerable filter — reproduces the pre-fix fragment set exactly,
  // including the two bare list-marker fragments ("1.", "2.") it now drops.
  const rawFragments = prompt.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  assert.equal(rawFragments.length, 5, 'sanity: unmerged split yields the 5 raw fragments the old code used to emit');
  const preFixAudit = simulateOldAudit(rawFragments, ledger, lowerAnswer);
  assert.equal(preFixAudit.ok, false);
  assert.equal(preFixAudit.unproven.length, 5,
    `pre-fix pipeline flips all 5 raw fragments to not_done; got: ${JSON.stringify(preFixAudit.unproven.map((u) => u.requirement.text))}`);
});

// ─── Contract lock: a stopword/short-token-only prompt yields no ─
// ─ prompt-derived requirements, by design, not by accident ──────────────────

test('a prompt with no answerable content yields zero requirements, and an empty requirement set is trivially ok', () => {
  // Made extractRequirements drop requirements with zero content
  // tokens (see isAnswerableRequirement) because such a requirement could
  // never be matched by any evidence — emitting it guaranteed a permanent
  // false "Stopped early". "fix the bug" is entirely stopwords/short words
  // (fix=3, the=stopword-length, bug=3), so it must extract to [].  This is
  // an accepted, intentional consequence, not a coverage gap: the
  // todo-derived gate (todosToRequirements / requirement.fromTodo) still
  // catches genuine under-completion for prompts shaped like this.
  assert.deepEqual(extractRequirements('fix the bug'), []);
  const audit = auditCompletion([], new EvidenceLedger(), { finalAnswer: 'done', todos: [] });
  assert.equal(audit.ok, true, 'no prompt-derived requirements means nothing left to disprove');
  assert.equal(audit.unproven.length, 0);
});

// ─── regression: distinctive-set sizes must not collapse to 0 at small N ─

test('computeDistinctiveTokenSets never zeroes out every token for small requirement-set sizes', () => {
  // Regression: `count * 2 >= total` alone (with count>=1
  // always true) excluded every token as "shared" whenever total<=2, and
  // excluded every token appearing in 2+ of 3 requirements. The fix adds
  // `count > 1` so a token must appear in MORE THAN ONE requirement before
  // it can be considered shared — a token unique to its own requirement is
  // never excluded, regardless of total.
  const distinctVocab = [
    [{ text: 'Calibrate the gyroscope subsystem correctly.' }],
    [
      { text: 'Calibrate the gyroscope subsystem correctly.' },
      { text: 'Validate the falcon telemetry payloads.' },
    ],
    [
      { text: 'Calibrate the gyroscope subsystem correctly.' },
      { text: 'Validate the falcon telemetry payloads.' },
      { text: 'Log every otter gateway request.' },
    ],
  ];
  for (const requirements of distinctVocab) {
    const sets = computeDistinctiveTokenSets(requirements);
    assert.equal(sets.length, requirements.length);
    for (const set of sets) {
      assert.ok(set.size > 0, `expected a non-zero distinctive set at total=${requirements.length}, got size 0`);
    }
  }

  // A token appearing in BOTH of 2 requirements is still excluded as shared.
  const sharedPair = [
    { text: 'Update the gizmo unicorn connector.' },
    { text: 'Update the gizmo falcon relay.' },
  ];
  const sharedSets = computeDistinctiveTokenSets(sharedPair);
  assert.ok(!sharedSets[0].has('gizmo') && !sharedSets[1].has('gizmo'), '"gizmo" appears in both requirements and must stay excluded');
  assert.ok(sharedSets[0].has('unicorn') && sharedSets[0].has('connector'), 'requirement-unique tokens must survive');
  assert.ok(sharedSets[1].has('falcon') && sharedSets[1].has('relay'), 'requirement-unique tokens must survive');
});

// ─── Fixture replay (fully synthetic) ───────────────────────────────────────

// schema-drift guard, co-located with this file's own fixture
// replay. An earlier version of this fixture omitted `input` from toolCalls
// entries, which silently disabled the whole evidence path and made the
// replay agree with production for the wrong reason — see the fuller guard
// (with the red/green demonstration) in coding-finalization-service.test.js.
test('schema-drift guard: fixture toolCalls carry name/ok/input, finalAnswer has exactly one trigger phrase', () => {
  const fx = require('../tests/fixtures/completion-audit-red-sample.json');
  assert.ok(Array.isArray(fx.toolCalls) && fx.toolCalls.length > 0, 'fixture must have toolCalls');
  for (const [i, call] of fx.toolCalls.entries()) {
    assert.ok(typeof call.name === 'string' && call.name.length > 0, `toolCalls[${i}] missing name`);
    assert.ok(typeof call.ok === 'boolean', `toolCalls[${i}] missing ok`);
    assert.ok(call.input && typeof call.input === 'object', `toolCalls[${i}] missing input`);
  }
  assert.ok(typeof fx.finalAnswer === 'string' && fx.finalAnswer.trim().length > 0, 'fixture must have a non-empty finalAnswer');
  const matches = fx.finalAnswer.match(/\b(blocked|unresolved|could not|couldn't|not able|unable)\b/gi) || [];
  assert.equal(matches.length, 1, `finalAnswer must contain exactly one trigger phrase, found ${matches.length}`);
});

test('replay of the completion-audit fixture: at most the first requirement is falsely disclaimed', () => {
  const fx = require('../tests/fixtures/completion-audit-red-sample.json');
  const reqs = extractRequirements(fx.prompt);
  assert.equal(reqs.length, 3, 'sanity: fixture prompt yields exactly 3 requirements');

  const ledger = new EvidenceLedger();
  // Feed the fixture's recorded tool inputs, not `{}`. The inputs are what let
  // evidence token-match a requirement, so an empty input object silently
  // disables the whole `cannot_verify` path and makes this replay agree for the
  // wrong reason.
  fx.toolCalls.forEach((c, i) => ledger.recordTool({ name: c.name, input: c.input || {}, ok: c.ok }, { ok: c.ok }, { index: i }));
  const audit = auditCompletion(reqs, ledger, { finalAnswer: fx.finalAnswer, todos: [] });

  // The fixture is built to yield exactly this shape: two requirements were
  // worked on but have no authoritative verification class available in a
  // non-code workspace (`cannot_verify`), and exactly one was genuinely
  // disclaimed.
  assert.deepEqual(audit.met.map((m) => m.verdict), ['cannot_verify', 'cannot_verify']);
  assert.equal(audit.unproven.length, 1);

  const disclaimed = audit.unproven.filter((item) => item.why === 'the final answer declares this requirement unresolved');

  // At most one requirement may be disclaimed, and if any is, it
  // must be the FIRST requirement (the model's one honest caveat concerns
  // only the first of the 3).
  assert.ok(disclaimed.length <= 1, `expected <=1 disclaimed requirement, got ${disclaimed.length}: ${JSON.stringify(disclaimed.map((d) => d.requirement.text))}`);
  if (disclaimed.length === 1) {
    assert.equal(disclaimed[0].requirement.id, reqs[0].id, 'the disclaimed requirement must be the first one');
  }

  // The other two must NOT carry that reason.
  const disclaimedIds = new Set(disclaimed.map((d) => d.requirement.id));
  for (const req of reqs.slice(1)) {
    assert.ok(!disclaimedIds.has(req.id), `requirement "${req.text}" must not be falsely disclaimed`);
  }

  // audit.ok may still be false (a genuinely disclaimed item can
  // remain) — do NOT force ok:true.
  // (No assertion on audit.ok's value here — either true or false is an
  // acceptable outcome here; what matters is which requirements are
  // disclaimed.)
});

// ─── Performance guard: the proximity scan must stay near-linear ───────────

test('explicitlyDeclaresUnresolved stays near-linear on a 200KB answer with 500 triggers and 7 requirements', () => {
  const chunk = 'could not proceed further today. '; // 35 chars, contains one trigger
  const filler = 'the rollout continued smoothly and every unrelated step passed. ';
  const requirements = Array.from({ length: 7 }, (_, i) => ({ text: `finish topic${i} module cleanly and verify output` }));

  // Mechanism, not a wall-clock budget: build the SAME shaped input at 1x and
  // 8x scale and assert the CPU-TIME ratio stays sub-quadratic. Wall-clock
  // elapsed time includes scheduler preemption — under a loaded host running
  // hundreds of concurrent test processes, a "fast" small sample can win the
  // race for the CPU while every large sample gets preempted, skewing the
  // wall-clock ratio up even though the algorithm itself did the same
  // (linear) amount of work per byte. process.cpuUsage() only counts CPU time
  // actually consumed by this process — time spent preempted/descheduled by
  // the host isn't attributed to either sample, so the ratio reflects the
  // algorithm's real work, not host contention. A near-linear scan still
  // grows close to 8x in CPU time; an accidental O(n^2) regression (e.g. a
  // nested scan over triggers x answer length) still grows close to 64x.
  function buildAnswer(triggerCount, targetBytes) {
    let out = '';
    for (let i = 0; i < triggerCount; i += 1) out += chunk;
    while (out.length < targetBytes) out += filler;
    return out.toLowerCase();
  }

  function fastestCpuMs(answer) {
    let best = Infinity;
    for (let sample = 0; sample < 3; sample += 1) {
      const startCpu = process.cpuUsage();
      const audit = auditCompletion(requirements, new EvidenceLedger(), { finalAnswer: answer });
      const delta = process.cpuUsage(startCpu);
      const cpuMs = (delta.user + delta.system) / 1000;
      if (sample === 0) assert.ok(Array.isArray(audit.unproven));
      if (cpuMs < best) best = cpuMs;
    }
    return best;
  }

  const smallAnswer = buildAnswer(500, 200 * 1024);
  assert.ok((smallAnswer.match(/could not/g) || []).length >= 500);
  const largeAnswer = buildAnswer(4000, 1600 * 1024);
  assert.ok((largeAnswer.match(/could not/g) || []).length >= 4000);

  const smallCpuMs = Math.max(fastestCpuMs(smallAnswer), 0.001); // avoid divide-by-zero on a fast host
  const largeCpuMs = fastestCpuMs(largeAnswer);
  const ratio = largeCpuMs / smallCpuMs;

  assert.ok(
    ratio < 24,
    `expected ~8x input to cost well under 8x^2 (24x) CPU time if the scan stayed sub-quadratic; got ${ratio.toFixed(2)}x (small=${smallCpuMs.toFixed(3)}ms, large=${largeCpuMs.toFixed(3)}ms)`,
  );
});

// ─── Todo-aware completion gate ──────────────────────────────────

test('todosToRequirements converts only pending/in_progress todos, skipping completed/blocked', () => {
  const todos = [
    { id: '1', content: 'Write the migration', status: 'completed' },
    { id: '2', content: 'Wire up the API route', status: 'in_progress' },
    { id: '3', content: 'Add tests', status: 'pending' },
    { id: '4', content: 'Ship the changelog', status: 'blocked' },
  ];
  const reqs = todosToRequirements(todos);
  assert.equal(reqs.length, 2);
  assert.ok(reqs.every((r) => r.fromTodo === true));
  assert.ok(reqs.every((r) => r.status === 'open'));
  assert.deepEqual(reqs.map((r) => r.text), ['Wire up the API route', 'Add tests']);
});

test('todosToRequirements returns [] for no todos, and drops entries with empty text', () => {
  assert.deepEqual(todosToRequirements([]), []);
  assert.deepEqual(todosToRequirements(undefined), []);
  assert.deepEqual(todosToRequirements([{ id: '1', content: '  ', status: 'pending' }]), []);
});

test('auditCompletion is ok:false while any todo is pending/in_progress, even with no prompt requirements', () => {
  const todos = [{ id: '1', content: 'Finish the GPU training box setup', status: 'pending' }];
  const audit = auditCompletion([], new EvidenceLedger(), { todos });
  assert.equal(audit.ok, false);
  assert.equal(audit.unproven.length, 1);
  assert.equal(audit.unproven[0].requirement.fromTodo, true);
});

test('auditCompletion is ok:false while any todo is in_progress', () => {
  const todos = [{ id: '1', content: 'Finish the GPU training box setup', status: 'in_progress' }];
  const audit = auditCompletion([], new EvidenceLedger(), { todos });
  assert.equal(audit.ok, false);
});

test('auditCompletion is ok:true when all todos are completed or blocked', () => {
  const todos = [
    { id: '1', content: 'Write the migration', status: 'completed' },
    { id: '2', content: 'Unreachable third-party API', status: 'blocked' },
  ];
  const audit = auditCompletion([], new EvidenceLedger(), { todos });
  assert.equal(audit.ok, true);
  assert.equal(audit.unproven.length, 0);
});

test('a single passing fileless test does NOT satisfy an unfinished todo (closes the old fileless-evidence hole)', () => {
  const todos = [{ id: '1', content: 'Finish everything requested', status: 'pending' }];
  const ledger = new EvidenceLedger({ now: () => '2026-01-01T00:00:00.000Z' });
  ledger.recordTool({ name: 'run_shell', input: { command: 'npm test' } }, { exitCode: 0 });
  const audit = auditCompletion([], ledger, { todos });
  assert.equal(audit.ok, false);
});

test('explicitly declaring an unfinished todo blocked remains not_done', () => {
  const todos = [{ id: '1', content: 'Deploy to the GPU training box', status: 'pending' }];
  const audit = auditCompletion([], new EvidenceLedger(), {
    todos,
    finalAnswer: 'Unresolved: deploying to the GPU training box is blocked by missing SSH credentials.',
  });
  assert.equal(audit.ok, false);
  assert.equal(audit.unproven[0].verdict, 'not_done');
});

test('buildCompletionAuditNudge names up to 5 unfinished todo texts when the first unproven requirement is todo-derived', () => {
  const todos = Array.from({ length: 7 }, (_, i) => ({ id: String(i), content: `Step ${i + 1}`, status: 'pending' }));
  const audit = auditCompletion([], new EvidenceLedger(), { todos });
  const nudge = buildCompletionAuditNudge(audit);
  assert.match(nudge, /Your plan still has unfinished items/);
  assert.match(nudge, /Step 1/);
  assert.match(nudge, /Step 5/);
  assert.ok(!nudge.includes('Step 6'), 'nudge should cap at ~5 unfinished todo texts');
  assert.match(nudge, /update_todos/);
  assert.match(nudge, /genuinely blocked/);
});

test('buildCompletionAuditNudge still uses the generic evidence phrasing for non-todo requirements', () => {
  const reqs = extractRequirements('Implement feature X.');
  const audit = auditCompletion(reqs, new EvidenceLedger());
  const nudge = buildCompletionAuditNudge(audit);
  assert.match(nudge, /Completion audit/);
  assert.match(nudge, /lacks evidence/);
});

test('runAgentLoop runs the completion audit on a no-edit hand-back when todos remain unfinished', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-completion-audit-todo-'));
  let calls = 0;
  const provider = {
    type: 'fake',
    capabilities: { tools: true },
    async *chatStream() {
      calls += 1;
      if (calls === 1) {
        yield {
          type: 'tool_call',
          data: { id: 'c1', name: 'update_todos', input: { todos: [{ id: '1', content: 'Finish the second half', status: 'pending' }] } },
        };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
        return;
      }
      // Pure narration hand-back — no tool calls, no edits — while a todo is
      // still pending. Without the todo-aware gate this would be invisible to
      // auditFinalEditedAnswer (which used to require hadEdit).
      yield { type: 'text_delta', data: { text: 'Done with part one.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
    },
  };
  try {
    const result = await runAgentLoop('Finish everything.', {
      cwd,
      provider,
      model: 'fake',
      maxTurns: 2,
      headless: true,
    });
    assert.ok(result.completionAudit, 'completion audit should have run even though there was no edit');
    assert.equal(result.completionAudit.ok, false);
    assert.ok(result.completionAudit.unproven.some((item) => item.requirement.fromTodo));
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('runAgentLoop preserves requirement-linked edit evidence but does not infer completion', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-completion-audit-'));
  let calls = 0;
  const provider = {
    type: 'fake',
    capabilities: { tools: true },
    async *chatStream() {
      calls += 1;
      if (calls === 1) {
        yield { type: 'tool_call', data: { id: 'c1', name: 'write_file', input: { file_path: 'done.txt', content: 'ok' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
        return;
      }
      yield { type: 'text_delta', data: { text: 'Done.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
    },
  };
  try {
    const result = await runAgentLoop('Create done.txt.', {
      cwd,
      provider,
      model: 'fake',
      maxTurns: 2,
      headless: true,
    });
    // Pre-existing at HEAD this asserted success:false / stopped_early /
    // needs_user / stoppedEarly.reason:'verification_failed' — and was
    // already broken there too (HEAD actually produced the now-retired
    // 'verification_unavailable' reason string). The branch's
    // verification-outcome split (coding/goal/verification-outcome.js)
    // means an absent verifier (no_safe_verifier) is no longer a failure:
    // it is delivered_unverified with pass:true, unverified:true. No
    // verify command is configured in this fixture and the completion
    // audit itself already treats a fileless "cannot_verify" write as
    // ok:true (its own caveat: "recorded an attempt but has no
    // authoritative verification class for it") — so nothing blocks, and
    // the run legitimately finishes successfully with an honest
    // "could not independently verify" caveat appended to the answer,
    // rather than being reported as a failure.
    assert.equal(result.success, true);
    assert.equal(result.status, 'finished');
    assert.equal(result.next, 'stop');
    assert.equal(result.stoppedEarly, null);
    assert.equal(result.finalAnswerDelivered, true);
    assert.match(result.output, /Done\./);
    assert.match(result.output, /Could not independently verify/);
    const verificationGate = result.finalization.gates.find((gate) => gate.name === 'verification');
    assert.equal(verificationGate.pass, true);
    assert.equal(verificationGate.unverified, true);
    assert.equal(verificationGate.reason, 'no_verifier');
    assert.equal(result.completionAudit.ok, true);
    assert.equal(result.completionAudit.met[0].verdict, 'cannot_verify');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('runAgentLoop treats an inconclusive prose-only audit as advisory at the redrive cap', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-completion-audit-softaccept-'));
  let calls = 0;
  const provider = {
    type: 'fake',
    capabilities: { tools: true },
    async *chatStream() {
      calls += 1;
      if (calls === 1) {
        // Turn 0: an edit, so streamHadEdit becomes true for the rest of the run.
        yield { type: 'tool_call', data: { id: 'c1', name: 'write_file', input: { file_path: 'partial.txt', content: 'ok' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
        return;
      }
      // Every subsequent turn: no tool calls, and an answer that explicitly
      // declares the requirement unresolved — this fails the completion audit
      // (ok:false) on every turn with no evidence to reconcile it.
      yield { type: 'text_delta', data: { text: 'I still cannot confirm feature X works — no evidence yet.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
    },
  };
  try {
    const result = await runAgentLoop('Implement feature X and confirm it works.', {
      cwd,
      provider,
      model: 'fake',
      maxTurns: 5,
      headless: true,
      maxCompletionAuditRedrives: 1,
    });
    // The model-facing audit remains inconclusive and available as evidence,
    // but raw prompt prose is not itself a terminal authority channel.
    assert.equal(result.completionAudit.ok, false, 'the audit must remain inconclusive evidence');

    assert.ok(result.finalization, 'finalization must have run');
    const gate = result.finalization.gates.find((g) => g.name === 'completion_audit');
    assert.ok(gate, 'completion_audit gate must be present');
    assert.equal(gate.pass, true);
    assert.equal(gate.notApplicable, true);
    assert.equal(gate.detail, 'unproven prose-derived requirements');
    assert.ok(gate.evidence, 'evidence must still be attached');

    assert.ok(!(result.finalization.blockers || []).some((b) => b.name === 'completion_audit'));
    assert.equal(result.outcome, 'delivered_unverified');
    assert.equal(result.success, true);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

// anti-vacuity note: the assertion above proves the flag's only
// production-observable effect (it changes finalizeRun's real return value
// when driven through the actual orchestrator loop, no mocking of
// finalization-service). It does NOT read the `auditSoftAccepted` closure
// variable directly, because coding-orchestrator.js does not export loop
// internals — there is no smaller extractable unit that still exercises the
// real assignment site. The complementary unit test in
// coding-finalization-service.test.js proves "flag true => gate passes" in
// isolation; this test proves the flag is the one the production loop
// actually sets, by observing its effect end to end.
