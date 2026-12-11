'use strict';

// host-capabilities.js — capability registry primitive.
//
// Why this exists: a live session reported `browser_screenshot` "unavailable
// on this host". It was false — under the Memda app bundle binary, headless
// Chrome writes a valid PNG and then never exits, and the existing probe
// (`packages/agent/tools/local-tools.js` `_autoChromeUsable`) uses
// `execFileSync(..., {timeout:10000})`, so it throws away a correct result.
//
// The rule this file exists to enforce: a probe asserts on the ARTIFACT a
// capability produces, never on process exit. Exit code and process
// lifetime are advisory only.
//
// This module is intentionally side-effect free at import time: registering
// a capability spec never runs its probe. Probes run lazily, on first
// `getCapability()` call (or an explicit `{force:true}` / `invalidate()`),
// and results are memoized per-id for `ttlMs`. Any module that a probe body
// needs (e.g. `../tools/local-tools`) is required lazily INSIDE the probe
// function, not at the top of this file, so merely requiring
// `host-capabilities.js` spawns no child process.

const DEFAULT_TTL_MS = 600_000;
const { EVIDENCE_CLASS_TOOL_NAMES } = require('./evidence-class-tools'); const GITHUB_CAPABILITIES = require('../github/capabilities'); // The github.cli spec factory — data-only registration, probe is lazy
const lspHealthState = require('../lib/lsp-health-state');

// Flag-gated fix, default ON in source (never plist/.env-gated): when
// disabled, every capability reports 'available' unconditionally and
// capabilityGaps() is always empty — a true no-op escape hatch.
const CAPABILITY_TRUTH_ENABLED = process.env.MEMDA_CAPABILITY_TRUTH !== '0';

/** @type {Map<string, {id:string, tools:string[], evidenceClasses:string[], probe:Function, ttlMs:number, eager:boolean}>} */
const _registry = new Map();

/** @type {Map<string, {verdict:Object, probedAt:number}>} */
const _cache = new Map();

/** @type {Map<string, Promise<Object>>} in-flight probes, deduped by id */
const _inflight = new Map();

function _log(context, err) {
  // REPORT disposition: probe failures must never propagate out of
  // getCapability, but they should not vanish silently either.
  // No shared logger is wired into packages/agent/coding/* modules today, so
  // console.error is the module's logger.
  try {
    console.error(`[host-capabilities] ${context}:`, err && err.stack ? err.stack : err);
  } catch {
    /* expected: logging must never throw into the caller */
  }
}

/**
 * @typedef {'available'|'degraded'|'unavailable'} CapabilityState
 *
 * @typedef {Object} CapabilityVerdict
 * @property {string}          id
 * @property {CapabilityState} state
 * @property {string}          reason
 * @property {string}          detail
 * @property {string}          remedy
 * @property {string[]}        evidence
 * @property {number}          probedAt
 * @property {string[]}        limitations
 */

function _disabledVerdict(id) {
  return {
    id,
    state: 'available',
    reason: '',
    detail: 'Capability truth is disabled (MEMDA_CAPABILITY_TRUTH=0); assuming available.',
    remedy: '',
    evidence: ['capability truth disabled'],
    probedAt: Date.now(),
    limitations: [],
  };
}

function _unregisteredVerdict(id) {
  return {
    id,
    state: 'unavailable',
    reason: 'not_probed',
    detail: `No capability is registered with id '${id}'.`,
    remedy: '',
    evidence: [],
    probedAt: 0,
    limitations: [],
  };
}

function _normalizeVerdict(id, raw) {
  const v = raw && typeof raw === 'object' ? raw : {};
  const state = v.state === 'available' || v.state === 'degraded' || v.state === 'unavailable'
    ? v.state
    : 'unavailable';
  return {
    id,
    state,
    reason: typeof v.reason === 'string' ? v.reason : '',
    detail: typeof v.detail === 'string' ? v.detail : '',
    remedy: typeof v.remedy === 'string' ? v.remedy : '',
    evidence: Array.isArray(v.evidence) ? v.evidence.slice() : [],
    probedAt: Date.now(),
    limitations: Array.isArray(v.limitations) ? v.limitations.slice() : [],
  };
}

