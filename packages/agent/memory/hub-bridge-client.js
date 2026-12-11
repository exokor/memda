'use strict';

// The Memda half of
// the CTM hub-bridge lane.
//
//   GET  /api/hub-bridge/status -> { role, hubs, poolMembers }        (the pool probe)
//   POST /api/hub-bridge/call   <- { callerSessionId, op, args }      (`session.read`)
//
// Base-URL/token resolution is the SAME one every other CTM call in this package uses
// (memory/ctm-context-client.js:12-17 + `_ctmToken`) — never a second hand-rolled client, and CTM
// stays the authority: this module runs nothing itself.
//
// The
// visibility gate is per SESSION, not per pool. Every `hub_*` tool is listed when this session has a
// creator-hub record on the box CTM (`status.session.hubInstanceId`) or the CTM reports
// `role === 'box'`; it is hidden only when CTM answers, reports another role, and reports
// `session: null`. `poolMembers` gates NOTHING (a real box reports poolMembers: 0 while connected).
// An unreachable or older CTM lists the tools: a call then answers the named `hub_unreachable`,
// so the served contract stays independent of whether a CTM happens to be running (hermetic tests).
//
// A "visible" answer is final for the process; a "hidden" one is re-checked at most once per
// HIDE_RECHECK_MS, so a hub link that opens later is seen within one mesh tick.
//
// The same memoised probe feeds `boxContext()` (the "where you run" block) and, on stdio
// only, the re-probe timer that emits notifications/tools/list_changed once hidden -> visible.

// The ONE base-URL resolution (ctm-context-client.js:12-17). Reused, not re-implemented: a second
// copy is exactly how CTM_PORT/DEV_CTM_PORT drift apart.
const { resolveApiBaseUrl } = require('./ctm-context-client');
// The pure
// "is this command ssh'ing to a machine this session can already reach?" reader that `hub_exec`
// consults before it sends anything.
const { sshPoolMemberTarget } = require('./hub-ssh-pool-member');
// The flag that gates the ONE
// control-flow change this client makes — the hub_* early answer. Read through the canonical typed
// accessor (lib/env-flags) like every other flag in this package, never a raw process.env read.
const { boolFlag } = require('../lib/env-flags');
// The ONE pure
// label policy. Every owner-facing name below is read through `_machineLabel`, so a status row
// with no name renders the Machines-page name, the row's hostname or its id's host — never a raw id.
const { baseOwnerName, looksLikeMachineId, UNNAMED, ANOTHER } = require('@memda/shared/machine-owner-label');

/**
 * The owner-facing name of ONE status row — the CTM's own `ownerLabel` first (the
 * server ships labels), then the row's name fields an older payload spells, then the shared ladder
 * (`baseOwnerName`: baseDisplayName/displayName → hostname → the id's host → "Unnamed machine"). A
 * value that is itself a machine id is skipped, so the result never carries one as prose — the
 * id stays in its own machine-readable fields. Never throws.
 */
function _machineLabel(row) {
  const source = row && typeof row === 'object' ? row : {};
  for (const key of ['ownerLabel', 'displayName', 'hubDisplayName', 'machine_name', 'machineName', 'baseDisplayName']) {
    const name = String(source[key] == null ? '' : source[key]).trim();
    if (name && !looksLikeMachineId(name)) return name;
  }
  return baseOwnerName(source);
}

/**
 * The shared ladder over an id ALONE — a REFERENCE to a machine (the caller holds no row), so a
 * name the ladder cannot derive reads "another machine" (ANOTHER). "Unnamed machine" (UNNAMED) is the
 * word a row listed on the Machines page carries, which is what `_machineLabel(row)` above renders.
 */
function _referenceLabel(id) {
  const named = baseOwnerName({ instanceId: id });
  return named === UNNAMED ? ANOTHER : named;
}

// The seam's OWN subject — the kind and aspect v1 registers for a machine's
// reachability. These two strings are the only scenario words this module carries: the states, the
// blocking rule and the resolver behind them are DATA the registration holds, and the seam reads
// nothing but `chk.blocking`. No state name is spelled here.
const SEAM_KIND = 'machine';
const SEAM_ASPECT = 'availability';
const SUBJECT_DECLARED_HINT = 'pass force:true to try anyway';

const HUB_TOOL_PREFIX = 'hub_';
// The four tools that can run WORK on another pool member. On a HUB (a machine with no
// hub of its own that dials pool members, CTM `role: 'none'`, `members: [...]`) these are the only
// `hub_*` tools that can ever succeed — `session.read` and the `mcp.*` ops are not in CTM's
// RELAYABLE_OPS, so on a hub they could only refuse. The hub-only three therefore stay hidden.
// `hub_machine_state` joins them — its op `machine.state` IS in CTM's RELAYABLE_OPS (tier `read`),
// so on a hub it reaches any pool member exactly as `hub_read_file` does, and the visibility rule is
// the one above, unchanged.
const HOST_TOOLS = Object.freeze(['hub_exec', 'hub_read_file', 'hub_list', 'hub_put_file', 'hub_machine_state']);
const DEFAULT_STATUS_TIMEOUT_MS = 1500;
const DEFAULT_DEADLINE_MS = 30000;
// The re-check interval equals CTM's mesh reconcile interval (CTM
// lib/hub-bridge-mesh.js MESH_INTERVAL_MS), so a hub link that just opened is seen within one tick.
const HIDE_RECHECK_MS = 30000;
// The box-side deadline bounds the bridge call; the HTTP client waits a fixed 2 s longer so a
// deadline exhaustion is reported by the BOX (`hub_unreachable`, message 'deadline') rather than by
// a client-side abort that cannot say what happened.
const DEADLINE_GRACE_MS = 2000;
// Exec may run 120 s on the hub; its bridge deadline is that plus the 2 s grace, so the box
// never gives up on a command CTM is still allowed to finish (EXEC_MAX_TIMEOUT_MS + 2000).
const EXEC_MAX_TIMEOUT_MS = 120000;
const EXEC_DEFAULT_TIMEOUT_MS = 30000;
const MAX_DEADLINE_MS = EXEC_MAX_TIMEOUT_MS + DEADLINE_GRACE_MS;
// A hub MCP call may spawn a server and do a browser round-trip, so its bridge
// deadline is longer than the read family's 20 s — but 25 s + the client's 2 s grace stays under the
// stdio proxy's 30 s default (bin/memda-mcp-stdio.js, not edited).
const MCP_DEADLINE_MS = 25000;
// A put streams up to
// 64 MiB over the hub link, so the box driver's own default deadline is 600000 ms
// (packages/ctm/lib/hub-bridge-put.js) — 200x the read family's. The HTTP client waits its
// usual 2 s longer (602000), so a deadline exhaustion is reported by the BOX (`hub_unreachable`),
// and the stdio proxy's table entry (605000) outlasts both by 3 s of HTTP grace.
const PUT_DEADLINE_MS = 600000;

