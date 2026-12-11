'use strict';

// The /sa
// WATCH LIST — the EM adds a session the OWNER handed it, and the EM may then ask it things. The
// session is NOT adopted: no `program_members`
// row is written, so the push-guard and the `SendMessage` deny (lib/program/push-guard.js) never see
// it. That separation is the whole reason `program_watches` is its own table.
//
// CONSENT IS THE OWNER'S OWN WORDS. `memda_program_watch` is EM-only, and the
// session must already be NAMED by the owner: some HUMAN row of the EM's own transcript, inside the
// owner-words window, has to contain the session's id (or a URL carrying it). The evidence reader is
// the SAME one the grants use (`productionOwnerEvidence`, injected as `deps.ownerEvidence`), so a
// session id the model merely thought of — or one that arrived inside CTM-typed text — is refused
// `owner_words_missing`. The matching owner text is stored on the row as `owner_quote`, so the board
// can show the owner what sa was told.
//
// WHAT THIS MODULE DOES NOT DECIDE. The store writes go through the caller's single owner-mutation
// surface (`deps.mutate`), the session facts (`sessionExists`/`sessionTitle`/`sessionsByTitle`) and
// the clock are injected, and the notice rides the program event queue the drain already delivers.
// Nothing here reads a transcript, a file or the network.

const { ProgramError } = require('./staffing');
const { getMember, getProgram, programLabel } = require('./store-read');
const { sessionIdFromUrl, resolveTarget, idFromAskTarget } = require('./session-asks');
// The watch sentence itself comes from
// the renderer that already draws it, so a remote notice cannot drift from a local one.
const { watchNoticeText } = require('./events');
const { OWNER_WORDS_WINDOW_MS } = require('./grants');
// The consent read does NOT keep a
// second copy of the owner-words rule. It asks the ONE shared matcher (lib/program/owner-words-match.js
// #matchOwnerWordsRow), so the watch door, the grant door and the owner-question door judge a quote by
// exactly the same rule — timing echo, `ownerDevice` and the CTM-delivery exclusion included.
const { normalizeQuoteText, matchOwnerWordsRow } = require('./owner-words-match');
// The watched session's
// machine is NAMED by its label here — `machineName || machineInstanceId` is never re-derived, so a
// peer row with no name reads the policy's generic word instead of its id.
const { ownerNameOf } = require('../machine-owner-label');

function refuse(code, message, extra = {}) {
  return new ProgramError(code, message, extra);
}

function requireMutate(deps) {
  if (typeof deps.mutate !== 'function') throw new TypeError('program/watch: deps.mutate is required');
  return deps.mutate;
}

function requireDb(deps) {
  if (!deps.db) throw new TypeError('program/watch: deps.db is required');
  return deps.db;
}

function call(deps, op, args) {
  return Promise.resolve(requireMutate(deps)(op, args));
}

function nowMsOf(deps) {
  if (typeof deps.now !== 'function') return Date.now();
  const value = deps.now();
  if (value instanceof Date) return value.getTime();
  return Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : Date.now();
}

function toIso(deps) {
  return new Date(nowMsOf(deps)).toISOString();
}

/** these doors are the EM's (`program_ops.js#requireEm` rule, on the caller's own program). */
function requireEmRow(db, callerSessionId) {
  const member = callerSessionId ? getMember(db, callerSessionId) : null;
  if (!member || member.role !== 'em') {
    throw refuse('not_em', 'Only the program EM may do that.', { ctm_session_id: callerSessionId });
  }
  return member;
}

