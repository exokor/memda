'use strict';
const S = require('../state');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const BRIDGE_HUB_ID = 'bridge-hub';
const BRIDGE_A_ID = 'bridge-box-a';
const BRIDGE_B_ID = 'bridge-box-b';
const BRIDGE_POOL_SECRET = 'ctmpool1_bridge.current';
const BRIDGE_A_SESSION = 'bridge-session-on-box-a';



function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

/**
 * Seed a LOCAL session (with stored messages) straight into the running hub's own files — the
 * topology the domain split implies: `ctm_sessions` is core (core.db once flipped) while the
 * conversation store is firehose (always the base file). Both files are tried and only the one that
 * already carries the table is written.
 */
function seedHubSession(dataDir, { sessionId, title, messages }) {
  const seen = { sessions: 0, store: 0 };
  for (const name of ['core.db', 'task-manager.db']) {
    const file = path.join(dataDir, name);
    if (!fs.existsSync(file)) continue;
    let db = null;
    try {
      db = new Database(file, { timeout: 5000 });
      if (hasTable(db, 'ctm_sessions')) {
        db.prepare('INSERT OR REPLACE INTO ctm_sessions (id, provider, project_path, cwd, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(sessionId, 'codex', '/repo', '/repo', title, '2026-04-30 11:00:00', '2026-04-30 11:10:00');
        seen.sessions += 1;
      }
      if (hasTable(db, 'conversation_text_items_v2')) {
        S.ensureConversationStoreV2(db);
        S.commitConversationBatchV2(db, {
          items: messages.map((message, index) => ({
            stableKey: `bridge-${index}`,
            sessionId,
            turnId: 'bridge-turn',
            kind: message.role === 'user' ? 'user_prompt' : 'assistant_final',
            provenance: message.role === 'user' ? 'human' : undefined,
            text: message.text,
            provider: 'codex',
            model: message.role === 'user' ? null : 'gpt',
            createdAtMs: message.at,
            positionKey: String(index).padStart(8, '0'),
          })),
          cursor: {
            sourceId: `codex:${sessionId}`,
            provider: 'codex',
            sourceFingerprint: 'bridge-seed',
            byteOffset: messages.length,
            sourceSize: messages.length,
            parserVersion: 2,
          },
        });
        seen.store += 1;
      }
    } finally {
      try { if (db) db.close(); } catch { /* expected: already closed */ }
    }
  }
  return seen;
}

/** ONE instance's OWN hub-bridge audit file (JSONL), oldest first — the target keeps its own record. */
function readAuditRows(dataDir) {
  const file = path.join(dataDir, 'hub-bridge-audit.jsonl');
  if (!fs.existsSync(file)) return [];
  const rows = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      // expected: a torn tail line (a read that raced an append) is not a row
    }
  }
  return rows;
}

/** The first audit row matching `predicate`, or false — the shape `waitFor` polls on. */
function auditRow(dataDir, predicate) {
  return readAuditRows(dataDir).find(predicate) || false;
}

/** Poll the BOX's status endpoint until the predicate passes (the hub's dial is fire-and-forget). */
function waitForStatus(predicate, what) {
  return waitForStatusOn(S.box, predicate, what);
}

/** The same poll against ANY host — both ends of the CONTROL link are watched. */
function waitForStatusOn(server, predicate, what) {
  return S.waitFor(async () => {
    const res = await S.api(server, 'GET', '/api/hub-bridge/status');
    return res.status === 200 && predicate(res.body) ? res.body : false;
  }, { timeoutMs: Math.min(S.HANG_GUARD_MS, 30000), intervalMs: 100, label: what });
}

/** A POST with a RAW (deliberately malformed) body — the one shape tests/helpers/remote-pair.js's
 * `api()` cannot express, because it always JSON.stringify()s the body. */
function rawPost(server, pathname, rawBody) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(rawBody, 'utf8');
    const req = http.request(`${server.url}${pathname}`, {
      method: 'POST',
      agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length },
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
    req.on('error', reject);
    req.end(payload);
  });
}
// The members each machine's own registry lists: the OTHER two, enabled (the live shape the pool pins).
function bridgeRow(instanceId) {
  return { instanceId, displayName: instanceId, enabled: 1, url: '', urls: [] };
}
function bridgeRowsFor(selfId) {
  return S.BRIDGE_IDS.filter((id) => id !== selfId).map(bridgeRow);
}

