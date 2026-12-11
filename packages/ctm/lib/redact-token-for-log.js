'use strict';

// the boot banner goes to ctm.log, which is
// not a secret store, so it may name a credential but never print it. Six characters are enough to
// tell two tokens apart when comparing machines; the full value stays in the config file.
const REDACTED_PREFIX_CHARS = 6;

function redactTokenForLog(token) {
  const value = typeof token === 'string' ? token : '';
  if (!value) return '(unset)';
  return `${value.slice(0, REDACTED_PREFIX_CHARS)}…`;
}

module.exports = { redactTokenForLog, REDACTED_PREFIX_CHARS };
