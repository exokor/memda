'use strict';

/*
 * WP-2A: the owner-side store
 * for durable APPROVED session-model intent.
 *
 * ONE store, bound by db.js to `dbFor('session_model_intent')`, and only db.js constructs it. Its API
 * is exactly the approved handle-local set — get / readOnHandle / assertRevisionOnHandle /
 * commitFromTransitionOnHandle — with NO generic intent writer, no arbitrary intent-JSON action and no
 * independent write queue: an accepted, confirmed transition is the only way approved intent is
 * written, and `commitFromTransitionOnHandle` refuses any input that does not match the IMMUTABLE
 * journal row it reloads by the caller's own transition id.
 *
 * Typed failure contract:
 *   session_model_intent_unavailable — missing/unavailable schema or handle (a real absence, never a
 *                                      corruption);
 *   session_model_intent_invalid     — incompatible schema, invalid JSON/DTO/revision, or invalid
 *                                      journal-derived commit input (including a missing journal
 *                                      TABLE/ROW, a foreign session, or a mismatched approval).
 *   model_revision_changed           — the durable approved intent moved under a valid precondition;
 *   model_owner_changed              — the immutable SOURCE owner no longer maps to this session;
 *   model_effort_changed             — the immutable `none` action cannot resolve a real divergence.
 * Corruption is NEVER reported as absence, as generic success or as an untyped retry.
 */

const {
  validateSessionModelApproval,
  validateSessionModelIntent,
  validateSessionModelIntentRequest,
  validateSessionModelEffortAction,
  classifySessionModelIntentSelection,
  buildSessionModelIntentEvidenceId,
  agentTypeForHarness,
} = require('../session-model-intent-contract');
const { assertSessionModelIntentSchema, sessionModelIntentTableExists } = require('../migrations/v53-session-model-intent');
// The ONE complete bounded journal recipe validation, reused for BOTH the caller-supplied and the
// loaded-journal source/target recipe. A parallel narrow whitelist here would silently drop (or
// refuse) the real producer's provider/context metadata fields, so there is deliberately no second
// recipe schema implementation in this module. lead-model-transition-store imports only the PURE
// contract, so this import creates no construction cycle.
const { validateRecipe } = require('../lead-model-transition-store');
const { canonicalJson } = require('@memda/shared/coding-model-deployment');

const UNAVAILABLE_CODE = 'session_model_intent_unavailable';
const INVALID_CODE = 'session_model_intent_invalid';
const REVISION_CHANGED_CODE = 'model_revision_changed';
const EFFORT_CHANGED_CODE = 'model_effort_changed';
const OWNER_CHANGED_CODE = 'model_owner_changed';
const JOURNAL_TABLE = 'coding_model_transitions';
const EFFORT_TABLE = 'session_lead_effort';
// The existing journal effort grammar (lib/lead-model-transition-store.js). It is a bounded
// non-empty LEVEL grammar, deliberately NOT a current-catalog membership list: a historical level
// name that is no longer served must stay valid.
const EFFORT_LEVEL_RE = /^[a-z]{2,12}$/;

const COMMIT_INPUT_KEYS = Object.freeze([
  'ctmSessionId', 'transitionId', 'approval', 'request', 'targetRecipe', 'completedTurnId', 'effortAction', 'changedAtMs',
]);

function intentError(code, message, cause) {
  const error = new Error(message);
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

function isIntentError(error) {
  const code = error && error.code;
  return code === UNAVAILABLE_CODE || code === INVALID_CODE;
}

function unavailable(message, cause) { return intentError(UNAVAILABLE_CODE, message, cause); }
function invalid(message, cause) { return intentError(INVALID_CODE, message, cause); }

/*
 * A "plain object" here is exactly a JSON-shaped record (Object.prototype or null prototype). A
 * Date, Map, Buffer, RegExp or class instance is a non-plain DTO and is refused rather than coerced.
 */
function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function requireSessionId(value) {
  if (typeof value !== 'string') throw invalid('the intent session id must be a string');
  const clean = value.trim();
  if (!clean || clean !== value || Buffer.byteLength(clean, 'utf8') > 256) throw invalid('the intent session id is not bounded owner text');
  return clean;
}

function requireExpectedRevision(value) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw invalid('the expected intent revision must be a non-negative safe integer');
  return value;
}

function requireChangedAtMs(value) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw invalid('changedAtMs must be a non-negative safe integer timestamp');
  return value;
}

function requireCompletedTurnId(value) {
  if (typeof value !== 'string' || !value.trim()) throw invalid('completedTurnId must be a non-empty string');
  return value;
}