/** ONE instance's stub co-located Memda, serving the fixture rows of THAT machine alone. */
function bridgeStubMemda(selfId, asks) {
  return {
    requestJson: async (pathname, options = {}) => {
      asks.push({ pathname, body: options.body });
      const ids = S.BRIDGE_MEMORY_ROWS[selfId];
      return {
        status: 200,
        json: {
          ok: true,
          operation: options.body && options.body.operation,
          result: { results: ids.map((id) => ({ id })), source: { ok: true, source: 'memda-memory' } },
          servedBy: 'member',
          instanceId: selfId,
          home_position: { origin: selfId, seq: 7 },
        },
      };
    },
  };
}

/** A LOCAL caller: authenticated, provably on-box, and never a peer principal. */
function bridgeLocalCaller() {
  return {
    headers: {},
    ctmAuth: { authenticated: true, isLoopback: true, source: 'device', scopes: ['read'] },
  };
}

/** The envelope a `scope:'members'` fan-out carries (lib/population-readthrough.js FANOUT_ENVELOPE_FIELDS). */
function bridgeFanoutBody(overrides = {}) {
  return { v: 1, operation: 'memory.search', payload: { query: 'orion', limit: 5 }, scope: 'members', ...overrides };
}

/**
 * ONE instance: its OWN read-through (its own deps object, its own stub Memda), never the process
 * singleton. `linkClient` is the production box lane — A holds the CONTROL link to H, and H (the
 * dialer) takes the local-origin lane, exactly as lib/hub-bridge-box.js `_selectAndSend` decides it.
 */
function bridgeInstance(selfId, asks) {
  return S.readthroughModule.createPopulationReadthrough({
    identity: () => selfId,
    pool: () => S.bridgePool,
    machineRegistry: { listMachines: () => bridgeRowsFor(selfId) },
    isLoopbackRequest: () => true,
    peerHeadersFor: () => ({ Authorization: `Bearer ${BRIDGE_POOL_SECRET}`, 'X-CTM-Sync-Peer': selfId }),
    // A direct dial is a FAILURE here: no leg may bypass the link/relay lane.
    fetch: async (url) => {
      throw Object.assign(new Error(`refused ${url}`), { code: 'ECONNREFUSED' });
    },
    memda: bridgeStubMemda(selfId, asks),
    linkClient: S.hubBridgeBox,
  });
}

/**
 * The peer HTTP leg (the seam lib/remote-machine-proxy.js's POST occupies in production): every
 * forwarded request is recorded first, so a test can assert WHAT travelled, and the target's own
 * relay route (`lib/api/hub-bridge.js handleRelay`) is driven for everything except the member read —
 * whose per-member brain the process-wide op registry cannot address (in production the process
 * boundary is what names the machine; see the block header).
 */
async function bridgePeerLeg(state, request) {
  state.forwarded.push(request);
  const body = JSON.parse(request.body);
  const actorId = String((body.actor && body.actor.machineInstanceId) || '');
  const targetId = String((request.machine && request.machine.instanceId) || '');
  if (state.deadTargetId && state.deadTargetId === targetId) return new Promise(() => {}); // the target is stopped
  // The TARGET's OWN trust file (in production one file per machine; here one policy function): a
  // `never` on the actor is driven through the real route below, so its refusal is production code.
  if (state.trustFor(actorId) === 'never') return bridgeRelayRoute(state, body);
  if (body.op === 'population.member_read') {
    // A fan-out leg has no caller session and no machine to name: the target IS the machine this
    // process is standing in for, so its OWN read-through answers — exactly what
    // `runLocalOp('population.member_read', …)` resolves to on that machine. The answer is put back
    // in the route's `{ok, result|error}` shape, byte for byte.
    const outcome = await state.instances[targetId].handleMemberRead(
      { headers: {}, ctmAuth: { ...S.readthroughModule.LINK_CALLER_TEMPLATE.ctmAuth, peerInstanceId: actorId } },
      body.args,
      {},
    );
    const payload = outcome && outcome.body ? outcome.body : null;
    const answer = payload && payload.ok === true
      ? { ok: true, result: payload }
      : { ok: false, error: { code: String((payload && payload.code) || 'op_failed') } };
    return { ok: true, status: 200, text: JSON.stringify(answer) };
  }
  return bridgeRelayRoute(state, body);
}

