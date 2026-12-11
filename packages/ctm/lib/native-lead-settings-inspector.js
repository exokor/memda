'use strict';

// The bounded, conflict-only settings inspector.
//
// Two jobs, deliberately kept apart
//
//   * `summarizeResolvedSettings(raw)` — a PURE reducer over the vendor SDK's `resolveSettings()`
//     result. It reports only three things: which process-wide TLS/endpoint keys some enabled tier
// supplies, which tier supplied each, and whether an ADMIN-source `policyHelper` is configured.
// It never copies a setting, never executes a helper and never reads a value into the output
// * `runInspector({resolveSettings, request})` — the entry the host client's short-lived OS child
// actually runs, with `resolveSettings` injected so tests exercise the real code path against
//     SDK-shaped fixtures instead of the host's own settings.
//
// This file is also the child's own entry point (`require.main === module`): the host spawns
// `<execPath> <this file>` with a MINIMAL environment, hands it one bounded JSON request on stdin
// and reads one bounded JSON DTO from stdout. Nothing but the versioned DTO is ever written, so a
// resolver failure cannot leak settings text, a path or a helper command into the host's error.
//
// Why a separate OS process at all: `resolveSettings()` has no target-home argument — it reads the
// process's own HOME/CLAUDE_CONFIG_DIR — so inspecting a target configuration needs its own process.
// And a worker-thread exit is NOT evidence that an OS child exited, which is why this child is owned
// by the host client rather than by the launch-plan worker.

const INSPECTOR_VERSION = 1;
// The DTO is bounded. The fixed key set below cannot exceed this, so the bound is a
// conservative refusal rather than a truncation.
const MAX_INSPECTOR_DTO_BYTES = 4 * 1024;
const MAX_INSPECTOR_REQUEST_BYTES = 16 * 1024;

const INSPECTOR_CODES = Object.freeze({
  INPUT_INVALID: 'native_settings_inspector_input_invalid',
  DTO_TOO_LARGE: 'native_settings_inspector_dto_too_large',
  UNAVAILABLE: 'inspection_unavailable',
});

class NativeSettingsInspectorError extends Error {
  constructor(code) {
    super(`native settings inspector failed: ${code}`);
    this.name = 'NativeSettingsInspectorError';
    this.code = code;
  }
}

// The finite source enum. `managed` is the policy tier, `flag` is the explicit `--settings` tier,
// `remote` is the server-managed payload, `env` is the original launch environment, and `unknown`
// is a key present in the merged `effective.env` that no listed tier claimed — reported rather than
// dropped, because a conflict this detector cannot attribute is still a conflict (fail closed; the
// raw cascade is a conflict detector, never an authorization).
const INSPECTOR_SOURCES = Object.freeze(['flag', 'managed', 'remote', 'user', 'project', 'local', 'env', 'unknown']);
const INSPECTOR_SOURCE_SET = new Set(INSPECTOR_SOURCES);

// The process-wide TLS keys plus the explicit endpoint key. Presence of any of these in an
// enabled tier is a conflict with this transport — vendor mTLS is process-wide, so CTM must decline
// the injected pick rather than silently replace an enterprise identity.
const INSPECTOR_CONFLICT_KEYS = Object.freeze([
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_CLIENT_CERT',
  'CLAUDE_CODE_CLIENT_KEY',
  'CLAUDE_CODE_CLIENT_KEY_PASSPHRASE',
  'NODE_EXTRA_CA_CERTS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
]);
const INSPECTOR_CONFLICT_KEY_SET = new Set(INSPECTOR_CONFLICT_KEYS);

// Node v25.2.1
// `lib/internal/options.js` `getAllowUnauthorized` compares
// `process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0'` EXACTLY — no trim, no case folding. A
// whitespace-wrapped `' 0 '` therefore does NOT disable verification, and neither does any other
// non-`'0'` string. Only the exact `0` is classified as disabling; everything else (including the
// SECURE `1`) is caller data that must be preserved and ALLOWED, never reported as a conflict. No value
// ever reaches the DTO, and nothing here mutates `process.env` or disables trust.
const TLS_VERIFICATION_DISABLED_VALUE = '0';

/** Is this `NODE_TLS_REJECT_UNAUTHORIZED` value an actual "verification disabled" setting? */
function isTlsVerificationDisabled(value) {
  return value === TLS_VERIFICATION_DISABLED_VALUE;
}

