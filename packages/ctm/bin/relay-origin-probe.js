#!/usr/bin/env node
'use strict';

// relay-origin-probe — a READ-ONLY check of what a coordinator's relay ORIGIN accepts from a pool
// member (mode 2, outbound-only-pool-member): an outbound-only member off the
// LAN links to its coordinator THROUGH the coordinator's relay origin (https), and from the member box
// that origin answers 401 without a credential. This tool answers the EM's one question — does the
// origin accept what the uplink presents: (1) the identity proof, (2) the pool credential — with no
// port, no server, no WebSocket, no write, no restart, and without ever printing the token.
//
// THE TWO REQUESTS IT MAKES (both GET, both read-only, both `redirect: 'error'` so a 3xx is never
// followed — identity proven at one origin must not be read from another):
//
//   (a) IDENTITY  — `GET <origin>/api/instance/manifest`, run through lib/peer-identity.js
//                   `verifyOriginIdentity` — the SAME proof lib/pool-uplink-boot.js `_originVerified`
//                   runs to admit a coordinator, and the SAME route lib/auth-context.js exempts from
//                   (`_isManifestReadRoute`, lib/auth-context.js:271-275). Its 2xx JSON manifest
//                   whose `instanceId` is the expected coordinator id is the only pass; a different id
//                   is `origin_foreign` (IDENTITY_MISMATCH), a non-2xx status is `http_<status>`
//                   (REJECTED), and any exchange that never completed is `probe_failed` (UNREACHABLE).
//                   This request carries the pool bearer, so ITS status is also "the HTTP status the
//                   credential earned" — the manifest read is the ONE read-only authenticated route the
//                   relay admits, which is why the credential verdict is read
//                   from it rather than from the attach probe.
//
//   (b) ATTACH    — `GET <origin>/api/reach/attach`, presenting the box's own pool bearer exactly as
//                   lib/pool-uplink.js `createPoolDialer`'s dialer does (the `Authorization: Bearer
//                   ctmpool1_…` header plus its signed peer headers), but WITHOUT the WebSocket Upgrade
//                   and WITHOUT writing anything. The uplink's attach is a WS UPGRADE (`lib/reach-links.js`
//                   `maybeHandleAttach` writes a reach-link row on `POST /api/reach/links` first, and the
//                   upgrade itself exists only on the 'upgrade' event), so the first authenticated step
//                   cannot be reproduced read-only; this non-upgrade GET is the strongest read-only probe
//                   of that path.
//
// NOTE (MEASURED, not assumed): over the coordinator's relay origin the request arrives on the
// plugin ingress socket (the relay terminates TLS and reaches the outbound-only box on its own socket),
// and lib/auth-context.js refuses a peer credential on the ingress for every route EXCEPT the five it
// names — the manifest read (a) is one; the attach path is NOT (`lib/auth-context.js:440-448`; the
// :315 comment records this exact refusal "for `/api/reach/attach`"). So over the relay the attach GET
// answers 401 `peer-via-phone-ingress` REGARDLESS of the credential — its 401 is therefore reported and
// labelled, never read as credential evidence. The manifest read (a) is authoritative.
//
// REFUSALS: a non-https origin is refused unless `--allow-http-loopback` names a loopback host; no
// redirect is ever followed. The pool credential is read from the box's own store exactly as the uplink
// reads it (`lib/machine-pool.js` `getMachinePool().token()`, read-only via `load()`), and only
// `credential: present|absent` — never the token — is ever printed.
//
// USAGE
//   node bin/relay-origin-probe.js --origin https://relay.example [--coordinator-id <instanceId>]
//                                  [--json] [--timeout-ms N] [--allow-http-loopback]
//
//   --origin               the coordinator's relay origin (https, origin form). REQUIRED.
//   --coordinator-id       the instance id the origin must prove it is. Optional; when omitted the id
//                          is resolved the same way lib/peer-identity.js `_rosterCoordinatorId` resolves
//                          it (the applied population assignment's `coordinatorIds[0]`), and with none
//                          the manifest is read without a comparison (labelled `compared: false`).
//   --json                 print the structured report instead of the table.
//   --timeout-ms N         per-request deadline (default 5000).
//   --allow-http-loopback  permit a plain-http LOOPBACK origin (never a remote one).
//
// EXIT CODES: 0 only for ACCEPTED (identity proven, credential accepted); 1 for REJECTED/UNREACHABLE/
// IDENTITY_MISMATCH; 2 for a usage error or a refused origin.