/** The REAL target-side relay route, driven through its handler with per-call req/res (re-entrant). */
async function bridgeRelayRoute(state, body) {
  state.relayBodies.push(body);
  let seen = null;
  // A relay frame NAMES its target, and its receiver pins it against `selfIdentity()`. H, A
  // and B share this process, so the target route presents the TARGET's identity for the call.
  await S.asRelayTarget(body, () => S.withCoordinator(BRIDGE_HUB_ID, () => S.hubBridgeApi.handleRelay(
    { method: 'POST', __bridgeBody: body, ctmAuth: S.poolRelayAuth(BRIDGE_HUB_ID) },
    { __bridgeCapture: (status, payload) => { seen = { status, payload }; } },
  )));
  const answer = seen || { status: 500, payload: { ok: false, error: { code: 'op_failed' } } };
  return { ok: true, status: answer.status, text: JSON.stringify(answer.payload) };
}

/** Build H, A and B plus the lane between them. Every module singleton is reset first. */
function bridgeHarness(options = {}) {
  if (!S.bridgeTmp) S.bridgeTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-bridge-population-'));
  process.env.CTM_HUB_BRIDGE = '1';
  S.hubBridge._resetForTests();
  S.hubBridgeBox._resetForTests();
  S.populationOps._resetProvidersForTests();

  const state = {
    asks: { [BRIDGE_HUB_ID]: [], [BRIDGE_A_ID]: [], [BRIDGE_B_ID]: [] },
    instances: {},
    auditRows: [],
    forwarded: [],
    relayBodies: [],
    deadTargetId: options.deadTargetId || '',
    trustFor: options.trustFor || (() => 'ask'),
  };
  for (const id of S.BRIDGE_IDS) state.instances[id] = bridgeInstance(id, state.asks[id]);

  // --- H: the real dispatcher, the real op registries, the real relay op -------------------------
  S.hubBridge.configure({
    selfIdentity: S.targetAwareSelfIdentity({ instanceId: BRIDGE_HUB_ID, displayName: 'bridge hub' }),
    // H mirrors A's caller session off the LINK it dialled — never off the body.
    getMirrorSessionMachine: (id) => (id === BRIDGE_A_SESSION ? { machineInstanceId: BRIDGE_A_ID } : null),
    // The host-grant decider for the tier-gated ops (the relay diagnostics read is tier `read`).
    decide: () => ({ allow: true, via: 'session' }),
    now: () => 1_700_000_000_000,
    audit: (row) => state.auditRows.push(row),
  });
  S.populationOps.configureProviders({ readthrough: state.instances[BRIDGE_HUB_ID] });
  S.populationOps.registerPopulationOps(S.hubBridge, {});
  S.hubBridgeOps.registerSessionOps(S.hubBridge, {
    readSessionContext: async (args) => bridgeSessionContext(args.session_id),
    searchSessions: async () => ({ ok: true, source: 'ctm-db', results: [] }),
    getMirrorSessionMachine: () => null,
    machineRows: () => [],
    localIdentity: () => ({ instanceId: BRIDGE_B_ID, displayName: 'bridge box-b' }),
  });
  S.hubBridgeOps.registerHostOps(S.hubBridge, {
    // The diagnostics op names the machine it ran on, and its readers are B's own.
    selfIdentity: () => ({ instanceId: BRIDGE_B_ID }),
    now: () => 1_700_000_000_000,
    diagnostics: {
      process: () => ({ pid: 4242, ok: true, apiToken: 'never-returned', nested: { callerSecret: 'never-returned' } }),
      machines: () => [{ instanceId: BRIDGE_B_ID }],
    },
  });
  S.hubBridgeOps.registerRelayOps(S.hubBridge, {
    machineRows: () => bridgeRowsFor(BRIDGE_HUB_ID),
    selfInstanceId: () => BRIDGE_HUB_ID,
    access: { decideRelay: () => ({ allow: true, via: 'trust' }) },
    forward: (request) => bridgePeerLeg(state, request),
    runLocalOp: (op, args, ctx) => S.hubBridge.runLocalOp(op, args, ctx),
  });
  S.hubBridgeApi.configure({
    readJsonRequestBody: async (req) => (req && req.__bridgeBody) || {},
    sendJsonResponse: (res, status, payload) => {
      if (res && typeof res.__bridgeCapture === 'function') res.__bridgeCapture(status, payload);
    },
    access: { trustFor: (id) => state.trustFor(id) },
  });

  // --- A: the box lane over the CONTROL link H dialled -------------------------------------------
  S.hubBridgeBox.configure({
    randomUUID: (() => { let seq = 0; return () => `bridge-rid-${++seq}`; })(),
    dataDir: S.bridgeTmp,
    now: () => 1_700_000_000_000,
    poolMemberCount: () => S.BRIDGE_IDS.length - 1,
    sessionHubRecord: async () => null,
    localSession: async (id) => (id ? { id } : null),
  });
  if (options.role === 'hub') {
    // H is a DIALER: no hub of its own, so `machine` takes the local-origin lane.
    S.hubBridgeBox.configure({
      selfIdentity: () => ({ instanceId: BRIDGE_HUB_ID, displayName: 'bridge hub' }),
      localMembers: () => bridgeRowsFor(BRIDGE_HUB_ID),
      runLocalOp: (op, args, ctx) => S.hubBridge.runLocalOp(op, args, ctx),
    });
    state.socket = null;
  } else {
    state.socket = new S.BridgePumpSocket();
    S.hubBridgeBox.noteHello(state.socket, { hubInstanceId: BRIDGE_HUB_ID, hubDisplayName: 'bridge hub' });
  }
  return state;
}