/** Is this conflict key present at a value that this detector must report as a conflict? */
function isConflictingEnvValue(key, value) {
  if (typeof value !== 'string' || value === '') return false;
  if (key === 'NODE_TLS_REJECT_UNAUTHORIZED') return isTlsVerificationDisabled(value);
  return true;
}

// The ONLY environment keys the host hands the inspector child: the target settings-location
// selectors for every platform this ships on, plus a trusted executable search path. Credentials
// NODE_OPTIONS/NODE_PATH, preload variables and uncontrolled loader paths are deliberately absent
const INSPECTOR_MINIMAL_ENV_KEYS = Object.freeze([
  'HOME',
  'CLAUDE_CONFIG_DIR',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'XDG_CONFIG_HOME',
  'PATH',
]);

function _fail(code) {
  throw new NativeSettingsInspectorError(code);
}

/**
 * Is a `policyHelper` actually CONFIGURED on this tier's settings?
 *
 * Raw `policyHelper` presence in a user/project/local tier does NOT prove admin policy, and
 * symmetrically — being told a tier is policy-managed does NOT prove a helper is configured. Only an
 * explicitly configured helper counts, and only on a tier that is genuinely admin (the `managed` tier
 * name, or an entry the resolver itself tagged with a policy origin).
 */
function _policyHelperConfigured(settings) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return false;
  // The installed SDK/CLI support BOTH names — the singular `policyHelper` and the plural
  // `policyHelpers` (SDK 0.3.270 / CLI 2.1.301). Any configured supported helper is unresolved
  // policy, and this detector never executes, composes or emulates helper selection.
  return _helperDeclared(settings, 'policyHelper') || _helperDeclared(settings, 'policyHelpers');
}

function _helperDeclared(settings, key) {
  if (!Object.prototype.hasOwnProperty.call(settings, key)) return false;
  const helper = settings[key];
  if (helper === null || helper === undefined || helper === false) return false;
  // An EMPTY plural list (or empty object/string) declares no helper at all.
  if (Array.isArray(helper)) return helper.length > 0;
  if (typeof helper === 'string') return helper !== '';
  return true;
}

/** A tier's declared env map, or null when the tier declares none. */
function _tierEnv(settings) {
  if (!settings || typeof settings !== 'object') return null;
  const env = settings.env;
  if (!env || typeof env !== 'object' || Array.isArray(env)) return null;
  return env;
}

/**
 * Reduce a vendor `resolveSettings` result to the bounded, value-free DTO.
 *
 * Accepts the SDK's real shape (`{effective, provenance, sources:[{source, settings, policyOrigin}]}`)
 * and degrades safely when `sources` is absent: the merged `effective.env` is still checked, so an
 * unattributed conflict is reported as `unknown` rather than missed.
 *
 * @param {{effective?:object, sources?:Array<{source?:string, settings?:object, policyOrigin?:*}>}} raw
 * @param {{envConflictKeys?:string}} [options] the original launch environment's conflict-key
 * PRESENCE, as data. Only the names are read — the host never hands this process the values.
 * @returns {{version:1, conflicts:Array<{key:string,source:string}>, adminPolicyHelper:boolean}}
 */
