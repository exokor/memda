'use strict';

const DEFAULT_REPLACEMENT = '[REDACTED]';
const SECRET_NAME = '(?:password|passwd|secret|token|credential|auth[_-]?token|api[_-]?key|private[_-]?key|client[_-]?secret)';
const SECRET_FLAG_RE = new RegExp(`^--?${SECRET_NAME}(?:=|$)`, 'i');
const SECRET_SIGNAL_RE = /password|passwd|secret|token|credential|api[_-]?key|private[_-]?key|client[_-]?secret|authorization|(?:set-)?cookie|-----BEGIN|gh[pousr]_|github_pat_|sk-|xox[baprs]-|AKIA|ya29\.|AIza|x-amz-|x-goog-/i;
const NAMED_ASSIGNMENT_RE = new RegExp(`((?:["']?${SECRET_NAME}["']?)\\s*[:=]\\s*)(?:\\[REDACTED\\]|"[^"]*"|'[^']*'|[^\\s'";,}\\]]+)`, 'gi');
const SECRET_FLAG_VALUE_RE = new RegExp(`((?:^|\\s)--?${SECRET_NAME}\\s*(?:=\\s*|\\s+))(?:\\[REDACTED\\]|"[^"]*"|'[^']*'|[^\\s'";,}\\]]+)`, 'gi');
const POSITIONAL_SECRET_RE = new RegExp(`(["']--?${SECRET_NAME}["']\\s*,\\s*)["'][^"']*["']`, 'gi');
const COOKIE_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+/;

function replaceUnlessRedacted(match, prefix, replacement) {
  return match.includes(replacement) ? match : `${prefix}${replacement}`;
}

function skipHorizontalSpace(text, index) {
  let cursor = index;
  while (text[cursor] === ' ' || text[cursor] === '\t') cursor += 1;
  return cursor;
}

function cookieValueEnd(text, index) {
  let cursor = skipHorizontalSpace(text, index);
  if (text[cursor] === '"') {
    cursor += 1;
    while (cursor < text.length && text[cursor] !== '\r' && text[cursor] !== '\n') {
      if (text[cursor] === '\\' && cursor + 1 < text.length) {
        cursor += 2;
        continue;
      }
      if (text[cursor] === '"') return cursor + 1;
      cursor += 1;
    }
    return cursor;
  }
  while (cursor < text.length && !/[\s;,'"]/.test(text[cursor])) cursor += 1;
  return cursor;
}

function redactCookieHeaders(value, replacement) {
  const text = String(value || '');
  const headerRe = /\b(?:cookie|set-cookie)\s*:\s*/gi;
  let output = '';
  let copiedThrough = 0;
  let match;
  while ((match = headerRe.exec(text)) !== null) {
    let cursor = match.index + match[0].length;
    const firstName = COOKIE_TOKEN_RE.exec(text.slice(cursor));
    if (!firstName) continue;
    cursor += firstName[0].length;
    cursor = skipHorizontalSpace(text, cursor);
    if (text[cursor] !== '=') continue;
    cursor = cookieValueEnd(text, cursor + 1);
    let redactionEnd = cursor;
    while (cursor < text.length) {
      let segment = skipHorizontalSpace(text, cursor);
      if (text[segment] !== ';') break;
      segment = skipHorizontalSpace(text, segment + 1);
      const segmentName = COOKIE_TOKEN_RE.exec(text.slice(segment));
      if (!segmentName) break;
      segment += segmentName[0].length;
      segment = skipHorizontalSpace(text, segment);
      if (text[segment] === '=') segment = cookieValueEnd(text, segment + 1);
      cursor = segment;
      redactionEnd = segment;
    }
    output += text.slice(copiedThrough, match.index);
    output += `${match[0]}${replacement}`;
    copiedThrough = redactionEnd;
    headerRe.lastIndex = redactionEnd;
  }
  return `${output}${text.slice(copiedThrough)}`;
}

function redactSecretText(value, replacement = DEFAULT_REPLACEMENT) {
  const text = String(value == null ? '' : value);
  if (!SECRET_SIGNAL_RE.test(text)) return text;
  const redacted = text
    .replace(/-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY|CERTIFICATE)-----[\s\S]*?-----END [A-Z0-9 ]*(?:PRIVATE KEY|CERTIFICATE)-----/gi, replacement)
    .replace(/\b(authorization\s*:\s*)(?:basic|bearer|digest)\s+[^\r\n'"`]+/gi, `$1${replacement}`)
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)[^@/\s]+(@)/gi, `$1${replacement}$2`)
    // Quoted JSON/YAML keys and ordinary KEY=value assignments.
    .replace(NAMED_ASSIGNMENT_RE, (match, prefix) => replaceUnlessRedacted(match, prefix, replacement))
    // Environment variables such as CUSTOM_CREDENTIAL and SERVICE_AUTH_TOKEN.
    .replace(/\b([A-Z][A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_KEY|PRIVATE_KEY|CLIENT_SECRET)[A-Z0-9_]*\s*=\s*)(?:\[REDACTED\]|"[^"]*"|'[^']*'|[^\s'";,}]+|$)/g, (match, prefix) => replaceUnlessRedacted(match, prefix, replacement))
    // Shell flags with either --token=value or --token value spelling.
    .replace(SECRET_FLAG_VALUE_RE, (match, prefix) => replaceUnlessRedacted(match, prefix, replacement))
    // Stringified argv arrays: ["--token", "value"] / ['--token','value'].
    .replace(POSITIONAL_SECRET_RE, (match, prefix) => match.includes(replacement) ? match : `${prefix}"${replacement}"`)
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:proj-)?[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[A-Z0-9]{16}|ya29\.[A-Za-z0-9._-]{12,}|AIza[A-Za-z0-9_-]{20,})\b/g, replacement)
    .replace(/([?&](?:x-amz-signature|x-amz-credential|x-goog-signature|signature|sig|access_token|token|api_key|key|secret|password)=)[^&#\s]+/gi, `$1${replacement}`);
  return redactCookieHeaders(redacted, replacement);
}

function isSecretFlag(value) {
  return SECRET_FLAG_RE.test(String(value || '').trim());
}

function redactPositionalSecretArray(values, sanitize = (value) => value, replacement = DEFAULT_REPLACEMENT) {
  const output = [];
  let redactNext = false;
  for (const value of Array.isArray(values) ? values : []) {
    if (redactNext) {
      output.push(replacement);
      redactNext = false;
      continue;
    }
    const safe = sanitize(value);
    output.push(safe);
    const text = typeof value === 'string' ? value.trim() : '';
    if (isSecretFlag(text) && !text.includes('=')) redactNext = true;
  }
  return output;
}

module.exports = {
  DEFAULT_REPLACEMENT,
  isSecretFlag,
  redactPositionalSecretArray,
  redactSecretText,
};
