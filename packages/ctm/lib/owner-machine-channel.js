'use strict';

// The fixed
// OWNER MANAGEMENT CHANNEL to another machine.
//
// WHY IT EXISTS. A remote hub role can only be changed through a channel the OWNER really holds.
// That is this process (the target is self) and a verified `http://<name>.localhost:<port>`
// SSH/tailnet forward, whose loopback endpoint is the target's own loopback (the same shape
// lib/phone-access.js's `channelFor` resolves for phone actions). A reach link, a public origin or a
// URL the pool roster does not hold is NOT an owner channel: those callers get 403
// owner_channel_required plus the target's settings URL, never a silent success.
//
// Once the
// hand-made `*.localhost` forwards go away (LAN listener, pool uplink) a second channel
// kind carries the SAME owner actions: a direct URL that the machine's own registry row publishes
// AND that the POOL ROSTER holds. On that channel the dial PRESENTS the pool peer headers
// (buildPeerControlHeaders — the pool bearer plus `X-CTM-Sync-Peer`), which is exactly what the
// target-side rows marked `peerOwner: true` accept from a non-loopback socket. The bearer is never
// sent on the `.localhost` forward (that channel is authorized by being the target's own loopback)
// and never to a host outside the roster.
//
// The resolution is STRICT (no IO, no clock; the roster read is in-memory pool state): a URL is a
// channel only when it is plain http(s), has no userinfo, no query and no fragment, points at the
// ROOT path ('/' or ''), and its host is either exactly `<name>.localhost` (the forward) or a
// non-`.localhost` host whose row IS a pool member (the direct channel) — anything else could reach
// a different service while looking like the same machine, so it is refused rather than normalized.
//
// The transport is deliberately narrow: it accepts only the FIXED routes below (a caller cannot
// supply a path or a method), bounds the response at 1 MiB and aborts at the existing 30 s budget.
// This module deliberately does NOT modify lib/phone-access.js; phone-access keeps its own resolver.
//
// The `direct` channel is narrow about its TRANSPORT too. Because every direct call presents
// the pool bearer for EVERY owner route (the phone-auth replica pair included), plaintext is only
// allowed where the bearer is already inside the WireGuard/tailnet tunnel: the row is dialled over
// `https:`, or over `http:` to a TAILNET ADDRESS BY RANGE (lib/lan-shared.js#isTailnetHost). A public
// host, a relay origin and a `*.ts.net`/`*.local` NAME are refused `machine_insecure_owner_channel`
// before a socket exists — a name is a claim, the address range is a fact. The pre-existing RFC1918
// rule (private-LAN plaintext/`machine_plaintext_refused`, pinned private-LAN https) is unchanged and
// is applied first, so its narrow meaning stays its own.

const http = require('node:http');
// The TAILNET ADDRESS predicates, from the shared PURE leaf — never from
// lib/transport-security.js, which would pull ./plugin-ingress + packages/shared/plugin-host into the dialer's
// module graph (the closure growth lib/lan-shared.js's own header records). `isTailnetHost` is what
// makes the plaintext exemption a property of the ADDRESS rather than of a name a row can claim.
const { isTailnetHost } = require('./lan-shared');
// The peer transport — a direct channel to a PRIVATE LAN host
// is dialled with the row's pinned certificate identity (or not at all), never in plaintext with the
// pool bearer. Peer-transport is a dial-path leaf (it requires only lib/lan-listener.js), so this
// edge adds no cycle to the graph the comment below is about.
const { isPrivateLanHost, pinnedDialOptions } = require('./peer-transport');