function summarizeResolvedSettings(raw, options = {}) {
  const resolved = raw && typeof raw === 'object' ? raw : {};
  const sources = Array.isArray(resolved.sources) ? resolved.sources : [];
  const conflicts = [];
  const seen = new Set();
  const attributed = new Set();
  let adminPolicyHelper = false;

  // The ORIGINAL launch environment is inspected separately and first: a pre-existing process-wide
  // TLS configuration is exactly the unsupported composition refuses, and it is reported as its
  // own source rather than being folded into a tier.
  const envConflictKeys = Array.isArray(options.envConflictKeys) ? options.envConflictKeys : [];
  for (const key of envConflictKeys) {
    if (!INSPECTOR_CONFLICT_KEY_SET.has(key) || seen.has(key)) continue;
    seen.add(key);
    conflicts.push({ key, source: 'env' });
  }

  for (const entry of sources) {
    if (!entry || typeof entry !== 'object') continue;
    const declared = typeof entry.source === 'string' ? entry.source : 'unknown';
    const tier = INSPECTOR_SOURCE_SET.has(declared) ? declared : 'unknown';
    // A helper counts only when it is (a) actually CONFIGURED on the tier and (b) the tier is
    // genuinely admin — the policy tier name, or an entry the resolver itself tagged with a policy
    // origin. Admin provenance alone is NOT helper configuration, and a raw helper in a
    // user/project/local tier is not admin policy.
    if ((tier === 'managed' || entry.policyOrigin !== undefined) && _policyHelperConfigured(entry.settings)) {
      adminPolicyHelper = true;
    }
    const env = _tierEnv(entry.settings);
    if (!env) continue;
    for (const key of Object.keys(env)) {
      if (!INSPECTOR_CONFLICT_KEY_SET.has(key)) continue;
      attributed.add(key);
      if (!isConflictingEnvValue(key, env[key])) continue;
      if (seen.has(key)) continue;
      seen.add(key);
      conflicts.push({ key, source: tier });
    }
  }

  const effectiveEnv = _tierEnv(resolved.effective);
  if (effectiveEnv) {
    for (const key of Object.keys(effectiveEnv)) {
      if (!INSPECTOR_CONFLICT_KEY_SET.has(key)) continue;
      if (attributed.has(key)) continue;
      if (seen.has(key)) continue;
      if (!isConflictingEnvValue(key, effectiveEnv[key])) continue;
      seen.add(key);
      conflicts.push({ key, source: 'unknown' });
    }
  }

  conflicts.sort((left, right) => (left.key < right.key ? -1 : (left.key > right.key ? 1 : 0)));
  return { version: INSPECTOR_VERSION, conflicts, adminPolicyHelper };
}

/**
 * Validate one DTO against the frozen, enum-closed contract.
 *
 * Every field is checked EXACTLY — an unknown key, an unknown source enum, a missing or non-boolean
 * `adminPolicyHelper`, a wrong version or a non-object entry is a refusal. Nothing is String-coerced
 * and nothing is defaulted: a malformed DTO must never be read as "no conflicts" or "no helper".
 *
 * @param {*} candidate
 * @returns {{version:1, conflicts:Array<{key:string,source:string}>, adminPolicyHelper:boolean}}
 */
function validateInspectorDto(candidate) {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) _fail(INSPECTOR_CODES.UNAVAILABLE);
  if (candidate.version !== INSPECTOR_VERSION) _fail(INSPECTOR_CODES.UNAVAILABLE);
  // A missing/invalid helper flag is NOT `false`: the DTO is refused rather than read as a clearance.
  if (typeof candidate.adminPolicyHelper !== 'boolean') _fail(INSPECTOR_CODES.UNAVAILABLE);
  if (!Array.isArray(candidate.conflicts)) _fail(INSPECTOR_CODES.UNAVAILABLE);
  const conflicts = [];
  for (const entry of candidate.conflicts) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) _fail(INSPECTOR_CODES.UNAVAILABLE);
    if (typeof entry.key !== 'string' || !INSPECTOR_CONFLICT_KEY_SET.has(entry.key)) _fail(INSPECTOR_CODES.UNAVAILABLE);
    if (typeof entry.source !== 'string' || !INSPECTOR_SOURCE_SET.has(entry.source)) _fail(INSPECTOR_CODES.UNAVAILABLE);
    conflicts.push({ key: entry.key, source: entry.source });
  }
  return { version: INSPECTOR_VERSION, conflicts, adminPolicyHelper: candidate.adminPolicyHelper };
}

/** Serialize the DTO, refusing anything above the 4 KiB contract rather than truncating it. */
function serializeInspectorDto(dto) {
  const text = JSON.stringify(validateInspectorDto(dto));
  if (Buffer.byteLength(text, 'utf8') > MAX_INSPECTOR_DTO_BYTES) _fail(INSPECTOR_CODES.DTO_TOO_LARGE);
  return text;
}

/**
 * Run one inspection with an INJECTED resolver.
 *
 * @param {{resolveSettings:Function, request:{cwd?:string, settingSources?:string[]}}} input
 * @returns {Promise<{version:1, conflicts:Array<{key:string,source:string}>, adminPolicyHelper:boolean}>}
 */