function createSessionModelIntentStore({ getCoreDb } = {}) {
  if (typeof getCoreDb !== 'function') throw new TypeError('getCoreDb is required');

  const factoryHandle = () => {
    try {
      return getCoreDb();
    } catch (error) {
      throw unavailable('the intent store has no usable core handle', error);
    }
  };

  // A missing intent TABLE is genuine unavailability; a present-but-incompatible table is corruption.
  const assertSchemaOnHandle = (db) => {
    if (!db || typeof db.prepare !== 'function') throw unavailable('the intent store has no usable handle');
    let present;
    try { present = sessionModelIntentTableExists(db); } catch (error) { throw unavailable('the intent schema is unavailable', error); }
    if (!present) throw unavailable('the intent schema is unavailable');
    try {
      assertSessionModelIntentSchema(db);
    } catch (error) {
      throw invalid(error.message, error);
    }
    return db;
  };

  const readRow = (db, sessionId) => {
    let row;
    try {
      // The KEY is selected and compared, not just used as a predicate: a lookalike primary-key
      // collation must never let a distinct-cased session id borrow this row.
      row = db.prepare('SELECT ctm_session_id, revision, intent_json FROM session_model_intent WHERE ctm_session_id = ?').get(sessionId);
    } catch (error) {
      throw unavailable('the intent row could not be read', error);
    }
    if (!row) return { revision: 0, intent: null };
    if (row.ctm_session_id !== sessionId) throw invalid('the stored intent row is not owned by the exact requested session key');
    if (!Number.isSafeInteger(row.revision) || row.revision < 1) throw invalid('the stored intent revision is invalid');
    let intent;
    try { intent = JSON.parse(row.intent_json); } catch (error) { throw invalid('the stored intent is not valid JSON', error); }
    try {
      intent = validateSessionModelIntent(intent);
    } catch (error) {
      throw invalid(error.message, error);
    }
    if (intent.revision !== row.revision) throw invalid('the stored intent revision disagrees with its column');
    return { revision: row.revision, intent };
  };

  // ONLY the caller's own handle — never a hidden fallback to the factory handle.
  function readOnHandle(db, ctmSessionId) {
    const sessionId = requireSessionId(ctmSessionId);
    assertSchemaOnHandle(db);
    return readRow(db, sessionId);
  }

  function get(ctmSessionId) {
    const sessionId = requireSessionId(ctmSessionId);
    return readOnHandle(factoryHandle(), sessionId);
  }

  function assertRevisionOnHandle(db, ctmSessionId, expectedRevision) {
    const sessionId = requireSessionId(ctmSessionId);
    const expected = requireExpectedRevision(expectedRevision);
    const current = readOnHandle(db, sessionId);
    if (current.revision !== expected) {
      return { ok: false, code: REVISION_CHANGED_CODE, revision: current.revision, intent: current.intent };
    }
    return { ok: true, revision: current.revision, intent: current.intent };
  }

  /*
   * The ACTUAL pre-commit execution effort. ONLY a genuinely absent ROW means the explicit model
   * default (''): a missing table, an unreadable row, or a PRESENT value that is not a bounded effort
   * level (empty string, whitespace, arbitrary text, or a non-string) is NOT a default observation and
   * NOT "unknown" — it is a read the helper could not trust, so it fails closed with a typed error and
   * ZERO writes rather than letting a divergence check pass or silently "repairing" malformed text.
   * The v40 table declares `effort TEXT NOT NULL` with no CHECK, so such a row is representable. The
   * grammar is the existing journal effort grammar — never a current-catalog membership check. No DDL
   * is issued on this path.
   */
  const effectiveEffortOn = (db, sessionId) => {
    let present;
    try {
      present = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(EFFORT_TABLE);
    } catch (error) {
      throw invalid('the effective effort schema could not be inspected', error);
    }
    if (!present) throw invalid('the effective effort table is unavailable');
    let row;
    try {
      row = db.prepare(`SELECT effort FROM ${EFFORT_TABLE} WHERE ctm_session_id = ?`).get(sessionId);
    } catch (error) {
      throw invalid('the effective effort row could not be read', error);
    }
    if (!row) return '';
    if (typeof row.effort !== 'string' || !EFFORT_LEVEL_RE.test(row.effort)) {
      throw invalid('the stored effective effort is malformed');
    }
    return row.effort;
  };

  function validateCommitInput(input) {
    if (!isPlainObject(input)) throw invalid('the intent commit input must be a plain object');
    for (const key of Object.keys(input)) if (!COMMIT_INPUT_KEYS.includes(key)) throw invalid(`the intent commit input contains an unapproved field: ${key}`);
    for (const key of ['ctmSessionId', 'transitionId', 'approval', 'request', 'targetRecipe', 'completedTurnId', 'effortAction', 'changedAtMs']) {
      if (!Object.hasOwn(input, key) || input[key] === undefined) throw invalid(`the intent commit input is missing required field: ${key}`);
    }
    const ctmSessionId = requireSessionId(input.ctmSessionId);
    const transitionId = typeof input.transitionId === 'string' ? input.transitionId : '';
    const approval = validateSessionModelApproval(input.approval);
    // The CALLER's request object is validated as the ORIGINAL closed document — its own exact
    // approved key set and its own 4 KiB bound — BEFORE any normalization. Reconstructing a fresh
    // object from four plucked fields would silently DROP an unknown/private/oversized extra field
    // (including a contradictory supplied `approval`), so the original is what is validated.
    if (!isPlainObject(input.request)) throw invalid('the intent commit request must be a plain object');
    const request = validateSessionModelIntentRequest(input.request);
    // A request MAY carry the approved approval; when it does, it must be exactly the immutable one.
    if (Object.hasOwn(request, 'approval') && canonicalJson(request.approval) !== canonicalJson(approval)) {
      throw invalid('the supplied request approval disagrees with the accepted immutable approval');
    }
    // The canonical composition (the request's own semantics plus the ONE immutable approval) is what
    // the journal is compared against, so the approved operation/effort-agreement rules come from the
    // pure contract rather than a second copy here. The existing helper call — a request with no
    // approval property — stays valid through this path.
    const acceptedRequest = validateSessionModelIntentRequest({
      modelId: request.modelId,
      effort: request.effort,
      scope: request.scope,
      effortOnly: request.effortOnly,
      approval,
    });
    if (!isPlainObject(input.targetRecipe)) throw invalid('the intent commit target recipe must be a plain object');
    const effortAction = validateSessionModelEffortAction(input.effortAction);
    if (canonicalJson(effortAction) !== canonicalJson(approval.effortAction)) {
      throw invalid('the supplied effort action disagrees with the accepted immutable action');
    }
    const completedTurnId = requireCompletedTurnId(input.completedTurnId);
    const changedAtMs = requireChangedAtMs(input.changedAtMs);
    return { ctmSessionId, transitionId, approval, request: acceptedRequest, targetRecipe: input.targetRecipe, effortAction, completedTurnId, changedAtMs };
  }

  function commitImpl(db, input) {
    // The helper is a piece of the CALLER's IMMEDIATE core transaction; it never opens its own.
    if (!db || typeof db.prepare !== 'function' || db.inTransaction !== true) {
      throw invalid('the intent commit helper requires the caller-owned open transaction handle');
    }
    const call = validateCommitInput(input);

    // The ACTUAL journal row is the authority: loaded by the caller's own transition id, never inferred.
    let journalRow;
    try {
      journalRow = db.prepare(`SELECT * FROM ${JOURNAL_TABLE} WHERE transition_id = ?`).get(call.transitionId);
    } catch (error) {
      throw invalid('the coding-model transition journal is unavailable', error);
    }
    if (!journalRow) throw invalid('the coding-model transition journal row does not exist');
    if (journalRow.ctm_session_id !== call.ctmSessionId) throw invalid('the coding-model transition belongs to another session');
    if (journalRow.state !== 'awaiting_turn') throw invalid('the coding-model transition is not awaiting its turn');

    /*
     * The loaded journal documents are validated with the ONE complete bounded recipe validator,
     * each bound to this ROW's own id/session/generation/profile columns — a well-shaped but FOREIGN
     * or internally inconsistent document is corruption, not a confirmable approval. The caller's
     * target recipe is validated the same way against the same authority, then compared canonically.
     */
    let journalRequestRaw;
    let journalSource;
    let journalTarget;
    let callerTarget;
    try {
      journalRequestRaw = JSON.parse(journalRow.request_json || '{}');
      journalSource = validateRecipe(JSON.parse(journalRow.source_recipe_json), journalRow.ctm_session_id, journalRow.source_generation, 'sourceRecipe');
      journalTarget = validateRecipe(JSON.parse(journalRow.target_recipe_json), journalRow.ctm_session_id, journalRow.target_generation, 'targetRecipe');
      callerTarget = validateRecipe(call.targetRecipe, journalRow.ctm_session_id, journalRow.target_generation, 'targetRecipe');
    } catch (error) {
      throw invalid('the coding-model transition documents are not valid recipes', error);
    }
    // `validateRecipe` above already bound each recipe's sessionId/processGeneration to this row, so
    // these are the remaining column bindings. The v49 journal has exactly ONE profile column
    // (`profile_fingerprint`, the TARGET's — begin() records `input.profileFingerprint` there and
    // refuses a target recipe whose fingerprint disagrees), so only the TARGET recipe is bound to it;
    // the SOURCE profile fingerprint deliberately has no column to bind to.
    if (journalSource.id !== journalRow.source_recipe_id) throw invalid('the journal source recipe disagrees with its id column');
    if (journalTarget.id !== journalRow.target_recipe_id) throw invalid('the journal target recipe disagrees with its id column');
    if ((journalTarget.profileFingerprint ?? null) !== (journalRow.profile_fingerprint ?? null)) {
      throw invalid('the journal target recipe disagrees with the journal profile fingerprint column');
    }
    let journalRequest;
    try {
      journalRequest = validateSessionModelIntentRequest(journalRequestRaw);
    } catch (error) {
      throw invalid(error.message, error);
    }
    // A legacy journal (no approval property) is NOT a confirmable new-format document: the helper
    // is only ever reached for an approved transition, and never manufactures authority for one.
    if (!Object.hasOwn(journalRequest, 'approval')) throw invalid('the coding-model transition carries no accepted approval');
    if (canonicalJson(journalRequest) !== canonicalJson(call.request)) {
      throw invalid('the supplied request disagrees with the immutable journal request');
    }
    if (canonicalJson(callerTarget) !== canonicalJson(journalTarget)) {
      throw invalid('the supplied target recipe disagrees with the immutable journal target');
    }
    // The source recipe is the immutable SOURCE precondition: the approval tuple must describe it,
    // and both must name THIS session — an approval that names another session is a corrupt/foreign
    // document, never a usable precondition.
    if (journalSource.sessionId !== call.ctmSessionId
        || call.approval.sourceOwner.ctmSessionId !== call.ctmSessionId
        || journalSource.providerThreadId !== call.approval.sourceOwner.providerSessionId
        || journalSource.processGeneration !== call.approval.sourceOwner.processGeneration
        || agentTypeForHarness(journalSource.harness) !== call.approval.sourceOwner.agentType) {
      throw invalid('the approved source owner disagrees with the captured source recipe');
    }
    // BOTH recipes must name a SUPPORTED harness and the SAME approved agent. The target may
    // legitimately move to another provider THREAD, but a harness/agent switch was never part of the
    // approved action, so a cross-harness or unsupported target document is corruption here (typed
    // invalid, zero writes) rather than a confirmation. `agentTypeForHarness` is what refuses an
    // unsupported harness — the shared recipe validator deliberately keeps its prior bounded behaviour
    // so legacy (no-approval) journals are unaffected.
    if (agentTypeForHarness(journalTarget.harness) !== call.approval.sourceOwner.agentType) {
      throw invalid('the journal target harness disagrees with the approved owner');
    }
    if (agentTypeForHarness(callerTarget.harness) !== call.approval.sourceOwner.agentType) {
      throw invalid('the caller target harness disagrees with the approved owner');
    }

    const current = readOnHandle(db, call.ctmSessionId);
    if (current.revision !== call.approval.expectedIntentRevision) {
      return { ok: false, code: REVISION_CHANGED_CODE, revision: current.revision, intent: current.intent };
    }
    /*
     * The SOURCE's REAL mapping is re-proved on the SAME handle before ANY mutation — even when the
     * target thread equals the source. The immutable precondition is the ORIGINAL source, and a thread
     * that was deleted/reassigned, or whose mapped provider changed, no longer supports this
     * confirmation; that is syntactic ownership DRIFT, so it is a typed refusal. A live TARGET
     * model-state owner is deliberately never consulted: completion belongs to the target.
     */
    let mapped;
    try {
      mapped = db.prepare('SELECT ctm_session_id, provider FROM agent_sessions WHERE ctm_session_id = ? AND agent_session_id = ?')
        .get(call.ctmSessionId, call.approval.sourceOwner.providerSessionId);
    } catch (error) {
      throw invalid('the source session mapping could not be read', error);
    }
    if (!mapped || mapped.ctm_session_id !== call.ctmSessionId || mapped.provider !== call.approval.sourceOwner.agentType) {
      return { ok: false, code: OWNER_CHANGED_CODE, revision: current.revision, intent: current.intent };
    }

    const prior = current.intent;
    const action = call.effortAction;
    const effortOnly = call.approval.operation === 'effort-only';
    // Effort-only carries NO selection authority: with no prior approved intent there is nothing to
    // preserve, so the row stays absent at revision 0 and the execution effort row is not read.
    if (effortOnly && !prior) return { ok: true, changed: false, revision: 0, intent: null };

    let selection;
    let selectionKind;
    let routeId;
    if (effortOnly) {
      selection = prior.selection;
      selectionKind = prior.selectionKind;
      routeId = prior.routeId;
    } else {
      const classified = classifySessionModelIntentSelection({
        agentType: call.approval.sourceOwner.agentType,
        modelId: call.request.modelId,
        routeId: journalTarget.routeId,
      });
      selection = classified.selection;
      selectionKind = classified.selectionKind;
      routeId = journalTarget.routeId;
    }
    /*
     * The ACTUAL pre-commit execution row is read only when a prior approved intent could DIVERGE from
     * it, and it fails closed (typed, zero writes) when it cannot be read at all. A known, nonnull
     * approved effort that disagrees with the execution row is a divergence the immutable `none`
     * cannot silently resolve: refuse with ZERO writes, before any mutation.
     */
    let effectiveEffort = null;
    if (prior) {
      effectiveEffort = effectiveEffortOn(db, call.ctmSessionId);
      if (action.action === 'none' && prior.effort !== null && effectiveEffort !== prior.effort) {
        return { ok: false, code: EFFORT_CHANGED_CODE, revision: current.revision, intent: prior };
      }
    }
    // 'set' → the accepted level; 'delete' → the explicit model default (''); 'none' → the prior
    // approved effort, or unknown (null) when there is no prior approved choice.
    const effort = action.action === 'set' ? action.value : action.action === 'delete' ? '' : (prior ? prior.effort : null);

    if (prior) {
      const executionChanges = action.action === 'set' ? effectiveEffort !== action.value
        : action.action === 'delete' ? effectiveEffort !== '' : false;
      const sameIntent = prior.selection === selection && prior.selectionKind === selectionKind
        && prior.routeId === routeId && prior.effort === effort;
      if (sameIntent && !executionChanges) {
        // A full intent no-op: revision, changedAtMs, evidenceId and userActionId are all preserved.
        return { ok: true, changed: false, revision: prior.revision, intent: prior };
      }
    }

    const nextRevision = prior ? prior.revision + 1 : 1;
    if (!Number.isSafeInteger(nextRevision)) throw invalid('the intent revision would overflow');
    const intent = {
      revision: nextRevision,
      selection,
      selectionKind,
      routeId,
      effort,
      authority: 'ctm-action',
      evidenceId: buildSessionModelIntentEvidenceId({ transitionId: journalRow.transition_id, completedTurnId: call.completedTurnId }),
      userActionId: call.approval.userActionId,
      changedAtMs: call.changedAtMs,
    };
    const intentJson = JSON.stringify(validateSessionModelIntent(intent));
    if (!prior) {
      db.prepare('INSERT INTO session_model_intent (ctm_session_id, revision, intent_json) VALUES (?,?,?)')
        .run(call.ctmSessionId, 1, intentJson);
    } else {
      const updated = db.prepare('UPDATE session_model_intent SET revision = ?, intent_json = ? WHERE ctm_session_id = ? AND revision = ?')
        .run(nextRevision, intentJson, call.ctmSessionId, prior.revision);
      // A CAS refusal writes nothing and reports the ACTUAL current state.
      if (!updated.changes) {
        const latest = readOnHandle(db, call.ctmSessionId);
        return { ok: false, code: REVISION_CHANGED_CODE, revision: latest.revision, intent: latest.intent };
      }
    }
    return { ok: true, changed: true, revision: nextRevision, intent };
  }

  function commitFromTransitionOnHandle(db, input) {
    try {
      return commitImpl(db, input);
    } catch (error) {
      if (isIntentError(error)) throw error;
      throw invalid(`the approved intent commit was refused: ${error.message}`, error);
    }
  }

  return { get, readOnHandle, assertRevisionOnHandle, commitFromTransitionOnHandle };
}

module.exports = {
  createSessionModelIntentStore,
  SESSION_MODEL_INTENT_UNAVAILABLE: UNAVAILABLE_CODE,
  SESSION_MODEL_INTENT_INVALID: INVALID_CODE,
};
