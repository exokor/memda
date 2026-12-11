'use strict';

// Owner resolution + forwarding for session-memory reads.
//
// The defect this module fixes: `GET /api/ctm/session-memory/context` answered from THIS machine
// only, so a session that lives on another pool member came back as a well-formed EMPTY envelope
// with no hint that it exists elsewhere. The hub resolution order is:
//   (a) the directory (`getMirrorSessionMachine`) names an owner -> forward ONE GET to that owner;
//   (b) else read locally                                       -> hit: label it and return;
//   (c) else probe every dialable member IN PARALLEL under one deadline; first non-empty answer wins;
//   (d) else found:false + `searched`, naming self and every member with a status.
//
// Every forwarded request carries `scope=local`: a receiver never forwards again. That is
// the no-recursion invariant, and this module is its single owner.
//
// No new ports and no new trust: the forward leg is the existing peer-bearer HTTP leg
// (lib/remote-machine-proxy.js `forwardMachineHttp`), and the receiving route admits it with
// `{ peerControl: true }`. All external calls go through the injectable
// `deps` object below; production defaults are loaded lazily via require, so requiring this module
// from a unit test never wires the machine registry, the proxy or the identity store.

const os = require('node:os');

const { boolFlag, createEnvFlags } = require('./env-flags');
// RRF: the ONE reciprocal-rank damping constant the repo already shares with the
// in-process fusion (lib/session-search-fusion.js:6-21) — imported, never re-typed.
const { DEFAULT_RRF_K } = require('./session-search-fusion');
// the one scatter-gather (a leaf module, shared with lib/fleet-session-lists.js).
const { fanOutMembers } = require('./fleet-fanout');
// On a box, a sibling's row `url` is the HUB's ssh forward, so the DEFAULT rows this
// module fans out over are run through `directRows` — a row with a pinned LAN https address is
// presented at that address and as dialable, and a coordinator's rows are handed back unchanged.
const { directRows } = require('./peer-direct-rows');
// Every machine
// NAME this module publishes (`machine_name`) is the ONE label policy — never an instance id.
const { ownerNameOf, machineOwnerName, ANOTHER } = require('./machine-owner-label');
// The durable old->new id
// graph. A session whose mirror names a machine's retired id is found on the box now at the new id. A
// leaf module — no cycle.
const { canonicalMachineId } = require('./machine-identity-continuity');

const SESSION_OWNER_FORWARD_TIMEOUT_MS = 10_000; // = remote-machine-proxy DEFAULT_TIMEOUT_MS
const SESSION_PROBE_DEADLINE_MS = 5_000;
const POOL_SEARCH_MEMBER_DEADLINE_MS = 5_000;
// Both fan-out
// deadlines wait for the slowest MEASURED member (4 RTO, ceiling 20 s); the two constants above (or an
// injected deadline) stay the floor, so a good link behaves exactly as before.
const MEMBER_DEADLINE_BUDGET = Object.freeze({ rtts: 4, ceilingMs: 20_000 });

/** One fan-out's deadline — the slowest measured member's budget, never below `floorMs`. */
function fanoutBudgetMs(machines, floorMs) {
  const lqWiring = require('./link-quality-wiring');
  return (Array.isArray(machines) ? machines : []).reduce(
    (max, row) => Math.max(max, lqWiring.linkBudgetMs(row && row.instanceId, floorMs, MEMBER_DEADLINE_BUDGET)),
    Number(floorMs) || 0,
  );
}

const SESSION_CONTEXT_PATHNAME = '/api/ctm/session-memory/context';
const POOL_SEARCH_PATHNAME = '/api/ctm/session-memory/search';
const POOL_SEARCH_DEFAULT_LIMIT = 10;
const POOL_FLAG = 'CTM_SESSION_CONTEXT_POOL';

// A machine display name is never fabricated and never an id: the ONE label policy reads the
// registry's `ownerLabel`/display name, then the name the directory reported, and answers the fixed
// word `another machine` when it has no row for the id.
function machineLabel(machine) {
  return ownerNameOf(machine, { fallback: ANOTHER });
}

/**
 * the pool flag, default ON in source (`!== '0'`), read through the one truthiness parser
 * (lib/env-flags.js — flag-lint forbids raw `process.env.CTM_*` reads outside it). An injected env
 * object (tests) is parsed by the same core, never by a second hand-rolled parser.
 */
function poolEnabled(env = process.env) {
  if (!env || env === process.env) return boolFlag(POOL_FLAG, true);
  return createEnvFlags({ env, warn: () => {} }).boolFlag(POOL_FLAG, true);
}

/**
 * Who owns `sessionId`, as seen from THIS CTM (identity -> location, then route).
 *
 * @returns {{owner: 'self'} | {owner: 'machine', machine: object} | {owner: 'unknown'}}
 * deps: { isLocalOwner?(id): boolean, getMirrorSessionMachine?(id), findMachine?(instanceId) }
 */
