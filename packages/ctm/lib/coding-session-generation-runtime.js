'use strict';

/*
 * Durable launch generations, runtime half.
 *
 * Three jobs, all deliberately tiny and off the main thread:
 *
 * 1. `createCodingSessionGenerationRuntime(...).allocateGeneration({sessionId, minimumGeneration})`
 *    is the ONE allocator the launch-plan coordinator is wired to. It never mints a number: it
 *    raises the caller's durable floor with the VALIDATED generation of the live session object
 *    (if any) and asks the DB owner for the next one. The persisted floors (model state, lead
 *    route, active/staged tokens, subagent launch owner, transition source/target) belong to the
 *    owner operation — this module does not read SQL, does not stat the filesystem, and has no
 *    clock: `Date.now()` as a generation is exactly the defect this replaces (a CTM restart
 *    resets a process-local counter, so a SURVIVING provider process's real generation can be
 *    numerically lower than a historical timestamp-scale model-state value).
 *
 * 2. `reserveSessionGeneration(sessionId, minimumGeneration)` is the ONE entry every launch site
 *    calls: it CAPTURES the live lifetime (session object, PTY adapter, generation fields,
 *    receipt, thread) before the allocation await and re-proves it afterwards, returning a typed
 *    `{ok:false,code}` refusal for a replaced session instead of throwing through the caller's
 *    cleanup. `suppliedPlanGeneration(...)` does the same strict validation for an already
 *    reserved plan, before any latch/budget is claimed.
 *
 * 3. `prepareAttachedModelOwner(...)` / `prepareAttachedLaunch(...)` are the legacy API-attach
 *    half: they reuse the existing session-create provider exports to build the
 *    validated native Claude recipe and the spawn env for ONE exact session/provider-thread/
 *    generation, and return the owner fields the attached session object must carry. They exist
 *    so server.js (a file-size-ratcheted module with no room for a second recipe implementation)
 *    can call one helper instead of growing coherent logic there.
 *
 * A malformed PRESENT generation refuses (typed `coding_model_generation_invalid`); it is never
 * coerced to zero, because zero is "no floor" and silently lowering a floor is how a retired
 * owner becomes admissible again.
 */

const { requestOnActiveDbOwner } = require('./db-owner-worker-client');
const { modelExecutionRecipeMetadata, RECIPE_ENV_KEY } = require('./model-execution-recipe-metadata');

const INVALID_GENERATION_CODE = 'coding_model_generation_invalid';
const UNAVAILABLE_GENERATION_CODE = 'coding_model_generation_unavailable';
// The reservation itself is fine, but the SESSION it was reserved FOR was replaced while the
// allocation await was in flight — a different, unrelated lifetime must never inherit it.
const SUPERSEDED_GENERATION_CODE = 'coding_model_generation_superseded';
// The three codes this module itself emits for a refusal. Only these may pass through
// `revalidateReservation` untouched: everything else — an object a caller built, a client payload,
// a bare `{ok:true}` — is unrecognized and therefore carries no authority.
const TYPED_FAILURE_CODES = new Set([INVALID_GENERATION_CODE, UNAVAILABLE_GENERATION_CODE, SUPERSEDED_GENERATION_CODE]);

