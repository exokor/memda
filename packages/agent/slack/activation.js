'use strict';

const SLACK_USER_MENTION_RE = /<@[A-Z0-9]+>/gi;
// Each brand spelling is written out in full (never as one partial-word pattern), so that
// renaming the product name reaches every spelling this module can match.
const MEMDA_AT_MENTION_RE = /@(?:memda)\b/i;
const MEMDA_AT_MENTION_GLOBAL_RE = /@(?:memda)\b\s*[:,;.!?]?\s*/gi;
const GREETING_ACTIVATION_RE = /^\s*(hi|hey|hello)\s*,?\s+(?:memda)\b\s*[:,;.!?]?\s*/i;
const GREETING_CLEAN_RE = /^\s*(hi|hey|hello)\s*,?\s+(?:memda)\b\s*[:,;.!?]?\s*([\s\S]*)$/i;

function normalizeMemdaAddress(text, opts = {}) {
  const value = String(text || '');
  if (!opts.allowSlackMentions) return value;
  return value.replace(SLACK_USER_MENTION_RE, '@memda');
}

function hasMemdaActivation(text, opts = {}) {
  const normalized = normalizeMemdaAddress(text, opts);
  return MEMDA_AT_MENTION_RE.test(normalized) || GREETING_ACTIVATION_RE.test(normalized);
}

function cleanMemdaAddressText(text, opts = {}) {
  const normalized = normalizeMemdaAddress(text, opts).trim();
  const greeting = normalized.match(GREETING_CLEAN_RE);
  if (greeting) {
    const rest = String(greeting[2] || '').trim();
    return rest || greeting[1].trim();
  }
  return normalized.replace(MEMDA_AT_MENTION_GLOBAL_RE, '').trim();
}

module.exports = {
  cleanMemdaAddressText,
  hasMemdaActivation,
  normalizeMemdaAddress,
};
