'use strict';

const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const RESPONSE_HEADERS = new Set(['cache-control', 'content-type', 'etag', 'retry-after']);
const TOO_LARGE_CODES = new Set([
  'MEMDA_HTTP_REQUEST_TOO_LARGE',
  'MEMDA_QUERY_RESULT_TOO_LARGE',
  'MEMDA_WORKER_RESULT_TOO_LARGE',
  'MEMDA_HTTP_RESPONSE_TOO_LARGE',
]);

async function readBoundedBody(req, maxBytes = MAX_REQUEST_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.byteLength;
    if (total > maxBytes) {
      const error = new Error(`Model administration request exceeds ${maxBytes} bytes`);
      error.code = 'MEMDA_HTTP_REQUEST_TOO_LARGE';
      throw error;
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

function requestHeaders(req) {
  const headers = {};
  for (const name of ['accept', 'content-type', 'if-none-match', 'user-agent']) {
    if (req.headers?.[name] != null) headers[name] = req.headers[name];
  }
  return headers;
}

function writeResponse(res, response) {
  const headers = {};
  for (const [name, value] of Object.entries(response?.headers || {})) {
    if (RESPONSE_HEADERS.has(String(name).toLowerCase())) headers[name] = value;
  }
  res.writeHead(Number(response?.statusCode) || 500, headers);
  const body = response?.body;
  res.end(body == null ? '' : (typeof body === 'string' ? body : JSON.stringify(body)));
}

const OWNER_READ_PREFIX = '/api/models/identity/verify';
const REMOTE_MODEL_ADMIN_PATHS = new Set(['/api/models/test-connection', '/api/models/facts/sync']);
// A delegate-prefs GET that
// carries a non-empty `routing_job` resolves a measured rule against CTM's route listing, so it is
// network-bound exactly like the two POST operations above -- and must not ride the brain read pool,
// where that nested listing fetch contends with the very operation waiting for it. It joins them on
// the remote runtime-worker path; the base GET (no routing_job) stays on the read pool, byte-for-byte.
const MEASURED_DELEGATE_PREFS_PATH = '/api/models/delegate-prefs';

// `pathnameOrUrl` is a URL whose own query is read, or a bare pathname with the query (with or
// without a leading `?`) passed as `search` -- or the whole `path?query` as one string (a third
// shape some callers may reach for; splitting it here keeps a stray `?` from reading as "no query",
// which would silently send a network-bound request back to the read pool). Existing
// (method, pathname) callers keep working unchanged.
function isRemoteModelAdminRoute(method, pathnameOrUrl, search) {
  const upper = String(method || '').toUpperCase();
  const isUrl = pathnameOrUrl !== null && typeof pathnameOrUrl === 'object';
  let pathname = isUrl ? String(pathnameOrUrl.pathname || '') : String(pathnameOrUrl || '');
  const inlineQuery = !isUrl ? pathname.indexOf('?') : -1;
  if (inlineQuery !== -1) pathname = pathname.slice(0, inlineQuery);
  if (upper === 'POST') return REMOTE_MODEL_ADMIN_PATHS.has(pathname);
  if (upper !== 'GET' || pathname !== MEASURED_DELEGATE_PREFS_PATH) return false;
  const rawSearch = inlineQuery !== -1 ? pathnameOrUrl.slice(inlineQuery + 1) : String(search || '');
  const params = isUrl
    ? (pathnameOrUrl.searchParams || new URLSearchParams(String(pathnameOrUrl.search || '')))
    : new URLSearchParams(rawSearch.replace(/^\?/, ''));
  const job = params.get('routing_job');
  return typeof job === 'string' && job.length > 0;
}

async function proxyModelAdminApi(req, res, url, dependencies = {}) {
  try {
    const payload = {
      method: String(req.method || 'GET').toUpperCase(),
      path: `${url.pathname}${url.search || ''}`,
      headers: requestHeaders(req),
      body: await readBoundedBody(req),
    };
    if (isRemoteModelAdminRoute(payload.method, url)) {
      if (typeof dependencies.requestModelAdminRemote !== 'function') {
        const error = new Error('Model admin remote service unavailable');
        error.code = 'MEMDA_MODEL_ADMIN_REMOTE_UNAVAILABLE';
        throw error;
      }
      writeResponse(res, await dependencies.requestModelAdminRemote(payload, { timeoutMs: 60_000, priority: 'interactive' }));
      return true;
    }
    const brainService = dependencies.brainService;
    // The verify status is read from the brain owner: the run record and the
    // single-flight guard live in that process, not in the read pool workers.
    const readOnly = ['GET', 'HEAD'].includes(payload.method) && !url.pathname.startsWith(OWNER_READ_PREFIX);
    const operation = readOnly ? brainService?.readApi : brainService?.writeBrain;
    if (typeof operation !== 'function') {
      throw new Error(`Model administration proxy requires brainService.${readOnly ? 'readApi' : 'writeBrain'}`);
    }
    const response = readOnly
      ? await operation.call(brainService, 'modelAdminRequest', payload, { heavy: false, timeoutMs: 15_000 })
      : await operation.call(brainService, 'modelAdminRequest', [payload], { timeoutMs: 60_000 });
    writeResponse(res, response);
  } catch (error) {
    const status = TOO_LARGE_CODES.has(error.code)
      ? 413
      : (['MEMDA_QUERY_QUEUE_FULL', 'MEMDA_QUERY_SERVICE_UNAVAILABLE', 'MEMDA_QUERY_TIMEOUT', 'MEMDA_QUERY_WORKER_RETIRED', 'MEMDA_BRAIN_OWNER_UNAVAILABLE', 'MEMDA_MODEL_ADMIN_REMOTE_UNAVAILABLE', 'MEMDA_RUNTIME_WORKER_UNAVAILABLE'].includes(error.code) ? 503 : 500);
    res.writeHead(status, { 'content-type': 'application/json', ...(error.retryAfterMs ? { 'retry-after': String(Math.ceil(error.retryAfterMs / 1000)) } : {}) });
    res.end(JSON.stringify({
      error: error.message,
      code: error.code || 'MEMDA_MODEL_ADMIN_FAILED',
      ...(TOO_LARGE_CODES.has(error.code) && error.code !== 'MEMDA_HTTP_REQUEST_TOO_LARGE' ? {
        op: error.op || null,
        resultBytes: Number.isFinite(error.resultBytes) ? error.resultBytes : null,
        maxResultBytes: Number.isFinite(error.maxResultBytes) ? error.maxResultBytes : null,
      } : {}),
    }));
  }
  return true;
}

module.exports = { MAX_REQUEST_BYTES, proxyModelAdminApi, readBoundedBody, writeResponse, isRemoteModelAdminRoute, MEASURED_DELEGATE_PREFS_PATH };
