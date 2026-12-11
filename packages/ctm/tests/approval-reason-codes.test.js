'use strict';

// Enum closure + surfaces.

const { describe, it } = require('node:test');
const assert = require('node:assert');

const { APPROVAL_REASON, isApprovalReason, reasonSurface, INTERNAL_EVIDENCE_CODES } = require('../lib/approval-reason-codes');

const EXPECTED_KEYS = [
  'same_prompt',
  'prompt_not_stable',
  'headless_snapshot_timeout',
  'headless_mirror_missing',
  'revalidation_mismatch',
  'host_contract_mismatch',
  'approval_budget_exhausted',
  'lease_or_writer_rejected',
  'transition_unverified',
  'breaker_open',
  'auto_paused',
  'policy_ask',
  'policy_deny',
  'plan_approval',
  'dedup_window',
  'provider_parse_failed',
  'provider_not_approved',
  // The provider widget parsed, but no question..last-option
  // block could be scoped out of it (e.g. a duplicate widget) — logged only,
  // the caller falls back to the viewport fence.
  'approval_block_unscoped',
  'process_gone',
  'legacy_boolean',
  // The token bucket running dry is its own fact, not
  // `breaker_open` (the state machine is still closed).
  'attempts_exhausted',
  // A handleApprovalCheck promise that never settled hit the
  // hard APPROVER_CHECK_DEADLINE_MS deadline.
  'check_timeout',
  // A supplied runtime identity whose ledger row is
  // already terminal, or whose terminal probe could not be verified.
  'runtime_episode_terminal',
  'runtime_episode_unverified',
  // Registered
  // now, nothing emits them yet — the auto-allow/deny paths that
  // will use these keys as their own outward reasonCode.
  'clause_allow',
  'read_only_allow',
  'in_scope_write_allow',
  'verifier_real_world_harm',
  'verifier_offgoal_side_effect',
  'protected_path_write',
  'protected_path_verified',
  'deferred_to_native_mode',
  // bypassPermissions-mode non-objective asks are allowed, not parked.
  'bypass_mode_allow',
  // Task-level routing: the two lead-work hard denies.
  'lead_long_command',
  'lead_self_edit_budget',
];

const VALID_SURFACES = new Set(['none', 'log', 'chip', 'pending']);