const TOOL = 'relay-origin-probe';
const DEFAULT_TIMEOUT_MS = 5000;
// Mirror lib/reach-dialer.js ATTACH_PATH / lib/peer-identity.js PROBE_PATH when their modules are not
// loadable (the literals are read from the modules in production; these are the last-resort fallback).
const ATTACH_FALLBACK_PATH = '/api/reach/attach';
const PROBE_FALLBACK_PATH = '/api/instance/manifest';

const EXIT_ACCEPTED = 0;
const EXIT_NOT_ACCEPTED = 1;
const EXIT_USAGE = 2;

// The attach probe's own honest label. Over the relay a non-upgrade peer request is refused at the
// wall whatever the credential is (lib/auth-context.js:440-448), so its 401 is not credential evidence.
const ATTACH_NOTE = 'GET on the attach path WITHOUT the WebSocket upgrade; over the relay this non-upgrade '
  + 'peer request is refused 401 at the non-upgrade wall regardless of the credential (lib/auth-context.js:440-448)';

// ── lazy module seams (keep this file loadable + testable without the full boot graph) ──────────────

function _probePath() {
  try { return require('../lib/peer-identity').PROBE_PATH; } catch { return PROBE_FALLBACK_PATH; /* expected: mirror the literal when the module is unavailable */ }
}

function _attachPath() {
  try { return require('../lib/reach-dialer').ATTACH_PATH; } catch { return ATTACH_FALLBACK_PATH; /* expected: mirror the literal when the module is unavailable */ }
}

function _signer() {
  try { return require('../lib/peer-sign').signOutboundPeerHeaders; } catch { return null; /* expected: no member identity ⇒ requests go out unsigned */ }
}

function _verifyOriginIdentity() {
  try { return require('../lib/peer-identity').verifyOriginIdentity; } catch { return null; /* expected: no identity wiring ⇒ the manifest read is done directly */ }
}

/** This machine's own instance id, read exactly as lib/peer-identity.js `_selfInstanceId` reads it. */
function _selfId() {
  try { return String(require('../lib/instance-identity-access').getCachedInstanceId() || '').trim(); } catch { return ''; /* expected: an unready identity ⇒ an unsigned dial that still names nothing */ }
}

/** A positive `AbortSignal.timeout`, or undefined when the platform offers none. */
function _deadline(timeoutMs) {
  try {
    const ms = Number(timeoutMs);
    if (typeof AbortSignal !== 'function' || typeof AbortSignal.timeout !== 'function') return undefined;
    return AbortSignal.timeout(Math.max(1, Math.floor(Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_TIMEOUT_MS)));
  } catch {
    return undefined; // expected: no usable deadline ⇒ the dial still runs, just without our timeout
  }
}

function _elapsed(now, started) {
  const end = Number(now());
  return Math.max(0, Math.round((Number.isFinite(end) ? end : started) - started));
}

// ── the pool credential, read exactly as the uplink reads it ────────────────────────────────────────

/**
 * The box's own pool credential, read from the SAME store the uplink's dialer reads
 * (`lib/machine-pool.js` `getMachinePool().token()`, :271; the default `credential` in
 * lib/pool-uplink.js `createPoolDialer`, :795-796). `load()` is the store's own read-only reader
 * (`<data dir>/machine-pool.json`, lib/machine-pool.js:56-58) and writes nothing. Returns
 * `{present, token}` — the token is used to build the Authorization header and is NEVER printed.
 */
