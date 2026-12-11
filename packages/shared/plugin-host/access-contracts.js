'use strict';

// The access-row CONTRACTS — the safe-snapshot whitelist/projector and the action-descriptor
// validators — split out of `packages/shared/plugin-host/index.js` so the host file stays under its size cap
// and one module owns the truth about what a plugin may put on an Access row.
//
// Two properties matter more than anything else here:
//
//   GETTER-SAFE. A snapshot is plugin-authored data, so nothing is ever spread and no accessor is
//   ever invoked: every field is read through `readOwnValue`, which returns a data property's value
//   and `undefined` for a getter. A hostile `token`/`enrolled` getter therefore never runs.
//
//   BOUNDED. Every field is type-checked against a closed enum or a bounded shape: unknown enum
//   values degrade to `unknown` (never a raw plugin string), strings are length-capped and stripped
//   of control characters, epochs must be finite numbers, and an `origin`/`providerOrigin` is kept
//   only when it is a bare PUBLIC https origin — loopback, RFC1918, link-local and ULA hosts are
//   dropped, because an Access row must never advertise a private address as a public origin.

const ACCESS_SNAPSHOT_SCHEMA = 1;

const ACCESS_AVAILABILITY = Object.freeze(['available', 'missing', 'unsupported', 'unknown']);
const ACCESS_CONNECTORS = Object.freeze(['connected', 'connecting', 'stopped', 'stale', 'unknown']);
// `stale_path` — the installed job exists but the program it runs is gone.
const ACCESS_SERVICES = Object.freeze(['running', 'stopped', 'unsupported', 'other_instance', 'stale_path', 'unknown']);
const ACCESS_REASONS = Object.freeze([
  'not_enrolled', 'disabled_by_user', 'outbound_only_machine', 'relay_client_unavailable',
  'service_missing', 'service_other_instance', 'service_stale_path', 'certificate_pending', 'connector_stale',
  'provider_disabled', 'quota_exceeded', 'migration_required', 'enrollment_outcome_unknown',
  'probe_failed',
]);

/** Longest string a snapshot field may carry into the UI (identity/host/reason-sized values). */
const ACCESS_SNAPSHOT_STRING_MAX = 200;

/** Control characters are never legitimate in a rendered identifier, so they are stripped. */
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g;

/** A data property's value, never an accessor's — the getter is not called (`undefined` instead). */
function readOwnValue(obj, key) {
  if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return undefined;
  let desc = null;
  try {
    desc = Object.getOwnPropertyDescriptor(obj, key);
  } catch {
    return undefined; // expected: a hostile proxy throws on introspection
  }
  return desc && 'value' in desc ? desc.value : undefined;
}

function pickEnum(source, key, allowed, fallback) {
  const value = readOwnValue(source, key);
  return typeof value === 'string' && allowed.includes(value) ? value : fallback;
}

function pickBool(source, key) {
  const value = readOwnValue(source, key);
  return typeof value === 'boolean' ? value : null;
}

/** Length-capped, control-stripped text; `null` for anything empty or non-string. */
function pickText(source, key, { max = ACCESS_SNAPSHOT_STRING_MAX } = {}) {
  const value = readOwnValue(source, key);
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(CONTROL_CHARS_RE, '').trim();
  if (!cleaned) return null;
  return cleaned.length > max ? cleaned.slice(0, max) : cleaned;
}

function pickEpoch(source, key) {
  const value = readOwnValue(source, key);
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * A NON-NEGATIVE SAFE INTEGER, or `null`. No rounding and no coercion: `4.7` is malformed data, not
 * `4` — flooring it would silently invent a revision a producer never minted, and a float must never
 * be able to name a revision core then serializes on (the normalizer rejects floats too, so the
 * two agree rather than disagreeing about what "revision 4" means).
 */
function pickCount(source, key) {
  const value = readOwnValue(source, key);
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

function _isPrivateHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (host === '::1' || host === '0.0.0.0' || host === '::') return true;
  if (host.startsWith('127.')) return true;
  if (host.startsWith('169.254.')) return true; // link-local
  if (host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return true; // link-local + ULA
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ipv4) return false;
  const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / tailnet
  return false;
}

/**
 * '' for anything that is not a bare PUBLIC https origin: no credentials, path, query or fragment,
 * and not loopback/RFC1918/link-local/ULA. Returned in `new URL().origin` spelling, so two
 * spellings of one origin compare equal.
 */
function normalizePublicHttpsOrigin(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  let url = null;
  try {
    url = new URL(value.trim());
  } catch {
    return '';
  }
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash || url.username || url.password) return '';
  if (!url.hostname || _isPrivateHost(url.hostname)) return '';
  return url.origin;
}

