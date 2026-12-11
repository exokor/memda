'use strict';

const { getIncidentLog } = require('./incident-log');
const { ProcessErrorReporter, sanitizeText } = require('./process-error-reporter');
const recoveryLogger = require('./recovery-logger');

function safeString(value, fallback = '', maxLength = 160) {
  try {
    return String(value == null ? fallback : value).slice(0, maxLength);
  } catch {
    return String(fallback).slice(0, maxLength);
  }
}

function safeProperty(value, key) {
  try {
    return value == null ? undefined : value[key];
  } catch {
    return undefined;
  }
}

function safeSanitizeText(value, maxLength) {
  try {
    return sanitizeText(value, maxLength);
  } catch {
    return safeString(value, 'unprintable error', maxLength) || 'unprintable error';
  }
}

function createDefaultReporter() {
  try {
    return new ProcessErrorReporter({ incidentLog: getIncidentLog() });
  } catch {
    return { report() { return null; } };
  }
}

function createErrorSink(options = {}) {
  const reporter = options.reporter || createDefaultReporter();
  const logger = options.recoveryLogger || recoveryLogger;
  const fallbackConsole = options.fallbackConsole || console;
  const fallbackStderr = options.fallbackStderr || process.stderr;
  const configuredCapacity = Number(options.maxFingerprints);
  const capacity = Number.isFinite(configuredCapacity) && configuredCapacity > 0
    ? Math.min(1024, Math.floor(configuredCapacity))
    : 256;
  const counts = new Map();
  let total = 0;

  function enabled() {
    try {
      return process.env.MEMDA_ERROR_SINK !== '0';
    } catch {
      return true;
    }
  }

  function writeFallback(component, event, payload) {
    const line = [
      '[memda:error-sink]',
      `${component}:${event}`,
      `code=${payload.code}`,
      `message=${payload.message}`,
      `fingerprint=${payload.fingerprint}`,
      `count=${payload.count}`,
    ].join(' ');
    try {
      if (fallbackConsole && typeof fallbackConsole.error === 'function') {
        fallbackConsole.error(line);
        return;
      }
    } catch { /* expected: stderr remains the final fail-open fallback */ }
    try {
      if (fallbackStderr && typeof fallbackStderr.write === 'function') {
        fallbackStderr.write(`${line}\n`);
      }
    } catch { /* expected: an error sink must never throw back into application code */ }
  }

  function countRecord(key, metadata) {
    let record = counts.get(key);
    if (record) {
      counts.delete(key);
    } else if (counts.size < capacity) {
      record = { ...metadata, count: 0, lastAt: 0 };
    } else {
      key = 'overflow';
      record = counts.get(key);
      if (record) {
        counts.delete(key);
      } else {
        const oldestKey = counts.keys().next().value;
        const oldest = counts.get(oldestKey);
        counts.delete(oldestKey);
        record = {
          component: 'overflow',
          event: 'overflow',
          code: '',
          sample: 'fingerprint capacity exceeded',
          expected: false,
          count: oldest?.count || 0,
          lastAt: oldest?.lastAt || 0,
        };
      }
    }
    record.count += 1;
    record.lastAt = Date.now();
    counts.set(key, record);
    total += 1;
    return record;
  }

  function report(component, event, error, details) {
    try {
      const safeComponent = safeString(component, 'unknown', 80) || 'unknown';
      const safeEvent = safeString(event, 'error', 96) || 'error';
      const label = `${safeComponent}:${safeEvent}`;
      const code = safeString(safeProperty(error, 'code'), 'unknown', 80) || 'unknown';
      const kind = safeString(safeProperty(error, 'kind'), 'unknown', 80) || 'unknown';
      const operation = safeString(
        safeProperty(error, 'operation') || safeProperty(error, 'name'),
        'unknown',
        80,
      ) || 'unknown';
      const rawMessage = safeProperty(error, 'message');
      const message = safeSanitizeText(rawMessage === undefined ? error : rawMessage, 160);
      const local = countRecord(`${label}|${code}|${kind}|${operation}`, {
        component: safeComponent,
        event: safeEvent,
        code,
        sample: message,
        expected: false,
      });

      let reporterResult = null;
      let reporterFailed = false;
      if (enabled()) {
        try {
          reporterResult = reporter.report(label, error);
          reporterFailed = !reporterResult || typeof reporterResult !== 'object';
        } catch {
          reporterFailed = true;
        }
      }
      const fingerprint = safeString(
        safeProperty(reporterResult, 'fingerprint'),
        `${label}|${code}|${kind}|${operation}`,
        160,
      );
      const count = Number(safeProperty(reporterResult, 'count')) || local.count;
      const shouldLog = reporterFailed
        ? local.count === 1 || local.count % 100 === 0
        : safeProperty(reporterResult, 'shouldLog') === true;

      if (enabled() && shouldLog) {
        const payload = { code, message, fingerprint, count };
        let logged = false;
        try {
          if (logger && typeof logger.error === 'function') {
            logger.error(safeComponent, safeEvent, {
              ...payload,
              details: { ...payload },
            });
            logged = true;
          }
        } catch { /* expected: continue into the independent fallback logger */ }
        if (!logged) writeFallback(safeComponent, safeEvent, payload);
      }
      return {
        first: local.count === 1,
        count,
        fingerprint,
        shouldLog,
      };
    } catch {
      return {
        first: false,
        count: 0,
        fingerprint: 'memda-error-sink-failed',
        shouldLog: false,
      };
    }
  }

  function expected(component, event) {
    try {
      const safeComponent = safeString(component, 'unknown', 80) || 'unknown';
      const safeEvent = safeString(event, 'expected', 96) || 'expected';
      return countRecord(`expected|${safeComponent}|${safeEvent}`, {
        component: safeComponent,
        event: safeEvent,
        code: '',
        sample: 'expected',
        expected: true,
      }).count;
    } catch {
      return 0;
    }
  }

  function probe(name, fallback, fn) {
    try {
      return fn();
    } catch (error) {
      report('probe', name, error);
      return fallback;
    }
  }

  function tail(component, event) {
    return (error) => {
      report(component, event, error);
    };
  }

  function snapshot() {
    try {
      return {
        total,
        unique: counts.size,
        top: [...counts.values()]
          .sort((left, right) => right.count - left.count || right.lastAt - left.lastAt)
          .slice(0, 20)
          .map(record => ({
            component: record.component,
            event: record.event,
            code: record.code,
            count: record.count,
            lastAt: record.lastAt,
            sample: record.sample,
            expected: record.expected,
          })),
      };
    } catch {
      return { total, unique: 0, top: [] };
    }
  }

  return { report, expected, probe, tail, snapshot };
}

const defaultSink = createErrorSink();

module.exports = {
  createErrorSink,
  report: defaultSink.report,
  expected: defaultSink.expected,
  probe: defaultSink.probe,
  tail: defaultSink.tail,
  snapshot: defaultSink.snapshot,
};