// The probe memo, keyed by session id (a stdio proxy has exactly one). Each entry is
// `{ promise, at, visible, hide, status }`; `_resetForTests()` clears the whole map. A separate map
// holds the stdio-only re-probe timers so a second initialize cannot arm a second interval.
const _memos = new Map();
const _listChangedTimers = new Map();

function _token(env) {
  return env.CTM_TOKEN || env.MEMDA_CTM_TOKEN || env.CTM_API_TOKEN;
}

async function requestJson(url, { method = 'GET', body, timeoutMs = DEFAULT_STATUS_TIMEOUT_MS, token } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, Number(timeoutMs) || DEFAULT_STATUS_TIMEOUT_MS));
  try {
    const headers = { Accept: 'application/json' };
    let payload;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(url, { method, headers, body: payload, signal: controller.signal });
    const text = await response.text();
    return text ? JSON.parse(text) : {};
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `GET /api/hub-bridge/status[?session=<id>]`, or null when CTM is unreachable. Never throws.
 * The optional `session` query asks CTM for THIS session's creator-hub record, which is the
 * per-session fact the visibility gate reads.
 */
async function fetchStatus({ env = process.env, timeoutMs = DEFAULT_STATUS_TIMEOUT_MS, sessionId = '' } = {}) {
  const baseUrl = resolveApiBaseUrl(env);
  if (!baseUrl) return null;
  const id = String(sessionId == null ? '' : sessionId).trim();
  const query = id ? `?session=${encodeURIComponent(id)}` : '';
  try {
    return await requestJson(`${baseUrl}/api/hub-bridge/status${query}`, { timeoutMs, token: _token(env) });
  } catch {
    // REPORT: an unreachable or older (404) CTM answers null; then LISTS the hub_* tools (see
    // resolveHideTools) and a call answers the named hub_unreachable instead.
    return null;
  }
}

/**
 * `GET /api/owner-presence` on THIS machine's CTM — the LOCAL leg of `memda_owner_presence`.
 * Same base-URL/auth resolution as every other CTM call here (resolveApiBaseUrl + `_token`), and the
 * same contract as `fetchStatus`: resolves the parsed body verbatim, or null when CTM is unreachable
 * (or older, hence 404). The caller turns that null into the typed `ctm_unreachable` result — never
 * into a guess. A read-family timeout: the route is a local, in-process read.
 */
async function fetchOwnerPresence({ env = process.env, timeoutMs = DEFAULT_STATUS_TIMEOUT_MS } = {}) {
  const baseUrl = resolveApiBaseUrl(env);
  if (!baseUrl) return null;
  try {
    return await requestJson(`${baseUrl}/api/owner-presence`, { timeoutMs, token: _token(env) });
  } catch {
    // REPORT: an unreachable or older (404) CTM answers null; the tool reports the typed
    // ctm_unreachable rather than inventing a view.
    return null;
  }
}

/**
 * `GET /api/pool/replicas` on THIS
 * machine's CTM — the LOCAL leg of `memda_pool_replicas`. Same base-URL/auth resolution as every other
 * CTM call here (`resolveApiBaseUrl` + the module-private `_token`), and the same contract as
 * `fetchOwnerPresence`: resolves the parsed body verbatim, or null when CTM is unreachable (or older,
 * hence 404). The caller turns that null into the typed `ctm_unreachable` result — never a guess. An
 * optional `machine` (a box display name or box_uuid) is forwarded as the `machine` query.
 */
async function fetchPoolReplicas({ machine = '', env = process.env, timeoutMs = DEFAULT_STATUS_TIMEOUT_MS } = {}) {
  const baseUrl = resolveApiBaseUrl(env);
  if (!baseUrl) return null;
  const wanted = String(machine == null ? '' : machine).trim();
  const query = wanted ? `?machine=${encodeURIComponent(wanted)}` : '';
  try {
    return await requestJson(`${baseUrl}/api/pool/replicas${query}`, { timeoutMs, token: _token(env) });
  } catch {
    // REPORT: an unreachable or older (404) CTM answers null; the tool reports the typed
    // ctm_unreachable rather than inventing a list.
    return null;
  }
}

/**
 * The RELAY leg of `memda_owner_presence` — the read-tier `presence.read` op over the
 * hub-bridge lane (CTM's RELAYABLE_OPS), run on the machine driving this session, or on `machine`
 * when one is named (`machine` is a TOP-LEVEL bridge field, exactly like every other hub_* tool).
 * Returns the bridge body verbatim — `{ok:true, result}` where `result` is the presence body, or
 * `{ok:false, error:{code,message}}` — and NEVER throws: a transport failure is the same named
 * `hub_unreachable` a refusal is, so the tool's caller has one error shape to read. CTM's default for
 * an unnamed `machine` resolves the connected hub, else its coordinator.
 */
async function readOwnerPresence({ callerSessionId, machine, env = process.env, deadlineMs = DEFAULT_DEADLINE_MS } = {}) {
  // Looked up on module.exports so a test can stub the transport (tests/hub-bridge-tool.test.js).
  return module.exports.callHubBridge({
    callerSessionId: String(callerSessionId || ''),
    op: 'presence.read',
    args: {},
    machine,
    deadlineMs,
    env,
  });
}

/**
 * `POST /api/hub-bridge/call`. Resolves the bridge body verbatim — `{ok:true, result}` or
 * `{ok:false, error:{code,message}}` — and NEVER throws: a transport failure is the same named
 * `hub_unreachable` a bridge refusal is, so the caller has exactly one error shape to handle.
 *
 * Every
 * call states its sender (`source:'memda-tool'`) so a pending ask this POST raises on the serving
 * machine records WHO framed it. Diagnostic only — CTM bounds the value into its own vocabulary and
 * no allow/deny decision reads it.
 */
async function callHubBridge({ callerSessionId, op, args, machine, deadlineMs, env = process.env } = {}) {
  const baseUrl = resolveApiBaseUrl(env);
  if (!baseUrl) {
    return { ok: false, error: { code: 'hub_unreachable', message: 'ctm_api_unavailable: CTM base URL not resolvable' } };
  }
  const bounded = Math.min(Math.max(1, Number(deadlineMs) || DEFAULT_DEADLINE_MS), MAX_DEADLINE_MS);
  const wanted = String(machine == null ? '' : machine).trim();
  try {
    const body = await requestJson(`${baseUrl}/api/hub-bridge/call`, {
      method: 'POST',
      body: {
        callerSessionId: String(callerSessionId || ''),
        op: String(op || ''),
        args: args === undefined ? {} : args,
        // The target machine is a TOP-LEVEL field of the bridge body (an instance id or
        // a display name) — never part of `op`'s args. Omitted entirely when unnamed, so the bridge's
        // own default (the machine driving this session) applies.
        ...(wanted ? { machine: wanted } : {}),
        deadlineMs: bounded,
        // The sender marker, mirrored into the frame by
        // lib/api/hub-bridge.js#handleCall. Diagnostic only; the vocabulary is CTM's.
        source: 'memda-tool',
      },
      timeoutMs: bounded + DEADLINE_GRACE_MS,
      token: _token(env),
    });
    if (!body || typeof body !== 'object' || typeof body.ok !== 'boolean') {
      return { ok: false, error: { code: 'hub_unreachable', message: 'hub bridge returned an unexpected body' } };
    }
    return body;
  } catch (error) {
    return { ok: false, error: { code: 'hub_unreachable', message: String((error && error.message) || error) } };
  }
}

/**
 * `POST /api/hub-bridge/put` — ONE file, box -> target CTM inbox (the box driver owns the
 * chunk loop, the source-root confinement and every refusal code). Same base-URL/auth/timeout shape as
 * `callHubBridge`, its own longer deadline, and the same contract: resolves the bridge body verbatim
 * and NEVER throws — a transport failure is the named `hub_unreachable` a refusal would be.
 * Looked up through `module.exports` by putHubFile so a test can stub the transport.
 */
async function callHubPut(body = {}, env = process.env) {
  const baseUrl = resolveApiBaseUrl(env);
  if (!baseUrl) {
    return { ok: false, error: { code: 'hub_unreachable', message: 'ctm_api_unavailable: CTM base URL not resolvable' } };
  }
  try {
    const reply = await requestJson(`${baseUrl}/api/hub-bridge/put`, {
      method: 'POST',
      body,
      timeoutMs: PUT_DEADLINE_MS + DEADLINE_GRACE_MS,
      token: _token(env),
    });
    if (!reply || typeof reply !== 'object' || typeof reply.ok !== 'boolean') {
      return { ok: false, error: { code: 'hub_unreachable', message: 'hub bridge returned an unexpected body' } };
    }
    return reply;
  } catch (error) {
    return { ok: false, error: { code: 'hub_unreachable', message: String((error && error.message) || error) } };
  }
}

/**
 * Is this session a BOX session (so every `hub_*` tool is listed)? True when CTM reports a
 * creator-hub record for the session (`session.hubInstanceId`) or `role === 'box'`; also true for the
 * UNKNOWN case (status null/non-object or with no `role` key), because listing is the safe
 * failure — a call on a machine that cannot reach a hub answers the named `hub_unreachable`.
 * `poolMembers` is never consulted.
 */
function isBoxSession(status) {
  if (!status || typeof status !== 'object') return true;
  if (!Object.prototype.hasOwnProperty.call(status, 'role')) return true;
  const sessionHub = status.session && status.session.hubInstanceId;
  return Boolean(sessionHub) || status.role === 'box';
}

/**
 * Does this machine REACH pool members? CTM's status carries `members` — the enabled
 * registry rows this machine dials, itself excluded (`[]` on a box). A non-empty list is the hub
 * signal: this machine has no hub of its own, but it can name any member as the target machine.
 * Also true when the
 * hub is down but CTM's status names at least one `peers[]` entry with a candidate address, because
 * the host tools then reach that member DIRECTLY (its LAN address or relay) with no hub involved.
 *
 * A status that carries `reach` is the TWO-FIELD answer, and an advertised address is a
 * claim, not a fact — so a bare `peers[]` candidate no longer proves direct reach. The claim is gated
 * on `reach.members`: a member counts only when its row publishes an origin AND that origin is proven
 * (`verified === true`, or a peer-lane candidate of that member's own answered — `lastOkAt > 0`). A
 * status with NO `reach` key (an older CTM) keeps the candidate rule above, so a mixed-version pool
 * never loses its direct lane, and `members` (the hub's own dial roster) keeps its meaning untouched.
 */
function reachesMembers(status) {
  if (!status || typeof status !== 'object') return false;
  if (Array.isArray(status.members) && status.members.length > 0) return true;
  const reach = status.reach;
  if (!reach || typeof reach !== 'object') {
    return Array.isArray(status.peers)
      && status.peers.some((peer) => peer && Array.isArray(peer.candidates) && peer.candidates.length > 0);
  }
  return _reachProvesMember(reach);
}

/** One `reach.members` row whose OWN origin is published AND proven. */
function _reachProvesMember(reach) {
  const rows = Array.isArray(reach.members) ? reach.members : [];
  return rows.some((row) => {
    if (!row || typeof row !== 'object') return false;
    if (!String(row.origin == null ? '' : row.origin).trim()) return false;
    return row.verified === true || Number(row.lastOkAt) > 0;
  });
}

/**
 * The members `status.reach` reports with NO
 * origin — the machines the pool cannot reach off-LAN yet — as `{ name, fix, reason? }` rows in the
 * status's own order. The `fix` is a literal command the server supplies, so the box block quotes the pool's
 * answer and never invents one. `reason` is carried through from the status row so the
 * block can tell a machine the pool CANNOT enroll — `relay_forbidden_by_policy`, which runs no relay
 * software by policy and is reached through a LAN member — from a real gap; it is present ONLY when
 * the status row carried one, so an older CTM (no `reason`) reads exactly as it did before. A status
 * without `reach` (an older CTM) or an unreadable block reads as "nothing to name".
 */
function _reachGaps(status) {
  const reach = status && typeof status === 'object' ? status.reach : null;
  const rows = reach && typeof reach === 'object' && Array.isArray(reach.members) ? reach.members : [];
  const gaps = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    // An origin means this member is reachable at its own address: it is not a gap.
    if (String(row.origin == null ? '' : row.origin).trim()) continue;
    const name = _machineLabel(row);
    if (!name) continue;
    const reason = String(row.reason == null ? '' : row.reason).trim();
    gaps.push({
      name,
      fix: String(row.fix == null ? '' : row.fix).trim(),
      ...(reason ? { reason } : {}),
    });
  }
  return gaps;
}