// The ONE existing pool-peer-credential builder lives in lib/remote-machine-create.js.
// The specifier is held here as a constant and resolved at DIAL time (below), never as a literal
// `require('./remote-machine-create')`: that literal would add the static edge
// lib/owner-machine-channel.js -> lib/remote-machine-create.js and close a dependency CYCLE
// (remote-machine-create -> hosted-sync-worker -> coordinator-switch-reconciler ->
// lib/api/hub-role.js -> lib/owner-machine-channel.js), which tools/dependency-lint.js holds at 0 cycles.
// So this module never requires it: server boot (server/init/13.js) INJECTS the ONE builder through
// `configure({ buildPeerControlHeaders })`. Nothing about it is copied. Unwired, a `direct` channel
// resolves no credential and dials nothing (503 peer_credential_missing) — it never guesses.
let _injectedPeerControlHeaders = null;

/** Server boot hands this module the ONE peer-credential builder (lib/remote-machine-create.js). */
function configure(options = {}) {
  _injectedPeerControlHeaders = typeof options.buildPeerControlHeaders === 'function' ? options.buildPeerControlHeaders : null;
}

const OWNER_CHANNEL_TIMEOUT_MS = 30_000;
const OWNER_CHANNEL_MAX_BYTES = 1024 * 1024;
const OWNER_CHANNEL_ROUTES = Object.freeze({
  manifest: Object.freeze({ method: 'GET', path: '/api/sync/manifest' }),
  rolePreflight: Object.freeze({ method: 'POST', path: '/api/hub-role/preflight' }),
  roleCommit: Object.freeze({ method: 'PUT', path: '/api/hub-role' }),
  // The owner-pinned population assignment. The read is a GET and the write a PUT to ONE fixed
  // path, so the orchestrator can never turn a read into a write (or reach a path this list omits).
  populationRead: Object.freeze({ method: 'GET', path: '/api/population-assignment' }),
  populationSet: Object.freeze({ method: 'PUT', path: '/api/population-assignment' }),
  // The coordinator
  // switch's participant verbs (lib/api/coordinator-switch.js) and the two responsibility MOVES the
  // memory-home ceremony drives. Every one is an EXACT (method, path) pair — the switch step is
  // chosen by NAME, so an orchestrator can never point a switch step at a path this list omits.
  switchClaim: Object.freeze({ method: 'PUT', path: '/api/coordinator-switch/claim' }),
  switchFence: Object.freeze({ method: 'PUT', path: '/api/coordinator-switch/fence' }),
  switchCapacity: Object.freeze({ method: 'GET', path: '/api/coordinator-switch/capacity' }),
  switchRehome: Object.freeze({ method: 'POST', path: '/api/coordinator-switch/rehome' }),
  switchFacts: Object.freeze({ method: 'GET', path: '/api/coordinator-switch/facts' }),
  phoneAuthExport: Object.freeze({ method: 'GET', path: '/api/phone-auth/export' }),
  phoneAuthImport: Object.freeze({ method: 'POST', path: '/api/phone-auth/import' }),
  responsibilityMoveHome: Object.freeze({ method: 'PUT', path: '/api/machine-responsibilities/memory-home/move' }),
  responsibilityMoveUpdates: Object.freeze({ method: 'PUT', path: '/api/machine-responsibilities/fleet-updates/move' }),
  // The owner's "id A is now B" door. One EXACT (method, path) pair, so an orchestrator
  // can never point it at another path or verb.
  machineIdentitySuccessor: Object.freeze({ method: 'POST', path: '/api/machine-identity/successor' }),
  // The owner's Fix for a PEER box ("POST /api/pool/plugins/fix"). One EXACT
  // (method, path) pair — the handler supplies only `{ machineId }`, so a caller can never point it at
  // another path or turn the reconcile into a write to somewhere else.
  pluginsFix: Object.freeze({ method: 'POST', path: '/api/pool/plugins/fix' }),
});
// The one dynamic path: the operation read. The id is percent-encoded into this fixed prefix, so the
// caller still never supplies a path — and an id that is not a plain opaque token is refused.
const ROLE_OPERATION_PREFIX = '/api/hub-role/operations/';
// The SECOND dynamic path — releasing an abandoned switch claim. Same rule as the
// operation read: a fixed prefix plus ONE SAFE_ID_RE-checked id, DELETE only, so "abandon my claim"
// can never be spelled as a write to any other path or verb.
const SWITCH_CLAIM_PREFIX = '/api/coordinator-switch/claim/';
const SAFE_ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
// EXACT (method, path) pairs — never a cross product, so a caller cannot turn a read into a write.
const ALLOWED_ROUTES = Object.freeze([
  Object.freeze({ method: 'GET', path: '/api/sync/manifest' }),
  Object.freeze({ method: 'POST', path: '/api/hub-role/preflight' }),
  Object.freeze({ method: 'PUT', path: '/api/hub-role' }),
  Object.freeze({ method: 'GET', path: '/api/population-assignment' }),
  Object.freeze({ method: 'PUT', path: '/api/population-assignment' }),
  // The coordinator switch's participant verbs, mirroring OWNER_CHANNEL_ROUTES above.
  Object.freeze({ method: 'PUT', path: '/api/coordinator-switch/claim' }),
  Object.freeze({ method: 'PUT', path: '/api/coordinator-switch/fence' }),
  Object.freeze({ method: 'GET', path: '/api/coordinator-switch/capacity' }),
  Object.freeze({ method: 'POST', path: '/api/coordinator-switch/rehome' }),
  Object.freeze({ method: 'GET', path: '/api/coordinator-switch/facts' }),
  // The phone-auth replica pair, mirroring OWNER_CHANNEL_ROUTES above.
  Object.freeze({ method: 'GET', path: '/api/phone-auth/export' }),
  Object.freeze({ method: 'POST', path: '/api/phone-auth/import' }),
  Object.freeze({ method: 'PUT', path: '/api/machine-responsibilities/memory-home/move' }),
  Object.freeze({ method: 'PUT', path: '/api/machine-responsibilities/fleet-updates/move' }),
  Object.freeze({ method: 'POST', path: '/api/machine-identity/successor' }),
  // The owner's Fix for a PEER box, mirroring OWNER_CHANNEL_ROUTES above.
  Object.freeze({ method: 'POST', path: '/api/pool/plugins/fix' }),
]);
const ROLE_OPERATION_PATH_RE = /^\/api\/hub-role\/operations\/[A-Za-z0-9_.~%-]{1,300}$/;
// The claim release, percent-encoded like the operation read (so an id with `:` or `.` survives) and
// matched only for DELETE by `_resolveRoute`.
const SWITCH_CLAIM_PATH_RE = /^\/api\/coordinator-switch\/claim\/[A-Za-z0-9_.~%-]{1,300}$/;

