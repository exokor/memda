'use strict';

// "is this
// session part of a program, and if so which one?". One small module so the three call sites
// (the lead/worker cwd scope, the delegate route's route_reason rule, the worker title prefix) ask the
// SAME question of the SAME rows, instead of each re-deriving membership from the store.
//
// A "program session" is a session with a program_members row (own definition). Everything here
// is a read over lib/program/store-read.js — no ensure, no write, no I/O beyond the handle the caller
// already holds — and, per the brief's contract, ANY read failure degrades to null. A non-program
// session (or a CTM whose program tables have never been created) is therefore never affected by this
// module: every caller's program branch is simply skipped.
//
// WHY THE HANDLE IS RESOLVED HERE. The callers are two different worlds: lib/api/sessions.js holds the
// server's dbModule, while lib/session-create/worker-launch-sandbox.js is handed delegate-worker.js's
// deps (getSession/dbModule). Both shapes name the same core file, so `resolveProgramDb` accepts either
// a ready `db` handle or a `dbModule` and routes exactly the way lib/api/programs.js's coreHandle does
// (`dbFor('programs')`, classified 'core' in lib/db-domain-tables.js, else `getDomainDb('core')`).

const { getMember, getLane, getProgram, programLabel } = require('./store-read');
const { programPoolEnabled } = require('./pool-flag');

// The MEMBER-side fallback. A session whose program is homed on ANOTHER machine has no local
// program_members row — the home keeps that row  — so every local door above would answer "not a
// program session" for a remote TL. The member machine's own `program_member_claims` row IS its
// truth, and reading it here is what keeps the push guard, the SendMessage refusal, the worker-title
// prefix and the cwd scope working while the home is unreachable .
//
// ONE reader, four callers, no second derivation. A claim NEVER answers a home-side door: the home
// has the program_members row, and a claim can only exist on the machine that owns the session.
//
// The property list is deliberately short and there is no charter JOIN: the claim carries the label
// and the charter repos the home stamped when it wrote the delivery, so this read is one row, never a
// cross-machine lookup. `home` is the one field local contexts do NOT carry — it names the EM's
// machine, which is what TL forward needs.
const CLAIM_CONTEXT_SQL = `SELECT program_id, ticket_id, label, lane_slug, charter_repos_json,
    home_instance_id FROM program_member_claims WHERE ctm_session_id = ? AND state = 'active'`;

/** the claim-derived context for one LOCAL session, or null. Never throws. */
function claimContextFor(db, ctmSessionId) {
  try {
    const row = db.prepare(CLAIM_CONTEXT_SQL).get(ctmSessionId);
    if (!row) return null;
    let repos = [];
    try {
      const parsed = JSON.parse(String(row.charter_repos_json == null ? '[]' : row.charter_repos_json));
      if (Array.isArray(parsed)) repos = parsed;
    } catch {
      repos = []; // expected: a corrupt charter column declares no repositories, never a throw
    }
    const charterRepos = [];
    for (const repo of repos) {
      const root = typeof repo === 'string' ? repo.trim() : '';
      if (root && !charterRepos.includes(root)) charterRepos.push(root);
    }
    return {
      programId: String(row.program_id == null ? '' : row.program_id),
      label: String(row.label == null ? '' : row.label),
      role: 'tl',
      ticketId: row.ticket_id == null ? null : String(row.ticket_id),
      laneSlug: row.lane_slug == null ? null : String(row.lane_slug),
      charterRepos,
      home: String(row.home_instance_id == null ? '' : row.home_instance_id),
    };
  } catch {
    // expected: no program_member_claims table yet (a CTM that never ran a program) -> no claim
    return null;
  }
}

/** One guarded routing read: `read()` answer if it is a usable handle, else null. Never throws. */
function usableHandle(read) {
  try {
    const handle = read();
    return handle && typeof handle.prepare === 'function' ? handle : null;
  } catch {
    // expected: a db module that cannot answer for a domain (or a closed/locked handle) leaves no
    // program handle -- the next reader gets its turn and callers treat null as "not a program".
  }
  return null;
}

