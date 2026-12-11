'use strict';

function normalizeSessionTitle(value, maxLen = 120) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function _recordType(entry) {
  return String(entry?.type || '').trim().toLowerCase();
}

function _field(entry, names) {
  for (const name of names) {
    const value = entry?.[name];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
}

function extractTitleSignalFromRecord(entry) {
  if (!entry || typeof entry !== 'object') return {};
  const type = _recordType(entry);

  // Legacy: local Claude transcripts do not carry a `summary` record —
  // Claude 2.1.270 writes `ai-title` instead. Kept for older transcripts that predate that
  // change; never appears in a Codex rollout either (see the `ai-title`/`custom-title` note
  // below).
  if (type === 'summary') {
    const title = normalizeSessionTitle(_field(entry, ['summary']));
    return title ? { providerTitle: title, titleSource: 'provider_title', sourceRecord: 'summary' } : {};
  }

  if (type === 'ai-title') {
    const title = normalizeSessionTitle(_field(entry, ['aiTitle', 'ai_title', 'title']));
    return title ? { providerTitle: title, titleSource: 'provider_title', sourceRecord: 'ai-title' } : {};
  }

  // `ai-title` and `custom-title` are Claude-transcript record types; neither appears in a
  // Codex rollout. NOTE:
  // despite the `userTitle`/`titleSource:'user'` field names here — kept
  // for this function's existing shape — a `custom-title` record is the CODING AGENT's own name
  // for the session, not a CTM user rename. CTM user renames never touch provider state
  // (Global Constraints), so `titleSource:'user'` from THIS function must never be persisted as
  // CTM's `user_renamed=1` tier; callers (server.js parseSessionFile, lib/recent-session-scan.js)
  // map it to the 'provider_title' tier (reason 'provider_custom_title') before it reaches the DB.
  if (type === 'custom-title') {
    const title = normalizeSessionTitle(_field(entry, ['customTitle', 'custom_title', 'title']));
    return title ? { userTitle: title, titleSource: 'user', sourceRecord: 'custom-title' } : {};
  }

  return {};
}

function providerTitleMeta(provider, reason = 'provider_native_title') {
  return {
    source: 'provider_title',
    status: 'imported',
    reason,
    provider: String(provider || '').trim(),
  };
}

module.exports = {
  extractTitleSignalFromRecord,
  normalizeSessionTitle,
  providerTitleMeta,
};
