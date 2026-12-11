'use strict';

// Codex
// 0.165.0 persists a harness-authored reasoning-configuration control record in the rollout as
// `response_item` / `configuration_update`. The tagged release source
// (codex-rs/protocol/src/models/configuration_update.rs -> ConfigurationReasoning { effort },
// codex-rs/core/src/client.rs @ rust-v0.165.0) enables the update only for native
// OpenAI targets that advertise it and REMOVES configuration updates from the outgoing request copy
// for every other target, so the record is source history CTM classifies (and never rewrites) --
// the selected effort is the source model's own setting and is never adopted as CTM's.
//
// This module is the ONE shape definition for that record. It is PURE: no file effects, no runtime
// version check, no enum/version list. The scanner (lib/history-transition-read-op.js) uses it to
// classify the record into its own history kind; the planner
// (lib/harness-history-transition.js) decides where that kind may travel.
const ENVELOPE_KEYS = new Set(['type', 'payload', 'timestamp', 'ordinal', 'metadata']);
const PAYLOAD_KEYS = new Set(['type', 'reasoning']);
const METADATA_KEYS = new Set(['client_authored', 'harness_authored_configuration']);

function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// A record is a native configuration update only when every measured field is exact: the envelope
// carries no unknown key, `type` is the `response_item` envelope, the payload holds exactly
// `type`/`reasoning` with a nonblank effort STRING (never an enum or version list), and the payload
// matches the native harness-authored marker the REQUIRED `harness_authored_configuration: true`
// names. This is SHAPE validation, not cryptographic authentication: the marker only has to match
// the value the native harness writes. Any other shape returns false so the caller's existing
// refusal fires unchanged.
function isNativeConfigurationUpdate(record) {
  if (!isRecord(record)) return false;
  if (Object.keys(record).some((key) => !ENVELOPE_KEYS.has(key))) return false;
  if (record.type !== 'response_item') return false;
  if (Object.hasOwn(record, 'timestamp') && typeof record.timestamp !== 'string') return false;
  if (record.ordinal !== undefined && record.ordinal !== null
      && (!Number.isSafeInteger(record.ordinal) || record.ordinal < 0)) return false;
  if (!Object.hasOwn(record, 'metadata') || !isRecord(record.metadata)) return false;
  const metadata = record.metadata;
  if (Object.keys(metadata).some((key) => !METADATA_KEYS.has(key))) return false;
  if (metadata.harness_authored_configuration !== true) return false;
  if (Object.hasOwn(metadata, 'client_authored') && metadata.client_authored !== false) return false;
  if (!isRecord(record.payload)) return false;
  const payload = record.payload;
  if (Object.keys(payload).length !== PAYLOAD_KEYS.size) return false;
  if (Object.keys(payload).some((key) => !PAYLOAD_KEYS.has(key))) return false;
  if (payload.type !== 'configuration_update') return false;
  if (!isRecord(payload.reasoning)) return false;
  const reasoningKeys = Object.keys(payload.reasoning);
  if (reasoningKeys.length !== 1 || reasoningKeys[0] !== 'effort') return false;
  const effort = payload.reasoning.effort;
  return typeof effort === 'string' && effort.trim().length > 0;
}

module.exports = { isNativeConfigurationUpdate };
