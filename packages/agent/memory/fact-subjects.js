'use strict';

// The v1 SUBJECT REGISTRATIONS — one
// `registerFactSubject` call per scenario row, and nothing else. Every resolver reads a source that
// already exists in this repo (no install-specific names are spelled here):
//
//   * the local CTM machine registry —  `GET /api/machines`
//     (the read pattern is memory/hub-bridge-client.js:105-111 `fetchStatus`: the shared
//      `resolveApiBaseUrl` from memory/ctm-context-client  + the bearer token);
//   * the worker route registry behind the `memda_list_worker_routes` tool —
//     memory/ctm-context-client (init/01.js:119 `listWorkerRoutes`) joined by
//     llm/worker-routes-result.js:9 `buildWorkerRoutesResult`;
//   * git — `git rev-parse --git-common-dir` of a checkout;
//   * the program store used by the program tools — memory/ctm-context-client `programBoard`
//     (lib/program-tools.js:691 `GET /api/programs/mine/board`);
//   * the integrations' own service list — `registerFactService` (this module exports the re-export).
//
// The store, the lifecycle and the check never branch on a kind or an aspect name; a scenario is the
// DATA below. A resolver that cannot read its source returns null / [] — it never invents a subject.

const path = require('node:path');
const { execFile } = require('node:child_process');
const facts = require('../brain/running-facts');
const { resolveApiBaseUrl } = require('./ctm-context-client');
// The ONE pure
// label policy — a machine subject's display is the label, never the bare id.
const { baseOwnerName, UNNAMED, ANOTHER } = require('@memda/shared/machine-owner-label');

const READ_TIMEOUT_MS = 4000;
// The one subject row that has a single id.
const OWNER_ID = 'owner';
const POOL_ID = 'pool';

// The v1 subject kinds, in registration order. Returned by `registerFactSubjects()` (a second call
// is a no-op returning this same list) and pinned by the `memda_fact kinds` case.
const FACT_SUBJECT_KINDS = Object.freeze([
  'machine', 'route', 'repository', 'branch', 'service', 'owner', 'scope',
]);

function _s(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function _token(env) {
  return env.CTM_TOKEN || env.MEMDA_CTM_TOKEN || env.CTM_API_TOKEN;
}

async function _getJson(url, token) {
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  // A REQUEST deadline, not a recovery timer: `AbortSignal.timeout` owns it inside fetch (the house
  // pattern — telemetry.js:229, embeddings.js:1041), so no `setTimeout` is created — and none has to be
  // cleared on the error path, which is exactly the leak a manual AbortController + timer has to avoid.
  const response = await fetch(url, {
    headers, signal: AbortSignal.timeout(Math.max(1, READ_TIMEOUT_MS)),
  });
  const text = await response.text();
  return text ? JSON.parse(text) : {};
}

function _execFileP(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout) => {
      if (error) reject(error); else resolve(stdout);
    });
  });
}

/**
 * The RAW `GET /api/machines` rows (list or `{machines:[…]}`), or `[]` when there is no CTM to read.
 * The ONE HTTP read for the machine registry: both the resolver's id/display projection
 * (`readMachines`) and the observation adapter build on it, so the base-URL + bearer handling
 * lives in exactly one place. Never throws — an unreachable/older CTM is an empty list.
 */
async function readMachineRows(env = process.env) {
  const base = resolveApiBaseUrl(env);
  if (!base) return [];
  let json;
  try {
    json = await _getJson(`${base}/api/machines`, _token(env));
  } catch {
    // expected: an unreachable/older CTM has no machine registry to read; the caller sees no rows
    return [];
  }
  return Array.isArray(json) ? json : (Array.isArray(json && json.machines) ? json.machines : []);
}

/**
 * The shared ladder over an id ALONE — a REFERENCE to a machine (no row passed), so a name the
 * ladder cannot derive reads "another machine" (ANOTHER). "Unnamed machine" (UNNAMED) is the word a
 * row listed on the Machines page carries, never a bare id's.
 */
function referenceLabel(id) {
  const named = baseOwnerName({ instanceId: id });
  return named === UNNAMED ? ANOTHER : named;
}

/** A machine id + its display names, from `GET /api/machines` (list or `{machines:[…]}`). */
async function readMachines(env = process.env) {
  const list = await readMachineRows(env);
  return list.map((m) => {
    const row = m && typeof m === 'object' ? m : {};
    const id = _s(row.instanceId) || _s(row.instance_id) || _s(row.id) || _s(row.name);
// CTM ships the Machines-page label as `ownerLabel`; the name fields an
    // older CTM spells come next, then the shared ladder over the id. The bare id is never the display.
    // The ladder runs on the id ALONE here (no row field is passed), so its output is a
    // reference to a machine, not a Machines-page row — a name it cannot derive reads "another machine"
    // (ANOTHER), never the row word "Unnamed machine".
    const rowName = _s(row.ownerLabel) || _s(row.displayName) || _s(row.display_name) || _s(row.name);
    const display = rowName || referenceLabel(id);
    return {
      id,
      display: display || id,
      aliases: [_s(row.name), _s(row.host), _s(row.hostname)].filter(Boolean),
    };
  }).filter((m) => m.id);
}

