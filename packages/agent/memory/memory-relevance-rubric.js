'use strict';

// The ONE source of the relevance vocabulary.
//
// The relevance label set and the plain-language definition of each label are shared by TWO prompts that
// must never disagree about what a label means: the offline memory judge's own `RUBRIC`
// (`memory-judge.js`) and the pre-injection verifier's `VERIFIER_SYSTEM` (`memory-verifier.js`). Both
// `require` this file, so a label can never drift between the rubric that produced the offline
// measurement and the prompt the verifier actually ships.
//
// It is a LEAF — it requires NOTHING, and imports no model layer. That is the point: the verifier can
// reach the shared text WITHOUT depending on the judge module. `memory-judge.js` sits inside the
// repository's largest require-graph cycle (it reaches the brain, the scheduler and the CTM client), so an
// edge from the verifier to the judge would pull the verifier into that cycle and break the test-reach
// ratchet (`tools/test-reach-lint.js`). Requiring only this leaf keeps the verifier's reach bounded. The
// judge re-exports both names, so no existing caller of the judge changes.

// The closed label set. The judge's `parseAnswer` and the verifier's
// `_parseDecisions` both read THIS array, so the two prompts can never drift from one another.
const RELEVANCE_LABELS = Object.freeze(['relevant', 'partial', 'irrelevant', 'stale_or_wrong']);

// The relevance label definitions, spelled ONCE. The judge's `RUBRIC` embeds this clause byte for byte
// (RUBRIC's sha256 is pinned by tests/memory-verifier.test.js) and the verifier's `VERIFIER_SYSTEM`
// reuses it verbatim.
const RELEVANCE_DEFINITIONS = 'relevance = relevant (directly bears on what the prompt asks), partial '
  + '(related but not needed), irrelevant (unrelated), stale_or_wrong (bears on the prompt but is '
  + 'outdated or contradicted by the prompt/reply).';

// The ONE label the 80% target counts. Every
// consumer that decides whether a note was good — the automatic-surface suppression gate, the replay
// metrics' target metric, the go/no-go TARGET line — reads this instead of spelling its own "useful"
// set. `relevant` alone is the target; the relevant+partial "useful" rate is printed only as secondary.
const TARGET_RELEVANCE = 'relevant';

/** @param {unknown} label @returns {boolean} true only for the one label the 80% target counts */
function isTargetRelevant(label) {
  return label === TARGET_RELEVANCE;
}

module.exports = {
  RELEVANCE_LABELS,
  RELEVANCE_DEFINITIONS,
  TARGET_RELEVANCE,
  isTargetRelevant,
};