function _errorVerdict(id, err) {
  return {
    id,
    state: 'unavailable',
    reason: 'probe_error',
    detail: err && err.message ? String(err.message) : String(err),
    remedy: '',
    evidence: [],
    probedAt: Date.now(),
    limitations: [],
  };
}

/**
 * Register a capability spec. Never runs the probe — registration is a pure
 * data operation so importing this module and registering the built-in
 * specs below has zero side effects.
 *
 * @param {{id:string, tools?:string[], evidenceClasses?:string[], probe:Function, ttlMs?:number, eager?:boolean}} spec
 */
function registerCapability(spec) {
  if (!spec || typeof spec.id !== 'string' || !spec.id) {
    throw new Error('registerCapability requires a string id');
  }
  if (typeof spec.probe !== 'function') {
    throw new Error(`registerCapability(${spec.id}) requires a probe function`);
  }
  _registry.set(spec.id, {
    id: spec.id,
    tools: Array.isArray(spec.tools) ? spec.tools.slice() : [],
    evidenceClasses: Array.isArray(spec.evidenceClasses) ? spec.evidenceClasses.slice() : [],
    probe: spec.probe,
    ttlMs: Number.isFinite(spec.ttlMs) ? spec.ttlMs : DEFAULT_TTL_MS,
    eager: !!spec.eager,
  });
  // A registration always invalidates any stale cached verdict/in-flight
  // probe for this id (e.g. re-registering in tests).
  _cache.delete(spec.id);
  _inflight.delete(spec.id);
}

/**
 * Resolve the current verdict for `id`, running the probe when there is no
 * fresh cached verdict. Never throws — a throwing/rejecting probe becomes a
 * `state:'unavailable', reason:'probe_error'` verdict (HANDLE+REPORT).
 *
 * @param {string} id
 * @param {{force?:boolean, probeOptions?:object}} [opts] `probeOptions` is handed to the probe unchanged (a probe may expose a timeout the caller widens to a HANG GUARD; production callers omit it)
 * @returns {Promise<CapabilityVerdict>}
 */
async function getCapability(id, { force = false, probeOptions } = {}) {
  if (!CAPABILITY_TRUTH_ENABLED) return _disabledVerdict(id);

  const spec = _registry.get(id);
  if (!spec) return _unregisteredVerdict(id);

  const now = Date.now();
  if (!force) {
    const cached = _cache.get(id);
    if (cached && (now - cached.probedAt) < spec.ttlMs) {
      return cached.verdict;
    }
    const inflight = _inflight.get(id);
    if (inflight) return inflight;
  }

  const runPromise = (async () => {
    let verdict;
    try {
      const raw = await spec.probe(probeOptions);
      verdict = _normalizeVerdict(id, raw);
    } catch (err) {
      verdict = _errorVerdict(id, err);
      _log(`probe for '${id}' threw`, err);
    }
    _cache.set(id, { verdict, probedAt: Date.now() });
    _inflight.delete(id);
    return verdict;
  })();

  _inflight.set(id, runPromise);
  return runPromise;
}

/**
 * Synchronous, side-effect-free listing of every registered capability and
 * its last-known verdict (null when never probed). Never triggers a probe.
 */
function knownCapabilities() {
  return Array.from(_registry.values()).map((spec) => {
    const cached = _cache.get(spec.id);
    return {
      id: spec.id,
      tools: spec.tools.slice(),
      evidenceClasses: spec.evidenceClasses.slice(),
      eager: spec.eager,
      verdict: cached ? cached.verdict : null,
    };
  });
}

/**
 * @param {string} toolName
 * @returns {Promise<string|null>} the capability id gating `toolName`, or
 *   null when the tool has no registered host prerequisite.
 */
async function capabilityForTool(toolName) {
  if (!toolName) return null;
  for (const spec of _registry.values()) {
    if (spec.tools.includes(toolName)) return spec.id;
  }
  return null;
}

