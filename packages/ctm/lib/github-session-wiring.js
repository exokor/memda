'use strict';

// The CTM COMPOSITION ROOT
// for the GitHub session-selector feature.
//
// This module owns exactly three things and no behavior of its own:
//
//   1. it builds the ONE session-selector service (lib/github-session-context.js) from TRUSTED
//      server dependencies -- the DB owner, the live-session reader, the EXISTING delegate-worker
//      parent resolver, the minted instance identity, the trusted environment and the existing host
//      role. There is no hostname, CTM_INSTANCE_ID or "claimed github owner" fallback anywhere in
//      the chain: an unavailable minted identity is the service's own fixed `context_unavailable`.
//   2. it explicitly CONSTRUCTS AND REGISTERS the two session-selector routes
//      (lib/api/github-account-sessions.js) with the existing body/response helpers, the existing
//      mirror-session forwarder and the trusted runtime environment.
//   3. it provides the two bounded, never-throwing lifecycle helpers the boot and permanent-delete
//      paths call: `reconcileGithubSelections` (orphaned selector sweep, metadata only) and
//      `clearDeletedGithubSelection` (the clear that may only run AFTER the canonical row is gone).
//
// The factory is INERT: constructing it loads no native module, writes no file, spawns no child and
// performs no authentication. Every read and write happens through the injected dependencies at
// call time, so booting CTM with no GitHub metadata at all is byte-for-byte the old behavior.
//
// A factory failure (or a missing dependency) is never a silent success: the two lifecycle helpers
// report a BOUNDED, FIXED code through the injected `report` sink and return an explicit `ok: false`
// / `cleared: false` result, so a caller can never mistake "nothing was checked" for "nothing to do".

const { createGithubSessionService } = require('./github-session-context');
const { createGithubSessionApi } = require('./api/github-account-sessions');
const { maybeForwardSessionRequest } = require('./remote-session-forward');
const { GITHUB_ERROR_CODES } = require('@memda/shared/github-account-selection');

// The two bounded diagnostic events. Fixed strings, never interpolated with caller input.
const RECONCILE_FAILED_EVENT = 'github-session-reconcile-failed';
const CLEAR_FAILED_EVENT = 'github-session-clear-failed';

// The one fallback code: any code this feature did not itself define is reported as this fixed
// unavailability rather than echoed.
const FALLBACK_CODE = 'context_unavailable';
// The CLOSED set of codes the feature owns (packages/shared/github-account-selection.js). A code is only
// ever surfaced when it is one of these FIXED strings: a regex shape is not evidence of a fixed
// code -- a caller-supplied `error.code` (or a provider/socket error) whose value happens to look
// like an identifier (`sk-live-...` style tokens included) must NOT ride out onto a diagnostic.
const FIXED_ERROR_CODES = new Set(GITHUB_ERROR_CODES);

/**
 * The bounded code for a caught error: the value ONLY when it is one of the feature's own FIXED
 * codes, `context_unavailable` otherwise. The message, stack and every other field are discarded --
 * no raw provider text, no caller-supplied string and no path ever reaches a diagnostic or a caller.
 */
function boundedGithubCode(error) {
  const code = error && typeof error.code === 'string' ? error.code : '';
  return FIXED_ERROR_CODES.has(code) ? code : FALLBACK_CODE;
}

/** The default sink: a fixed line on stderr. Never interpolates anything but the two fixed tokens. */
function defaultReport(event, detail) {
  const code = detail && typeof detail.code === 'string' ? detail.code : FALLBACK_CODE;
  console.warn(`[github-session] ${event} code=${code}`);
}

function resolveReport(report) {
  return typeof report === 'function' ? report : defaultReport;
}

/**
 * Emit ONE fixed diagnostic (`event` + the bounded `code`, nothing else) without ever letting the
 * sink break the caller: an injected sink that throws falls back to the module's own fixed reporter,
 * and a fallback that cannot write still leaves the helper's explicit return value intact. The two
 * lifecycle helpers below are documented never-throw, so this is the only place a sink is touched.
 *
 * `true` means a diagnostic was delivered (by the injected sink, or by the module's own fixed
 * reporter after the sink threw); `false` means even the fallback could not write. That boolean is
 * the bounded outcome of a report attempt, never a swallowed failure.
 */
