'use strict';

// The ADMIN write surface for the
// executable / trust-bearing settings keys. lib/api/settings-write.js refuses every key in
// ADMIN_SETTING_KEYS with 400 `setting_key_admin_only`; this route is the only way to write them.
//
//   PUT /api/admin/settings/:key     body: { value }
//
// Auth (lib/auth-rules/init/02.js): admin scope + mutation. Step-up was retired by design
// decision, so a caller holding `admin` works from anywhere with no ceremony. A key outside
// ADMIN_SETTING_KEYS is 404 (`unknown_admin_setting_key`) and is never written; an invalid value is
// 400 (`invalid_setting_value`) and is never written.
//
// Wiring (server/init/13.js): `configure({ dbModule, readJsonRequestBody, sendJsonResponse })` then
// `register()` — same idiom as lib/api/access.js / lib/api/access-status.js.

const { registerApiRoutes } = require('../api-router');
const { isAdminSettingKey } = require('../settings-key-policy');

let _deps = null;

function configure(deps = {}) {
  _deps = deps;
}

// A posix absolute path or a Windows drive path — the only shapes `trusted_repo_roots` may hold.
const ABSOLUTE_PATH_RE = /^(?:[A-Za-z]:[\\/]|\/)/;

// `value` may arrive as the array itself or as a JSON-encoded array (an admin pasting a JSON
// document through a form). Either way the STORED value is a real array, because that is what every
// reader does: `Array.isArray(getSetting(...))` (lib/auto-approval-verifier.js:385).
function _coerceStringArray(value) {
  let parsed = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      return { ok: false, error: 'expected_json_array' };
    }
  }
  if (!Array.isArray(parsed)) return { ok: false, error: 'expected_string_array' };
  for (const item of parsed) {
    if (typeof item !== 'string') return { ok: false, error: 'expected_string_array' };
  }
  return { ok: true, value: parsed };
}

// A `trusted_repo_roots` write changes the
// root set, so warm the new roots' fs facts (repo root + origin remote) off the main thread before the
// next typed line needs them. Fire-and-forget: `prewarmRootFacts` reports its own failure and never
// rejects; a miss only means the first read of a root computes once on main. Never affects the
// settings write's outcome.
function _prewarmTrustedRoots(value) {
  try {
    const pending = require('../trusted-repos').prewarmRootFacts(value);
    if (pending && typeof pending.catch === 'function') {
      pending.catch(() => { /* expected: prewarmRootFacts reports its own failure and never rejects; this guards a future change */ });
    }
  } catch (error) {
    void error; /* REPORT: a prewarm that could not even be dispatched is a missed warm-up, never a failed settings write */
  }
}

// Mirrors the shape PUT /api/hooks/status validates before it persists the same setting
// (api-prompts.js:7554-7565): three optional command strings, an optional boolean and a bounded
// timeout. Anything else is refused rather than stored.
function _validateStatusHooks(value) {
  if (value === null) return { ok: true, value: null };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'expected_object' };
  const next = {};
  for (const field of ['onIdle', 'onBusy', 'onWaitingInput']) {
    if (field in value) {
      if (typeof value[field] !== 'string') return { ok: false, error: `expected_string:${field}` };
      next[field] = value[field].trim();
    }
  }
  if ('enabled' in value) {
    if (typeof value.enabled !== 'boolean') return { ok: false, error: 'expected_boolean:enabled' };
    next.enabled = value.enabled;
  }
  if ('timeoutMs' in value) {
    const timeoutMs = Number(value.timeoutMs);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 120_000) return { ok: false, error: 'expected_timeout_ms' };
    next.timeoutMs = Math.floor(timeoutMs);
  }
  return { ok: true, value: next };
}

/** Per-key value validation. Exported so the focused unit test can pin each contract directly. */
function validateAdminSettingValue(key, value) {
  switch (key) {
    case 'auto_approval_verifier_command': {
      // The command line itself. An empty string is meaningful: it clears the override and returns
      // the verifier to its built-in provider mode (lib/auto-approval-verifier.js:381).
      if (typeof value !== 'string') return { ok: false, error: 'expected_string' };
      return { ok: true, value };
    }
    case 'auto_approval_verifier_args': {
      // null clears the argv; with no args the command falls back to `/bin/sh -c`.
      if (value === null) return { ok: true, value: null };
      return _coerceStringArray(value);
    }
    case 'ctm_status_hooks':
      return _validateStatusHooks(value);
    case 'trusted_repo_roots': {
      const array = _coerceStringArray(value);
      if (!array.ok) return array;
      for (const root of array.value) {
        if (!ABSOLUTE_PATH_RE.test(root)) return { ok: false, error: 'expected_absolute_paths' };
      }
      return array;
    }
    case 'repo_trust_enforce': {
      // The enforcement switch for trusted_repo_roots. Only a literal boolean is stored; any other
      // shape is refused, so no string ("true", "1") can turn enforcement on by accident.
      if (typeof value !== 'boolean') return { ok: false, error: 'expected_boolean' };
      return { ok: true, value };
    }
    default:
      return { ok: false, error: 'not_an_admin_setting_key' };
  }
}

async function handlePutAdminSetting(req, res, url, params) {
  const send = (status, payload) => _deps.sendJsonResponse(res, status, payload);
  const key = String((params && params.key) || '');
  if (!isAdminSettingKey(key)) {
    // An unknown key is a 404, not a 400: the route only ever addresses ADMIN_SETTING_KEYS.
    send(404, { ok: false, code: 'unknown_admin_setting_key', key });
    return;
  }
  let body;
  try {
    body = await _deps.readJsonRequestBody(req);
  } catch {
    send(400, { ok: false, code: 'invalid_body', key });
    return;
  }
  const verdict = validateAdminSettingValue(key, body ? body.value : undefined);
  if (!verdict.ok) {
    send(400, { ok: false, code: 'invalid_setting_value', key, error: verdict.error });
    return;
  }
  try {
    await _deps.dbModule.setSetting(key, verdict.value);
  } catch (error) {
    // Nothing was written (setSetting rejects before/at the write). Report, never claim success.
    send(500, { ok: false, code: 'setting_write_failed', key, error: error?.message || String(error) });
    return;
  }
  // Only the trust LIST changes the fs facts; warm them after a successful write.
  if (key === 'trusted_repo_roots') _prewarmTrustedRoots(verdict.value);
  send(200, { ok: true, key, value: verdict.value });
}

function register() {
  registerApiRoutes('admin-settings', [
    {
      method: 'PUT',
      regex: /^\/api\/admin\/settings\/(?<key>[^/]+)$/,
      handler: handlePutAdminSetting,
    },
  ]);
}

module.exports = { configure, register, validateAdminSettingValue, handlePutAdminSetting };