/** A session id as a WHOLE token: `…/s#session=<id>` names it, `…<id>x` does not. */
function namesSession(text, sessionId) {
  const hay = String(text === undefined || text === null ? '' : text);
  const id = String(sessionId || '');
  if (!hay || !id) return false;
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^A-Za-z0-9._:-])${escaped}(?![A-Za-z0-9._:-])`).test(hay);
}

/**
 * the consent read: the first HUMAN transcript row of the EM session that names `targetId` and is
 * not also a programmatic submission. `deps.ownerEvidence(emSessionId, sinceIso)` is
 * lib/api/programs.js#productionOwnerEvidence — the same reader the grants attest with, and ASYNC
 * since a caller that did not await it would read `undefined.transcriptRows` and
 * refuse every watch with `owner_words_missing`.
 * @returns {Promise<{text:string, row_ref:string|null, at:string|null}|null>}
 */
async function ownerQuoteFor(targetId, emSessionId, deps) {
  if (typeof deps.ownerEvidence !== 'function') return null;
  const sinceIso = new Date(nowMsOf(deps) - OWNER_WORDS_WINDOW_MS).toISOString();
  let evidence = null;
  try {
    evidence = await deps.ownerEvidence(emSessionId, sinceIso);
  } catch (error) {
    // REPORT: unreadable evidence is never consent — the caller answers `owner_words_missing`, and
    // the owner pastes the URL again (an explicit refusal, never a silent watch).
    console.error('[program-watch] owner evidence read failed:', (error && error.message) || error);
    return null;
  }
  const rows = evidence && Array.isArray(evidence.transcriptRows) ? evidence.transcriptRows : [];
  const submissions = evidence && Array.isArray(evidence.programmaticSubmissions) ? evidence.programmaticSubmissions : [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    if (String(row.provenance || '') !== 'human') continue;
    const text = String(row.text === undefined || row.text === null ? '' : row.text);
    if (!namesSession(text, targetId)) continue;
    const quoteNorm = normalizeQuoteText(text);
    if (!quoteNorm) continue;
    // The ONE shared rule, judged on this row (its own text IS the quote). A carrying submission
    // disqualifies the row only when it could have PRODUCED it (its `at` no later than the row's, plus
    // ECHO_SKEW_MS) AND is not itself a CTM delivery — CTM's `[program …] N updates …` notice yields a
    // `peer` row, so a notice that merely quotes the owner's sentence never stands for the owner's own row.
    if (!matchOwnerWordsRow({ transcriptRows: [row], programmaticSubmissions: submissions, quoteNorm }).ok) continue;
    return {
      text: quoteNorm,
      row_ref: row.row_ref === undefined || row.row_ref === null ? null : String(row.row_ref),
      at: row.at === undefined || row.at === null ? null : String(row.at),
    };
  }
  return null;
}

/**
 * The payload of ONE REMOTE watch notice — `machineInstanceId` is the destination
 * the existing `program.notice` delivery routes by (lib/program/events.js#deliverOutOfBand, which
 * needs no membership on the target machine), and `text` is the sentence the LOCAL notice carries
 * (lib/program/events.js#watchNoticeText), so the watched session reads the same line either way.
 * PURE.
 */
function watchNoticePayload({ programId, programLabel, machineInstanceId, kind }) {
  return {
    program_id: programId,
    program_label: programLabel,
    machineInstanceId: String(machineInstanceId || ''),
    text: watchNoticeText(kind, { program_id: programId, program_label: programLabel }),
  };
}

/** ONE notice to the watched session, through the router (or the store op when there is none). */
async function enqueueWatchEvent(deps, { programId, programLabel, target, kind, payload }) {
  // The notice names the program by its LABEL and always carries the
  // program id beside it, so the label is never the only handle for the session reading it.
  // A caller may hand its OWN payload (the remote watch's `program.notice`); a caller
  // naming none keeps the historical `{ program_id, program_label }` pair, byte for byte.
  const body = payload && typeof payload === 'object'
    ? payload
    : { program_id: programId, program_label: programLabel };
  if (deps.router && typeof deps.router.enqueue === 'function') {
    return deps.router.enqueue({ programId, target, kind, payload: body });
  }
  const at = nowMsOf(deps);
  const result = await call(deps, 'programEventEnqueue', {
    programId, targetCtmSessionId: target, kind, payloadJson: JSON.stringify(body), nextRetryAtMs: at, createdAtMs: at,
  });
  return result && result.id !== undefined && result.id !== null ? Number(result.id) : null;
}

/**
 * The REMOTE half of `resolveTarget`'s miss. An ID-shaped target — a URL carrying
 * `session=`, or a bare uuid — that this machine does not hold is handed to the owner resolver
 * (lib/program/session-owner.js, ONE hub question). A TITLE never leaves this machine: the hub cannot
 * disambiguate titles across machines without a search, so `idFromAskTarget` answers null and the
 * local `target_not_found` stands. Returns null whenever the local refusal is still the answer
 * (no resolver wired, no id, or the id is somehow local after all); throws the caller's
 * `machine_unreachable` only when the resolver says the hub could not be asked.
 * @returns {Promise<{target:{ctmSessionId:string,title:string}, machine:string, machineName:string}|null>}
 * @throws {ProgramError} machine_unreachable
 */
async function remoteWatchTarget(error, raw, callerSessionId, deps) {
  if (!error || error.code !== 'target_not_found') return null;
  const id = idFromAskTarget(raw);
  if (!id) return null; // a title is local-only
  if (typeof deps.resolveSessionOwner !== 'function') return null;
  if (typeof deps.sessionExists === 'function' && deps.sessionExists(id) === true) return null;
  const owner = await deps.resolveSessionOwner(id, { sessionExists: deps.sessionExists, callerSessionId });
  if (owner && owner.owner === 'machine' && owner.machineInstanceId) {
    return {
      target: { ctmSessionId: id, title: '' },
      machine: String(owner.machineInstanceId),
      machineName: ownerNameOf(owner),
    };
  }
  if (owner && owner.owner === 'unreachable') {
    throw refuse('machine_unreachable', `Could not ask the hub which machine runs ${id} (${owner.reason}).`, {
      session: raw, reason: owner.reason,
    });
  }
  return null; // unknown/self: the original `target_not_found` is what the caller sees
}

/**
 * `memda_program_watch`: add `session` (a URL, an id, or an exact title) to the caller EM's watch
 * list, on the owner's own words, and tell the watched session once.
 * @returns {Promise<{ctm_session_id:string, title:string}>}
 * @throws {ProgramError} caller_unresolved | not_em | target_not_found | target_ambiguous | watch_self
 *   | watch_is_lane | already_watched | owner_words_missing
 */
async function watchSession(args = {}, deps = {}) {
  requireMutate(deps);
  const db = requireDb(deps);
  const callerSessionId = String(args.callerSessionId || '').trim();
  if (!callerSessionId) throw refuse('caller_unresolved', 'program_watch needs the caller session identity.', {});
  const member = requireEmRow(db, callerSessionId);
  const program = getProgram(db, member.programId);
  if (!program) throw refuse('program_not_found', 'The caller\'s program no longer exists.', { program_id: member.programId });

  // the resolver, verbatim: a URL (`#session=<id>`), a bare id, or an EXACT unique title. An unknown
  // value is `target_not_found` and an ambiguous one `target_ambiguous` — never a fuzzy guess.
  const raw = String(args.session === undefined || args.session === null ? '' : args.session).trim();
  // A local miss on an ID-shaped target goes to the owner resolver, so a
  // box EM can watch a session on a SIBLING box. A local hit, a title, an ambiguous value or an
  // unwired resolver keeps today's refusal, byte for byte.
  let target;
  let machineId = '';
  let machineName = '';
  try {
    target = resolveTarget(raw, deps);
  } catch (error) {
    const remote = await remoteWatchTarget(error, raw, callerSessionId, deps);
    if (!remote) throw error;
    target = remote.target;
    machineId = remote.machine;
    machineName = remote.machineName;
  }
  const targetId = target.ctmSessionId;
  if (targetId === callerSessionId) {
    throw refuse('watch_self', 'A program cannot watch its own EM session.', { ctm_session_id: targetId });
  }
  // A watch is not membership, so the two ties are mutually exclusive: a session already working for
  // this program is a lane, and "watch" would be a second, weaker tie to the same session.
  const lane = getMember(db, targetId);
  if (lane && String(lane.programId) === String(program.id)) {
    throw refuse('watch_is_lane', 'That session is already a lane in this program.', { ctm_session_id: targetId, program_id: program.id });
  }
  const live = await call(deps, 'programWatchList', { programId: program.id });
  if (((live && live.watches) || []).some((row) => String(row.ctmSessionId) === targetId)) {
    throw refuse('already_watched', 'This program already watches that session.', { ctm_session_id: targetId });
  }
  const quote = await ownerQuoteFor(targetId, callerSessionId, deps);
  if (!quote) {
    throw refuse('owner_words_missing', 'Paste the session\'s URL in this session yourself; sa adds it then.', { session: raw });
  }
  await call(deps, 'programWatchAdd', {
    programId: program.id, ctmSessionId: targetId, ownerQuote: quote.text, addedAt: toIso(deps),
    // bind the machine at the point of use. '' = a LOCAL watch, exactly the row written before.
    machineId: machineId || null,
  });
  const label = program.label || programLabel(program);
  if (machineId) {
    // a remote watch is a NOTICE, not membership — the existing `program.notice` op, routed by
    // `payload.machineInstanceId`, carrying the same `program.watch` sentence the local event renders.
    await enqueueWatchEvent(deps, {
      programId: program.id, programLabel: label, target: targetId, kind: 'program.notice',
      payload: watchNoticePayload({ programId: program.id, programLabel: label, machineInstanceId: machineId, kind: 'program.watch' }),
    });
    return { ctm_session_id: targetId, title: '', machine: machineName };
  }
  await enqueueWatchEvent(deps, {
    programId: program.id, programLabel: label, target: targetId, kind: 'program.watch',
  });
  return { ctm_session_id: targetId, title: target.title };
}

