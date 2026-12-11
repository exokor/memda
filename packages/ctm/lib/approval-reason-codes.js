'use strict';

// The closed reason enum every not-handled approval-check outcome must draw from.
// A bare `return false`/`return null` with no reason is exactly the failure
// mode this file exists to make impossible. Every key here
// carries a `surface` (where a human ever sees it) and a `text` (what they
// read) — `surface:'none'` means auto-retryable/sub-second and must never
// page a human.
//
// `headless_writes_pending` is deliberately NOT a key: `writesPending` is
// advisory-only, so "writes pending" can never itself be a reason a prompt was
// not delivered (that was the root cause).

const APPROVAL_REASON = Object.freeze({
  // deliverable evidence
  same_prompt: { surface: 'none', text: '' },
  // evidence failures (pre-write, retryable within budget)
  prompt_not_stable: { surface: 'chip', text: 'approval evidence did not stabilize; no answer sent' },
  headless_snapshot_timeout: { surface: 'chip', text: 'terminal mirror did not answer in time' },
  headless_mirror_missing: { surface: 'chip', text: 'no terminal mirror for this session' },
  revalidation_mismatch: { surface: 'none', text: 'prompt changed before delivery' },
  // terminal, non-retryable
  host_contract_mismatch: { surface: 'chip', text: 'session host runs an older CTM build — resume the session' },
  approval_budget_exhausted: { surface: 'chip', text: 'could not confirm the prompt within the delivery budget' },
  lease_or_writer_rejected: { surface: 'chip', text: 'keystroke refused (user typing or lease expired)' },
  transition_unverified: { surface: 'chip', text: 'sent the answer but the terminal did not advance' },
  breaker_open: { surface: 'chip', text: 'auto-approve paused after repeated failures' },
  // The token bucket running dry is NOT the breaker being
  // open — the breaker's state machine is still `closed`. Folding
  // `bucket_empty` into `breaker_open` told a human "paused after repeated
  // failures" when nothing had failed. Its own key, its own text.
  attempts_exhausted: { surface: 'chip', text: 'auto-approve attempts exhausted for this prompt; retry or approve manually' },
  // The fast-path outcome when a human has paused
  // auto-approve for this session via the delivery_blocked chip's "Pause
  // auto-approve" action. Not a failure mode — a deliberate opt-out — but it
  // still needs a human-visible reason (every not-handled outcome is
  // reasoned) rather than a silent skip.
  auto_paused: { surface: 'chip', text: 'auto-approve paused for this session' },
  policy_ask: { surface: 'pending', text: 'needs your review' },
  policy_deny: { surface: 'pending', text: 'blocked by rule' },
  plan_approval: { surface: 'none', text: '' },
  dedup_window: { surface: 'none', text: '' },
  provider_parse_failed: { surface: 'log', text: '' },
  provider_not_approved: { surface: 'log', text: '' },
  // The provider widget parsed, but the question..last-option
  // block could not be scoped out of it (e.g. a duplicate widget on screen) —
  // logged only; the caller falls back to comparing the whole viewport fp.
  approval_block_unscoped: { surface: 'log', text: 'provider widget parsed but no approval block could be scoped' },
  process_gone: { surface: 'none', text: '' },
  // The server/approvals.js back-compat shim for one
  // release — a boolean `handleApprovalCheck` result (an old caller, or a
  // provider-lane not yet migrated) is wrapped as { handled, reasonCode:
  // 'legacy_boolean' }. Logged only; never a human-facing surface.
  legacy_boolean: { surface: 'log', text: '' },
  // A handleApprovalCheck promise
  // that never settled hit the hard APPROVER_CHECK_DEADLINE_MS deadline —
  // the not-handled path runs on this synthetic outcome instead of wedging
  // the session's approver (`buf.reviewing`) forever.
  check_timeout: { surface: 'chip', text: 'auto-approve did not finish deciding in time; retry or approve manually' },
  // A supplied runtime identity whose ledger row is already
  // terminal, or whose terminal probe could not be verified — logged only, so
  // the released episode's own audit trail carries the real reason instead of
  // reusing 'revalidation_mismatch' for a dead identity.
  runtime_episode_terminal:   { surface: 'log', text: 'stale approval identity was terminal; released' },
  runtime_episode_unverified: { surface: 'log', text: 'approval identity could not be verified against the ledger' },
  // Registered now,
  // nothing emits them yet — the auto-allow/deny paths will use
  // these keys as their own outward reasonCode.
  clause_allow: { surface: 'log', text: 'allowed by a per-clause user-allow rule' },
  read_only_allow: { surface: 'log', text: 'allowed as a read-only class command' },
  in_scope_write_allow: { surface: 'log', text: 'allowed as an in-scope write' },
  verifier_real_world_harm: { surface: 'chip', text: 'verifier judged this command real-world harmful' },
  verifier_offgoal_side_effect: { surface: 'chip', text: 'verifier judged this command off-goal with side effects' },
  protected_path_write: { surface: 'chip', text: 'write targets a protected path' },
  // A write that only
  // touches the VERIFIER tier of the protected registry (skills/commands/agents/workflows).
  protected_path_verified: { surface: 'log', text: 'protected write approved by the verifier (on-goal skill/command edit)' },
  // The lead-work denies.
  lead_long_command: { surface: 'chip', text: 'lead ran a full suite or gate itself: delegate it' },
  lead_self_edit_budget: { surface: 'chip', text: 'lead self-edit budget reached without a delegation' },
  deferred_to_native_mode: { surface: 'log', text: 'deferred to the native permission mode' },
  // A non-objective 'ask' escalation in a `bypassPermissions` session —
  // the session itself already bypasses all permission checks, so CTM allows rather than
  // parking (parking would be MORE restrictive than the mode the human chose).
  bypass_mode_allow: { surface: 'log', text: 'bypassPermissions mode — CTM deferred to allow' },
});

