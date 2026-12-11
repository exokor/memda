'use strict';
// The admission-facts cluster, extracted from lib/landing/merge-first.js so that file
// keeps headroom under lint/file-size.config.json's 1500-line cap. Behaviour-free move: the four
// declarations below are the ones merge-first.js carried, byte for byte — it re-exports the two it
// publishes (`admissionFacts`, `recordAdmission`) by identity, from its own call sites.

const queue = require('./queue');
const train = require('./train');
const proof = require('./proof');
const { gatesHash } = require('./config');
const landFirst = require('./land-first');
const { lintFacts } = require('./lint-facts');
const failureIdentity = require('./failure-identity');

// The proof key this landing cites: the exact `(tree(tip), tree(first parent))` pair the author's own
// commit gate wrote, with `recorded` saying whether that pair is in the store. `null` when
// git cannot name the pair — reported as such, never invented.
function proofKeyOf(workdir, root, job, hash) {
  const key = proof.commitProofKey(workdir, job.tip);
  if (!key || !key.planBaseTree) return null;
  return { ...key, gatesHash: hash, commit: job.tip, recorded: Boolean(proof.readProof(root, { ...key, gatesHash: hash })) };
}

// (a) + (b), from the repository alone: does this member's tip merge cleanly onto the target AS IT IS
// NOW (`train.buildTrain`, the train's own merge code), and does the proof chain for the tip hold?
function admissionFacts({ workdir, root, job, config }) {
  let built;
  try {
    built = train.buildTrain(workdir, config.target, job);
  } catch (error) {
    /* REPORT: git could not build the train (a missing tip, a deleted ref) — not admissible, and the
       gate-first path is where that refusal is surfaced with its own error code */
    return { ok: false, reason: 'merge_unavailable', detail: error.code || error.message };
  }
  if (built.kind === 'conflict') return { ok: false, reason: 'conflict', paths: built.conflicts };
  if (built.kind !== 'train') return { ok: false, reason: built.kind };
  const hash = gatesHash(config.gates);
  const chain = proof.proofChain(workdir, root, { base: built.base, tip: job.tip, gatesHash: hash, jobId: job.id });
  const facts = { ok: true, base: built.base, tree: built.tree, train: built.train, checked: chain.checked, proof: proofKeyOf(workdir, root, job, hash) };
  if (!chain.ok && !landFirst.proofRequired()) {
    // Under land-first the proof chain is EVIDENCE recorded on the admission row, never a
    // condition. The fields stay exactly as the refusal wrote them — `proven: false` plus "how
    // many, and which" — so a reader sees the same cohort it always did, on a row that landed.
    return { ...facts, proven: false, missing: chain.missing.length, missingOids: chain.missing.slice(0, 20) };
  }
  if (!chain.ok) {
    // The row names the commits that are unproven, not only how many — 20 is
    // the whole answer for every observed cohort and a bound on a row a reader parses.
    return { ok: false, reason: chain.checked === 0 ? 'no_proof' : 'unproven_commits', missing: chain.missing.length, missingOids: chain.missing.slice(0, 20) };
  }
  return { ...facts, proven: true };
}

// One metrics row per admission (the evidence): the member, its verdict, the proof key it was
// admitted on, and which lint phases ran.
// The `lint_inconclusive` retry bound (INCONCLUSIVE_LIMIT and its two readers) lives in merge-first-tests.js.

// The four-way verdict, the reason that explains a fallback, and the commit
// oids the proof chain was missing. `reason` is `outcome.reason` when the caller passed one — a
// `not_admitted` member MUST pass one, or its row is exactly the null-reason row that is removed — and an
// `ejected` member with no reason of its own is the `lint_new` case this module has always written.
// `missing` rides only when the caller has a list: an absent field is "not about a chain", never `[]`.
// Queue self-heal: the two receipts the
// admission-rule registry writes — a member a rule did not judge because the change repairs that rule, and
// a member kept while that rule's breaker is open — get their own verdicts (never `other`), and carry the
// fact that explains them (`paths` / `breakerId`).
const ADMISSION_VERDICTS = Object.freeze({ landed: 'ADMITTED', ejected: 'EJECTED', refused: 'REFUSED', not_admitted: 'GATE_FIRST', bypassed_self_repair: 'BYPASSED_SELF_REPAIR', suspended: 'SUSPENDED' });
function recordAdmission(root, job, outcome) {
  queue.recordAdmissionMetric(root, {
    jobId: job.id,
    tip: job.tip,
    verdict: ADMISSION_VERDICTS[outcome.status] || 'other',
    reason: outcome.reason === undefined || outcome.reason === null ? (outcome.status === 'ejected' ? 'lint_new' : null) : outcome.reason,
    ...(outcome.missing === undefined || outcome.missing === null ? {} : { missing: outcome.missing }),
    // The owned paths the refresh pass regenerated on this train: present only on an
    // ADMITTED row whose train the pass remade, so an absent field is "no refresh pass changed
    // anything", never `[]`.
    ...(Array.isArray(outcome.refreshPaths) && outcome.refreshPaths.length ? { refreshPaths: outcome.refreshPaths } : {}),
    base: outcome.facts ? outcome.facts.base : null,
    train: outcome.facts ? outcome.facts.train : null,
    proof: (outcome.facts && outcome.facts.proof) || null,
    ...(outcome.facts && Array.isArray(outcome.facts.paths) ? { paths: outcome.facts.paths } : {}),
    ...(outcome.facts && outcome.facts.breakerId !== undefined ? { breakerId: outcome.facts.breakerId } : {}),
    lints: outcome.lints ? outcome.lints.entries.map((entry) => entry.phase) : [],
    ...(outcome.lints ? lintFacts(outcome.lints) : {}),
    // Test evidence: present only on a row whose admission ran the combination test pass, so an
    // absent field is "no test pass ran" (the flag off, or a train that had nothing new to test).
    ...(outcome.tests ? { tests: outcome.tests } : {}),
    seconds: outcome.seconds === undefined ? null : outcome.seconds,
    ...(outcome.identities ? { identities: outcome.identities.map(failureIdentity.identityKey) } : {}),
    // Under land-first the row says whether the proof chain HELD — the one
    // field that tells a land-first row from a proof-gated one — and that it was a land-first landing
    // at all. Absent (never `false`) when the caller did not pass them, so `LAND_FIRST=0` rows are
    // byte-for-byte today's.
    ...(outcome.proven === undefined ? {} : { proven: outcome.proven }),
    ...(outcome.landFirst === undefined ? {} : { landFirst: outcome.landFirst }),
  });
}

module.exports = { proofKeyOf, admissionFacts, ADMISSION_VERDICTS, recordAdmission };