function reportFixed(report, event, code) {
  try {
    report(event, { code });
    return true;
  } catch {
    try {
      defaultReport(event, { code });
      return true;
    } catch {
      // Nothing further can be written: the callers' own explicit results (`ok: false` /
      // `cleared: false`) are what they act on, and this `false` is the report attempt's outcome.
      return false;
    }
  }
}

/**
 * Boot reconciliation: clear selectors whose canonical ctm_sessions row is gone and
 * KEEP every selector whose row still exists (a closed/restorable session, or a row this machine
 * does not own). Metadata only -- the service reads/writes the `github_account_session:*` settings
 * rows and nothing else.
 *
 * Never throws. A failure is a bounded diagnostic plus `ok: false`: the caller must not read it as
 * "nothing was orphaned". The routine stays idempotent, so a later boot (or the deletes that run
 * afterwards) can still sweep what this pass could not.
 *
 * @returns {Promise<{attempted: boolean, ok: boolean, scanned: number, cleared: number,
 *                    retained: number, code?: string}>}
 */
async function reconcileGithubSelections({ service = null, report = null } = {}) {
  const sink = resolveReport(report);
  if (!service || typeof service.reconcileOrphanedSelections !== 'function') {
    return { attempted: false, ok: false, scanned: 0, cleared: 0, retained: 0, code: FALLBACK_CODE };
  }
  try {
    const result = await service.reconcileOrphanedSelections();
    return {
      attempted: true,
      ok: true,
      scanned: Number.isInteger(result && result.scanned) ? result.scanned : 0,
      cleared: Array.isArray(result && result.cleared) ? result.cleared.length : 0,
      retained: Array.isArray(result && result.retained) ? result.retained.length : 0,
    };
  } catch (error) {
    const code = boundedGithubCode(error);
    reportFixed(sink, RECONCILE_FAILED_EVENT, code);
    return { attempted: true, ok: false, scanned: 0, cleared: 0, retained: 0, code };
  }
}

/**
 * The permanent-delete sequencing helper.
 *
 * It is called ONLY after the canonical `ctm_sessions` row has been deleted -- it takes no DB
 * handle at all, so it structurally cannot delete anything and cannot run before that delete. It
 * clears the session's selector through the SAME service the launch path reads, so no selector can
 * outlive its canonical row.
 *
 * Never throws: a clear failure is a bounded diagnostic plus `cleared: false`. The caller is
 * therefore free to answer the delete as the success it was; the leftover selector is swept by the
 * next boot reconciliation (`reconcileGithubSelections`), not papered over here.
 *
 * @param {{clearSessionSelection?: (id: string) => Promise<{cleared: boolean}>}|null} service
 * @param {string} ctmSessionId  the canonical CTM session id that was just deleted
 * @param {{report?: (event: string, detail: {code: string}) => void}} [options]
 * @returns {Promise<{cleared: boolean, code?: string}>}
 */
async function clearDeletedGithubSelection(service, ctmSessionId, options = {}) {
  const sink = resolveReport(options && options.report);
  if (!service || typeof service.clearSessionSelection !== 'function') {
    return { cleared: false, code: FALLBACK_CODE };
  }
  const id = typeof ctmSessionId === 'string' ? ctmSessionId.trim() : '';
  if (!id) return { cleared: false, code: 'invalid_argument' };
  try {
    const result = await service.clearSessionSelection(id);
    return { cleared: !!(result && result.cleared === true) };
  } catch (error) {
    const code = boundedGithubCode(error);
    reportFixed(sink, CLEAR_FAILED_EVENT, code);
    return { cleared: false, code };
  }
}

/**
 * box-resume-context-unavailable (root cause proven on one box): a Resume runs
 * inside its WS request's zone, and the main-DB request guard (lib/main-db-census.js
 * `_guardRequestDbOp`, REQUEST_MODE `throw` on a primary) refuses a main-thread `getSetting` there
 * with CTM_MAIN_DB_REQUEST_FORBIDDEN -- which `readSetting` then reports as `context_unavailable`.
 * The selector service therefore reads settings from the in-memory control snapshot, exactly as
 * programs do: every settings row, republished on each committed `setSetting`.
 * Writes and every other read stay on the DB owner. Before the snapshot's first publish
 * (generation 0) it holds nothing, so reads fall back to the DB owner; boot restores run outside
 * any request zone.
 *
 * @param {object} dbModule the DB owner (setSetting and every non-settings read stay here)
 * @param {{getSetting: Function, getSettingsByPrefix: Function, status: Function}|null} snapshot
 * @returns {object} a dbModule-shaped object for createGithubSessionService
 */
