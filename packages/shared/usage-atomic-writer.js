'use strict';

const { createUsageStore } = require('./usage-store');
const { createUsageReportingStore } = require('./usage-reporting-store');
const { normalizeTokenUsage } = require('./usage-contract');
const { createTariffSnapshot, priceCanonicalUsage } = require('./usage-pricing');
const { createCanonicalCallId } = require('./usage-structured-facts');
const { writeVerifiedCallLinks } = require('./usage-call-links');

const MAX_ROWS = 500;
const MAX_BYTES = 2 * 1024 * 1024;
const conflict = (message, details = {}) => Object.assign(new Error(message), { code: 'USAGE_ATOMIC_CONFLICT', ...details });
const DERIVED_PRICING_METADATA = ['tariff_snapshot_id', 'tariff_source', 'derived_rates', 'priced_components', 'unpriced_reason'];

function replayMetadata(raw, replay) {
  const supplied = raw.accounting_metadata || raw.metadata;
  const incoming = supplied || {};
  const committed = replay.accounting_metadata_json ? JSON.parse(replay.accounting_metadata_json) : {};
  const metadata = { ...incoming };
  for (const field of DERIVED_PRICING_METADATA) {
    if (Object.hasOwn(committed, field)) metadata[field] = committed[field];
    else delete metadata[field];
  }
  return Object.keys(metadata).length ? metadata : null;
}

function reuseCommittedPricing(raw, replay) {
  const row = { ...raw, revision: replay.revision, currency: replay.currency, known_cost_decimal: replay.known_cost_decimal,
    pricing_complete: replay.pricing_complete == null ? null : !!replay.pricing_complete, cost_usd: replay.cost_usd, pricing_basis: replay.pricing_basis,
    accounting_metadata: replayMetadata(raw, replay) };
  delete row.metadata;
  return row;
}

// A downstream journal can arrive after its transcript attempt. Permit only an
// identity-only source revision to inherit the already committed estimate;
// changed usage, model, time or billing dimensions still needs fresh evidence.
function identityOnlyRevision(raw, prior) {
  if (!prior || raw.event_kind !== 'source_usage' || raw.observation_type !== 'attempt'
      || !raw.invocation_id || prior.invocation_id || prior.source_revision == null
      || raw.source_revision !== Number(prior.source_revision) + 1) return false;
  const usage = (row) => normalizeTokenUsage(normalizeTokenUsage(row.usage || row.raw_usage || {}, { provider: row.provider, shape: row.usage_shape }), { provider: row.provider, shape: 'canonical' });
  if (JSON.stringify(usage(raw)) !== JSON.stringify(normalizeTokenUsage(JSON.parse(prior.usage_json || '{}'), { provider: prior.provider, shape: 'canonical' }))) return false;
  for (const field of ['attempt_id', 'logical_call_id', 'session_id', 'origin_prompt_id', 'execution_id', 'agent_run_id', 'parent_agent_run_id',
    'response_id', 'provider_request_id', 'client_request_id', 'provider', 'requested_model', 'served_model', 'feature',
    'status', 'outcome', 'pricing_basis', 'content_generation', 'scope', 'retry_of', 'source_stream_id', 'epoch', 'sequence',
    'usage_final', 'active', 'reset', 'baseline', 'occurred_at', 'billing_dimensions', 'agent_role', 'role_source',
    'requested_model_source', 'served_model_source']) {
    const boolField = ['usage_final', 'active', 'reset', 'baseline'].includes(field);
    const oldValue = field === 'billing_dimensions' ? (prior.billing_dimensions_json ? JSON.parse(prior.billing_dimensions_json) : null)
      : boolField ? (prior[field] == null ? null : !!prior[field]) : (prior[field] ?? null);
    const newValue = raw[field] ?? null;
    if (JSON.stringify(newValue) !== JSON.stringify(oldValue)) return false;
  }
  const oldMetadata = JSON.parse(prior.accounting_metadata_json || '{}');
  const newMetadata = { ...(raw.accounting_metadata || raw.metadata || {}) };
  const oldGeneration = oldMetadata.worker_generation ?? null;
  const newGeneration = newMetadata.worker_generation ?? null;
  delete oldMetadata.worker_generation;
  delete newMetadata.worker_generation;
  if (!Number.isSafeInteger(newGeneration) || newGeneration < 1
      || oldGeneration != null && oldGeneration !== newGeneration
      || JSON.stringify(oldMetadata) !== JSON.stringify(newMetadata)) return false;
  return raw.source === prior.source && raw.source_record_id === prior.source_record_id;
}