function locateSessionOwner(sessionId, deps = {}) {
  const id = String(sessionId == null ? '' : sessionId).trim();
  if (!id) return { owner: 'unknown' };
  if (typeof deps.isLocalOwner === 'function' && deps.isLocalOwner(id)) return { owner: 'self' };
  const getMirror = deps.getMirrorSessionMachine;
  const mirror = typeof getMirror === 'function' ? getMirror(id) : null;
  if (!mirror || !mirror.machineInstanceId) return { owner: 'unknown' };
  // The mirror names the machine the session was written on; after a genuine re-key that
  // id is retired, so resolve it onto the box's CURRENT row before matching. No proof -> id unchanged.
  const machineId = canonicalMachineId(String(mirror.machineInstanceId));
  const find = typeof deps.findMachine === 'function' ? deps.findMachine(machineId) : null;
  // No registry row: still name the owner the directory reported (its forward will fail as
  // `machine_unreachable` — a named failure, never a silent empty answer).
  return {
    owner: 'machine',
    machine: find || {
      instanceId: machineId,
      displayName: String(mirror.machineName || ''),
      health: String(mirror.health || 'unknown'),
    },
  };
}

/**
 * hub order. `args` is the same object the context route builds today
 * (lib/ctm-session-context-api.js), plus `scope`.
 *
 * Returns the local/owner context object with `location`, or
 * `{ ok: true, found: false, sessions: [], messages: [], searched: [{ machine_id, machine_name, status }] }`,
 * or `null` when the local read was deferred (the caller renders today's deferred envelope).
 *
 * deps: { readLocal(args) -> Promise<context|null>, forward(request) -> forwardMachineHttp result,
 *         getMirrorSessionMachine(id), machineRows(), findMachine(id), localIdentity(), isLocalOwner(id),
 *         now(), setTimeoutFn, clearTimeoutFn, probeDeadlineMs }
 */
async function readSessionContextAnywhere({ args = {}, excludeMachineId = '', env = process.env } = {}, deps = {}) {
  const d = resolveDeps(deps);
  const exclude = String(excludeMachineId || '').trim();
  const ids = sessionIdsOf(args);

  // Multi-id (or id-less) requests keep today's LOCAL-ONLY behaviour: the pool path resolves ONE session id
  // (the single-session read is the measured case). The answer is still labelled, so a
  // caller can always see which machine answered.
  if (ids.length !== 1) {
    const local = await d.readLocal(args);
    if (local == null) return null; // deferred off-thread read — today's deferred envelope
    return { ...local, location: selfLocation(d, 'local') };
  }

  const sessionId = ids[0];
  const pool = poolEnabled(env);
  const scopeLocal = String(args.scope || '').trim() === 'local';
  // (a): the directory names an owner that is not the caller -> forward ONE GET to it.
  if (pool && !scopeLocal) {
    const located = locateSessionOwner(sessionId, {
      isLocalOwner: d.isLocalOwner,
      getMirrorSessionMachine: d.getMirrorSessionMachine,
      findMachine: d.findMachine,
    });
    if (located.owner === 'machine' && located.machine.instanceId !== exclude) {
      return forwardToMachine(located.machine, args, d, 'owner');
    }
  }

  // (b): read locally.
  const local = await d.readLocal(args);
  if (local == null) return null;
  if (hasSessions(local)) {
    // A local hit whose items arrived through transcript replication — the reader
    // stamps `replica_origin` when the session's ONLY ingest cursors are `peer-sync:<origin>:<session>`
    // rows — is not an owner hit. This machine holds a COPY, so the owner is asked instead and the
    // copy is served only when the owner cannot be reached, labelled as the copy it is.
    const origin = replicaOriginOf(local);
    if (!origin) return { ...local, location: selfLocation(d, 'local') };
    // `scope=local` is a caller saying "this machine's copy": served as-is, still labelled a replica.
    if (!pool || scopeLocal) return replicaAnswer(local, d, origin, []);
    const originRow = d.findMachine(origin);
    const owner = replicaOwnerMachine(sessionId, origin, exclude, d, originRow);
    if (!owner) return replicaAnswer(local, d, origin, [ownerEntry(origin, originRow, 'skipped')]);
    const attempt = await attemptForward(owner, args, d);
    if (attempt.error) return replicaAnswer(local, d, origin, [ownerEntry(origin, owner, attempt.status)]);
    return withLocation(attempt.body, owner, 'owner');
  }

  // (c)/(d). `scope=local` and a disabled pool both stop here: no forward, no probe.
  if (!pool || scopeLocal) return missEnvelope([selfEntry(d, 'miss')]);
  const members = otherMembers(d, exclude);
  const probe = await probeMembers(members.filter(isDialable), args, d);
  if (probe.hit) return probe.hit;
  return missEnvelope(searchedEntries(d, members, probe.statuses));
}

/**
 * pool search + merge. The LOCAL search always runs (it is the only leg that is always
 * authoritative); every DIALABLE member is asked ONCE, in parallel, with `scope=local`, all under ONE deadline — a straggler is reported `timeout`, never
 * waited for. Partial results are the contract: a member that fails is a per-machine
 * status, and the merged answer still comes back.
 *
 * Returns `{ ok: true, results, machines }` (machines with self FIRST and every member named with its
 * status), or `null` when the local read was deferred (the caller renders today's deferred envelope).
 * Deliberately carries no wall clock (`ms`) in the result: nothing downstream may branch on latency.
 *
 * deps: { searchLocal(args) -> Promise<{ results }|null>, forward(request), machineRows(), findMachine,
 *         localIdentity(), setTimeoutFn, clearTimeoutFn, searchDeadlineMs }
 */