function none(targetInstanceId, reason) {
  return { kind: 'none', targetInstanceId, reason };
}

/**
 * Is `instanceId` one of THIS machine's pool members — the roster the pool bearer may
 * be presented to? Read from the process pool singleton, whose membership is already in memory (the
 * same store lib/auth-context.js verifies a `ctmpool1_` bearer against, and the same one
 * lib/remote-machine-create.js's buildPeerControlHeaders consults), so no IO and no clock. Any
 * failure is a refusal: an unreadable roster is never evidence of membership.
 * `options.isPoolMember` is the seam for a caller (and a test) that already holds the roster.
 */
function rosterHasMember(instanceId, options = {}) {
  const id = String(instanceId || '').trim();
  if (!id) return false;
  if (typeof options.isPoolMember === 'function') {
    try {
      return options.isPoolMember(id) === true;
    } catch {
      return false; // expected: a roster that cannot answer refuses rather than admits
    }
  }
  try {
    const pool = require('./machine-pool').getMachinePool();
    return !!(pool && typeof pool.isMember === 'function' && pool.isMember(id));
  } catch {
    return false; // expected: no pool store means no member, so no credential ever leaves
  }
}

/**
 * Resolve the ONE safe owner channel to `machine`, from the registry row alone.
 * `{kind: 'self'|'forward'|'direct'|'none', targetInstanceId, host?, port?, protocol?, reason?}`.
 *
 * `forward` = the verified `<name>.localhost` ssh/tailnet forward (dials 127.0.0.1, no credential).
 * `direct`  = a non-`.localhost` row URL the pool roster holds (dials the row's own host, presents
 *             the pool peer headers). Both are ordinary registry rows; a row the roster does not
 *             hold is never a direct channel, so the bearer cannot travel to an unpaired host.
 */
