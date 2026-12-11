(function (root, factory) {
  var api = factory(root);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ClientErrors = api;
})(typeof self !== 'undefined' ? self : this, function (root) {
  'use strict';

  function safeString(value, fallback, maxLength) {
    var text;
    try {
      text = String(value == null ? fallback : value);
    } catch (_) {
      try {
        text = String(fallback == null ? '' : fallback);
      } catch (_) {
        text = '';
      }
    }
    return text.slice(0, maxLength);
  }

  function safeProperty(value, key) {
    try {
      return value == null ? undefined : value[key];
    } catch (_) {
      return undefined;
    }
  }

  function sanitizeTelemetryText(value, maxLength) {
    return safeString(value, '', Math.max(2048, maxLength * 2))
      .replace(/-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY|CERTIFICATE)-----[\s\S]*?-----END [A-Z0-9 ]*(?:PRIVATE KEY|CERTIFICATE)-----/gi, '<redacted>')
      .replace(/\b(authorization\s*:\s*)(?:basic|bearer|digest)\s+[^\r\n'"`]+/gi, '$1<redacted>')
      .replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)[^@/\s]+(@)/gi, '$1<redacted>$2')
      .replace(/\b([A-Za-z0-9_.-]*(?:token|secret|password|passwd|credential|api[_-]?key|private[_-]?key|client[_-]?secret)[A-Za-z0-9_.-]*\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi, '$1<redacted>')
      .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|sk-(?:proj-)?[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[A-Z0-9]{16}|ya29\.[A-Za-z0-9._-]{12,}|AIza[A-Za-z0-9_-]{20,})\b/g, '<redacted>')
      .replace(/([?&](?:x-amz-signature|x-amz-credential|x-goog-signature|signature|sig|access_token|token|api_key|key|secret|password)=)[^&#\s]+/gi, '$1<redacted>')
      .replace(/\/Users\/[^/\s]+/g, '/Users/<user>')
      .replace(/\/home\/[^/\s]+/g, '/home/<user>')
      // Keep the drive letter that actually
      // appeared (`D:\Users\…` stayed `C:\Users\…` before — a wrong path AND a missed redaction) and
      // redact the WHOLE profile segment. The segment stops at the next `\` (or end of line) and also
      // at the characters Windows forbids in a file name, so a profile with a space (`D:\Users\a b`)
      // is fully redacted while trailing prose is not swallowed.
      .replace(/([A-Za-z]:\\Users\\)[^\\/:*?"<>|\r\n]+/g, '$1<user>')
      .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '<email>')
      .slice(0, maxLength);
  }

  function normalizeMessage(value) {
    return sanitizeTelemetryText(value, 2048)
      .split(/\r?\n/, 1)[0]
      .replace(/\/Users\/<user>[^\s"'()<>]*/g, '<path>')
      .replace(/C:\\Users\\<user>[^\\\s"'()<>]*/g, '<path>')
      .replace(/(?:[A-Za-z]:[\\/]|\/)[^\s"'()<>]+/g, '<path>')
      .replace(/\d/g, '#')
      .slice(0, 120);
  }

  function runtimeGlobal() {
    if (typeof window !== 'undefined') return window;
    if (typeof globalThis !== 'undefined') return globalThis;
    return root || {};
  }

  function createClientErrorSink(runtime) {
    var target = runtime || root || {};
    var fingerprints = new Map();
    var expectedCounts = new Map();
    var expectedOverflowKey = {};
    var total = 0;
    var expectedTotal = 0;
    var dropped = 0;
    var capacity = 128;

    function runtimeValue(name) {
      try {
        if (target && target[name] != null) return target[name];
      } catch (_) { /* expected: hostile runtime globals must not break reporting */ }
      try {
        return runtimeGlobal()[name];
      } catch (_) {
        return undefined;
      }
    }

    function errorParts(error) {
      var rawMessage = safeProperty(error, 'message');
      var stack = sanitizeTelemetryText(safeProperty(error, 'stack'), 2000);
      return {
        name: safeString(safeProperty(error, 'name'), 'Error', 80) || 'Error',
        message: normalizeMessage(rawMessage === undefined ? error : rawMessage),
        stack: stack,
        stackHead: stack.split(/\r?\n/, 1)[0].slice(0, 200),
      };
    }

    function recordFor(fingerprint, identity) {
      var existing = fingerprints.get(fingerprint);
      if (existing) {
        fingerprints.delete(fingerprint);
        fingerprints.set(fingerprint, existing);
        return { fingerprint: fingerprint, record: existing };
      }
      if (fingerprints.size < capacity) {
        var record = {
          scope: identity.scope,
          count: 0,
          sample: identity.message,
          lastAt: Date.now(),
        };
        fingerprints.set(fingerprint, record);
        return { fingerprint: fingerprint, record: record };
      }

      var overflow = fingerprints.get('overflow');
      if (!overflow) {
        var oldestFingerprint = fingerprints.keys().next().value;
        var oldest = fingerprints.get(oldestFingerprint);
        fingerprints.delete(oldestFingerprint);
        overflow = {
          scope: 'overflow',
          count: oldest ? oldest.count : 0,
          sample: 'fingerprint capacity exceeded',
          lastAt: Date.now(),
        };
        dropped += oldest ? oldest.count : 0;
      } else {
        fingerprints.delete('overflow');
      }
      fingerprints.set('overflow', overflow);
      dropped += 1;
      return { fingerprint: 'overflow', record: overflow };
    }

    function report(scope, error, details) {
      try {
        var identity = errorParts(error);
        identity.scope = safeString(scope, 'unknown', 160) || 'unknown';
        var selected = recordFor(
          identity.scope + '|' + identity.name + '|' + identity.message,
          identity,
        );
        var record = selected.record;
        record.count += 1;
        record.lastAt = Date.now();
        total += 1;
        var first = record.count === 1;
        if (first || record.count % 50 === 0) {
          try {
            var logger = runtimeValue('console');
            if (logger && typeof logger.warn === 'function') {
              var line = '[client-error-sink] ' + identity.scope + ': '
                + (identity.message || identity.name) + ' (x' + record.count + ')';
              if (first && identity.stack) logger.warn(line, identity.stack);
              else logger.warn(line);
            }
          } catch (_) { /* expected: client error reporting must survive console failures */ }
        }

        try {
          var health = runtimeValue('ClientHealth');
          if (health && typeof health.recordError === 'function') {
            health.recordError(
              'client-error',
              identity.scope,
              identity.message,
              identity.stackHead,
              details,
            );
          }
        } catch (_) { /* expected: ClientHealth failures must not break the caller */ }
        return { first: first, count: record.count, fingerprint: selected.fingerprint };
      } catch (_) {
        return { first: false, count: 0, fingerprint: 'client-error-sink-failed' };
      }
    }

    function expected(scope) {
      try {
        var key = safeString(scope, 'unknown', 160) || 'unknown';
        var selectedKey = key;
        var count = expectedCounts.get(selectedKey);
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
            var oldestKey = expectedCounts.keys().next().value;
            count = (expectedCounts.get(oldestKey) || 0) + 1;
            expectedCounts.delete(oldestKey);
          }
        }
        expectedCounts.set(selectedKey, count);
        expectedTotal += 1;
        return count;
      } catch (_) {
        return 0;
      }
    }

    function safeRender(name, fn) {
      try {
        var result = fn();
        if (result && typeof result.then === 'function') {
          return result.catch(function (error) {
            report('render:' + safeString(name, 'unknown', 120), error);
            return undefined;
          });
        }
        return result;
      } catch (error) {
        report('render:' + safeString(name, 'unknown', 120), error);
        return undefined;
      }
    }

    async function fetchJsonChecked(url, options) {
      var source = options && typeof options === 'object' ? options : {};
      var label = safeString(safeProperty(source, 'label'), url, 120);
      var fetchOptions = {};
      try {
        Object.keys(source).forEach(function (key) {
          if (key !== 'label') fetchOptions[key] = source[key];
        });
      } catch (_) { /* expected: hostile fetch options degrade to an empty options object */ }
      var scope = 'fetch:' + (label || safeString(url, 'unknown', 120));
      try {
        var fetchImpl = runtimeValue('fetch');
        if (typeof fetchImpl !== 'function') throw new Error('fetch unavailable');
        var response = await fetchImpl.call(runtimeGlobal(), url, fetchOptions);
        var status = Number(safeProperty(response, 'status')) || 0;
        var ok = safeProperty(response, 'ok') === true;
        var httpError = ok ? null : 'HTTP ' + status;
        if (!ok) report(scope, new Error(httpError));

        var data = null;
        if (status !== 204) {
          try {
            var readJson = safeProperty(response, 'json');
            if (typeof readJson === 'function') data = await readJson.call(response);
          } catch (error) {
            if (ok) report(scope + ':json', error);
            if (ok) {
              return {
                ok: false,
                status: status,
                data: null,
                error: normalizeMessage(safeProperty(error, 'message') || error),
              };
            }
          }
        }
        return { ok: ok, status: status, data: data, error: httpError };
      } catch (error) {
        report(scope, error);
        return {
          ok: false,
          status: 0,
          data: null,
          error: normalizeMessage(safeProperty(error, 'message') || error),
        };
      }
    }

    function tail(scope) {
      return function (error) {
        report(scope, error);
      };
    }

    function snapshot() {
      try {
        var expectedRows = Array.from(expectedCounts.entries())
          .sort(function (left, right) { return right[1] - left[1]; })
          .map(function (entry) {
            return {
              scope: entry[0] === expectedOverflowKey ? 'overflow' : entry[0],
              count: entry[1],
            };
          });
        var expected = expectedRows.slice(0, 20);
        if (expectedRows.length > expected.length) {
          var omitted = expectedRows.slice(expected.length)
            .reduce(function (sum, row) { return sum + row.count; }, 0);
          var overflow = expected.find(function (row) { return row.scope === 'overflow'; });
          if (overflow) {
            overflow.count += omitted;
          } else {
            var displaced = expected.pop();
            expected.push({ scope: 'overflow', count: omitted + (displaced ? displaced.count : 0) });
          }
          expected.sort(function (left, right) { return right.count - left.count; });
        }
        return {
          total: total,
          unique: fingerprints.size,
          dropped: dropped,
          expectedTotal: expectedTotal,
          top: Array.from(fingerprints.values())
            .sort(function (left, right) { return right.count - left.count; })
            .slice(0, 20)
            .map(function (record) {
              return {
                scope: record.scope,
                count: record.count,
                lastAt: record.lastAt,
                sample: record.sample,
              };
            }),
          expected: expected,
        };
      } catch (_) {
        return {
          total: total,
          unique: 0,
          dropped: dropped,
          top: [],
          expectedTotal: expectedTotal,
          expected: [],
        };
      }
    }

    return {
      report: report,
      expected: expected,
      safeRender: safeRender,
      fetchJsonChecked: fetchJsonChecked,
      tail: tail,
      snapshot: snapshot,
    };
  }

  var api = createClientErrorSink(root);
  api.createClientErrorSink = createClientErrorSink;
  api.normalizeMessage = normalizeMessage;
  api.sanitizeTelemetryText = sanitizeTelemetryText;
  return api;
});