async function searchSessionsAnywhere({
  query = '', limit, excludeMachineId = '', scope = '', env = process.env,
} = {}, deps = {}) {
  const d = resolveDeps(deps);
  const cap = clampSearchLimit(limit);
  const local = await d.searchLocal({ query, limit: cap });
  if (local == null) return null; // deferred off-thread search — today's deferred envelope
  const localRows = Array.isArray(local.results) ? local.results : [];
  const self = d.localIdentity();
  const selfEntry = {
    machine_id: String(self.instanceId || ''),
    machine_name: String(self.displayName || ''),
    status: 'ok',
    count: localRows.length,
  };
  const selfList = {
    machine_id: selfEntry.machine_id,
    machine_name: selfEntry.machine_name,
    owner: true,
    rows: localRows,
  };
  const pool = poolEnabled(env);
  const scopeLocal = String(scope || '').trim() === 'local';
  const members = otherMembers(d, excludeMachineId);
  // `scope=local`: no fan-out. The answer is still labelled, so self is always the first machine.
  if (!pool || scopeLocal) {
    return withLocalEnvelope(local, fusePoolResults([selfList], { limit: cap }), [selfEntry]);
  }
  const fanout = await searchMembers(members.filter(isDialable), { query, limit: cap }, d);
  const machines = [selfEntry];
  for (const row of members) {
    // Never dialled (disabled/unreachable) is `skipped`, exactly like the context probe's `searched`.
    const status = isDialable(row) ? (fanout.statuses.get(row.instanceId) || 'timeout') : 'skipped';
    const entry = {
      machine_id: String(row.instanceId || ''),
      machine_name: machineLabel(row),
      status,
      count: fanout.counts.get(row.instanceId) || 0,
    };
    // a link-only member is named as reached over the relay, exactly as in the context `searched`.
    if (row.via) entry.via = String(row.via);
    // The same reason vocabulary on the search fan-out's skipped entries.
    if (status === 'skipped') Object.assign(entry, skipReasonOf(row));
    machines.push(entry);
  }
  return withLocalEnvelope(local, fusePoolResults([selfList, ...fanout.lists], { limit: cap }), machines);
}

// "what does not change": the local search envelope (op, query, db_path, active_source, …) is
// kept as is; only `results` (now fused) and `count` change, and `machines` is added.
function withLocalEnvelope(local, results, machines) {
  const envelope = { ...local, ok: local.ok !== false, results, machines };
  if (Object.prototype.hasOwnProperty.call(local, 'count')) envelope.count = results.length;
  return envelope;
}

/**
 * rank fusion over per-source rank order. Each list is `{ machine_id, machine_name, owner,
 * rows }` with `rows` ALREADY in that machine's rank order; `score(row) = Σ 1/(k + rank)` (rank
 * 1-based), so a row several machines found scores higher than the same row found once.
 *
 * Dedup key is `${session_id}\u0000${content_hash}`: the OWNER's row wins the copy (its text
 * is the one the session's own machine wrote), otherwise the higher-scoring one; scores always add.
 * A row the reader marked `replica_origin` is a COPY, so it never displaces a machine
 * that holds the item itself, and a surviving replica row carries `stale:true`.
 * Output is sorted by score desc — ties broken deterministically (machine_id, session_id,
 * message_index, content_hash) so a list reorder can never reorder the answer — sliced to `limit`,
 * and every row carries a `machine_id`/`machine_name` (its own attribution when it already has one —
 * a hub's answer already names the machine each row came from — else the list's) plus its 0-based
 * output position as `rank` (order-preserving downstream consumers keep the fusion order).
 * Pure and deterministic: no clock, no I/O, no mutation of the input rows.
 */
function fusePoolResults(lists, { limit, k = DEFAULT_RRF_K } = {}) {
  const damping = Number.isFinite(Number(k)) && Number(k) >= 0 ? Number(k) : DEFAULT_RRF_K;
  const merged = new Map();
  for (const list of Array.isArray(lists) ? lists : []) {
    if (!list || typeof list !== 'object') continue;
    const machineId = String(list.machine_id == null ? '' : list.machine_id);
    const machineName = String(list.machine_name == null ? '' : list.machine_name);
    const owner = list.owner === true;
    const rows = Array.isArray(list.rows) ? list.rows : [];
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      const contribution = 1 / (damping + (index + 1));
      const replica = isReplicaRow(row);
      const placed = {
        ...row,
        // The row's OWN attribution wins when it has one (a hub's answer already names the machine
        // each row came from); the list's machine is the label for a row that carries none.
        machine_id: rowMachineId(row, machineId),
        machine_name: rowMachineName(row, machineName),
        ...(replica ? { stale: true } : {}),
      };
      const key = fuseKey(row);
      const existing = merged.get(key);
      if (!existing) {
        merged.set(key, {
          row: placed, score: contribution, contribution, owner: owner && !replica, machineId, replica,
        });
        continue;
      }
      existing.score += contribution; // a row several lists carried adds every contribution
      // A replica copy of an item never beats a machine that holds the item itself —
      // the owner's row wins the duplicate whichever order the two arrived in.
      if (existing.replica !== replica) {
        if (existing.replica) {
          existing.row = placed;
          existing.owner = owner;
          existing.contribution = contribution;
          existing.machineId = machineId;
          existing.replica = false;
        }
        continue;
      }
      if (owner && !replica && !existing.owner) {
        existing.row = placed;
        existing.owner = true;
        existing.contribution = contribution;
        existing.machineId = machineId;
      } else if (!owner && !existing.owner
        && (contribution > existing.contribution
          || (contribution === existing.contribution && machineId < existing.machineId))) {
        existing.row = placed;
        existing.contribution = contribution;
        existing.machineId = machineId;
      }
    }
  }
  const entries = [...merged.values()];
  entries.sort((a, b) => (b.score - a.score)
    || cmpText(a.row.machine_id, b.row.machine_id)
    || cmpText(a.row.session_id, b.row.session_id)
    || (toSortNumber(a.row.message_index) - toSortNumber(b.row.message_index))
    || cmpText(a.row.content_hash, b.row.content_hash));
  const n = Number(limit);
  const capped = Number.isFinite(n) && n >= 0 ? Math.trunc(n) : entries.length;
  return entries.slice(0, capped).map((entry, index) => ({ ...entry.row, rank: index }));
}