function pickPublicHttpsOrigin(source, key) {
  return normalizePublicHttpsOrigin(readOwnValue(source, key)) || null;
}

function projectSafeQuota(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return Object.freeze({
    usedBytes: pickCount(raw, 'usedBytes'),
    limitBytes: pickCount(raw, 'limitBytes'),
    resetAt: pickEpoch(raw, 'resetAt'),
    checkedAt: pickEpoch(raw, 'checkedAt'),
    stale: pickBool(raw, 'stale'),
  });
}

/**
 * The whitelist projection of one plugin snapshot (SafeAccessSnapshot): only the named
 * fields survive, nothing is spread, no getter is evaluated, and every value is a copy.
 *
 * `revision` is the row's mutation token: a NON-NEGATIVE INTEGER, or `null` when the producer did
 * not supply one. `null` is meaningful — the renderer must then read only and never mutate.
 */
function projectSafeAccessSnapshot(raw, { pluginId = '' } = {}) {
  return Object.freeze({
    schema: ACCESS_SNAPSHOT_SCHEMA,
    pluginId: String(pluginId || ''),
    instanceId: pickText(raw, 'instanceId'),
    availability: pickEnum(raw, 'availability', ACCESS_AVAILABILITY, 'unknown'),
    enabled: pickBool(raw, 'enabled'),
    enrolled: pickBool(raw, 'enrolled'),
    connector: pickEnum(raw, 'connector', ACCESS_CONNECTORS, 'unknown'),
    reason: pickEnum(raw, 'reason', ACCESS_REASONS, null),
    origin: pickPublicHttpsOrigin(raw, 'origin'),
    providerOrigin: pickPublicHttpsOrigin(raw, 'providerOrigin'),
    service: pickEnum(raw, 'service', ACCESS_SERVICES, 'unknown'),
    checkedAt: pickEpoch(raw, 'checkedAt'),
    certificateNotAfter: pickEpoch(raw, 'certificateNotAfter'),
    revision: pickCount(raw, 'revision'),
    quota: projectSafeQuota(readOwnValue(raw, 'quota')),
  });
}

/** `body` is constants core merges, so it admits JSON scalars and nothing else. */
function validateActionBody(body, actionId) {
  if (body === undefined || body === null) return Object.freeze({});
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw new TypeError(`access action "${actionId}": body must be a plain object of JSON scalar constants`);
  }
  const out = {};
  for (const key of Object.keys(body)) {
    if (!String(key).trim()) throw new Error(`access action "${actionId}": body keys must be non-empty`);
    if (String(key).length > ACCESS_SNAPSHOT_STRING_MAX) throw new Error(`access action "${actionId}": body key "${String(key).slice(0, 40)}…" is too long`);
    const value = readOwnValue(body, key);
    const scalar = value === null || typeof value === 'string' || typeof value === 'boolean'
      || (typeof value === 'number' && Number.isFinite(value));
    if (!scalar) throw new TypeError(`access action "${actionId}": body.${key} must be a string, finite number, boolean or null`);
    out[key] = value;
  }
  return Object.freeze(out);
}

/** Visibility is bounded to one equality — no predicates, no JS, no plugin code. */
function validateVisibleIf(visibleIf, actionId) {
  if (visibleIf === undefined || visibleIf === null) return null;
  if (typeof visibleIf !== 'object' || Array.isArray(visibleIf)) {
    throw new TypeError(`access action "${actionId}": visibleIf must be { field: 'enabled', equals: boolean }`);
  }
  for (const key of Object.keys(visibleIf)) {
    // No predicates, no JS, no per-plugin client code: exactly the two bounded keys, nothing else.
    if (key !== 'field' && key !== 'equals') throw new Error(`access action "${actionId}": visibleIf.${key} is not part of the bounded { field, equals } contract`);
  }
  const field = readOwnValue(visibleIf, 'field');
  const equals = readOwnValue(visibleIf, 'equals');
  if (field !== 'enabled') throw new Error(`access action "${actionId}": visibleIf.field must be "enabled" (the only bounded field in v1)`);
  if (typeof equals !== 'boolean') throw new Error(`access action "${actionId}": visibleIf.equals must be a boolean`);
  return Object.freeze({ field: 'enabled', equals });
}

/**
 * Normalize an action's optional `previewRoute: 'POST /invite-preview'` to a
 * `{ method, path }` on the SAME plugin's mount. It uses the action route's own grammar, and it can
 * never escape this plugin: a scheme/authority (an external URL) is refused, and so is a path that
 * tries to name another plugin's `/api/plugins/<other>/…` mount.
 */
