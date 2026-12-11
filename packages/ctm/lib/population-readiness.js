'use strict';

// The readiness vocabulary and
// the ONE ordered readiness check chain, split out of lib/population-data.js (a mechanical move — the
// code, its order and its semantics are unchanged; population-data.js re-exports both names so its own
// public surface is identical). This module is a pure function of plain facts: no DB, no network, no
// clock, no module state.

// The CLOSED vocabulary of readiness details. `readyReason` names the CLASS of the failure ("why is this
// box not ready?"), which is all it ever said; several DIFFERENT checks share one reason, so a bare
// reason cannot tell an operator which of the sixteen checks actually failed — which is exactly the
// question ("the box is not ready" — which proof is missing?). `readyDetail` names
// the CHECK.
//
// ONE member per check, in the chain's own order. The list is the whole vocabulary: a producer may
// return a member of it or `null` (a READY box — including the two success exits, which are not
// failures), and never a free-text sentence, a host, a path or a code.
const READY_DETAILS = Object.freeze([
  'unconfigured',
  'stopped',
  'plan_missing',
  'plan_invalid',
  'digest_missing',
  'memory_home_fence',
  'local_home_brain_unverified',
  'local_home_conversation_unverified',
  'home_brain_unverified',
  'primary_ack_lost',
  'own_upload_brain_caught_up',
  'own_upload_brain_digest',
  'own_upload_conversation_caught_up',
  'own_upload_conversation_digest',
  'replica_brain_catching_up',
  'replica_conversation_catching_up',
]);

/**
 * The ONE ordered readiness check chain, `{ reason, detail }`.
 *
 * `reason` is the value the producer has always reported and is BYTE-IDENTICAL to the inline chain it
 * replaced: the same checks, in the same order, with the same early exits — including the two SUCCESS
 * exits (`per_node_verified` for a verified primary, and for a non-primary that is not a replica
 * holder), which report `detail: null` because nothing failed.
 *
 * `facts` is a plain view of the live state the caller reads at call time:
 *   configured, stopped, role, plan, digest   — the runtime facts, already normalized by the caller;
 *   homeFenceOk / acknowledged / isReplicaHolder — LAZY predicates (they read facades), so they are
 *     consulted only after every earlier check passed — the call order and call count of the inline
 *     chain are preserved;
 *   ownUpload, replica — the live proof records, read directly (the caller closes over them).
 *
 * Every check names itself from `READY_DETAILS`; nothing here touches the network, the DB or a clock.
 */
function readyVerdict(facts = {}) {
  const { configured, stopped, role, plan, digest, ownUpload, replica } = facts;
  const primary = role === 'primary';
  const homeVerified = (domain) => ownUpload[domain].homeVerified === true && ownUpload[domain].digest === digest;
  // `_isReplicaHolder` is a facade read and the inline chain consulted it at most ONCE per verdict;
  // memoize so the two replica checks cannot double-read it.
  let holder = null;
  const holdsReplica = () => {
    if (holder === null) holder = typeof facts.isReplicaHolder === 'function' && facts.isReplicaHolder() === true;
    return holder;
  };
  const checks = [
    { when: () => true, fails: () => !configured, reason: 'unconfigured', detail: 'unconfigured' },
    { when: () => true, fails: () => stopped === true, reason: 'stopped', detail: 'stopped' },
    { when: () => true, fails: () => !plan, reason: 'invalid_configuration', detail: 'plan_missing' },
    { when: () => true, fails: () => plan.ok !== true, reason: 'invalid_configuration', detail: 'plan_invalid' },
    { when: () => true, fails: () => !digest, reason: 'unconfigured', detail: 'digest_missing' },
    { when: () => true, fails: () => typeof facts.homeFenceOk !== 'function' || facts.homeFenceOk() !== true, reason: 'memory_home_unverified', detail: 'memory_home_fence' },
    { when: () => primary, fails: () => !homeVerified('brain'), reason: 'local_home_unverified', detail: 'local_home_brain_unverified' },
    { when: () => primary, fails: () => !homeVerified('conversation'), reason: 'local_home_unverified', detail: 'local_home_conversation_unverified' },
    { when: () => !primary, fails: () => !homeVerified('brain'), reason: 'memory_home_unverified', detail: 'home_brain_unverified' },
    { when: () => !primary, fails: () => typeof facts.acknowledged !== 'function' || facts.acknowledged() !== true, reason: 'primary_ack_lost', detail: 'primary_ack_lost' },
    { when: () => !primary, fails: () => ownUpload.brain.caughtUp !== true, reason: 'own_upload_catching_up', detail: 'own_upload_brain_caught_up' },
    { when: () => !primary, fails: () => ownUpload.brain.digest !== digest, reason: 'own_upload_catching_up', detail: 'own_upload_brain_digest' },
    { when: () => !primary, fails: () => ownUpload.conversation.caughtUp !== true, reason: 'own_upload_catching_up', detail: 'own_upload_conversation_caught_up' },
    { when: () => !primary, fails: () => ownUpload.conversation.digest !== digest, reason: 'own_upload_catching_up', detail: 'own_upload_conversation_digest' },
    { when: () => !primary && holdsReplica(), fails: () => replica.brain.complete !== true || replica.brain.digest !== digest, reason: 'replica_catching_up', detail: 'replica_brain_catching_up' },
    { when: () => !primary && holdsReplica(), fails: () => replica.conversation.complete !== true || replica.conversation.digest !== digest, reason: 'replica_catching_up', detail: 'replica_conversation_catching_up' },
  ];
  for (const check of checks) {
    if (!check.when()) continue;
    if (check.fails()) return { reason: check.reason, detail: check.detail };
  }
  return { reason: 'per_node_verified', detail: null };
}

module.exports = { READY_DETAILS, readyVerdict };