function resolveOwnerMachineChannel({ machine, selfInstanceId: self, isPoolMember } = {}) {
  const row = machine && typeof machine === 'object' ? machine : null;
  const targetInstanceId = String((row && row.instanceId) || '').slice(0, 160);
  if (!row || !targetInstanceId) return none('', 'owner_channel_required');
  if (self && targetInstanceId === String(self)) return { kind: 'self', targetInstanceId };

  const url = String(row.url || '');
  if (!url) return none(targetInstanceId, 'owner_channel_required');
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return none(targetInstanceId, 'owner_channel_required'); // expected: a malformed row URL is not a channel
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return none(targetInstanceId, 'owner_channel_required');
  // A credential, a query or a fragment in a row URL means the row is not the owner's own loopback
  // forward — never normalize it into one.
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return none(targetInstanceId, 'owner_channel_required');
  if (parsed.pathname !== '/' && parsed.pathname !== '') return none(targetInstanceId, 'owner_channel_required');
  const host = parsed.hostname.toLowerCase();
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return none(targetInstanceId, 'owner_channel_required');
  // The forward keeps its exact shape: loopback dial, the row's Host header, no credential.
  if (/^[a-z0-9][a-z0-9-]*\.localhost$/.test(host)) {
    return { kind: 'forward', targetInstanceId, host: '127.0.0.1', port, hostHeader: `${host}:${port}` };
  }
  // Anything else is only a channel when the pool roster holds this machine — that membership
  // is what makes presenting the bearer legitimate. A URL outside the roster builds no channel at all.
  if (!rosterHasMember(targetInstanceId, { isPoolMember })) return none(targetInstanceId, 'owner_channel_required');
  return { kind: 'direct', targetInstanceId, protocol: parsed.protocol, host, port };
}

/** The safe, secret-free place the owner can open to configure the target by hand (the app route is
 * /index.html#machines). Anything that is not http(s) — `javascript:`, `null`, a malformed value —
 * yields no link at all rather than a misleading one. */
function safeSettingsUrl(machine) {
  const url = String((machine && machine.url) || '');
  if (!url) return '';
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return ''; // expected: an unusable row URL has no safe settings link to offer
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  if (!parsed.host) return '';
  return `${parsed.protocol}//${parsed.host}/index.html#machines`;
}

/**
 * Build one of the FIXED routes by name. `roleOperation` (GET) and the `switchClaimRelease`
 * (DELETE) take the id this box already matched; it is encoded and bounded, never interpolated raw,
 * and no other dynamic route exists. Returns `null` for an unknown name or an unsafe id (the caller
 * answers 400).
 */
function buildOwnerChannelRoute(name, params = {}) {
  const fixed = OWNER_CHANNEL_ROUTES[String(name || '')];
  if (fixed) return { method: fixed.method, path: fixed.path };
  if (String(name) === 'roleOperation') {
    const id = String((params && params.requestId) || '');
    if (!SAFE_ID_RE.test(id)) return null;
    return { method: 'GET', path: `${ROLE_OPERATION_PREFIX}${encodeURIComponent(id)}` };
  }
  if (String(name) === 'switchClaimRelease') {
    const id = String((params && params.requestId) || '');
    if (!SAFE_ID_RE.test(id)) return null;
    return { method: 'DELETE', path: `${SWITCH_CLAIM_PREFIX}${encodeURIComponent(id)}` };
  }
  return null;
}