/** The core handle the program tables live on, from either caller's deps shape. Never throws. */
function resolveProgramDb(deps) {
  if (!deps || typeof deps !== 'object') return null;
  if (deps.db && typeof deps.db.prepare === 'function') return deps.db;
  const dbModule = deps.dbModule;
  if (!dbModule || typeof dbModule !== 'object') return null;
  const routed = typeof dbModule.dbFor === 'function' ? usableHandle(() => dbModule.dbFor('programs')) : null;
  if (routed) return routed;
  return typeof dbModule.getDomainDb === 'function' ? usableHandle(() => dbModule.getDomainDb('core')) : null;
}

/**
 * The program context of ONE session, or null.
 * @param {string} ctmSessionId
 * @param {{db?:object, dbModule?:object}} [deps]
 * @returns {null | {programId:string, label:string, role:string, ticketId:string|null,
 *   laneSlug:string|null, charterRepos:string[]}}
 *   `label` is the program's label (its EM session's title, `programs.title` as fallback),
 *   `charterRepos` every `charter.repos[].root` that is a non-empty string; an absent or malformed charter yields []. A session with no program_members row —
 *   or any read that throws — is null.
 */
function programContextFor(ctmSessionId, deps = {}) {
  try {
    const id = String(ctmSessionId == null ? '' : ctmSessionId).trim();
    if (!id) return null;
    const db = resolveProgramDb(deps);
    if (!db) return null;
    const member = getMember(db, id);
    // no local membership row? Then this session may be a TL whose program is homed ELSEWHERE.
    // Only then does the claim table get consulted, and only with the pool flag on: OFF is
    // today's line, byte for byte.
    if (!member) return programPoolEnabled() ? claimContextFor(db, id) : null;
    const program = getProgram(db, member.programId);
    if (!program) return null;
    const lane = member.ticketId ? getLane(db, member.ticketId) : null;
    const repos = program.charter && Array.isArray(program.charter.repos) ? program.charter.repos : [];
    const charterRepos = [];
    for (const repo of repos) {
      const root = repo && typeof repo === 'object' ? String(repo.root == null ? '' : repo.root).trim() : '';
      if (root && !charterRepos.includes(root)) charterRepos.push(root);
    }
    return {
      programId: program.id,
      label: program.label || programLabel(program),
      role: member.role,
      ticketId: member.ticketId == null ? null : member.ticketId,
      laneSlug: lane ? lane.slug : null,
      charterRepos,
    };
  } catch {
    // expected: a non-program session, a CTM with no program tables, or any unreadable row is null —
    // every caller's program branch is skipped and its ordinary behaviour is unchanged.
    return null;
  }
}

/**
 * The name prefix a program
 * session's workers carry, or '' for a non-program session. A TL's workers are `<lane>: ` — the lane
 * name comes from the membership row's lane and NO LONGER depends on any program name. An EM gets no prefix at all: its workers
 * already group under the program by `program.id` in the payload. A TL whose lane row/slug
 * cannot be read gets '' — a title is never built from a half-known name. PURE.
 */
function programWorkerTitlePrefix(context) {
  if (!context || typeof context !== 'object') return '';
  if (context.role === 'tl') {
    const laneSlug = String(context.laneSlug || '').trim();
    return laneSlug ? `${laneSlug}: ` : '';
  }
  return '';
}

/**
 * `title` with the program prefix applied ONCE — an already-prefixed
 * title is returned unchanged, and so is a TL title still carrying the legacy `<program>/<lane>: `
 * form that was replaced ("never doubled"; existing workers keep their old titles).
 *
 * The legacy check keys on the context's own `label` (the program's label) and — for a context
 * built before the label existed — on the lane form itself (`<anything>: `), so a title written by
 * either generation is recognized. PURE.
 */
function prefixProgramWorkerTitle(title, context) {
  const base = String(title == null ? '' : title);
  const prefix = programWorkerTitlePrefix(context);
  if (!prefix || base.startsWith(prefix)) return base;
  if (context && context.role === 'tl') {
    const laneSlug = String(context.laneSlug || '').trim();
    if (laneSlug) {
      // The legacy form `<program>/<lane>: ` — recognized structurally (`/<lane>: ` preceded by a
      // prefix-like token), because the program name that produced it is no longer read anywhere.
      const marker = `/${laneSlug}: `;
      const at = base.indexOf(marker);
      if (at > 0 && /^[A-Za-z0-9._-]+$/.test(base.slice(0, at))) return base;
    }
  }
  return prefix + base;
}

