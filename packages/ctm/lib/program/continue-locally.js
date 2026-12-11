'use strict';

// "start the same session here".
//
// The owner's choice, after the adopt refusal `machine_unreachable`: fork the source session's CACHED
// conversation into a NEW local session, adopt that session locally, and tell the source's machine —
// once, when it is reachable again — that it was continued elsewhere. Nothing is moved and nothing is
// killed: the source stays a plain, non-member session ("fork, never move").
//
// WHY HERE. `canContinueLocally` is the only reader the ADOPT refusal needs and
// `continueLocally` is the only writer. Both run in the EM machine's process and take
// every collaborator through `deps` — the same injected-deps shape lib/program/program-ops.js uses —
// so a test drives them with in-memory fakes and no port. The production bundle is one entry of
// lib/program/peer-handlers.js#productionPeerDeps.
//
// WHAT NEVER HAPPENS HERE. No transcript is rebuilt: mode 'fork' of the EXISTING resume-from-store
// path does that (lib/api/resume-from-store.js#forkSessionFromStore), and the provider id it
// mints is the one the fork writes. No freshness is claimed either — the brief prints the last cached
// message time (the v2 feed can lag a sleeping laptop mid-turn) and says the cache was the
// source, never that it is current.

const fs = require('node:fs');

const { ProgramError } = require('./staffing');
const { listLanes } = require('./store-read');
// The machine named in
// the notices below is a LABEL — a caller that hands us an id still never puts it into prose, and this
// machine's OWN name comes from its machine-self row through the same helper, never `os.hostname()`.
const { machineOwnerName, ownerNameOf } = require('../machine-owner-label');

// The two typed refusals for "continue requested, but this machine cannot" — the exact
// codes the door maps to 409 (lib/api/programs.js#opsRefusalStatus).
const CONTINUE_SOURCE_EMPTY = 'continue_source_empty';
const CONTINUE_CWD_UNAVAILABLE = 'continue_cwd_unavailable';

function refuse(code, message, extra = {}) {
  return new ProgramError(code, message, extra);
}

function nonEmpty(value) {
  return value !== null && value !== undefined && String(value).trim() !== '';
}

/**
 * Step 2, as text: the block the forked session's own brief carries. It is the whole point of
 * the fork being a fork — the conversation came across, the WORK did not.
 * @param {{sourceId:string, machineName?:string, lastMessageAt?:string}} args
 * @returns {string}
 */
function notHereBlock({ sourceId, machineName = '', lastMessageAt = '' } = {}) {
  const at = nonEmpty(lastMessageAt) ? String(lastMessageAt).trim() : 'an unrecorded time';
  return [
    '## Not here',
    `Continued from ${sourceId} on ${nonEmpty(machineName) ? String(machineName).trim() : 'another machine'} (offline). `
      + `Its conversation up to ${at} is here.`,
    'Its uncommitted changes and worktree are NOT. Check git state before you continue.',
  ].join('\n');
}

/**
 * Step 3: the ONE notice the source session receives when its machine is reachable again. It is
 * told three facts and no more — where it was continued, that the new session is not a lane of this
 * program, and that the branch is shared until the EM and it agree.
 * @param {{machineName?:string, newId:string, programLabel?:string}} args
 * @returns {string}
 */
function continueNoticeText({ machineName = '', newId, programLabel = '' }) {
  const where = nonEmpty(machineName) ? String(machineName).trim() : 'another machine';
  const program = nonEmpty(programLabel) ? String(programLabel).trim() : 'unknown';
  return `This session was continued on ${where} as ${newId} in program ${program}. It is not a lane here.\n`
    + 'Stop, or coordinate with the EM before changing the same branch.';
}