/** A route object is accepted only when its method/path are one of the fixed shapes above. */
function _resolveRoute(route) {
  if (typeof route === 'string') return buildOwnerChannelRoute(route, {});
  if (!route || typeof route !== 'object' || typeof route.path !== 'string') return null;
  const method = String(route.method || '').toUpperCase();
  const path = String(route.path);
  const fixed = ALLOWED_ROUTES.find((candidate) => candidate.method === method && candidate.path === path);
  if (fixed) return { method: fixed.method, path: fixed.path };
  // The two dynamic shapes are method-BOUND: a GET of a switch-claim release path (or a DELETE of an
  // operation read) is not "the same route with another verb" — it is no route at all.
  if (method === 'GET' && ROLE_OPERATION_PATH_RE.test(path)) return { method: 'GET', path };
  if (method === 'DELETE' && SWITCH_CLAIM_PATH_RE.test(path)) return { method: 'DELETE', path };
  return null;
}

/**
 * The peers headers for a `direct` channel — the pool bearer plus `X-CTM-Sync-Peer`,
 * built by the ONE existing builder (lib/remote-machine-create.js `buildPeerControlHeaders`) so this
 * module can never disagree with every other peer dial about which credential is used for a machine.
 * `deps.buildPeerControlHeaders` / `deps.env` are the injection seams tests already use elsewhere.
 * A `null`/empty answer means no credential could be resolved: the caller dials nothing.
 */
function _peerControlHeadersFor(channel, deps, route, body) {
  const build = typeof deps.buildPeerControlHeaders === 'function'
    ? deps.buildPeerControlHeaders
    : _injectedPeerControlHeaders;
  if (typeof build !== 'function') return null; // unwired: no credential, so nothing is dialled
  let headers = null;
  try {
    // Pass the EXACT request so the builder adds the Ed25519
    // signature headers (`content-digest`/`signature-input`/`signature`). They are additive — a box
    // that predates this change ignores them — so a new owner-channel caller is signed while old boxes keep
    // answering on the pool bearer alone.
    headers = build(deps.env || process.env, {
      instanceId: String(channel.targetInstanceId || ''),
      method: route && route.method,
      path: route && route.path,
      body,
    });
  } catch {
    return null; // expected: a builder that cannot resolve a credential dials nothing at all
  }
  return headers && Object.keys(headers).length ? headers : null;
}

/**
 * One bounded request over an already-resolved channel.
 *   `forward` — never sends a credential: it is authorized by being the owner's own loopback channel
 *               on the target, not by a token.
 *   `direct`  — presents the pool peer headers and dials the row's own host/port.
 */
