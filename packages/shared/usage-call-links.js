'use strict';

const { createHash } = require('node:crypto');
const { normalizeTokenUsage } = require('./usage-contract');
const { createCanonicalCallId } = require('./usage-structured-facts');
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const PROOFS = { provider_request_id: 'provider_request_id', provider_response_id: 'response_id', client_request_id: 'client_request_id' };
const PHYSICAL = new Set(['inference', 'api_attempt']);
const TOKEN_FIELDS = ['input_total', 'output_total', 'processed_total', 'provider_total', 'cache_read_input', 'cache_write_input', 'cache_write_5m_input', 'cache_write_1h_input', 'reasoning_output', 'input_without_cache_hit', 'provider_cache_read_output', 'provider_cache_write_output', 'accepted_prediction_output', 'rejected_prediction_output'];
const CONTEXT_FIELDS = ['session_id', 'origin_prompt_id', 'execution_id', 'agent_run_id', 'parent_agent_run_id'];

function parsed(value) { return value ? JSON.parse(value) : {}; }
function namespace(row) {
  const dimensions = parsed(row.billing_dimensions_json);
  const result = { provider_api: dimensions.provider_api || row.provider, billing_provider: dimensions.billing_provider,
    account_scope: dimensions.account_scope, route: dimensions.route };
  if (Object.values(result).some((value) => typeof value !== 'string' || !value)) throw new TypeError('call equivalence requires a proven provider/account/route namespace');
  return result;
}
function latestNeighborLinks(db, owner, observationId) {
  return db.prepare(`SELECT l.* FROM usage_call_links l JOIN (
    SELECT link_id,MAX(revision) revision FROM usage_call_links WHERE owner=? AND (local_observation_id=? OR equivalent_observation_id=?) GROUP BY link_id
  ) h ON h.link_id=l.link_id AND h.revision=l.revision
  WHERE l.owner=? AND l.status='exact' AND (l.local_observation_id=? OR l.equivalent_observation_id=?)`).all(owner, observationId, observationId, owner, observationId, observationId);
}
// The group cap is part of the financial contract.  Traverse only from the
// touched evidence, never by loading all of an owner's historical links.
function components(db, owner, seeds) {
  const seen = new Set(); const output = [];
  for (const seed of seeds) {
    if (seen.has(seed)) continue;
    const members = new Set([seed]); const queue = [seed]; const links = new Map(); seen.add(seed);
    while (queue.length) {
      const current = queue.shift();
      for (const link of latestNeighborLinks(db, owner, current)) {
        links.set(link.link_id, link);
        const next = link.local_observation_id === current ? link.equivalent_observation_id : link.local_observation_id;
        if (!members.has(next)) {
          if (members.size >= 32) throw new RangeError('exact call link group exceeds 32 physical observations');
          members.add(next); seen.add(next); queue.push(next);
        }
      }
    }
    output.push({ members: [...members], links: [...links.values()] });
  }
  return output;
}
function linkDigest(links) {
  return hash(links.map((link) => ({ link_id: link.link_id, revision: link.revision, proof_kind: link.proof_kind,
    proof_digest: link.proof_digest, local_observation_id: link.local_observation_id, equivalent_observation_id: link.equivalent_observation_id })).sort((a, b) => a.link_id.localeCompare(b.link_id)));
}
function sameKnown(rows, field, label = field) {
  const values = [...new Set(rows.map((row) => row[field]).filter((value) => value != null && value !== ''))];
  if (values.length > 1) throw new TypeError(`exact call conflict: ${label}`);
  return values[0] || null;
}
function stableRowKey(row) { return JSON.stringify([row.source, row.source_record_id]); }
function sourceGrade(row) { return parsed(row.accounting_metadata_json).source_evidence_grade || 'unknown'; }
function selectKnown(rows, field, { unknown = null, sourceField = null } = {}) {
  const candidates = rows.filter((row) => row[field] != null && row[field] !== '' && (!sourceField || (row[sourceField] && row[sourceField] !== 'unknown')));
  const values = [...new Set(candidates.map((row) => row[field]))];
  if (values.length > 1) throw new TypeError(`exact call conflict: ${field}`);
  const chosen = candidates.sort((left, right) => stableRowKey(left).localeCompare(stableRowKey(right)))[0];
  return { value: chosen ? chosen[field] : unknown, observationId: chosen?.observation_id || null };
}
function mergedDimensions(rows) {
  const result = {}; const sources = {};
  for (const row of rows) for (const [field, value] of Object.entries(parsed(row.billing_dimensions_json))) {
    if (value == null || value === '') continue;
    if (result[field] != null && result[field] !== value) throw new TypeError(`exact call conflict: billing_dimensions.${field}`);
    result[field] = value; sources[`billing_dimensions.${field}`] = row.observation_id;
  }
  return { value: result, sources };
}
function selectedUsage(rows, representative) {
  const decoded = rows.map((row) => ({ row, usage: normalizeTokenUsage(JSON.parse(row.usage_json || '{}'), { provider: row.provider, shape: 'canonical' }) }));
  const actual = decoded.filter(({ row }) => row.usage_final === 1 && sourceGrade(row) === 'provider_record');
  const selected = (actual.length ? actual : decoded).sort((left, right) => stableRowKey(left.row).localeCompare(stableRowKey(right.row)))[0];
  const usage = { ...selected.usage }; const sources = {}; const grades = {};
  for (const field of TOKEN_FIELDS) {
    const preferred = actual.filter(({ usage }) => usage[field] != null);
    const candidates = (preferred.length ? preferred : decoded.filter(({ usage }) => usage[field] != null));
    const values = [...new Set(candidates.map(({ usage }) => usage[field]))];
    if (values.length > 1) throw new TypeError(`exact call conflict: ${field}`);
    if (candidates.length) {
      const chosen = candidates.sort((left, right) => stableRowKey(left.row).localeCompare(stableRowKey(right.row)))[0];
      usage[field] = chosen.usage[field]; sources[field] = chosen.row.observation_id; grades[field] = sourceGrade(chosen.row);
    } else usage[field] = null;
  }
  return { usage, fieldSources: sources, fieldGrades: grades, selected: selected.row, providerFinal: actual.length > 0 };
}
function materializationFor(db, owner, memberIds, links) {
  if (memberIds.length > 32) throw new RangeError('exact call link group exceeds 32 physical observations');
  const rows = memberIds.map((id) => {
    const historical = db.prepare('SELECT * FROM usage_observations WHERE owner=? AND observation_id=?').get(owner, id);
    if (!historical) return null;
    return db.prepare("SELECT * FROM usage_observations WHERE owner=? AND source=? AND source_record_id=? AND observation_type='attempt' AND COALESCE(event_kind,'source_usage')<>'price_correction' ORDER BY COALESCE(source_revision,revision) DESC,revision DESC,observation_id DESC LIMIT 1").get(owner, historical.source, historical.source_record_id);
  });
  if (rows.some((row) => !row)) throw new TypeError('exact call member no longer exists');
  const representative = [...rows].sort((left, right) => stableRowKey(left).localeCompare(stableRowKey(right)))[0];
  const expectedNamespace = JSON.stringify(namespace(representative));
  for (const row of rows) {
    if (row.source === 'usage_canonical' || row.observation_type !== 'attempt' || !PHYSICAL.has(row.scope)) throw new TypeError('call proof requires physical request observations');
    if (!row.session_id || row.session_id !== representative.session_id || row.content_generation == null || row.content_generation !== representative.content_generation) throw new TypeError('call proof session/generation mismatch');
    if (JSON.stringify(namespace(row)) !== expectedNamespace) throw new TypeError('call proof namespace mismatch');
  }
  sameKnown(rows, 'provider');
  for (const field of ['provider_request_id', 'response_id', 'client_request_id']) sameKnown(rows, field);
  const usage = selectedUsage(rows, representative);
  const priorCanonical = links.map((link) => link.canonical_call_id).filter(Boolean).map((callId) => db.prepare("SELECT rowid,canonical_call_id FROM usage_observations WHERE owner=? AND source='usage_canonical' AND source_record_id=? ORDER BY rowid LIMIT 1").get(owner, callId)).filter(Boolean).sort((left, right) => left.rowid - right.rowid)[0];
  const canonicalCallId = priorCanonical?.canonical_call_id || representative.canonical_call_id || createCanonicalCallId(owner, representative.source, representative.source_record_id);
  const inputs = rows.map((row) => ({ observation_id: row.observation_id, source: row.source, source_record_id: row.source_record_id,
    source_revision: row.source_revision ?? row.revision, provider_request_id: row.provider_request_id, response_id: row.response_id,
    client_request_id: row.client_request_id, usage_json: row.usage_json })).sort((left, right) => left.observation_id.localeCompare(right.observation_id));
  const digest = hash(inputs);
  const currentLinkDigest = linkDigest(links);
  const existing = db.prepare("SELECT * FROM usage_observations WHERE owner=? AND source='usage_canonical' AND source_record_id=? AND event_kind='source_usage' ORDER BY source_revision DESC,revision DESC LIMIT 1").get(owner, canonicalCallId);
  if (existing?.canonical_input_digest === digest && existing.canonical_link_digest === currentLinkDigest) return { canonicalCallId, existing, changed: false };
  const sourceRevision = (existing?.source_revision ?? existing?.revision ?? 0) + 1;
  const context = Object.fromEntries(CONTEXT_FIELDS.map((field) => [field, selectKnown(rows, field)]));
  const requested = selectKnown(rows, 'requested_model', { sourceField: 'requested_model_source' });
  const served = selectKnown(rows, 'served_model', { sourceField: 'served_model_source' });
  const role = selectKnown(rows, 'agent_role', { sourceField: 'role_source', unknown: 'unknown' });
  const dimensions = mergedDimensions(rows);
  const fieldSources = Object.fromEntries(Object.entries({ ...usage.fieldSources, ...dimensions.sources, provider: usage.selected.observation_id,
    served_model: served.observationId, requested_model: requested.observationId, agent_role: role.observationId,
    ...Object.fromEntries(Object.entries(context).map(([field, item]) => [field, item.observationId])) }).filter(([, value]) => value));
  return { canonicalCallId, existing: null, changed: true, row: {
    source: 'usage_canonical', source_record_id: canonicalCallId, source_revision: sourceRevision, revision: sourceRevision, event_kind: 'source_usage',
    canonical_call_id: canonicalCallId, observation_type: 'attempt', attempt_id: representative.attempt_id, scope: 'inference',
    session_id: context.session_id.value, origin_prompt_id: context.origin_prompt_id.value, execution_id: context.execution_id.value,
    agent_run_id: context.agent_run_id.value, parent_agent_run_id: context.parent_agent_run_id.value, provider: representative.provider,
    requested_model: requested.value, served_model: served.value,
    provider_request_id: usage.selected.provider_request_id || representative.provider_request_id,
    response_id: usage.selected.response_id || representative.response_id, client_request_id: usage.selected.client_request_id || representative.client_request_id,
    agent_role: role.value, role_source: role.observationId ? rows.find((row) => row.observation_id === role.observationId).role_source : 'unknown', requested_model_source: requested.observationId ? rows.find((row) => row.observation_id === requested.observationId).requested_model_source : 'unknown',
    served_model_source: served.observationId ? rows.find((row) => row.observation_id === served.observationId).served_model_source : 'unknown', billing_dimensions: dimensions.value,
    content_generation: representative.content_generation, usage_final: usage.providerFinal, occurred_at: representative.occurred_at, observed_at: representative.observed_at,
    usage_shape: 'canonical', usage: usage.usage, canonical_input_digest: digest, canonical_link_digest: currentLinkDigest,
    canonical_member_observation_ids: inputs.map((item) => item.observation_id), canonical_field_sources: fieldSources,
  }};
}

