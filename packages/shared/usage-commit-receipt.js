'use strict';

// A resolved promise or a batch count is not evidence that these exact inputs
// committed. Producers retain their outbox until every disposition is verified.
const DISPOSITIONS = new Set(['inserted', 'duplicate', 'fenced_skipped']);
const EVIDENCE = new Set(['attached', 'missing', 'not_applicable']);
const safeCount = (value) => Number.isSafeInteger(value) && value >= 0;
const boundedId = (value) => typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 160 && !/[\x00-\x1f\x7f]/.test(value);
const fail = (reason) => ({ valid: false, code: 'USAGE_COMMIT_RECEIPT_INVALID', reason });

function validateCommittedUsageReceipt(receipt, observations, { contentGeneration = null } = {}) {
  if (!Array.isArray(observations) || observations.length > 500) return fail('invalid_inputs');
  if (!receipt || receipt.receipt_schema_version !== 3 || !safeCount(receipt.revision)
    || !safeCount(receipt.inserted) || !safeCount(receipt.duplicates) || !safeCount(receipt.fenced_skipped)
    || !Array.isArray(receipt.conflicts) || receipt.conflicts.length
    || !Array.isArray(receipt.dispositions) || receipt.dispositions.length !== observations.length) return fail('incomplete_receipt');
  const counts = { inserted: 0, duplicate: 0, fenced_skipped: 0 };
  const seen = new Set();
  for (const disposition of receipt.dispositions) {
    if (!disposition || !Number.isSafeInteger(disposition.inputIndex) || disposition.inputIndex < 0
      || disposition.inputIndex >= observations.length || seen.has(disposition.inputIndex)) return fail('invalid_input_index');
    seen.add(disposition.inputIndex);
    const input = observations[disposition.inputIndex];
    const sourceRevision = input?.source_revision ?? input?.revision ?? 1;
    const generation = input?.content_generation ?? contentGeneration;
    if (disposition.source !== input?.source || disposition.sourceRecordId !== (input?.source_record_id ?? input?.id)
      || disposition.sourceRevision !== sourceRevision || disposition.generation !== generation) return fail('identity_mismatch');
    if (!DISPOSITIONS.has(disposition.disposition) || !EVIDENCE.has(disposition.evidenceStatus)) return fail('invalid_disposition');
    counts[disposition.disposition] += 1;
    if (disposition.disposition === 'fenced_skipped') {
      if (!Object.hasOwn(disposition, 'fenceGeneration') || (disposition.fenceGeneration !== null && !safeCount(disposition.fenceGeneration))) return fail('missing_fence_proof');
      if (generation !== null && disposition.fenceGeneration !== null && generation > disposition.fenceGeneration) return fail('fence_does_not_cover_input');
      if (disposition.evidenceStatus === 'attached') return fail('fenced_price_claim');
    } else if (!boundedId(disposition.observationId) || !Number.isSafeInteger(disposition.envelopeRevision)
      || disposition.envelopeRevision < 1 || (input?.observation_type === 'attempt' && disposition.attemptId !== input.attempt_id)) return fail('missing_commit_identity');
  }
  if (counts.inserted !== receipt.inserted || counts.duplicate !== receipt.duplicates || counts.fenced_skipped !== receipt.fenced_skipped) return fail('aggregate_mismatch');
  return { valid: true, revision: receipt.revision, dispositions: receipt.dispositions };
}

module.exports = { validateCommittedUsageReceipt };