async function loadCredential() {
  try {
    const pool = require('../lib/machine-pool').getMachinePool();
    if (pool && typeof pool.load === 'function') {
      try { await pool.load(); } catch { /* expected: a store that will not load leaves the credential absent */ }
    }
    const token = pool && typeof pool.token === 'function' ? String(pool.token() || '') : '';
    return { present: !!token, token };
  } catch {
    return { present: false, token: '' }; // expected: no pool module in this process ⇒ no credential to present
  }
}

/** The pinned coordinator id, the SAME read lib/peer-identity.js `_rosterCoordinatorId` makes. */
function resolveCoordinatorId() {
  try {
    const view = require('../lib/population-configuration').currentPopulationConfiguration();
    // The VERIFIED population assignment wins (what lib/api/machine-pool.js and lib/api/hub-bridge-peer.js
    // pin); the stored hub-role intent is the fallback below. Read exactly as lib/peer-identity.js
    // `_rosterCoordinatorId` reads it (:447-467).
    const assignment = view && view.assignment ? view.assignment : null;
    const id = assignment && Array.isArray(assignment.coordinatorIds)
      ? String(assignment.coordinatorIds[0] || '').trim()
      : '';
    if (id) return id;
  } catch {
    /* expected: no population view ⇒ fall through to the hub-role intent below */
  }
  try {
    const role = require('../lib/hub-role').currentHubRole();
    const ids = role && Array.isArray(role.coordinatorIds) ? role.coordinatorIds : [];
    return String(ids[0] || '').trim();
  } catch {
    return ''; // expected: no hub-role module ⇒ no coordinator id to compare against
  }
}

// ── origin validation ───────────────────────────────────────────────────────────────────────────────

function isLoopbackHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost');
}

/**
 * Accept an https origin (origin form); accept a plain-http origin ONLY when the host is loopback and
 * `allowHttpLoopback` is set. Never follows a redirect (every fetch below uses `redirect: 'error'`).
 * Returns `{ok:true, origin}` or `{ok:false, reason}` — never throws.
 */
function validateOrigin(origin, { allowHttpLoopback = false } = {}) {
  const raw = String(origin || '').trim();
  if (!raw) return { ok: false, reason: 'no --origin given' };
  let parsed = null;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, reason: `not a URL: ${raw}` }; // expected: a non-URL is refused, never dialled
  }
  if (parsed.protocol === 'https:') return { ok: true, origin: parsed.origin };
  if (parsed.protocol === 'http:' && allowHttpLoopback === true && isLoopbackHost(parsed.hostname)) {
    return { ok: true, origin: parsed.origin };
  }
  if (parsed.protocol === 'http:') {
    return { ok: false, reason: 'refusing a plain-http origin (pass --allow-http-loopback and use a loopback host)' };
  }
  return { ok: false, reason: `unsupported scheme ${parsed.protocol}` };
}

// ── the identity proof (step a) ─────────────────────────────────────────────────────────────────────

/** The verdict shape every identity path returns: `{outcome, status, ms, instanceId, code, compared}`. */
function _outcome(outcome, status, ms, extra = {}) {
  return { outcome, status, ms, instanceId: '', code: '', compared: true, ...extra };
}

/** The manifest read when no expected id is known: the SAME route + signer, reported without a comparison. */
async function _rawManifestRead({ origin, timeoutMs, fetchImpl, now, started, bearer }) {
  const url = `${origin}${_probePath()}`;
  const selfId = _selfId();
  let headers = { accept: 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) };
  const sign = _signer();
  if (typeof sign === 'function') {
    try {
      headers = sign({ url, method: 'GET', headers, keyid: selfId || undefined }).headers;
    } catch {
      // expected: no member identity ⇒ the manifest is read unsigned (the pool bearer is what admits it)
    }
  }
  try {
    const response = await fetchImpl(url, { method: 'GET', redirect: 'error', signal: _deadline(timeoutMs), headers });
    const ms = _elapsed(now, started);
    const status = Number(response && response.status);
    if (!Number.isFinite(status)) return _outcome('unreachable', null, ms, { compared: false, code: 'probe_failed' });
    if (status < 200 || status >= 300) return _outcome('refused', status, ms, { compared: false, code: `http_${status}` });
    let manifest = null;
    try {
      manifest = JSON.parse(await response.text());
    } catch {
      manifest = null; // expected: a 2xx body that is not a readable manifest proves no identity
    }
    const instanceId = manifest && typeof manifest.instanceId === 'string' ? manifest.instanceId.trim() : '';
    if (!instanceId) return _outcome('unreachable', status, ms, { compared: false, code: 'probe_failed' });
    return _outcome('ok', status, ms, { instanceId, compared: false, code: 'ok' });
  } catch {
    return _outcome('unreachable', null, _elapsed(now, started), { compared: false, code: 'probe_failed' });
  }
}