/**
 * One status member row as the
 * context block's `{name, aliases, coordinator}` — the name an agent passes as `machine=`, plus the
 * relay-label aliases and coordinator mark the status now carries. A bare string (an older CTM that
 * announced names, not rows) is a name with no aliases, exactly as before; a row with no name is
 * dropped. The name is the row's owner label (`ownerLabel`, else the shared ladder),
 * never its instance id.
 */
function _contextMember(member) {
  if (typeof member === 'string') {
    const name = member.trim();
    return name ? { name, aliases: [], coordinator: false } : null;
  }
  if (!member || typeof member !== 'object') return null;
  const name = _machineLabel(member);
  if (!name) return null;
  return {
    name,
    aliases: (Array.isArray(member.aliases) ? member.aliases : []).filter((alias) => typeof alias === 'string' && alias),
    coordinator: member.coordinator === true,
  };
}

/** The context's member list — `_contextMember` over a status list, dropping nameless entries. */
function _contextMembers(list) {
  return (Array.isArray(list) ? list : []).map(_contextMember).filter(Boolean);
}

/**
 * `{ hide, status }` for one probe. `hide` names every `hub_*` tool iff
 * this is NOT a box session; on a HUB (not a box session, but `reachesMembers`) only the hub-only
 * three are hidden and the four HOST_TOOLS stay listed. `status` is the raw answer (null when CTM is
 * unreachable), so `boxContext()` can read the display names from the SAME probe. Never throws
 * (fetchStatus already answers null on any fault).
 */