function ownerChannelRequest(channel, route, body, deps = {}) {
  const resolved = _resolveRoute(route);
  if (!resolved) return Promise.resolve({ ok: false, status: 400, code: 'owner_channel_route_invalid' });
  const direct = !!(channel && channel.kind === 'direct');
  if (!channel || (channel.kind !== 'forward' && !direct)) {
    return Promise.resolve({ ok: false, status: 403, code: 'owner_channel_required' });
  }
  // The EXACT bytes this request will carry — computed here so the signature's `content-digest`
  // binds to them (the same bytes are written below, never re-serialised).
  const payload = body === undefined || body === null ? null : JSON.stringify(body);
  const peerHeaders = direct ? _peerControlHeadersFor(channel, deps, resolved, payload === null ? '' : payload) : null;
  if (direct && !peerHeaders) return Promise.resolve({ ok: false, status: 503, code: 'peer_credential_missing' });
  // A direct channel whose row URL is a PRIVATE LAN address is
  // dialled against the row's published pin (`deps.row` / `deps.machine`) — or not at all. The
  // plaintext form carries the pool bearer by construction, so it is refused before a socket exists.
  // Every other channel (the `<name>.localhost` forward, a tailnet/public row) gets NO option here.
  let pinOptions = {};
  if (direct && isPrivateLanHost(channel.host)) {
    if (channel.protocol !== 'https:') return Promise.resolve({ ok: false, status: 503, code: 'machine_plaintext_refused' });
    try {
      pinOptions = pinnedDialOptions(`https://${channel.host}:${channel.port}`, deps.row || deps.machine || null);
    } catch (error) {
      return Promise.resolve({ ok: false, status: 503, code: (error && error.code) || 'machine_tls_pin_missing' });
    }
  }
  // The WHOLE-CHANNEL plaintext rule. A `direct` dial may run in the clear ONLY when the pool
  // bearer rides a WireGuard/tailnet link — i.e. the host is a tailnet ADDRESS BY RANGE
  // (lib/lan-shared.js#isTailnetHost: 100.64.0.0/10, fd7a:115c:a1e0::/48). Everything else is refused
  // here, before a request object exists, so not one byte carrying the bearer is written: a public
  // host, a relay origin, and a `*.ts.net`/`*.local` NAME — a label any row can claim is not evidence,
  // only the address is. `https:` is untouched (pinned LAN, tailnet, public and relay https as today)
  // and the `.localhost` forward above carries no credential at all. The RFC1918 rule is checked
  // FIRST, so it keeps its narrow meaning: a private-LAN plaintext row is still `machine_plaintext_refused`.
  if (direct && channel.protocol !== 'https:' && !isTailnetHost(channel.host)) {
    return Promise.resolve({ ok: false, status: 503, code: 'machine_insecure_owner_channel' });
  }
  const timeoutMs = Number(deps.timeoutMs) > 0 ? Number(deps.timeoutMs) : OWNER_CHANNEL_TIMEOUT_MS;
  const request = typeof deps.httpRequest === 'function'
    ? deps.httpRequest
    : (direct && channel.protocol === 'https:' ? require('node:https').request : http.request);

  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let req;
    try {
      req = request({
        // The forward always dials the target's own loopback; the direct channel dials the row's host.
        host: direct ? channel.host : '127.0.0.1',
        port: channel.port,
        method: resolved.method,
        path: resolved.path,
        headers: {
          // The direct channel lets Node derive Host from the URL it dials; the forward spells it.
          ...(direct ? peerHeaders : { host: channel.hostHeader || `127.0.0.1:${channel.port}` }),
          ...(payload === null ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }),
        },
        signal: AbortSignal.timeout(timeoutMs),
        ...pinOptions,
      }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          if (settled) return; // a chunk after the limit/abort is never buffered
          size += chunk.length;
          if (size > OWNER_CHANNEL_MAX_BYTES) {
            req.destroy();
            done({ ok: false, status: 502, code: 'owner_channel_response_too_large' });
            return;
          }
          chunks.push(chunk);
        });
        res.on('aborted', () => {
          req.destroy();
          done({ ok: false, status: 502, code: 'owner_channel_failed' });
        });
        res.on('close', () => {
          // A response that closed without completing never produced a body: failure, not an empty 200.
          if (!res.complete) done({ ok: false, status: 502, code: 'owner_channel_failed' });
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { json = null; } // expected: a non-JSON body is reported as such
          done({ ok: res.statusCode >= 200 && res.statusCode < 300, status: Number(res.statusCode) || 502, json, text });
        });
        res.on('error', () => done({ ok: false, status: 502, code: 'owner_channel_failed' }));
      });
    } catch {
      done({ ok: false, status: 503, code: 'machine_unreachable' });
      return;
    }
    req.on('error', () => done({ ok: false, status: 503, code: 'machine_unreachable' }));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

module.exports = {
  configure,
  resolveOwnerMachineChannel,
  ownerChannelRequest,
  safeSettingsUrl,
  buildOwnerChannelRoute,
  ALLOWED_ROUTES,
  OWNER_CHANNEL_ROUTES,
  OWNER_CHANNEL_TIMEOUT_MS,
  OWNER_CHANNEL_MAX_BYTES,
};