// ── the pool-hub read ───────────────────────────────────────────────────────────
// Which machine does THIS Memda's pool treat as its hub? The pool-wide read every session inherits,
// so a session that never touched the hub still learns the hub is down (the motivating incident).
// It is the SAME probe the box-context builder already uses — memory/hub-bridge-client.js:410-413
// reads `status.session.hubInstanceId` / `status.hubs[]` — and its response shape is documented at
// packages/ctm/lib/api/hub-bridge.js:7-9:
//   { role:'box'|'none', hubs:[{hubInstanceId, hubDisplayName, connected}], session?:{hubInstanceId,…} }
// Read through THIS module's own `_getJson` + `resolveApiBaseUrl` + bearer helpers (the same ones
// readMachineRows/readPrograms use — no new HTTP client) behind a 30 s timestamp cache (no timer: the
// TTL is compared on read, exactly like hub-bridge-client's HIDE_RECHECK_MS memo). Never throws: an
// unreachable/older CTM, or a pool with no hub, reads as "no hub" -> `machinePoolRole` answers false.
const POOL_ROLE_CACHE_MS = 30000;
let _hubIdsCache = null;
async function readHubMachineIds(env = process.env) {
  if (_hubIdsCache && Date.now() - _hubIdsCache.at < POOL_ROLE_CACHE_MS) return _hubIdsCache.ids;
  const ids = new Set();
  const base = resolveApiBaseUrl(env);
  if (base) {
    try {
      const status = await _getJson(`${base}/api/hub-bridge/status`, _token(env));
      for (const hub of (Array.isArray(status && status.hubs) ? status.hubs : [])) {
        const id = _s(hub && hub.hubInstanceId);
        if (id) ids.add(id);
      }
      const sessionHub = _s(status && status.session && status.session.hubInstanceId);
      if (sessionHub) ids.add(sessionHub);
    } catch {
      // expected: no CTM, an older CTM without this route, or a pool with no hub -> no pool role
    }
  }
  _hubIdsCache = { at: Date.now(), ids };
  return ids;
}

// Test seam (mirrors `_resetForTest`): the pool-role reader is swappable so a scenario can supply fake
// hub rows without a CTM. Production never calls it.
let _hubIdsReader = readHubMachineIds;
function _setHubIdsReaderForTest(reader) {
  _hubIdsReader = typeof reader === 'function' ? reader : readHubMachineIds;
  _hubIdsCache = null;
}

/** The machine kind's own role reader: true when `id` is a machine this pool dials as a hub. */
async function machinePoolRole(id) {
  const wanted = _s(id);
  if (!wanted) return false;
  const ids = await _hubIdsReader();
  return ids instanceof Set && ids.has(wanted);
}

/** The worker route registry behind `memda_list_worker_routes`. */
async function readRoutes() {
  const client = require('./ctm-context-client');
  const { buildWorkerRoutesResult } = require('../llm/worker-routes-result');
  let providers = [];
  let registryModels = [];
  try {
    const listed = await client.listWorkerRoutes({ timeoutMs: READ_TIMEOUT_MS });
    providers = Array.isArray(listed && listed.providers) ? listed.providers : [];
    registryModels = Array.isArray(listed && listed.registryModels) ? listed.registryModels : [];
  } catch {
    // expected: an unreachable/older CTM has no route registry to read; the built-in route still lists
    providers = [];
    registryModels = [];
  }
  const result = buildWorkerRoutesResult({ providers, registryModels, defaultPref: null });
  return (result.routes || []).map((r) => ({
    id: _s(r.route),
    display: _s(r.route),
    aliases: [_s(r.model), _s(r.note)].filter(Boolean),
  })).filter((r) => r.id);
}

/** The absolute git common directory of a path, or null when it is not a checkout. */
async function readGitCommonDir(dir) {
  const target = _s(dir);
  if (!target) return null;
  try {
    const out = await _execFileP('git', ['rev-parse', '--git-common-dir'], { cwd: target });
    const raw = String(out).trim();
    return raw ? path.resolve(target, raw) : null;
  } catch {
    // expected: not a git checkout (or git unavailable) -> no repository subject
    return null;
  }
}

