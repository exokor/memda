'use strict';

const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');

const diagnostics = {
  handler_rejections_total: 0,
  unfinished_responses_total: 0,
  terminal_actions: Object.create(null),
  by_route: Object.create(null),
  by_phase: Object.create(null),
  last_rejection: null,
};

function _boundedToken(value, fallback = 'unknown', maxLength = 80) {
  const token = String(value || fallback).replace(/[^a-zA-Z0-9_.-]+/g, '-');
  return (token || fallback).slice(0, maxLength);
}

function classifyRoute(routeName) {
  const route = String(routeName || '').toLowerCase();
  if (/(?:^|[./-])mcp(?:$|[./-])/.test(route)) return 'mcp';
  if (route.includes('health')) return 'health';
  if (route.includes('status')) return 'status';
  if (route.includes('task')) return 'tasks';
  if (route.includes('/api/') || route.includes('.api.')) return 'api';
  return 'other';
}

function _increment(bucket, key) {
  bucket[key] = (bucket[key] || 0) + 1;
}

function _responsePhase(req, res) {
  if (req?.aborted || req?.destroyed) return 'client_aborted';
  if (res?.writableEnded || res?.destroyed) return 'response_complete';
  return res?.headersSent ? 'after_headers' : 'before_headers';
}

function _terminalAction(req, res, correlationId) {
  const phase = _responsePhase(req, res);
  if (phase === 'client_aborted' || phase === 'response_complete') return { phase, action: 'none' };
  if (phase === 'after_headers') {
    try { res.destroy(); } catch {}
    return { phase, action: 'destroy' };
  }

  const body = JSON.stringify({
    error: 'Internal server error',
    code: 'MEMDA_HTTP_HANDLER_FAILED',
    correlation_id: correlationId,
  });
  try {
    res.writeHead(500, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
    });
    res.end(body);
    return { phase, action: 'json_500' };
  } catch {
    try { res.destroy(); } catch {}
    return { phase, action: 'destroy' };
  }
}

function createRequestTerminalizer(options = {}) {
  const foregroundContract = options.foregroundContract;
  if (!foregroundContract || typeof foregroundContract.runForeground !== 'function') {
    throw new TypeError('createRequestTerminalizer requires foregroundContract.runForeground');
  }
  const recordIncident = typeof options.recordIncident === 'function' ? options.recordIncident : null;
  const now = typeof options.now === 'function' ? options.now : () => performance.now();
  const createCorrelationId = typeof options.createCorrelationId === 'function' ? options.createCorrelationId : randomUUID;

  return function dispatchRequest(req, res, routeName, handler) {
    const startedAt = now();
    let task;
    try {
      task = foregroundContract.runForeground(routeName, handler);
    } catch (error) {
      task = Promise.reject(error);
    }

    return Promise.resolve(task).catch((error) => {
      const correlationId = _boundedToken(createCorrelationId(), 'correlation-error', 96);
      const routeClass = classifyRoute(routeName);
      const errorCode = _boundedToken(error?.code, 'MEMDA_HTTP_HANDLER_REJECTED');
      const terminal = _terminalAction(req, res, correlationId);
      const durationMs = Math.max(0, Math.round((now() - startedAt) * 1000) / 1000);

      diagnostics.handler_rejections_total += 1;
      if (terminal.action === 'json_500' || terminal.action === 'destroy') diagnostics.unfinished_responses_total += 1;
      _increment(diagnostics.terminal_actions, terminal.action);
      _increment(diagnostics.by_route, routeClass);
      _increment(diagnostics.by_phase, terminal.phase);
      diagnostics.last_rejection = {
        at: new Date().toISOString(),
        route_class: routeClass,
        response_phase: terminal.phase,
        error_code: errorCode,
        terminal_action: terminal.action,
        duration_ms: durationMs,
        correlation_id: correlationId,
      };

      if (recordIncident) {
        try {
          recordIncident({
            type: 'http_handler_rejection',
            ...diagnostics.last_rejection,
          });
        } catch {}
      }
      return { handled: true, ...diagnostics.last_rejection };
    });
  };
}

function getHttpRequestDiagnostics() {
  return {
    handler_rejections_total: diagnostics.handler_rejections_total,
    unfinished_responses_total: diagnostics.unfinished_responses_total,
    terminal_actions: { ...diagnostics.terminal_actions },
    by_route: { ...diagnostics.by_route },
    by_phase: { ...diagnostics.by_phase },
    last_rejection: diagnostics.last_rejection ? { ...diagnostics.last_rejection } : null,
  };
}

function resetHttpRequestDiagnosticsForTests() {
  diagnostics.handler_rejections_total = 0;
  diagnostics.unfinished_responses_total = 0;
  diagnostics.terminal_actions = Object.create(null);
  diagnostics.by_route = Object.create(null);
  diagnostics.by_phase = Object.create(null);
  diagnostics.last_rejection = null;
}

module.exports = {
  classifyRoute,
  createRequestTerminalizer,
  getHttpRequestDiagnostics,
  resetHttpRequestDiagnosticsForTests,
};