class CodingSessionGenerationError extends Error {
  constructor(message, code = UNAVAILABLE_GENERATION_CODE, cause) {
    super(message);
    this.name = 'CodingSessionGenerationError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

/*
 * The four live-session generation floors. Order is irrelevant — the max of the PRESENT ones is
 * the floor — but each has to be a real non-negative safe integer when present. `undefined` and
 * `null` mean "this session has no such floor" (an ordinary fresh create has none), which is not
 * malformed; anything else (negative, fractional, NaN, an object, a numeric string) refuses.
 */
const SESSION_GENERATION_FIELDS = Object.freeze([
  '_modelProcessGeneration',
  '_launchPlanGeneration',
  '_terminalLifecycleCounter',
]);

function sessionGenerationFloor(session) {
  let floor = 0;
  for (const field of SESSION_GENERATION_FIELDS) {
    const value = session?.[field];
    if (value === undefined || value === null) continue;
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new CodingSessionGenerationError(`malformed live session generation (${field})`, INVALID_GENERATION_CODE);
    }
    if (value > floor) floor = value;
  }
  const recipeGeneration = session?._modelExecutionRecipe?.processGeneration;
  if (recipeGeneration !== undefined && recipeGeneration !== null) {
    if (!Number.isSafeInteger(recipeGeneration) || recipeGeneration < 0) {
      throw new CodingSessionGenerationError('malformed live session generation (_modelExecutionRecipe.processGeneration)', INVALID_GENERATION_CODE);
    }
    if (recipeGeneration > floor) floor = recipeGeneration;
  }
  return floor;
}

/*
 * Map any generation failure (this module's own typed codes or the coordinator's
 * `launch_generation_*` pair) onto the canonical coding_model_generation_* namespace while KEEPING
 * the invalid/unavailable distinction intact — collapsing them would tell a caller "try later"
 * for a malformed floor that will never succeed.
 */
function generationFailureCode(error) {
  const code = String(error?.code || '');
  if (code.endsWith('invalid')) return INVALID_GENERATION_CODE;
  if (code.endsWith('superseded')) return SUPERSEDED_GENERATION_CODE;
  return UNAVAILABLE_GENERATION_CODE;
}

// A generation refusal that already names its own reason — this module's own two codes or the
// coordinator's `launch_generation_*` pair. Deliberately suffix-based rather than importing
// across modules: nothing may relabel an `invalid` floor as `unavailable` (a retry that can never
// succeed), and nothing may relabel an `unavailable` one as `invalid`.
function isTypedGenerationRefusal(error) {
  const code = String(error?.code || '');
  return code.endsWith('generation_invalid') || code.endsWith('generation_unavailable');
}

function failureResult(error, fallbackMessage) {
  return {
    ok: false,
    code: generationFailureCode(error),
    message: String(error?.message || fallbackMessage || 'launch generation unavailable').slice(0, 200),
  };
}

/*
 * The PRIVATE successful-reservation receipt. A reservation
 * result is proved current INSIDE the helper, the helper's Promise then resolves, and only later
 * does the caller's continuation run — a queued microtask can replace the captured lifetime in
 * that gap, which is how a superseded reservation used to be launched. The receipt is a
 * module-private WeakMap entry (never a serializable flag, a session field or a client payload)
 * holding the very closure that can re-prove the captured snapshot, so `revalidateReservation`
 * is synchronous and cannot be forged by an object literal a caller built itself.
 */
const RESERVATION_RECEIPTS = new WeakMap();

function mintReservationReceipt(result, { sessionId, generation, isCurrent }) {
  RESERVATION_RECEIPTS.set(result, Object.freeze({ sessionId, generation, isCurrent }));
  return result;
}

/*
 * The legacy API-attach owner. `sessionCreateProvider` is lib/session-create/provider-process.js
 * itself (its two exports below are the SAME recipe/env wiring the hosted spawn uses, so an attached
 * process carries a recipe that is byte-compatible with a hosted one). Returns null — never a partial
 * owner — when a valid recipe cannot be built: the caller must refuse the attach rather than spawn a
 * process with no owner identity.
 */
function buildAttachedModelOwner({ sessionCreateProvider, sessionId, providerThreadId, generation, env, agent = 'claude' }) {
  const id = String(sessionId || '');
  const threadId = typeof providerThreadId === 'string' ? providerThreadId.trim() : '';
  if (!id || !threadId || !Number.isSafeInteger(generation) || generation <= 0) return null;
  if (!sessionCreateProvider
      || typeof sessionCreateProvider.modelExecutionRecipeForSpawn !== 'function'
      || typeof sessionCreateProvider.applyModelExecutionRecipeToSpawnEnv !== 'function') return null;
  const recipe = sessionCreateProvider.modelExecutionRecipeForSpawn({
    sessionId: id, processGeneration: generation, agent, providerThreadId: threadId,
  });
  // The SAME validator the spawn path uses, against the exact CTM session + generation this
  // attach is for. No inference from argv or from a most-recently-modified transcript file.
  const validated = modelExecutionRecipeMetadata(recipe, { sessionId: id, processGeneration: generation }).modelExecutionRecipe;
  if (!validated || validated.providerThreadId !== threadId) return null;
  const spawnEnv = sessionCreateProvider.applyModelExecutionRecipeToSpawnEnv(
    env || {}, validated, { sessionId: id, processGeneration: generation },
  );
  if (typeof spawnEnv[RECIPE_ENV_KEY] !== 'string' || !spawnEnv[RECIPE_ENV_KEY]) return null;
  spawnEnv.CTM_MODEL_PROCESS_GENERATION = String(generation);
  return {
    env: spawnEnv,
    owner: Object.freeze({
      _modelProcessGeneration: generation,
      _launchPlanGeneration: generation,
      _modelExecutionRecipe: validated,
      _claudeSessionId: threadId,
    }),
  };
}

function createCodingSessionGenerationRuntime({
  requestOwner, getSession = () => null, sessionCreateProvider = null, reportDiagnostic = () => {}, dbPath, reserve,
} = {}) {
  const sendOwnerRequest = typeof requestOwner === 'function'
    ? requestOwner
    : typeof dbPath === 'function'
      ? (operation, payload) => requestOnActiveDbOwner(dbPath(), operation, payload)
      : null;
  if (!sendOwnerRequest) throw new TypeError('requestOwner (or dbPath) is required');

  function diagnostic(reason, sessionId, detail = '') {
    try { reportDiagnostic({ reason, sessionId: String(sessionId || '').slice(0, 64), detail: String(detail || '').slice(0, 200) }); }
    catch (error) { console.error(`[coding-session-generation] diagnostic sink failed: ${String(error?.message || error)}`); }
  }

  async function allocateGeneration({ sessionId, minimumGeneration } = {}) {
    const ctmSessionId = String(sessionId || '');
    if (!ctmSessionId) throw new CodingSessionGenerationError('sessionId is required', INVALID_GENERATION_CODE);
    // Only an ABSENT minimum is the zero floor; a present malformed one refuses.
    if (minimumGeneration !== undefined && (!Number.isSafeInteger(minimumGeneration) || minimumGeneration < 0)) {
      throw new CodingSessionGenerationError('minimumGeneration must be a non-negative safe integer', INVALID_GENERATION_CODE);
    }
    const localFloor = minimumGeneration ?? 0;
    let liveFloor = 0;
    try {
      liveFloor = sessionGenerationFloor(getSession(ctmSessionId));
    } catch (error) {
      diagnostic('generation-floor-invalid', ctmSessionId, error?.message);
      throw error;
    }
    const floor = Math.max(localFloor, liveFloor);
    let result;
    try {
      result = await sendOwnerRequest('reserveCodingSessionGeneration', { ctmSessionId, minimumGeneration: floor });
    } catch (error) {
      diagnostic('generation-reserve-failed', ctmSessionId, error?.message);
      // Preserve a refusal the owner op already typed — the durable store's
      // own `coding_model_generation_invalid`/`_unavailable` (or the coordinator's pair). Only an
      // unknown driver error is mapped to unavailable; wrapping an `invalid` floor as
      // `unavailable` would tell the caller "retry later" for something that can never succeed.
      if (isTypedGenerationRefusal(error)) throw error;
      throw new CodingSessionGenerationError(
        `durable launch generation reservation failed (${ctmSessionId})`, UNAVAILABLE_GENERATION_CODE, error,
      );
    }
    const generation = result?.generation;
    // Strictly greater than the floor we asked for: the allocator may never answer with a
    // generation that is already known/reserved, and never with a non-integer.
    if (!Number.isSafeInteger(generation) || generation <= floor) {
      diagnostic('generation-invalid', ctmSessionId, `generation=${String(generation)} floor=${floor}`);
      throw new CodingSessionGenerationError(
        `durable launch generation reservation returned an invalid generation (${ctmSessionId})`, INVALID_GENERATION_CODE,
      );
    }
    return { generation };
  }

  // The coordinator is the ONE allocator (it owns the monotonic ledger of what has already been
  // reserved); when it is not injected this degrades to the raw owner op for pure tests.
  const reserveGeneration = typeof reserve === 'function'
    ? reserve
    : async (sessionId, minimumGeneration) => (await allocateGeneration({ sessionId, minimumGeneration })).generation;

  /*
   * Capture the exact live lifetime BEFORE the allocation await and prove
   * it is still the same object afterwards. A replacement PTY, a re-created session, a moved
   * generation/receipt/thread, or a NEW session appearing for a create that had none is a typed
   * superseded refusal — the reservation is consumed but no replacement may be prepared, spawned
   * or mutated under it.
   */

  // Recipe VALUES, not the object reference: an in-place mutation of the same object during the
  // await is a different lifetime and must be refused exactly like a replacement object.
  function jsonValues(value) {
    if (value === undefined || value === null) return null;
    try { return JSON.stringify(value); } catch { return '<unserializable>'; }
  }

  function adapterValues(ptyProcess) {
    return ptyProcess
      ? { generation: ptyProcess.modelProcessGeneration ?? null, recipe: jsonValues(ptyProcess.modelExecutionRecipe) }
      : null;
  }

  function captureIdentity(sessionId) {
    const id = String(sessionId || '');
    const session = id ? (getSession(id) || null) : null;
    if (!session) return null;
    const ptyProcess = session.ptyProcess || null;
    return {
      session,
      // Each canonical identity field separately. The owner snapshot falls back through
      // `_providerResumeId` -> `_claudeSessionId` -> `agentSessionId` -> `sessionToken` (codex
      // prefers `_providerResumeId` even when `_claudeSessionId` is also present) and through
      // `_modelProcessGeneration` -> `_ptySpawnedAt` -> `createdAt`, so comparing only the first
      // of each pair would silently miss a real identity change.
      // `cmd` is captured too: it is the CANONICAL agent-type source (detectAgentType(session.cmd))
      // the owner snapshot is keyed on, so a swapped harness is an identity change, not a detail.
      cmd: session.cmd ?? null,
      providerResumeId: session._providerResumeId ?? null,
      claudeSessionId: session._claudeSessionId ?? null,
      agentSessionId: session.agentSessionId ?? null,
      sessionToken: session.sessionToken ?? null,
      modelProcessGeneration: session._modelProcessGeneration ?? null,
      ptySpawnedAt: session._ptySpawnedAt ?? null,
      createdAt: session.createdAt ?? null,
      launchPlanGeneration: session._launchPlanGeneration ?? null,
      terminalLifecycleCounter: session._terminalLifecycleCounter ?? null,
      leadRoute: jsonValues(session.lead_route),
      leadRouteTokenOwnership: jsonValues(session._leadRouteTokenOwnership),
      modelExecutionRecipe: jsonValues(session._modelExecutionRecipe),
      ptyProcess,
      adapter: adapterValues(ptyProcess),
    };
  }

  function identityStillCurrent(captured, sessionId) {
    const id = String(sessionId || '');
    const live = id ? (getSession(id) || null) : null;
    if (!captured) return !live;
    // A REMOVED session is a superseded lifetime, never an exception: `live` is compared to the
    // captured object BEFORE anything dereferences it (a deleted session used to surface as a
    // null-dereference TypeError through the caller's cleanup instead of a typed refusal).
    if (!live || live !== captured.session) return false;
    const ptyProcess = live.ptyProcess || null;
    const adapter = adapterValues(ptyProcess);
    return ptyProcess === captured.ptyProcess
      && (live.cmd ?? null) === captured.cmd
      && (live._providerResumeId ?? null) === captured.providerResumeId
      && (live._claudeSessionId ?? null) === captured.claudeSessionId
      && (live.agentSessionId ?? null) === captured.agentSessionId
      && (live.sessionToken ?? null) === captured.sessionToken
      && (live._modelProcessGeneration ?? null) === captured.modelProcessGeneration
      && (live._ptySpawnedAt ?? null) === captured.ptySpawnedAt
      && (live.createdAt ?? null) === captured.createdAt
      && (live._launchPlanGeneration ?? null) === captured.launchPlanGeneration
      && (live._terminalLifecycleCounter ?? null) === captured.terminalLifecycleCounter
      && jsonValues(live.lead_route) === captured.leadRoute
      && jsonValues(live._leadRouteTokenOwnership) === captured.leadRouteTokenOwnership
      && jsonValues(live._modelExecutionRecipe) === captured.modelExecutionRecipe
      && adapter?.generation === captured.adapter?.generation
      && adapter?.recipe === captured.adapter?.recipe;
  }

  /*
   * Typed, non-throwing reservation: callers get {ok:true,generation} or {ok:false,code,message}
   * so each launch site can route the refusal into its OWN existing failure/cleanup path without
   * a new try/catch of its own.
   */
  async function reserveSessionGeneration(sessionId, minimumGeneration) {
    const id = String(sessionId || '');
    const captured = captureIdentity(id);
    let generation;
    try {
      generation = await reserveGeneration(id, minimumGeneration);
    } catch (error) {
      diagnostic('generation-reserve-failed', id, error?.message);
      return failureResult(error, 'durable launch generation reservation failed');
    }
    if (!identityStillCurrent(captured, id)) {
      diagnostic('generation-superseded', id);
      return { ok: false, code: SUPERSEDED_GENERATION_CODE, message: 'session ownership changed during launch-generation reservation' };
    }
    return mintReservationReceipt(Object.freeze({ ok: true, generation }), {
      sessionId: id,
      generation,
      isCurrent: () => identityStillCurrent(captured, id),
    });
  }

  /*
   * The SYNCHRONOUS caller-side re-proof, called immediately
   * after the await at every launch site and before any mutation, plan preparation or spawn.
   * A legitimate typed failure passes through unchanged; a success object is accepted only when
   * its private receipt exists, still names this exact generation, and its captured lifetime is
   * still current. A forged/copied `{ok:true,...}` mints nothing (it has no receipt) and a moved
   * lifetime is a typed superseded refusal. No new reservation and no recapture of replacement
   * ownership — the receipt carries the very capture this reservation was proved against.
   */
  function revalidateReservation(result) {
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      return { ok: false, code: INVALID_GENERATION_CODE, message: 'launch generation reservation result is required' };
    }
    if (result.ok !== true) {
      // A failure THIS module produced (its own typed code namespace) passes through unchanged —
      // revalidation is not a second failure path, and a failure carries no authority anyway.
      return TYPED_FAILURE_CODES.has(String(result.code || ''))
        ? result
        : { ok: false, code: INVALID_GENERATION_CODE, message: 'launch generation reservation result is unrecognized' };
    }
    const receipt = RESERVATION_RECEIPTS.get(result);
    if (!receipt || receipt.generation !== result.generation) {
      return { ok: false, code: INVALID_GENERATION_CODE, message: 'launch generation reservation receipt is missing or does not match' };
    }
    if (!receipt.isCurrent()) {
      diagnostic('generation-revalidation-superseded', receipt.sessionId);
      return { ok: false, code: SUPERSEDED_GENERATION_CODE, message: 'session ownership changed before the reserved generation could be used' };
    }
    return result;
  }