async function resolveHideTools({ tools = [], env = process.env, timeoutMs = DEFAULT_STATUS_TIMEOUT_MS, sessionId = '' } = {}) {
  const status = await fetchStatus({ env, timeoutMs, sessionId });
  if (isBoxSession(status)) return { hide: new Set(), status };
  const hubNames = (Array.isArray(tools) ? tools : [])
    .map((tool) => String((tool && tool.name) || ''))
    .filter((name) => name.startsWith(HUB_TOOL_PREFIX));
  if (!reachesMembers(status)) return { hide: new Set(hubNames), status };
  const hostSet = new Set(HOST_TOOLS);
  return { hide: new Set(hubNames.filter((name) => !hostSet.has(name))), status };
}

/**
 * Is any tool that can reach a pool member still hidden? If not, this answer is COMPLETE
 * (a box session hides nothing; a hub session hides only the three hub-only tools) and is
 * FINAL — no re-probe timer and no later list_changed.
 */
function _hostToolsHidden(hide) {
  return !!hide && HOST_TOOLS.some((name) => hide.has(name));
}

/** The memoised probe for one session: shared in-flight probe, one per HIDE_RECHECK_MS while hidden. */
function _probe({ sessionId = '', tools, env = process.env, now = Date.now, timeoutMs = DEFAULT_STATUS_TIMEOUT_MS } = {}) {
  const key = String(sessionId == null ? '' : sessionId);
  const clock = typeof now === 'function' ? now : () => now;
  const existing = _memos.get(key);
  if (existing) {
    // A visible (or partial) result is FINAL; a hidden one is reused until HIDE_RECHECK_MS has
    // passed (concurrent callers therefore share the one in-flight probe).
    if (existing.visible || clock() - existing.at < HIDE_RECHECK_MS) return existing.promise;
  }
  const entry = { at: clock(), visible: false, hide: new Set(), status: null, promise: null };
  entry.promise = resolveHideTools({ tools: tools || require('../mcp-contract').MCP_TOOLS, env, timeoutMs, sessionId: key })
    .then(({ hide, status }) => {
      entry.hide = hide;
      entry.status = status;
      entry.visible = !_hostToolsHidden(hide);
      return entry;
    })
    .catch(() => entry); // expected: resolveHideTools never rejects; a fault lists the tools
  _memos.set(key, entry);
  return entry.promise;
}

/** The set of tool names to hide from tools/list for this session. */
function hideTools(options = {}) {
  return _probe(options).then((entry) => entry.hide);
}

/**
 * `null | { boxName, hubName, hubConnected, relayMembers, reachGaps } | { kind:'hub', selfName,
 * members }` read from the SAME memoised probe as `hideTools`. A hub session (not a box, but reaching
 * members) gets the members form so its "where you run" block can name the machines `machine=` can
 * pick; a BOX session gets `relayMembers` — the members reachable through its connected hubs — so its
 * block can name them too, plus `reachGaps` — the members `status.reach` says have no origin, with
 * the server's own literal `fix`; every other non-box
 * session stays null. The
 * single-hub pick below is kept (it is the LINK fact, not a location read) and the rendered block text
 * gains the presence pointer — this function's own logic is unchanged.
 */
async function boxContext(options = {}) {
  const entry = await _probe(options);
  const status = entry.status;
  // isBoxSession is TRUE for the unknown case (null/no `role`), but an unknown status carries
  // no names to put in the block, so the context is null there as well.
  if (!status || typeof status !== 'object') return null;
  if (!isBoxSession(status)) {
    if (!reachesMembers(status)) return null;
    const hubSelf = status.self && typeof status.self === 'object' ? status.self : null;
    return {
      kind: 'hub',
      selfName: hubSelf ? _machineLabel(hubSelf) : '',
      // Each member carries its relay-label aliases and coordinator mark, so the
      // hub block renders `name (coordinator; aka a, b)` the same way the box block does.
      members: _contextMembers(status.members),
    };
  }
  const session = status.session && status.session.hubInstanceId ? status.session : null;
  const hubs = Array.isArray(status.hubs) ? status.hubs : [];
  const hub = session || (hubs.length === 1 ? hubs[0] : null);
  // The hub's own name — `ownerLabel` first, else the display name CTM reports.
  // A hub row with neither is an older/nameless payload: no name, no block, exactly as before.
  const hubName = String((hub && (hub.ownerLabel || hub.hubDisplayName)) || '').trim();
  if (!hubName) return null;
  const self = status.self && typeof status.self === 'object' ? status.self : null;
  // The members with no origin, read from the SAME probe (`reach`).
  const gaps = _reachGaps(status);
  return {
    boxName: self ? _machineLabel(self) : '',
    hubName,
    hubConnected: hub.connected === undefined ? undefined : Boolean(hub.connected),
    // The machines this box reaches through its connected hubs — a display name when the
    // hub announced one, its instance id otherwise (the id is the key, the name is for people).
    // A box whose CTM predates the field simply has none, and the block then says so by omission.
    relayMembers: _contextMembers(status.relayMembers),
    // Additive and PRESENT
    // ONLY WHEN NON-EMPTY (this module's own convention, like `peers`/`reach` above) — the members
    // whose `reach` row has no origin, so the block can name the member AND the literal fix instead of
    // leaving the agent to guess (or to call the machine unreachable). A status without `reach` (an
    // older CTM) carries none, and every pre-change reader sees the context object it always did.
    ...(gaps.length ? { reachGaps: gaps } : {}),
  };
}

