'use strict';

let _getDeps = null;

function configure(getDeps) {
  if (typeof getDeps !== 'function') throw new TypeError('session-create identity requires a dependency getter');
  _getDeps = getDeps;
}

//
// the create fingerprint an Idempotency-Key retry is compared against -- the JSON of these
// launch-shaping fields, IN THIS ORDER, with a missing field read as ''. Geometry (cols/rows) and
// label/title are deliberately EXCLUDED: a retry may differ in window size or naming and is still
// the same create. Pure: reads nothing but `msg`, allocates nothing, touches no socket.
//
// item 8: the optional
// `github_account_id` selector is one of those launch-shaping fields -- two creates for the same id
// that name DIFFERENT accounts are different launches (account A must never be answered with account
// B's live session, and both must be able to reach the in-flight ledger's refusal path). An absent
// selector keeps today's behaviour exactly: it reads as '' like every other missing field, so a
// zero-account create is byte-identical to before.
const CREATE_FINGERPRINT_FIELDS = Object.freeze([
  'cmd', 'args', 'cwd', 'createCwd', 'model_id', 'model_provider', 'mcp_profile', 'agentType', 'chatSessionId',
  'github_account_id',
]);

function createFingerprint(msg) {
  const source = msg && typeof msg === 'object' ? msg : {};
  return JSON.stringify(CREATE_FINGERPRINT_FIELDS.map((field) => {
    const value = source[field];
    // `args` is compared AS GIVEN (an argv array serializes element by element); every other
    // field is a scalar. Absent and null both read as ''.
    return value === undefined || value === null ? '' : value;
  }));
}

function prepareCreate(ws, msg) {
  const deps = _getDeps();
  const handleCreateStartedAt = deps.now();
  const id = msg.id || deps.randomUUID();
  deps.subscribeOnCreate({ id }, ws);
  const ptyStartupAttempt = msg._ptyStartupAttempt;
  if (!ptyStartupAttempt || ptyStartupAttempt.sessionId !== id) {
    const error = new Error('Prepared session create is missing its PTY startup transaction.');
    error.code = 'PTY_STARTUP_TRANSACTION_REQUIRED';
    throw error;
  }
  const candidate = msg._preparedLaunchPlan;
  const preparedLaunchPlan = candidate
    && deps.isTrustedLaunchPlan(candidate)
    && candidate.schemaVersion === 1
    && candidate.sessionId === id
    ? candidate
    : null;
  if (preparedLaunchPlan) deps.consumeTrustedLaunchPlan(preparedLaunchPlan);
  if (!preparedLaunchPlan) {
    if (ws?.readyState === 1) {
      deps.wsSend(ws, JSON.stringify({
        type: 'error', code: 'launch_preflight_required',
        message: 'Session launch preparation is required.',
      }));
    }
    return { handled: true, result: undefined };
  }
  const existing = deps.getSession(id);
  if (existing?.ptyProcess) {
    return { handled: true, result: ws ? deps.handleAttach(ws, { id }) : undefined };
  }
  if (existing?.type === 'memda') {
    if (ws && !existing.clients.includes(ws)) existing.clients.push(ws);
    if (ws) {
      deps.sendMemdaSessionCreated(ws, existing, msg.resumeMemda ? { memdaResumed: true } : {});
      if (msg.resumeMemda) {
        deps.sendMemdaSessionHistory(ws, existing, { source: 'memda-resume' })
          .catch((error) => deps.sendMemdaHistoryErrorFrame(ws, existing.id, {}, error));
      }
    }
    return { handled: true, result: undefined };
  }
  let cwd = String(preparedLaunchPlan.cwd || msg.cwd || deps.home).replace(/^~/, deps.home);
  if (msg.createCwd && !msg._isRestore && cwd && !deps.isAbsolute(cwd)) {
    cwd = deps.joinPath(deps.home || '', cwd);
  }
  if (msg.createCwd) return { handled: true, result: undefined };
  const launchParams = deps.resolveLaunchParams({ msg, ws, id, preparedLaunchPlan, cwd });
  return {
    handled: false,
    handleCreateStartedAt,
    id,
    ptyStartupAttempt,
    preparedLaunchPlan,
    launchParams,
    cwd: launchParams.cwd,
  };
}

module.exports = { configure, prepareCreate, createFingerprint };