describe('approval-reason-codes', () => {
  it('exports exactly the closed enum keys from the spec, no more no less', () => {
    assert.deepStrictEqual(Object.keys(APPROVAL_REASON).sort(), [...EXPECTED_KEYS].sort());
  });

  it('does not include headless_writes_pending — writesPending is advisory, never a reason', () => {
    assert.strictEqual('headless_writes_pending' in APPROVAL_REASON, false);
  });

  it('is frozen (closed enum, cannot be mutated at runtime)', () => {
    assert.strictEqual(Object.isFrozen(APPROVAL_REASON), true);
    assert.throws(() => { APPROVAL_REASON.new_code = { surface: 'none', text: '' }; }, undefined);
    assert.strictEqual('new_code' in APPROVAL_REASON, false);
  });

  it('every entry has a valid surface and a string text', () => {
    for (const [code, entry] of Object.entries(APPROVAL_REASON)) {
      assert.ok(VALID_SURFACES.has(entry.surface), `${code} has invalid surface ${entry.surface}`);
      assert.strictEqual(typeof entry.text, 'string', `${code}.text must be a string`);
    }
  });

  it('legacy_boolean surfaces to log only', () => {
    assert.strictEqual(APPROVAL_REASON.legacy_boolean.surface, 'log');
  });

  describe('isApprovalReason', () => {
    it('is true for every enum key', () => {
      for (const code of EXPECTED_KEYS) assert.strictEqual(isApprovalReason(code), true, code);
    });
    it('is false for unknown codes, non-strings, and headless_writes_pending', () => {
      assert.strictEqual(isApprovalReason('headless_writes_pending'), false);
      assert.strictEqual(isApprovalReason('not_a_real_code'), false);
      assert.strictEqual(isApprovalReason(undefined), false);
      assert.strictEqual(isApprovalReason(null), false);
      assert.strictEqual(isApprovalReason(42), false);
    });
  });

  describe('reasonSurface', () => {
    it('returns the declared surface for every enum key', () => {
      for (const code of EXPECTED_KEYS) {
        assert.strictEqual(reasonSurface(code), APPROVAL_REASON[code].surface, code);
      }
    });
    it("returns 'none' for an unknown code", () => {
      assert.strictEqual(reasonSurface('not_a_real_code'), 'none');
    });
    it("surface:'none' reason codes never publish a human-facing frame (the surface depends on this)", () => {
      const noneCodes = Object.entries(APPROVAL_REASON).filter(([, v]) => v.surface === 'none').map(([k]) => k);
      // Sanity: the auto-retryable/sub-second codes are all 'none'.
      for (const code of ['same_prompt', 'revalidation_mismatch', 'plan_approval', 'dedup_window', 'process_gone']) {
        assert.ok(noneCodes.includes(code), `${code} expected surface 'none'`);
      }
    });
  });

  // Controller ruling on the lint review: a code accepted
  // by the lint's enum-closure check may be EITHER an APPROVAL_REASON key OR
  // listed by name in INTERNAL_EVIDENCE_CODES (transport-internal, surface
  // none, never returned as a reasonCode). This set was left EMPTY;
  // the audit covered every non-enum evidenceCode string the lint found and
  // listed each by name here — this file pins the export's shape AND its
  // now-populated contents so a silent, undocumented addition/removal/
  // deletion is caught.
  describe('INTERNAL_EVIDENCE_CODES', () => {
    it('is exported as a frozen Set', () => {
      assert.ok(INTERNAL_EVIDENCE_CODES instanceof Set, 'must be a Set');
      assert.strictEqual(Object.isFrozen(INTERNAL_EVIDENCE_CODES), true, 'must be frozen');
    });

    // The audit of the lint's ~20 non-enum findings listed each
    // one here by name (lib/approval-reason-codes.js's own header comment
    // carries the per-code rationale) — this pins the exact populated set so
    // a silent, undocumented addition or removal is caught.
    it('is populated by name — every listed code is a real, non-empty string', () => {
      assert.ok(INTERNAL_EVIDENCE_CODES.size > 0, 'the audit must have listed at least one internal code');
      for (const code of INTERNAL_EVIDENCE_CODES) {
        assert.strictEqual(typeof code, 'string');
        assert.ok(code.length > 0);
      }
    });

    it('contains exactly the audited codes', () => {
      const expected = [
        'provider_unregistered', 'provider_classifier_failed', 'provider_mismatch',
        'headless_snapshot_post_failed',
        'provider_input_executed', 'writer_callback_failed',
        'prompt_mismatch', 'provider_option_unavailable', 'manual_review_required',
        'policy_escalated', 'repeat_escalated',
        'approval_deadline_exceeded', 'transition_evidence_unavailable',
        'episode_joined',
        'reviewer_unavailable', 'structured_request', 'delivery_unavailable',
        'delivery_result_invalid', 'provider_resolution_unavailable',
        // The broadened matcher now reads codes out of
        // conditional/fallback expressions too, which surfaced these
        // transport-internal markers that had never been audited.
        'headless_current_frame', 'preflight_unavailable',
        'provider_resolved', 'provider_unavailable',
        'reviewer_failed', 'reviewer_denied', 'snapshot_failed', 'snapshot_invalid',
        'snapshot_missing', 'callback_not_run', 'delivery_failed',
        'provider_resolution_failed', 'missing', 'none',
        'provider_partial', 'provider_admitted',
      ];
      assert.deepStrictEqual([...INTERNAL_EVIDENCE_CODES].sort(), expected.sort());
    });

    it('never overlaps APPROVAL_REASON — a code is one or the other, not both', () => {
      for (const code of INTERNAL_EVIDENCE_CODES) {
        assert.strictEqual(isApprovalReason(code), false, `${code} is in both INTERNAL_EVIDENCE_CODES and APPROVAL_REASON`);
      }
    });
  });
});