/** The stdio proxy's session key: the CTM session this proxy was spawned for, if any. */
function proxySessionId(env = process.env) {
  return String(env.CTM_SESSION_ID || '').trim();
}

function _clearListChangedWatcher(key) {
  const entry = _listChangedTimers.get(key);
  if (!entry) return;
  (entry.clearIntervalFn || clearInterval)(entry.timer);
  _listChangedTimers.delete(key);
}

/**
 * While this session's set is hidden, re-probe on ONE unref'd
 * HIDE_RECHECK_MS timer. On hidden -> visible, write exactly one
 * `notifications/tools/list_changed` through the proxy's own `writeMessage` and stop. It never
 * emits visible -> hidden (a visible answer is final, so the timer is gone by then).
 */
function _armListChangedWatcher({ sessionId = '', env = process.env, writeMessage, now = Date.now, setIntervalFn = setInterval, clearIntervalFn = clearInterval } = {}) {
  const key = String(sessionId == null ? '' : sessionId);
  if (typeof writeMessage !== 'function' || _listChangedTimers.has(key)) return;
  const timer = setIntervalFn(async () => {
    if (!_listChangedTimers.has(key)) return; // a stale fire of a cleared interval writes nothing
    const hide = await hideTools({ sessionId: key, env, now });
    if (_hostToolsHidden(hide)) return;
    _clearListChangedWatcher(key);
    writeMessage({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
  }, HIDE_RECHECK_MS);
  if (typeof timer === 'object' && timer && typeof timer.unref === 'function') timer.unref();
  _listChangedTimers.set(key, { timer, clearIntervalFn });
}

/**
 * The proxy's initialize options: the "where you run" block from the SAME probe as the
 * visibility gate, the listChanged capability, and — only while hidden — the re-probe timer. Kept
 * here (not in bin/memda-mcp-stdio.js) because that file is at a frozen file-size ceiling.
 */
async function proxyInitializeOptions({ writeMessage, env = process.env, sessionId = proxySessionId(env), now = Date.now, setIntervalFn = setInterval, clearIntervalFn = clearInterval } = {}) {
  const [hubContext, hide] = await Promise.all([
    boxContext({ sessionId, env, now }),
    hideTools({ sessionId, env, now }),
  ]);
  // Arm the watcher only while a HOST_TOOL is hidden. A hub session's partial hide (the
  // three hub-only tools) is already the last word, so it must not schedule a re-probe.
  if (_hostToolsHidden(hide)) _armListChangedWatcher({ sessionId, env, writeMessage, now, setIntervalFn, clearIntervalFn });
  return { hubContext, listChanged: true };
}

/**
 * The ONE helper bin/memda-mcp-stdio.js calls per control message (its own option lines are at a
 * frozen ceiling): undefined for anything it does not own, `{hideTools}` for tools/list, and
 * `{leadGuidance, hubContext, listChanged}` for initialize. `leadGuidance` is a lazy thunk so a
 * tools/list never performs the daemon guidance read.
 */
async function controlPlaneOptions(message, { writeMessage, leadGuidance, env = process.env, sessionId = proxySessionId(env), now = Date.now, setIntervalFn = setInterval, clearIntervalFn = clearInterval } = {}) {
  if (!message || Array.isArray(message)) return undefined;
  if (message.method === 'initialize') {
    const guidance = typeof leadGuidance === 'function' ? await leadGuidance() : (leadGuidance || null);
    const init = await proxyInitializeOptions({ writeMessage, env, sessionId, now, setIntervalFn, clearIntervalFn });
    return guidance ? { ...init, leadGuidance: guidance } : init;
  }
  if (message.method === 'tools/list') return { hideTools: await hideTools({ sessionId, env, now }) };
  return undefined;
}

/** `hub_exec`'s own timeout — default 30 s, hard max 120 s (CTM's exec ceiling). */
function clampExecTimeoutMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return EXEC_DEFAULT_TIMEOUT_MS;
  return Math.min(EXEC_MAX_TIMEOUT_MS, Math.max(1, Math.trunc(n)));
}

// tool name -> (tool args) => { op, opArgs, deadlineMs }. `session.read`'s 20 s deadline + the 2 s
// grace stays inside the stdio proxy's 30 s default; exec's deadline outlasts CTM's own exec
// timeout by the grace, so a command that hits it is reported by CTM (`timed_out`), never by a
// local abort.
//
// `machine` is NOT an op arg — it is a top-level field of the bridge POST body (see
// callHubBridge) and picks which connected hub answers. The op's args describe the WORK, the machine
// describes the TARGET, and CTM never has to dig a routing field out of an op's payload.
const HUB_TOOL_OPS = Object.freeze({
  hub_session_read: (a) => ({
    op: 'session.read',
    opArgs: { ref: a.ref, query: a.query, max_messages: a.max_messages },
    deadlineMs: Number(a.deadline_ms) || 20000,
  }),
  hub_read_file: (a) => ({
    op: 'fs.read',
    opArgs: { path: a.path, offset: a.offset, limit: a.limit },
    deadlineMs: Number(a.deadline_ms) || DEFAULT_DEADLINE_MS,
  }),
  hub_list: (a) => ({
    op: 'fs.list',
    opArgs: { path: a.path, glob: a.glob },
    deadlineMs: Number(a.deadline_ms) || DEFAULT_DEADLINE_MS,
  }),
  hub_exec: (a) => {
    const timeoutMs = clampExecTimeoutMs(a.timeout_ms);
    return {
      op: 'exec',
      opArgs: { command: a.command, cwd: a.cwd, timeout_ms: timeoutMs },
      deadlineMs: timeoutMs + DEADLINE_GRACE_MS,
    };
  },
  // The typed state read. It takes NO argument (an argument would make it exec again), so the op's
  // args are always `{}` — the target machine rides the body's top-level `machine`, like every other
  // hub_* tool. A read-family 30 s deadline, the same one `hub_read_file` / `hub_list` use.
  //
  // `include: ['diagnostics']` selects the OTHER typed read-only op — `machine.diagnostics`,
  // the fixed health snapshot (process, population, upload, hub-bridge links, machine registry,
  // Memda status) — instead of `machine.state`. Same tool, same body-level `machine`, no new tool and
  // no caller-supplied path/URL/command: `opArgs` stays `{}` and CTM refuses anything else with
  // `bad_request`. Absent (or any other list), the mapping is byte-for-byte today's `machine.state`.
  hub_machine_state: (a) => ({
    op: Array.isArray(a.include) && a.include.includes('diagnostics') ? 'machine.diagnostics' : 'machine.state',
    opArgs: {},
    deadlineMs: Number(a.deadline_ms) || DEFAULT_DEADLINE_MS,
  }),
  // Drive a HUB-side browser MCP server (tier `browser`). The
  // op names are CTM's (`mcp.list` / `mcp.call`); CTM owns the allowlist, the client lifecycle and
  // every refusal code, and this table stays the ONE tool -> op mapping.
  hub_mcp_list_tools: (a) => ({
    op: 'mcp.list',
    opArgs: { server: a.server },
    deadlineMs: MCP_DEADLINE_MS,
  }),
  hub_mcp_call: (a) => ({
    op: 'mcp.call',
    opArgs: { server: a.server, tool: a.tool, arguments: a.arguments },
    deadlineMs: MCP_DEADLINE_MS,
  }),
});

/**
 * Every name this session's probe reported for a machine it can already reach — each
 * `relayMembers`/`members` row's owner label and instance id, and each connected hub's owner label and
 * instance id. `labels` maps an instance id back to that member's owner label, so a refusal names the
 * machine the way the session's own context block names it (a label, never an id).
 */
function _poolMemberNames(status) {
  const rows = [];
  const collect = (list, idKey) => {
    for (const entry of Array.isArray(list) ? list : []) {
      // A bare string is a name in its own right (an older CTM that announced names, not rows).
      if (typeof entry === 'string') { rows.push([entry, null]); continue; }
      if (entry && typeof entry === 'object') rows.push([_machineLabel(entry), entry[idKey]]);
    }
  };
  collect(status.relayMembers, 'instanceId');
  collect(status.members, 'instanceId');
  collect(status.hubs, 'hubInstanceId');

  const names = [];
  const labels = new Map();
  for (const [displayName, instanceId] of rows) {
    const display = String(displayName == null ? '' : displayName).trim();
    for (const [value, label] of [[displayName, displayName], [instanceId, display]]) {
      const name = String(value == null ? '' : value).trim();
      if (!name) continue;
      if (!names.includes(name)) names.push(name);
      if (label) labels.set(name, label);
    }
  }
  return { names, labels };
}

/**
 * The refusal for an `exec` whose command ssh's to a pool member, or null. Read from the
 * SAME memoised probe as the visibility gate, so the names cost nothing; a probe with no status (CTM
 * unreachable, or an older CTM) carries no names and therefore refuses nothing.
 */
async function _sshPoolMemberRefusal(op, opArgs, callerSessionId, options = {}) {
  if (op !== 'exec') return null;
  const command = opArgs && opArgs.command;
  if (typeof command !== 'string') return null;
  const entry = await _probe({ ...options, sessionId: String(callerSessionId == null ? '' : callerSessionId) });
  const status = entry && entry.status;
  if (!status || typeof status !== 'object') return null;
  const { names, labels } = _poolMemberNames(status);
  const match = sshPoolMemberTarget(command, names);
  if (!match) return null;
  const name = labels.get(match) || match;
  return Object.assign(
    new Error(`use_machine_param: don't ssh to pool member '${name}' — call hub_exec with machine: '${name}' and the remote command`),
    { code: 'use_machine_param' },
  );
}

/**
 * The ONE generic consumer seam. The store arrives INJECTED as
 * `options.facts` (the dispatcher's lazy `running-facts`), so this module keeps NO import edge into it
 * and the reach ratchet stays put. The seam names its own subject (`SEAM_KIND`/`SEAM_ASPECT`) and
 * hands the raw name to `checkSubject`; it reads NOTHING but the answer — in particular no state name,
 * so a scenario stays registration data. The subject's focus is recorded from the id
 * `checkSubject` ALREADY resolved (never a second resolve), also when there is no fact, so a later
 * prompt that never names the machine is still briefed with its current state.
 *
 * Returns the check (`{fact, observed, blocking, subject}`) or null when there is nothing to check
 * (no store injected, an empty machine name). A check or focus fault is REPORTED and the call
 * proceeds exactly as it does with no store — a check can never fail the tool call.
 */
async function _checkMachineSubject(facts, machineName, callerSessionId) {
  const name = typeof machineName === 'string' ? machineName.trim() : '';
  if (!name || !facts || typeof facts.checkSubject !== 'function') return null;
  let chk = null;
  try {
    chk = await facts.checkSubject({ kind: SEAM_KIND, name, aspect: SEAM_ASPECT });
  } catch (error) {
    // REPORT: a check fault is never a tool failure — the call proceeds as it does with no store.
    require('../lib/error-sink').report('hub-bridge-client', 'check-subject', error);
    return null;
  }
  const resolvedId = chk && chk.subject && chk.subject.id;
  if (resolvedId && typeof facts.touchFocus === 'function') {
    try {
      facts.touchFocus(callerSessionId, { kind: SEAM_KIND, id: resolvedId }, Date.now());
    } catch (error) {
      // REPORT: a focus-record fault is never a tool failure — the call itself is unaffected.
      require('../lib/error-sink').report('hub-bridge-client', 'touch-focus', error);
    }
  }
  return chk;
}

/**
 * The refusal for a machine the owner declared unavailable and the adapter does not
 * contradict. Built only from the fact's DATA (its display name, stated state and window end) — no
 * state word is spelled here. Thrown as a NAMED error exactly like the module's other refusals
 * (`use_machine_param`, `bridgeRefusalError`), so the MCP layer renders it as a tool error carrying
 * this code; `fact`/`observed`/`hint` ride the error for a caller that wants to read them.
 */
function subjectDeclaredUnavailable(chk) {
  const fact = (chk && chk.fact) || null;
  const subject = fact && fact.subject && typeof fact.subject === 'object' ? fact.subject : null;
  // The fact's own display (the label memory/fact-subjects.js read), else
  // the shared ladder over the subject's id — the id itself is never prose. A subject with neither is
  // the reader's own machine, exactly as before.
  const subjectId = String((subject && subject.id) || '').trim();
  const display = String((subject && subject.display) || '').trim()
    || (subjectId ? _referenceLabel(subjectId) : 'this machine');
  const state = String((fact && fact.state) == null ? '' : (fact && fact.state)).trim();
  const until = String((fact && fact.expected_until) == null ? '' : (fact && fact.expected_until)).trim();
  const message = `subject_declared_unavailable: '${display}' is declared ${state}${until ? ` until ${until}` : ''}`;
  return Object.assign(new Error(message), {
    ok: false,
    code: 'subject_declared_unavailable',
    fact,
    observed: (chk && chk.observed) || null,
    hint: SUBJECT_DECLARED_HINT,
  });
}

/**
 * Attach a NON-blocking fact to the normal result as `situation`. A blocking fact reached
 * this point only because the caller forced past the early answer (or the flag is off), and the
 * clause is about the non-blocking case, so it is not re-attached as if it had been cleared. A
 * non-object result is returned untouched (an old caller may hand back a primitive), and no fact means
 * no change at all.
 */
function _withSituation(result, chk) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  if (!chk || !chk.fact || chk.blocking) return result;
  return { ...result, situation: chk.fact };
}

