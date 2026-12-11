'use strict';

const crypto = require('node:crypto');
const { redactSecretText } = require('./secret-redaction');

function safeToken(value, fallback = 'unknown', limit = 96) {
  const text = String(value || fallback).replace(/[^a-zA-Z0-9_.-]+/g, '-');
  return (text || fallback).slice(0, limit);
}

function sanitizeText(value, limit = 4000) {
  const redacted = redactSecretText(String(value || ''));
  return redacted
    .replace(/\/Users\/[^/\s]+/g, '/Users/<user>')
    .replace(/[A-Za-z]:\\Users\\[^\\\s]+/g, 'C:\\Users\\<user>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '<email>')
    .replace(/([?&](?:access_token|api_key|apikey|auth|password|secret|token)=)[^&\s]+/gi, '$1<redacted>')
    .slice(0, limit);
}

// Normalized crash
// fields. A raw stack or message never leaves the machine; these carry
// enough to act on a fleet crash: the frame's file basename, function and line, and
// the message with every literal replaced by a placeholder.
const FRAME_CHARSET_RE = /[^A-Za-z0-9_.$<>-]+/g;
const FRAME_RE = /^\s*at\s+(?:async\s+)?(?:(.*?)\s+\((.*)\)|(.*))\s*$/;
const LOCATION_RE = /^(.*?):(\d+)(?::\d+)?$/;

function frameToken(value, limit) {
  return String(value || '').replace(FRAME_CHARSET_RE, '_').slice(0, limit);
}

/** `    at onAbort (/x/memda/llm/ca-trust-fetch.js:226:52)` -> `ca-trust-fetch.js:onAbort:226`.
 *  Returns null for a non-frame line, a node: internal, a node_modules frame, or a frame
 *  without a file location. */
function normalizeFrame(stackLine) {
  const m = FRAME_RE.exec(String(stackLine || ''));
  if (!m) return null;
  const fn = m[1] != null ? m[1] : '<anonymous>';
  const location = (m[2] != null ? m[2] : m[3]) || '';
  if (/^node:|node_modules|^native$|^<anonymous>$/.test(location)) return null;
  const loc = LOCATION_RE.exec(location);
  if (!loc) return null;
  const base = loc[1].replace(/^file:\/\//, '').split(/[\\/]/).pop();
  if (!base) return null;
  return `${frameToken(base, 64)}:${frameToken(fn, 64) || '<anonymous>'}:${loc[2]}`;
}

/** The first `limit` in-app frames of an error's stack, normalized. */
function topFrames(error, limit = 2) {
  const stack = error instanceof Error ? error.stack : (error && error.stack);
  if (typeof stack !== 'string') return [];
  const out = [];
  for (const line of stack.split('\n')) {
    const frame = normalizeFrame(line);
    if (frame) out.push(frame);
    if (out.length >= limit) break;
  }
  return out;
}

/** The message with literals replaced: paths -> <path>, quoted strings -> <s>,
 *  UUID/hex ids -> <id>, numbers -> <n>. At most 80 chars. */
function messageShape(message) {
  return redactSecretText(String(message == null ? '' : message))
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\bfile:\/\/\S+/g, '<path>')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>')
    .replace(/(?<![\w.~/-])(?:\/[^\s/\\'"`()<>]+)+\/?|\b[A-Za-z]:[\\/][^\s'"`()<>]*/g, '<path>')
    .replace(/(?<![A-Za-z0-9])'[^'\n]*'|"[^"\n]*"|`[^`\n]*`/g, '<s>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
    .replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{8,}\b/gi, '<id>')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '<s>')
    .replace(/(?<![A-Za-z0-9_<])\d+(?:\.\d+)*/g, '<n>')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 80);
}

/** The normalized crash-telemetry fields for a report: name, top_frame, frame2,
 *  msg_shape, plus the reporting process's role, thread and uptime. The caller passes
 *  `role` (it owns its MEMDA_PROCESS_ROLE read) and `thread`: a process-level
 *  uncaughtException/unhandledRejection handler runs on the main thread (a worker's
 *  uncaught error surfaces as the Worker's 'error' event instead), hence the default. */
function crashTelemetryFields(report, { role = null, thread = 'main' } = {}) {
  return {
    ...(report?.fields || {}),
    role: frameToken(role || 'unknown', 48) || 'unknown',
    thread: frameToken(thread || 'unknown', 32) || 'unknown',
    uptime_s: Math.round(process.uptime()),
  };
}

class ProcessErrorReporter {
  constructor(options = {}) {
    if (!options.incidentLog || typeof options.incidentLog.recordDeduplicated !== 'function') {
      throw new TypeError('ProcessErrorReporter requires incidentLog.recordDeduplicated');
    }
    this.incidentLog = options.incidentLog;
    this.rollupEvery = Math.max(10, Math.min(10000, Number(options.rollupEvery) || 100));
    this.maxFingerprints = Math.max(1, Math.min(1024, Number(options.maxFingerprints) || 256));
    this.counts = new Map();
    this.total = 0;
  }

  report(label, error) {
    const errorCode = safeToken(error?.code, 'unknown');
    const kind = safeToken(error?.kind, 'unknown');
    const operation = safeToken(error?.operation || error?.name, 'unknown');
    const safeLabel = safeToken(label, 'PROCESS_ERROR');
    const displayLabel = sanitizeText(label, 96).replace(/[\r\n]+/g, ' ') || 'PROCESS_ERROR';
    const [topFrame = null, frame2 = null] = topFrames(error, 2);
    const fields = {
      name: frameToken(error?.name || (error instanceof Error ? 'Error' : typeof error), 64) || 'unknown',
      top_frame: topFrame,
      frame2,
      msg_shape: messageShape(error instanceof Error || error?.message != null ? error?.message : error),
    };
    const signature = `${safeLabel}|${errorCode}|${kind}|${operation}|${topFrame || ''}`;
    let fingerprint = crypto.createHash('sha256').update(signature).digest('hex').slice(0, 16);
    if (!this.counts.has(fingerprint) && this.counts.size >= this.maxFingerprints) {
      fingerprint = 'overflow';
      if (!this.counts.has(fingerprint)) {
        const oldestFingerprint = this.counts.keys().next().value;
        const carriedCount = this.counts.get(oldestFingerprint) || 0;
        this.counts.delete(oldestFingerprint);
        this.counts.set(fingerprint, carriedCount);
      }
    }
    const count = (this.counts.get(fingerprint) || 0) + 1;
    this.counts.set(fingerprint, count);
    this.total += 1;

    const first = count === 1;
    const rollup = count % this.rollupEvery === 0;
    const stack = first ? sanitizeText(error instanceof Error ? error.stack : error) : '';
    this.incidentLog.recordDeduplicated({
      type: 'process_error',
      label: safeLabel,
      error_code: errorCode,
      kind,
      operation,
      ...(first ? { stack } : {}),
    }, { fingerprint });

    return {
      shouldLog: first || rollup,
      full: first,
      count,
      fingerprint,
      fields,
      text: first
        ? `${displayLabel}: ${stack || `${errorCode} ${kind} ${operation}`}`
        : `${displayLabel}: repeated ${count} times (fingerprint ${fingerprint})`,
    };
  }

  snapshot() {
    return {
      total: this.total,
      unique: this.counts.size,
      counts: [...this.counts.entries()]
        .sort((left, right) => right[1] - left[1])
        .slice(0, 16)
        .map(([fingerprint, count]) => ({ fingerprint, count })),
    };
  }
}

module.exports = { ProcessErrorReporter, sanitizeText, normalizeFrame, messageShape, topFrames, crashTelemetryFields };
