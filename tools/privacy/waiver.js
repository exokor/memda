'use strict';

// tools/privacy/waiver.js — OSS leak prevention: the waiver layer. It is its
// own module because the waiver is the ONE suppression the engine honours, and it must be
// reviewable on its own.
//
// A waiver is an identity that expires:
//   { rule, valueSha256, path | pathSha256, owner, reason, created, expires }
//
//   * `valueSha256` is REQUIRED and keys the waiver on the matched VALUE, not on a line number: a
//     reformat, a moved line or an extra blank line does not clear a leak (detect-secrets' model).
//     There is no path-only waiver.
//   * exactly one of `path` / `pathSha256` is required. `pathSha256` is how a waiver is written for
//     a finding whose display path is redacted — the entry still keys on the real path, it
//     just never spells it.
//   * `expires` is `YYYY-MM-DD`, INCLUSIVE, UTC. A malformed date and an
//     expired date are both a PolicyError — the deliberate inversion of Snyk's documented fail-open
//     ("If the specified expiration date does not adhere to this format, the ignore will be
//     respected and persist indefinitely").
//
// `applyWaivers` never mutates its input and never prints a value: the finding it returns carries
// `allowed`, the winning entry's index and a value-free projection of that entry.
//
// Review fix: a report DEDUPES findings by (path, line, valueSha256) and lets the merged
// finding carry every rule id that matched (`finding.rules`, e.g. `labelled-secret` and
// `url-query-secret` on one `?token=` value). A waiver therefore matches when its `rule` is ANY of
// the finding's rule ids -- one waiver covers every rule that fired on the value, which is what
// makes "one exception per value" true rather than "one exception per rule per value".

const crypto = require('node:crypto');
const { PolicyError } = require('./policy');

const WAIVER_FIELDS = ['rule', 'valueSha256', 'owner', 'reason', 'created', 'expires'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;

/** `2000-01-01` and no other shape; a real calendar day, not just three groups of digits. */
function isCalendarDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** The `YYYY-MM-DD` day of a timestamp, UTC -- the comparison a waiver's expiry makes. */
const utcDay = (millis) => new Date(millis).toISOString().slice(0, 10);

/**
 * Validate a policy's `allow` list. Throws PolicyError on every way an entry can be wrong, naming
 * the entry's index and the field -- never a value it held. Exported so policy.js validates
 * the SAME way at load time and applyWaivers re-checks the entries it is handed: a caller that
 * builds a policy object itself still fails closed.
 */
function validateWaivers(entries, { now = Date.now() } = {}) {
  if (entries === undefined) return [];
  if (!Array.isArray(entries)) throw new PolicyError('allow-invalid', 'privacy.allow must be an array');
  const today = utcDay(now);
  return entries.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new PolicyError('allow-invalid', `entry ${index} is not an object`);
    }
    for (const field of WAIVER_FIELDS) {
      if (!isNonEmptyString(entry[field])) {
        throw new PolicyError('allow-invalid', `entry ${index} needs a non-empty ${field}`);
      }
    }
    if (!SHA256_RE.test(entry.valueSha256)) {
      throw new PolicyError('allow-invalid', `entry ${index} valueSha256 is not 64 lowercase hex`);
    }
    const hasPath = isNonEmptyString(entry.path);
    const hasPathSha = isNonEmptyString(entry.pathSha256);
    if (hasPath && hasPathSha) {
      throw new PolicyError('allow-invalid', `entry ${index} has both path and pathSha256; exactly one is allowed`);
    }
    if (!hasPath && !hasPathSha) {
      throw new PolicyError('allow-invalid', `entry ${index} needs a non-empty path or pathSha256`);
    }
    if (hasPathSha && !SHA256_RE.test(entry.pathSha256)) {
      throw new PolicyError('allow-invalid', `entry ${index} pathSha256 is not 64 lowercase hex`);
    }
    for (const field of ['created', 'expires']) {
      if (!isCalendarDate(entry[field])) {
        throw new PolicyError('allow-invalid', `entry ${index} ${field} is not a YYYY-MM-DD date`);
      }
    }
    if (entry.expires < today) {
      throw new PolicyError('allow-invalid', `entry ${index} expired before ${today}`);
    }
    return { ...entry };
  });
}

/**
 * The value-free projection of a waiver that may travel in a report: no `path` (it can carry a
 * term span), only its digest.
 */
function projectWaiver(entry) {
  return {
    rule: entry.rule,
    valueSha256: entry.valueSha256,
    pathSha256: entry.pathSha256 || sha256(entry.path),
    owner: entry.owner,
    reason: entry.reason,
    created: entry.created,
    expires: entry.expires,
  };
}

/**
 * Apply `policy.allow` to a list of findings, returning a NEW list. A waiver matches when its
 * `rule` and `valueSha256` are the finding's AND its path is the finding's real path -- either
 * spelled (`path`) or hashed (`pathSha256`). The input list and its findings are never mutated.
 *
 * A finding may also carry `aliasPath`: the A4 split ENTRY a section file was moved verbatim from
 * (scan.js reads it from the section's own `// @a4-section ... -- moved verbatim from <entry>`
 * header). A destination splits an entry the export ships whole, so the reviewed value sits in the
 * section while the waiver names the entry; the alias lets that one waiver cover it. The rule and the
 * value must still match exactly -- the alias widens only WHERE, never WHAT.
 */
function applyWaivers(policy, findings, { now = Date.now() } = {}) {
  const entries = validateWaivers(policy && policy.allow, { now });
  const list = Array.isArray(findings) ? findings : [];
  return list.map((finding) => {
    const realPath = String(finding.path === undefined || finding.path === null ? '' : finding.path);
    const pathSha256 = sha256(realPath);
    const ruleIds = Array.isArray(finding.rules) && finding.rules.length ? finding.rules : [finding.rule];
    const aliasPath = typeof finding.aliasPath === 'string' && finding.aliasPath ? finding.aliasPath : null;
    const aliasSha256 = aliasPath === null ? null : sha256(aliasPath);
    const index = entries.findIndex((entry) => ruleIds.includes(entry.rule)
      && entry.valueSha256 === finding.valueSha256
      && (entry.path === realPath || entry.pathSha256 === pathSha256
        || (aliasPath !== null && (entry.path === aliasPath || entry.pathSha256 === aliasSha256))));
    if (index < 0) return { ...finding, allowed: false };
    return { ...finding, allowed: true, allowEntry: index, waiverEntry: projectWaiver(entries[index]) };
  });
}

module.exports = { applyWaivers, validateWaivers, projectWaiver, isCalendarDate, utcDay };