async function readBranch(dir) {
  const target = _s(dir);
  if (!target) return null;
  try {
    const out = await _execFileP('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: target });
    const raw = String(out).trim();
    return raw && raw !== 'HEAD' ? raw : null;
  } catch {
    // expected: not a git checkout (or a detached/no HEAD) -> no branch subject
    return null;
  }
}

/** The program board the program tools read (`GET /api/programs/mine/board`). */
async function readPrograms(env = process.env) {
  const base = resolveApiBaseUrl(env);
  if (!base) return [];
  let json;
  try {
    json = await _getJson(`${base}/api/programs/mine/board`, _token(env));
  } catch {
    // expected: no CTM, or a caller-less read is refused -> no program subjects
    return [];
  }
  const list = Array.isArray(json) ? json
    : (Array.isArray(json && json.programs) ? json.programs : (json && json.program ? [json.program] : []));
  return list.map((p) => {
    const row = p && typeof p === 'object' ? p : {};
    const id = _s(row.id) || _s(row.program_id);
    return { id, display: _s(row.title) || _s(row.slug) || id, aliases: [_s(row.slug)].filter(Boolean) };
  }).filter((p) => p.id);
}

/** The repository subject id for a checkout path (its absolute git common directory). */
function repositoryIdOf(dir) {
  return readGitCommonDir(dir);
}

/** The branch subject id: repository id + branch name. */
function branchIdOf(repositoryId, branch) {
  const repo = _s(repositoryId);
  const name = _s(branch);
  return repo && name ? `${repo}#${name}` : null;
}

/** scope id: the pool singleton, a repository id, or a program id resolved above. */
function scopeIdOf(kind, id) {
  if (kind === POOL_ID) return POOL_ID;
  if (kind === 'program') return `program:${_s(id)}`;
  return _s(id) || null;
}

// ── the fact-subject registrations ───────────────────────────────────────────────────────────────
/** The CTM machine registry read (`GET /api/machines`) — memory/hub-bridge-client.js:105-111. */
async function _machineResolve(name) {
  const wanted = _s(name);
  if (!wanted) return null;
  const machines = await readMachines();
  return machines.find((m) => m.id === wanted
    || m.display.toLowerCase() === wanted.toLowerCase()
    || m.aliases.some((a) => a.toLowerCase() === wanted.toLowerCase())) || null;
}

/** The worker route registry read — memory/ctm-context-client init/01.js:119 + llm/worker-routes-result.js:9. */
async function _routeResolve(name) {
  const wanted = _s(name);
  if (!wanted) return null;
  const routes = await readRoutes();
  return routes.find((r) => r.id === wanted
    || r.display.toLowerCase() === wanted.toLowerCase()
    || r.aliases.some((a) => a.toLowerCase() === wanted.toLowerCase())) || null;
}

/** The program store read — memory/ctm-context-client `programBoard` (lib/program-tools.js:691). */
async function _programResolve(name) {
  const wanted = _s(name);
  if (!wanted) return null;
  const programs = await readPrograms();
  return programs.find((p) => p.id === wanted
    || p.display.toLowerCase() === wanted.toLowerCase()
    || p.aliases.some((a) => a.toLowerCase() === wanted.toLowerCase())) || null;
}

// The registrations run once per process: `registerFactSubject` refuses a duplicate kind, so a second
// call (the lifecycle job runs every 10 minutes) must not re-register. Idempotent by construction: a
// second `registerFactSubjects()` is a NO-OP returning the same kind list, never a throw.
let _registered = false;

function registerFactSubjects() {
  if (_registered) return FACT_SUBJECT_KINDS;
  _registered = true;
  // Row 1: a machine down or degraded. Pool delivery when the machine is one THIS pool dials
  // as a hub: a hub's own availability is pool-wide, so every session — including
  // one that never touched the hub — is told the hub is down (the motivating incident). Any other
// machine keeps focus delivery, so the prompt/tool focus carries it.
  facts.registerFactSubject({
    kind: 'machine',
    resolve: _machineResolve,
    names: () => readMachines(),
    touch: async (ctx) => {
      const host = _s(ctx && (ctx.hostId || ctx.host || ctx.hostInstanceId));
      return host ? [host] : [];
    },
    poolRole: machinePoolRole,
    aspects: {
      availability: { states: ['up', 'degraded', 'down', 'unknown'], blockingStates: ['down'], delivery: 'focus' },
    },
  });

  // Row 2: a model route down or throttled.
  facts.registerFactSubject({
    kind: 'route',
    resolve: _routeResolve,
    names: () => readRoutes(),
    touch: async (ctx) => {
      const route = _s(ctx && ctx.modelRoute);
      return route ? [route] : [];
    },
    aspects: {
      availability: { states: ['up', 'throttled', 'down', 'unknown'], blockingStates: ['down'], delivery: 'focus' },
    },
  });

  // Row 3: a repository or branch frozen (a window end is required).
  facts.registerFactSubject({
    kind: 'repository',
    resolve: async (name) => {
      const id = await repositoryIdOf(name);
      return id ? { id, display: path.basename(id) || id, aliases: [] } : null;
    },
    names: async () => [],
    touch: async (ctx) => {
      const id = _s(ctx && ctx.repositoryId);
      return id ? [id] : [];
    },
    aspects: {
      change_window: { states: ['open', 'frozen', 'unknown'], blockingStates: ['frozen'], requiresEnd: true, delivery: 'focus' },
    },
  });
  facts.registerFactSubject({
    kind: 'branch',
    resolve: async (name) => {
      const wanted = _s(name);
      if (!wanted) return null;
      const hash = wanted.lastIndexOf('#');
      if (hash > 0) {
        const id = branchIdOf(wanted.slice(0, hash), wanted.slice(hash + 1));
        return id ? { id, display: wanted, aliases: [] } : null;
      }
      return null;
    },
    names: async () => [],
    touch: async (ctx) => {
      const id = branchIdOf(ctx && ctx.repositoryId, ctx && ctx.branch);
      return id ? [id] : [];
    },
    aspects: {
      change_window: { states: ['open', 'frozen', 'unknown'], blockingStates: ['frozen'], requiresEnd: true, delivery: 'focus' },
    },
  });

  // Row 4: a service under maintenance. The list is populated by the integrations that use a
  // service (memory/fact-subjects re-exports `registerFactService`); v1 derives provider services
  // from the route registry and registers nothing else.
  facts.registerFactSubject({
    kind: 'service',
    resolve: async (name) => {
      const wanted = _s(name);
      if (!wanted) return null;
      const registered = facts.listFactServices();
      return registered.find((s) => s.id === wanted
        || s.display.toLowerCase() === wanted.toLowerCase()
        || s.aliases.some((a) => a.toLowerCase() === wanted.toLowerCase())) || null;
    },
    names: async () => facts.listFactServices().map((s) => ({ id: s.id, display: s.display, aliases: s.aliases })),
    touch: async () => [],
    aspects: {
      availability: {
        states: ['up', 'degraded', 'maintenance', 'down', 'unknown'],
        blockingStates: ['maintenance', 'down'],
        delivery: 'focus',
      },
    },
  });

  // Row 5: the owner away. One subject, pool delivery, and a required end for a limited/away
  // window.
  facts.registerFactSubject({
    kind: 'owner',
    resolve: async (name) => {
      const wanted = _s(name).toLowerCase();
      return (wanted === OWNER_ID || wanted === 'me' || wanted === 'owner') ? { id: OWNER_ID, display: OWNER_ID } : null;
    },
    names: async () => [{ id: OWNER_ID, display: OWNER_ID, aliases: [] }],
    touch: async () => [],
    aspects: {
      availability: {
        states: ['available', 'limited', 'away', 'unknown'],
        blockingStates: [],
        requiresEnd: ['limited', 'away'],
        delivery: 'pool',
      },
    },
  });

  // Row 6: a policy in force for a while. Pool delivery for the pool scope, focus otherwise.
  facts.registerFactSubject({
    kind: 'scope',
    resolve: async (name) => {
      const wanted = _s(name);
      if (!wanted) return null;
      if (wanted === POOL_ID) return { id: POOL_ID, display: POOL_ID };
      const program = await _programResolve(wanted);
      if (program) return { id: scopeIdOf('program', program.id), display: program.display };
      const repoId = await repositoryIdOf(wanted);
      if (repoId) return { id: scopeIdOf('repository', repoId), display: path.basename(repoId) || repoId };
      return null;
    },
    names: async () => [{ id: POOL_ID, display: POOL_ID, aliases: [] }],
    touch: async (ctx) => {
      const out = [];
      const repoId = _s(ctx && ctx.repositoryId);
      if (repoId) out.push(scopeIdOf('repository', repoId));
      for (const id of (Array.isArray(ctx && ctx.programIds) ? ctx.programIds : [])) {
        const program = scopeIdOf('program', id);
        if (program) out.push(program);
      }
      return out;
    },
    poolRole: async (id) => id === POOL_ID,
    aspects: {
      directive: { states: ['in_force', 'unknown'], blockingStates: [], requiresEnd: true, delivery: 'focus', directive: true },
    },
  });

  return FACT_SUBJECT_KINDS;
}

module.exports = {
  registerFactSubjects,
  _resetForTest: () => { _registered = false; },
  registerFactService: facts.registerFactService,
  readMachineRows,
  readMachines,
  readHubMachineIds,
  machinePoolRole,
  _setHubIdsReaderForTest,
  readRoutes,
  readPrograms,
  readGitCommonDir,
  readBranch,
  repositoryIdOf,
  branchIdOf,
  scopeIdOf,
  OWNER_ID,
  POOL_ID,
};
