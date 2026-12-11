'use strict';

const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');

const storage = new AsyncLocalStorage();
const SAFE_CONTEXT_KEYS = Object.freeze(['traceId', 'spanId', 'parentSpanId', 'requestId', 'boundary']);
const REDACTED_KEYS = /prompt|authorization|credential|secret|token|cookie|environment|^env$|payload|body|messages?|providerResponse/i;
const ABSOLUTE_PATH = /^(?:\/Users\/|\/home\/|\/private\/|\/tmp\/|[A-Za-z]:\\)/;
const TRACE_ID = /^[0-9a-f]{32}$/;
const SPAN_ID = /^[0-9a-f]{16}$/;

function randomHex(bytes) {
  return crypto.randomBytes(bytes).toString('hex');
}

function opaqueId(value, prefix) {
  const raw = String(value || '').trim();
  if (raw && raw.length <= 160 && /^[A-Za-z0-9._:-]+$/.test(raw)) return raw;
  if (prefix === 'trace') return randomHex(16);
  if (prefix === 'span') return randomHex(8);
  return `${prefix}-${crypto.randomUUID()}`;
}

function validW3cId(value, pattern) {
  const normalized = String(value || '').trim();
  return pattern.test(normalized) && !/^0+$/.test(normalized) ? normalized : '';
}

function parseTraceparent(value) {
  // W3C Trace Context version 00: fixed-width lowercase trace/span ids. Invalid
  // remote input is ignored and requestContextFromHeaders starts a fresh root.
  const normalized = String(value || '').trim();
  const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(normalized);
  if (!match) return null;
  const traceId = validW3cId(match[1], TRACE_ID);
  const parentSpanId = validW3cId(match[2], SPAN_ID);
  if (!traceId || !parentSpanId) return null;
  return Object.freeze({ traceId, parentSpanId, traceFlags: match[3] });
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const wanted = String(name || '').toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === wanted) return Array.isArray(value) ? value[0] : value;
  }
  return '';
}

function createRequestContext(input = {}) {
  return Object.freeze({
    traceId: opaqueId(input.traceId, 'trace'),
    spanId: opaqueId(input.spanId, 'span'),
    parentSpanId: input.parentSpanId ? opaqueId(input.parentSpanId, 'span') : '',
    requestId: opaqueId(input.requestId, 'request'),
    boundary: String(input.boundary || 'unknown').slice(0, 80),
  });
}

function requestContextFromHeaders(headers = {}, input = {}) {
  const remote = parseTraceparent(headerValue(headers, 'traceparent'));
  return createRequestContext({
    traceId: remote?.traceId,
    parentSpanId: remote?.parentSpanId || '',
    requestId: input.requestId,
    boundary: input.boundary || 'http.ingress',
  });
}

function runWithRequestContext(input, operation) {
  if (typeof operation !== 'function') throw new TypeError('request context operation is required');
  return storage.run(createRequestContext(input), operation);
}

function currentRequestContext() {
  return storage.getStore() || null;
}

function childRequestContext(parent = currentRequestContext(), input = {}) {
  const root = parent || createRequestContext();
  return createRequestContext({
    traceId: root.traceId,
    requestId: input.requestId || root.requestId,
    spanId: input.spanId,
    parentSpanId: root.spanId,
    boundary: input.boundary,
  });
}

function serializeRequestContext(context = currentRequestContext()) {
  if (!context) return null;
  return Object.freeze(Object.fromEntries(SAFE_CONTEXT_KEYS.map((key) => [key, String(context[key] || '')])));
}

function formatTraceparent(context = currentRequestContext()) {
  const traceId = validW3cId(context?.traceId, TRACE_ID);
  const spanId = validW3cId(context?.spanId, SPAN_ID);
  return traceId && spanId ? `00-${traceId}-${spanId}-00` : '';
}

function traceHeaders(context = currentRequestContext()) {
  const traceparent = formatTraceparent(context);
  return traceparent ? Object.freeze({ traceparent }) : Object.freeze({});
}

function redactDiagnosticValue(value, depth = 0) {
  if (depth > 6) return '<redacted:depth>';
  if (typeof value === 'string') return ABSOLUTE_PATH.test(value) ? '<redacted:path>' : value.slice(0, 500);
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redactDiagnosticValue(item, depth + 1));
  if (!value || typeof value !== 'object') return String(value || '');
  const output = {};
  for (const [key, item] of Object.entries(value).slice(0, 100)) {
    if (REDACTED_KEYS.test(key)) continue;
    output[key] = redactDiagnosticValue(item, depth + 1);
  }
  return output;
}

function createCausalTraceLedger({ limit = 1024 } = {}) {
  const max = Math.max(1, Math.min(10_000, Number(limit) || 1024));
  const rows = [];
  function record(input = {}) {
    const row = Object.freeze({
      traceId: opaqueId(input.traceId, 'trace'),
      spanId: opaqueId(input.spanId, 'span'),
      parentSpanId: input.parentSpanId ? opaqueId(input.parentSpanId, 'span') : '',
      event: String(input.event || 'unknown').slice(0, 120),
      reason: String(input.reason || '').slice(0, 160),
    });
    rows.push(row);
    if (rows.length > max) rows.splice(0, rows.length - max);
    return row;
  }
  function trace(traceId) {
    return Object.freeze(rows.filter((row) => row.traceId === traceId).map((row) => row));
  }
  return Object.freeze({ record, trace, status: () => Object.freeze({ size: rows.length, limit: max }) });
}

function assertCausalBoundarySequence(rows, requiredEvents) {
  const trace = Array.isArray(rows) ? rows : [];
  let cursor = 0;
  for (const event of Array.isArray(requiredEvents) ? requiredEvents : []) {
    const index = trace.findIndex((row, rowIndex) => rowIndex >= cursor && row?.event === event);
    if (index < 0) {
      const error = new Error(`missing causal boundary: ${event}`);
      error.code = 'CAUSAL_BOUNDARY_MISSING';
      error.boundary = event;
      throw error;
    }
    cursor = index + 1;
  }
  return true;
}

module.exports = {
  SAFE_CONTEXT_KEYS,
  assertCausalBoundarySequence,
  childRequestContext,
  createCausalTraceLedger,
  createRequestContext,
  currentRequestContext,
  formatTraceparent,
  parseTraceparent,
  redactDiagnosticValue,
  requestContextFromHeaders,
  runWithRequestContext,
  serializeRequestContext,
  traceHeaders,
};
