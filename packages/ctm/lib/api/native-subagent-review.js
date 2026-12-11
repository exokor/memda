'use strict';

const DEFAULT_TIMEOUT_MS = 5000;
const MAX_LEAD_LENGTH = 256;
const MAX_KEY_LENGTH = 288;
const MAX_CURSOR_LENGTH = 4096;
const MAX_MESSAGES = 100;
const MIN_CURSOR_SECRET_LENGTH = 32;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const READ_POOL_OP_NAME = 'readNativeSubagentReview';
const DEADLINE_REASON = 'native_subagent_review_deadline';

const ERROR_STATUS = Object.freeze({
  invalid_request: 400,
  child_not_found: 404,
  cursor_expired: 409,
  review_unavailable: 503,
  archive_budget_exceeded: 503,
  review_timeout: 504,
});

const ERROR_MESSAGE = Object.freeze({
  invalid_request: 'Invalid request',
  child_not_found: 'Child not found',
  cursor_expired: 'Cursor expired',
  review_unavailable: 'Review unavailable',
  archive_budget_exceeded: 'Archive budget exceeded',
  review_timeout: 'Review timed out',
});

const SOURCE_MISSING_MESSAGE = 'Source unavailable';

// Closed mapping of the read-pool's exact error codes to this adapter's codes.
// CTM_READ_POOL_REQUEST_EXPIRED / CTM_READ_POOL_TIMEOUT -> review_timeout (504).
// CTM_READ_POOL_DISABLED / queue / admission / breaker -> review_unavailable (503).
const POOL_ERROR_CODE = Object.freeze({
  CTM_READ_POOL_REQUEST_EXPIRED: 'review_timeout',
  CTM_READ_POOL_TIMEOUT: 'review_timeout',
  review_timeout: 'review_timeout',
  timeout: 'review_timeout',
  CTM_READ_POOL_DISABLED: 'review_unavailable',
  CTM_READ_POOL_QUEUE_FULL: 'review_unavailable',
  CTM_READ_POOL_ADMISSION_DENIED: 'review_unavailable',
  CTM_READ_POOL_BREAKER_OPEN: 'review_unavailable',
  review_unavailable: 'review_unavailable',
  disabled: 'review_unavailable',
  admission: 'review_unavailable',
  admission_denied: 'review_unavailable',
  queue_full: 'review_unavailable',
  breaker_open: 'review_unavailable',
  child_not_found: 'child_not_found',
  cursor_expired: 'cursor_expired',
  invalid_request: 'invalid_request',
  archive_budget_exceeded: 'archive_budget_exceeded',
});

function errorBody(code) {
  return { error: code, code, message: ERROR_MESSAGE[code] };
}

function normalizeUrl(rawUrl) {
  if (rawUrl instanceof URL) return rawUrl;
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) return null;
  try {
    return new URL(rawUrl, 'http://localhost');
  } catch {
    return null;
  }
}

function decodeComponent(raw, maxLength) {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (decoded.length === 0 || decoded.length > maxLength) return null;
  if (CONTROL_CHARS.test(decoded)) return null;
  return decoded;
}

function readCursorParam(searchParams) {
  for (const name of searchParams.keys()) {
    if (name !== 'cursor') return { ok: false };
  }
  const cursors = searchParams.getAll('cursor');
  if (cursors.length === 0) return { ok: true, cursor: null };
  if (cursors.length > 1) return { ok: false };
  const cursor = cursors[0];
  if (cursor.length === 0 || cursor.length > MAX_CURSOR_LENGTH) return { ok: false };
  return { ok: true, cursor };
}

// Reads the closed target out of the runtime inventory WITHOUT cloning or mutating it.
// The item id is captured as a primitive so a later mutation of the live item object
// cannot rewrite identity. `key === null` is the worker route's mode: the TARGET names its own
// key (still bound to the lead), because a worker key is derived server-side from its id.
function readTarget(rawTarget, leadId, key) {
  if (!rawTarget || typeof rawTarget !== 'object') return null;
  const targetLead = rawTarget.leadId;
  const targetKey = rawTarget.key;
  const provider = rawTarget.provider;
  const providerRoot = rawTarget.providerRoot;
  const transcriptPath = rawTarget.transcriptPath;
  const item = rawTarget.item;
  if (typeof targetLead !== 'string' || targetLead !== leadId) return null;
  if (typeof targetKey !== 'string' || targetKey.length === 0) return null;
  if (key !== null && targetKey !== key) return null;
  if (typeof provider !== 'string' || provider.length === 0) return null;
  if (typeof providerRoot !== 'string' || providerRoot.length === 0) return null;
  if (typeof transcriptPath !== 'string' || transcriptPath.length === 0) return null;
  if (!item || typeof item !== 'object' || item.id == null) return null;
  return {
    leadId: targetLead,
    providerRoot,
    key: targetKey,
    item,
    itemId: String(item.id),
    transcriptPath,
    provider,
    // the reader's ownership check is selected by mode, never inferred from the provider.
    mode: rawTarget.mode === 'worker' ? 'worker' : 'native',
  };
}

