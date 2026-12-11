'use strict';

// The B side ("the reached machine") of a reverse reach link.
//
//   What B is        The HTTP/2 CLIENT of one h2c session that rides inside a WebSocket H dialed TO
//                    B. B opens no outbound connection for reach; it accepts one and answers it.
//   The attach token `ctmattach1_<linkId>.<secret>` — minted HERE, returned exactly once, stored only
//                    as sha256(secret) hex. The upgrade must carry it or the socket is destroyed
//                    BEFORE the upgrade: an impostor dialing /api/reach/attach would otherwise receive
//                    the phone's prompts and keystrokes.
//   At rest          <dataDir>/reach/links.json (dir 0700, file 0600, atomic write). Unlike the H-side
//                    grant file this one ALSO holds the grant token in plaintext: B has to present it
//                    when it dials H through the egress port, and a token B can only use by
//                    reading it back is not hashable here. The PUBLIC projection (`list()`) never
//                    carries it.
//   Egress           one 127.0.0.1 TCP listener per link. Its port is persisted and reused
//                    after a restart; EADDRINUSE falls back to an ephemeral port and persists that.
//                    Every accepted socket opens one HTTP/2 `CONNECT` stream and is piped to it — one
//                    TCP connection is one CONNECT stream ("no custom framing").
//
// Leaf module: node built-ins plus `ws` (the same dependency lib/relay-client.js already uses). It
// must never require anything under `ctm-relay/` or `lib/relay-*`.
//
// Everything is injectable (dataDir, now, randomBytes, atomicWrite, readFile, http2, net, wss) so a
// unit test never touches the real data dir, the real clock or a real port.

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { createWebSocketStream, WebSocketServer } = require('ws');
const { atomicWriteFileSync } = require('../atomic-write');
const { getDataDir } = require('./data-dir');
// The TEST-HERMETICITY refusal itself lives in ONE shared module so
// the reach link and reach grant stores cannot drift; see lib/reach-test-dir-guard.js. The code is
// re-exported below, unchanged, for callers that compare `error.code`.
const { TEST_DATA_DIR_REFUSED, refusalFor } = require('./reach-test-dir-guard');

const ATTACH_PREFIX = 'ctmattach1_';
// The ONE
// placeholder-instance-id literal, and its home is this leaf module because BOTH sites already
// load it — the registry read (lib/machine-registry-reach.js `appendLinkOnlyMachines`) and this
// module's own boot sweep (`forgetPlaceholderLinks`). It used to sit in lib/api/reach.js, but that
// module pulls in the api router and the grant store, so the registry read reusing it from there
// closed a dependency cycle (tools/dependency-lint.js). lib/api/reach.js now imports it from here and
// re-exports the same name, so no consumer changes.
//
// A POOL record whose
// grantor is the env-derived FALLBACK instance id is a placeholder, never a real member — the same
// shape lib/api/reach.js `FALLBACK_INSTANCE_ID_RE` (:601) refuses to FILE a pool link under.
// That refusal stopped new ones being created; nothing removed the ones already on disk, so they are dropped
// at load.
//
// The pattern is spelled HERE rather than imported: this module is a leaf (its header: node built-ins
// plus `ws`) and it sits inside the DB module's import closure, so requiring lib/api/reach.js from
// here would close a cycle. The two spellings must stay identical.
//
// The shape is lib/instance-manifest.js `resolveInstanceId`: when neither `CTM_INSTANCE_ID`/
// `CTM_INSTANCE_TAG` nor `$HOSTNAME` is set (a service manager sets neither), the id is
// ``ctm-${'unknown-host'}-${port}`` — hence `ctm-unknown-host-3456`. The check is deliberately
// NARROW: it names the fallback only, never a real member id this hub happens to hold no registry row
// for yet (the designed path-M join and the pool uplink legitimately arrive before the row exists).
const FALLBACK_INSTANCE_ID_RE = /^ctm-unknown-host-\d+$/;
// RFC 4648 base32 alphabet, lowercased — the same shape lib/reach-grants.js gives a grant id.
const LINK_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const LINK_ID_LENGTH = 12;
const SECRET_BYTES = 32;
// The one path the upgrade listener hands to this module (server.js `_handleWebSocketUpgrade`).
const ATTACH_PATH = '/api/reach/attach';
// The HTTP/2 `:authority` B dials H with. It names nothing real (`http2.connect` is given a
// `createConnection`), exactly as the observed probe does.
const REACH_AUTHORITY = 'reach.invalid:80';
const REACH_ORIGIN = 'http://reach.invalid';
const REACH_DIR_NAME = 'reach';
const LINKS_FILE_NAME = 'links.json';
// The two link kinds. An absent kind on a stored row means KIND_GRANT.
const KIND_GRANT = 'grant';
const KIND_POOL = 'pool';

// The ROUTE-CHANGE listeners.
//
// This store is the one place that knows a machine's route just went live (an attach published an
// egress) or just died (a detach unpublished it). The hub's dialer (lib/remote-machine-link.js) is
// the one place that must react — an in-flight dial at a stale address is abandoned the moment the
// live route is known. Until now the store was polled (`live(id)`), so nothing could react inside the
// dial.
//
// Module-level (not per-store) on purpose: the listener set is process-lifetime state, exactly like
// the singleton store it serves, and one process has one dialer to re-aim.
const _routeListeners = new Set();