/**
 * `memda_program_unwatch`: the EM takes a session off its watch list. The session may be gone by
 * now (that is a normal reason to unwatch), so this never resolves liveness: the URL/id is read
 * against the ROW, and a row that was not live is `not_watched`.
 * @returns {Promise<{removed:true}>}
 * @throws {ProgramError} caller_unresolved | not_em | not_watched
 */
async function unwatchSession(args = {}, deps = {}) {
  requireMutate(deps);
  const db = requireDb(deps);
  const callerSessionId = String(args.callerSessionId || '').trim();
  if (!callerSessionId) throw refuse('caller_unresolved', 'program_unwatch needs the caller session identity.', {});
  const member = requireEmRow(db, callerSessionId);
  const program = getProgram(db, member.programId);
  if (!program) throw refuse('program_not_found', 'The caller\'s program no longer exists.', { program_id: member.programId });
  const raw = String(args.session === undefined || args.session === null ? '' : args.session).trim();
  const targetId = String(sessionIdFromUrl(raw) || raw).trim();
  if (!targetId) throw refuse('target_not_found', 'program_unwatch needs a session URL or id.', { session: raw });
  const removed = await call(deps, 'programWatchRemove', {
    programId: program.id, ctmSessionId: targetId, removedAt: toIso(deps),
  });
  if (Number((removed && removed.changes) || 0) === 0) {
    throw refuse('not_watched', 'This program does not watch that session.', { ctm_session_id: targetId });
  }
  const label = program.label || programLabel(program);
  const machineId = String((removed && removed.machineId) || '');
  if (machineId) {
    // the ROW says where the session is, so the unwatch notice is routed by it and the
    // resolver is never called again — the session may be unreachable by now, and unwatching must
    // still reach it (or be retried by the outbox) exactly as the watch did.
    await enqueueWatchEvent(deps, {
      programId: program.id, programLabel: label, target: targetId, kind: 'program.notice',
      payload: watchNoticePayload({ programId: program.id, programLabel: label, machineInstanceId: machineId, kind: 'program.unwatch' }),
    });
    return { removed: true };
  }
  await enqueueWatchEvent(deps, {
    programId: program.id, programLabel: label, target: targetId, kind: 'program.unwatch',
  });
  return { removed: true };
}

module.exports = {
  watchSession,
  unwatchSession,
  // Program end withdraws
  // every live watch, and each withdrawal is the SAME notice `memda_program_unwatch` sends. Exported so
  // lib/program/program-ops.js reuses that one renderer instead of growing a second `program.unwatch`
  // writer.
  enqueueWatchEvent,
  // Program end routes a REMOTE watch's unwatch notice by the row's machine too.
  watchNoticePayload,
  namesSession,
  ownerQuoteFor,
  requireEmRow,
};
