'use strict';

// Rulings — recorded word-for-word, versioned per scope, and delivered as a DELTA to every program session
// that is behind.
//
// "Rulings are data, injected, never compacted away." A ruling row holds the ruling text
// byte-for-byte (`text_verbatim`), a scope ('global' or a program id) and a monotonically increasing
// `version` within that scope; `revoked_at` marks one the owner withdrew. Three surfaces read them:
//   * `program_board` / the lane brief render the WHOLE active set (lib/program/board.js)
//   * a delivery to a program member whose `rulings_seen_version` is behind is PREFIXED with the
//     delta (lib/program/events.js#drainOnce, wired here through the injected `rulings` collaborator);
//   * for a Claude lead the same delta rides the hook notice path (lib/api/ingress.js).
//
// THE DECISION ("the column is one integer"). `program_members` carries ONE
// integer, `rulings_seen_version`, and it tracks the PROGRAM scope's version only:
//
//   * Program scope: version IS the watermark. The delta is every program-scope ruling with
//     `version > rulings_seen_version`, classified `added` when it is still active and `revoked`
//     when `revoked_at` is set — i.e. a ruling the owner withdrew before this session ever saw it
//     arrives as a withdrawal, never as a live rule. `toVersion` is the scope's max version, so the
//     watermark can move forward in one write and a second delivery of the same state carries no
//     delta at all.
//   * Global scope: NOT tracked by the watermark (one integer cannot order two scopes, and a global
//     ruling is not "behind" anyone in particular — it reaches every program at once). Global
//     rulings are few, so they are rendered IN FULL in the `ruling.changed` event text instead
//     (lib/program/events.js#eventLine), which is the delivery path that carries them to the EM and
//     every live lane. `rulingsDelta` therefore never lists a global ruling.
//   * A revoke is a change — and a VERSIONED one: the store op
//     (lib/storage/program-store.js#programRulingRevoke) gives the withdrawn ruling the scope's NEXT
//     version inside its transaction, so the withdrawal reaches EVERY member whose watermark is
//     behind, not only the ones that happened to be alive for the one-off event. A revoke therefore
//     fans out the same `ruling.changed` event (with the ruling's own scope, and the withdrawn words
//     in its text) to the EM and every live lane, AND appears in the next delta of any session that
//     had already consumed the ruling before the withdrawal. `toVersion` moves past the revoke in the
//     same write, so the withdrawal is delivered exactly once per session.
//   * Every rendered line
//     names the SPEAKER and the LISTENER. A line renders `owner ruling <id> (<scope>, vN): "<words>" —
//     said to <filer identity>` plus the filer's OWN context, and a withdrawal renders `… WITHDRAWN by
//     <actor> … — reason: "<reason>". The words were: "<words>"`. The old actor-less `revoked: "…"`
//     fragment is gone for good (both here and in lib/program/events-render.js#rulingLine).
//
// Everything is injected: `store(op, args)` is the program store's single owner mutation,
// `db` is a READ handle (a handle or a `() => handle`), `router` is the event producer (an object, or
// a `() => router` for a caller that wires the router after this module — lib/api/programs.js does),
// and `now` is the clock. No `process.env`, no `fs`, no `lib/api-*`: this module is drivable from a
// unit test over an in-memory handle, exactly like lib/program/events.js.

const { ProgramError } = require('./staffing');
const { getMember, getProgram, getProgramLabel, toRulingRow } = require('./store-read');
const { resolveProgramDb } = require('./membership');

// Keeping the ruling text byte-for-byte is a promise about CONTENT, not length: the cap is a bound on a
// pathological paste, and it REFUSES rather than truncates — a silently shortened ruling is a ruling
// the owner did not give.
const MAX_RULING_CHARS = 4000;
const GLOBAL_SCOPE = 'global';
const RULING_SCOPES = Object.freeze(['program', GLOBAL_SCOPE]);
// The rendered ruling
// line's own budget — the same 1200 lib/program/events-render.js#RULING_LINE_MAX uses, because the
// delta and the one-off event render the SAME two sentences. Over budget the CONTEXT is what
// shortens: the owner's words and the filer/withdrawer identities are the parts a reader acts on.
const RULING_LINE_MAX = 1200;
const RULING_NOT_RECORDED = 'not recorded (filed before provenance)';
const RULING_WITHDRAWER_NOT_RECORDED = 'a session not recorded';

