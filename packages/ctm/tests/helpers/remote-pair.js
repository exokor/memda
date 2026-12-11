'use strict';

// Two-instance (hub + box) test fixture shared by tests-integration/remote-machine-create.test.js
// (And tests-integration/remote-machine-hub-restart.test.js, which covers the
// restart and transcript-model-truth cases).
//
// The bodies below are the ones the create test carried as file-local functions; they moved here
// verbatim (one copy, exported by name) so the restart meta-test drives the SAME fixture instead of
// a second, drifting one. The only change from a file-local form is HOW the three per-file values
// are supplied: a file-local function could close over its own `HANG_GUARD_MS`, `hubWsUrl` and
// `boxInstanceId` module bindings; here they are module-level `let`s that configureRemotePair()
// binds once per test file (after the servers boot), so every function body stays byte-identical to
// what the create test ran before the extraction.
//
// Values that are a property of the PRODUCT under test (the peer token map, the quiet sync kinds)
// live here as constants; the per-file values (hang guard, the hub ws url, the box's minted
// instance id) come in through configureRemotePair().

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const Database = require('better-sqlite3');

const { connectTerminalWebSocket } = require('../ws-terminal-handshake');

const HUB_TAG = 'ctm-hub';
const BOX_TAG = 'ctm-box';
// The peer credential both hosts share: the box authorises the hub by looking the hub's
// `X-CTM-Sync-Peer` id up in ITS OWN map, so both sides carry the same map and the hub signs with
// its own tag. One token per host, no new secret.
const PEER_TOKENS = `${HUB_TAG}=hub-peer-token,${BOX_TAG}=box-peer-token`;

// The two chatty sync kinds are irrelevant to the remote-machine paths (they never want a sync tick
// to move rows between the hosts and blur "which host created the row"); the machines/routing paths
// are not gated on either flag.
const KIND_OPTOUT = {
  CTM_SYNC_SETTINGS_ENABLED: '0',
  CTM_SYNC_SESSIONS_ENABLED: '0',
};
const SYNC_QUIET = { CTM_SYNC_POLL_INTERVAL_MS: '600000' };

// The three per-file values, bound once by configureRemotePair() (see the header). The defaults are
// inert: a caller that never configures sees an empty hub url and an empty box id, so a mistaken use
// fails loudly instead of silently driving the wrong host.
let HANG_GUARD_MS = 60_000;
let hubWsUrl = '';
let boxInstanceId = '';

/**
 * Bind the per-file values the moved functions read at call time.
 * @param {{hangGuardMs?:number, wsUrl?:string, boxInstanceId?:string}} [opts]
 */
function configureRemotePair(opts = {}) {
  if (opts.hangGuardMs !== undefined) HANG_GUARD_MS = opts.hangGuardMs;
  if (opts.wsUrl !== undefined) hubWsUrl = opts.wsUrl;
  if (opts.boxInstanceId !== undefined) boxInstanceId = opts.boxInstanceId;
}

function hostEnv(tag) {
  return {
    // Blank, never authored: identity comes from each dataDir's own minted row (see the
    // multi-machine tests' header). The TAG is what the peer bearer signs with.
    CTM_INSTANCE_ID: '',
    CTM_INSTANCE_TAG: tag,
    CTM_SYNC_PEER_TOKENS: PEER_TOKENS,
    ...SYNC_QUIET,
    ...KIND_OPTOUT,
  };
}

// ---------------------------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------------------------

// `extraHeaders` is additive: the ONE route that needs one is the restart door, which reads
// `X-CTM-Restart-Requester` before it will act (lib/restart-ledger.js#requireRestartRequester). Every
// existing caller passes four arguments and is unaffected.
function api(server, method, pathname, body, extraHeaders = null) {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request(`${server.url}${pathname}`, {
      method,
      // One fresh connection per request: no pooled keep-alive socket can be closed underneath a
      // request whose outcome this test is asserting on.
      agent: false,
      headers: {
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
        ...(extraHeaders || {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* expected: a non-JSON error body */ }
        resolve({ status: res.statusCode, body: json, text });
      });
    });
    req.on('error', (error) => reject(new Error(`${method} ${pathname} on ${server.url}: `
      + `${error.code || '?'}: ${error.message}\nserver log tail:\n${server.getLog ? server.getLog().slice(-2000) : ''}`, { cause: error })));
    req.end(payload || undefined);
  });
}

// The host's OWN minted identity, over its loopback read API — the same manifest the hub's
// register route pins, so this is the authoritative id the machines row must carry.
async function readInstanceId(server) {
  const res = await api(server, 'GET', '/api/instance/manifest');
  assert.equal(res.status, 200, `GET /api/instance/manifest on ${server.url}: ${res.status} ${res.text.slice(0, 300)}`);
  const instanceId = String((res.body && (res.body.instanceId || (res.body.manifest && res.body.manifest.instanceId))) || '');
  assert.ok(instanceId, `the manifest must name the host's minted instance id: ${res.text.slice(0, 300)}`);
  return instanceId;
}