// Transport-internal evidence codes -- diagnostic strings passed as `evidenceCode`
// deep inside the sample/deliver/verify pipeline (lib/pty-approval-scheduler.js,
// lib/approval-broker.js, lib/headless-term-service.js, approval-agent.js)
// that are NEVER returned to a caller as `handleApprovalCheck`'s outward
// `reasonCode`, and never reach a human surface (surface is always 'none').
// Accepts a code here as an alternative to being an APPROVAL_REASON key.
//
// Every one of these is a diagnostic string consumed
// only by the delivery pipeline itself — none of them is ever the value
// `handleApprovalCheck`/`handleApprovalRescueCandidate` hand back as their
// OWN outward `reasonCode` (those call sites always pick a literal enum key,
// e.g. 'transition_unverified'/'approval_budget_exhausted'/'breaker_open',
// never forward one of these verbatim), so none gets promoted into
// APPROVAL_REASON. Grouped by where they originate:
const INTERNAL_EVIDENCE_CODES = Object.freeze(new Set([
  // approval-agent.js: classifyProviderInteraction()'s own diagnosis of WHY a
  // viewport didn't classify as an approval — logged/recorded, never surfaced.
  'provider_unregistered', 'provider_classifier_failed', 'provider_mismatch',
  // approval-agent.js: _requestHeadlessSnapshot's synchronous-postMessage-throw
  // evidence code (mapped one layer up to the enum key headless_mirror_missing
  // — this is the PRE-mapping internal code itself).
  'headless_snapshot_post_failed',
  // approval-agent.js's own marker for "this evidence came
  // from the CURRENT headless frame" — the positive counterpart of
  // headless_mirror_missing, ridden along on the sample's evidenceCode and
  // never returned outward. Previously undocumented.
  'headless_current_frame',
  // lib/pty-approval-scheduler.js: the sampler's own defaults when a sample
  // answered with neither a snapshot evidenceCode nor a stable prompt — the
  // outward reasonCode stays approval_budget_exhausted/prompt_not_stable.
  'preflight_unavailable',
  // lib/pty-approval-scheduler.js: the terminal fallback transition's own
  // resolved/unavailable markers, synthesized only when no provider
  // verifyTransition evidence exists at all.
  'provider_resolved', 'provider_unavailable',
  // approval-agent.js/lib/pty-approval-scheduler.js: sendApprovalKeystroke's
  // internal delivery evidence — 'sent'/'not_sent'/'unknown' state plus
  // retryClass is what the broker/scheduler actually act on; these strings
  // are diagnostic detail riding along on evidenceCode.
  'provider_input_executed', 'writer_callback_failed',
  // approval-agent.js: lower-level provider-interaction plumbing evidence
  // (executeApprovedProviderInteraction's own early-exit reasonCodes, and the
  // reviewer-stub's internal handoff code) — never handleApprovalCheck's own
  // outward reasonCode.
  'prompt_mismatch', 'provider_option_unavailable', 'manual_review_required',
  // approval-agent.js: _recordAdmission-only bookkeeping codes for the
  // repeat-escalation withhold path (not itself a not-handled
  // outcome reasonCode).
  'policy_escalated', 'repeat_escalated',
  // lib/pty-approval-scheduler.js/lib/approval-broker.js: the transport-level
  // "ran out of wall-clock budget mid-sample/mid-deliver" and "no
  // transition evidence at all" markers that feed the broker's own retry/
  // terminal decisions — the OUTWARD reasonCode is always
  // approval_budget_exhausted/transition_unverified, never these directly.
  'approval_deadline_exceeded', 'transition_evidence_unavailable',
  // lib/pty-approval-scheduler.js: a second (joined) caller's own diagnostic
  // for "another attempt already owns this episode" — outward status is
  // 'skipped-stale', this is just the paired transition.evidenceCode.
  'episode_joined',
  // lib/approval-broker.js: the broker's own built-in fallback defaults for
  // an adapter that doesn't supply sampleEvidence/deliver/waitForResolution/
  // reviewer, and its delivery-state contract-violation guard — none of
  // which the PTY adapter (the only caller wired to a human surface) ever
  // triggers in practice, but they are still live code paths.
  'reviewer_unavailable', 'structured_request', 'delivery_unavailable',
  'delivery_result_invalid', 'provider_resolution_unavailable',
  // The broadened matcher now also reads codes out of
  // conditional/fallback expressions (`?:`, `||`), which surfaced this second
  // group of broker-internal error/short-circuit markers. Every one is an
  // adapter-callback failure or a sample-shape diagnosis consumed only by the
  // broker's own retry/terminal decision — never handleApprovalCheck's own
  // outward reasonCode, never a human surface.
  'reviewer_failed', 'reviewer_denied', 'snapshot_failed', 'snapshot_invalid',
  'snapshot_missing', 'callback_not_run', 'delivery_failed',
  'provider_resolution_failed', 'missing', 'none',
  // approval-agent.js: _recordClassifiedAdmission's own classification
  // outcomes for the admission telemetry table (a partial/admitted provider
  // interaction), not a delivery reason.
  'provider_partial', 'provider_admitted',
]));

function isApprovalReason(code) {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(APPROVAL_REASON, code);
}

function reasonSurface(code) {
  return isApprovalReason(code) ? APPROVAL_REASON[code].surface : 'none';
}

module.exports = { APPROVAL_REASON, isApprovalReason, reasonSurface, INTERNAL_EVIDENCE_CODES };