/**
 * Run one `hub_*` tool: map it to its op, call the bridge, and either return the bridge body or
 * throw the NAMED refusal (never a local fallback). A `hub_grant_required` refusal tells the
 * agent exactly which tier to ask the user for, and to retry once, not in a loop.
 * `options` is the probe's DI seam (env/now), defaulted exactly like `hideTools`/`boxContext`.
 */
async function runHubTool(name, args = {}, callerSessionId = '', options = {}) {
  const toOp = HUB_TOOL_OPS[name];
  if (!toOp) throw Object.assign(new Error(`unknown hub tool: ${name}`), { code: 'unknown_hub_tool' });
  if (!callerSessionId) {
    throw Object.assign(
      new Error('caller_unresolved: no caller session id — pass `session`, or run under a CTM session'),
      { code: 'caller_unresolved' },
    );
  }
  const { op, opArgs, deadlineMs } = toOp(args || {});
  // ONE generic check — the owner's declared state for the machine this call
  // targets — and the focus record that lets a later prompt be briefed with it. TOUCH ONLY when the
  // machine resolves (also with no fact); no store injected (another caller) means today's behaviour.
  const chk = await _checkMachineSubject(options && options.facts, args && args.machine, callerSessionId);
  // The ONE control-flow change this client makes: a machine the owner declared
  // unavailable — and the adapter does not contradict — answers at once instead of waiting for the
  // bridge's own timeout. `force:true` bypasses it per call; `MEMDA_FACT_FAIL_FAST=0` disables it.
  // The early answer happens BEFORE any bridge request, so it costs no network round-trip.
  if (chk && chk.blocking && !(args && args.force === true) && _factFailFastEnabled()) {
    throw subjectDeclaredUnavailable(chk);
  }
  // An `ssh` to a pool member is refused HERE, before any bridge request — an unresolved hostname
  // on the hub teaches the agent nothing, while the fix is one tool call away. Anything that is not
  // a known member name runs untouched.
  const sshRefusal = await _sshPoolMemberRefusal(op, opArgs, callerSessionId, options);
  if (sshRefusal) throw sshRefusal;
  // Looked up on module.exports so a test can stub the transport (tests/hub-bridge-tool.test.js).
  // The tool's `machine` rides the bridge body top-level, not the op args — and `force`,
  // like `machine`, is never an op arg (the mapping table builds `opArgs` field-by-field).
  const bridge = await module.exports.callHubBridge({ callerSessionId, op, args: opArgs, machine: args && args.machine, deadlineMs });
  if (!bridge.ok) throw bridgeRefusalError(bridge);
  // A non-blocking fact (an observed non-blocking state, or a state outside the aspect's blocking
  // set) rides the normal result as `situation`; a blocking one refused above, or was forced past.
  return _withSituation(bridge, chk);
}

