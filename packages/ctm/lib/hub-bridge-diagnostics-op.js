'use strict';

// The op body of
// `machine.diagnostics` — a TYPED, READ-ONLY health snapshot of this machine, so debugging another
// box stops meaning `hub_exec curl` against its status APIs. The op body lives in its own module for
// the same reason lib/hub-bridge-state-op.js and lib/hub-bridge-put-op.js do: lib/hub-bridge-ops.js
// is 1,000+ lines and this is a self-contained read.
//
// The args are CLOSED. `{}` (or nothing) asks for every section; `{ sections: [...] }`
// asks for a subset of SECTIONS. Nothing else is accepted: there is no path, no URL and no command,
// so this op can never become exec-by-another-name (`{path:'/etc'}` is a named `bad_request`).
// Tier `read` — the same tier `machine.state` uses, so a diagnostics read never needs the
// destructive exec grant; the run is audited by the existing `runLocalOp` row.
// Each section is bounded on its own: 2000 ms per section and 128 KiB of serialized value. A
// section that throws, hangs or bloats answers `{ok:false, code}` — the OTHER sections still return,
// so one unhappy reader never blinds the whole snapshot.
// Secrets never cross the lane: any key named like token/secret/bearer/password/
// authorization is dropped, recursively, BEFORE the value is returned (the cap is measured on the
// serialized value, and the returned shape is that same serialization, so nothing measured escapes).

// The fixed section list. Adding a section is a code change here, never a caller-supplied name.
// `ownerPresence` —
// the small advisory block `{enabled, stats, surfaces, activeSummary}` the reader in server/init/13.js
// wires from lib/owner-presence-runtime.js. Surfaced here so "why is this box not showing as an owner
// surface?" is one `hub_machine_state {include:['diagnostics']}` away, with no path and no exec grant.
// `selfRestart` — the
// self-restart watchdog's own snapshot() body, wired in server/init/13.js next to ownerPresence, so a
// peer can read "is this box's watchdog watching, suspect, escalated?" without a path or an exec grant.
// `hostSleep24h` — the 24 h
// host-sleep census `{suspends, asleepMs, longestMs, keepAwake}`, wired in server/init/13.js, so
// "was the hub asleep, and who held it awake?" is one diagnostics read away.
const SECTIONS = Object.freeze(['process', 'population', 'upload', 'hubBridge', 'machines', 'memda', 'ownerPresence', 'selfRestart', 'hostSleep24h']);
// Per-section budget and the serialized-value cap, both as designed.
const SECTION_TIMEOUT_MS = 2000;
const SECTION_MAX_BYTES = 128 * 1024;
// The named per-section failure codes.
const SECTION_TIMEOUT_CODE = 'section_timeout';
const SECTION_FAILED_CODE = 'section_failed';
const SECTION_TOO_LARGE_CODE = 'section_too_large';
// A section the host did not wire at all (a machine that serves only some readers).
const SECTION_UNAVAILABLE_CODE = 'section_unavailable';
// A key whose VALUE is a credential, by name (case-insensitive), at any depth.
const SECRET_KEY_RE = /token|secret|bearer|password|authorization/i;

/** A refusal as the lane speaks it: the code rides the error, never the message. */
function _namedError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * The args contract. `{}` (or nothing) -> every section, in SECTIONS order.
 * `{ sections: [...] }` (the only own key) -> that subset, deduped, still in SECTIONS order.
 * Anything else — an unknown key, a non-array `sections`, an unknown section name, a non-object —
 * is the named `bad_request`, exactly as hub-bridge-state-op.js refuses a stray argument.
 */
function _parseArgs(rawArgs) {
  if (rawArgs === undefined || rawArgs === null) return SECTIONS.slice();
  if (typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    throw _namedError('bad_request', 'machine.diagnostics takes no arguments other than sections');
  }
  for (const key of Object.keys(rawArgs)) {
    if (key !== 'sections') {
      throw _namedError('bad_request', `machine.diagnostics does not accept '${key}'`);
    }
  }
  const wanted = rawArgs.sections;
  if (wanted === undefined) return SECTIONS.slice();
  if (!Array.isArray(wanted)) {
    throw _namedError('bad_request', "'sections' must be an array of section names");
  }
  const asked = new Set();
  for (const entry of wanted) {
    const name = typeof entry === 'string' ? entry : '';
    if (!SECTIONS.includes(name)) {
      throw _namedError('bad_request', `unknown section '${String(entry)}' (known: ${SECTIONS.join(', ')})`);
    }
    asked.add(name);
  }
  return SECTIONS.filter((name) => asked.has(name));
}

/** Drop every credential-named key at every depth; the value itself is never inspected. */
function _redactSecrets(value) {
  if (Array.isArray(value)) return value.map(_redactSecrets);
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const [key, inner] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(key)) continue; // The key AND its value are gone, not blanked
      out[key] = _redactSecrets(inner);
    }
    return out;
  }
  return value;
}