/**
 * Step (a): prove that `origin` is served by `expectedId`, through lib/peer-identity.js
 * `verifyOriginIdentity` — the uplink's own proof. With no expected id, read the manifest directly and
 * report the instance it names (a comparison is impossible, so `compared:false`).
 */
async function probeIdentity({ origin, expectedId, timeoutMs, fetchImpl, verifyOriginIdentity, now, bearer }) {
  const started = now();
  if (!expectedId) {
    return _rawManifestRead({ origin, timeoutMs, fetchImpl, now, started, bearer });
  }
  if (typeof verifyOriginIdentity !== 'function') {
    return _rawManifestRead({ origin, timeoutMs, fetchImpl, now, started, bearer });
  }
  const verdict = await verifyOriginIdentity(origin, expectedId, { fetchImpl, bearer, deadlineMs: timeoutMs });
  const ms = _elapsed(now, started);
  const code = String((verdict && verdict.code) || 'probe_failed');
  if (verdict && verdict.ok === true) {
    return _outcome('ok', 200, ms, { instanceId: String(verdict.instanceId || expectedId), code });
  }
  if (code === 'origin_foreign') {
    return _outcome('mismatch', 200, ms, { instanceId: String(verdict.instanceId || ''), code });
  }
  const match = /^http_(\d{3})$/.exec(code);
  if (match) return _outcome('refused', Number(match[1]), ms, { code });
  return _outcome('unreachable', null, ms, { code });
}

// ── the attach-path probe (step b) ──────────────────────────────────────────────────────────────────

/**
 * Step (b): `GET <origin>/api/reach/attach` with the box's own pool bearer and the uplink's signed
 * peer headers (`lib/pool-uplink.js` `record.attachHeaders` + `lib/reach-dialer.js` `_attachHeaders`),
 * WITHOUT the WebSocket Upgrade and WITHOUT writing. Read-only; its status is reported, and over the
 * relay a 401 is the non-upgrade refusal (see ATTACH_NOTE), never credential evidence.
 */
async function probeAttach({ origin, timeoutMs, fetchImpl, credential, now, signOutboundPeerHeaders }) {
  if (!credential || credential.present !== true) {
    return { present: false, status: null, ms: 0, note: "no pool credential in this box's store" };
  }
  const path = _attachPath();
  const url = `${origin}${path}`;
  const selfId = _selfId();
  let headers = { authorization: `Bearer ${credential.token}` };
  if (selfId) headers['x-ctm-sync-peer'] = selfId;
  if (typeof signOutboundPeerHeaders === 'function') {
    try {
      headers = signOutboundPeerHeaders({ method: 'GET', path, headers }).headers;
    } catch {
      // expected: no member identity ⇒ present the bearer unsigned (the credential is still what is tested)
    }
  }
  const started = now();
  try {
    const response = await fetchImpl(url, { method: 'GET', redirect: 'error', signal: _deadline(timeoutMs), headers });
    const ms = _elapsed(now, started);
    const status = Number(response && response.status);
    return { present: true, status: Number.isFinite(status) ? status : null, ms, note: ATTACH_NOTE };
  } catch {
    return { present: true, status: null, ms: _elapsed(now, started), note: 'no completed exchange' };
  }
}