function sameTarget(captured, fresh) {
  if (!fresh) return false;
  if (captured.leadId !== fresh.leadId) return false;
  if (captured.providerRoot !== fresh.providerRoot) return false;
  if (captured.key !== fresh.key) return false;
  if (captured.provider !== fresh.provider) return false;
  if (captured.transcriptPath !== fresh.transcriptPath) return false;
  if (captured.mode !== fresh.mode) return false;
  return captured.itemId === fresh.itemId;
}

function validateResult(result, target) {
  if (!result || typeof result !== 'object') return null;
  if (result.version !== 1 || result.readOnly !== true) return null;
  const child = result.child;
  if (!child || typeof child !== 'object') return null;
  if (child.leadId !== target.leadId || child.key !== target.key) return null;
  if (child.provider !== target.provider) return null;
  if (child.id == null || String(child.id) !== target.itemId) return null;
  if (!Array.isArray(result.messages) || result.messages.length > MAX_MESSAGES) return null;
  if (result.state !== 'ready' && result.state !== 'empty' && result.state !== 'source_missing') {
    return null;
  }
  return result;
}

function buildResponseBody(result) {
  const child = result.child;
  return {
    version: 1,
    readOnly: true,
    child: {
      leadId: child.leadId,
      key: child.key,
      id: child.id,
      provider: child.provider,
      label: child.label == null ? null : child.label,
      model: child.model == null ? null : child.model,
      status: child.status == null ? null : child.status,
    },
    state: result.state,
    messages: result.messages,
    nextCursor: result.nextCursor == null ? null : result.nextCursor,
    range: result.range == null ? null : result.range,
    coverage: result.coverage == null ? null : result.coverage,
  };
}

// Worker id -> reader target, or null (404 child_not_found). The provider comes from
// `worker_sessions.agent` and the path from the ONE `agent_sessions` row for this worker whose
// provider matches and whose `jsonl_path` is set; nothing is auto-detected from file contents.
// deps: { getWorkerSession(id) -> row|null, listWorkerTranscriptRows(id, provider) -> rows[] }.
function resolveWorkerTranscriptTarget(workerId, deps = {}) {
  const id = typeof workerId === 'string' ? workerId : '';
  if (!id) return null;
  if (typeof deps.getWorkerSession !== 'function' || typeof deps.listWorkerTranscriptRows !== 'function') return null;
  // A lookup throw propagates: the handler maps it to 503 review_unavailable, never a 404.
  const worker = deps.getWorkerSession(id);
  if (!worker) return null;
  const provider = String(worker.agent || '');
  if (provider !== 'claude' && provider !== 'codex') return null;
  const rows = deps.listWorkerTranscriptRows(id, provider);
  if (!Array.isArray(rows) || rows.length !== 1) return null;
  const transcriptPath = String(rows[0] && rows[0].jsonl_path || '');
  if (!transcriptPath) return null;
  return {
    mode: 'worker',
    leadId: id,
    providerRoot: id,
    key: `${provider}:${id}`,
    provider,
    item: { id, provider, status: String(worker.terminal_status || '') },
    transcriptPath,
  };
}

function isAbortError(error) {
  return Boolean(error) && typeof error === 'object' && error.name === 'AbortError';
}

function mapPoolError(error, disconnected) {
  if (error && typeof error === 'object') {
    const code = typeof error.code === 'string' ? error.code : null;
    if (code && Object.prototype.hasOwnProperty.call(POOL_ERROR_CODE, code)) {
      return POOL_ERROR_CODE[code];
    }
    if (error.timedOut === true || error.expired === true) return 'review_timeout';
    if (isAbortError(error)) {
      // The request was not disconnected, so this abort is the pool's own failure:
      // answer with a fixed 503 rather than silently sending nothing.
      return disconnected ? null : 'review_unavailable';
    }
  }
  return 'review_unavailable';
}