  /*
   * A supplied launch plan is ALREADY reserved and reused verbatim, so it is never re-allocated.
   * ONLY `undefined`/`null` mean "nothing was supplied". Every other
   * present value — including the falsy `false`/`0`/`''` — must be a non-array object carrying
   * THIS session's exact, non-empty id and a positive safe-integer generation. A malformed or
   * foreign plan is a typed invalid result the caller must refuse BEFORE claiming its
   * latch/budget, and never via Number() coercion (a numeric string or Infinity is not a
   * generation).
   */
  function suppliedPlanGeneration(suppliedLaunchPlan, sessionId) {
    if (suppliedLaunchPlan === undefined || suppliedLaunchPlan === null) return { ok: true, generation: 0 };
    const id = String(sessionId || '');
    if (!id || typeof suppliedLaunchPlan !== 'object' || Array.isArray(suppliedLaunchPlan)
        || typeof suppliedLaunchPlan.sessionId !== 'string' || suppliedLaunchPlan.sessionId !== id
        || !Number.isSafeInteger(suppliedLaunchPlan.generation) || suppliedLaunchPlan.generation <= 0) {
      return { ok: false, code: INVALID_GENERATION_CODE, message: 'supplied launch plan must be an object carrying this exact session\'s positive safe-integer generation' };
    }
    return { ok: true, generation: suppliedLaunchPlan.generation };
  }