/** `HH:MMZ` from an ISO stamp, or '' when absent/unparsable. PURE. */
function clockHHMM(value) {
  const at = Date.parse(String(value === undefined || value === null ? '' : value));
  return Number.isFinite(at) ? new Date(at).toISOString().slice(11, 16) : '';
}

/** `global`, or `program "<label>"` when a label is available, else the raw scope id. PURE. */
function rulingScopeName(scope, label) {
  const value = String(scope === undefined || scope === null ? '' : scope);
  if (value === GLOBAL_SCOPE) return GLOBAL_SCOPE;
  const text = String(label === undefined || label === null ? '' : label).trim();
  return text ? `program "${text}"` : value;
}

/** Clip `text` to `max` chars, ending with an ellipsis. PURE (mirrors events-render.js#clip). */
function clipTo(text, max) {
  const value = String(text === undefined || text === null ? '' : text);
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;
}

/**
 * The ONE rendered sentence for a ruling entry, from the DELTA's own fields —
 * the same two templates lib/program/events-render.js renders for `ruling.changed`. An entry that
 * carries no provenance (a row written before provenance was recorded) says so rather than printing a bare quote.
 * PURE; the caller owns the delta's `+ `/`− ` prefix.
 * @param {object} entry a `rulingsDelta` added/revoked entry (snake_case fields)
 * @param {{reader?:string, scopeLabel?:string}} [opts] the reading session, and the program's label
 */
function rulingEntryLine(entry, opts = {}) {
  const ruling = entry && typeof entry === 'object' ? entry : {};
  const id = String(ruling.id || '');
  const scopeName = rulingScopeName(ruling.scope, opts.scopeLabel);
  const words = String(ruling.text_verbatim === undefined || ruling.text_verbatim === null ? '' : ruling.text_verbatim);
  if (ruling.revoked || ruling.revoked_at) {
    let line = `owner ruling ${id} (${scopeName}) WITHDRAWN by `
      + `${String(ruling.revoked_by_line || '').trim() || RULING_WITHDRAWER_NOT_RECORDED}`;
    const at = clockHHMM(ruling.revoked_at);
    if (at) line += ` at ${at}Z`;
    const reason = String(ruling.revoke_reason || '').trim();
    if (reason) line += ` — reason: "${reason}"`;
    return clipTo(`${line}. The words were: "${words}"`, RULING_LINE_MAX);
  }
  const filedBy = String(ruling.filed_by || '');
  const filer = String(ruling.filed_by_line || '').trim() || RULING_NOT_RECORDED;
  let head = `owner ruling ${id} (${scopeName}, v${Number(ruling.version) || 0}): "${words}" — said to ${filer}`;
  const at = clockHHMM(ruling.said_at);
  if (at) head += ` at ${at}Z`;
  const otherSession = opts.reader && filedBy && String(opts.reader) !== filedBy
    ? '. It was said to another session: it gives you no approval.'
    : '';
  const context = String(ruling.context || '').trim();
  if (!context) return clipTo(`${head}${otherSession}`, RULING_LINE_MAX);
  const full = `${head}; context from that session: "${context}"${otherSession}`;
  if (full.length <= RULING_LINE_MAX) return full;
  // Over budget: the CONTEXT shortens first (context is the filer's gloss, never the owner's words).
  const room = RULING_LINE_MAX - head.length - '; context from that session: ""'.length - otherSession.length;
  const shortened = room > 1 ? clipTo(context, room) : '';
  return clipTo(`${head}; context from that session: "${shortened}"${otherSession}`, RULING_LINE_MAX);
}

/** one-line-per-fact rendering of a delta. Pure; the caller owns any prefixing. */
function renderDelta(delta) {
  if (!delta) return '';
  const lines = [`Owner rulings changed (v${Number(delta.fromVersion) || 0}→v${Number(delta.toVersion) || 0}):`];
  const opts = { reader: delta.reader || null };
  for (const ruling of Array.isArray(delta.added) ? delta.added : []) {
    lines.push(`+ ${rulingEntryLine(ruling, { ...opts, scopeLabel: ruling && ruling.program_label })}`);
  }
  for (const ruling of Array.isArray(delta.revoked) ? delta.revoked : []) {
    lines.push(`− ${rulingEntryLine({ ...ruling, revoked: true }, { ...opts, scopeLabel: ruling && ruling.program_label })}`);
  }
  return lines.join('\n');
}

