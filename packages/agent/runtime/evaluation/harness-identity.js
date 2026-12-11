'use strict';

const crypto = require('crypto');

const DEFAULT_HARNESS_ID = 'memda-coding-agent/in-process';

// Only these keys change agent *behaviour*. Everything else (cwd, ids,
// timestamps, prompt, sessionId, runId) is explicitly excluded from the hash
// so that two runs of the same harness configuration against different
// sandboxes/sessions produce the same harnessConfigHash.
const BEHAVIOURAL_KEYS = [
  'autoCompact',
  'cliFallback',
  'completionAudit',
  'headlessPolicy',
  'maxTurns',
  'mode',
  'reviewThread',
  'timeoutMs',
  'toolNames',
  'verify',
];

/**
 * Build the canonical (hash-stable) form of the behavioural options:
 * only BEHAVIOURAL_KEYS, sorted alphabetically, toolNames array sorted,
 * undefined/missing keys omitted (not serialized as null).
 */
function canonicalizeHarnessConfig(opts = {}) {
  const canonical = {};
  for (const key of [...BEHAVIOURAL_KEYS].sort()) {
    if (opts[key] === undefined) continue;
    canonical[key] = key === 'toolNames' && Array.isArray(opts[key])
      ? [...opts[key]].sort()
      : opts[key];
  }
  return canonical;
}

/**
 * Compute harness identity for a benchmark/eval run: a stable id plus a
 * sha256 hash (and the JSON that was hashed) over only the options that
 * change agent behaviour. Used so that benchmark scores can never be
 * compared across harness configurations without knowing it.
 *
 * @param {object} opts
 * @param {string} [opts.harnessId] - defaults to 'memda-coding-agent/in-process'
 * @returns {{ harnessId: string, harnessConfigHash: string, harnessConfigJson: string }}
 */
function computeHarnessIdentity(opts = {}) {
  const harnessId = opts.harnessId || DEFAULT_HARNESS_ID;
  const canonical = canonicalizeHarnessConfig(opts);
  const harnessConfigJson = JSON.stringify(canonical);
  const harnessConfigHash = crypto.createHash('sha256').update(harnessConfigJson).digest('hex');
  return { harnessId, harnessConfigHash, harnessConfigJson };
}

module.exports = {
  DEFAULT_HARNESS_ID,
  BEHAVIOURAL_KEYS,
  canonicalizeHarnessConfig,
  computeHarnessIdentity,
};