/** A row that already names its machine keeps that name; otherwise it inherits the list's. Pure. */
function rowMachineId(row, listMachineId) {
  const own = row && row.machine_id != null ? String(row.machine_id) : '';
  return own || listMachineId;
}

function rowMachineName(row, listMachineName) {
  const own = row && row.machine_id != null && String(row.machine_id) !== '' ? String(row.machine_name == null ? '' : row.machine_name) : '';
  return own || listMachineName;
}

/** dedup key: one row per (session, content). Pure. */
function fuseKey(row) {
  const sessionId = row && row.session_id != null ? row.session_id : '';
  const contentHash = row && row.content_hash != null ? row.content_hash : '';
  return `${String(sessionId)}\u0000${String(contentHash)}`;
}

/** Locale-independent string order (never `localeCompare`: its result depends on the host locale). */
function cmpText(a, b) {
  const x = String(a == null ? '' : a);
  const y = String(b == null ? '' : b);
  if (x < y) return -1;
  return x > y ? 1 : 0;
}

function toSortNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
}

/**
 * one request per
 * dialable member, all in flight at once, under ONE deadline. The scatter-gather itself now lives
 * in the leaf lib/fleet-fanout.js `fanOutMembers` — this is the caller that gives it the pool-search
 * leg (pathname, `scope=local` query, envelope parser), the search deadline and the member label.
 */
function searchMembers(machines, args, d) {
  return fanOutMembers(machines, {
    pathname: POOL_SEARCH_PATHNAME,
    search: buildSearchParams(args),
    parse: (result) => parseSearchEnvelope(result, args.limit),
  }, {
    forward: d.forward,
    // a link-only member (no registry row) is dialled over the relay lane, in the same fan-out.
    legFor: laneFor(d),
    setTimeoutFn: d.setTimeoutFn,
    clearTimeoutFn: d.clearTimeoutFn,
    deadlineMs: fanoutBudgetMs(machines, d.searchDeadlineMs),
    label: machineLabel,
  });
}

/**
 * A member's answer -> `{ error: false, rows }` | `{ error: true, status }`. Success is a 2xx JSON
 * object carrying a `results` array; an over-long list is CAPPED (the member answered truthfully, its
 * tail is simply beyond what this caller asked for). Anything else — non-2xx, malformed JSON, a body
 * without `results` — is a named per-machine `error`, never a throw and never a silent empty answer.
 */
function parseSearchEnvelope(result, limit) {
  if (!result || result.ok !== true) {
    return { error: true, status: result && result.code === 'machine_unreachable' ? 'unreachable' : 'error' };
  }
  if (!(Number(result.status) >= 200 && Number(result.status) < 300)) return { error: true, status: 'error' };
  let body;
  try {
    body = JSON.parse(String(result.text == null ? '' : result.text));
  } catch {
    /* expected: a non-JSON member body is reported as status 'error', never thrown at the caller */
    return { error: true, status: 'error' };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.results)) {
    return { error: true, status: 'error' };
  }
  const cap = clampSearchLimit(limit);
  return { error: false, status: 'ok', rows: body.results.slice(0, cap) };
}

/** an outbound search re-encodes the read with `scope=local` — the receiver never fans out. */
function buildSearchParams({ query, limit } = {}) {
  const params = new URLSearchParams();
  params.set('q', String(query == null ? '' : query));
  params.set('limit', String(clampSearchLimit(limit)));
  params.set('scope', 'local');
  return `?${params.toString()}`;
}

/** A search limit is a positive whole row count; junk/absent falls back to the pool default. */
function clampSearchLimit(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return POOL_SEARCH_DEFAULT_LIMIT;
  return Math.min(Math.trunc(n), 1000);
}

//
// (a) — forward to the owner
//

async function forwardToMachine(machine, args, d, source) {
  const parsed = await attemptForward(machine, args, d);
  if (parsed.error) {
    // (a) forward failure. The stale-replica fallback lives in readSessionContextAnywhere;
    // here the failure is named (the machine, and why), never a silent empty envelope.
    return missEnvelope([ownerEntry(machine.instanceId, machine, parsed.status)]);
  }
  return withLocation(parsed.body, machine, source);
}

/** One GET to `machine` and the envelope verdict — the owner attempt reads the failure itself. */
function attemptForward(machine, args, d) {
  return d.forward({
    machine,
    pathname: SESSION_CONTEXT_PATHNAME,
    search: buildForwardSearch(args),
    method: 'GET',
  }).then((result) => parseForwardedEnvelope(result));
}

//
// replica as stale-if-error
//

/** the origin the shared reader stamped on a replicated session ('' = this machine ingested it). */
function replicaOriginOf(local) {
  const session = Array.isArray(local && local.sessions) ? local.sessions[0] : null;
  return String((session && session.replica_origin) || '').trim();
}