// ── verdict ─────────────────────────────────────────────────────────────────────────────────────────

/**
 * The verdict line and exit code. UNREACHABLE / IDENTITY_MISMATCH / REJECTED(<status>) come from the
 * manifest read (step a) — the ONE read-only authenticated route the relay admits, so its status is
 * also the credential's own status. ACCEPTED is the only exit-0 verdict.
 */
function computeVerdict(identity) {
  const outcome = identity && identity.outcome;
  if (outcome === 'unreachable') return { verdict: 'UNREACHABLE', exitCode: EXIT_NOT_ACCEPTED };
  if (outcome === 'mismatch') return { verdict: 'IDENTITY_MISMATCH', exitCode: EXIT_NOT_ACCEPTED };
  if (outcome === 'refused') return { verdict: `REJECTED(${identity.status})`, exitCode: EXIT_NOT_ACCEPTED };
  return { verdict: 'ACCEPTED', exitCode: EXIT_ACCEPTED };
}

// ── the whole probe ─────────────────────────────────────────────────────────────────────────────────

/**
 * Run both read-only steps against `options.origin`.
 *
 * @param {{origin:string, coordinatorId?:string, timeoutMs?:number}} options
 * @param {{fetchImpl?:Function, credential?:{present:boolean, token:string}, verifyOriginIdentity?:Function,
 *          signOutboundPeerHeaders?:Function, resolveCoordinatorId?:Function, now?:Function}} [deps]
 *        the injected seams; every one defaults to the production read (a test injects fetch + a
 *        credential reader, and never touches the network or a real token).
 * @returns {Promise<object>} the structured report (never throws)
 */
async function runProbe(options = {}, deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Number(options.timeoutMs)
    : DEFAULT_TIMEOUT_MS;
  const fetchImpl = typeof deps.fetchImpl === 'function'
    ? deps.fetchImpl
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  const verifyOriginIdentity = typeof deps.verifyOriginIdentity === 'function' ? deps.verifyOriginIdentity : _verifyOriginIdentity();
  const signOutboundPeerHeaders = typeof deps.signOutboundPeerHeaders === 'function' ? deps.signOutboundPeerHeaders : _signer();
  const resolveId = typeof deps.resolveCoordinatorId === 'function' ? deps.resolveCoordinatorId : resolveCoordinatorId;
  const origin = String(options.origin || '').replace(/\/+$/, '');

  const credential = deps.credential || await loadCredential();
  const expectedId = String(options.coordinatorId || '').trim() || String(resolveId() || '').trim() || '';

  let identity = _outcome('unreachable', null, 0, { code: 'no_fetch' });
  if (typeof fetchImpl === 'function') {
    identity = await probeIdentity({ origin, expectedId, timeoutMs, fetchImpl, verifyOriginIdentity, now, bearer: credential.token });
  }
  const attach = typeof fetchImpl === 'function'
    ? await probeAttach({ origin, timeoutMs, fetchImpl, credential, now, signOutboundPeerHeaders })
    : { present: !!credential.present, status: null, ms: 0, note: 'no fetch available' };

  const { verdict, exitCode } = computeVerdict(identity);
  return {
    tool: TOOL,
    origin,
    coordinatorId: expectedId,
    identity,
    // The credential line: `present|absent` from the store, and the status it earned on the manifest
    // read — the authenticated read the relay admits (lib/auth-context.js:440-448).
    credential: { present: !!credential.present, status: identity.status, note: 'status earned on the authenticated manifest read (step a)' },
    attach,
    verdict,
    exitCode,
    readOnly: true,
  };
}

// ── output ──────────────────────────────────────────────────────────────────────────────────────────

function _statusText(status) {
  return status === null || status === undefined ? '-' : String(status);
}