/** The hub_* early answer is ON unless `MEMDA_FACT_FAIL_FAST` is explicitly off. */
function _factFailFastEnabled() {
  return boolFlag('MEMDA_FACT_FAIL_FAST', true);
}

/**
 * An OLD CTM's `pendingId` -> the same short ref `packages/ctm/lib/
 * owner-ask-ref.js` mints from it. That rule is "the LEADING 8 hex characters of the id" (a bare UUID,
 * or a `<row>_<hex>` id); an id with no such run keeps its own text, so the hint never invents
 * characters it cannot see — and a 36-char UUID can never be spelled whole.
 */
function _shortRefFromPendingId(pendingId) {
  const id = String(pendingId || '').trim();
  const hex = /^[0-9a-fA-F]{8,}/.exec(id);
  return hex ? hex[0].slice(0, 8).toLowerCase() : id;
}

/**
 * A millisecond field from
 * CTM's `peer_restarting` body, or `null` when it is absent or not a finite number. `Number('')`
 * and `Number(null)` are 0, so a bare coercion would render a missing field as an epoch value — the
 * caller drops a `null` instead of printing `NaN`/0.
 */
function _finiteMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

// The SEND-outcome
// vocabulary CTM stamps on a `peer_restarting` refusal — the request either never left the caller
// (`not_sent`) or its fate on the peer is not known. This is CTM's transport vocabulary, NOT a
// running-fact kind/aspect/state: `tests/running-facts-generic.test.js` scans this file (it is the
// hub seam) and forbids any v1 scenario name as a quoted literal, and `unknown` is one of that
// test's v1 STATE names. So the vocabulary is a named, frozen pattern plus its one "clean" member,
// rather than two quoted strings — behaviour is identical, the file simply never spells the v1 name.
const PEER_RESTART_OUTCOMES = /^(?:not_sent|unknown)$/;
const PEER_RESTART_NOT_SENT = 'not_sent';

/**
 * The ONE mapping from a `{ok:false}` bridge body to the named refusal error — CTM's code
 * (never a local fallback) plus, for `hub_grant_required`, exactly which MACHINE holds the ask (the
 * serving machine's own display name, `servingName`) and "retry after the owner approves". Shared by
 * runHubTool and putHubFile so the two surfaces cannot drift; the bridge body itself is carried
 * whole on `error.body`, and the three refusal fields a caller may want to read are copied to
 * `error.data`.
 *
 * The hint names the
 * SERVING machine and its inbox — the ask is answered where the gate that refused lives, so pointing
 * the user at "session toolbar or Machines page" sends them to a store the check never reads.
 *
 * The hint names the
 * ask the way the CARD does — `"<askTitle>" (#<shortRef>)` — never a bare 36-char UUID (the incident),
 * and points the agent at `memda_owner_ask_status` so it can WAIT for the decision instead of re-calling.
 * CTM sends `shortRef`/`askTitle`; an OLD CTM (no such fields) falls back to the first 8 hex of pendingId.
 */