/** a search row the reader marked as a copy of another machine's record. Pure. */
function isReplicaRow(row) {
  return String((row && row.replica_origin) || '') !== '';
}

/**
 * who to ask for the replica's own machine. The directory (`getMirrorSessionMachine`) is the
 * fleet's naming authority and (a) already forwards to what it names without a registry row; the
 * registry row whose `instanceId` IS the replica's origin is the fallback, and only when dialable.
 * `null` means no owner can be reached — the copy is then served, labelled, with that named.
 */
function replicaOwnerMachine(sessionId, origin, exclude, d, originRow) {
  const located = locateSessionOwner(sessionId, {
    isLocalOwner: d.isLocalOwner,
    getMirrorSessionMachine: d.getMirrorSessionMachine,
    findMachine: d.findMachine,
  });
  if (located.owner === 'machine' && String(located.machine.instanceId) !== exclude) return located.machine;
  const instanceId = String((originRow && originRow.instanceId) || '');
  // The origin row is the machine's CURRENT row; compare it against the origin's
  // canonical id, so a replica written under a retired id still resolves to its box.
  if (instanceId && instanceId === canonicalMachineId(String(origin)) && instanceId !== exclude && isDialable(originRow)) return originRow;
  return null;
}

/** the `searched` row for the machine an read could not reach (named when known). */
function ownerEntry(origin, row, status) {
  const named = row && String(row.instanceId || '') === String(origin) ? row : null;
  const entry = {
    machine_id: String(origin),
    // An id with no row at all reads `another machine` — never the id.
    machine_name: named ? machineLabel(named) : ownerNameOf({ instanceId: String(origin) }, { fallback: ANOTHER }),
    status,
  };
  // A `skipped` owner entry names its reason too — the row's own when known, else `never_seen`
  // (an owner that was never in the registry is not "unreachable", it was never seen).
  if (status === 'skipped') Object.assign(entry, named ? skipReasonOf(named) : { reason: 'never_seen', detail: 'never_seen' });
  return entry;
}

/**
 * the caller gets THIS machine's copy, labelled as the copy it is. `searched` names the owner
 * that could not be reached, and is absent when there was no owner to name (`scope=local`, where the
 * caller asked for this machine's copy on purpose).
 */
function replicaAnswer(local, d, origin, searched) {
  const self = d.localIdentity();
  const answer = {
    ...local,
    location: {
      machine_id: String(self.instanceId || ''),
      machine_name: String(self.displayName || ''),
      source: 'replica',
      stale: true,
      origin: String(origin),
    },
  };
  if (Array.isArray(searched) && searched.length) answer.searched = searched;
  return answer;
}

//
// (c) — the deadline-bounded parallel probe
//

/** One request per dialable member, all in flight at once; the first non-empty answer wins. */
function probeMembers(machines, args, d) {
  const statuses = new Map();
  if (!machines.length) return Promise.resolve({ hit: null, statuses });
  const search = buildForwardSearch(args);
  return new Promise((resolve) => {
    let settled = false;
    let pending = machines.length;
    let timer = null;
    const settle = (hit) => {
      if (settled) return;
      settled = true;
      if (timer) d.clearTimeoutFn(timer);
      // Snapshot: a late answer after the deadline must not rewrite what we already reported.
      resolve({ hit, statuses: new Map(statuses) });
    };
    // bound the whole fan-out, never wait for a straggler.
    timer = d.setTimeoutFn(() => settle(null), fanoutBudgetMs(machines, d.probeDeadlineMs));
    if (timer && typeof timer.unref === 'function') timer.unref();
    // Every member answering before the deadline ends the probe at once (no gratuitous 5 s wait).
    const note = (machineId, status) => {
      statuses.set(machineId, status);
      pending -= 1;
      if (pending === 0) settle(null);
    };
    const legFor = laneFor(d);
    for (const machine of machines) {
      statuses.set(machine.instanceId, 'timeout');
      Promise.resolve()
        .then(() => legFor(machine)({
          machine,
          pathname: SESSION_CONTEXT_PATHNAME,
          search,
          method: 'GET',
        }))
        .then((result) => {
          const parsed = parseForwardedEnvelope(result);
          if (parsed.error) {
            note(machine.instanceId, parsed.status);
            return;
          }
          if (hasSessions(parsed.body)) {
            statuses.set(machine.instanceId, 'ok');
            settle(withLocation(parsed.body, machine, 'owner'));
            return;
          }
          note(machine.instanceId, 'miss');
        })
        .catch(() => {
          /* HANDLE: one member's failure is a per-machine status in `searched`, never thrown */
          note(machine.instanceId, 'error');
        });
    }
  });
}

//
// Envelope helpers
//

/**
 * A forwarded result -> `{ error: false, body }` | `{ error: true, status }`. Success is a 2xx with
 * a JSON object body (the owner's answer is authoritative, even when it is itself a miss).
 */
function parseForwardedEnvelope(result) {
  if (!result || result.ok !== true) {
    return { error: true, status: result && result.code === 'machine_unreachable' ? 'unreachable' : 'error' };
  }
  if (!(Number(result.status) >= 200 && Number(result.status) < 300)) return { error: true, status: 'error' };
  let body;
  try {
    body = JSON.parse(String(result.text == null ? '' : result.text));
  } catch {
    /* expected: a non-JSON member body is reported as status 'error', never thrown at the caller */
    return { error: true, status: 'error' };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: true, status: 'error' };
  return { error: false, body };
}