/** Trim OUTER whitespace only and enforce the cap. Throws a typed refusal. */
function rulingTextFrom(value) {
  const text = value === null || value === undefined ? '' : String(value);
  const trimmed = text.trim();
  if (!trimmed) throw new ProgramError('ruling_text_required', 'a ruling needs the owner\'s words');
  if (trimmed.length > MAX_RULING_CHARS) {
    throw new ProgramError('ruling_text_too_long', `a ruling is capped at ${MAX_RULING_CHARS} characters`, {
      max: MAX_RULING_CHARS, length: trimmed.length,
    });
  }
  return trimmed;
}

function normalizedScope(value, programId) {
  const raw = value === null || value === undefined || value === '' ? 'program' : String(value);
  if (!RULING_SCOPES.includes(raw)) {
    throw new ProgramError('invalid_scope', `Unknown ruling scope: ${raw}`, { scope: raw, options: [...RULING_SCOPES] });
  }
  if (raw === GLOBAL_SCOPE) return GLOBAL_SCOPE;
  if (!programId) throw new ProgramError('program_required', 'a program-scoped ruling needs a program id');
  return programId;
}

/** A handle from either caller shape: a ready handle, or a `() => handle` getter. */
function handleOf(db) {
  const handle = typeof db === 'function' ? db() : db;
  return handle && typeof handle.prepare === 'function' ? handle : null;
}

/**
 * The ruling DELTA for one session, or null when the session is not a program member or is not behind.
 * Read-only and never throws: a database that has never run a program has no program tables, and an
 * absent table is simply "nothing is behind" (the caller's delivery path is unchanged).
 * @param {object|Function} db a READ handle, or a getter returning one
 * @param {string} ctmSessionId
 * @returns {null | {programId:string, reader:string, fromVersion:number, toVersion:number,
 *   added:Array<object>, revoked:Array<object>}} each entry carries the provenance —
 *   `{id, version, scope, program_label, text_verbatim, filed_by, filed_by_line, context, said_at,
 *   revoked_by_line, revoke_reason, revoked_at}`.
 */
function rulingsDelta(db, ctmSessionId) {
  const handle = handleOf(db);
  if (!handle || !ctmSessionId) return null;
  let member;
  let rows;
  try {
    member = getMember(handle, ctmSessionId);
    if (!member) return null;
    rows = handle.prepare('SELECT * FROM program_rulings WHERE scope = ? ORDER BY version ASC, id ASC')
      .all(String(member.programId)).map(toRulingRow);
  } catch {
    // expected: the program tables do not exist yet on a database that never ran a program — a
    // session on such a database is not a program member, so nothing is behind and nothing is sent
    return null;
  }
  const fromVersion = member.rulingsSeenVersion;
  const toVersion = rows.reduce((max, ruling) => Math.max(max, ruling.version), 0);
  if (toVersion <= fromVersion) return null;
  const fresh = rows.filter((ruling) => ruling.version > fromVersion);
  // Every entry carries the SAME provenance the one-off `ruling.changed` payload does, so
  // the two renderers cannot disagree about who filed the words or who withdrew them. `program_label`
  // is what makes `program "<label>"` scope name possible in a pure renderer.
  const programLabel = getProgramLabel(handle, member.programId);
  const provenance = (ruling) => ({
    id: ruling.id,
    version: ruling.version,
    scope: ruling.scope,
    program_label: programLabel,
    text_verbatim: ruling.textVerbatim,
    filed_by: ruling.filedBySession,
    filed_by_line: ruling.filedByLine,
    context: ruling.context,
    said_at: ruling.saidAt,
    revoked_by_line: ruling.revokedByLine,
    revoke_reason: ruling.revokeReason,
    revoked_at: ruling.revokedAt,
  });
  const added = fresh.filter((ruling) => !ruling.revokedAt).map(provenance);
  const revoked = fresh.filter((ruling) => Boolean(ruling.revokedAt)).map(provenance);
  if (!added.length && !revoked.length) return null;
  // `reader` is the session this delta is going to: "it was said to another session" sentence
  // depends on comparing the reader with the filing session, and only the caller knows the reader.
  return { programId: member.programId, reader: String(ctmSessionId), fromVersion, toVersion, added, revoked };
}