async function runInspector({ resolveSettings, request } = {}) {
  if (typeof resolveSettings !== 'function') _fail(INSPECTOR_CODES.INPUT_INVALID);
  const cwd = request && typeof request.cwd === 'string' && request.cwd ? request.cwd : process.cwd();
  const settingSources = request && Array.isArray(request.settingSources) ? request.settingSources.slice() : undefined;
  // `undefined` means the CLI default (all sources); `[]` means a genuinely disabled set. The two
  // must stay distinguishable, so the key is only present when a selection was actually declared.
  const options = settingSources === undefined ? { cwd } : { cwd, settingSources };
  const raw = await resolveSettings(options);
  return summarizeResolvedSettings(raw, { envConflictKeys: request && request.envConflictKeys });
}

/** The minimal child environment: only the target settings-location selectors and a trusted PATH. */
function collectMinimalEnv(source) {
  const env = {};
  for (const key of INSPECTOR_MINIMAL_ENV_KEYS) {
    const value = source && source[key];
    if (typeof value === 'string') env[key] = value;
  }
  return env;
}

// Read exactly ONE newline-framed, byte-bounded request line and then STOP reading — the open
// stdin is what keeps this child (and therefore its process group) the ownership ANCHOR for the host.
// Deliberately not an async iterator: breaking out of one would destroy the stream the anchor needs.
function _readFirstRequestLine(maxBytes) {
  return new Promise((resolve) => {
    let received = Buffer.alloc(0);
    const onData = (chunk) => {
      received = Buffer.concat([received, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      if (received.length > maxBytes) {
        detach();
        resolve(null);
        return;
      }
      const newline = received.indexOf(0x0a);
      if (newline === -1) return;
      detach();
      resolve(received.subarray(0, newline).toString('utf8'));
    };
    const onEnd = () => { detach(); resolve(null); };
    const detach = () => {
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
    };
    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.resume();
  });
}

// The anchor itself: nothing else can keep this process (and the owned group) alive, and the host
// signals completion by closing stdin.
function _waitForStdinClose() {
  if (process.stdin.readableEnded || process.stdin.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    process.stdin.once('end', resolve);
    process.stdin.once('close', resolve);
    process.stdin.resume();
  });
}

function _failureLine(code) {
  return `${JSON.stringify({ version: INSPECTOR_VERSION, error: code })}\n`;
}

// Production child entry. Requires the real SDK here (and only here) so that merely requiring this
// module from CTM's main thread does not load the vendor resolver into the main process.
async function main() {
  let exitCode = 0;
  try {
    const line = await _readFirstRequestLine(MAX_INSPECTOR_REQUEST_BYTES);
    if (line === null) _fail(INSPECTOR_CODES.INPUT_INVALID);
    const request = line ? JSON.parse(line) : {};
    const sdk = await import('@anthropic-ai/claude-agent-sdk');
    const dto = await runInspector({ resolveSettings: sdk.resolveSettings, request });
    process.stdout.write(`${serializeInspectorDto(dto)}\n`);
  } catch (error) {
    // A bounded, value-free failure line; the host maps it to `inspection_unavailable`. Nothing from
    // the resolver's own error is echoed, because such an error can quote a settings path or value.
    const code = error instanceof NativeSettingsInspectorError ? error.code : INSPECTOR_CODES.UNAVAILABLE;
    process.stdout.write(_failureLine(code));
    exitCode = 1;
  }
  // ANCHOR: hold the owned process group open until the host closes stdin, so a group signal can never
  // race a group that is already empty. This is the one place the child waits.
  await _waitForStdinClose();
  process.exitCode = exitCode;
}

if (require.main === module) {
  main().catch(() => {
    process.stdout.write(_failureLine(INSPECTOR_CODES.UNAVAILABLE));
    process.exitCode = 1;
  });
}

module.exports = {
  INSPECTOR_VERSION,
  MAX_INSPECTOR_DTO_BYTES,
  MAX_INSPECTOR_REQUEST_BYTES,
  INSPECTOR_CODES,
  INSPECTOR_SOURCES,
  INSPECTOR_CONFLICT_KEYS,
  INSPECTOR_MINIMAL_ENV_KEYS,
  isTlsVerificationDisabled,
  isConflictingEnvValue,
  NativeSettingsInspectorError,
  collectMinimalEnv,
  validateInspectorDto,
  summarizeResolvedSettings,
  serializeInspectorDto,
  runInspector,
};
