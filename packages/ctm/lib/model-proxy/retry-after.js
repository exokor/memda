'use strict';

// RFC 9110 section 10.2.3: Retry-After = HTTP-date / delay-seconds.
// Returns integer ms >= 0, or null when absent / unparseable. Arrays take the first element.
function parseRetryAfterMs(headerValue, now = Date.now()) {
  try {
    let value = Array.isArray(headerValue) ? headerValue[0] : headerValue;
    if (typeof value !== 'string') return null;
    value = value.trim();
    if (!value) return null;
    if (/^\d+$/.test(value)) {
      const seconds = Number(value);
      return Number.isSafeInteger(seconds * 1000) ? seconds * 1000 : null;
    }
    if (/^-/.test(value)) return null;
    const parsed = Date.parse(value);
    if (!Number.isFinite(parsed)) return null;
    return Math.max(0, Math.floor(parsed - now));
  } catch (_err) { /* expected: Retry-After is advisory; any malformed value reads as absent */
    return null;
  }
}

module.exports = { parseRetryAfterMs };