/**
 * Build the store-bound rulings surface.
 * @param {object} deps
 * @param {Function} deps.store the program store's single owner mutation: store(op, args)
 * @param {object|Function} deps.db a READ handle, or a getter returning one
 * @param {object|Function} [deps.router] the event producer (lib/program/events.js), or `() => router`
 * @param {Function} [deps.now] () => Date | number
 */
function createRulings(deps = {}) {
  const store = typeof deps.store === 'function' ? deps.store : (deps.store && deps.store.mutate);
  if (typeof store !== 'function') throw new TypeError('program/rulings: deps.store (op, args) is required');
  if (deps.db === undefined || deps.db === null) throw new TypeError('program/rulings: deps.db is required');

  function handle() {
    return typeof deps.db === 'function' ? deps.db() : deps.db;
  }

  function nowIso() {
    const value = typeof deps.now === 'function' ? deps.now() : Date.now();
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
  }

  // A late-bound router: lib/api/programs.js configures this module before server/init/14.js builds
  // the event router and hands it back through setEventRouter(), so `deps.router` may be a getter.
  function routerFor() {
    const router = typeof deps.router === 'function' ? deps.router() : deps.router;
    return router && typeof router.onRulingChanged === 'function' ? router : null;
  }

  // The ruling open-items sweep (lib/program/ruling-open-items.js), built LAZILY on
  // the first addRuling — so a caller that only delivers deltas (lib/api/ingress.js) pays for it never,
  // and a wiring fault degrades to "no sweep" rather than failing the ruling write.
  let openItemsInstance;
  function openItemsOf() {
    if (openItemsInstance !== undefined) return openItemsInstance;
    try {
      openItemsInstance = typeof deps.openItemsFor === 'function'
        ? (deps.openItemsFor() || null)
        : (deps.openItems && typeof deps.openItems.notify === 'function' ? deps.openItems : null);
    } catch (error) {
      // REPORT: the sweep is a notice; a wiring fault must never break the ruling the owner gave.
      console.error('[program-rulings] ruling open-items wiring failed:', (error && error.message) || error);
      openItemsInstance = null;
    }
    return openItemsInstance;
  }

  /** after the fan-out, tell each program's EM what is open there. Failure is REPORTED, never thrown. */
  async function notifyOpenItems({ rulingId, version, programIds }) {
    const sweep = openItemsOf();
    if (!sweep || typeof sweep.notify !== 'function') return;
    try {
      await sweep.notify({ rulingId, version, programIds });
    } catch (error) {
      console.error('[program-rulings] ruling open-items sweep failed:', (error && error.message) || error);
    }
  }

  /** Every program that has a member — the fan-out set of a GLOBAL ruling ("it reaches every program"). */
  function programIdsWithMembers() {
    const db = handle();
    if (!db || typeof db.prepare !== 'function') return [];
    try {
      return db.prepare('SELECT DISTINCT program_id FROM program_members ORDER BY program_id ASC')
        .all().map((row) => String(row.program_id));
    } catch {
      // expected: no program tables yet (a database that never ran a program) — no program can have a
      // member, so a global ruling has nowhere to fan out to
      return [];
    }
  }

  /** One typed row by id, or null (unknown id, or no program tables at all). */
  function rulingRow(id) {
    const db = handle();
    if (!db || typeof db.prepare !== 'function' || !id) return null;
    try {
      return toRulingRow(db.prepare('SELECT * FROM program_rulings WHERE id = ?').get(String(id)));
    } catch {
      // expected: no program_rulings table yet — the id cannot name a ruling that exists
      return null;
    }
  }

  async function fanOut({
    scope, rulingId, version, textVerbatim = null, revoked = false,
    filedBySession = null, filedByLine = null, context = null, saidAt = null,
    revokedByLine = null, revokeReason = null, revokedAt = null,
  }) {
    const router = routerFor();
    if (!router) return [];
    const programIds = scope === GLOBAL_SCOPE ? programIdsWithMembers() : [scope];
    const ids = [];
    for (const programId of programIds) {
      try {
        ids.push(...(await router.onRulingChanged({
          programId, rulingId, version, scope, text: textVerbatim, revoked,
          // The provenance the producer forwards into the payload — the router adds
          // only the fields that are present, so a caller that passes none writes no provenance fields.
          filedBySession, filedByLine, context, saidAt, revokedByLine, revokeReason, revokedAt,
        }) || []));
      } catch (error) {
        // REPORT: the ruling is already stored — a fan-out failure costs a wake (the sweep re-derives
        // state from the rows), never the ruling itself.
        console.error('[program-rulings] onRulingChanged failed:', (error && error.message) || error);
      }
    }
    return ids;
  }

  /**
   * Capture one ruling VERBATIM. The version is minted by the store (max+1 within the scope,
   * in one transaction), so two concurrent additions can never share a version.
   * @throws {ProgramError} `ruling_text_required` / `ruling_text_too_long` / `invalid_scope` / `program_required`, and `program_not_found` for a program-scope ruling whose program does not
   *   exist (including on a database that never ran a program — there the `programs` table is absent,
   *   which is the same answer, not a SQLITE_ERROR).
   * @returns {Promise<{id:string, scope:string, version:number, eventIds:number[]}>}
   */
  async function addRuling(input = {}) {
    const programId = input.programId === null || input.programId === undefined ? '' : String(input.programId);
    const scope = normalizedScope(input.scope, programId);
    const textVerbatim = rulingTextFrom(input.textVerbatim);
    // A program-scope ruling must name a program that exists; otherwise it is stored under a scope
    // nobody reads. A database that never ran a program has no `programs` table at all, and that read
    // throws SQLITE_ERROR — the SAME answer this check is already deciding ("this program does not
    // exist"), so it is caught here rather than escaping the door as a 500.
    if (scope !== GLOBAL_SCOPE) {
      let program = null;
      try {
        program = getProgram(handle(), programId);
      } catch {
        /* expected: no `programs` table yet on a database that never ran a program — the program
 cannot exist, so the ruling is refused as program_not_found, never as a SQLITE_ERROR*/
        program = null;
      }
      if (!program) throw new ProgramError('program_not_found', `No program with id ${programId}.`);
    }
    // The caller's PROVEN session (the route stamps it from the bearer) and
    // the filer's OWN context travel with the ruling. The store writes `said_in_session` with the same
    // value as `filed_by_session`, so an older reader and the new one cannot disagree about the
    // speaker. No validation here — the DOOR owns 20..400 refusal.
    const filedBySession = input.filedBySession === null || input.filedBySession === undefined ? null : String(input.filedBySession);
    const filedByLine = input.filedByLine === null || input.filedByLine === undefined ? null : String(input.filedByLine);
    const context = input.context === null || input.context === undefined ? null : String(input.context);
    const saidAt = nowIso();
    const result = await store('programRulingAdd', {
      scope, textVerbatim, saidAt, filedBySession, filedByLine, context,
    }) || {};
    const version = Number(result.version) || 0;
    // A GLOBAL ruling is rendered in full in the event text (the one integer cannot watermark it);
    // a program-scope ruling rides the delta instead, so its event line stays short.
    const eventIds = await fanOut({
      scope, rulingId: result.id, version,
      textVerbatim: scope === GLOBAL_SCOPE ? textVerbatim : null,
      filedBySession, filedByLine, context, saidAt,
    });
    // The open-items push, AFTER the fan-out, for every program it reached. A
    // global ruling reaches every program with members; a program-scope ruling reaches its own program.
    await notifyOpenItems({
      rulingId: result.id,
      version,
      programIds: scope === GLOBAL_SCOPE ? programIdsWithMembers() : [String(scope)],
    });
    return { id: result.id, scope, version, eventIds };
  }

  /**
   * Withdraw a ruling. A revoke is itself a VERSIONED change: the store op gives the ruling the
   * scope's next version inside its transaction, so the withdrawal reaches every member whose
   * watermark is behind through the next `rulingsDelta`, in addition to the one-off `ruling.changed`
   * event below (whose text carries the withdrawn words, so a lane that already consumed the ruling
   * learns it no longer applies). Idempotent: a second revoke reports `changes: 0` and fans nothing out.
   * @returns {Promise<{changes:number, found:boolean}>}
   */
  async function revokeRuling(input = {}) {
    const id = input.id === null || input.id === undefined ? '' : String(input.id);
    const existing = rulingRow(id);
    if (!existing) return { changes: 0, found: false };
    // WHO withdrew it (the route's bearer-proven caller) and WHY. The store clips
    // the reason at 400; a caller that names neither writes the same all-NULL row this op wrote before.
    const revokedBySession = input.revokedBySession === null || input.revokedBySession === undefined ? null : String(input.revokedBySession);
    const revokedByLine = input.revokedByLine === null || input.revokedByLine === undefined ? null : String(input.revokedByLine);
    const reason = input.reason === null || input.reason === undefined ? null : String(input.reason);
    const revokedAt = nowIso();
    const result = await store('programRulingRevoke', { id, revokedAt, revokedBySession, revokedByLine, reason }) || {};
    const changes = Number(result.changes) || 0;
    if (changes > 0) {
      // Re-read: the store bumped the row to the scope's next version, and the event must name the
      // version the row now carries — the same `toVersion` the delta header will print.
      const after = rulingRow(id) || existing;
      await fanOut({
        scope: after.scope, rulingId: id, version: after.version,
        textVerbatim: existing.textVerbatim, revoked: true,
        revokedByLine, revokeReason: reason, revokedAt,
      });
    }
    return { changes, found: true };
  }

  /**
   * Move ONE session's watermark to its program scope's version. Reads the member first so the
   * upsert preserves program/role/ticket/joined_at, and never moves the watermark backwards.
   * @returns {Promise<{changes:number}>}
   */
  async function markRulingsSeen(ctmSessionId, toVersion) {
    if (!ctmSessionId) return { changes: 0 };
    let member;
    try {
      member = getMember(handle(), ctmSessionId);
    } catch {
      // expected: no program tables yet — there is no membership row to move forward
      return { changes: 0 };
    }
    if (!member) return { changes: 0 };
    const target = Number(toVersion);
    if (!Number.isFinite(target) || Math.trunc(target) <= member.rulingsSeenVersion) return { changes: 0 };
    const result = await store('programMemberUpsert', {
      ctmSessionId: member.ctmSessionId,
      programId: member.programId,
      role: member.role,
      ticketId: member.ticketId,
      rulingsSeenVersion: Math.trunc(target),
      joinedAt: member.joinedAt,
    }) || {};
    return { changes: Number(result.changes) || 0 };
  }

  return {
    addRuling,
    revokeRuling,
    rulingsDelta: (ctmSessionId, explicitDb) => rulingsDelta(explicitDb || deps.db, ctmSessionId),
    markRulingsSeen,
    renderDelta,
    // The ONE typed ruling row by id — the same reader `revokeRuling` uses, so
    // a reference footnote (lib/program/reference-notes.js) and the revoke both see one row shape.
    readRuling: (id) => rulingRow(id),
    handle,
    maxRulingChars: MAX_RULING_CHARS,
  };
}