/** The human table: one row per step, then the verdict line. */
function formatTable(report) {
  const lines = [];
  lines.push(`${report.tool}  ${report.origin}`);
  lines.push(`  coordinator-id: ${report.coordinatorId || '(unresolved — no comparison)'}`);
  lines.push(`  identity    GET /api/instance/manifest  ${report.identity.outcome}  status=${_statusText(report.identity.status)}  ${report.identity.ms}ms  instance=${report.identity.instanceId || '-'}`);
  lines.push(`  credential  present=${report.credential.present ? 'present' : 'absent'}  status=${_statusText(report.credential.status)}`);
  lines.push(`  attach      GET /api/reach/attach  status=${_statusText(report.attach.status)}  ${report.attach.ms}ms  (${report.attach.note})`);
  lines.push(`  verdict: ${report.verdict}`);
  return lines.join('\n');
}

// ── argv ────────────────────────────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const out = { origin: '', coordinatorId: '', json: false, timeoutMs: DEFAULT_TIMEOUT_MS, allowHttpLoopback: false, help: false, error: '' };
  for (let i = 0; i < args.length; i += 1) {
    const item = String(args[i]);
    if (item === '--json') { out.json = true; continue; }
    if (item === '--help' || item === '-h') { out.help = true; continue; }
    if (item === '--allow-http-loopback') { out.allowHttpLoopback = true; continue; }
    if (item === '--origin') { out.origin = String(args[i + 1] || ''); i += 1; continue; }
    if (item.startsWith('--origin=')) { out.origin = item.slice('--origin='.length); continue; }
    if (item === '--coordinator-id') { out.coordinatorId = String(args[i + 1] || ''); i += 1; continue; }
    if (item.startsWith('--coordinator-id=')) { out.coordinatorId = item.slice('--coordinator-id='.length); continue; }
    if (item === '--timeout-ms') { out.timeoutMs = Number(args[i + 1]); i += 1; continue; }
    if (item.startsWith('--timeout-ms=')) { out.timeoutMs = Number(item.slice('--timeout-ms='.length)); continue; }
    out.error = `unknown argument: ${item}`;
  }
  if (Number.isFinite(out.timeoutMs) && out.timeoutMs > 0) out.timeoutMs = Math.floor(out.timeoutMs);
  else out.timeoutMs = DEFAULT_TIMEOUT_MS;
  return out;
}

const USAGE = 'usage: node bin/relay-origin-probe.js --origin <https origin> [--coordinator-id <instanceId>] [--json] [--timeout-ms N] [--allow-http-loopback]';

/**
 * The bin entry: parse, validate, run, print, return the exit code. Never throws.
 *
 * @param {string[]} [argv]
 * @param {object} [deps] the injected seams (see runProbe), for the test.
 */
async function main(argv = process.argv.slice(2), deps = {}) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return EXIT_ACCEPTED;
  }
  if (options.error) {
    process.stderr.write(`${TOOL}: ${options.error}\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  const checked = validateOrigin(options.origin, { allowHttpLoopback: options.allowHttpLoopback });
  if (!checked.ok) {
    process.stderr.write(`${TOOL}: ${checked.reason}\n`);
    return EXIT_USAGE;
  }
  const report = await runProbe({ origin: checked.origin, coordinatorId: options.coordinatorId, timeoutMs: options.timeoutMs }, deps);
  process.stdout.write(options.json ? `${JSON.stringify(report)}\n` : `${formatTable(report)}\n`);
  return report.exitCode;
}

if (require.main === module) {
  main().then(
    (code) => { process.exitCode = code; },
    (error) => {
      // expected: runProbe and every reader are non-throwing; this is the last-resort guard
      process.stderr.write(`${TOOL}: ${String((error && error.message) || error)}\n`);
      process.exitCode = EXIT_NOT_ACCEPTED;
    },
  );
}

module.exports = {
  TOOL,
  DEFAULT_TIMEOUT_MS,
  ATTACH_NOTE,
  EXIT_ACCEPTED,
  EXIT_NOT_ACCEPTED,
  EXIT_USAGE,
  parseArgs,
  validateOrigin,
  isLoopbackHost,
  loadCredential,
  resolveCoordinatorId,
  probeIdentity,
  probeAttach,
  computeVerdict,
  runProbe,
  formatTable,
  main,
};