// Races the pooled promise against the request signal and the absolute deadline.
// A rejection handler is ALWAYS attached to the operation (even when already aborted)
// so a late rejection can never surface as an unhandled rejection. On deadline the
// controller is aborted with the fixed reason and a `timeout` outcome is still
// returned (the abort listener is detached first, so it cannot swallow the timeout).
function raceOutcome(operation, controller, deadlineAt) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const signal = controller.signal;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      signal.removeEventListener('abort', onAbort);
    };
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };
    const onAbort = () => finish({ type: 'abort' });

    Promise.resolve(operation).then(
      (value) => finish({ type: 'value', value }),
      (error) => finish({ type: 'error', error }),
    );

    if (signal.aborted) {
      finish({ type: 'abort' });
      return;
    }

    signal.addEventListener('abort', onAbort, { once: true });

    const remaining = deadlineAt - Date.now();
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      controller.abort(DEADLINE_REASON);
      resolve({ type: 'timeout' });
    }, remaining > 0 ? remaining : 0);
  });
}

async function serveNativeSubagentReview(options = {}) {
  const req = options.req;
  const res = options.res;
  if (!req || typeof req.on !== 'function' || !res || typeof res.on !== 'function') return;

  if (typeof res.setHeader === 'function' && !res.headersSent) {
    res.setHeader('Cache-Control', 'no-store');
  }

  const configuredTimeout = Number.isFinite(options.timeoutMs) ? Math.floor(options.timeoutMs) : 0;
  const timeoutMs = configuredTimeout > 0 ? configuredTimeout : DEFAULT_TIMEOUT_MS;
  const deadlineAt = Date.now() + timeoutMs;

  const sendJsonResponse = options.sendJsonResponse;
  const getSession = options.getSession;
  const getRuntime = options.getRuntime;
  const runReadPoolOp = options.runReadPoolOp;
  const cursorSecret = options.cursorSecret;
  const dbPath = options.dbPath;
  // When supplied, `resolveTarget` REPLACES the native getSession+getRuntime lookup at BOTH
  // resolution points (the worker route binds it to resolveWorkerTranscriptTarget). The native path is
  // otherwise untouched.
  const resolveTarget = options.resolveTarget;
  const hasResolver = typeof resolveTarget === 'function';

  const controller = new AbortController();
  let closed = false;

  const disconnected = () => closed || req.aborted || res.destroyed;

  const onAbort = () => {
    closed = true;
    controller.abort();
  };
  const onRequestAborted = () => onAbort();
  const onResponseClose = () => {
    if (!res.writableEnded) onAbort();
  };

  req.on('aborted', onRequestAborted);
  res.on('close', onResponseClose);

  const sendJson = (status, body) => {
    if (typeof sendJsonResponse !== 'function') return;
    if (closed || req.aborted || res.destroyed || res.writableEnded) return;
    sendJsonResponse(res, status, body);
  };

  try {
    if (disconnected() || controller.signal.aborted) return;

    const parsedUrl = normalizeUrl(options.url);
    if (!parsedUrl) {
      sendJson(ERROR_STATUS.invalid_request, errorBody('invalid_request'));
      return;
    }

    const lead = decodeComponent(options.leadId, MAX_LEAD_LENGTH);
    // `key === null` (worker route) means "the target names its own key" — there is no key segment in
    // the path, so an absent key is not a malformed request; a present-but-undecodable one still is.
    const keyProvided = options.key !== null && options.key !== undefined;
    const key = keyProvided ? decodeComponent(options.key, MAX_KEY_LENGTH) : null;
    if (lead === null || (keyProvided && key === null)) {
      sendJson(ERROR_STATUS.invalid_request, errorBody('invalid_request'));
      return;
    }

    const cursorParam = readCursorParam(parsedUrl.searchParams);
    if (!cursorParam.ok) {
      sendJson(ERROR_STATUS.invalid_request, errorBody('invalid_request'));
      return;
    }

    if (typeof cursorSecret !== 'string' || cursorSecret.length < MIN_CURSOR_SECRET_LENGTH) {
      sendJson(ERROR_STATUS.review_unavailable, errorBody('review_unavailable'));
      return;
    }

    if (!hasResolver && (typeof getSession !== 'function' || typeof getRuntime !== 'function')) {
      sendJson(ERROR_STATUS.review_unavailable, errorBody('review_unavailable'));
      return;
    }

    let target;
    if (hasResolver) {
      // A throw is a failed resolution, not a missing child: 503 before the read.
      let workerRawTarget;
      try {
        workerRawTarget = resolveTarget(lead, key);
      } catch {
        sendJson(ERROR_STATUS.review_unavailable, errorBody('review_unavailable'));
        return;
      }
      target = readTarget(workerRawTarget, lead, key);
    } else {
      let session;
      try {
        session = getSession(lead);
      } catch {
        sendJson(ERROR_STATUS.review_unavailable, errorBody('review_unavailable'));
        return;
      }
      if (!session) {
        sendJson(ERROR_STATUS.child_not_found, errorBody('child_not_found'));
        return;
      }

      let runtime;
      try {
        runtime = getRuntime();
      } catch {
        runtime = null;
      }
      if (!runtime || typeof runtime.resolveReviewTarget !== 'function') {
        sendJson(ERROR_STATUS.review_unavailable, errorBody('review_unavailable'));
        return;
      }

      let rawTarget;
      try {
        rawTarget = runtime.resolveReviewTarget(lead, key);
      } catch {
        sendJson(ERROR_STATUS.review_unavailable, errorBody('review_unavailable'));
        return;
      }
      target = readTarget(rawTarget, lead, key);
    }
    if (!target) {
      sendJson(ERROR_STATUS.child_not_found, errorBody('child_not_found'));
      return;
    }

    if (typeof runReadPoolOp !== 'function') {
      sendJson(ERROR_STATUS.review_unavailable, errorBody('review_unavailable'));
      return;
    }

    if (disconnected() || controller.signal.aborted) return;
    if (Date.now() >= deadlineAt) {
      sendJson(ERROR_STATUS.review_timeout, errorBody('review_timeout'));
      return;
    }

    let operation;
    try {
      operation = runReadPoolOp(
        READ_POOL_OP_NAME,
        { target, cursor: cursorParam.cursor, cursorSecret, dbPath },
        {
          signal: controller.signal,
          timeoutMs: deadlineAt - Date.now(),
          requestClass: 'interactive',
        },
      );
    } catch (dispatchError) {
      const mapped = mapPoolError(dispatchError, disconnected());
      if (mapped === null) return;
      sendJson(ERROR_STATUS[mapped], errorBody(mapped));
      return;
    }

    const outcome = await raceOutcome(operation, controller, deadlineAt);

    if (disconnected()) return;

    if (outcome.type === 'abort') return;

    if (outcome.type === 'timeout') {
      sendJson(ERROR_STATUS.review_timeout, errorBody('review_timeout'));
      return;
    }

    if (outcome.type === 'error') {
      const mapped = mapPoolError(outcome.error, disconnected());
      if (mapped === null) return;
      sendJson(ERROR_STATUS[mapped], errorBody(mapped));
      return;
    }

    const result = validateResult(outcome.value, target);
    if (!result) {
      sendJson(ERROR_STATUS.review_unavailable, errorBody('review_unavailable'));
      return;
    }

    let freshTarget;
    if (hasResolver) {
      let workerFreshRawTarget;
      try {
        workerFreshRawTarget = resolveTarget(lead, key);
      } catch {
        sendJson(ERROR_STATUS.child_not_found, errorBody('child_not_found'));
        return;
      }
      freshTarget = readTarget(workerFreshRawTarget, lead, key);
    } else {
      let freshRuntime;
      try {
        freshRuntime = getRuntime();
      } catch {
        freshRuntime = null;
      }
      if (!freshRuntime || typeof freshRuntime.resolveReviewTarget !== 'function') {
        sendJson(ERROR_STATUS.review_unavailable, errorBody('review_unavailable'));
        return;
      }

      let freshRawTarget;
      try {
        freshRawTarget = freshRuntime.resolveReviewTarget(lead, key);
      } catch {
        sendJson(ERROR_STATUS.child_not_found, errorBody('child_not_found'));
        return;
      }
      freshTarget = readTarget(freshRawTarget, lead, key);
    }
    if (!sameTarget(target, freshTarget)) {
      sendJson(ERROR_STATUS.child_not_found, errorBody('child_not_found'));
      return;
    }

    if (disconnected()) return;
    if (Date.now() >= deadlineAt) {
      sendJson(ERROR_STATUS.review_timeout, errorBody('review_timeout'));
      return;
    }

    if (result.state === 'source_missing') {
      sendJson(ERROR_STATUS.review_unavailable, {
        error: 'review_unavailable',
        code: 'review_unavailable',
        message: SOURCE_MISSING_MESSAGE,
      });
      return;
    }

    sendJson(200, buildResponseBody(result));
  } catch {
    sendJson(ERROR_STATUS.review_unavailable, errorBody('review_unavailable'));
  } finally {
    req.removeListener('aborted', onRequestAborted);
    res.removeListener('close', onResponseClose);
  }
}

module.exports = { serveNativeSubagentReview, resolveWorkerTranscriptTarget };