function hasSessions(result) {
  return Array.isArray(result && result.sessions) && result.sessions.length > 0;
}

function withLocation(body, machine, source) {
  return {
    ...body,
    location: {
      machine_id: String(machine.instanceId || ''),
      machine_name: machineLabel(machine),
      source,
      stale: false,
    },
  };
}

function missEnvelope(searched) {
  return { ok: true, found: false, sessions: [], messages: [], searched };
}

/**
 * the receiver never forwards again — every outbound request re-encodes the read params with
 * `scope=local`. Route-level params (`scope`, and the `ref` alias) are never forwarded.
 */
function buildForwardSearch(args = {}) {
  const params = new URLSearchParams();
  const set = (key, value) => {
    if (value === undefined || value === null || value === '') return;
    params.set(key, String(value));
  };
  set('session_id', args.session_id);
  if (Array.isArray(args.session_ids)) {
    for (const id of args.session_ids) {
      const value = String(id == null ? '' : id).trim();
      if (value) params.append('session_id', value);
    }
  }
  set('limit', args.limit);
  set('turn_limit', args.turn_limit);
  set('byte_limit', args.byte_limit);
  set('deadline_ms', args.deadline_ms);
  set('direction', args.direction);
  set('cursor', args.cursor);
  set('payload_byte_limit', args.payload_byte_limit);
  if (args.include_raw) params.set('include_raw', '1');
  if (args.dedupe === false) params.set('no_dedupe', '1');
  set('format', args.format);
  set('projection', args.projection);
  params.set('scope', 'local');
  return `?${params.toString()}`;
}

//
// Targets / labels
//

/**
 * the LIVE hub-link members a dial may also reach — this box's connected hubs plus the members
 * their hello rosters name (lib/hub-bridge-box.js `liveHubMembers()`), kept when they are pool members
 * this machine does not ALREADY know as a registry row. Pure: the raw list, the local id, the
 * registry ids and the pool predicate are all passed in, so the filter is testable without a hub.
 *
 * TRUST (revised): a hub's OWN identity arrives
 * `connected:true` (its CONTROL link is admitted only on a peer-control socket authenticated by the
 * pool credential — lib/ws/hub-bridge.js header, lib/auth-rules.js `peerControl`), the same trust
 * `hub_machine_state {machine:<hub id>}` already relies on — so it is admitted WITHOUT the
 * `isMember` check. A switched machine's NEW ids are live inbound links but
 * are NOT in `machine-pool.json` members, so a membership filter would have enumerated nothing. An id
 * learned only from a hub's hello ROSTER still requires `machine-pool.isMember` (a hub may name
 * machines this box's pool does not own).
 *
 * @param {Array<{instanceId:string, displayName?:string, connected?:boolean}>} raw  `hub-bridge-box.liveHubMembers()` rows
 * @param {{selfId?:string, registryIds?:Set<string>, isMember?:(id:string)=>boolean}} opts
 * @returns {Array<{instanceId:string, displayName:string, via:'hub_link'}>}
 */
function liveMemberRows(raw, { selfId = '', registryIds = new Set(), isMember = () => false } = {}) {
  const self = String(selfId == null ? '' : selfId);
  const seen = new Set([...registryIds].map((id) => String(id)));
  const out = [];
  for (const m of Array.isArray(raw) ? raw : []) {
    const id = String((m && m.instanceId) || '').trim();
    if (!id || id === self || seen.has(id)) continue; // self / already a registry row / a duplicate link
    // A hub's OWN identity (`connected:true`) is trusted by its peer-control link; a roster-only id is
    // admitted only when this machine's pool owns it (see the trust note above).
    if (m.connected !== true && isMember(id) !== true) continue;
    seen.add(id);
    out.push({ instanceId: id, displayName: String((m && m.displayName) || ''), via: 'hub_link' });
  }
  return out;
}

/** The mirror rows that are NOT this machine and NOT the caller's (`excludeMachineId`). */
function otherMembers(d, exclude) {
  const self = String(d.localIdentity().instanceId || '');
  const excludeId = String(exclude == null ? '' : exclude);
  const rows = (d.machineRows() || []).filter((row) => row
    && row.instanceId
    && String(row.instanceId) !== self
    && String(row.instanceId) !== excludeId);
  const ids = new Set(rows.map((row) => String(row.instanceId)));
  // registry rows ∪ live hub-link members. A live member row is dialable by construction (the
  // link is up) and carries `via:'hub_link'`, which selects the relay leg in `laneFor` below.
  const live = typeof d.liveMembers === 'function' ? (d.liveMembers() || []) : [];
  for (const m of live) {
    const id = String((m && m.instanceId) || '');
    if (!id || id === self || id === excludeId || ids.has(id)) continue;
    ids.add(id);
    rows.push({ instanceId: id, displayName: String((m && m.displayName) || ''), via: 'hub_link', enabled: true, health: 'reachable' });
  }
  return rows;
}

/** the per-member dial leg — a hub-link member is reached over the relay, every other row over HTTP. */
function laneFor(d) {
  const relay = typeof d.relayForward === 'function' ? d.relayForward : d.forward;
  return (machine) => ((machine && machine.via === 'hub_link') ? relay : d.forward);
}

/** The mesh's dialable rule (lib/hub-bridge-mesh.js `_dialable`): enabled and proved reachable. */
function isDialable(row) {
  if (!row) return false;
  if (row.enabled === false || row.enabled === 0) return false;
  return String(row.health || '') === 'reachable';
}