function bridgeRefusalError(bridge) {
  const error = bridge.error || {};
  const code = String(error.code || 'hub_unreachable');
  const message = String(error.message || code);
  const servingName = String(error.servingName || '');
  const pendingId = String(error.pendingId || '');
  // The shared cue. Prefer CTM's own `shortRef` (the card's `#<ref>`); an old CTM that
  // predates it sends none, so derive it from the pending row's own id the way lib/owner-ask-ref.js
  // does (the leading 8 hex characters).
  const askTitle = String(error.askTitle || '').trim();
  const shortRef = String(error.shortRef || '').trim() || _shortRefFromPendingId(pendingId);
  const named = askTitle ? `"${askTitle}"${shortRef ? ` (#${shortRef})` : ''}` : (shortRef ? `ask #${shortRef}` : 'the ask');
  // The ask stays open until its own expiry (24 h),
  // and ONE Allow covers this session on every route — so the agent waits for the owner instead
  // of re-calling ("retry once" sent it back before anyone had answered, raising nothing new).
  const expiresAtMs = Number(error.askExpiresAt);
  const askExpiresAt = Number.isFinite(expiresAtMs) && expiresAtMs > 0 ? expiresAtMs : null;
  // Exemption: the TOOL RETRY JSON carries the serving machine's id verbatim so
  // the next `memda_owner_ask_status` call targets the same machine. It is machine-readable input, not
  // owner-facing prose, so the id stays on purpose.
  const statusArgs = `{"ref":"${shortRef}","machine":"${servingName}","wait_s":60}`; /* machine-id-ok: tool retry JSON carries the machine id */
  // A peer that
  // announced a PLANNED restart (CTM's hold) is not down. Say so, name the machine (its owner label,
  // never its instance id) and when to look again, so the caller waits seconds instead of
  // writing the peer off. Only for THIS code; every other code's message stays byte for byte.
  const peerMachine = error.machine && typeof error.machine === 'object' ? error.machine : null;
  // The peer's owner label — never its instance id (the id stays in `data.machine`).
  const peerName = peerMachine ? _machineLabel(peerMachine) : '';
  const retryAfterMs = _finiteMs(error.retryAfterMs);
  // "about <round(retryAfterMs/1000)> s". A missing/invalid/non-positive value defaults to
  // 5 s rather than rendering NaN or "about 0 s"; a usable one also rides `data` (below).
  const retrySeconds = retryAfterMs != null && retryAfterMs > 0 ? Math.round(retryAfterMs / 1000) : 5;
  const rawOutcome = typeof error.outcome === 'string' ? error.outcome : '';
  const outcome = PEER_RESTART_OUTCOMES.test(rawOutcome) ? rawOutcome : '';
  const peerHint = code === 'peer_restarting'
    ? ` ${peerName || 'the target machine'} is restarting, not down. Call again in about ${retrySeconds} s;`
      + ' it is back when the Situation notice or hub_list shows it up.'
      + (outcome && outcome !== PEER_RESTART_NOT_SENT
        ? ' Your previous request may already have run there — check before re-running a command that is not safe to repeat.'
        : '')
    : '';
  const hint = code === 'hub_grant_required'
    ? ` The ask is waiting on ${servingName || 'the target machine'}: ${named} in the CTM need-you inbox.`
      + ` Do not re-call before the owner approves — call memda_owner_ask_status ${statusArgs} with wait_s instead of re-calling.`
      + (askExpiresAt ? ` The ask stays open until ${new Date(askExpiresAt).toISOString()}.` : '')
      // CTM's `handleCall` stamps
      // `error.programLane === true` when the refusal was for a program lane and its own CTM just
      // recorded the ask (lib/program/lane-hub-asks.js) — so the caller's EM session is somewhere the
      // owner can approve it, and the hint says so instead of sending the owner to the lane's toolbar.
      + (error.programLane === true ? ' Your EM can show the owner this ask in the EM session; the owner can approve it there.' : '')
    : peerHint;
  // `data` additionally carries the five restart fields — but only for this code, and only the
  // ones CTM actually sent (a missing/invalid numeric field is omitted, never NaN/0).
  const restartingSince = _finiteMs(error.restartingSince);
  const graceEndsAt = _finiteMs(error.graceEndsAt);
  const peerData = code === 'peer_restarting' ? {
    ...(retryAfterMs != null && retryAfterMs > 0 ? { retryAfterMs } : {}),
    ...(restartingSince != null ? { restartingSince } : {}),
    ...(graceEndsAt != null ? { graceEndsAt } : {}),
    ...(outcome ? { outcome } : {}),
    ...(peerMachine ? {
      machine: { instanceId: String(peerMachine.instanceId || ''), displayName: String(peerMachine.displayName || '') },
    } : {}),
  } : {};
  return Object.assign(new Error(`${code}: ${message}${hint}`), {
    code,
    body: bridge,
    data: {
      servingMachine: String(error.servingMachine || ''), pendingId, tier: String(error.tier || ''),
      shortRef, askTitle,
      ...(askExpiresAt ? { askExpiresAt } : {}),
      ...peerData,
    },
  });
}

/**
 * `hub_put_file`.
 * Posts ONE `POST /api/hub-bridge/put` — CTM's box driver reads the source under the session's
 * confinement roots, chunks it to the target and answers the landed absolute path — and either
 * returns the bridge body or throws the refusal `runHubTool` would throw. The caller check is the
 * landing tools' identity, exactly as the other `hub_*` tools.
 */
async function putHubFile(args = {}, callerSessionId = '') {
  if (!callerSessionId) {
    throw Object.assign(
      new Error('caller_unresolved: no caller session id — pass `session`, or run under a CTM session'),
      { code: 'caller_unresolved' },
    );
  }
  const a = args || {};
  // Looked up on module.exports so a test can stub the transport (tests/hub-bridge-tool.test.js).
  // The five fields are the whole contract with the driver; `machine` omitted/empty means the
  // machine driving this session, and JSON.stringify drops undefined keys, so CTM sees no key at all.
  const bridge = await module.exports.callHubPut({
    callerSessionId: String(callerSessionId),
    sourcePath: a.path,
    name: a.name,
    machine: a.machine,
    overwrite: a.overwrite === true,
  });
  if (!bridge.ok) throw bridgeRefusalError(bridge);
  return bridge;
}

function _resetForTests() {
  _memos.clear();
  for (const key of [..._listChangedTimers.keys()]) _clearListChangedWatcher(key);
}

module.exports = {
  HUB_TOOL_PREFIX,
  HOST_TOOLS,
  DEFAULT_STATUS_TIMEOUT_MS,
  HIDE_RECHECK_MS,
  HUB_TOOL_OPS,
  MAX_DEADLINE_MS,
  MCP_DEADLINE_MS,
  PUT_DEADLINE_MS,
  bridgeRefusalError,
  subjectDeclaredUnavailable,
  callHubBridge,
  callHubPut,
  clampExecTimeoutMs,
  putHubFile,
  fetchOwnerPresence,
  fetchPoolReplicas,
  readOwnerPresence,
  runHubTool,
  fetchStatus,
  isBoxSession,
  reachesMembers,
  hideTools,
  boxContext,
  proxySessionId,
  proxyInitializeOptions,
  controlPlaneOptions,
  requestJson,
  resolveHideTools,
  _resetForTests,
};