/**
 * Subscribe to route changes. Returns the unsubscribe function.
 *
 * The payload is `{instanceId, kind, live, egressUrl}`: `instanceId` is the link record's
 * `grantorInstanceId` — the id `live(id)` keys on — `kind` is the link kind (`'grant'` when the row
 * carries none), `live` says whether the route just went up or down, and `egressUrl` is the loopback
 * url while it is up (`''` when it went down). A non-function is ignored (no throw from a boot path
 * that passes a missing hook).
 */
function onRouteChange(listener) {
  if (typeof listener !== 'function') return () => {};
  _routeListeners.add(listener);
  return () => { _routeListeners.delete(listener); };
}

/**
 * Tell every listener, via `queueMicrotask` so a listener NEVER runs inside attach/detach
 * (it dials, terminates sockets and re-reads the registry — none of that belongs on the attach path),
 * and each in its OWN try/catch so one faulty listener cannot stop the others or the attach.
 */
function _emitRouteChange(event, log) {
  queueMicrotask(() => {
    for (const listener of [..._routeListeners]) {
      try {
        listener(event);
      } catch (error) {
        // REPORT, never rethrow: the attach/detach that published this route has already succeeded,
        // and a listener fault is a degraded re-aim, not a failed link.
        const line = `[reach] route-change listener failed: ${error && error.message}`;
        try {
          if (typeof log === 'function') log(line);
          else console.warn(line);
        } catch { /* expected: the log itself may be the thing that is gone */ }
      }
    }
  });
}

/**
 * Is `id` an env-derived fallback instance id (`ctm-unknown-host-<port>`, lib/instance-manifest.js
 * `resolveInstanceId`)? The SINGLE predicate for "this id names no real machine" — this store's load
 * drop and the machine-registry row drop both read it, so the two can never drift.
 *
 * Leading/trailing whitespace is trimmed first, so a stored id that was padded is still recognised.
 *
 * @param {unknown} id
 * @returns {boolean}
 */
function isPlaceholderInstanceId(id) {
  return FALLBACK_INSTANCE_ID_RE.test(String(id == null ? '' : id).trim());
}

function _sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

// The TEST-HERMETICITY
// refusal. `tests/reach-link-name-refresh.test.js`'s `liveLink('g1', 'Local CTM')` fixture writes
// through the process SINGLETON store, whose data dir is resolved LAZILY (`_dir()` — an explicit
// `dataDir` wins, else `CTM_DATA_DIR`, else `MEMDA_DATA_DIR`, else the user's real data home). A
// write that is still queued when a test's `after()` restores/removes `CTM_DATA_DIR` therefore
// re-resolves onto the REAL data home, and the fixture's `g1` link lands in the owner's live
// `reach/links.json` instead.
//
// In a test process (`NODE_TEST_CONTEXT`, stamped by node's own `--test` runner into every test
// child) a store may only persist UNDER `os.tmpdir()`. Anything else throws `test_data_dir_refused`
// at the call — loud, so the offending fixture is named — instead of writing into live state.
//
// The detector (`isTestProcess`, both signals) and the refusal (`refusalFor`) are required at the top
// of this file from lib/reach-test-dir-guard.js — ONE copy shared with lib/reach-grants.js.

/** 12 lowercase base32 chars from `randomBytes` — the public link id. */
function _mintLinkId(randomBytes) {
  const bytes = randomBytes(LINK_ID_LENGTH);
  let out = '';
  for (let i = 0; i < LINK_ID_LENGTH; i += 1) out += LINK_ID_ALPHABET[bytes[i] % LINK_ID_ALPHABET.length];
  return out;
}

/** The `Bearer <token>` (or bare `<token>`) half of an Authorization header, or ''. */
function bearerToken(authorizationHeader) {
  const raw = String(authorizationHeader == null ? '' : authorizationHeader).trim();
  const match = raw.match(/^bearer\s+(\S+)$/i);
  return match ? match[1] : raw;
}

/** The public half of an attach token, or '' when the shape is not an attach token. */
function linkIdOf(token) {
  const raw = String(token == null ? '' : token);
  if (!raw.startsWith(ATTACH_PREFIX)) return '';
  const rest = raw.slice(ATTACH_PREFIX.length);
  const dot = rest.indexOf('.');
  if (dot <= 0) return '';
  return rest.slice(0, dot);
}

/** The secret half of an attach token, or '' when the shape is not an attach token. */
function _secretOf(token) {
  const raw = String(token == null ? '' : token);
  if (!raw.startsWith(ATTACH_PREFIX)) return '';
  const rest = raw.slice(ATTACH_PREFIX.length);
  const dot = rest.indexOf('.');
  if (dot <= 0) return '';
  return rest.slice(dot + 1);
}

/**
 * The two link kinds.
 *
 *   'grant' — the reach link: a per-link `ctmattach1_` attach secret handed to H, and the
 *             session plane only.
 *   'pool'  — the pool uplink: the away member attaches with the POOL credential
 *             (`ctmpool1_…`), so the row carries no per-link secret of its own, and the link carries
 *             the full machine plane.
 *
 * An ABSENT kind is 'grant' (every links.json written before the kind field existed keeps its meaning), and a
 * `kind: 'pool'` row is also recognised from its grant token when the caller passes none — the
 * handover stores the credential it was handed, so the kind is derivable from the row itself.
 */
function linkKind(raw, grantToken = '') {
  const declared = String(raw == null ? '' : raw).trim().toLowerCase();
  if (declared === KIND_POOL || declared === KIND_GRANT) return declared;
  return _isPoolToken(grantToken) ? KIND_POOL : KIND_GRANT;
}