/**
 * WHY a row was never dialled — one reason code plus the facts
 * behind it, read from the row's own view (`remote-machine-catalog.machineRows()`: `enabled`,
 * `healthDetail`, `lastSeenAt`, `peer`). Pure, no I/O. Every `skipped` entry names one of these, so
 * a bare `skipped` can never reach a caller again.
 *
 * @param {object} row  a machine view row
 * @returns {{reason:string, detail:string, since?:string, observed_instance_id?:string}}
 */
function skipReasonOf(row) {
  const r = row && typeof row === 'object' ? row : {};
  const detail = String(r.healthDetail || '').trim();
  const observed = r.peer && typeof r.peer === 'object' ? String(r.peer.observedInstanceId || '').trim() : '';
  const lastSeen = Number(r.lastSeenAt || 0) || 0;
  const iso = (ms) => (ms > 0 ? new Date(ms).toISOString() : '');
  if (r.enabled === false || r.enabled === 0) return { reason: 'disabled', detail: detail || 'disabled' };
  if (detail === 'identity_changed') {
    const out = { reason: 'identity_changed', detail: observed ? `identity_changed: ${observed}` : 'identity_changed' };
    if (observed) out.observed_instance_id = observed;
    const observedAt = r.peer && Number(r.peer.observedAt) > 0 ? Number(r.peer.observedAt) : lastSeen;
    const since = iso(observedAt);
    if (since) out.since = since;
    return out;
  }
  if (detail === 'superseded') return { reason: 'superseded', detail: 'superseded' };
  if (!lastSeen) return { reason: 'never_seen', detail: 'never_seen' };
  const since = iso(lastSeen);
  return { reason: 'unreachable', detail: `unreachable since ${since}`, since };
}

function searchedEntries(d, members, statuses, reasons) {
  const entries = [selfEntry(d, 'miss')];
  for (const row of members) {
    const status = statuses.get(row.instanceId) || 'skipped'; // never dialled (disabled/unreachable)
    const entry = {
      machine_id: String(row.instanceId || ''),
      machine_name: machineLabel(row),
      status,
    };
    // a link-only member is named as reached over the relay, so a caller can tell the two apart.
    if (row.via) entry.via = String(row.via);
    // A skipped entry NEVER goes out bare — it carries the reason and the facts behind it.
    if (status === 'skipped') Object.assign(entry, (reasons && reasons.get(row.instanceId)) || skipReasonOf(row));
    entries.push(entry);
  }
  return entries;
}

function selfEntry(d, status) {
  const self = d.localIdentity();
  return { machine_id: String(self.instanceId || ''), machine_name: String(self.displayName || ''), status };
}

function selfLocation(d, source) {
  const self = d.localIdentity();
  return {
    machine_id: String(self.instanceId || ''),
    machine_name: String(self.displayName || ''),
    source,
    stale: false,
  };
}

function sessionIdsOf(args = {}) {
  const out = [];
  const push = (value) => {
    const id = String(value == null ? '' : value).trim();
    if (id && !out.includes(id)) out.push(id);
  };
  if (Array.isArray(args.session_ids)) args.session_ids.forEach(push);
  push(args.session_id);
  return out;
}

//
// deps
//

let _localIdentityMemo = null;

/** The SAME lazy identity module lib/remote-machine-proxy.js `_localInstanceId` uses (reused). */
function productionLocalIdentity() {
  if (_localIdentityMemo) return _localIdentityMemo;
  let instanceId = '';
  try {
    const identity = require('./instance-identity-access').getInstanceIdentity({ required: false });
    instanceId = String((identity && identity.instanceId) || '');
  } catch {
    /* expected: identity is not minted before the DB is open — an unknown local id is honest */
    instanceId = '';
  }
  let displayName = '';
  try {
    displayName = String(os.hostname() || '');
  } catch {
    /* expected: os.hostname() is best-effort — an empty display name never blocks a read */
    displayName = '';
  }
  // This machine's own label comes from its own `machine_self.display_name` through the
  // ONE policy, with the OS hostname only as the last resort — never `os.hostname()` outright.
  displayName = machineOwnerName(instanceId, { fallback: displayName });
  _localIdentityMemo = { instanceId, displayName };
  return _localIdentityMemo;
}

/**
 * production dep: the live hub-link members, read through lib/hub-bridge-box.js `liveHubMembers()`
 * and kept by the trust rule in `liveMemberRows` — a connected hub's OWN id (its peer-control link is
 * the credential) needs no pool membership; a roster-only id still needs `machine-pool.isMember` — for
 * members no registry row already names. Every source is lazily required and fails soft: an unavailable
 * hub map, pool or catalog contributes no link-only member.
 */
function productionLiveMembers() {
  let raw = [];
  try {
    raw = require('./hub-bridge-box').liveHubMembers() || [];
  } catch {
    // REPORT via the empty list: no readable hub map means no link-only member this read.
    raw = [];
  }
  let isMember = () => false;
  try {
    const pool = require('./machine-pool').getMachinePool();
    if (pool && typeof pool.isMember === 'function') isMember = (id) => pool.isMember(id) === true;
  } catch {
    // REPORT via the false predicate: an unavailable pool means no link-only member is enumerable.
    isMember = () => false;
  }
  let registryIds = new Set();
  try {
    registryIds = new Set((require('./remote-machine-catalog').machineRows() || [])
      .map((row) => String((row && row.instanceId) || '')));
  } catch {
    // REPORT via the empty set: an unreadable registry means every live member stands alone.
    registryIds = new Set();
  }
  return liveMemberRows(raw, { selfId: productionLocalIdentity().instanceId, registryIds, isMember });
}

