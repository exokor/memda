'use strict';

const MAX_ENTRIES = 20;

function safeText(value, fallback, maxLength) {
  try {
    return String(value == null ? fallback : value).slice(0, maxLength);
  } catch {
    return String(fallback || '').slice(0, maxLength);
  }
}

function normalizeClientErrorRollup(message) {
  const source = Array.isArray(message?.errors) ? message.errors : [];
  const rows = [];
  for (const value of source.slice(0, MAX_ENTRIES)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const rawKind = safeText(value.kind, 'runtime-error', 64).toLowerCase();
    const kind = /^[a-z0-9][a-z0-9-]{0,63}$/.test(rawKind) ? rawKind : 'runtime-error';
    rows.push({
      kind,
      name: safeText(value.name, 'Error', 80) || 'Error',
      message: safeText(value.message, '', 200),
      stackHead: safeText(value.stackHead, '', 200),
      count: Math.max(1, Math.min(1_000_000, Number(value.count) || 1)),
    });
  }
  return rows;
}

module.exports = {
  MAX_ENTRIES,
  normalizeClientErrorRollup,
};