// A proof is checked against already committed source observations. An imported
// digest, timestamp, model or token similarity never authorizes equivalence.
function writeVerifiedCallLinks(db, owner, links, { usage, touchedSources = [], now = new Date().toISOString() } = {}) {
  if (!db.inTransaction) throw new TypeError('call links require the owner transaction');
  if (!usage || typeof usage.materializeCanonicalUsageInTransaction !== 'function') throw new TypeError('call links require the owner materializer');
  if (!Array.isArray(links) || links.length > 500) throw new RangeError('call links exceed limit');
  let inserted = 0; const linked = []; const touched = new Set(); const explicitRequest = links.length > 0;
  for (const input of links) {
    if (!input || !Object.hasOwn(PROOFS, input.proof_kind)) throw new TypeError('unsupported call proof');
    if (input.equivalent_owner && input.equivalent_owner !== owner) throw new TypeError('cross-owner proof requires independent owner verification');
    const local = db.prepare('SELECT * FROM usage_observations WHERE owner=? AND observation_id=?').get(owner, input.local_observation_id);
    const other = db.prepare('SELECT * FROM usage_observations WHERE owner=? AND observation_id=?').get(owner, input.equivalent_observation_id);
    if (!local || !other || local.observation_type !== 'attempt' || other.observation_type !== 'attempt' || !PHYSICAL.has(local.scope) || !PHYSICAL.has(other.scope)) throw new TypeError('call proof requires physical request observations');
    if (!local.session_id || local.session_id !== other.session_id || local.content_generation == null || local.content_generation !== other.content_generation) throw new TypeError('call proof session/generation mismatch');
    const field = PROOFS[input.proof_kind];
    if (!local[field] || local[field] !== other[field]) throw new TypeError('call identity proof mismatch');
    const left = namespace(local), right = namespace(other);
    if (JSON.stringify(left) !== JSON.stringify(right)) throw new TypeError('call proof namespace mismatch');
    const namespaceDigest = hash(left); const proofDigest = hash([input.proof_kind, local[field], namespaceDigest, local.observation_id, other.observation_id]);
    if ((input.namespace_digest && input.namespace_digest !== namespaceDigest) || (input.proof_digest && input.proof_digest !== proofDigest)) throw new TypeError('call proof digest mismatch');
    const linkId = hash([owner, local.observation_id, other.observation_id, input.proof_kind]);
    const prior = db.prepare('SELECT * FROM usage_call_links WHERE owner=? AND link_id=? ORDER BY revision DESC LIMIT 1').get(owner, linkId);
    if (!prior || prior.status !== 'exact' || prior.proof_digest !== proofDigest) {
      const provisionalCid = [local, other].sort((a, b) => stableRowKey(a).localeCompare(stableRowKey(b)))[0].canonical_call_id;
      db.prepare(`INSERT INTO usage_call_links(owner,link_id,revision,local_observation_id,local_attempt_id,equivalent_owner,equivalent_attempt_id,proof_kind,namespace_digest,proof_digest,session_id,content_generation,status,created_at,equivalent_observation_id,canonical_call_id)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(owner, linkId, (prior?.revision || 0) + 1, local.observation_id, local.attempt_id, owner, other.attempt_id,
        input.proof_kind, namespaceDigest, proofDigest, local.session_id, local.content_generation, 'exact', now, other.observation_id, provisionalCid);
      inserted++;
    }
    touched.add(local.observation_id); touched.add(other.observation_id);
  }
  for (const source of touchedSources) {
    if (!source?.source || !source?.source_record_id) continue;
    const historical = db.prepare(`SELECT DISTINCT l.local_observation_id,l.equivalent_observation_id FROM usage_call_links l
      JOIN (SELECT link_id,MAX(revision) revision FROM usage_call_links WHERE owner=? GROUP BY link_id) h ON h.link_id=l.link_id AND h.revision=l.revision
      JOIN usage_observations o ON o.owner=l.owner AND (o.observation_id=l.local_observation_id OR o.observation_id=l.equivalent_observation_id)
      WHERE l.owner=? AND l.status='exact' AND o.source=? AND o.source_record_id=?`).all(owner, owner, source.source, source.source_record_id);
    for (const link of historical) { touched.add(link.local_observation_id); touched.add(link.equivalent_observation_id); }
  }
  let materialized = 0; const materializations = [];
  for (const component of components(db, owner, touched)) {
    const { members: memberIds, links: componentLinks } = component;
    let plan;
    try { plan = materializationFor(db, owner, memberIds, componentLinks); } catch (error) {
      if (explicitRequest) throw error;
      if (error instanceof TypeError && /^(exact call conflict|call proof)/.test(error.message)) {
        for (const prior of componentLinks) db.prepare(`INSERT INTO usage_call_links(owner,link_id,revision,local_observation_id,local_attempt_id,equivalent_owner,equivalent_attempt_id,proof_kind,namespace_digest,proof_digest,session_id,content_generation,status,created_at,equivalent_observation_id,canonical_call_id)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(owner, prior.link_id, prior.revision + 1, prior.local_observation_id, prior.local_attempt_id, prior.equivalent_owner, prior.equivalent_attempt_id, prior.proof_kind, prior.namespace_digest, prior.proof_digest, prior.session_id, prior.content_generation, 'conflict', now, prior.equivalent_observation_id, prior.canonical_call_id);
        linked.push({ member_observation_ids: memberIds, incompatible: true, reason: error.message }); continue;
      }
      throw error;
    }
    for (const prior of componentLinks.filter((link) => link.canonical_call_id !== plan.canonicalCallId)) {
      db.prepare(`INSERT INTO usage_call_links(owner,link_id,revision,local_observation_id,local_attempt_id,equivalent_owner,equivalent_attempt_id,proof_kind,namespace_digest,proof_digest,session_id,content_generation,status,created_at,equivalent_observation_id,canonical_call_id)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(owner, prior.link_id, prior.revision + 1, prior.local_observation_id, prior.local_attempt_id, prior.equivalent_owner, prior.equivalent_attempt_id,
        prior.proof_kind, prior.namespace_digest, prior.proof_digest, prior.session_id, prior.content_generation, prior.status, now, prior.equivalent_observation_id, plan.canonicalCallId);
      inserted++;
    }
    const currentLinks = componentLinks.map((link) => db.prepare('SELECT * FROM usage_call_links WHERE owner=? AND link_id=? ORDER BY revision DESC LIMIT 1').get(owner, link.link_id));
    let refreshed;
    try { refreshed = materializationFor(db, owner, memberIds, currentLinks); } catch (error) {
      if (explicitRequest) throw error;
      if (error instanceof TypeError && /^(exact call conflict|call proof)/.test(error.message)) {
        for (const prior of currentLinks) db.prepare(`INSERT INTO usage_call_links(owner,link_id,revision,local_observation_id,local_attempt_id,equivalent_owner,equivalent_attempt_id,proof_kind,namespace_digest,proof_digest,session_id,content_generation,status,created_at,equivalent_observation_id,canonical_call_id)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(owner, prior.link_id, prior.revision + 1, prior.local_observation_id, prior.local_attempt_id, prior.equivalent_owner, prior.equivalent_attempt_id, prior.proof_kind, prior.namespace_digest, prior.proof_digest, prior.session_id, prior.content_generation, 'conflict', now, prior.equivalent_observation_id, prior.canonical_call_id);
        linked.push({ member_observation_ids: memberIds, incompatible: true, reason: error.message }); continue;
      }
      throw error;
    }
    const committed = refreshed.changed ? usage.materializeCanonicalUsageInTransaction(refreshed.row) : { observationId: refreshed.existing.observation_id, row: refreshed.existing };
    if (refreshed.changed) materialized++;
    materializations.push({ member_observation_ids: memberIds, observation_id: committed.observationId, row: committed.row });
    linked.push({ member_observation_ids: memberIds, canonical_call_id: refreshed.canonicalCallId, canonical_observation_id: committed.observationId });
  }
  return { inserted, materialized, linked, materializations };
}

module.exports = { writeVerifiedCallLinks };
