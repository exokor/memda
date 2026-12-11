'use strict';

// CTM-local copy of Memda's projectSlug (packages/agent/session-files.js). CTM's server
// must NOT import Memda internals — the two stay decoupled and coordinate via
// data, not code (enforced by tests/memda-client-boundary.test.js). This MUST
// stay byte-identical to Memda's projectSlug/safeSegment so a cwd maps to the
// same on-disk session-file directory slug on both sides.

const path = require('path');

function safeSegment(value, fallback = 'session', maxLength = 240) {
  const raw = String(value || fallback);
  const cleaned = raw
    .replace(/[\\/]/g, '_')
    .replace(/[^A-Za-z0-9._:-]/g, '_')
    .replace(/:+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, maxLength);
  return cleaned || fallback;
}

function projectSlug(cwd) {
  const resolved = path.resolve(cwd || process.cwd());
  const normalized = resolved.replace(/\\/g, '/');
  const slug = normalized
    .replace(/\//g, '-')
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/-+/g, '-');
  return safeSegment(slug || 'unknown-project', 'unknown-project', 240);
}

module.exports = { projectSlug, safeSegment };