/** Is this credential a POOL bearer (`ctmpool1_…`, lib/machine-pool.js)? */
function _isPoolToken(token) {
  try {
    return String(token == null ? '' : token).startsWith(require('./machine-pool').TOKEN_PREFIX);
  } catch {
    return false; // expected: no pool module in this process ⇒ no pool credential
  }
}

function _normalizeRecord(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const linkId = String(source.linkId || '');
  if (!linkId) return null;
  const port = Number(source.egressPort);
  return {
    linkId,
    kind: linkKind(source.kind, source.grantToken),
    grantorInstanceId: String(source.grantorInstanceId || ''),
    grantorName: String(source.grantorName || ''),
    attachHash: String(source.attachHash || ''),
    grantToken: String(source.grantToken || ''),
    egressPort: Number.isInteger(port) && port > 0 ? port : null,
    createdAt: Number(source.createdAt) || 0,
    lastAttachedAt: source.lastAttachedAt === null || source.lastAttachedAt === undefined
      ? null
      : Number(source.lastAttachedAt) || 0,
  };
}

/**
 * Is this stored record the placeholder — a link filed under an env-derived fallback
 * instance id? Any KIND goes (see the FALLBACK_INSTANCE_ID_RE comment above), and a row under a real
 * member id is always kept: the pool uplink legitimately arrives before this hub holds a registry row
 * for the member, so a known-row check would break the designed path.
 *
 * The record shape (`_normalizeRecord` above) carries exactly ONE instance identity — `grantorInstanceId`
 * — so that is the field the test reads. There is no grantee/peer field on this store's rows; the
 * grantee of a session-plane grant lives in lib/reach-grants.js (`peerInstanceId`), which this leaf
 * must not reach into.
 *
 * @param {{kind?: string, grantorInstanceId?: string}} link
 * @returns {boolean}
 */
function _isPlaceholderLink(link) {
  return !!link && isPlaceholderInstanceId(link.grantorInstanceId);
}

/**
 * Finish the carrier WebSocket of a detached link — the fourth leg of a teardown.
 * Detaching only the h2 session and the listener left H's socket up and pinging, so a
 * box-side link death would never be noticed on the hub.
 *
 * `'terminate'` (the default) destroys the socket now. That is the right answer whenever the link is
 * REPLACED or explicitly stopped: there is nothing left to read from that carrier, and waiting for a
 * closing handshake would leave the socket (and H's ping timer) alive.
 *
 * `'graceful'` asks the carrier to close instead, and it is what a teardown started on the SESSION
 * leg needs. lib/reach-dialer.js `close()` tears the h2 session down FIRST and writes the
 * WebSocket close frame — which CARRIES the code (4403 = H revoked, the "B refused this attach
 * token" signal) — SECOND, in the same tick. So the h2 session's `'close'`/`'goaway'` reaches B one
 * frame BEFORE the code it is paired with, and destroying the socket from here would discard that
 * frame unparsed: B would report 1006, never run `forget()`, and keep the revoked link and its grant
 * token (tests-integration/reverse-reach-link.test.js). A close frame from B is still a
 * teardown: H's own `'close'` handler owns the rest of it.
 *
 * @param {{ws: object|null}} state the live-attach state being detached
 * @param {'terminate'|'graceful'} [mode]
 */
function _finishCarrier(state, mode) {
  const ws = state.ws;
  state.ws = null;
  if (!ws) return;
  try {
    if (mode === 'graceful' && typeof ws.close === 'function') {
      ws.close(1001, 'reach_detached');
      return;
    }
    if (typeof ws.terminate === 'function') ws.terminate();
    else if (typeof ws.close === 'function') ws.close(1001, 'reach_detached');
  } catch { /* expected: the socket may already be gone */ }
}

/**
 * Install the carrier's liveness handlers — both legs (the h2 session and H's WebSocket) report
 * to `onGone`; the session leg asks for a `'graceful'` finish (`_finishCarrier`). A 4403 ws close
 * (H revoked, or the grant expired) also calls `onRevoked`, which deletes the stored link and its grant
 * token; any other close is a transient teardown (the record stays, H re-dials). Unhandled 'error's
 * would take the host down, so both are consumed here.
 *
 * @param {{ws: object|null}} state
 * @param {object} session
 * @param {(carrier?: 'terminate'|'graceful') => void} onGone
 * @param {() => void} onRevoked
 */
function _watchCarrier(state, session, onGone, onRevoked) {
  session.on('error', () => { /* expected: transport teardown */ });
  session.on('goaway', () => onGone('graceful'));
  session.on('close', () => onGone('graceful'));
  if (!state.ws) return;
  state.ws.on('error', () => { /* expected: transport teardown */ });
  state.ws.on('close', (code) => {
    onGone();
    if (Number(code) === 4403) onRevoked();
  });
}

/**
 * One link store over one data dir.
 *
 * @param {{dataDir?: string, now?: () => number, randomBytes?: (n: number) => Buffer,
 *          atomicWrite?: (file: string, data: string, options?: object) => void,
 *          readFile?: (file: string) => Promise<string>, http2?: object, net?: object,
 *          wss?: object, log?: (message: string) => void}} [deps]
 */