/**
 * For the given tool names, returns the set of evidence classes those tools
 * can actually supply right now. Tools gated by a registered capability that
 * is `unavailable` do NOT contribute that capability's evidence classes.
 * Tools with no registered capability contribute their classes
 * unconditionally, per the mapping in
 * `evidence-class-tools.js`, so the tool→class mapping stays single-sourced.
 *
 * **Does not probe by default.** Probing every gated
 * capability for the full coding catalog is slow and launches
 * Chrome plus a live outbound HTTP request. The run loop calls this once at
 * loop start, so probing here would put a browser launch and a network
 * round-trip on the critical path of EVERY coding turn — the eager-probe
 * anti-goal this module was written to avoid.
 *
 * With `allowProbe:false` an unprobed capability is treated as AVAILABLE.
 * That is the deliberate fail-safe direction, matching the continuation-nudge
 * rule: absent knowledge must never suppress. A capability only becomes known
 * unavailable once something actually tried to use it and failed, which forces
 * a re-probe (stream-processor's _refreshHostCapabilityForTool), so the next
 * run computes correctly.
 *
 * @param {string[]} toolNames
 * @param {{allowProbe?: boolean}} [opts] `allowProbe:true` resolves verdicts
 *   by probing when uncached. Only for callers that are NOT on a hot path.
 * @returns {Promise<Set<string>>}
 */
async function availableEvidenceClasses(toolNames, { allowProbe = false } = {}) {
  const names = new Set((toolNames || []).filter(Boolean));
  const classes = new Set();

  // This must be built per-TOOL, not per-registry-entry. A tool's
  // evidence classes are the UNION of (a) its classes from the shared
  // EVIDENCE_CLASS_TOOL_NAMES mapping and (b) the evidenceClasses of the
  // capability that gates it (if any) — never a replacement of (a) by (b).
  // The old registry-first loop treated any tool belonging to a registered
  // capability as fully "covered" and skipped the shared-mapping lookup for
  // it entirely, which silently dropped 'verification' for check_url (gated
  // by net.egress, whose evidenceClasses is []) even on a healthy host.
  const gatingSpecByTool = new Map();
  for (const spec of _registry.values()) {
    for (const t of spec.tools) {
      // First registered spec wins, matching capabilityForTool()'s
      // iteration order — a tool should have at most one gating capability
      // in practice, but this keeps the two functions consistent if it ever
      // doesn't.
      if (!gatingSpecByTool.has(t)) gatingSpecByTool.set(t, spec);
    }
  }

  for (const name of names) {
    const gatingSpec = gatingSpecByTool.get(name);

    let gated = false;
    if (gatingSpec && CAPABILITY_TRUTH_ENABLED) {
      if (allowProbe) {
        // eslint-disable-next-line no-await-in-loop -- per-capability verdicts are memoized
        const verdict = await getCapability(gatingSpec.id);
        gated = verdict.state === 'unavailable';
      } else {
        // Cached-only: never spawn a probe from this path. An unprobed
        // capability reads as available (see the fail-safe note above).
        const cached = _cache.get(gatingSpec.id);
        gated = cached?.verdict?.state === 'unavailable';
      }
    }
    if (gated) continue; // rule 2: a tool with an unavailable gating capability contributes nothing

    // rule 1a: shared-mapping classes, unconditional for ungated tools and
    // for gated tools whose capability is not unavailable.
    for (const [cls, toolList] of Object.entries(EVIDENCE_CLASS_TOOL_NAMES)) {
      if (toolList.includes(name)) classes.add(cls);
    }
    // rule 1b: the gating capability's own evidenceClasses, unioned in.
    if (gatingSpec) {
      gatingSpec.evidenceClasses.forEach((c) => classes.add(c));
    }
  }

  return classes;
}

/**
 * Only already-known (already-probed) degraded/unavailable verdicts.
 * Synchronous, never probes.
 */
function capabilityGaps() {
  if (!CAPABILITY_TRUTH_ENABLED) return [];
  const gaps = [];
  for (const cached of _cache.values()) {
    if (cached.verdict && (cached.verdict.state === 'degraded' || cached.verdict.state === 'unavailable')) {
      gaps.push(cached.verdict);
    }
  }
  return gaps;
}

