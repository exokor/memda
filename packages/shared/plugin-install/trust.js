'use strict';

// The trust tier a plugin is installed under. The tier is the operator's
// statement about how much they are willing to rely on the artifact, and it is recorded per manifest
// entry so `list`/`doctor` and a later `update` see the same promise.
//
//   owner    — the operator owns the code; no extra checks beyond the manifest the host already runs.
//   pinned   — the DEFAULT (an entry with no recorded tier is treated as `pinned`). The resolved
//              install must carry an integrity hash (`trust_integrity_missing` otherwise): a package
//              that resolves to no hash cannot be pinned to one artifact. Install scripts stay off.
//   verified — registry specs only; after the install, `npm audit signatures` must confirm the
//              registry signature (`trust_signatures_failed` otherwise, with npm's own output, and
//              the install is rolled back).
//
// The engine keeps the checks (index.js); this module is the pure vocabulary they share, so the CLI's
// `--trust` validation and the engine's enforcement cannot drift.

const TRUST_TIERS = Object.freeze(['owner', 'pinned', 'verified']);

// An entry with no recorded tier predates the trust tiers, or was installed before `--trust` existed: it is
// pinned (the safe default), never owner.
const DEFAULT_TRUST = 'pinned';

// A registry package spec (`pkg`, `pkg@1.0.0`, `@scope/pkg@^2`) — the same package-name shape the
// engine path-joins, with an optional trailing `@<range>`. Git URLs, local paths and tarballs are not
// registry specs, so `verified` (which runs a registry signature audit) only accepts these.
const REGISTRY_NAME_RE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;

/**
 * Normalise a `--trust` value: undefined/empty means the default (`pinned`). Returns
 * `{ ok: true, trust }` or `{ ok: false, message }` (the caller decides whether that is a usage error
 * or an engine refusal).
 */
function normalizeTrust(value) {
  if (value === undefined || value === null || value === '') return { ok: true, trust: DEFAULT_TRUST };
  if (typeof value === 'string' && TRUST_TIERS.includes(value)) return { ok: true, trust: value };
  return { ok: false, message: `trust tier must be one of ${TRUST_TIERS.join(', ')} (got ${JSON.stringify(value)})` };
}

/** True when `spec` is a package the npm registry resolves (not a git URL, local path or tarball). */
function isRegistrySpec(spec) {
  const s = String(spec == null ? '' : spec).trim();
  if (!s) return false;
  if (/^(?:\.{1,2}(?:\/|$)|\/|~|file:|link:|https?:|git\+|git@|git:|github:)/.test(s)) return false;
  if (/\.(?:tgz|tar\.gz)$/i.test(s)) return false;
  const at = s.lastIndexOf('@');
  const name = at > 0 ? s.slice(0, at) : s;
  return REGISTRY_NAME_RE.test(name);
}

module.exports = { TRUST_TIERS, DEFAULT_TRUST, normalizeTrust, isRegistrySpec };