/**
 * The title a delegated worker gets — `programContextFor` of its authorised parent
 * (through `deps.programContextFor` when the caller injects one, the real read otherwise), prefixed
 * once. Never throws: a non-program parent, an unreadable membership read or a prefixless context
 * returns the title byte-for-byte as it arrived.
 */
function programWorkerTitleFor(title, ctmSessionId, deps = {}) {
  const base = String(title == null ? '' : title);
  try {
    const id = String(ctmSessionId == null ? '' : ctmSessionId).trim();
    if (!id) return base;
    const reader = deps && typeof deps.programContextFor === 'function' ? deps.programContextFor : programContextFor;
    return prefixProgramWorkerTitle(base, reader(id, deps) || null);
  } catch {
    return base; // expected: an unreadable membership read leaves the title exactly as it was
  }
}

// The one message the delegate route answers with; exported so the tool text
// (packages/agent/llm/worker-delegate-args.js) and the route cannot drift.
const ROUTE_REASON_REQUIRED_MESSAGE = 'Inside a program an explicit model/route needs route_reason (why this lane needs it).';

/**
 * The delegate route's program refusal, or null to proceed unchanged.
 *
 * Fires only when the caller IS a program member, the body carries the caller's OWN fact that it
 * named the pair — `route_source === 'explicit'` — and `route_reason` is empty. It keys on `route_source`, NOT on the presence of `model`/`route`:
 * Memda fills both halves from the stored pick before POSTing, so their presence is the resolver's
 * default, not the caller naming anything. The resolver already encodes "the caller named a pair" as
 * `source: 'explicit'` (a defaulted call gets a rung source — 'session'/'default'/'vendor', or
 * 'inherit_lead'), and the sibling override-basis gate keys on the same fact. The caller's CTM id is
 * resolved the SAME way the route itself resolves the parent session
 * (`deps.delegateWorker.resolveParentCtmSessionId`, the caller door's own resolver), so a claim that
 * resolves nowhere is simply not a member. Outside a program this returns null for every body. Never
 * throws.
 *
 * @param {object} body the POST /api/sessions/delegate body
 * @param {object} deps the route's deps (delegateWorker + dbModule)
 * @returns {null | {error:'route_reason_required', message:string}}
 */
function programRouteReasonRefusal(body, deps = {}) {
  try {
    const b = body && typeof body === 'object' ? body : {};
    // "The caller named the pair" is the resolver's `source: 'explicit'` fact; a Memda-filled
    // default (any other value, or none) is exactly what this rule must NOT read as an override.
    // Normalised exactly as the sibling override-basis gate normalises it, so the two gates on the
    // same request can never disagree about whether the caller named the pair.
    const source = typeof b.route_source === 'string' ? b.route_source.trim() : '';
    if (source !== 'explicit') return null;
    const reason = typeof b.route_reason === 'string' ? b.route_reason.trim() : '';
    if (reason) return null;
    const resolver = deps && deps.delegateWorker && typeof deps.delegateWorker.resolveParentCtmSessionId === 'function'
      ? deps.delegateWorker.resolveParentCtmSessionId
      : null;
    if (!resolver) return null;
    const resolved = resolver(deps, b.parent_agent_session_id) || {};
    const callerId = resolved.parent_ctm_session_id;
    if (!callerId || !programContextFor(callerId, deps)) return null;
    return { error: 'route_reason_required', message: ROUTE_REASON_REQUIRED_MESSAGE };
  } catch {
    return null; // expected: an unresolvable/unreadable caller is not a program member; the route is unchanged
  }
}

module.exports = {
  resolveProgramDb,
  programContextFor,
  claimContextFor,
  programWorkerTitlePrefix,
  prefixProgramWorkerTitle,
  programWorkerTitleFor,
  programRouteReasonRefusal,
  ROUTE_REASON_REQUIRED_MESSAGE,
};
