'use strict';

// Gmail RFC 2822 message composition (split out of tools/local-tools.js).
//
// A pure, dependency-free module: `local-tools.js` requires it and both the
// `mail_send` composer (`_buildGmailRaw`) and the reply composer
// (`_deriveGmailReplyEnvelope`, which stays in local-tools.js and calls the shared
// `_composeRfc2822Message` here) build their raw message from one place, so header
// sanitizing and RFC 2047 subject encoding are never duplicated.
//
// The leaf encoders (`_sanitizeMailHeaderValue`, `_encodeMimeHeader`, `_base64UrlEncode`)
// and the address-list parser (`_parseEmailAddressList`) live here too — they are used by
// the composer below AND by local-tools.js call sites that stayed behind, and keeping them
// here (rather than requiring local-tools.js) is what keeps this module free of a circular
// require. Function bodies are unchanged from their former home.

function _sanitizeMailHeaderValue(value) {
  return String(value || '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function _encodeMimeHeader(value) {
  const cleaned = _sanitizeMailHeaderValue(value);
  if (/^[\x20-\x7e]*$/.test(cleaned)) return cleaned;
  return `=?UTF-8?B?${Buffer.from(cleaned, 'utf8').toString('base64')}?=`;
}

function _base64UrlEncode(value) {
  return Buffer.from(String(value || ''), 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function _parseEmailAddressList(value) {
  const matches = String(value || '').match(/[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}/gi) || [];
  return [...new Set(matches.map(v => v.toLowerCase()))];
}

// Shared RFC 2822 composer. `_deriveGmailReplyEnvelope` (reply) and `_buildGmailRaw`
// (mail_send) both build their raw message here so header sanitizing and RFC 2047
// subject encoding stay in one place.
function _composeRfc2822Message({ from, to = [], cc = [], bcc = [], subject, extraHeaders = [], body = '' } = {}) {
  const lines = [];
  if (from) lines.push(`From: ${_sanitizeMailHeaderValue(from)}`);
  lines.push(`To: ${[...new Set(to)].join(', ')}`);
  if (cc.length) lines.push(`Cc: ${[...new Set(cc)].join(', ')}`);
  if (bcc.length) lines.push(`Bcc: ${[...new Set(bcc)].join(', ')}`);
  lines.push(`Subject: ${_encodeMimeHeader(subject)}`);
  for (const header of extraHeaders) lines.push(header);
  lines.push('MIME-Version: 1.0');
  lines.push('Content-Type: text/plain; charset=UTF-8');
  lines.push('Content-Transfer-Encoding: 8bit');
  lines.push('');
  lines.push(body);
  return lines.join('\r\n');
}

// mail_send: build the RFC 2822 message and its base64url `raw` payload,
// the same encoding `_deriveGmailReplyEnvelope.raw` uses.
//
// The recipient headers are the caller's address strings as given (display name and
// case preserved): "Bob Example <bob@example.test>" stays exactly that. `_parseEmailAddressList`
// is used only as a validator, so an input with no valid address is still refused.
function _splitAddressHeaderValue(value) {
  const text = Array.isArray(value) ? value.join(', ') : value;
  if (text === undefined || text === null || String(text).trim() === '') return [];
  const parts = [];
  let current = '';
  let inQuotes = false;
  let inAngle = false;
  for (const ch of String(text)) {
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === '<') inAngle = true;
    else if (ch === '>') inAngle = false;
    if (ch === ',' && !inQuotes && !inAngle) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts.map(part => part.trim()).filter(Boolean);
}

// Strip CR/LF (header injection) and RFC 2047-encode a non-ASCII display name while
// leaving the address itself intact.
function _formatAddressHeaderEntry(entry) {
  const clean = String(entry || '').replace(/[\r\n]+/g, ' ').trim();
  if (!clean) return '';
  const match = clean.match(/^(.*?)<([^>]*)>\s*$/);
  if (!match) return clean;
  const display = match[1].trim();
  const addr = match[2].trim();
  if (!display) return `<${addr}>`;
  return `${_encodeMimeHeader(display)} <${addr}>`;
}

function _buildGmailRaw({ from, to, cc, bcc, subject, body } = {}) {
  const headerList = (value) => {
    const entries = _splitAddressHeaderValue(value);
    for (const entry of entries) {
      if (!_parseEmailAddressList(entry).length) {
        throw new Error(`mail_send: "${entry}" is not a valid email address.`);
      }
    }
    return entries.map(_formatAddressHeaderEntry);
  };
  const rawMessage = _composeRfc2822Message({
    from,
    to: headerList(to),
    cc: headerList(cc),
    bcc: headerList(bcc),
    subject: subject || '',
    body: String(body || ''),
  });
  return { rawMessage, raw: _base64UrlEncode(rawMessage) };
}

module.exports = {
  _sanitizeMailHeaderValue,
  _encodeMimeHeader,
  _base64UrlEncode,
  _parseEmailAddressList,
  _composeRfc2822Message,
  _splitAddressHeaderValue,
  _formatAddressHeaderEntry,
  _buildGmailRaw,
};