/**
 * production dep: dial ONE link-only member through the SAME relay call `hub_machine_state` uses
 * (lib/hub-bridge-box.js `call`). The read params are re-encoded for the relay op — `session.context`
 * for a context read, `session.search` for a search — and the answer is normalized to the
 * `forwardMachineHttp` result shape the fan-out already parses, so nothing downstream changes.
 */
function productionRelayForward(request) {
  const machine = request && request.machine;
  const instanceId = String((machine && machine.instanceId) || '');
  const pathname = String((request && request.pathname) || '');
  const params = new URLSearchParams(String((request && request.search) || '').replace(/^\?/, ''));
  const isSearch = pathname === POOL_SEARCH_PATHNAME;
  const args = isSearch
    ? { query: params.get('q') || '', limit: clampSearchLimit(params.get('limit')) }
    : relayContextArgs(params);
  return require('./hub-bridge-box').call({
    op: isSearch ? 'session.search' : 'session.context',
    machine: instanceId,
    args,
    deadlineMs: Number(request && request.deadlineMs) > 0 ? Number(request.deadlineMs) : undefined,
  }).then((answer) => {
    if (answer && answer.ok === true) {
      return {
        ok: true,
        status: 200,
        contentType: 'application/json',
        text: JSON.stringify(answer.result == null ? {} : answer.result),
      };
    }
    const error = (answer && answer.error) || {};
    return {
      ok: false,
      code: String(error.code || 'machine_unreachable'),
      error: String(error.message || error.code || 'relay failed'),
    };
  });
}

/** A context read's forwarded query -> the relay op's argument names (the op reads its own ref/limits). */
function relayContextArgs(params) {
  const args = {};
  const ref = params.get('session_id');
  if (ref) args.ref = ref;
  for (const key of ['turn_limit', 'byte_limit', 'cursor', 'direction', 'deadline_ms']) {
    const value = params.get(key);
    if (value != null && value !== '') args[key] = value;
  }
  return args;
}

function resolveDeps(deps = {}) {
  return {
    getMirrorSessionMachine: deps.getMirrorSessionMachine
      || ((id) => require('./remote-machine-catalog').getMirrorSessionMachine(id)),
    // The production rows are `directRows(...)` — the box's own registry rows as the fan-out
    // must see them (a pinned LAN address instead of the hub forward). An INJECTED `machineRows` is
    // untouched: a test's own rows are its own.
    machineRows: deps.machineRows || (() => directRows(require('./remote-machine-catalog').machineRows())),
    // The production matcher canonicalises the id it is asked for, so a caller naming a
    // retired id finds the row now pinned under the machine's current id. An injected `findMachine` is
    // untouched (a test's own matcher is its own).
    findMachine: deps.findMachine || ((instanceId) => directRows(require('./remote-machine-catalog').machineRows() || [])
      .find((row) => row && String(row.instanceId) === canonicalMachineId(String(instanceId))) || null),
    forward: deps.forward || ((request) => require('./remote-machine-proxy').forwardMachineHttp({
      ...request,
      deps: { timeoutMs: SESSION_OWNER_FORWARD_TIMEOUT_MS },
    })),
    // a member no registry row names but a live hub CONTROL link reaches is dialled over the relay.
    relayForward: deps.relayForward || productionRelayForward,
    // the live hub-link members this machine's fan-out also tries.
    liveMembers: deps.liveMembers || productionLiveMembers,
    readLocal: deps.readLocal || (() => Promise.reject(new Error('session_context_locator: readLocal is not wired'))),
    searchLocal: deps.searchLocal || (() => Promise.reject(new Error('session_context_locator: searchLocal is not wired'))),
    localIdentity: deps.localIdentity || productionLocalIdentity,
    isLocalOwner: deps.isLocalOwner,
    now: deps.now || (() => Date.now()),
    setTimeoutFn: deps.setTimeoutFn || ((fn, ms) => setTimeout(fn, ms)),
    clearTimeoutFn: deps.clearTimeoutFn || ((timer) => clearTimeout(timer)),
    probeDeadlineMs: Number(deps.probeDeadlineMs) > 0 ? Number(deps.probeDeadlineMs) : SESSION_PROBE_DEADLINE_MS,
    searchDeadlineMs: Number(deps.searchDeadlineMs) > 0
      ? Number(deps.searchDeadlineMs)
      : POOL_SEARCH_MEMBER_DEADLINE_MS,
  };
}

module.exports = {
  poolEnabled,
  locateSessionOwner,
  readSessionContextAnywhere,
  searchSessionsAnywhere,
  fusePoolResults,
  // Shared, never re-typed by lib/fleet-session-lists.js (its fan-out members and its
  // labels must stay exactly this module's rules).
  otherMembers,
  // the pure live-member filter, exported so its pool/self/registry rules are unit-testable.
  liveMemberRows,
  isDialable,
  skipReasonOf,
  machineLabel,
  productionLocalIdentity,
  SESSION_OWNER_FORWARD_TIMEOUT_MS,
  SESSION_PROBE_DEADLINE_MS,
  POOL_SEARCH_MEMBER_DEADLINE_MS,
};