function applyPriceMirrors(raw, priced) {
  const metadata = { ...(raw.accounting_metadata || raw.metadata || {}), tariff_snapshot_id: priced.tariff_snapshot_id,
    priced_components: priced.components.filter((part) => part.status === 'priced').map((part) => part.category) };
  if (priced.complete) delete metadata.unpriced_reason;
  return { ...raw, currency: priced.currency, known_cost_decimal: priced.known_estimate_decimal, pricing_complete: priced.complete,
    cost_usd: priced.complete && priced.currency === 'USD' ? Number(priced.known_estimate_decimal) : null, pricing_basis: 'estimate', accounting_metadata: metadata };
}

function createAtomicUsageWriter(db, { owner = 'ctm' } = {}) {
  if (!db || typeof db.transaction !== 'function') throw new TypeError('sqlite db is required');
  if (!['ctm', 'memda'].includes(owner)) throw new TypeError('atomic usage owner must be ctm or memda');
  const usage = createUsageStore(db, { owner });
  const reporting = createUsageReportingStore(db, { owner });
  // Producer clocks exist only on typed v3 source facts.  A legacy envelope
  // revision is not producer clock 1 and must never make the first typed row a
  // conflicting replay.
  const sourceRow = db.prepare("SELECT * FROM usage_observations WHERE owner=? AND source=? AND source_record_id=? AND COALESCE(event_kind,'source_usage')='source_usage' AND source_revision=?");
  const legacyHistory = db.prepare("SELECT * FROM usage_observations WHERE owner=? AND source=? AND source_record_id=? AND source_revision IS NULL AND observation_type='attempt' ORDER BY revision ASC LIMIT 33");
  const legacyOriginal = db.prepare("SELECT t.payload_json FROM usage_price_evidence p JOIN usage_observations o ON o.owner=p.owner AND o.observation_id=p.observation_id JOIN usage_tariff_snapshots t ON t.owner=p.owner AND t.id=p.tariff_snapshot_id WHERE o.owner=? AND o.source=? AND o.source_record_id=? AND o.source_revision IS NULL AND p.view='original_estimate' ORDER BY o.revision,p.created_at LIMIT 1");
  const latestEnvelope = db.prepare('SELECT MAX(revision) AS revision FROM usage_observations WHERE owner=? AND source=? AND source_record_id=?');
  const latestUsage = db.prepare("SELECT * FROM usage_observations WHERE owner=? AND source=? AND source_record_id=? AND COALESCE(event_kind,'source_usage')<>'price_correction' ORDER BY CASE WHEN source_revision IS NULL THEN 1 ELSE 0 END, source_revision DESC, revision DESC, observation_id DESC LIMIT 1");
  const correctionReplay = db.prepare("SELECT u.* FROM usage_observations u JOIN usage_price_evidence p ON p.owner=u.owner AND p.observation_id=u.observation_id WHERE u.owner=? AND u.source=? AND u.source_record_id=? AND u.event_kind='price_correction' AND u.source_revision=? AND u.usage_source_observation_id=? AND u.price_view=? AND p.tariff_snapshot_id=? ORDER BY u.revision DESC,u.observation_id DESC LIMIT 1");
  const byId = db.prepare('SELECT * FROM usage_observations WHERE owner=? AND observation_id=?');
  const fencesFor = db.prepare('SELECT content_generation FROM usage_purge_fences WHERE owner=? AND session_id=? AND prompt_id IN (?,?)');

  function fenceFor(raw) {
    if (!raw.session_id) return null;
    const fences = fencesFor.all(owner, raw.session_id, raw.origin_prompt_id || '', '*');
    return fences.find((fence) => raw.content_generation == null || fence.content_generation == null || raw.content_generation <= fence.content_generation) || null;
  }

  function recordPricedUsageObservations(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('atomic usage input must be an object');
    const observations = input.observations === undefined ? [] : input.observations;
    const checkpoints = input.checkpoints === undefined ? [] : input.checkpoints;
    const priceEvidence = input.priceEvidence === undefined ? [] : input.priceEvidence;
    const callLinks = input.callLinks === undefined ? [] : input.callLinks;
    if (!Array.isArray(observations) || !Array.isArray(checkpoints) || !Array.isArray(priceEvidence)) throw new TypeError('atomic usage inputs must be arrays');
    if (!Array.isArray(callLinks)) throw new TypeError('callLinks must be an array');
    if (observations.length + checkpoints.length + priceEvidence.length + callLinks.length > MAX_ROWS || Buffer.byteLength(JSON.stringify(input)) > MAX_BYTES) throw new RangeError('atomic usage bundle exceeds limit');
    if (input.onFenced !== undefined && input.onFenced !== 'throw' && input.onFenced !== 'skip') throw new TypeError("onFenced must be 'throw' or 'skip'");
    return db.transaction(() => {
      const nextEnvelope = new Map();
      const originalBlocked = new Set();
      const allocated = observations.map((raw, inputIndex) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('observation must be an object');
        const withGeneration = raw.content_generation == null && input.contentGeneration != null ? { ...raw, content_generation: input.contentGeneration } : raw;
        const preFenced = fenceFor(withGeneration);
        if (preFenced && (input.onFenced || 'throw') === 'skip') return { inputIndex, preFenced };
        if (preFenced) throw Object.assign(new Error('usage observation rejected by purge fence'), { code: 'USAGE_PURGED' });
        const sourceRevision = raw.source_revision ?? raw.revision;
        if (!Number.isSafeInteger(sourceRevision) || sourceRevision < 1) throw new TypeError('v3 source_revision is required');
        const eventKind = raw.event_kind || 'source_usage';
        let base = { ...withGeneration, source_revision: sourceRevision, event_kind: eventKind };
        delete base.id; delete base.expected_usage_source_observation_id;
        // Numeric price mirrors are proof-derived below.  A source replay compares
        // the closed observation fields, never a newly available catalog price.
        delete base.cost_usd; delete base.currency; delete base.known_cost_decimal; delete base.pricing_complete;
        if (eventKind === 'source_usage') {
          const replay = sourceRow.get(owner, base.source, base.source_record_id, sourceRevision);
          if (replay) return { inputIndex, row: reuseCommittedPricing(base, replay), replay };
          const prior = latestUsage.get(owner, base.source, base.source_record_id);
          if (identityOnlyRevision(base, prior)) {
            const key = `${base.source}\u0000${base.source_record_id}`;
            const envelopeRevision = nextEnvelope.get(key) ?? ((latestEnvelope.get(owner, base.source, base.source_record_id)?.revision || 0) + 1);
            nextEnvelope.set(key, envelopeRevision + 1);
            return { inputIndex, row: { ...reuseCommittedPricing(base, prior), revision: envelopeRevision }, replay: null, identityCorrection: prior };
          }
          const legacy = legacyHistory.all(owner, base.source, base.source_record_id);
          if (legacy.length && !reporting.getOriginalTariffForCall(createCanonicalCallId(owner, base.source, base.source_record_id)).tariff_snapshot) {
            const original = legacyOriginal.get(owner, base.source, base.source_record_id);
            if (!original) {
              originalBlocked.add(inputIndex);
              const prior = legacy[legacy.length - 1];
              const priorUsage = normalizeTokenUsage(JSON.parse(prior.usage_json), { shape: 'canonical' });
              const currentUsage = normalizeTokenUsage(normalizeTokenUsage(base.usage || base.raw_usage || {}, { provider: base.provider, shape: base.usage_shape }), { shape: 'canonical' });
              const sameUsage = JSON.stringify(priorUsage) === JSON.stringify(currentUsage) && prior.provider === base.provider && prior.served_model === base.served_model;
              base.cost_usd = sameUsage ? prior.cost_usd : null; base.pricing_basis = sameUsage ? prior.pricing_basis : 'unknown';
              const originalMetadata = JSON.parse(legacy[0].accounting_metadata_json || '{}');
              base.accounting_metadata = { ...base.accounting_metadata, unpriced_reason: 'original_rate_evidence_missing',
                ...(originalMetadata.tariff_snapshot_id ? { tariff_snapshot_id: originalMetadata.tariff_snapshot_id } : {}) };
            }
          }
        }
        if (eventKind === 'price_correction') {
          const selected = latestUsage.get(owner, base.source, base.source_record_id);
          if (!selected || !base.usage_source_observation_id || base.usage_source_observation_id !== selected.observation_id || sourceRevision !== (selected.source_revision ?? selected.revision)) throw conflict('price correction does not bind the latest source usage');
          if (raw.expected_usage_source_observation_id != null && raw.expected_usage_source_observation_id !== selected.observation_id) throw conflict('stale price correction CAS');
          // Source adapters may describe the same usage in a provider-native
          // shape while the immutable observation stores the canonical shape.
          // Compare normalized values on both sides so `_shape` provenance does
          // not turn an equal correction into a false conflict.
          if (raw.usage) {
            const suppliedUsage = normalizeTokenUsage(normalizeTokenUsage(raw.usage, { provider: raw.provider, shape: raw.usage_shape }), { provider: raw.provider, shape: 'canonical' });
            const selectedUsage = normalizeTokenUsage(JSON.parse(selected.usage_json), { provider: selected.provider, shape: 'canonical' });
            if (JSON.stringify(suppliedUsage) !== JSON.stringify(selectedUsage)) throw conflict('price correction usage differs from selected source usage');
          }
          for (const field of ['observation_type', 'attempt_id', 'session_id', 'origin_prompt_id', 'execution_id', 'agent_run_id', 'parent_agent_run_id', 'provider', 'requested_model', 'served_model']) {
            if (raw[field] != null && raw[field] !== selected[field]) throw conflict(`price correction ${field} differs from selected source usage`);
            base[field] = selected[field];
          }
          if (raw.billing_dimensions != null && JSON.stringify(raw.billing_dimensions) !== (selected.billing_dimensions_json || null)) throw conflict('price correction billing dimensions differ from selected source usage');
          base.billing_dimensions = selected.billing_dimensions_json ? JSON.parse(selected.billing_dimensions_json) : null;
          base.usage = JSON.parse(selected.usage_json); base.usage_shape = 'canonical';
          base.occurred_at = selected.occurred_at; base.observed_at = raw.observed_at || selected.observed_at;
          const proof = priceEvidence.find((item) => item && item.source === base.source && item.sourceRecordId === base.source_record_id && item.sourceRevision === sourceRevision && item.view === base.price_view);
          if (proof?.snapshot?.tariff_snapshot_id) {
            const replay = correctionReplay.get(owner, base.source, base.source_record_id, sourceRevision, selected.observation_id, base.price_view, proof.snapshot.tariff_snapshot_id);
            if (replay) return { inputIndex, row: reuseCommittedPricing(base, replay), replay };
          }
        }
        const key = `${base.source}\u0000${base.source_record_id}`;
        const envelopeRevision = nextEnvelope.get(key) ?? ((latestEnvelope.get(owner, base.source, base.source_record_id)?.revision || 0) + 1);
        nextEnvelope.set(key, envelopeRevision + 1);
        const expectedView = eventKind === 'price_correction' ? 'explicit_reprice' : 'original_estimate';
        const evidence = priceEvidence.find((item) => item && item.source === base.source && item.sourceRecordId === base.source_record_id && item.sourceRevision === sourceRevision && item.view === expectedView);
        if (evidence && !originalBlocked.has(inputIndex)) {
          const canonicalUsage = normalizeTokenUsage(base.usage || base.raw_usage || {}, { provider: base.provider, shape: base.usage_shape });
          const candidate = createTariffSnapshot(evidence.snapshot);
          const priceContext = { view: expectedView, billingDimensions: base.billing_dimensions, occurredAt: base.occurred_at };
          const candidatePrice = priceCanonicalUsage(canonicalUsage, candidate, priceContext);
          if (JSON.stringify(candidatePrice) !== JSON.stringify(evidence.estimate)) throw conflict('price evidence estimate does not match candidate tariff');
          const legacyFrozen = eventKind === 'source_usage' ? legacyOriginal.get(owner, base.source, base.source_record_id) : null;
          const frozen = eventKind === 'source_usage' ? (reporting.getOriginalTariffForCall(createCanonicalCallId(owner, base.source, base.source_record_id)).tariff_snapshot || (legacyFrozen ? JSON.parse(legacyFrozen.payload_json) : null)) : null;
          const compatible = !frozen || ['provider', 'served_model', 'route', 'billing_basis'].every((field) => frozen[field] === candidate[field]);
          if (compatible) {
            const recomputed = frozen ? priceCanonicalUsage(canonicalUsage, frozen, priceContext) : candidatePrice;
            base = applyPriceMirrors(base, recomputed);
          } else {
            base.accounting_metadata = { ...base.accounting_metadata, unpriced_reason: 'original_tariff_inapplicable' };
          }
        }
        return { inputIndex, row: { ...base, revision: envelopeRevision }, replay: null };
      });
      const active = allocated.filter((item) => !item.preFenced);
      const core = usage.recordObservationsInTransaction({ observations: active.map((item) => item.row), checkpoints, onFenced: input.onFenced || 'throw', contentGeneration: input.contentGeneration }, { advanceRevision: false });
      if (core.conflicts.length) throw conflict('atomic usage conflict', { conflicts: core.conflicts });
      let evidenceChanged = false;
      const evidenceByInput = new Map();
      for (const evidence of priceEvidence) {
        if (!evidence || typeof evidence !== 'object') throw new TypeError('price evidence must be an object');
        const fenced = allocated.find((item) => item.preFenced && observations[item.inputIndex].source === evidence.source && observations[item.inputIndex].source_record_id === evidence.sourceRecordId && (observations[item.inputIndex].source_revision ?? observations[item.inputIndex].revision) === evidence.sourceRevision);
        if (fenced) continue;
        const matches = active.filter((item) => item.row.source === evidence.source && item.row.source_record_id === evidence.sourceRecordId && item.row.source_revision === evidence.sourceRevision);
        if (matches.length !== 1) throw new TypeError('price evidence must match exactly one owning observation');
        const item = matches[0]; const status = core.dispositions[active.indexOf(item)];
        if (originalBlocked.has(item.inputIndex) && evidence.view === 'original_estimate') continue;
        if (!status || status.disposition === 'fenced_skipped') continue;
        const committed = byId.get(owner, status.observationId);
        if (!committed || !committed.attempt_id) throw new TypeError('price evidence requires a committed attempt');
        const pricedUsage = committed.event_kind === 'price_correction' && committed.usage_source_observation_id
          ? JSON.parse(byId.get(owner, committed.usage_source_observation_id).usage_json) : JSON.parse(committed.usage_json);
        const saved = reporting.savePriceEvidence({ observationId: committed.observation_id, attemptId: committed.attempt_id, view: evidence.view, snapshot: evidence.snapshot, estimate: evidence.estimate, usage: pricedUsage }, { transactionNeutral: true });
        if (saved.changed) evidenceChanged = true;
        if (!saved.unavailable) evidenceByInput.set(item.inputIndex, 'attached');
      }
      // Copy only the frozen original estimate onto the new evidence envelope;
      // this keeps one canonical call while retaining its original tariff.
      for (const item of active) {
        if (!item.identityCorrection) continue;
        const status = core.dispositions[active.indexOf(item)];
        const committed = status?.observationId ? byId.get(owner, status.observationId) : null;
        if (!committed?.attempt_id) throw conflict('identity correction lost its committed attempt');
        const oldCall = createCanonicalCallId(owner, item.row.source, item.row.source_record_id);
        const original = reporting.getOriginalTariffForCall(oldCall);
        if (!original.available || !original.tariff_snapshot) continue;
        const canonicalUsage = JSON.parse(committed.usage_json || '{}');
        const estimate = priceCanonicalUsage(canonicalUsage, original.tariff_snapshot, {
          view: 'original_estimate', billingDimensions: JSON.parse(committed.billing_dimensions_json || '{}'), occurredAt: committed.occurred_at,
        });
        const saved = reporting.savePriceEvidence({ observationId: committed.observation_id, attemptId: committed.attempt_id,
          view: 'original_estimate', snapshot: original.tariff_snapshot, estimate, usage: canonicalUsage }, { transactionNeutral: true });
        if (saved.changed) evidenceChanged = true;
      }
      const links = writeVerifiedCallLinks(db, owner, callLinks, { usage,
        touchedSources: active.map((item, index) => {
          const status = core.dispositions[index]; const committed = status?.observationId ? byId.get(owner, status.observationId) : null;
          return committed ? { source: committed.source, source_record_id: committed.source_record_id } : null;
        }).filter(Boolean) });
      // A canonical projection is another owner-local observation, not a copy of
      // a numeric amount. Recompute frozen evidence from an already committed
      // physical source tariff; if there is no such evidence it remains visibly
      // unpriced instead of manufacturing a combined charge.
      for (const material of links.materializations) {
        const members = material.member_observation_ids;
        if (!members.length) continue;
        const dimensions = JSON.parse(material.row.billing_dimensions_json || '{}');
        const donorFor = (view) => db.prepare(`SELECT p.tariff_snapshot_id,t.payload_json FROM usage_price_evidence p
          JOIN usage_tariff_snapshots t ON t.owner=p.owner AND t.id=p.tariff_snapshot_id
          WHERE p.owner=? AND p.view=? AND p.observation_id IN (${members.map(() => '?').join(',')})
            AND t.provider=? AND t.served_model=? AND t.route=?
          ORDER BY p.created_at,p.observation_id LIMIT 1`).get(owner, view, ...members, material.row.provider, material.row.served_model, dimensions.route || null);
        const attach = (view, donor, target = material) => {
          if (!donor) return;
          const snapshot = JSON.parse(donor.payload_json); const canonicalUsage = JSON.parse(material.row.usage_json);
          const estimate = priceCanonicalUsage(canonicalUsage, snapshot, { view, billingDimensions: dimensions, occurredAt: material.row.occurred_at });
          const saved = reporting.savePriceEvidence({ observationId: target.observation_id || target.observationId, attemptId: target.row.attempt_id,
            view, snapshot, estimate, usage: canonicalUsage }, { transactionNeutral: true });
          if (saved.changed) evidenceChanged = true;
        };
        attach('original_estimate', donorFor('original_estimate'));
        // Reprice evidence belongs to the correction envelope rather than the
        // physical source row. Retain the newest applicable correction view.
        const reprice = db.prepare(`SELECT p.tariff_snapshot_id,t.payload_json FROM usage_observations c
          JOIN usage_price_evidence p ON p.owner=c.owner AND p.observation_id=c.observation_id AND p.view='explicit_reprice'
          JOIN usage_tariff_snapshots t ON t.owner=p.owner AND t.id=p.tariff_snapshot_id
          WHERE c.owner=? AND c.event_kind='price_correction' AND c.usage_source_observation_id IN (${members.map(() => '?').join(',')})
            AND t.provider=? AND t.served_model=? AND t.route=?
          ORDER BY c.revision DESC,c.observation_id DESC LIMIT 1`).get(owner, ...members, material.row.provider, material.row.served_model, dimensions.route || null);
        if (reprice) {
          const snapshot = JSON.parse(reprice.payload_json);
          const existing = db.prepare("SELECT u.* FROM usage_observations u JOIN usage_price_evidence p ON p.owner=u.owner AND p.observation_id=u.observation_id WHERE u.owner=? AND u.source='usage_canonical' AND u.source_record_id=? AND u.event_kind='price_correction' AND u.usage_source_observation_id=? AND u.source_revision=? AND u.price_view='explicit_reprice' AND p.tariff_snapshot_id=? ORDER BY u.revision DESC LIMIT 1").get(owner, material.row.source_record_id, material.observation_id, material.row.source_revision, snapshot.tariff_snapshot_id);
          let correction = existing ? { observation_id: existing.observation_id, row: existing } : null;
          if (!correction) {
            const next = db.prepare('SELECT COALESCE(MAX(revision),0)+1 revision FROM usage_observations WHERE owner=? AND source=? AND source_record_id=?').get(owner, material.row.source, material.row.source_record_id).revision;
            correction = usage.materializeCanonicalPriceCorrectionInTransaction({ ...material.row, source: 'usage_canonical', source_record_id: material.row.source_record_id, canonical_call_id: material.row.canonical_call_id,
              source_revision: material.row.source_revision, revision: next, event_kind: 'price_correction', usage_source_observation_id: material.observation_id,
              expected_usage_source_observation_id: material.observation_id, price_view: 'explicit_reprice', usage_shape: 'canonical', usage: JSON.parse(material.row.usage_json),
              billing_dimensions: dimensions, canonical_member_observation_ids: JSON.parse(material.row.canonical_member_observation_ids_json), canonical_field_sources: JSON.parse(material.row.canonical_field_sources_json) });
          }
          attach('explicit_reprice', reprice, correction);
        }
      }
      const revision = usage.advanceRevision(core.changed || evidenceChanged || links.inserted > 0 || links.materialized > 0);
      const dispositions = allocated.map((item) => {
        if (item.preFenced) return { inputIndex: item.inputIndex, source: observations[item.inputIndex].source, sourceRecordId: observations[item.inputIndex].source_record_id, sourceRevision: observations[item.inputIndex].source_revision ?? observations[item.inputIndex].revision,
          generation: observations[item.inputIndex].content_generation ?? input.contentGeneration ?? null, observationId: null, attemptId: null, envelopeRevision: null, disposition: 'fenced_skipped', evidenceStatus: 'not_applicable', fenceGeneration: item.preFenced.content_generation };
        const status = core.dispositions[active.indexOf(item)]; const committed = status?.observationId ? byId.get(owner, status.observationId) : null;
        return { inputIndex: item.inputIndex, source: item.row.source, sourceRecordId: item.row.source_record_id, sourceRevision: item.row.source_revision, generation: item.row.content_generation ?? input.contentGeneration ?? null,
          observationId: status?.observationId || null, attemptId: committed?.attempt_id || null, envelopeRevision: committed?.revision || item.row.revision, disposition: status?.disposition || 'duplicate',
          evidenceStatus: evidenceByInput.get(item.inputIndex) || (item.row.observation_type === 'attempt' ? (db.prepare('SELECT 1 FROM usage_price_evidence WHERE owner=? AND observation_id=?').get(owner, status.observationId) ? 'attached' : 'missing') : 'not_applicable'), fenceGeneration: status?.fenceGeneration ?? null };
      });
      return { receipt_schema_version: 3, inserted: core.inserted, duplicates: core.duplicates, fenced_skipped: core.fenced_skipped + allocated.filter((item) => item.preFenced).length, checkpoints_advanced: core.checkpoints_advanced,
        checkpoints_state_refreshed: core.checkpoints_state_refreshed, checkpoints_state_dropped: core.checkpoints_state_dropped, linksInserted: links.inserted, conflicts: [], revision, dispositions };
    })();
  }
  return { recordPricedUsageObservations };
}

module.exports = { createAtomicUsageWriter };
