'use strict';

const VALID_HARNESSES = new Set(['claude-code', 'codex-cli']);
const VALID_STATES = new Set(['advertised', 'observed', 'conformant', 'production', 'quarantined']);
const VALID_PROTOCOLS = new Set(['anthropic-messages', 'openai-chat', 'openai-responses']);
const HARNESS_PROTOCOLS = Object.freeze({
  'claude-code': new Set(['anthropic-messages', 'openai-chat']),
  'codex-cli': new Set(['openai-responses', 'openai-chat']),
});
const VALID_COUNT_TOKENS_MODES = new Set(['upstream', 'local-estimate', 'unsupported']);
const CAPABILITY_KEYS = new Set([
  'count_tokenizer',
  'generation_protocol', 'count_tokens_mode', 'max_output_tokens', 'reasoning_field', 'reasoning_replay', 'effort_params', 'default_effort',
]);
const VALID_DEFAULT_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);
const EVIDENCE_KEYS = new Set(['source', 'observed_at', 'checked_at', 'verifier', 'artifact_sha256']);
const EVIDENCE_SOURCES = new Set(['fixture', 'operator', 'catalog', 'vendor-docs', 'runtime-observation', 'automated-check']);
const EVIDENCE_VERIFIERS = new Set(['worker-runtime-v1', 'catalog-import-v1', 'operator-review-v1']);
const FORBIDDEN_KEY = /(?:header|credential|secret|prompt|response|reasoning.?text|api.?key|authorization|cookie)/i;
const FORBIDDEN_TOKEN_KEY = /^(?:access|auth|bearer|refresh)[_-]?token$/i;
const { validateCountTokenizer, isSafeReasoningField } = require('./model-worker-capability-options');

function rejectForbidden(value, path = 'value') {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEY.test(key) || FORBIDDEN_TOKEN_KEY.test(key)) throw new TypeError(`${path}.${key} is not allowed`);
    rejectForbidden(child, `${path}.${key}`);
  }
}

function exactObject(input, allowed, label) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError(`${label} must be an object`);
  rejectForbidden(input, label);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new TypeError(`${label}.${key} is not allowed`);
  }
}

function validateEffortParams(input, path = 'effort_params') {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError(`${path} must be an object`);
  for (const [key, value] of Object.entries(input)) {
    if (!/^[a-z][a-z0-9_-]{0,31}$/i.test(key) || FORBIDDEN_KEY.test(key) || FORBIDDEN_TOKEN_KEY.test(key)) {
      throw new TypeError(`${path}.${key} is not allowed`);
    }
    if (value && typeof value === 'object') {
      if (Array.isArray(value)) throw new TypeError(`${path}.${key} must not be an array`);
      validateEffortParams(value, `${path}.${key}`);
    } else if (typeof value === 'string' && !/^[a-z0-9_.:-]{1,64}$/i.test(value)) {
      throw new TypeError(`${path}.${key} must be a short protocol value`);
    } else if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new TypeError(`${path}.${key} must be finite`);
    } else if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) {
      throw new TypeError(`${path}.${key} has an unsupported value`);
    }
  }
}

