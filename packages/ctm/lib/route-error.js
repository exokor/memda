'use strict';

const { classifySqliteError } = require('./sqlite-driver');

const handledResponses = new WeakSet();
const routeValidation = Symbol('ctm.routeValidation');
let defaultSink = null;

// A DB-owner request the client
// could not serve within its wait budget is a temporary inability, not an internal fault. The
// timeout is tagged in lib/db-owner-worker-client.js; the recycled/expired codes come from there
// and workers/db-owner-worker/parts/01-sample-ingest.js (_assertTaskLive). RFC 9110 section 15.6.4: 503.
const DB_OWNER_UNAVAILABLE_CODES = new Set([
  'CTM_DB_OWNER_REQUEST_TIMEOUT',
  'CTM_DB_OWNER_ISOLATION_RECYCLED',
  'CTM_DB_OWNER_REQUEST_EXPIRED',
]);

// True when the response already carries this header (e.g. a caller pre-set Retry-After). Node's
// ServerResponse.getHeader returns undefined for an absent header and never throws for a literal
// name; the test stub has none, so `typeof` guards it.
function responseHasHeader(res, name) {
  return typeof res.getHeader === 'function' && res.getHeader(name) !== undefined;
}

function setRouteErrorSink(sink) {
  defaultSink = sink && typeof sink.report === 'function' ? sink : null;
}

function errorCode(error) {
  return String(error?.code || 'route_error');
}

function tagRouteValidationError(error, options = {}) {
  const tagged = error && typeof error === 'object' ? error : new Error(String(error || 'Invalid request'));
  try {
    Object.defineProperty(tagged, routeValidation, { value: true, configurable: true });
  } catch {
    return tagged;
  }
  if (options.code) tagged.code = String(options.code);
  if (options.status) tagged.statusCode = Number(options.status);
  if (options.error) tagged.routeErrorId = String(options.error);
  return tagged;
}

function isValidationError(error) {
  try {
    return !!(error && error[routeValidation] === true);
  } catch {
    return false;
  }
}

function responseStatus(error, requestedStatus) {
  const requested = Number(requestedStatus);
  if (requested >= 200 && requested < 300) return requested;
  if (errorCode(error) === 'CTM_REQUEST_CONTROL_UNAVAILABLE') return 503;
  if (DB_OWNER_UNAVAILABLE_CODES.has(errorCode(error))) return 503;
  if (classifySqliteError(error) === 'sqlite_busy') return 503;
  const declared = Number(error?.statusCode || error?.status || 0);
  if (declared >= 500 && declared < 600) return declared;
  if (isValidationError(error)) {
    if (declared >= 400 && declared < 500) return declared;
    if (requested >= 400 && requested < 500) return requested;
    return 400;
  }
  if (requested >= 500 && requested < 600) return requested;
  return 500;
}

function reportRouteError(route, error, options = {}) {
  const sink = options.sink || defaultSink;
  if (sink && typeof sink.report === 'function') {
    sink.report(`route:${String(route || 'unknown')}`, error, options.details);
  }
  return true;
}

function routeError(res, route, error, options = {}) {
  if (!res || typeof res !== 'object') return reportRouteError(route, error, options);
  if (handledResponses.has(res) || res.writableEnded) return false;
  handledResponses.add(res);

  reportRouteError(route, error, options);

  const status = responseStatus(error, options.status);
  const payload = { ...(options.payload || {}) };
  const message = String(error?.message || error || 'Internal server error');
  const exceptionCode = errorCode(error);
  const requestControlUnavailable = exceptionCode === 'CTM_REQUEST_CONTROL_UNAVAILABLE';
  if (requestControlUnavailable) {
    payload.error = 'temporarily_unavailable';
    payload.deferred = true;
    payload.retry = true;
  }
  const stableError = String(error?.routeErrorId || '');
  if (!Object.prototype.hasOwnProperty.call(payload, 'error')) {
    payload.error = stableError || message;
  }
  if ((stableError || payload.error !== message) && !Object.prototype.hasOwnProperty.call(payload, 'message')) {
    payload.message = message;
  }
  if (!Object.prototype.hasOwnProperty.call(payload, 'code')) {
    payload.code = exceptionCode;
  } else if (
    payload.code !== exceptionCode
    && exceptionCode !== 'route_error'
    && !Object.prototype.hasOwnProperty.call(payload, 'exceptionCode')
  ) {
    payload.exceptionCode = exceptionCode;
  }
  const headers = { 'Content-Type': 'application/json' };
  // RFC 9110 section 15.6.4: every 503 here is a transient inability (sqlite busy, request-control
  // deferral, or a DB-owner wait timeout/recycle/expiry), so hint a retry -- unless the caller
  // already set one, in which case its value survives the writeHead merge below.
  if (status === 503 && !responseHasHeader(res, 'Retry-After')) {
    headers['Retry-After'] = '1';
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify(payload));
  return true;
}

module.exports = {
  isValidationError,
  reportRouteError,
  responseStatus,
  routeError,
  setRouteErrorSink,
  tagRouteValidationError,
};
