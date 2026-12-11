'use strict';

// The program publication-HOLD routes.
//
//   GET  /api/programs/:programId/publication-hold  -> { ok:true, hold }
//   POST /api/programs/:programId/publication-hold  body { held:boolean, reason:string }
//        -> { ok:true, hold, mirrored:[worktreePath...], mirror_failures:[{worktreePath,error}] }
//
// WHY ITS OWN MODULE. `lib/api/programs/` is a frozen split (its parts are line-ceilinged and the
// route tables live in them), so the hold's two rows live here, beside the store they write, and are
// registered from lib/api/landing.js#register() — the one owned, already-booted module that can reach
// them (api-router.js only DISPATCHES; server/init/13.js is the real composition root, out of scope).
//
// THE WRITE IS EM-ONLY: the caller — the `X-CTM-Session-Id` header, or the body's `session` —
// must be the program's EM (programContextFor(...).role === 'em' for THAT program id); anyone else is
// 403 `not_em` and nothing is written. A read is open to any caller who can reach the route (the auth
// rule for it is lib/auth-rules/init/02.js's own row).
//
// THE MIRROR. After a write, every LOCAL lane worktree of the program gets its lane marker
// re-written with the new hold (`publicationHold: {held, at, reason}`, key omitted on release), so the
// CLI guard (lib/landing/publication-hold-cli.js) sees the hold without asking CTM. A marker that
// cannot be written is REPORTED, never fatal: the server guard is authoritative, the marker is the
// belt-and-braces layer. Everything here is async — writeLaneMarker is async fs, and no handler spawns
// a process.

const fs = require('node:fs');
const path = require('node:path');

const { registerApiRoutes, listRegisteredRoutes } = require('../api-router');
const { programContextFor } = require('../program/membership');
const { readPublicationHold } = require('../program/publication-hold');
const { getProgram, listLanes } = require('../program/store-read');
const { writeLaneMarker } = require('../program/lane-marker');
// The landing-root LEDGER the RUNNER reads for a program-stamped job (a batch/forward job has
// no lane marker on the box that queues it). Written here beside the marker mirror, from the same write.
const { writeHoldEntry } = require('../landing/publication-hold-ledger');
// The same write is shipped to the integrator box when this box is a MIRROR of the repo —
// so a program whose home box is not the integrator still seeds the integrator's runner-side ledger.
const holdPropagate = require('../program/hold-propagate');
// The per-root representative rule (first NON-ended lane; a `configured:false`
// role is never trusted) is the SAME one the reseed tick uses — reused, not duplicated, so the two
// writers can never diverge. `hold-reseed` does not reach this module, so the require is acyclic.
const { groupLanesByRoot, representativeOf } = require('../program/hold-reseed');

/** A request body larger than this is refused rather than buffered (the ordinary bound). */
const MAX_BODY_BYTES = 1024 * 1024;

let _deps = null;

/** The program-store handle: the injected module's own routing entry, or the process's (lazy). */
function coreHandle(deps) {
  const dbModule = (deps && deps.dbModule) || null;
  if (dbModule) {
    if (typeof dbModule.dbFor === 'function') return dbModule.dbFor('programs');
    if (typeof dbModule.getDomainDb === 'function') return dbModule.getDomainDb('core');
  }
  return null;
}

/**
 * The program-store module the caller's own context is read through. It is ALWAYS injected —
 * `configure({dbModule})` runs in the composition root (`server/init/13.js`) and in every test. The old
 * `require('../../db')` fallback was UNREACHABLE: `handleGet`/`handlePost` 404 on `!coreHandle(_deps)`
 * (which is non-null only when `_deps.dbModule` already carries `dbFor`/`getDomainDb`) BEFORE this line,
 * so `deps.dbModule` is always set here. Removing the literal also drops this route module's static edge to
 * db.js — and through it the whole session/transcript stack — for every test that loads the route
 * (test-reach-lint `hubFilesOver25Pct`).
 */
function resolvedDbModule(deps) {
  return (deps && deps.dbModule) || null;
}

function configure(deps = {}) {
  _deps = deps;
}

