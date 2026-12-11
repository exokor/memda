'use strict';

// A producer-local, usage-only outbox.  It deliberately does not know how to
// invoke a model or open a destination database; callers supply both.
const crypto = require('node:crypto');
const { createMigrationRunner, pragmaVersionStore } = require('./db-migration-runner');
const { sanitizeUsageObservation } = require('./usage-store');
const { normalizeTokenUsage, normalizeCacheObservation } = require('./usage-contract');
const { validateCommittedUsageReceipt } = require('./usage-commit-receipt');

const MAX_BATCH = 500;
const MAX_BATCH_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_OBSERVATIONS = 5000;
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const ID_FIELDS = ['id', 'source_record_id', 'source', 'observation_type', 'source_stream_id', 'epoch', 'attempt_id', 'logical_call_id', 'response_id', 'session_id', 'origin_prompt_id', 'execution_id', 'agent_run_id', 'parent_agent_run_id', 'provider', 'requested_model', 'served_model', 'feature', 'status', 'outcome', 'pricing_basis', 'scope', 'retry_of',
  'provider_request_id', 'client_request_id', 'invocation_id', 'parent_invocation_id', 'event_kind', 'usage_source_observation_id', 'price_view', 'agent_role', 'role_source', 'requested_model_source', 'served_model_source'];
const INTEGER_FIELDS = ['revision', 'content_generation', 'sequence', 'source_revision', 'evidence_schema_version'];
const BOOLEAN_FIELDS = ['usage_final', 'correction', 'active', 'reset', 'baseline'];

function iso(now) { return new Date(now()).toISOString(); }
function diagnosticCode(reason) {
  return new Set(['USAGE_PURGED', 'USAGE_JOURNAL_CONFLICT', 'DELIVERY_FAILURE']).has(reason) ? reason : 'DELIVERY_FAILURE';
}
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
function hashPayload(payload) {
  const comparable = { ...payload };
  delete comparable.observed_at;
  return crypto.createHash('sha256').update(stable(comparable)).digest('hex');
}
function journalError(code, message) { return Object.assign(new Error(message), { code }); }
function integer(value, fallback = null) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isSafeInteger(Number(value)) || Number(value) < 0) throw new TypeError('journal numeric values must be non-negative safe integers');
  return Number(value);
}
function canonicalTime(value, field) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) throw new TypeError(`${field} must be an ISO-8601 timestamp with zone`);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError(`${field} must be an ISO-8601 timestamp with zone`);
  return date.toISOString();
}
function canonicalText(value) { return value === undefined || value === null ? undefined : String(value).trim(); }

// A v3 outbox records the immutable proof bundle beside the source observation.
// JSON cloning rejects values SQLite/JSON would otherwise omit or coerce, so a
// replay cannot quietly change the evidence the owner is asked to commit.
function cloneBundleValue(value, field, seen = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`${field} contains a non-finite number`);
    return value;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError(`${field} contains a cycle`);
    seen.add(value);
    const cloned = value.map((item, index) => cloneBundleValue(item, `${field}[${index}]`, seen));
    seen.delete(value);
    return cloned;
  }
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError(`${field} must be JSON data`);
  if (seen.has(value)) throw new TypeError(`${field} contains a cycle`);
  seen.add(value);
  const cloned = {};
  for (const [key, item] of Object.entries(value)) Object.defineProperty(cloned, key, { value: cloneBundleValue(item, `${field}.${key}`, seen), enumerable: true, configurable: true, writable: true });
  seen.delete(value);
  return cloned;
}

function sourceKey(source, sourceRecordId, revision) {
  return `${canonicalText(source)}\u0000${canonicalText(sourceRecordId)}\u0000${integer(revision)}`;
}