function validateWorkerRouteCapability(input = {}) {
  if (typeof input.provider_id !== 'string' || !input.provider_id.trim() || input.provider_id !== input.provider_id.trim()) {
    throw new TypeError('provider_id must be an exact non-empty string');
  }
  if (typeof input.model_id !== 'string' || !input.model_id.trim() || input.model_id !== input.model_id.trim()) {
    throw new TypeError('model_id must be an exact non-empty string');
  }
  if (!VALID_HARNESSES.has(input.harness)) throw new TypeError('harness must be claude-code or codex-cli');
  if (!VALID_STATES.has(input.state)) throw new TypeError('invalid worker capability state');
  if (!Number.isSafeInteger(input.revision) || input.revision < 1) throw new TypeError('revision must be a positive safe integer');
  if (typeof input.expires_at !== 'string' || !Number.isFinite(Date.parse(input.expires_at))) {
    throw new TypeError('expires_at must be a valid timestamp');
  }

  exactObject(input.capabilities, CAPABILITY_KEYS, 'capabilities');
  for (const key of CAPABILITY_KEYS) {
    if (key === 'default_effort' || key === 'reasoning_replay' || key === 'count_tokenizer') continue;
    if (!Object.prototype.hasOwnProperty.call(input.capabilities, key)) throw new TypeError(`capabilities.${key} is required`);
  }
  if (input.capabilities.default_effort !== undefined && input.capabilities.default_effort !== null
    && !VALID_DEFAULT_EFFORTS.has(input.capabilities.default_effort)) {
    throw new TypeError('capabilities.default_effort must be null or low|medium|high|xhigh');
  }
  if (input.capabilities.generation_protocol !== null && !VALID_PROTOCOLS.has(input.capabilities.generation_protocol)) {
    throw new TypeError('invalid generation_protocol');
  }
  if (input.capabilities.generation_protocol !== null
    && !HARNESS_PROTOCOLS[input.harness].has(input.capabilities.generation_protocol)) {
    throw new TypeError(`generation_protocol is not supported by harness ${input.harness}`);
  }
  if (!VALID_COUNT_TOKENS_MODES.has(input.capabilities.count_tokens_mode)) throw new TypeError('invalid count_tokens_mode');
  if (input.capabilities.max_output_tokens !== null
    && (!Number.isSafeInteger(input.capabilities.max_output_tokens) || input.capabilities.max_output_tokens < 1)) {
    throw new TypeError('max_output_tokens must be a positive safe integer or null');
  }
  if (input.capabilities.reasoning_field !== null && typeof input.capabilities.reasoning_field !== 'string') {
    throw new TypeError('reasoning_field must be a string or null');
  }
  if (typeof input.capabilities.reasoning_field === 'string'
    && !/^[a-z][a-z0-9_.-]{0,63}$/i.test(input.capabilities.reasoning_field)) {
    throw new TypeError('reasoning_field must be a field name');
  }
  const reasoningReplay = input.capabilities.reasoning_replay ?? null;
  if (reasoningReplay !== null && reasoningReplay !== 'text') throw new TypeError('reasoning_replay must be null or text');
  if (reasoningReplay === 'text' && (input.harness !== 'claude-code'
    || input.capabilities.generation_protocol !== 'openai-chat'
    || typeof input.capabilities.reasoning_field !== 'string' || !input.capabilities.reasoning_field
    || !isSafeReasoningField(input.capabilities.reasoning_field))) {
    throw new TypeError('reasoning_replay text requires openai-chat and a reasoning_field');
  }
  if (input.capabilities.effort_params !== null
    && (!input.capabilities.effort_params || typeof input.capabilities.effort_params !== 'object'
      || Array.isArray(input.capabilities.effort_params))) {
    throw new TypeError('effort_params must be an object or null');
  }
  if (input.capabilities.effort_params !== null) validateEffortParams(input.capabilities.effort_params);
  const countTokenizer = validateCountTokenizer(input.capabilities.count_tokenizer, input.capabilities.count_tokens_mode,
    input.harness, input.capabilities.generation_protocol);

  const evidence = input.evidence || {};
  exactObject(evidence, EVIDENCE_KEYS, 'evidence');
  if (Object.keys(evidence).length === 0) throw new TypeError('evidence metadata is required');
  for (const [key, value] of Object.entries(evidence)) {
    if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) throw new TypeError(`evidence.${key} must be scalar`);
    if (key === 'source' && value !== null && !EVIDENCE_SOURCES.has(value)) throw new TypeError('evidence.source is not recognized');
    if (key === 'verifier' && value !== null && !EVIDENCE_VERIFIERS.has(value)) throw new TypeError('evidence.verifier is not recognized');
    if (key === 'artifact_sha256' && value !== null && !/^[a-f0-9]{64}$/i.test(value)) throw new TypeError('evidence.artifact_sha256 must be a SHA-256 digest');
    if ((key === 'observed_at' || key === 'checked_at') && value !== null
      && (typeof value !== 'string' || !Number.isFinite(Date.parse(value)))) {
      throw new TypeError(`evidence.${key} must be a timestamp`);
    }
  }
  if (input.state === 'conformant' || input.state === 'production') {
    const expiry = Date.parse(input.expires_at);
    const checkedAt = Date.parse(evidence.checked_at || '');
    if (expiry <= Date.now() || !Number.isFinite(checkedAt) || checkedAt > Date.now() || checkedAt > expiry) {
      throw new TypeError(`${input.state} capability requires current checked evidence and a future expiry`);
    }
    if (!evidence.verifier && !evidence.artifact_sha256) {
      throw new TypeError(`${input.state} capability requires a verifier or artifact digest`);
    }
  }
  return {
    provider_id: input.provider_id,
    model_id: input.model_id,
    harness: input.harness,
    state: input.state,
    revision: input.revision,
    expires_at: new Date(Date.parse(input.expires_at)).toISOString(),
    capabilities: {
      generation_protocol: input.capabilities.generation_protocol,
      count_tokens_mode: input.capabilities.count_tokens_mode,
      max_output_tokens: input.capabilities.max_output_tokens,
      reasoning_field: input.capabilities.reasoning_field,
      reasoning_replay: reasoningReplay,
      count_tokenizer: countTokenizer,
      effort_params: input.capabilities.effort_params,
      default_effort: input.capabilities.default_effort ?? null,
    },
    evidence,
  };
}

