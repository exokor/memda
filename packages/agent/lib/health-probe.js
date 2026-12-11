'use strict';

// Optional health fields must not turn a cheap liveness probe into a 500.
function probeSafe(read, fallback = null) {
  try { return read(); } catch { return fallback; }
}

module.exports = { probeSafe };