// `ctm_sessions` is core-domain, so it physically lives in core.db once the domain split has
// enrolled; a non-split boot keeps it in task-manager.db. Both are tried (read-only, and both
// tables are absent from the domain that does not hold them).
function readSessionRow(dataDir, ctmSessionId) {
  for (const name of ['core.db', 'task-manager.db']) {
    const file = path.join(dataDir, name);
    if (!fs.existsSync(file)) continue;
    let handle = null;
    try {
      handle = new Database(file, { readonly: true, fileMustExist: true, timeout: 5000 });
      const row = handle.prepare('SELECT * FROM ctm_sessions WHERE id = ?').get(ctmSessionId);
      if (row) return row;
    } catch {
      // expected: this domain file does not hold ctm_sessions (or is mid-checkpoint) — try the next
    } finally {
      try { if (handle) handle.close(); } catch { /* expected: already closed */ }
    }
  }
  return null;
}

function awaitFrame(ws, predicate, timeoutMs, what) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error(`timed out after ${timeoutMs}ms waiting for ${what}`));
    }, timeoutMs);
    function onMessage(raw) {
      let msg = null;
      try { msg = JSON.parse(raw.toString()); } catch { return; /* expected: a non-JSON frame */ }
      if (!predicate(msg)) return;
      clearTimeout(timer);
      ws.off('message', onMessage);
      resolve(msg);
    }
    ws.on('message', onMessage);
  });
}

function openHubSocket(t, wsUrl = hubWsUrl) {
  return connectTerminalWebSocket(wsUrl).then((ws) => {
    t.after(() => { try { ws.close(); } catch { /* expected: best-effort teardown */ } });
    return ws;
  });
}

// The box's WS rules are rate limited PER IDENTITY, and the hub's peer-control identity is not
// loopback, so it is bucketed like any remote caller — but a lead ruling put the
// `peer-control` principal in its OWN wide bucket (lib/auth-rate-limit.js `peer`: 600/min, burst
// 120), because a hub relays the traffic of every session it views through ONE bearer. The
// RATE_LIMIT_REFILL_MS retry loop this helper used to carry existed only because a `create`-scoped
// rule landed in the burst-2 `admin` bucket; it is deleted, and a burst test below fails loudly if
// the peer bucket ever narrows again.
async function createOnBox(t, frame, what, existingWs = null) {
  const ws = existingWs || await openHubSocket(t);
  const reply = awaitFrame(
    ws,
    (m) => (m.type === 'created' && m.id === frame.id) || (m.type === 'error' && m.code !== undefined) || m.type === 'terminal-protocol-incompatible',
    HANG_GUARD_MS,
    what,
  );
  ws.send(JSON.stringify(frame));
  return { ws, frame: await reply, attempts: 1 };
}

/** The hub's OWN session list: `{type:'list'}` -> the merged `sessions` reply (server.js handleList). */
function hubList(ws) {
  // awaitFrame registers its listener synchronously, so the send cannot race it.
  const reply = awaitFrame(ws, (m) => m.type === 'sessions', HANG_GUARD_MS,
    'the hub\'s sessions reply to {type:\'list\'}');
  ws.send(JSON.stringify({ type: 'list' }));
  return reply;
}

/** A hub-browser-side recorder: every frame the hub relays for these ids, in arrival order. */
function recordSessionFrames(ws, ids) {
  const frames = [];
  ws.on('message', (raw) => {
    let msg = null;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return; // expected: binary/non-JSON lanes are not relay frames
    }
    if (msg && (!ids || ids.includes(msg.id))) frames.push(msg);
  });
  return frames;
}

// The exact create the hub's browser socket sends. Every non-allowlisted field here is a
// deliberate attack surface for the forward: `env`, `agentRole` (worker
// bookkeeping that must not become spawn input), and client-side ids (the payload keeps
// `clientMessageId` out of the payload; `id` is the idempotency key that DOES cross).
// NOTE: no PUBLIC_CREATE_INTERNAL_CONTROLS field here — the locals-only refusal of those is
// asserted separately in the create test, because it fires BEFORE the remote branch.
function liveCreateFrame(overrides = {}) {
  return {
    type: 'create',
    id: overrides.id,
    machine: boxInstanceId,
    label: overrides.label || 'remote create',
    cmd: overrides.cmd || '/bin/cat',
    args: overrides.args || [],
    cwd: overrides.cwd || '/tmp',
    cols: 100,
    rows: 30,
    env: { EVIL: '1', CTM_EVIL: 'yes' },
    agentRole: 'worker',
    clientMessageId: overrides.clientMessageId || 'client-message-1',
  };
}

module.exports = {
  HUB_TAG,
  BOX_TAG,
  PEER_TOKENS,
  KIND_OPTOUT,
  SYNC_QUIET,
  configureRemotePair,
  hostEnv,
  api,
  readInstanceId,
  readSessionRow,
  awaitFrame,
  openHubSocket,
  createOnBox,
  hubList,
  recordSessionFrames,
  liveCreateFrame,
};
