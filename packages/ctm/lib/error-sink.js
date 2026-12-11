'use strict';

function safeString(value, fallback = '', maxLength = 256) {
  try {
    const text = String(value == null ? fallback : value);
    return text.slice(0, maxLength);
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

function sanitizeTelemetryText(value, maxLength = 2000) {
  return safeString(value, '', Math.max(2048, maxLength * 2))
    .replace(/-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY|CERTIFICATE)-----[\s\S]*?-----END [A-Z0-9 ]*(?:PRIVATE KEY|CERTIFICATE)-----/gi, '<redacted>')
    .replace(/\b(authorization\s*:\s*)(?:basic|bearer|digest)\s+[^\r\n'"`]+/gi, '$1<redacted>')
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)[^@/\s]+(@)/gi, '$1<redacted>$2')
    .replace(/\b([A-Za-z0-9_.-]*(?:token|secret|password|passwd|credential|api[_-]?key|private[_-]?key|client[_-]?secret)[A-Za-z0-9_.-]*\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi, '$1<redacted>')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|sk-(?:proj-)?[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[A-Z0-9]{16}|ya29\.[A-Za-z0-9._-]{12,}|AIza[A-Za-z0-9_-]{20,})\b/g, '<redacted>')
    .replace(/([?&](?:x-amz-signature|x-amz-credential|x-goog-signature|signature|sig|access_token|token|api_key|key|secret|password)=)[^&#\s]+/gi, '$1<redacted>')
    .replace(/\/Users\/[^/\s]+/g, '/Users/<user>')
    .replace(/[A-Za-z]:\\Users\\[^\\\s]+/g, 'C:\\Users\\<user>')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '<email>')
    .slice(0, maxLength);
}

function normalizeMessage(value) {
  const firstLine = sanitizeTelemetryText(value, 2048).split(/\r?\n/, 1)[0];
  return firstLine
    .replace(/\/Users\/<user>[^\s"'()<>]*/g, '<path>')
    .replace(/C:\\Users\\<user>[^\\\s"'()<>]*/g, '<path>')
    .replace(/(?:[A-Za-z]:[\\/]|\/)[^\s"'()<>]+/g, '<path>')
    .replace(/\d/g, '#')
    .slice(0, 120);
}

function errorParts(err) {
  const rawMessage = safeProperty(err, 'message');
  return {
    code: safeString(safeProperty(err, 'code'), '', 80),
    name: safeString(safeProperty(err, 'name'), '', 80),
    message: normalizeMessage(rawMessage === undefined ? err : rawMessage),
    stack: sanitizeTelemetryText(safeProperty(err, 'stack'), 2000),
  };
}

function positiveInteger(value, fallback, maximum) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return fallback;
  return Math.min(maximum, Math.floor(number));
}

function nonNegativeNumber(value, fallback, maximum) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return fallback;
  return Math.min(maximum, number);
}

function createErrorSink({
  name = 'ctm',
  logger = console,
  rollupEvery = 100,
  maxFingerprints = 512,
  minLogIntervalMs = 5000,
  onRecord = null,
  now = Date.now,
} = {}) {
  const sinkName = safeString(name, 'ctm', 80) || 'ctm';
  const rollup = positiveInteger(rollupEvery, 100, 10000);
  const capacity = positiveInteger(maxFingerprints, 512, 4096);
  const logInterval = nonNegativeNumber(minLogIntervalMs, 5000, 24 * 60 * 60 * 1000);
  const fingerprints = new Map();
  const expectedCounts = new Map();
  const expectedOverflowKey = {};
  const errorIdentityCache = new WeakMap();
  let total = 0;
  let expectedTotal = 0;
  let dropped = 0;
  let lastLogAt = -Infinity;

  function currentTime() {
    try {
      const value = Number(now());
      if (Number.isFinite(value)) return value;
    } catch { /* expected: injected clock failures fall back to Date.now */ }
    return Date.now();
  }

  function loggingEnabled() {
    try {
      return typeof process === 'undefined' || process.env?.CTM_ERROR_SINK !== '0';
    } catch {
      return true;
    }
  }

  function identityFor(error) {
    if ((typeof error !== 'object' && typeof error !== 'function') || error === null) {
      return errorParts(error);
    }
    const raw = {
      code: safeProperty(error, 'code'),
      name: safeProperty(error, 'name'),
      message: safeProperty(error, 'message'),
      stack: safeProperty(error, 'stack'),
    };
    try {
      const cached = errorIdentityCache.get(error);
      if (
        cached
        && cached.raw.code === raw.code
        && cached.raw.name === raw.name
        && cached.raw.message === raw.message
        && cached.raw.stack === raw.stack
      ) {
        return cached.identity;
      }
      const identity = errorParts(error);
      errorIdentityCache.set(error, { raw, identity });
      return identity;
    } catch {
      return errorParts(error);
    }
  }

  function emit(line, stack, severity = 'warn') {
    try {
      let write = null;
      try {
        if (severity === 'error') {
          write = logger && (typeof logger.error === 'function'
            ? logger.error
            : (typeof logger.warn === 'function' ? logger.warn : null));
        } else {
          write = logger && (typeof logger.warn === 'function'
            ? logger.warn
            : (typeof logger.error === 'function' ? logger.error : null));
        }
      } catch {
        return;
      }
      if (!write) return;
      if (stack) write.call(logger, line, stack);
      else write.call(logger, line);
    } catch { /* expected: error reporting must survive a throwing logger */ }
  }

  function recordFor(fingerprint, identity, at) {
    const existing = fingerprints.get(fingerprint);
    if (existing) {
      fingerprints.delete(fingerprint);
      fingerprints.set(fingerprint, existing);
      return { fingerprint, record: existing };
    }

    if (fingerprints.size < capacity) {
      const record = {
        scope: identity.scope,
        code: identity.code,
        count: 0,
        firstAt: at,
        lastAt: at,
        lastLogAt: -Infinity,
        sample: identity.message,
      };
      fingerprints.set(fingerprint, record);
      return { fingerprint, record };
    }

    let overflow = fingerprints.get('overflow');
    if (!overflow) {
      const oldestFingerprint = fingerprints.keys().next().value;
      const oldest = fingerprints.get(oldestFingerprint);
      fingerprints.delete(oldestFingerprint);
      overflow = {
        scope: 'overflow',
        code: '',
        count: oldest?.count || 0,
        firstAt: oldest?.firstAt || at,
        lastAt: at,
        lastLogAt: oldest?.lastLogAt ?? -Infinity,
        sample: 'fingerprint capacity exceeded',
      };
      dropped += oldest?.count || 0;
    } else {
      fingerprints.delete('overflow');
    }
    fingerprints.set('overflow', overflow);
    dropped += 1;
    return { fingerprint: 'overflow', record: overflow };
  }

  function report(scope, err, details = {}) {
    try {
      const safeScope = safeString(scope, 'unknown', 160) || 'unknown';
      const identity = { scope: safeScope, ...identityFor(err) };
      const rawFingerprint = `${identity.scope}|${identity.code}|${identity.name}|${identity.message}`;
      const at = currentTime();
      const selected = recordFor(rawFingerprint, identity, at);
      const record = selected.record;
      record.count += 1;
      record.lastAt = at;
      total += 1;

      const first = record.count === 1;
      const due = first || record.count % rollup === 0;
      const fingerprintIntervalElapsed = at - record.lastLogAt >= logInterval;
      const globalIntervalElapsed = at - lastLogAt >= logInterval;
      const severity = safeProperty(details, 'severity') === 'error' ? 'error' : 'warn';
      const bypassRateLimit = safeProperty(details, 'bypassRateLimit') === true;
      if (
        loggingEnabled()
        && (bypassRateLimit || (due && fingerprintIntervalElapsed && globalIntervalElapsed))
      ) {
        const suffix = identity.code
          ? `${identity.code}, x${record.count}`
          : `x${record.count}`;
        const message = identity.message || identity.name || 'unknown error';
        const line = `[error-sink:${sinkName}] ${safeScope}: ${message} (${suffix})`;
        emit(line, first ? identity.stack : '', severity);
        record.lastLogAt = at;
        lastLogAt = at;
      }

      if (typeof onRecord === 'function') {
        try {
          onRecord({
            scope: safeScope,
            code: identity.code,
            message: identity.message,
            count: record.count,
            first,
            sessionId: safeProperty(details, 'sessionId'),
          });
        } catch { /* expected: error reporting must survive a throwing onRecord hook */ }
      }

      return { first, count: record.count, fingerprint: selected.fingerprint };
    } catch {
      return { first: false, count: 0, fingerprint: 'error-sink-failed' };
    }
  }

  function expected(scope) {
    try {
      const key = safeString(scope, 'unknown', 160) || 'unknown';
      let selectedKey = key;
      let count = expectedCounts.get(selectedKey);
      if (count != null) {
        expectedCounts.delete(selectedKey);
        count += 1;
      } else if (expectedCounts.size < capacity) {
        count = 1;
      } else {
        selectedKey = expectedOverflowKey;
        count = expectedCounts.get(selectedKey);
        if (count != null) {
          expectedCounts.delete(selectedKey);
          count += 1;
        } else {
          const oldestKey = expectedCounts.keys().next().value;
          count = (expectedCounts.get(oldestKey) || 0) + 1;
          expectedCounts.delete(oldestKey);
        }
      }
      expectedCounts.set(selectedKey, count);
      expectedTotal += 1;
      return count;
    } catch {
      return 0;
    }
  }

  function bestEffort(scope, fn, fallback) {
    try {
      return fn();
    } catch (error) {
      report(scope, error);
      return fallback;
    }
  }

  async function bestEffortAsync(scope, fn, fallback) {
    try {
      return await fn();
    } catch (error) {
      report(scope, error);
      return fallback;
    }
  }

  function tail(scope) {
    return (error) => {
      report(scope, error);
    };
  }

  function snapshot() {
    try {
      const top = [...fingerprints.values()]
        .sort((left, right) => right.count - left.count || right.lastAt - left.lastAt)
        .slice(0, 20)
        .map(record => ({
          scope: record.scope,
          code: record.code,
          count: record.count,
          lastAt: record.lastAt,
          sample: record.sample,
        }));
      const expectedRows = [...expectedCounts.entries()]
        .sort((left, right) => right[1] - left[1])
        .map(([scope, count]) => ({
          scope: scope === expectedOverflowKey ? 'overflow' : scope,
          count,
        }));
      const expected = expectedRows.slice(0, 20);
      if (expectedRows.length > expected.length) {
        const omitted = expectedRows.slice(expected.length)
          .reduce((sum, row) => sum + row.count, 0);
        const overflow = expected.find(row => row.scope === 'overflow');
        if (overflow) {
          overflow.count += omitted;
        } else {
          const displaced = expected.pop();
          expected.push({ scope: 'overflow', count: omitted + (displaced?.count || 0) });
        }
        expected.sort((left, right) => right.count - left.count);
      }
      return {
        total,
        unique: fingerprints.size,
        dropped,
        top,
        expectedTotal,
        expected,
      };
    } catch {
      return { total, unique: 0, dropped, top: [], expectedTotal, expected: [] };
    }
  }

  function reset() {
    try {
      fingerprints.clear();
      expectedCounts.clear();
      total = 0;
      expectedTotal = 0;
      dropped = 0;
      lastLogAt = -Infinity;
    } catch { /* expected: test-only reset must remain no-throw */ }
  }

  return {
    report,
    expected,
    bestEffort,
    bestEffortAsync,
    tail,
    snapshot,
    reset,
  };
}

module.exports = {
  createErrorSink,
  normalizeMessage,
  sanitizeTelemetryText,
};
