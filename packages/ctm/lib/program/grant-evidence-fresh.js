'use strict';

// READ-YOUR-WRITES for the owner-words evidence.
//
// THE FAILURE THIS PREVENTS. An owner approval can come back a bare `quote_not_found` when the
// owner's prompt has not yet reached `conversation_text_items_v2`: the background importer is gated by
// restore-admission and a low-priority delta is refused under load. The evidence reader then reads the
// store as it is, the matcher fails rule (1) before rules (2)/(3) run, and the EM has no reason to
// wait rather than ask the owner again.
//
// THE RULE. Before the owner-words evidence for session S is read, CTM compares S's provider
// log against the bytes v2 has committed (`conversation_ingest_cursor_v2.byte_offset < stat(source).size`).
// While the store is behind, this module asks for a HIGH-priority targeted import (the lane that
// resolves after commit and bypasses the giant defer that stranded the background sweep) and waits,
// bounded by GRANT_EVIDENCE_FRESH_DEADLINE_MS. The evidence is read only after the import commits or the
// deadline passes — never on a store CTM knows is stale.
//
// ALL I/O IS INJECTED (deps: `resolveSourceFiles`, `readCursorOffset`, `statSize`, `requestImport`), so
// a unit test drives it with stubs and this file stays a leaf: no store, no clock, no server edge. The
// production instance is built by the ONE wiring site that owns the real helpers
// (`server/parts/09-notify-conversation.js` — the module that owns `requestTargetedConversationImport`,
// as its owner) and published here through `bindProductionEnsureTranscriptFresh`. It NEVER
// throws: a missing dep, a throwing resolver or an unreadable store answers `import:'unavailable'`, and
// the caller's answer stays `pending` — a failed freshness check is never an approval.

const flags = require('../env-flags');

/** The bound on the request-path import. A 2 s import slice gives two slices inside it. */
const GRANT_EVIDENCE_FRESH_DEADLINE_MS = 4000;

/** The ONE reason this module asks for an import under (also the ledger's trace string). */
const GRANT_EVIDENCE_FRESH_REASON = 'grant-attest-read-your-writes';

/**
 * The freshness the contract names when CTM could not check at all: no dep bound, the flag is off,
 * `sessionId` is empty, or anything threw. Frozen so a caller can never mutate the shared value.
 * @typedef {{fresh:boolean, behind_bytes:number,
 *   import:'not_needed'|'committed'|'deadline'|'refused:ingest_parked'|'refused:load_pressure'|'unavailable'}} Freshness
 * @type {Readonly<Freshness>}
 */
const UNAVAILABLE_FRESHNESS = Object.freeze({ fresh: false, behind_bytes: 0, import: 'unavailable' });

/** One non-negative byte count from whatever a stat/cursor reader answered (never a NaN, never negative). */
function byteCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

/**
 * The deadline arm of the race, as ONE `Promise.race` whose timer is CLEARED as soon as either arm
 * settles — so a fast import never leaves a live 4 s timer behind (no handle leaks),
 * and a slow one still answers at the deadline. Deliberately not `unref()`d: an unref'd timer is the
 * only pending handle in a bare unit process, and Node would exit instead of answering `deadline`.
 */
function raceWithDeadline(promise, ms) {
  let timer = null;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'deadline' }), Math.max(0, Number(ms) || 0));
  });
  return Promise.race([promise, deadline]).finally(() => { if (timer) clearTimeout(timer); });
}

/** One `import` verdict from whatever `requestImport` resolved ('committed' | 'refused:<skipped>'). */
function importKindFor(result, kind) {
  if (kind === 'deadline') return 'deadline';
  if (kind === 'error') return 'unavailable';
  if (!result || typeof result !== 'object') return 'committed';
  if (result.accepted === false) return `refused:${String(result.skipped || 'unknown').trim() || 'unknown'}`;
  return 'committed';
}

/**
 * Build one `ensureTranscriptFreshForSession` over an injected I/O bag.
 *
 *   resolveSourceFiles(sessionId) -> string[] | Promise<string[]>  the session's v2-ingest source paths
 *       (the same resolver the session-read catch-up uses: server/parts/20-api-session.js
 *       #_catchUpTranscriptStoreForSession's file list, filtered to the files v2 actually ingests —
 *       a subagent transcript or an unknown provider has no cursor and contributes no pending bytes)
 *   readCursorOffset(file, sessionId) -> number   `conversation_ingest_cursor_v2.byte_offset`
 *   statSize(file, sessionId)         -> number   the file's current byte size
 *   requestImport(ids, reason, opts)  -> Promise<{accepted?:boolean, skipped?:string}>
 *       the targeted import (server/parts/09-notify-conversation.js#requestTargetedConversationImport),
 *       called at `{priority:'high', maxContinuationSlices:4}`
 *
 * The two per-file readers take `sessionId` as a second argument because a production reader needs it
 * (the cursor source id is `<provider>:<agentSessionId>[:bak]`, and only the session names the two); a
 * stub that ignores it is still a valid reader.
 *
 * @param {object} io
 * @returns {(sessionId:string, options?:{deadlineMs?:number, reason?:string}) => Promise<Freshness>}
 */