/**
 * The ONE program-store WRITE surface (db.js's `programStoreMutate`), exactly as
 * lib/api/session-asks.js and lib/api/programs.js read it. The hold write goes through the closed op
 * vocabulary — the serving process never holds a `programs` write handle of its own
 * (a raw SQL write on the request path is forbidden).
 */
function programMutate(op, args) {
  const deps = _deps || {};
  if (deps.dbModule && typeof deps.dbModule.programStoreMutate === 'function') return deps.dbModule.programStoreMutate(op, args);
  const error = new Error('program-publication-hold api: no program store is configured');
  error.code = 'store_unavailable';
  throw error;
}

function sendJson(res, status, payload) {
  const send = _deps && typeof _deps.sendJsonResponse === 'function' ? _deps.sendJsonResponse : null;
  if (typeof send === 'function') return send(res, status, payload);
  const body = JSON.stringify(payload || {});
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

/** The one JSON-body reader here, so a caller that configured none still gets a body, not a crash. */
async function readJsonBody(req) {
  if (_deps && typeof _deps.readJsonRequestBody === 'function') {
    const body = await _deps.readJsonRequestBody(req);
    return body && typeof body === 'object' ? body : {};
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error('body_too_large');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  return parsed && typeof parsed === 'object' ? parsed : {};
}

/** The caller — the header first (a hook has no body), then the body's `session`. */
function callerSessionOf(req, body) {
  const headers = (req && req.headers) || {};
  const header = headers['x-ctm-session-id'];
  const fromHeader = header === undefined || header === null ? '' : String(header).trim();
  if (fromHeader) return fromHeader;
  const data = body && typeof body === 'object' ? body : {};
  const fromBody = data.session === undefined || data.session === null ? '' : String(data.session).trim();
  return fromBody;
}

function errorPayload(code, message) {
  return { ok: false, error: { code, message } };
}

/**
 * The worktree path of a lane's LOCAL git workspace, or `null` — a lane whose workspace is a folder, is
 * on another machine, or is not present here has no marker to mirror into.
 */
function localWorktreeOf(lane) {
  const workspace = lane && lane.placement && lane.placement.workspace ? lane.placement.workspace : null;
  if (!workspace || workspace.kind !== 'git') return null;
  const worktreePath = typeof workspace.path === 'string' ? workspace.path.trim() : '';
  const branch = typeof workspace.branch === 'string' ? workspace.branch.trim() : '';
  if (!worktreePath || !branch) return null;
  return { worktreePath, branch };
}

/** Async presence probe: a lane whose worktree is not on this machine has no marker to mirror into. */
async function worktreeExists(worktreePath) {
  try {
    const stats = await fs.promises.stat(path.join(worktreePath, '.git'));
    return stats.isDirectory() || stats.isFile();
  } catch {
    /* expected: a lane whose worktree is not on this machine — nothing to mirror */
    return false;
  }
}

/**
 * Re-write every local lane worktree's marker with `hold`,
 * write the hold into the landing-root LEDGER of every repo the program's local lanes belong to (the
 * runner reads it for a program-stamped job — a batch/forward job carries no lane marker on the box
 * that queues it), and — when this box is a MIRROR of that repo — SHIP the entry to the integrator and
 * WAIT for its acknowledgement.
 *
 * A per-ROOT `state` says whether the hold is really in force at the publishing integrator:
 *   * `local`        — this box IS the integrator; its own ledger write's rename completed here;
 *   * `acknowledged` — the integrator acked its `hold` stage write (its ledger's rename completed);
 *   * `pending`      — the leg was still open at the bounded deadline (see `hold-propagate`);
 *   * `failed`       — the send was refused, or this box cannot even say its own role
 *                      (`role_unconfigured`; `no_live_lane` remains only for a root with no lanes at all).
 * A failure is REPORTED, never thrown (the server guard is authoritative, the marker/ledger are the
 * belt-and-braces layers). Every write is async fs; the only child is the async role read
 * `hold-propagate` needs — never synchronous git on the server's event loop.
 *
 * The per-root send target is the root's representative
 * (`lib/program/hold-reseed.js#groupLanesByRoot`/`representativeOf`, reused) — the first NON-ended lane
 * whose role is trusted, else the first ENDED lane whose role is trusted. An ENDED lane created first
 * shares the root and keeps a stale worktree that answers `role:'integrator'` with `configured:false`;
 * reading that as "this box integrates" made `propagateHold` skip the release with NO failure row. An
 * ENDED lane is never preferred over a live one, and a `configured:false` role is never trusted (it is
 * reported as `role_unconfigured` instead).
 *
 * Returns `{ mirrored, mirrorFailures, ledgerWritten, ledgerFailures, integratorSent, integratorAcked,
 * integratorFailures, roots }`.
 */
async function mirrorHoldToLanes(db, programId, hold, program = null) {
  const mirrored = [];
  const mirrorFailures = [];
  const ledgerWritten = [];
  const ledgerFailures = [];
  const integratorSent = [];
  const integratorAcked = [];
  const integratorFailures = [];
  const baseDeps = _deps && _deps.propagateDeps && typeof _deps.propagateDeps === 'object' ? _deps.propagateDeps : {};
  // Ship with a REAL session, or the hub refuses the session-scoped `landing.forward`
  // (`caller_session_not_on_machine`). Use the program's EM session when the caller injected none — the
  // row the handler already loaded (`getProgram`) is reused, so no second read.
  const row = program || getProgram(db, programId);
  const emSession = row && typeof row.emCtmSessionId === 'string' ? row.emCtmSessionId.trim() : '';
  const injectedSession = typeof baseDeps.callerSessionId === 'string' ? baseDeps.callerSessionId.trim() : '';
  const propagateDeps = injectedSession || !emSession ? baseDeps : { ...baseDeps, callerSessionId: emSession };
  // Phase 1 — every LOCAL lane worktree's marker. Independent of the landing root: a lane keeps its own
  // worktree, so an ENDED lane still gets its marker (its worktree is the only place its guard can read).
  for (const lane of listLanes(db, programId)) {
    const local = localWorktreeOf(lane);
    if (!local || !(await worktreeExists(local.worktreePath))) continue;
    try {
      await writeLaneMarker({
        worktreePath: local.worktreePath,
        programId,
        ticketId: lane.ticketId,
        branch: local.branch,
        publicationHold: hold,
      });
      mirrored.push(local.worktreePath);
    } catch (error) {
      // REPORT: a marker that could not be written costs the lane its CLI-side belt, never the write.
      mirrorFailures.push({ worktreePath: local.worktreePath, error: String((error && error.message) || error) });
    }
  }
  // Phase 2 — ONE ledger write per landing ROOT, and the send target is the root's representative
  // Several lanes of one repo share a root, and an ENDED lane's stale worktree
  // answers `role:'integrator'` (`configured:false`), which made propagateHold skip the release with no
  // failure. The representative is the first NON-ended lane with a trusted role, else the first ENDED
  // lane with a trusted role (an ended lane can still own a job queued on the integrator).
  // `groupLanesByRoot` + `representativeOf` are the reseed tick's own rule, reused.
  const placementFailures = [];
  const groups = await groupLanesByRoot(db, programId, placementFailures);
  for (const failure of placementFailures) ledgerFailures.push({ root: failure.root, error: failure.error });
  const targets = [];
  for (const group of groups) {
    // eslint-disable-next-line no-await-in-loop -- one representative (and one ledger write) per root
    const representative = await representativeOf(group, holdPropagate.readRole, propagateDeps);
    // This box OWNS the program it hosts, so its local entry records `home` = this box's id and
    // no other box may overwrite it. The role read is async and never throws (a null role is home:'').
    const home = representative.role && representative.role.boxId ? representative.role.boxId : '';
    try {
      // eslint-disable-next-line no-await-in-loop -- one bounded write per distinct landing root
      const written = await writeHoldEntry(group.root, programId, {
        held: hold && hold.held === true,
        at: hold && hold.at !== undefined ? hold.at : null,
        reason: hold && hold.reason !== undefined ? hold.reason : '',
        by: hold && hold.by_session ? String(hold.by_session) : '',
      }, { home });
      if (written && written.ok) ledgerWritten.push(group.root);
      else ledgerFailures.push({ root: group.root, error: 'ledger_write_failed' });
    } catch (error) {
      // REPORT: the ledger is the runner's copy of this fact; its failure never fails the hold write.
      ledgerFailures.push({ root: group.root, error: String((error && error.message) || error) });
    }
    targets.push({ root: group.root, representative });
  }
  // Phase 3 — a MIRROR ships each root's entry on; the INTEGRATOR's local write already
  // seeded its own ledger (propagateHold answers `local`), so a box that integrates never sends to
  // itself. A root whose lanes cannot name a trusted role is REPORTED, never a silent `local` ack.
  const roots = [];
  for (const target of targets) {
    // eslint-disable-next-line no-await-in-loop -- one bounded forward per distinct landing root
    roots.push(await forwardHoldForRoot(target, hold, programId, propagateDeps, {
      integratorSent, integratorAcked, integratorFailures,
    }));
  }
  return { mirrored, mirrorFailures, ledgerWritten, ledgerFailures, integratorSent, integratorAcked, integratorFailures, roots };
}

/**
 * Phase 3 of `mirrorHoldToLanes`, extracted so each stays well inside the function-size ceiling: ship
 * ONE root's hold to its integrator, or record why it could not be shipped. `out` collects the mutable
 * `integratorSent`/`integratorAcked`/`integratorFailures` rows; the returned value is the root's entry in
 * `roots` (what `holdResponse` reads as `landing_roots`).
 *
 * `representative.worktreePath === ''` is returned only when no lane on the root
 * can name a trusted role — one `role_unconfigured` failure is then recorded — or (defensively) when the
 * root has no lanes at all. An ENDED lane with a trusted role is a NON-empty representative, so a root
 * whose whole lane set has ended still forwards (its job may be queued on the integrator). Neither path is
 * ever a silent `local` ack.
 */
async function forwardHoldForRoot(target, hold, programId, propagateDeps, out) {
  const { root, representative } = target;
  if (!representative.worktreePath) {
    const failure = representative.failure;
    const code = (failure && failure.code) || 'no_live_lane';
    const message = (failure && failure.message)
      || 'no live lane on this landing root, so the hold was written to the ledger but not forwarded';
    const worktreePath = (failure && failure.repo) || '';
    out.integratorFailures.push({ worktreePath, code, message });
    return { root, worktree_path: worktreePath, role: null, integrator: { state: 'failed', code } };
  }
  const outcome = await holdPropagate.propagateHold({
    repo: representative.worktreePath,
    programId,
    held: hold && hold.held === true,
    at: hold && hold.at !== undefined ? hold.at : null,
    reason: hold && hold.reason !== undefined ? hold.reason : '',
    role: representative.role,
  }, propagateDeps);
  const state = (outcome && outcome.state) || 'failed';
  if (outcome && outcome.sent === true) out.integratorSent.push(representative.worktreePath);
  if (outcome && outcome.acked === true) out.integratorAcked.push(representative.worktreePath);
  for (const failure of (outcome && outcome.failures) || []) out.integratorFailures.push({ worktreePath: representative.worktreePath, ...failure });
  return {
    root,
    worktree_path: representative.worktreePath,
    role: representative.role && representative.role.role ? String(representative.role.role) : null,
    integrator: {
      state,
      ...(outcome && outcome.at ? { at: outcome.at } : {}),
      ...(outcome && outcome.rev !== null && outcome.rev !== undefined ? { rev: outcome.rev } : {}),
      ...(state === 'failed' ? { code: ((outcome && outcome.failures && outcome.failures[0]) || {}).code || 'hold_failed' } : {}),
    },
  };
}

// The PURE response contract (`effective`, `next_step`, `landing_roots`) lives in its own
// zero-require leaf (`lib/program/hold-response.js`), re-exported here unchanged. A unit test pins the
// response SHAPE from the leaf, so loading it does not drag this module's db graph
// (test-reach-lint hubFilesOver25Pct).
const { EFFECTIVE_STATES, NEXT_STEP, NEXT_STEP_NO_ROOT, holdResponse } = require('../program/hold-response');

async function handleGet(req, res, url, params) {
  void req; void url;
  const programId = String((params && params['1']) || '').trim();
  const db = coreHandle(_deps);
  if (!programId || !db) return sendJson(res, 404, errorPayload('program_not_found', `no program ${programId}`));
  if (!getProgram(db, programId)) return sendJson(res, 404, errorPayload('program_not_found', `no program ${programId}`));
  return sendJson(res, 200, { ok: true, hold: readPublicationHold(db, programId) });
}

async function handlePost(req, res, url, params) {
  void url;
  const programId = String((params && params['1']) || '').trim();
  const db = coreHandle(_deps);
  if (!programId || !db) return sendJson(res, 404, errorPayload('program_not_found', `no program ${programId}`));
  const program = getProgram(db, programId);
  if (!program) return sendJson(res, 404, errorPayload('program_not_found', `no program ${programId}`));

  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    return sendJson(res, 400, errorPayload('invalid_json', 'the request body is not a JSON object'));
  }

  // The EM of THIS program, and no one else, may write its hold.
  const caller = callerSessionOf(req, body);
  const context = caller ? programContextFor(caller, { dbModule: resolvedDbModule(_deps) }) : null;
  if (!context || context.role !== 'em' || String(context.programId) !== programId) {
    return sendJson(res, 403, errorPayload('not_em', `session ${caller || '(none)'} is not the EM of program ${programId}`));
  }

  const held = body && body.held === true;
  const reason = body && body.reason === undefined ? '' : body && body.reason;
  let hold;
  try {
    // The header's rule: the write is the store op, reached only through the closed owner mutation —
    // a `program_not_found` refusal rides back with its `.code` preserved (db-owner worker serialization).
    hold = programMutate('programPublicationHoldSet', { programId, held, reason, bySession: caller });
  } catch (error) {
    if (error && error.code === 'program_not_found') return sendJson(res, 404, errorPayload('program_not_found', String(error.message || '')));
    throw error;
  }

  const result = await mirrorHoldToLanes(db, programId, hold, program);
  // The answer the EM's call must show plainly (`effective`, `landing_roots`, `next_step`) —
  // built by the PURE `holdResponse` above, so its contract is unit-tested without a database.
  return sendJson(res, 200, holdResponse(hold, result));
}

/** The one path this module owns — the spec string the router records is its source. */
const HOLD_PATH_RE = /^\/api\/programs\/([^/]+)\/publication-hold$/;

/**
 * Are these routes already in the live router? Consulted rather than latched in a module global
 * (lib/api/usage.js#register()'s rule), because TWO callers reach this module in one process: the boot
 * pass (lib/api/landing.js#register() delegates here, so the routes exist without a composition-root
 * edit) and tools/generate-route-golden.js#buildTable(), which imports every lib/api/*.js and calls its
 * `register()` — landing.js's delegation plus this module's own call would otherwise record the same
 * two specs twice, and tools/capability-census.js throws on a duplicate discovered entry point.
 *
 * A caller that stubbed lib/api-router.js down to `registerApiRoutes` alone (tests/landing-owner-merge-
 * route.test.js captures the landing group that way) has no route table to consult: the check then
 * reads "not registered" and registration proceeds exactly as it did before this module existed.
 */
function alreadyRegistered() {
  if (typeof listRegisteredRoutes !== 'function') return false;
  const spec = HOLD_PATH_RE.source;
  return listRegisteredRoutes().some((route) => route.group === 'programs' && route.kind === 'regex' && route.spec === spec);
}

function register() {
  if (alreadyRegistered()) return;
  registerApiRoutes('programs', [
    { method: 'GET', regex: HOLD_PATH_RE, handler: (req, res, url, params) => handleGet(req, res, url, params) },
    { method: 'POST', regex: HOLD_PATH_RE, handler: (req, res, url, params) => handlePost(req, res, url, params) },
  ]);
}

module.exports = {
  configure,
  register,
  handleGet,
  handlePost,
  callerSessionOf,
  mirrorHoldToLanes,
  holdResponse,
  NEXT_STEP,
  NEXT_STEP_NO_ROOT,
  localWorktreeOf,
  worktreeExists,
};