function snapshotSettingsDbModule(dbModule, snapshot) {
  if (!dbModule || !snapshot || typeof snapshot.getSetting !== 'function') return dbModule;
  const published = () => {
    const status = typeof snapshot.status === 'function' ? snapshot.status() : null;
    return Number(status && status.generation) > 0;
  };
  return Object.assign(Object.create(dbModule), {
    getSetting(key, defaultValue) {
      return published() ? snapshot.getSetting(key, defaultValue) : dbModule.getSetting(key, defaultValue);
    },
    getSettingsByPrefix(prefix) {
      return published() && typeof snapshot.getSettingsByPrefix === 'function'
        ? snapshot.getSettingsByPrefix(prefix)
        : dbModule.getSettingsByPrefix(prefix);
    },
  });
}

/**
 * Build the ONE session-selector service and its two routes. Inert by construction.
 *
 * @param {{dbModule?: object, getSession?: Function, getMachineId?: Function, instanceRole?: any,
 *          env?: object, getSessionCwd?: Function, resolveParentCtmSessionId?: Function,
 *          readJsonRequestBody?: Function, sendJsonResponse?: Function, runtimeEnv?: object,
 *          forwardSession?: Function, forwardDeps?: object, readWorld?: Function, getOrigin?: Function,
 *          report?: Function}} [deps]
 * @returns {{service: object, api: object, register: Function, reconcileAtBoot: Function,
 *            clearSelectionAfterDelete: Function, report: Function}}
 */
function configureGithubSessions(deps = {}) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const report = resolveReport(d.report);

  // ONE service instance for the whole process. The launch path (init/10.js's lazy
  // `() => S.githubSessionService`, lib/session-create/prepared.js, server/parts/55-set-deferred.js)
  // and this module's routes must share it, or a selector written by one would be invisible to the
  // other.
  const service = createGithubSessionService({
    dbModule: d.dbModule,
    getSession: d.getSession,
    getSessionCwd: d.getSessionCwd,
    resolveParentCtmSessionId: d.resolveParentCtmSessionId,
    getMachineId: d.getMachineId,
    env: d.env,
    instanceRole: d.instanceRole,
    readWorld: d.readWorld,
    getOrigin: d.getOrigin,
  });

  // The mirror-session forwarder runs BEFORE the body read (lib/api/github-account-sessions.js
  // awaits it first), so a forwarded request's body is still unread by the box that answers it. The
  // wrapper exists so a caller can inject the real catalog/peer dependencies (and a test can inject
  // fakes); with none, the forwarder's own production defaults are used unchanged.
  const forwardSession = typeof d.forwardSession === 'function'
    ? d.forwardSession
    : (req, res, url, sessionId) => maybeForwardSessionRequest(
      req,
      res,
      url,
      sessionId,
      d.forwardDeps && typeof d.forwardDeps === 'object' ? d.forwardDeps : {},
    );

  const api = createGithubSessionApi({
    service,
    readJsonRequestBody: d.readJsonRequestBody,
    sendJsonResponse: d.sendJsonResponse,
    runtimeEnv: d.runtimeEnv && typeof d.runtimeEnv === 'object' ? d.runtimeEnv : d.env,
    forwardSession,
  });

  return Object.freeze({
    service,
    api,
    report,
    /** Explicitly register the two routes. Called once from the composition root. */
    register: () => api.register(),
    /** The boot sweep, as a promise the composition root can chain without blocking startup. */
    reconcileAtBoot: () => reconcileGithubSelections({ service, report }),
    /** The permanent-delete clear, bound to this service. */
    clearSelectionAfterDelete: (ctmSessionId) => clearDeletedGithubSelection(service, ctmSessionId, { report }),
  });
}

module.exports = {
  RECONCILE_FAILED_EVENT,
  CLEAR_FAILED_EVENT,
  FALLBACK_CODE,
  boundedGithubCode,
  snapshotSettingsDbModule,
  reconcileGithubSelections,
  clearDeletedGithubSelection,
  configureGithubSessions,
};