/**
 * One section's value -> the wire shape, or its named failure. The serialization IS the
 * measurement AND the returned shape (JSON round-trip), so an unserializable or over-cap value can
 * never be measured as small and returned whole, and a class instance is reported exactly as JSON
 * would carry it.
 */
function _projectSectionValue(value) {
  let serialized;
  try {
    serialized = JSON.stringify(value === undefined ? null : value);
  } catch {
    // REPORT via the code: a circular/BigInt value is this section's failure, never the op's.
    return { ok: false, code: SECTION_FAILED_CODE };
  }
  if (serialized === undefined) serialized = 'null';
  if (Buffer.byteLength(serialized, 'utf8') > SECTION_MAX_BYTES) {
    return { ok: false, code: SECTION_TOO_LARGE_CODE };
  }
  try {
    return { ok: true, value: _redactSecrets(JSON.parse(serialized)) };
  } catch {
    // REPORT via the code: a value that stringifies but does not parse back is a failed section.
    return { ok: false, code: SECTION_FAILED_CODE };
  }
}

/**
 * Run ONE reader under its own deadline. Never rejects and never throws — a synchronous throw,
 * a rejected promise and a hung reader all settle the same way. The timer is unref'd and cleared on
 * settle, so a diagnostics call never holds the process open.
 */
function _runSection(read, { setTimeoutFn, clearTimeoutFn }) {
  return new Promise((resolve) => {
    let settled = false;
    // One timer PER SECTION (a shared field would be clobbered by the concurrent siblings).
    let timer = null;
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeoutFn(timer);
      resolve(outcome);
    };
    timer = setTimeoutFn(() => settle({ code: SECTION_TIMEOUT_CODE }), SECTION_TIMEOUT_MS);
    if (timer && typeof timer.unref === 'function') timer.unref();
    Promise.resolve()
      .then(() => read())
      .then(
        (value) => settle({ value }),
        () => settle({ code: SECTION_FAILED_CODE }),
      );
  });
}

/** `{ instanceId }` of THIS machine. Lazy default (see below); never throws. */
function _selfIdentity(deps) {
  try {
    const read = typeof deps.selfIdentity === 'function' ? deps.selfIdentity : _defaultSelfIdentity;
    const identity = read() || {};
    return { instanceId: String(identity.instanceId || '') };
  } catch {
    // REPORT via the empty identity: this leaf is registered before identity is ready at boot.
    return { instanceId: '' };
  }
}

/**
 * The bridge's own identity — the SAME resolver every other op answers with. Required LAZILY:
 * this module is loaded by lib/hub-bridge-ops.js at boot, and an eager require would just move the
 * load-order problem (lib/hub-bridge-state-op.js's own convention).
 */
function _defaultSelfIdentity() {
  return require('./hub-bridge').selfIdentity();
}

/**
 * `machine.diagnostics` — `{ tier: 'read', run(args) }` returning
 * `{ instanceId, at, sections: { [name]: {ok:true, value} | {ok:false, code} } }`.
 * `deps.diagnostics` is the `{ [section]: () => value | Promise<value> }` reader table (wired
 * in-process by server/init/13.js); a section with no reader answers `section_unavailable`.
 */
function createMachineDiagnosticsOp(deps = {}) {
  return {
    tier: 'read',
    run: async (rawArgs) => {
      const names = _parseArgs(rawArgs);
      const readers = deps.diagnostics && typeof deps.diagnostics === 'object' ? deps.diagnostics : {};
      const delay = {
        setTimeoutFn: typeof deps.setTimeoutFn === 'function' ? deps.setTimeoutFn : setTimeout,
        clearTimeoutFn: typeof deps.clearTimeoutFn === 'function' ? deps.clearTimeoutFn : clearTimeout,
      };
      const now = typeof deps.now === 'function' ? deps.now : Date.now;

      const results = await Promise.all(names.map(async (name) => {
        const read = readers[name];
        if (typeof read !== 'function') return [name, { ok: false, code: SECTION_UNAVAILABLE_CODE }];
        const outcome = await _runSection(read, delay);
        if (outcome.code) return [name, { ok: false, code: outcome.code }];
        return [name, _projectSectionValue(outcome.value)];
      }));

      const sections = {};
      for (const [name, entry] of results) sections[name] = entry;
      return {
        instanceId: _selfIdentity(deps).instanceId,
        at: Number(now()) || 0,
        sections,
      };
    },
  };
}

module.exports = {
  SECTIONS,
  SECTION_TIMEOUT_MS,
  SECTION_MAX_BYTES,
  SECTION_TIMEOUT_CODE,
  SECTION_FAILED_CODE,
  SECTION_TOO_LARGE_CODE,
  SECTION_UNAVAILABLE_CODE,
  createMachineDiagnosticsOp,
};