function normalizeBundle(input) {
  if (Array.isArray(input)) return { observations: input, priceEvidenceBySource: new Map(), checkpoints: [] };
  if (!input || typeof input !== 'object') throw new TypeError('usage journal input must be observations or a v3 bundle');
  const observations = input.observations;
  const priceEvidence = input.priceEvidence === undefined ? [] : input.priceEvidence;
  const checkpoints = input.checkpoints === undefined ? [] : input.checkpoints;
  if (!Array.isArray(observations) || !Array.isArray(priceEvidence) || !Array.isArray(checkpoints)) throw new TypeError('v3 journal bundle arrays are required');
  if (observations.length + priceEvidence.length + checkpoints.length > MAX_BATCH) throw new RangeError(`bundle records exceed ${MAX_BATCH}`);
  const priceEvidenceBySource = new Map();
  const observationKeys = new Set(observations.map((row) => sourceKey(row?.source, row?.source_record_id, row?.source_revision ?? row?.revision)));
  for (const [index, evidence] of priceEvidence.entries()) {
    const cloned = cloneBundleValue(evidence, `priceEvidence[${index}]`);
    const key = sourceKey(cloned.source, cloned.sourceRecordId, cloned.sourceRevision);
    if (!observationKeys.has(key)) throw new TypeError('price evidence must match an observation in the same journal bundle');
    const values = priceEvidenceBySource.get(key) || [];
    values.push(cloned); priceEvidenceBySource.set(key, values);
  }
  return { observations, priceEvidenceBySource, checkpoints: checkpoints.map((item, index) => cloneBundleValue(item, `checkpoints[${index}]`)) };
}

function materializeJournalPayloads(values, version3) {
  if (!version3) return { observations: values, input: values };
  const observations = values.map(({ envelope_schema_version, priceEvidence, checkpoints, checkpoint, ...row }) => row);
  const priceEvidence = values.flatMap((row) => row.priceEvidence || []);
  const checkpoints = values.flatMap((row) => [...(row.checkpoints || []), ...(row.checkpoint ? [row.checkpoint] : [])]);
  return { observations, input: { observations, priceEvidence, checkpoints, onFenced: 'skip' } };
}

function usageJournalSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_journal_entries (
      journal_id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL,
      source TEXT NOT NULL, source_record_id TEXT NOT NULL, revision INTEGER NOT NULL,
      session_id TEXT, prompt_id TEXT, content_generation INTEGER,
      payload_json TEXT, payload_hash TEXT NOT NULL, payload_bytes INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending', reason TEXT, committed_at TEXT NOT NULL,
      next_attempt_at TEXT, failure_count INTEGER NOT NULL DEFAULT 0,
      UNIQUE(owner, source, source_record_id, revision)
    );
    CREATE INDEX IF NOT EXISTS idx_usage_journal_pending ON usage_journal_entries(owner,state,journal_id);
    CREATE TABLE IF NOT EXISTS usage_journal_fences (
      owner TEXT NOT NULL, session_id TEXT NOT NULL, prompt_id TEXT NOT NULL,
      content_generation INTEGER, fenced_at TEXT NOT NULL,
      PRIMARY KEY(owner,session_id,prompt_id)
    );
    CREATE TABLE IF NOT EXISTS usage_journal_metadata (
      id INTEGER PRIMARY KEY CHECK(id=1), producer_id TEXT NOT NULL,
      owner_pid INTEGER NOT NULL, incarnation TEXT NOT NULL,
      claimed_by TEXT, claimed_at TEXT
    );
  `);
}

const usageJournalMigrationRunner = createMigrationRunner({
  name: 'usage-journal',
  migrations: {
    1: { label: 'usage journal schema and producer metadata', up: usageJournalSchema },
  },
  baseline: usageJournalSchema,
  versionStore: pragmaVersionStore(),
  invariants: [
    { version: 1, table: 'usage_journal_entries', column: 'payload_hash' },
    { version: 1, table: 'usage_journal_fences', column: 'fenced_at' },
    { version: 1, table: 'usage_journal_metadata', column: 'producer_id' },
  ],
});

// The runner's apply is idempotent but not free — it reads
// sqlite_master, re-plans every pending step and re-checks the invariants on each call, and
// the delivery timer used to reach it on every 5 s recovery pass. Memoize per db handle, so
// one process pays for the apply at most once per handle. `_schemaApplyCount` is the
// test-visible proof that a second call on the same handle does not run the runner again.
const SCHEMA_ENSURED = new WeakSet();
let _schemaApplyCount = 0;

function ensureUsageJournalSchema(db) {
  if (!db || typeof db.exec !== 'function') throw new TypeError('sqlite db is required');
  if (SCHEMA_ENSURED.has(db)) return undefined;
  _schemaApplyCount += 1;
  const isFresh = db.prepare('SELECT count(*) AS count FROM sqlite_master').get().count === 0;
  const result = usageJournalMigrationRunner.apply(db, { isFresh });
  SCHEMA_ENSURED.add(db);
  return result;
}

function _usageJournalSchemaApplyCountForTests() { return _schemaApplyCount; }

function createUsageJournal(db, { owner = 'memda', destinationOwner = owner.startsWith('memda:') ? 'memda' : owner, receiptSchemaVersion = 2, now = () => new Date().toISOString(), maxObservations = DEFAULT_MAX_OBSERVATIONS, maxBytes = DEFAULT_MAX_BYTES } = {}) {
  ensureUsageJournalSchema(db);
  if (!Number.isInteger(maxObservations) || maxObservations < 1 || !Number.isInteger(maxBytes) || maxBytes < 1) throw new TypeError('journal capacities must be positive integers');
  let draining = Promise.resolve();

  function payloadFrom(raw) {
    const sanitized = sanitizeUsageObservation(raw, { owner: destinationOwner });
    const payload = {};
    for (const field of ID_FIELDS) if (raw[field] !== undefined && raw[field] !== null) payload[field] = canonicalText(raw[field]);
    for (const field of INTEGER_FIELDS) if (raw[field] !== undefined && raw[field] !== null) payload[field] = integer(raw[field]);
    for (const field of BOOLEAN_FIELDS) if (raw[field] !== undefined && raw[field] !== null) payload[field] = !!raw[field];
    for (const field of ['occurred_at', 'observed_at']) payload[field] = canonicalTime(raw[field], field);
    if (raw.cost_usd !== undefined && raw.cost_usd !== null) payload.cost_usd = Number(raw.cost_usd);
    if (raw.correction_reason !== undefined || raw.reason !== undefined) payload.correction_reason = canonicalText(raw.correction_reason || raw.reason);
    payload.id = payload.id || crypto.createHash('sha256').update(`${owner}\u0000${payload.source}\u0000${payload.source_record_id}\u0000${payload.revision || 1}`).digest('hex');
    payload.revision = payload.revision || 1;
    if (raw.observation_type === 'attempt' || raw.observation_type === 'counter') {
      const candidate = raw.usage || raw.raw_usage || {};
      const shape = raw.usage_shape || (Object.keys(candidate).some((key) => key.includes('_total') || key === 'normalization_version') ? 'canonical' : undefined);
      payload.usage = normalizeTokenUsage(candidate, { provider: raw.provider, shape });
    }
    if (raw.cache && typeof raw.cache === 'object') payload.cache = normalizeCacheObservation(raw.cache);
    if (sanitized.accounting_metadata) payload.accounting_metadata = sanitized.accounting_metadata;
    if (sanitized.billing_dimensions) payload.billing_dimensions = sanitized.billing_dimensions;
    if (receiptSchemaVersion === 3) payload.envelope_schema_version = 3;
    if (raw.checkpoint && typeof raw.checkpoint === 'object') payload.checkpoint = {
      source_stream_id: canonicalText(raw.checkpoint.source_stream_id || raw.source_stream_id),
      process_incarnation: canonicalText(raw.checkpoint.process_incarnation || raw.epoch),
      consumed_byte_offset: integer(raw.checkpoint.consumed_byte_offset),
    };
    return payload;
  }
  function fencesFor(payload) {
    if (!payload.session_id) return null;
    return db.prepare('SELECT content_generation FROM usage_journal_fences WHERE owner=? AND session_id=? AND prompt_id IN (?,?)')
      .all(owner, payload.session_id, payload.origin_prompt_id || '', '*');
  }
  function isFenced(payload) {
    const fences = fencesFor(payload) || [];
    return fences.some((fence) => payload.content_generation === undefined || payload.content_generation === null || fence.content_generation === null || payload.content_generation <= fence.content_generation);
  }
  function enqueueObservations(rows) {
    const bundle = normalizeBundle(rows);
    if (receiptSchemaVersion !== 3 && (bundle.priceEvidenceBySource.size || bundle.checkpoints.length)) throw new TypeError('priced journal bundles require receipt schema 3');
    if (!bundle.observations.length && bundle.checkpoints.length) throw new TypeError('checkpoint-only journal bundles require a source observation');
    if (!bundle.observations.length) return { accepted: 0, duplicates: 0 };
    if (bundle.observations.length > MAX_BATCH) throw new RangeError(`observations exceed ${MAX_BATCH}`);
    if (Buffer.byteLength(JSON.stringify(rows)) > MAX_BATCH_BYTES) throw new RangeError('observations exceed serialized 2MiB limit');
    const batch = new Map();
    for (const [index, raw] of bundle.observations.entries()) {
      const payload = payloadFrom(raw);
      const evidence = bundle.priceEvidenceBySource.get(sourceKey(payload.source, payload.source_record_id, payload.source_revision ?? payload.revision));
      if (evidence?.length) payload.priceEvidence = evidence;
      // A checkpoint becomes eligible only after the final observation from its
      // source bundle is in this delivery.  This preserves the source cursor
      // fence when the journal drains a bounded prefix.
      if (index === bundle.observations.length - 1 && bundle.checkpoints.length) payload.checkpoints = bundle.checkpoints;
      const item = { payload, hash: hashPayload(payload), bytes: Buffer.byteLength(JSON.stringify(payload)) };
      const key = `${payload.source}\u0000${payload.source_record_id}\u0000${payload.revision}`;
      const prior = batch.get(key);
      if (prior && prior.hash !== item.hash) throw journalError('USAGE_JOURNAL_CONFLICT', 'journal identity has different count evidence');
      batch.set(key, item);
    }
    const items = [...batch.values()];
    return db.transaction(() => {
      const capacity = db.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(payload_bytes),0) AS bytes FROM usage_journal_entries WHERE owner=? AND state='pending'").get(owner);
      let newCount = 0; let newBytes = 0; let duplicates = bundle.observations.length - items.length;
      for (const item of items) {
        if (isFenced(item.payload)) throw journalError('USAGE_PURGED', 'usage observation rejected by purge fence');
        const existing = db.prepare('SELECT payload_hash FROM usage_journal_entries WHERE owner=? AND source=? AND source_record_id=? AND revision=?').get(owner, item.payload.source, item.payload.source_record_id, item.payload.revision);
        if (existing) {
          if (existing.payload_hash !== item.hash) throw journalError('USAGE_JOURNAL_CONFLICT', 'journal identity has different count evidence');
          duplicates += 1;
        } else { newCount += 1; newBytes += item.bytes; }
      }
      if (capacity.count + newCount > maxObservations || capacity.bytes + newBytes > maxBytes) throw journalError('USAGE_JOURNAL_FULL', 'usage journal capacity exceeded');
      const insert = db.prepare('INSERT INTO usage_journal_entries (owner,source,source_record_id,revision,session_id,prompt_id,content_generation,payload_json,payload_hash,payload_bytes,committed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
      for (const item of items) {
        const existing = db.prepare('SELECT 1 FROM usage_journal_entries WHERE owner=? AND source=? AND source_record_id=? AND revision=?').get(owner, item.payload.source, item.payload.source_record_id, item.payload.revision);
        if (!existing) insert.run(owner, item.payload.source, item.payload.source_record_id, item.payload.revision, item.payload.session_id || null, item.payload.origin_prompt_id || null, item.payload.content_generation ?? null, JSON.stringify(item.payload), item.hash, item.bytes, iso(now));
      }
      return { accepted: newCount, duplicates };
    })();
  }
  function pending({ limit = 100, maxBytes = MAX_BATCH_BYTES } = {}) {
    const size = Math.min(Math.max(1, integer(limit, 100)), MAX_BATCH);
    const byteLimit = Math.min(Math.max(1, integer(maxBytes, MAX_BATCH_BYTES)), MAX_BATCH_BYTES);
    const selected = []; const due = iso(now); let version = null;
    // A bounded prefix preserves checkpoint ordering. A delayed/oversized
    // earlier input must never be skipped in favor of its later checkpoint.
    const rows = db.prepare("SELECT journal_id,payload_json,next_attempt_at FROM usage_journal_entries WHERE owner=? AND state='pending' ORDER BY journal_id LIMIT ?").all(owner, size);
    for (const row of rows) {
      if (!row.payload_json || (row.next_attempt_at && row.next_attempt_at > due)) break;
      const item = { journalId: row.journal_id, payload: JSON.parse(row.payload_json) };
      const currentVersion = item.payload.envelope_schema_version || 2;
      if (version !== null && version !== currentVersion) break;
      version = currentVersion;
      const request = materializeJournalPayloads([...selected, item].map((entry) => entry.payload), version === 3).input;
      const records = version === 3 ? request.observations.length + request.priceEvidence.length + request.checkpoints.length : request.length;
      if (records > MAX_BATCH || Buffer.byteLength(JSON.stringify(request)) > byteLimit) break;
      selected.push(item);
    }
    return selected;
  }
  function ids(values) {
    if (!Array.isArray(values) || values.length > MAX_BATCH) throw new TypeError(`journal ids must be an array of at most ${MAX_BATCH} safe integers`);
    const selected = [...new Set(values.map(Number))];
    if (selected.some((value) => !Number.isSafeInteger(value) || value < 1)) throw new TypeError('journal ids must be safe integers');
    return selected;
  }
  function changeState(values, state, reason = null, nextAttemptAt = null) {
    const selected = ids(values); if (!selected.length) return 0;
    const marks = selected.map(() => '?').join(',');
    const clearPayload = state === 'acknowledged' || state === 'rejected_visible';
    return db.prepare(`UPDATE usage_journal_entries SET state=?,reason=?,next_attempt_at=?,payload_json=CASE WHEN ? THEN NULL ELSE payload_json END,payload_bytes=CASE WHEN ? THEN 0 ELSE payload_bytes END,failure_count=failure_count+CASE WHEN ?='pending' THEN 1 ELSE 0 END WHERE owner=? AND journal_id IN (${marks}) AND state='pending'`).run(state, reason === null ? null : diagnosticCode(reason), nextAttemptAt, clearPayload ? 1 : 0, clearPayload ? 1 : 0, state, owner, ...selected).changes;
  }
  function acknowledge(values) { return changeState(values, 'acknowledged'); }
  function reject(values, reason) { return changeState(values, 'rejected_visible', reason); }
  function recordFailure(values, { nextAttemptAt = null, reason } = {}) {
    const due = nextAttemptAt === null || nextAttemptAt === undefined ? null : canonicalTime(nextAttemptAt, 'nextAttemptAt');
    return changeState(values, 'pending', diagnosticCode(reason), due);
  }
  function health() {
    const row = db.prepare("SELECT COUNT(*) AS pending,COALESCE(SUM(payload_bytes),0) AS bytes,MIN(committed_at) AS oldest_committed_at FROM usage_journal_entries WHERE owner=? AND state='pending'").get(owner);
    const rejected = db.prepare("SELECT COUNT(*) AS count FROM usage_journal_entries WHERE owner=? AND state='rejected_visible'").get(owner).count;
    return { pending: row.pending, bytes: row.bytes, oldest_committed_at: row.oldest_committed_at || null, rejected };
  }
  function purge({ sessionId, promptIds = [], contentGeneration = null } = {}) {
    if (!sessionId) throw new TypeError('sessionId is required');
    const prompts = [...new Set((Array.isArray(promptIds) ? promptIds : [promptIds]).map(String).filter(Boolean))];
    const generation = contentGeneration === null || contentGeneration === undefined ? null : integer(contentGeneration);
    return db.transaction(() => {
      const scoped = prompts.length ? prompts : ['*']; let purged = 0;
      for (const prompt of scoped) {
        const existing = db.prepare('SELECT content_generation FROM usage_journal_fences WHERE owner=? AND session_id=? AND prompt_id=?').get(owner, sessionId, prompt);
        const stronger = !existing ? generation : existing.content_generation === null || generation === null ? null : Math.max(existing.content_generation, generation);
        db.prepare('INSERT INTO usage_journal_fences (owner,session_id,prompt_id,content_generation,fenced_at) VALUES (?,?,?,?,?) ON CONFLICT(owner,session_id,prompt_id) DO UPDATE SET content_generation=excluded.content_generation,fenced_at=excluded.fenced_at').run(owner, sessionId, prompt, stronger, iso(now));
      }
      const clause = prompts.length ? ` AND prompt_id IN (${prompts.map(() => '?').join(',')})` : '';
      purged = db.prepare(`UPDATE usage_journal_entries SET state='purged_terminal',session_id=NULL,prompt_id=NULL,content_generation=NULL,payload_json=NULL,payload_bytes=0,reason='USAGE_PURGED',next_attempt_at=NULL WHERE owner=? AND session_id=?${clause}`).run(owner, sessionId, ...prompts).changes;
      return { purged, fenced: scoped.length };
    })();
  }
  async function invokeDrain(record, options) {
    if (typeof record !== 'function') throw new TypeError('record must be a function');
    const rows = pending(options); if (!rows.length) return { delivered: 0, rejected: 0, pending: 0 };
    const eligible = rows.filter((row) => !isFenced(row.payload));
    const firstVersion = eligible[0]?.payload.envelope_schema_version || 2;
    const active = eligible.filter((row) => (row.payload.envelope_schema_version || 2) === firstVersion);
    const fenced = rows.filter((row) => isFenced(row.payload));
    if (fenced.length) reject(fenced.map((row) => row.journalId), 'USAGE_PURGED');
    if (!active.length) return { delivered: 0, rejected: fenced.length, pending: health().pending };
    const version3 = active.every((row) => row.payload.envelope_schema_version === 3);
    const materialize = (entries) => materializeJournalPayloads(entries.map((row) => row.payload), version3);
    try {
      const request = materialize(active);
      const observations = request.observations;
      const receipt = await record(request.input);
      if (version3) {
        const verified = validateCommittedUsageReceipt(receipt, observations);
        if (!verified.valid) {
          recordFailure(active.map((row) => row.journalId), { reason: 'DELIVERY_FAILURE' });
          options.diagnostic?.({ code: verified.code });
          return { delivered: 0, rejected: fenced.length, pending: health().pending };
        }
        acknowledge(active.map((row) => row.journalId));
        return { delivered: receipt.inserted + receipt.duplicates, fenced_skipped: receipt.fenced_skipped, rejected: fenced.length, pending: health().pending };
      }
      // A destination acknowledgement is a receipt, not merely a resolved
      // promise.  A missing or partial receipt leaves every row pending for
      // replay; this is what makes a lost acknowledgement safe.
      if (!receipt || !Number.isSafeInteger(receipt.inserted) || !Number.isSafeInteger(receipt.duplicates)
        || receipt.inserted < 0 || receipt.duplicates < 0 || !Array.isArray(receipt.conflicts)
        || receipt.inserted + receipt.duplicates + receipt.conflicts.length !== active.length) {
        recordFailure(active.map((row) => row.journalId), { reason: 'DELIVERY_FAILURE' });
        if (typeof options.diagnostic === 'function') options.diagnostic({ code: 'DELIVERY_FAILURE' });
        return { delivered: 0, rejected: fenced.length, pending: health().pending };
      }
      const conflictKeys = new Set((receipt?.conflicts || []).map((item) => `${item.source}\u0000${item.source_record_id}\u0000${item.revision}`));
      const conflicted = active.filter((row) => conflictKeys.has(`${row.payload.source}\u0000${row.payload.source_record_id}\u0000${row.payload.revision}`));
      const okay = active.filter((row) => !conflicted.includes(row));
      acknowledge(okay.map((row) => row.journalId));
      reject(conflicted.map((row) => row.journalId), 'USAGE_JOURNAL_CONFLICT');
      return { delivered: okay.length, rejected: conflicted.length + fenced.length, pending: health().pending };
    } catch (error) {
      if (version3) {
        // Exceptions contain no per-input terminal fence or commit proof.
        recordFailure(active.map((row) => row.journalId), { reason: 'DELIVERY_FAILURE' });
        if (typeof options.diagnostic === 'function') options.diagnostic({ code: 'DELIVERY_FAILURE' });
        return { delivered: 0, rejected: fenced.length, pending: health().pending };
      }
      if (error?.code === 'USAGE_PURGED' && active.length > 1) {
        let delivered = 0; let rejected = fenced.length;
        for (const row of active) {
          try {
            const receipt = await record(materialize([row]).input);
            if (!receipt || !Number.isSafeInteger(receipt.inserted) || !Number.isSafeInteger(receipt.duplicates) || receipt.inserted < 0 || receipt.duplicates < 0 || receipt.inserted + receipt.duplicates !== 1 || !Array.isArray(receipt.conflicts) || receipt.conflicts.length) throw new Error('incomplete legacy receipt');
            acknowledge([row.journalId]); delivered += 1;
          }
          catch (individual) {
            if (individual?.code === 'USAGE_PURGED') { reject([row.journalId], 'USAGE_PURGED'); rejected += 1; }
            else { recordFailure([row.journalId], { nextAttemptAt: null, reason: individual?.code }); if (typeof options.diagnostic === 'function') options.diagnostic({ code: 'DELIVERY_FAILURE' }); }
          }
        }
        return { delivered, rejected, pending: health().pending };
      }
      if (error?.code === 'USAGE_PURGED') reject(active.map((row) => row.journalId), 'USAGE_PURGED');
      else { recordFailure(active.map((row) => row.journalId), { nextAttemptAt: null, reason: error?.code }); if (typeof options.diagnostic === 'function') options.diagnostic({ code: 'DELIVERY_FAILURE' }); }
      return { delivered: 0, rejected: fenced.length + (error?.code === 'USAGE_PURGED' ? active.length : 0), pending: health().pending };
    }
  }
  function drain(record, { limit = 100, diagnostic = null } = {}) {
    const task = draining.then(() => invokeDrain(record, { limit, diagnostic }));
    draining = task.catch(() => {});
    return task;
  }
  return { enqueueObservations, pending, acknowledge, reject, recordFailure, health, purge, drain };
}

module.exports = { ensureUsageJournalSchema, createUsageJournal, _usageJournalSchemaApplyCountForTests };