function createLinkStore(deps = {}) {
  const fixedDataDir = deps.dataDir ? String(deps.dataDir) : '';
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const randomBytes = typeof deps.randomBytes === 'function' ? deps.randomBytes : (n) => crypto.randomBytes(n);
  const atomicWrite = typeof deps.atomicWrite === 'function' ? deps.atomicWrite : atomicWriteFileSync;
  const readFile = typeof deps.readFile === 'function' ? deps.readFile : (file) => fs.promises.readFile(file, 'utf8');
  const log = typeof deps.log === 'function' ? deps.log : (message) => console.warn(message);
  const http2 = deps.http2 || require('node:http2');
  const netMod = deps.net || net;

  // Records are the in-memory authority; the file is a durable mirror (the lib/reach-grants.js
  // contract). `liveAttach` is RAM-only by construction: a link is attached or it is not.
  let links = [];
  let byId = new Map();
  const liveAttach = new Map();
  let queue = Promise.resolve();
  let lastWriteError = null;

  function _now() {
    return Number(now()) || 0;
  }

  // Resolved lazily like lib/reach-grants.js's _dir(): an explicit dataDir wins, and a caller that
  // sets CTM_DATA_DIR before the first call gets that dir.
  function _dir() {
    return path.join(fixedDataDir || getDataDir(), REACH_DIR_NAME);
  }

  function _file() {
    return path.join(_dir(), LINKS_FILE_NAME);
  }

  function _serialize() {
    return `${JSON.stringify({ v: 1, links }, null, 2)}\n`;
  }

  async function _writeNow() {
    _assertPersistAllowed();
    await fs.promises.mkdir(_dir(), { recursive: true, mode: 0o700 });
    atomicWrite(_file(), _serialize(), { mode: 0o600 });
  }

  /**
   * The one place a write is permitted. Throws (never calls back) so the CALLER of create()/
   * setGrantorName()/forget()/attach() sees the refusal at its own stack when a test process points
   * the store outside os.tmpdir().
   */
  function _assertPersistAllowed() {
    const refusal = refusalFor(_dir());
    if (refusal) throw refusal;
  }

  /**
   * Queue one durable write. Never rejects — a failure is recorded on lastWriteError().
   *
   * The guard runs HERE (synchronously, so a leaked fixture throws at create()) and again inside
   * `_writeNow()` (so a write queued BEFORE the data dir moved is refused too, instead of landing in
   * the real data home after `after()` restored `CTM_DATA_DIR`).
   */
  function _enqueueWrite() {
    _assertPersistAllowed();
    const next = queue.then(() => _writeNow());
    queue = next.then(
      () => { lastWriteError = null; },
      (error) => { lastWriteError = error; },
    );
    return queue;
  }

  /**
   * Boot read. A missing/garbled file means "this machine has no link" — never a boot failure.
   *
   * A stored record filed under the env-derived fallback instance id — whatever its kind
   * (`pool` or `grant`) — is dropped here and the drop is PERSISTED through the store's one write path
   * (`_enqueueWrite`), so the stale row stops coming back on every restart and the page
   * stops drawing the duplicate row. One log line names what went. Every other record is kept exactly
   * as it was read.
   */
  async function load() {
    let raw = '';
    try {
      raw = await readFile(_file());
    } catch {
      // expected: no links file yet (a machine nothing reaches) — the normal first state
      links = [];
      byId = new Map();
      return;
    }
    let parsed = null;
    try {
      parsed = JSON.parse(String(raw || ''));
    } catch {
      parsed = null; // expected: a garbled file is treated as "no links", never a boot failure
    }
    const rows = parsed && Array.isArray(parsed.links) ? parsed.links : [];
    const normalized = rows.map(_normalizeRecord).filter(Boolean);
    const placeholders = normalized.filter(_isPlaceholderLink);
    links = normalized.filter((link) => !_isPlaceholderLink(link));
    byId = new Map(links.map((link) => [link.linkId, link]));
    if (!placeholders.length) return;
    try {
      await _enqueueWrite();
    } catch (error) {
      // The hermeticity refusal (or a failed write) leaves the in-memory drop standing: a
      // placeholder must never be served again, and the write error is reported the same way every
      // other failed write in this store is.
      lastWriteError = error;
    }
    // Exactly one line, whatever the count: the placeholder's own grantor id is not a secret (it is
    // the id every peer already saw), and it is the only thing that makes this row recognisable.
    log(`[reach-links] dropped ${placeholders.length} placeholder reach link(s) (grantor ${placeholders
      .map((link) => link.grantorInstanceId).join(', ')}): the ctm-unknown-host fallback id is never a real machine`);
  }

  function _secretMatches(link, secret) {
    if (!secret) return false;
    const expected = Buffer.from(String(link.attachHash || ''), 'hex');
    const actual = Buffer.from(_sha256Hex(secret), 'hex');
    if (!expected.length || expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  }

  /**
   * Create (or replace) the link for one grantor. Synchronous, like the grant store's mint();
   * a second call for the same grantor forgets the first link and its live attach.
   */
  function create({ grantorInstanceId, grantorName = '', grantToken = '', kind = '' } = {}) {
    const grantor = String(grantorInstanceId || '').trim();
    if (!grantor) throw new TypeError('reach-links: create requires grantorInstanceId');
    for (const existing of links.filter((link) => link.grantorInstanceId === grantor)) forget(existing.linkId);
    const linkId = _mintLinkId(randomBytes);
    const secret = Buffer.from(randomBytes(SECRET_BYTES)).toString('base64url');
    const record = {
      linkId,
      // The kind comes from the caller, or from the credential it was handed (a `ctmpool1_`
      // grant token means the uplink), and defaults to 'grant'.
      kind: linkKind(kind, grantToken),
      grantorInstanceId: grantor,
      grantorName: String(grantorName || '').slice(0, 80),
      attachHash: _sha256Hex(secret),
      grantToken: String(grantToken || ''),
      egressPort: null,
      createdAt: _now(),
      lastAttachedAt: null,
    };
    links = [...links, record];
    byId.set(linkId, record);
    _enqueueWrite();
    return { linkId, attachToken: `${ATTACH_PREFIX}${linkId}.${secret}` };
  }

  /**
   * Remember the name the peer last
   * ADVERTISED. The name is minted once at link creation (create()) and would otherwise be frozen for
   * the life of the link — the Syncthing advertised-device-name bug class. Every record for this
   * grantor is updated, then persisted through the store's ONE write path (_enqueueWrite).
   *
   * An `''` id or an `''` name is a no-op false (never a blank name over a good one); nothing changed
   * ⇒ no write at all, so a steady-state sweep tick is I/O-free.
   *
   * @returns {boolean} true iff at least one record changed.
   */
  function setGrantorName(grantorInstanceId, name) {
    const id = String(grantorInstanceId == null ? '' : grantorInstanceId).trim();
    const clean = String(name == null ? '' : name).trim().slice(0, 80); // the same cap create() uses
    if (!id || !clean) return false;
    let changed = false;
    // Records are the in-memory authority and `byId` holds the SAME objects, so the rename is
    // visible to list()/get()/live() before the write lands.
    for (const link of links) {
      if (link.grantorInstanceId !== id || link.grantorName === clean) continue;
      link.grantorName = clean;
      changed = true;
    }
    if (!changed) return false;
    _enqueueWrite();
    return true;
  }

  /**
   * Resolve a POOL-uplink attach. The uplink presents the pool credential rather than a
   * per-link `ctmattach1_` secret, so possession is checked by the SAME `resolveSyncPeerToken` the
   * sync wall uses (lib/auth-context.js), and the link is the `pool` row whose grantor is the peer
   * the credential names (the `X-CTM-Sync-Peer` header). A member with no pool row here is refused —
   * a `pool` attach can never create a link.
   *
   * The verifier is INJECTED at server boot (`configurePoolTokenVerifier`, server/init/13.js), never
   * required here: lib/auth-context.js is not a leaf, and this store sits inside the DB module's
   * import closure. Unwired, a pool attach resolves no credential and is refused.
   */
  function _verifyPoolAttach(token, req) {
    if (typeof _poolTokenVerifier !== 'function') return null;
    let principal = null;
    try {
      // `{ attach: true }` is the exemption (lib/auth-context.js resolveSyncPeerToken): this IS
      // the pool-uplink attach, the designed relay carrier, not a plain HTTP peer call. The third
      // argument is left undefined so the verifier's own default env (process.env) applies.
      principal = _poolTokenVerifier(token, req, undefined, { attach: true });
    } catch {
      return null; // expected: a verifier that throws is "no credential", never a throw
    }
    if (!principal || principal.authenticated !== true) return null;
    // A PROVEN id (the signature's keyid) is the identity the row is looked up by — the header the
    // caller sent is never trusted. The relay strips `x-ctm-*` but NOT `Signature`/`Signature-Input`,
    // so a signed attach that arrives over the relay is still proven here.
    const peerId = String(principal.peerInstanceId || '').trim();
    const rows = links.filter((link) => link.kind === 'pool');
    if (peerId) return rows.find((link) => link.grantorInstanceId === peerId) || null;
    // No PROVEN id: the caller proved nothing (an unsigned attach, or the mixed-version bridge). An
    // unproven caller that still CLAIMS a peer (`claimedInstanceId`, the raw `x-ctm-sync-peer` header)
    // must NOT be handed another peer's row — admit it only when the claim names the one pool row that
    // exists. A caller that claims nothing at all is unambiguous only when a single pool row exists;
    // two would be a coin toss, so refuse.
    const claimed = String(principal.claimedInstanceId || '').trim();
    if (claimed) return rows.length === 1 && rows[0].grantorInstanceId === claimed ? rows[0] : null;
    return rows.length === 1 ? rows[0] : null;
  }

  /**
   * Synchronous verification of an Authorization header over in-memory state. Returns the
   * internal record (with attachHash/grantToken) or null. Comparison is timingSafeEqual over
   * equal-length hex buffers; a shape mismatch is refused before the compare.
   *
   * A `ctmpool1_…` bearer takes the pool-uplink path above instead; every other credential
   * keeps the reach attach-secret path exactly as it was.
   */
  function verifyAttach(authorizationHeader, req = null) {
    const token = bearerToken(authorizationHeader);
    if (_isPoolToken(token)) return _verifyPoolAttach(token, req);
    const linkId = linkIdOf(token);
    if (!linkId) return null;
    const record = byId.get(linkId);
    if (!record) return null;
    if (!_secretMatches(record, _secretOf(token))) return null;
    return record;
  }

  function _listenOnce(server, port) {
    return new Promise((resolve, reject) => {
      const onError = (error) => {
        server.removeListener('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    });
  }

  /** Reuse the persisted port; on EADDRINUSE bind 0 and let the caller persist the new one. */
  async function _bindEgress(server, preferredPort) {
    if (Number.isInteger(preferredPort) && preferredPort > 0) {
      try {
        await _listenOnce(server, preferredPort);
        return preferredPort;
      } catch (error) {
        if (!error || error.code !== 'EADDRINUSE') throw error;
      }
    }
    await _listenOnce(server, 0);
    return server.address().port;
  }

  /**
   * Close the egress listener, destroy its sockets, destroy the h2 session AND finish the
   * attach WebSocket that carried it (`_finishCarrier`) — `opts.carrier` says how.
   *
   * Re-entrancy: the ws `'close'` handler itself calls detach, and `liveAttach` is deleted BEFORE the
   * carrier is finished below, so a ws-initiated close finds no state and returns (no 2nd teardown).
   *
   * @param {string} linkId
   * @param {{carrier?: 'terminate'|'graceful'}} [opts]
   */
  function detach(linkId, opts = {}) {
    const key = String(linkId || '');
    const state = liveAttach.get(key);
    if (!state) return false;
    liveAttach.delete(key);
    // The route is gone — tell the listeners AFTER the delete, so a listener
    // that re-reads `live(id)` sees the unpublish. Nothing to re-aim for a link that was never
    // published: that path returns before `liveAttach.set` and never reaches here.
    const record = byId.get(key);
    _emitRouteChange({ instanceId: record ? record.grantorInstanceId : '', kind: (record && record.kind) || KIND_GRANT, live: false, egressUrl: '' }, log);
    state.closed = true;
    for (const sock of state.sockets) { try { sock.destroy(); } catch { /* expected: already gone */ } }
    state.sockets.clear();
    if (state.egressServer) { try { state.egressServer.close(); } catch { /* expected: not listening */ } }
    try {
      if (state.session && !state.session.destroyed) state.session.destroy();
    } catch { /* expected: the session died with the WebSocket */ }
    _finishCarrier(state, opts.carrier);
    return true;
  }

  /**
   * Forget the link — close the live attach, drop the record and persist. Called by the
   * 4403 handler (H revoked) and by DELETE /api/reach/links/:id.
   */
  function forget(linkId) {
    const key = String(linkId || '');
    detach(key);
    const had = byId.has(key);
    if (had) {
      links = links.filter((link) => link.linkId !== key);
      byId.delete(key);
      _enqueueWrite();
    }
    return had;
  }

  /**
   * Run the h2c session for one attach over `duplex` (already wrapped at WebSocket
   * construction — pitfall A) and bind the link's egress listener.
   *
   * Liveness handlers (`_watchCarrier`) go in BEFORE the egress bind is awaited and the state is
   * published only after it — a carrier that dies during the bind leaves no live entry or listener.
   * @param {object} link    the record returned by verifyAttach
   * @param {import('node:stream').Duplex} duplex
   * @param {object} [ws]    the WebSocket, so its close code can be observed (4403 ⇒ forget) and so
   *                          detach() can terminate it (the link dies with its carrier)
   * @returns {Promise<{egressUrl: string}>} `''` when the carrier died during the bind (nothing published)
   */
  async function attach(link, duplex, ws = null) {
    detach(link.linkId); // a second attach for the same link REPLACES the first
    const session = http2.connect(REACH_ORIGIN, { createConnection: () => duplex });
    const state = {
      linkId: link.linkId, session, egressServer: null, sockets: new Set(), egressUrl: '', closed: false,
      // The carrier, so detach() can finish it — the hub's dialer pings its own socket, so a
      // tear-down that leaves this WebSocket open is a link that looks alive on H for ever.
      ws: ws && typeof ws.on === 'function' ? ws : null,
      // A teardown signal that arrived BEFORE this attach published. The egress bind is
      // awaited below, so the carrier can die while it is pending; this flag is what refuses the
      // publish after it resolves.
      carrierGone: false,
    };

    /**
     * The ONE teardown signal, from either leg of the carrier (H's WebSocket or the
     * h2 session inside it). Only the state that still OWNS the link may tear it down — a REPLACED
     * attach's close must not be mistaken for this one's (`current === state`, the ws close's old
     * `current.ws === ws` guard widened to the session leg).
     * @param {'terminate'|'graceful'} [carrier] the SESSION leg asks for `'graceful'`: H's close frame
     *        carrying the code is still in flight when the session teardown is seen (`_finishCarrier`).
     */
    const _carrierGone = (carrier = 'terminate') => {
      state.carrierGone = true;
      if (liveAttach.get(link.linkId) === state) detach(link.linkId, { carrier });
      // Never published (the bind is still pending) or already replaced: refuse new egress sockets
      // and let the bind's completion check close the listener it just bound.
      else state.closed = true;
    };

    // Every liveness handler is installed BEFORE `await _bindEgress(...)`. The old order
    // registered them AFTER it, so a carrier that died during the await was never observed and the
    // state was then published with no listener that could ever remove it — a phantom "live" link
    // whose every request reset immediately.
    //
    // A reach session dies with the WebSocket that carries it; an unhandled 'error' would take the
    // host down, so it is consumed here and liveness is observed through 'close'/'goaway' below.
    _watchCarrier(state, session, _carrierGone, () => forget(link.linkId));

    const server = netMod.createServer((sock) => {
      if (state.closed) { sock.destroy(); return; }
      state.sockets.add(sock);
      sock.on('error', () => sock.destroy());
      sock.on('close', () => state.sockets.delete(sock));
      let stream = null;
      try {
        stream = session.request({ ':method': 'CONNECT', ':authority': REACH_AUTHORITY });
      } catch {
        sock.destroy(); // expected: the session already went away
        return;
      }
      stream.on('error', () => sock.destroy());
      stream.on('close', () => { try { sock.destroy(); } catch { /* expected: already gone */ } });
      // Pipe only after the 200 response: writing the client's bytes before H accepted the CONNECT
      // stream would put them on the wrong side of the response.
      stream.on('response', () => { sock.pipe(stream); stream.pipe(sock); });
    });
    state.egressServer = server;
    try {
      const port = await _bindEgress(server, link.egressPort);
      state.egressUrl = `http://127.0.0.1:${port}`;
      if (state.carrierGone || state.closed) {
        // The carrier died while the egress bind was pending. Close the listener we just
        // bound and never publish — a link with no carrier is not a link, and publishing it here is
        // exactly the phantom "live:true, every request resets" state. The record keeps
        // its port, so H's next dial reuses it.
        state.closed = true;
        try { server.close(); } catch { /* expected: not listening */ }
        try { if (!session.destroyed) session.destroy(); } catch { /* expected: the session died with the carrier */ }
        return { egressUrl: '' };
      }
      link.egressPort = port;
      link.lastAttachedAt = _now();
      _enqueueWrite();
      // Published LAST, once every handler above is installed: from here on a teardown can find it.
      liveAttach.set(link.linkId, state);
      // This machine's route just went live at `state.egressUrl` — the hub's
      // dialer re-aims any in-flight dial at the machine's old address on THIS signal. Fired after
      // the set, never on the carrier-died-during-bind path above (that one returns before here).
      _emitRouteChange({ instanceId: link.grantorInstanceId, kind: link.kind || KIND_GRANT, live: true, egressUrl: state.egressUrl }, log);
      return { egressUrl: state.egressUrl };
    } catch (error) {
      detach(link.linkId);
      throw error;
    }
  }

  /**
   * The live link for one instance — `{egressUrl, grantToken, linkId, kind}` while the session
   * is connected, null otherwise. This is the map lib/remote-machine-create.js's header builder reads.
   *
   * `kind` rides along, so every reader that has to tell a session-plane reach leg (`'reach'`)
   * from the full-plane pool uplink (`'uplink'`) — lib/remote-machine-link.js `_isReachLink`,
   * lib/machine-registry-reach.js `viewFields` — reads the link store's ONE answer instead of
   * inferring it from the credential.
   */
  function live(instanceId) {
    const wanted = String(instanceId || '');
    if (!wanted) return null;
    for (const [linkId, state] of liveAttach) {
      const record = byId.get(linkId);
      if (record && record.grantorInstanceId === wanted) {
        return { egressUrl: state.egressUrl, grantToken: record.grantToken, linkId, kind: record.kind };
      }
    }
    return null;
  }

  /** The public projection: never the attach hash, never the grant token. */
  function _publicLink(link) {
    const state = liveAttach.get(link.linkId);
    return {
      linkId: link.linkId,
      kind: link.kind,
      grantorInstanceId: link.grantorInstanceId,
      grantorName: link.grantorName,
      egressPort: link.egressPort,
      createdAt: link.createdAt,
      lastAttachedAt: link.lastAttachedAt,
      live: !!state,
      // The egress URL while (and only while) the session is connected. It is a
      // loopback URL on B, and reaching it still requires H's grant.
      egressUrl: state ? state.egressUrl : null,
    };
  }

  function list() {
    return links.map(_publicLink);
  }

  /** The internal record, for the seams that legitimately need it. */
  function get(linkId) {
    return byId.get(String(linkId || '')) || null;
  }

  return {
    load,
    create,
    setGrantorName,
    verifyAttach,
    attach,
    detach,
    forget,
    // The boot sweep. The LOGIC is the module-scope `forgetPlaceholderLinks` (see its own
    // comment) and this seam only hands it the store's internals — kept to one line so this factory
    // stays inside its function-size budget (tools/file-size-lint.js, docs/contributing/function-size.md).
    forgetPlaceholderLinks: (options) => forgetPlaceholderLinks({ links, forget }, options),
    live,
    list,
    get,
    flush: () => queue,
    lastWriteError: () => lastWriteError,
    _file,
  };
}

/**
 * The BOOT SWEEP
 * over links filed under a PLACEHOLDER instance id — the env-derived `ctm-unknown-host-<port>`
 * lib/instance-manifest.js mints when a service manager sets neither `CTM_INSTANCE_ID` nor `$HOSTNAME`.
 * Such a link names no real machine, and `appendLinkOnlyMachines` re-materialised it as the observed
 * duplicate "Placeholder Hub" row on every read. `handleLinksCreate` has refused new ones since that refusal; this
 * deletes the ones that predate the refusal and revokes the grants filed beside them through the grant
 * store's OWN revoke seam.
 *
 * MODULE SCOPE, taking the store's internals as its first argument: the sweep belongs to the store (its
 * exported `forgetPlaceholderLinks` is the one-line seam above) but not inside `createLinkStore`, whose
 * own-line budget the ratchet lint holds (tools/file-size-lint.js; docs/contributing/function-size.md).
 *
 * The predicate and the grant store are INJECTED (the caller, lib/api/reach.js, passes
 * `FALLBACK_INSTANCE_ID_RE` — whose home is this module, see the top of the file — and the grant
 * store): the placeholder literal keeps exactly one home. A missing predicate or grant store is a no-op
 * on that half, never an error. Nothing here is async: `forget()` queues its writes, and the caller
 * boots regardless.
 *
 * @param {{links?: object[], forget?: (linkId: string) => boolean}} store the live store internals
 * @param {{isPlaceholder?: (id: string) => boolean, grants?: {list: Function, revoke: Function},
 *          log?: (line: string) => void}} [options]
 * @returns {{forgotten: string[], revoked: string[]}} what it pruned, for the caller's audit line.
 */
function forgetPlaceholderLinks({ links = [], forget = () => false } = {}, { isPlaceholder, grants, log } = {}) {
  const matches = typeof isPlaceholder === 'function' ? isPlaceholder : () => false;
  const forgotten = [];
  // `[...links]` — forget() reassigns the store's `links`, so iterate a snapshot.
  for (const link of [...links]) {
    const grantor = String((link && link.grantorInstanceId) || '');
    if (!grantor || !matches(grantor)) continue;
    if (forget(link.linkId)) forgotten.push(grantor);
  }
  const revoked = [];
  if (grants && typeof grants.list === 'function' && typeof grants.revoke === 'function') {
    for (const grant of grants.list()) {
      const peer = String((grant && grant.peerInstanceId) || '');
      // A grant already revoked (or one that never named a peer) is left untouched: the sweep is
      // idempotent, so a second boot writes nothing and the audit line stays silent.
      if (!peer || !matches(peer) || (grant && grant.revokedAt != null)) continue;
      if (grants.revoke(grant.grantId)) revoked.push(grant.grantId);
    }
  }
  if (forgotten.length || revoked.length) {
    const line = `[reach] placeholder identity pruned at boot: ${forgotten.length} link(s) forgotten, ${revoked.length} grant(s) revoked`;
    if (typeof log === 'function') log(line);
    else console.warn(line);
  }
  return { forgotten, revoked };
}

// The process singleton lib/api/reach.js's boot() loads and server.js's upgrade hook consults.
let _singleton = null;

function getLinkStore() {
  if (!_singleton) _singleton = createLinkStore();
  return _singleton;
}

/** Test seam: drop the singleton so a test can point CTM_DATA_DIR at a temp dir first. */
function _resetLinkStoreForTests() {
  _singleton = null;
}

// The WebSocketServer is module-owned and `noServer` (the listener's 'upgrade' event is already
// ours — server.js). One instance is enough: the handler is stateless.
let _wss = null;
function _webSocketServer(deps = {}) {
  if (deps.wss) return deps.wss;
  if (!_wss) _wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  return _wss;
}

/**
 * The ONE hook server.js's `_handleWebSocketUpgrade` calls, as its first statement.
 *
 * Returns false unless the request is exactly `GET /api/reach/attach`, so every other upgrade on
 * the listener is untouched. On that path: a missing or wrong attach token gets a bare 401 and the
 * socket is destroyed BEFORE the upgrade; a valid one is upgraded and attached.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:stream').Duplex} socket
 * @param {Buffer} head
 * @returns {boolean} true when this module consumed the upgrade
 */
function maybeHandleAttach(req, socket, head, deps = {}) {
  let pathname = '';
  try {
    pathname = new URL(String(req && req.url || ''), 'http://x').pathname;
  } catch {
    pathname = ''; // expected: an unparsable url is simply not the attach path
  }
  if (pathname !== ATTACH_PATH) return false;
  const store = deps.store || getLinkStore();
  // `req` rides along because a POOL uplink attaches with the pool credential, which is
  // resolved against the peer header on the request (see verifyAttach).
  const link = store.verifyAttach(req && req.headers && req.headers.authorization, req);
  if (!link) {
    // Refuse BEFORE the handshake — an impostor must never reach the link's egress.
    try {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    } catch { /* expected: the peer may already be gone */ }
    socket.destroy();
    return true;
  }
  const wss = _webSocketServer(deps);
  wss.handleUpgrade(req, socket, head, (ws) => {
    // Pitfall A: wrap synchronously, in the same tick the WebSocket exists.
    const duplex = createWebSocketStream(ws);
    Promise.resolve(store.attach(link, duplex, ws)).catch(() => {
      try { ws.close(1011, 'reach_attach_failed'); } catch { /* expected: already closed */ }
    });
  });
  return true;
}

// The pool-token verifier (lib/auth-context.js resolveSyncPeerToken), injected at boot.
let _poolTokenVerifier = null;
function configurePoolTokenVerifier(fn) {
  _poolTokenVerifier = typeof fn === 'function' ? fn : null;
}

module.exports = {
  configurePoolTokenVerifier,
  ATTACH_PREFIX,
  ATTACH_PATH,
  REACH_AUTHORITY,
  REACH_ORIGIN,
  LINK_ID_ALPHABET,
  LINK_ID_LENGTH,
  // The placeholder-instance-id shape, exported so lib/api/reach.js re-exports it (its
  // own long-standing public name) and lib/machine-registry-reach.js reuses it without a cycle.
  FALLBACK_INSTANCE_ID_RE,
  KIND_GRANT,
  KIND_POOL,
  // The refusal code a test process sees when it tries to persist outside os.tmpdir().
  TEST_DATA_DIR_REFUSED,
  // The ONE placeholder-id predicate, exported so the machine-registry
  // row drop reuses it instead of copying the regex.
  isPlaceholderInstanceId,
  // The route-change signal this store publishes — `onRouteChange(listener)
  // -> unsubscribe`. lib/remote-machine-link.js subscribes at module load (it has no cycle back here).
  onRouteChange,
  createLinkStore,
  getLinkStore,
  _resetLinkStoreForTests,
  maybeHandleAttach,
  bearerToken,
  linkIdOf,
  linkKind,
};