/**
 * Clears cached verdicts (and any in-flight probe) so the next
 * `getCapability` call re-probes. `id === null` clears everything.
 * @param {string|null} [id]
 */
function invalidate(id = null) {
  if (id === null || id === undefined) {
    _cache.clear();
    _inflight.clear();
    return;
  }
  _cache.delete(id);
  _inflight.delete(id);
}

// ─────────────────────────────────────────────────────────────────────────
// Built-in capability specs. Registration is data-only — see the
// module-level comment. Every probe below lazily requires
// `../tools/local-tools` inside its own body so import stays side-effect
// free. Probes are intentionally thin: they
// reuse existing local-tools detection/exec helpers rather than
// reimplementing artifact verification. Note this means `browser.headless`
// still delegates to `inspectChromeCapability`/`_autoChromeUsable`, which is
// exactly the exit-code/timeout-based probe this file's design rule argues
// against — fixing that probe body is out of scope (no consumers
// are wired up yet); a later change should replace it with a true
// artifact-only check.
// ─────────────────────────────────────────────────────────────────────────

function _execCapture(bin, args, { timeoutMs = 5000 } = {}) { // timeoutMs: production per-binary timeout; a probe seam (see getCapability's probeOptions) may widen it to a hang guard
  // eslint-disable-next-line global-require
  const { execFileSync } = require('child_process');
  try {
    const stdout = execFileSync(bin, args, {
      timeout: timeoutMs,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { stdout: String(stdout || ''), stderr: '', threw: false };
  } catch (err) {
    return {
      stdout: err && err.stdout ? String(err.stdout) : '',
      stderr: err && err.stderr ? String(err.stderr) : '',
      threw: true,
      code: err && err.code,
      message: err && err.message,
    };
  }
}

async function _probeBrowserHeadless(probeOptions) { // probeOptions.timeoutMs: the seam inspectChromeCapability hands to _autoChromeUsable; its production default (15000) is unchanged and no production caller passes this
  // eslint-disable-next-line global-require
  const { inspectChromeCapability } = require('../tools/local-tools');
  // inspectChromeCapability() is async (its probe may poll for an
  // artifact instead of blocking on execFileSync). `await` is correct
  // whether it returns a value or a
  // Promise, so keep it even though today it may look like it "already
  // works" without one — omitting it silently turns `capability` into a
  // Promise, `capability.detected` into undefined, and every host gets
  // misreported as binary_missing. Do not "simplify" this back to a bare call.
  const capability = await inspectChromeCapability({ probeOptions });
  const detectedCount = (capability.detected || []).length;
  const evidence = [`chrome candidates on disk: ${detectedCount}`];
  if (capability.executable) {
    evidence.push(`inspectChromeCapability() selected a Chrome executable that exists on disk: ${capability.executable}`);
    return {
      state: 'available',
      reason: '',
      detail: `Headless Chrome at ${capability.executable} produced a DOM artifact.`,
      remedy: '',
      evidence,
      limitations: [],
    };
  }
  if (capability.failure_class === 'host_capability_unavailable') {
    evidence.push(`detected but non-functional: ${(capability.detected || []).join(', ')}`);
    return {
      state: 'unavailable',
      reason: 'artifact_not_produced',
      detail: 'A Chromium-based browser is installed but did not produce a usable DOM artifact under this host process.',
      remedy: 'Check host sandbox/entitlement restrictions on launching Chrome from this process.',
      evidence,
      limitations: [],
    };
  }
  return {
    state: 'unavailable',
    reason: 'binary_missing',
    detail: 'No Chromium-based browser found at standard install paths.',
    remedy: 'Install Chrome, Chromium, Edge, or Brave, or set MEMDA_CHROME_PATH.',
    evidence,
    limitations: [],
  };
}

async function _probePdfPoppler(probeOptions) { // probeOptions.timeoutMs: the seam _execCapture takes; its production default (5000) is unchanged and pinned by a test
  const bins = ['pdfinfo', 'pdftoppm', 'pdftotext'];
  const results = bins.map((bin) => {
    const r = _execCapture(bin, ['-v'], probeOptions);
    const text = `${r.stdout}${r.stderr}`;
    const ok = /poppler|version/i.test(text) || (!r.threw && text.length > 0);
    return { bin, ok, missing: r.threw && r.code === 'ENOENT' };
  });
  const evidence = results.map((r) => `${r.bin} -v -> ${r.ok ? 'version artifact observed' : (r.missing ? 'ENOENT' : 'no version artifact')}`);
  if (results.every((r) => r.ok)) {
    return {
      state: 'available',
      reason: '',
      detail: 'pdfinfo, pdftoppm, and pdftotext all produced version output.',
      remedy: '',
      evidence,
      limitations: [],
    };
  }
  const missingBins = results.filter((r) => !r.ok).map((r) => r.bin);
  const anyOk = results.some((r) => r.ok);
  return {
    state: anyOk ? 'degraded' : 'unavailable',
    reason: results.every((r) => r.missing) ? 'binary_missing' : 'artifact_not_produced',
    detail: anyOk
      ? `Some poppler tools are usable; missing/broken: ${missingBins.join(', ')}.`
      : 'poppler (pdfinfo/pdftoppm/pdftotext) is not usable on this host.',
    remedy: 'Install poppler (e.g. `brew install poppler`).',
    evidence,
    limitations: anyOk ? [`missing: ${missingBins.join(', ')}`] : [],
  };
}

async function _probePdfBuilder() {
  // eslint-disable-next-line global-require
  const { findMakePdfBinary } = require('../tools/local-tools');
  const binary = findMakePdfBinary(process.cwd());
  if (binary) {
    return {
      state: 'available',
      reason: '',
      detail: `make-pdf binary found and executable at ${binary}.`,
      remedy: '',
      evidence: [`findMakePdfBinary() -> ${binary} (exists, executable bit set)`],
      limitations: [],
    };
  }
  return {
    state: 'unavailable',
    reason: 'binary_missing',
    detail: 'No make-pdf binary found (checked MAKE_PDF_BIN and skill-provided dist/pdf candidates).',
    remedy: 'Install the make-pdf skill or set MAKE_PDF_BIN to a working binary.',
    evidence: ['findMakePdfBinary() -> \'\' (no candidate exists/executable)'],
    limitations: [],
  };
}

async function _probeNetEgress() {
  // eslint-disable-next-line global-require
  const localTools = require('../tools/local-tools');
  const target = process.env.MEMDA_EGRESS_PROBE_URL || 'https://www.gstatic.com/generate_204';
  // This function makes a real outbound HTTP request (below) when the
  // policy check passes. That is a deliberate live check, not an accident:
  // for a network capability, "did a response artifact come back" is the
  // only honest way to distinguish `available` from `artifact_not_produced`
  // (egress can be policy-allowed yet still fail — DNS, firewall, offline).
  // It is safe because (a) it only runs lazily on first getCapability()
  // call / after TTL expiry, never at module import time (see the
  // module-level "side-effect free at import" comment), and (b) the policy
  // check below runs FIRST and returns early on the common `unavailable`
  // (egress_disabled) case, so the live request only fires when it's
  // actually needed to distinguish the remaining two states.
  try {
    localTools.assertUrlAllowedByNetworkPolicy(target, { tool: 'host-capabilities.net.egress' });
  } catch (err) {
    if (err && err.code === 'CTM_EXTERNAL_NETWORK_DISABLED') {
      return {
        state: 'unavailable',
        reason: 'egress_disabled',
        detail: `Network policy blocks external egress: ${err.message}`,
        remedy: 'Set CTM_NETWORK_MODE to allow this host, or add it to the allowlist.',
        evidence: [`assertUrlAllowedByNetworkPolicy(${target}) threw CTM_EXTERNAL_NETWORK_DISABLED`],
        limitations: [],
      };
    }
    throw err;
  }
  const result = await localTools.checkUrl({ url: target, timeout_ms: 5000 });
  if (result && result.ok) {
    return {
      state: 'available',
      reason: '',
      detail: `GET ${target} returned status ${result.status} in ${result.elapsed_ms}ms.`,
      remedy: '',
      evidence: [`checkUrl(${target}) -> ok:true status:${result.status}`],
      limitations: [],
    };
  }
  return {
    state: 'unavailable',
    reason: 'artifact_not_produced',
    detail: `GET ${target} did not succeed: ${result && result.error ? result.error : `status ${result && result.status}`}`,
    remedy: 'Check network connectivity from this host process.',
    evidence: [`checkUrl(${target}) -> ${JSON.stringify(result).slice(0, 300)}`],
    limitations: [],
  };
}

registerCapability({
  id: 'browser.headless',
  tools: ['browser_screenshot', 'browser_smoke_test'],
  evidenceClasses: ['verification'],
  probe: _probeBrowserHeadless,
});

registerCapability({
  id: 'pdf.poppler',
  tools: ['pdf_info', 'pdf_read_pages', 'pdf_render_pages'],
  evidenceClasses: [],
  probe: _probePdfPoppler,
});

registerCapability({
  id: 'pdf.builder',
  tools: ['make_pdf'],
  evidenceClasses: [],
  probe: _probePdfBuilder,
});

registerCapability({
  id: 'net.egress',
  tools: ['web_fetch', 'web_search', 'check_url'],
  evidenceClasses: [],
  probe: _probeNetEgress,
});

// ─────────────────────────────────────────────────────────────────────────
// LSP server capabilities. Each language server known to
// `packages/agent/tools/lsp-servers.js` gets its own `lsp.<serverId>` capability so
// an LSP-blind run (a server that lsp-client.js has marked broken) is
// observable via knownCapabilities() instead of looking identical to a
// capable run. `tools: []` deliberately: the six
// `lsp_*` tools are shared across every server, so no single `lsp.<id>`
// capability can claim them (capabilityForTool()/availableEvidenceClasses()
// pick the FIRST registered spec whose `tools` includes a given tool name,
// and claiming a shared tool here would make one server's brokenness
// wrongly gate every other server's tool). `evidenceClasses: []` for the
// same reason: lsp_* evidence classes remain driven by evidence-class-tools.js.
//
// SERVERS is plain data (server ids, commands, root markers -- no spawning),
// so requiring lsp-servers.js at import time does not violate this module's
// "side-effect free at import" rule. Broken-state facts live in lsp-health-state.js.
// ─────────────────────────────────────────────────────────────────────────

function _probeLspServer(serverId) {
  return async function _probeLsp() {
    if (lspHealthState.isLspServerBroken(serverId)) {
      return {
        state: 'unavailable',
        reason: 'broken',
        detail: `LSP server '${serverId}' is marked broken by packages/agent/tools/lsp-client.js (binary missing, spawn failure, or initialize timeout).`,
        remedy: '',
        evidence: [`lsp-client.js isLspServerBroken('${serverId}') -> true`],
        limitations: [],
      };
    }
    return {
      state: 'available',
      reason: '',
      detail: `LSP server '${serverId}' has not been marked broken.`,
      remedy: '',
      evidence: [`lsp-client.js isLspServerBroken('${serverId}') -> false`],
      limitations: [],
    };
  };
}

lspHealthState.configureLspBrokenReporter((serverId) => {
  getCapability(`lsp.${serverId}`, { force: true }).catch((err) => {
    _log(`failed to refresh lsp.${serverId} capability`, err);
  });
});

// eslint-disable-next-line global-require
const { SERVERS: _LSP_SERVERS } = require('../tools/lsp-servers');
for (const _lspServerId of Object.keys(_LSP_SERVERS)) {
  registerCapability({
    id: `lsp.${_lspServerId}`,
    tools: [],
    evidenceClasses: [],
    probe: _probeLspServer(_lspServerId),
  });
} registerCapability(GITHUB_CAPABILITIES.GITHUB_CLI_SPEC); // The retained native gh qualification — registered as DATA, probed only on an explicit query/force-refresh

module.exports = {
  registerCapability,
  getCapability,
  knownCapabilities,
  capabilityForTool,
  availableEvidenceClasses,
  capabilityGaps,
  invalidate,
};