function createEnsureTranscriptFreshForSession(io = {}) {
  const bag = io && typeof io === 'object' ? io : {};
  const { resolveSourceFiles, readCursorOffset, statSize, requestImport } = bag;
  // A bag missing any one of the four is 'unavailable' for every call — never a partial read that
  // would report a store as fresh because the cursor reader was the part that was missing.
  const injectable = typeof resolveSourceFiles === 'function' && typeof readCursorOffset === 'function'
    && typeof statSize === 'function' && typeof requestImport === 'function';

  /** `behind` = sum over files of max(0, size - offset), the one byte arithmetic. */
  async function behindBytesFor(files, sessionId) {
    let behind = 0;
    for (const file of files) {
      const size = byteCount(await statSize(file, sessionId));
      const offset = byteCount(await readCursorOffset(file, sessionId));
      behind += Math.max(0, size - offset);
    }
    return behind;
  }

  return async function ensureTranscriptFreshForSession(sessionId, options = {}) {
    const { deadlineMs = GRANT_EVIDENCE_FRESH_DEADLINE_MS, reason = GRANT_EVIDENCE_FRESH_REASON } = options || {};
    try {
      // The flag is read FIRST: off means "do not touch the store at all". The switch is the only
      // place CTM_GRANT_EVIDENCE_FRESH is read (lib/env-flags.js), so the matcher is untouched by it.
      if (!flags.grantEvidenceFreshEnabled()) return { ...UNAVAILABLE_FRESHNESS };
      if (!injectable) return { ...UNAVAILABLE_FRESHNESS };
      const id = String(sessionId || '').trim();
      if (!id) return { ...UNAVAILABLE_FRESHNESS };
      const resolved = await resolveSourceFiles(id);
      const files = [...new Set((Array.isArray(resolved) ? resolved : [])
        .map((value) => String(value || '').trim()).filter(Boolean))];
      // No source file at all is not "behind": there is nothing the store failed to admit.
      if (!files.length) return { fresh: true, behind_bytes: 0, import: 'not_needed' };
      if (await behindBytesFor(files, id) === 0) return { fresh: true, behind_bytes: 0, import: 'not_needed' };
      // The import is started ONCE and raced against the deadline. Its own rejection is an arm of the
      // race (never an unhandled rejection, never a throw into the caller).
      const raced = await raceWithDeadline(Promise.resolve()
        .then(() => requestImport(files, String(reason || GRANT_EVIDENCE_FRESH_REASON), {
          priority: 'high', maxContinuationSlices: 4,
        }))
        .then((result) => ({ kind: 'import', result }), () => ({ kind: 'error' })), deadlineMs);
      // Step 4: RE-STAT after the import (or the deadline) and report what is true now. A refusal
      // or an error that still caught the store up is `fresh:true` with its own `import` verdict.
      const behind = await behindBytesFor(files, id);
      return { fresh: behind === 0, behind_bytes: behind, import: importKindFor(raced.result, raced.kind) };
    } catch {
      // REPORT by value, never by throw: an unreadable freshness source leaves the caller's answer
      // `pending`, which is the same fail-closed answer every other broken evidence seam gives.
      return { ...UNAVAILABLE_FRESHNESS };
    }
  };
}

// The production instance, bound ONCE by the wiring site that owns the real I/O (see the header). Null
// until then — a process that never loaded that part answers 'unavailable', never a guess.
let _production = null;

/** Bind the production `ensureTranscriptFreshForSession` (the ONE wiring call). */
function bindProductionEnsureTranscriptFresh(io) {
  _production = createEnsureTranscriptFreshForSession(io);
  return _production;
}

/** True when a production instance has been bound (a test asserts the wiring ran, never the I/O). */
function hasProductionEnsureTranscriptFresh() {
  return typeof _production === 'function';
}

/**
 * The production 2-argument entry point. `options.io` (a unit test's stub bag) is honoured
 * so the module export itself can be driven; without one this is the bound production instance, and
 * with no binding at all it answers the absent-dep freshness.
 */
function ensureTranscriptFreshForSession(sessionId, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const impl = opts.io ? createEnsureTranscriptFreshForSession(opts.io) : _production;
  if (typeof impl !== 'function') return Promise.resolve({ ...UNAVAILABLE_FRESHNESS });
  return impl(sessionId, opts);
}

module.exports = {
  GRANT_EVIDENCE_FRESH_DEADLINE_MS,
  GRANT_EVIDENCE_FRESH_REASON,
  UNAVAILABLE_FRESHNESS,
  createEnsureTranscriptFreshForSession,
  bindProductionEnsureTranscriptFresh,
  hasProductionEnsureTranscriptFresh,
  ensureTranscriptFreshForSession,
};