function normalizeActionPreviewRoute(previewRoute, { pluginId, deps }) {
  const { requireString, methods, normalizeRoutePath } = deps;
  const raw = requireString(previewRoute, 'access action previewRoute');
  const [verb, ...rest] = raw.split(' ');
  const method = String(verb).toUpperCase();
  if (!methods.has(method)) throw new Error(`invalid access action previewRoute "${raw}"`);
  const previewPath = rest.join(' ');
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(previewPath) || previewPath.startsWith('//')) {
    throw new Error(`access action previewRoute "${raw}" must be a local plugin path, not an external URL`);
  }
  if (previewPath.startsWith('/api/plugins/')) {
    throw new Error(`access action previewRoute "${raw}" must not name another plugin's mount`);
  }
  return Object.freeze({ method, path: `/api/plugins/${pluginId}${normalizeRoutePath(previewPath)}` });
}

/**
 * Is this action's preview route actually mounted by the SAME plugin? A declared-but-unmounted
 * preview is not a handler: a reader that renders the preview control must treat `registered: false`
 * as "preview unavailable" rather than posting into a 404.
 */
function previewRouteRegistration(preview, pluginId, httpRoutes) {
  if (!preview) return null;
  const mounted = (Array.isArray(httpRoutes) ? httpRoutes : [])
    .some((r) => r && r.pluginId === pluginId && r.method === preview.method && r.mountPath === preview.path);
  return Object.freeze({ method: preview.method, path: preview.path, registered: mounted });
}

/**
 * Normalize one action descriptor (`{ id, route, label, fields, visibleWhen }` plus the optional `body`,
 * `requiresRevision`, `visibleIf`) into the frozen shape the renderer consumes. Core merges the
 * fixed body, then the editable fields, then the current integer revision, so a name claimed by two
 * layers — or either layer claiming `revision` while `requiresRevision` is set — is rejected HERE,
 * at registration, instead of silently dropping one of them at call time.
 *
 * The host passes its own validators in (`deps`) so this module holds no router/policy state.
 */
function normalizeAccessAction(action, { pluginId, deps }) {
  const { requireString, methods, normalizeRoutePath, states } = deps;
  const actionId = requireString(action && action.id, 'access action id');
  const [verb, ...rest] = requireString(action.route, 'access action route').split(' ');
  const actionMethod = String(verb).toUpperCase();
  if (!methods.has(actionMethod)) throw new Error(`invalid access action route "${action.route}"`);
  const fields = [].concat(action.fields || []).map((f) => Object.freeze({
    name: requireString(f && f.name, 'access action field name'),
    type: f.type === 'secret' ? 'secret' : 'text',
    label: String(f.label || f.name),
  }));
  const requiresRevision = action.requiresRevision === true;
  const preview = action.previewRoute === undefined || action.previewRoute === null
    ? null
    : normalizeActionPreviewRoute(action.previewRoute, { pluginId, deps });
  const body = validateActionBody(action.body, actionId);
  const fieldNames = new Set(fields.map((f) => f.name));
  for (const key of Object.keys(body)) {
    if (requiresRevision && key === 'revision') {
      throw new Error(`access action "${actionId}": body constant "revision" conflicts with requiresRevision`);
    }
    if (fieldNames.has(key)) {
      throw new Error(`access action "${actionId}": body constant "${key}" conflicts with an editable field of the same name`);
    }
  }
  if (requiresRevision && fieldNames.has('revision')) {
    throw new Error(`access action "${actionId}": editable field "revision" conflicts with the revision core injects`);
  }
  return Object.freeze({
    id: actionId,
    label: String(action.label || actionId),
    method: actionMethod,
    path: `/api/plugins/${pluginId}${normalizeRoutePath(rest.join(' '))}`,
    fields: Object.freeze(fields),
    visibleWhen: action.visibleWhen && states.includes(action.visibleWhen) ? action.visibleWhen : null,
    body,
    requiresRevision,
    preview,
    visibleIf: validateVisibleIf(action.visibleIf, actionId),
  });
}

module.exports = {
  ACCESS_SNAPSHOT_SCHEMA,
  ACCESS_SNAPSHOT_STRING_MAX,
  ACCESS_AVAILABILITY,
  ACCESS_CONNECTORS,
  ACCESS_SERVICES,
  ACCESS_REASONS,
  readOwnValue,
  normalizePublicHttpsOrigin,
  pickEpoch,
  pickCount,
  normalizeAccessAction,
  normalizeActionPreviewRoute,
  previewRouteRegistration,
  projectSafeAccessSnapshot,
  validateActionBody,
  validateVisibleIf,
};