  return {
    allocateGeneration,
    reserveSessionGeneration,
    revalidateReservation,
    suppliedPlanGeneration,
    captureIdentity,
    identityStillCurrent,
    prepareAttachedModelOwner: (input = {}) => buildAttachedModelOwner({ ...input, sessionCreateProvider: input.sessionCreateProvider || sessionCreateProvider }),
    /*
     * The legacy API-attach half in one call: reserve (before any PTY exists), re-prove the
     * captured lifetime survived the await, THEN build the recipe/env/owner for this exact
     * session+thread+generation. Returns a typed result, never a partial owner.
     */
    prepareAttachedLaunch: async ({ sessionId, providerThreadId, env, minimumGeneration } = {}) => {
      const id = String(sessionId || '');
      const result = await reserveSessionGeneration(id, minimumGeneration);
      if (!result.ok) return result;
      const built = buildAttachedModelOwner({
        sessionCreateProvider, sessionId: id, providerThreadId, generation: result.generation, env,
      });
      if (!built) {
        diagnostic('attach-owner-unavailable', id);
        return { ok: false, code: INVALID_GENERATION_CODE, message: 'attach owner recipe unavailable' };
      }
      // The SAME captured receipt travels with the owner result — this object is what the attach
      // caller revalidates, so it must carry the ORIGINAL capture's proof rather than minting
      // fresh authority from a getSession() lookup taken after the recipe was built.
      const receipt = RESERVATION_RECEIPTS.get(result);
      if (!receipt) return { ok: false, code: INVALID_GENERATION_CODE, message: 'attach reservation receipt is missing' };
      return mintReservationReceipt(Object.freeze({
        ok: true, generation: result.generation, env: built.env, owner: built.owner,
      }), { sessionId: id, generation: result.generation, isCurrent: receipt.isCurrent });
    },
    sessionGenerationFloor,
  };
}

module.exports = {
  createCodingSessionGenerationRuntime,
  buildAttachedModelOwner,
  sessionGenerationFloor,
  CodingSessionGenerationError,
  SESSION_GENERATION_FIELDS,
  INVALID_GENERATION_CODE,
  UNAVAILABLE_GENERATION_CODE,
  SUPERSEDED_GENERATION_CODE,
  generationFailureCode,
};