/** The shape packages/agent/memory/ctm-session-context.js answers with — the session that lives ONLY on B. */
function bridgeSessionContext(sessionId) {
  return {
    ok: true,
    source: 'ctm-db',
    session_id: sessionId,
    sessions: [{ session_id: sessionId, ctm_session_id: sessionId, title: 'only on box B', provider: 'codex', cwd: '/repo-b' }],
    messages: [{ role: 'user', timestamp: '2026-04-30T11:00:00.000Z', content: 'a note that lives only on B', message_index: 0 }],
    count: 1,
  };
}

/** Every key name anywhere in the value — the secret scan. */
function bridgeKeys(value, out = []) {
  if (Array.isArray(value)) {
    for (const entry of value) bridgeKeys(entry, out);
    return out;
  }
  if (value && typeof value === 'object') {
    for (const [key, inner] of Object.entries(value)) {
      out.push(key);
      bridgeKeys(inner, out);
    }
  }
  return out;
}

function bridgeById(members) {
  return Object.fromEntries(members.map((member) => [member.instanceId, member]));
}
exports.hasTable = hasTable;
exports.seedHubSession = seedHubSession;
exports.readAuditRows = readAuditRows;
exports.auditRow = auditRow;
exports.waitForStatus = waitForStatus;
exports.waitForStatusOn = waitForStatusOn;
exports.rawPost = rawPost;
exports.bridgeRow = bridgeRow;
exports.bridgeRowsFor = bridgeRowsFor;
exports.bridgeStubMemda = bridgeStubMemda;
exports.bridgeLocalCaller = bridgeLocalCaller;
exports.bridgeFanoutBody = bridgeFanoutBody;
exports.bridgeInstance = bridgeInstance;
exports.bridgePeerLeg = bridgePeerLeg;
exports.bridgeRelayRoute = bridgeRelayRoute;
exports.bridgeHarness = bridgeHarness;
exports.bridgeSessionContext = bridgeSessionContext;
exports.bridgeKeys = bridgeKeys;
exports.bridgeById = bridgeById;