/**
 * The rulings surface for a caller that holds a db MODULE (the server's `S.dbModule`), the way
 * lib/api/ingress.js and lib/api/programs.js do: the write goes through the module's single owner
 * mutation, the read through the 'programs' (core) handle lib/program/membership.js#resolveProgramDb
 * resolves. Never throws on a module without program plumbing — the caller gets null and skips.
 * @returns {object|null}
 */
function createRulingsForDbModule(dbModule, options = {}) {
  if (!dbModule || typeof dbModule !== 'object') return null;
  const store = (op, args) => {
    if (typeof dbModule.programStoreMutate === 'function') return dbModule.programStoreMutate(op, args);
    if (typeof dbModule.runDbOwnerMutationAction === 'function') {
      return dbModule.runDbOwnerMutationAction('programStoreMutate', [op, args]);
    }
    throw Object.assign(new Error('program/rulings: no program store is configured'), { code: 'store_unavailable' });
  };
  return createRulings({
    store,
    db: () => resolveProgramDb({ dbModule }),
    router: options.router || null,
    now: options.now,
    // The open-items sweep is INJECTED, never built here. Building it in this module
    // would require lib/program/watchdog.js (the ONE program-event writer), and watchdog -> ... ->
    // lib/program/events.js -> events/init/01.js already requires THIS module (S.createRulings), so a
    // static require here closes a dependency cycle (tools/dependency-lint.js, baseline 0). The caller
    // that constructs rulings over a db module — lib/api/programs/parts/03-register.js — passes its own
    // `openItemsFor`, over both the shared follow-ups instance and the watchdog writer. A db-module caller
    // that files no ruling (lib/api/ingress.js: it only renders deltas) passes none and gets no sweep.
    openItemsFor: options.openItemsFor || null,
  });
}

module.exports = {
  createRulings,
  createRulingsForDbModule,
  rulingsDelta,
  renderDelta,
  rulingTextFrom,
  MAX_RULING_CHARS,
  GLOBAL_SCOPE,
  RULING_SCOPES,
};
