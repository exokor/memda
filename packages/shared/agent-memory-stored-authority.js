'use strict';

/*
 * The shared agent-memory integrity contract: the PURE,
 * SHARED read door for a STORED source-authority document.
 *
 * WHY THIS EXISTS. A reader that holds only (a) the stored `authority_json` string and (b) the
 * actual stored row's own identity (its stable key, its exact text and its CTM root) must be able to
 * answer "is this a proven owner origin for EXACTLY this text?" without importing a database, a
 * service or either application. The algorithm already lives in the shared binder
 * (`./agent-memory-source-binding.js#validateStoredSourceAuthority`); this module is a THIN
 * retained-custody adapter over it — it re-implements NO part of the proof.
 *
 * THE ONE THING IT ADDS. The stored document retains the source CUSTODY the writer committed to
 * (source positions, provider lifetime, source id, fingerprint, position unit and the pinned window
 * end). A reader that only has the row does not know those independently, so this adapter reads them
 * back out of the retained binding AS INTERNAL CUSTODY and hands them to the shared validator, which
 * then RECOMPUTES the source hash (from the exact text), the binding revision (over the immutable
 * origin snapshot plus the binding) and the immutable origin revision, and enforces the closed
 * version/keys/reason vocabulary. A tampered position, provider, root, key or revision therefore
 * cannot survive the recomputation.
 *
 * WHAT IT NEVER DOES: it mints no seal (`sealPromptOrigin` is never called here), so its result is
 * advisory data, never write authority; it never falls back to a role/actor label; and it never
 * invents a value for a missing field. A missing/oversized/malformed document, a wrong stable key,
 * a wrong root or a non-string text returns null. An `unknown` state is returned AS unknown — the
 * caller must still test `state === 'proved'` and the actor.
 *
 * PURE: `node:crypto` transitively (through the shared modules) and nothing else. No filesystem, no
 * database, no network, no clock, no process state, no CTM lib and no Memda module.
 */

const { AUTHORITY_MAX_CHARS, validateStoredSourceAuthority } = require('./agent-memory-source-binding');
const { isBoundedId } = require('./agent-memory-contract');

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Read the validated authority envelope retained in one stored `authority_json` for EXACTLY this
 * row.
 *
 * @param {unknown} rawJson the stored authority_json document
 * @param {{stable_key: string, text: string, ctm_session_id: string}} exactRow
 *        the ACTUAL stored row's own identity: its stable key (the projection prefix already
 *        stripped), its exact source text and its CTM root.
 * @returns {object|null} the frozen validated envelope (`proved` or `unknown`), or null when the
 *          document is missing, malformed, oversized, or does not bind exactly this key/root/text.
 */
function readStoredSourceAuthority(rawJson, exactRow = {}) {
  // LENGTH FIRST, before any parser sees the bytes; the shared bound is the one the writer used.
  if (typeof rawJson !== 'string' || rawJson.length === 0 || rawJson.length > AUTHORITY_MAX_CHARS) return null;
  const exact = isPlainObject(exactRow) ? exactRow : {};
  const stableKey = exact.stable_key;
  const ctmSessionId = exact.ctm_session_id;
  const text = exact.text;
  if (!isBoundedId(stableKey)) return null;
  if (!isBoundedId(ctmSessionId)) return null;
  if (typeof text !== 'string') return null;

  // Read the RETAINED custody only; the shared validator is what makes it proof (or refuses it).
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  const binding = parsed.binding;
  if (!isPlainObject(binding)) return null;

  return validateStoredSourceAuthority(rawJson, {
    stable_key: stableKey,
    text,
    source_position_start: binding.position_start,
    source_position_end: binding.position_end,
  }, {
    ctm_session_id: ctmSessionId,
    provider_session_id: binding.provider_session_id,
    source_id: binding.source_id,
    source_fingerprint: binding.source_fingerprint,
    position_unit: binding.position_unit,
    window_end: binding.window_end,
  });
}

module.exports = { readStoredSourceAuthority };