function ensureWorkerRouteCapabilitySchema(db) {
  if (!db?.exec) throw new TypeError('worker route capability schema requires a SQLite database handle');
  db.exec(`
    CREATE TABLE IF NOT EXISTS worker_route_capabilities (
      provider_id TEXT NOT NULL REFERENCES model_providers(id) ON DELETE CASCADE,
      model_id TEXT NOT NULL CHECK (length(model_id) > 0 AND model_id = trim(model_id)),
      harness TEXT NOT NULL CHECK (harness IN ('claude-code', 'codex-cli')),
      state TEXT NOT NULL CHECK (state IN ('advertised', 'observed', 'conformant', 'production', 'quarantined')),
      revision INTEGER NOT NULL CHECK (revision > 0),
      expires_at TEXT NOT NULL CHECK (julianday(expires_at) IS NOT NULL),
      capabilities_json TEXT NOT NULL CHECK (
        json_valid(capabilities_json)
        AND json_type(capabilities_json) = 'object'
        AND COALESCE(json_type(capabilities_json, '$.generation_protocol'), '') IN ('text', 'null')
        AND COALESCE(json_type(capabilities_json, '$.count_tokens_mode'), '') = 'text'
        AND json_extract(capabilities_json, '$.count_tokens_mode') IN ('upstream', 'local-estimate', 'unsupported')
        AND COALESCE(json_type(capabilities_json, '$.max_output_tokens'), '') IN ('integer', 'null')
        AND COALESCE(json_type(capabilities_json, '$.reasoning_field'), '') IN ('text', 'null')
        AND COALESCE(json_type(capabilities_json, '$.reasoning_replay'), 'null') IN ('text', 'null')
        AND COALESCE(json_extract(capabilities_json, '$.reasoning_replay'), 'null') IN ('text', 'null')
        AND COALESCE(json_type(capabilities_json, '$.count_tokenizer'), 'null') IN ('object', 'null')
        AND COALESCE(json_type(capabilities_json, '$.effort_params'), '') IN ('object', 'null')
      ),
      evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json) AND json_type(evidence_json) = 'object'),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      CHECK (state NOT IN ('conformant', 'production') OR (
        COALESCE(json_type(evidence_json, '$.checked_at'), '') = 'text'
        AND (json_type(evidence_json, '$.verifier') = 'text' OR json_type(evidence_json, '$.artifact_sha256') = 'text')
      )),
      PRIMARY KEY (provider_id, model_id, harness)
    );
    CREATE INDEX IF NOT EXISTS idx_worker_route_capabilities_expiry
      ON worker_route_capabilities(provider_id, expires_at);
    CREATE TABLE IF NOT EXISTS worker_route_capability_evidence (
      provider_id TEXT NOT NULL,
      model_id TEXT NOT NULL CHECK (length(model_id) > 0 AND model_id = trim(model_id)),
      harness TEXT NOT NULL CHECK (harness IN ('claude-code', 'codex-cli')),
      revision INTEGER NOT NULL CHECK (revision > 0),
      state TEXT NOT NULL CHECK (state IN ('advertised', 'observed', 'conformant', 'production', 'quarantined')),
      evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json) AND json_type(evidence_json) = 'object'),
      recorded_at TEXT NOT NULL,
      PRIMARY KEY (provider_id, model_id, harness, revision)
    );
    CREATE INDEX IF NOT EXISTS idx_worker_route_capability_evidence_tuple
      ON worker_route_capability_evidence(provider_id, model_id, harness, revision DESC);
    CREATE TRIGGER IF NOT EXISTS trg_worker_route_capability_evidence_immutable_update
    BEFORE UPDATE ON worker_route_capability_evidence
    BEGIN SELECT RAISE(ABORT, 'worker route capability evidence is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS trg_worker_route_capability_evidence_immutable_delete
    BEFORE DELETE ON worker_route_capability_evidence
    BEGIN SELECT RAISE(ABORT, 'worker route capability evidence is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS trg_worker_route_capabilities_no_sensitive_keys_insert
    BEFORE INSERT ON worker_route_capabilities
    WHEN EXISTS (
      SELECT 1 FROM json_tree(NEW.capabilities_json)
       WHERE lower(CAST(key AS TEXT)) LIKE '%header%'
          OR lower(CAST(key AS TEXT)) LIKE '%credential%'
          OR lower(CAST(key AS TEXT)) LIKE '%secret%'
          OR lower(CAST(key AS TEXT)) IN ('token', 'access_token', 'auth_token', 'bearer_token', 'refresh_token')
          OR lower(CAST(key AS TEXT)) LIKE '%prompt%'
          OR lower(CAST(key AS TEXT)) LIKE '%response%'
          OR lower(CAST(key AS TEXT)) LIKE '%reasoning_text%'
          OR lower(CAST(key AS TEXT)) LIKE '%api_key%'
          OR lower(CAST(key AS TEXT)) LIKE '%authorization%'
          OR lower(CAST(key AS TEXT)) LIKE '%cookie%'
    ) OR EXISTS (
      SELECT 1 FROM json_tree(NEW.evidence_json)
       WHERE lower(CAST(key AS TEXT)) LIKE '%header%'
          OR lower(CAST(key AS TEXT)) LIKE '%credential%'
          OR lower(CAST(key AS TEXT)) LIKE '%secret%'
          OR lower(CAST(key AS TEXT)) IN ('token', 'access_token', 'auth_token', 'bearer_token', 'refresh_token')
          OR lower(CAST(key AS TEXT)) LIKE '%prompt%'
          OR lower(CAST(key AS TEXT)) LIKE '%response%'
          OR lower(CAST(key AS TEXT)) LIKE '%reasoning_text%'
          OR lower(CAST(key AS TEXT)) LIKE '%api_key%'
          OR lower(CAST(key AS TEXT)) LIKE '%authorization%'
          OR lower(CAST(key AS TEXT)) LIKE '%cookie%'
    )
    BEGIN SELECT RAISE(ABORT, 'sensitive fields are not allowed in worker capabilities'); END;
    CREATE TRIGGER IF NOT EXISTS trg_worker_route_capabilities_no_sensitive_keys_update
    BEFORE UPDATE OF capabilities_json, evidence_json ON worker_route_capabilities
    WHEN EXISTS (
      SELECT 1 FROM json_tree(NEW.capabilities_json)
       WHERE lower(CAST(key AS TEXT)) LIKE '%header%'
          OR lower(CAST(key AS TEXT)) LIKE '%credential%'
          OR lower(CAST(key AS TEXT)) LIKE '%secret%'
          OR lower(CAST(key AS TEXT)) IN ('token', 'access_token', 'auth_token', 'bearer_token', 'refresh_token')
          OR lower(CAST(key AS TEXT)) LIKE '%prompt%'
          OR lower(CAST(key AS TEXT)) LIKE '%response%'
          OR lower(CAST(key AS TEXT)) LIKE '%reasoning_text%'
          OR lower(CAST(key AS TEXT)) LIKE '%api_key%'
          OR lower(CAST(key AS TEXT)) LIKE '%authorization%'
          OR lower(CAST(key AS TEXT)) LIKE '%cookie%'
    ) OR EXISTS (
      SELECT 1 FROM json_tree(NEW.evidence_json)
       WHERE lower(CAST(key AS TEXT)) LIKE '%header%'
          OR lower(CAST(key AS TEXT)) LIKE '%credential%'
          OR lower(CAST(key AS TEXT)) LIKE '%secret%'
          OR lower(CAST(key AS TEXT)) IN ('token', 'access_token', 'auth_token', 'bearer_token', 'refresh_token')
          OR lower(CAST(key AS TEXT)) LIKE '%prompt%'
          OR lower(CAST(key AS TEXT)) LIKE '%response%'
          OR lower(CAST(key AS TEXT)) LIKE '%reasoning_text%'
          OR lower(CAST(key AS TEXT)) LIKE '%api_key%'
          OR lower(CAST(key AS TEXT)) LIKE '%authorization%'
          OR lower(CAST(key AS TEXT)) LIKE '%cookie%'
    )
    BEGIN SELECT RAISE(ABORT, 'sensitive fields are not allowed in worker capabilities'); END;
  `);
  db.exec(`
    INSERT OR IGNORE INTO worker_route_capability_evidence
      (provider_id, model_id, harness, revision, state, evidence_json, recorded_at)
    SELECT provider_id, model_id, harness, revision, state, evidence_json, updated_at
      FROM worker_route_capabilities
  `);
}

module.exports = {
  ensureWorkerRouteCapabilitySchema,
  validateWorkerRouteCapability,
  VALID_HARNESSES,
  VALID_STATES,
};