/** The last cached message time. `''` — never a guess — when the cache does not record one. */
function lastMessageAtOf(plan) {
  const coverage = plan && plan.coverage && typeof plan.coverage === 'object' ? plan.coverage : {};
  if (nonEmpty(coverage.lastIncludedAt)) return String(coverage.lastIncludedAt).trim();
  const messages = Array.isArray(plan && plan.messages) ? plan.messages : [];
  const last = messages[messages.length - 1];
  const stamp = last && (last.createdAtMs || last.timestamp);
  if (stamp === undefined || stamp === null || stamp === '') return '';
  const ms = typeof stamp === 'number' ? stamp : Date.parse(String(stamp));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

/** `deps.db` may be handed in as a value or as a getter (program-ops' `deps.db` is a value on the
 *  route path and a reader elsewhere) — one reader, both shapes, `null` when neither is wired. */
function dbOf(deps) {
  const named = deps && typeof deps.db === 'function' ? deps.db() : deps && deps.db;
  return named && typeof named.prepare === 'function' ? named : null;
}

/** This machine's display name, for the notice the source session reads. Never a hostname constant:
 *  the caller that has a better name injects it. With none injected the label comes from this
 *  machine's OWN identity through the one helper (machine-self, resolved by hub-role) — never
 *  `os.hostname()`, never an id; an unminted identity reads the policy's generic word. */
function selfMachineNameOf(deps) {
  const injected = deps && deps.selfMachineName;
  const value = typeof injected === 'function' ? injected() : injected;
  if (nonEmpty(value)) return String(value).trim();
  let id = deps && deps.selfInstanceId;
  if (typeof id === 'function') {
    try { id = id(); } catch { id = ''; } // expected: an unminted identity names no machine
  }
  if (!nonEmpty(id)) {
    try {
      // The SAME identity `machineOwnerName` resolves self by — so a caller that wires no id still
      // reads this machine's own machine-self label rather than a hostname.
      id = require('../hub-role').selfInstanceId();
    } catch {
      id = ''; // expected: hub-role unwired — the policy's generic word still names nobody by id
    }
  }
  return machineOwnerName(id == null ? '' : String(id));
}

/** The mirror row this machine holds for a session that lives elsewhere (cwd + the instance that
 *  wrote it). No row, no table, no database — `{}`, never a throw. */
function mirrorRow(deps, sourceId) {
  const db = dbOf(deps);
  if (!db) return {};
  try {
    const row = db.prepare('SELECT cwd, project_path, origin_instance_id, provider, title FROM ctm_sessions WHERE id = ?').get(sourceId);
    if (!row) return {};
    return {
      cwd: String(row.cwd || row.project_path || '').trim(),
      originInstanceId: String(row.origin_instance_id || '').trim(),
      provider: String(row.provider || '').trim(),
      title: String(row.title || '').trim(),
    };
  } catch {
    return {}; // expected: a database without ctm_sessions has no mirror row to read
  }
}

/** The program charter's declared repo roots, first-that-exists wins. */
function charterRoots(program) {
  const repos = program && program.charter && Array.isArray(program.charter.repos) ? program.charter.repos : [];
  const roots = [];
  for (const repo of repos) {
    const root = repo && typeof repo === 'object' ? String(repo.root == null ? '' : repo.root).trim() : '';
    if (root && !roots.includes(root)) roots.push(root);
  }
  return roots;
}

/**
 * `cwd = workspace_bindings logical id -> local path, else the program charter's first repo root
 * on this machine that exists, else ''`. The binding half is the EXISTING peer-path rule
 * (lib/sync-transcript-file.js#resolvePeerCwd — logical id from the origin path, this host's path for
 * that id), injected so no second copy of that query lives here.
 */
function resolveContinueCwd(deps, sourceId, program) {
  const exists = typeof deps.pathExists === 'function' ? deps.pathExists : fs.existsSync;
  const mirror = mirrorRow(deps, sourceId);
  let mapped = '';
  if (typeof deps.localPathForCwd === 'function') {
    try {
      mapped = String(deps.localPathForCwd({ cwd: mirror.cwd, originInstanceId: mirror.originInstanceId }) || '').trim();
    } catch {
      mapped = ''; // REPORT: an unreadable binding table is not a path — the charter roots are still tried
    }
  }
  for (const candidate of [mapped, ...charterRoots(program)]) {
    if (!candidate) continue;
    try {
      if (exists(candidate) === true) return candidate;
    } catch {
      continue; // REPORT: an unstat-able candidate is simply not the path — try the next one
    }
  }
  return '';
}

/**
 * Whether this machine can start the same session here.
 *
 * THREE ANSWERS, and the difference matters:
 *   * `false`  — nothing measured it (no cache reader wired). The caller
 *                must not read it as "there is no cache". Flag-off and every non-pool caller stay here.
 *   * `{ok:false, code}` — measured and impossible, with the code the door maps to 409.
 *   * `{ok:true, cwd, lastMessageAt}` — a fork is possible, and this is the cwd it forks into.
 * @param {string} sourceId the session on the unreachable machine
 * @param {object} deps injected readers (`buildResumeContext`, `localPathForCwd`, `pathExists`, `db`)
 * @param {{program?:object}} [ctx]
 * @returns {Promise<false|{ok:boolean, code?:string, reason?:string, cwd?:string, lastMessageAt?:string}>}
 */
async function canContinueLocally(sourceId, deps = {}, ctx = {}) {
  const id = String(sourceId || '').trim();
  if (!id) return { ok: false, code: CONTINUE_SOURCE_EMPTY, reason: 'no source session was named' };
  const read = typeof deps.buildResumeContext === 'function' ? deps.buildResumeContext : null;
  if (!read) return false; // unmeasured: the caller keeps the `false`, never a fabricated "no cache"
  let plan = null;
  try {
    plan = await read({ ctmSessionId: id, dbPath: typeof deps.getDbPath === 'function' ? deps.getDbPath() : deps.dbPath });
  } catch (error) {
    // REPORT: a cache that cannot be read is not proof of an empty cache — the option is simply not
    // offered, and the refusal keeps its shape.
    console.error('[program-continue] cache read failed:', String((error && error.message) || error));
    return false;
  }
  const messages = Array.isArray(plan && plan.messages) ? plan.messages : [];
  if (!messages.some((message) => message && message.role === 'user')) {
    return {
      ok: false,
      code: CONTINUE_SOURCE_EMPTY,
      reason: `No cached conversation for ${id} on this machine.`,
    };
  }
  const cwd = resolveContinueCwd(deps, id, ctx.program);
  if (!cwd) {
    return {
      ok: false,
      code: CONTINUE_CWD_UNAVAILABLE,
      reason: `No local working directory is known for ${id} on this machine.`,
    };
  }
  return {
    ok: true,
    cwd,
    // The time of the last cached message, printed and never interpreted as "current".
    lastMessageAt: lastMessageAtOf(plan),
    reason: 'The cached conversation is on this machine.',
  };
}

/**
 * The continued lane keeps the SOURCE lane's slug, and takes `<slug>-here` when that name is
 * still held. It usually is: `program_lanes` has `UNIQUE (program_id, slug)` and the compensated remote
 * lane keeps its row (program-ops' `compensateAdopt` ends it 'dropped', it does not delete it), so the
 * name the owner used is still on the board — naming the continuation `<slug>-here` says which lane it
 * continues instead of silently reusing a name that history already owns.
 * @returns {string} the slug to adopt with
 */
function continuedLaneSlug(deps, programId, preferred) {
  const slug = String(preferred || '').trim();
  const db = dbOf(deps);
  if (!slug || !db) return slug;
  let taken = [];
  try {
    taken = listLanes(db, programId).map((lane) => String(lane.slug || ''));
  } catch {
    return slug; // expected: no program_lanes table -> the caller's own slug, and the store refuses a clash
  }
  if (!taken.includes(slug)) return slug;
  let candidate = `${slug}-here`;
  let n = 1;
  while (taken.includes(candidate)) {
    n += 1;
    candidate = `${slug}-here-${n}`;
  }
  return candidate;
}

/** The `program.notice` rows already queued for one target — the local half of "exactly one".
 *  Unreadable table ⇒ 0 (the member's own inbox dedupe is the other half). */
function noticesQueuedFor(deps, programId, target) {
  const db = dbOf(deps);
  if (!db) return 0;
  try {
    const row = db.prepare(
      "SELECT COUNT(*) AS n FROM program_events WHERE kind = 'program.notice' AND program_id = ? AND target_ctm_session_id = ?",
    ).get(String(programId || ''), String(target || ''));
    return row && Number(row.n) > 0 ? Number(row.n) : 0;
  } catch {
    return 0; // expected: no program_events yet -> nothing was queued
  }
}

/**
 * Step 3: queue the source's notice — at most ONE per (program, source session), with a
 * source-derived `deliveryId` so a row written twice is still one delivery at the member (the inbox
 * dedupes on it) and one line for the source session.
 * @returns {Promise<{enqueued:boolean, event_id:number|null}>}
 */
async function enqueueContinueNotice(deps, { programId, target, machineInstanceId, text, sourceId }) {
  if (typeof deps.mutate !== 'function') throw new TypeError('program/continue-locally: deps.mutate is required');
  if (noticesQueuedFor(deps, programId, target) > 0) return { enqueued: false, event_id: null };
  const at = typeof deps.now === 'function' ? Number(deps.now()) || Date.now() : Date.now();
  const created = await deps.mutate('programEventEnqueue', {
    programId,
    targetCtmSessionId: target,
    kind: 'program.notice',
    payloadJson: JSON.stringify({
      text,
      // The row names its own destination: the source session is not a member of this program on
      // either machine, so the drain cannot read its machine from a lane or a claim.
      machineInstanceId: String(machineInstanceId || ''),
    }),
    nextRetryAtMs: at,
    createdAtMs: at,
  });
  const id = created && created.id !== undefined && created.id !== null ? Number(created.id) : null;
  return { enqueued: true, event_id: id };
}

/**
 * Steps 1-3, in order: fork the cached conversation into a NEW local session, record the link that
 * makes it a fork (`continued_from_session_id`, the column's first writer), adopt that session LOCALLY
 * through the ordinary path — its brief carries the "Not here" block — and tell the source's machine.
 *
 * Every collaborator is injected: `deps.forkSession` (mode 'fork' of resume-from-store),
 * `deps.adoptLocalSession` (program-ops' own local half), `deps.mutate`, `deps.db`, `deps.now`.
 * @returns {Promise<{ticket_id:string, ctm_session_id:string, continued_from:string}>}
 */
async function continueLocally(args = {}, deps = {}) {
  const sourceId = String(args.sourceId || args.source_id || '').trim();
  if (!sourceId) throw refuse('invalid_request', 'continue_locally needs the source session.', { field: 'ctm_session_id' });
  const programId = String(args.programId || args.program_id || '').trim();
  const program = args.program || null;
  const machineInstanceId = String(args.machineInstanceId || '').trim();
  // The caller-supplied name goes through the ONE label policy, so an id-shaped
  // value (or none at all) reads the policy's generic word and never an id in the notices below.
  const machineName = ownerNameOf({ machineName: args.machineName, machineInstanceId });

  // FIRST: the two typed refusals are the caller's answer and nothing is created for them.
  const check = await canContinueLocally(sourceId, deps, { program });
  if (check === false) {
    // The fork needs the cached conversation, so a machine with no cache reader cannot fork one at all.
    throw refuse(CONTINUE_SOURCE_EMPTY, `This machine cannot read a cached conversation for ${sourceId}.`, { ctm_session_id: sourceId });
  }
  if (check.ok !== true) throw refuse(check.code, check.reason, { ctm_session_id: sourceId });

  if (typeof deps.forkSession !== 'function') throw new TypeError('program/continue-locally: deps.forkSession is required');
  if (typeof deps.adoptLocalSession !== 'function') throw new TypeError('program/continue-locally: deps.adoptLocalSession is required');

  // Step 1: a new CTM id and a new provider id, both written by the resume-from-store path.
  const forked = await deps.forkSession({
    sourceCtmSessionId: sourceId,
    cwd: check.cwd,
    programId,
    laneSlug: String(args.laneSlug || args.lane_slug || '').trim(),
    lastMessageAt: check.lastMessageAt,
    machineInstanceId,
  });
  const newId = String((forked && forked.ctmSessionId) || '').trim();
  if (!newId) throw refuse('resume_from_store_failed', `The conversation could not be forked into a new session.`, { ctm_session_id: sourceId });

  // The link, in the one owner mutation this feature owns for it (see program-store.js).
  let linkWritten = true;
  try {
    await deps.mutate('programContinuedFromSet', { ctmSessionId: newId, continuedFromSessionId: sourceId });
  } catch (error) {
    // REPORT: the fork exists either way; a store without the link op loses the provenance, not the session.
    linkWritten = false;
    console.error('[program-continue] could not record continued_from_session_id:', String((error && error.message) || error));
  }

  // Step 2: the ordinary LOCAL adopt, with the block that says what did not come across.
  const adopted = await deps.adoptLocalSession({
    callerSessionId: args.callerSessionId,
    program_id: programId,
    ctm_session_id: newId,
    lane_slug: continuedLaneSlug(deps, programId, args.laneSlug || args.lane_slug),
    lane_class: args.laneClass || args.lane_class,
    why_session: args.whySession || args.why_session,
    scope_md: args.scopeMd || args.scope_md,
    source_md: args.sourceMd || args.source_md,
    repo_root: args.repoRoot || args.repo_root,
    model: args.model,
    harness: args.harness,
    continuedFromBlock: notHereBlock({ sourceId, machineName, lastMessageAt: check.lastMessageAt }),
  });

  // Step 3: exactly one notice, queued for the source's machine (an outbox row; the drain
  // delivers it as `program.notice` once that machine answers).
  const notice = await enqueueContinueNotice(deps, {
    programId,
    target: sourceId,
    machineInstanceId,
    sourceId,
    text: continueNoticeText({
      machineName: args.homeMachineName || selfMachineNameOf(deps),
      newId,
      programLabel: (program && program.label) || '',
    }),
  });

  return {
    ticket_id: adopted && adopted.ticket_id ? String(adopted.ticket_id) : '',
    ctm_session_id: newId,
    continued_from: sourceId,
    continued_from_written: linkWritten,
    notice_queued: notice.enqueued === true,
  };
}

module.exports = {
  canContinueLocally,
  continueLocally,
  notHereBlock,
  continueNoticeText,
  resolveContinueCwd,
  CONTINUE_SOURCE_EMPTY,
  CONTINUE_CWD_UNAVAILABLE,
};
