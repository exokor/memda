'use strict';

// What a provider sign-in CLI PRINTS on its own PTY is the truth for the
// card's link and code. `claude auth login` prints its manual authorize URL (the automatic
// one carries a loopback `redirect_uri` and is useless to a remote browser); `codex login
// --device-auth` prints a device URL plus a one-time code and never calls a browser.
//
// Pure by contract: no fs, no timers, no process.env -- the rolling window is the only
// state, so a URL split across PTY chunks still matches once both halves are in it.
//
// A loopback URL (`localhost` / `127.0.0.1` / `::1`, as the URL's own host or as its
// `redirect_uri` host) is NEVER a verification URL; it contributes the callback port
// only, which the card uses to explain why the automatic link cannot sign a remote user in.

const { stripAnsi } = require('./login-tripwire');

const CAPTURE_WINDOW_CHARS = 8192;
const AUTHORIZE_URL_RE = /https:\/\/[^\s"'<>]+\/oauth\/authorize\?[^\s"'<>]+/g; // host-agnostic on purpose
const DEVICE_URL_RE = /https:\/\/[^\s"'<>]+\/codex\/device\b[^\s"'<>]*/;
// The code must be followed by whitespace (Codex prints a newline after it): a PTY chunk that
// ends inside the code (`A12B-C`) must not yield its first group as a complete code.
const DEVICE_CODE_LINE_RE = /Enter this one-time code[^\n]*\n\s*([A-Z0-9]{4,}(?:-[A-Z0-9]{4,})*)(?=\s)/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const CAPTURE_FIELDS = Object.freeze(['verificationUrl', 'state', 'userCode', 'callbackPort', 'codeEntry']);

function _urlOf(value) {
  try {
    return new URL(String(value));
  } catch {
    /* expected: a relative or truncated string is not a URL */
    return null;
  }
}

// `new URL('[::1]')` keeps the brackets in hostname; the set carries both spellings, and the
// comparison is case-insensitive (hostnames are).
function _hostOf(parsed) {
  return String(parsed.hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
}

function _isLoopbackHost(parsed) {
  return parsed ? LOOPBACK_HOSTS.has(_hostOf(parsed)) : false;
}

function isLoopbackUrl(value) {
  const parsed = _urlOf(value);
  if (!parsed) return false;
  if (_isLoopbackHost(parsed)) return true;
  const redirect = parsed.searchParams.get('redirect_uri');
  return redirect ? _isLoopbackHost(_urlOf(redirect)) : false;
}

function loopbackPortOf(value) {
  const parsed = _urlOf(value);
  if (!parsed) return null;
  const redirect = parsed.searchParams.get('redirect_uri');
  const redirectParsed = redirect ? _urlOf(redirect) : null;
  if (_isLoopbackHost(redirectParsed) && redirectParsed.port) return Number(redirectParsed.port);
  if (_isLoopbackHost(parsed) && parsed.port) return Number(parsed.port);
  return null;
}

function _stateParamOf(value) {
  const parsed = _urlOf(value);
  return parsed ? (parsed.searchParams.get('state') || '') : '';
}

// A match that runs to the very end of what we have may be truncated by the chunk boundary
// (a PTY chunk is arbitrary bytes, and stripAnsi cannot know an OSC hyperlink finished).
// feed() re-parses the window on every chunk, so waiting one chunk for the rest loses
// nothing -- and it keeps a half-received URL from being frozen as the card's link.
function _isCompleteMatch(match, source) {
  return match.index + match[0].length < source.length;
}

// text is ALREADY stripped (use stripAnsi first). providerId only decides precedence when
// both shapes appear: claude -> the authorize URL wins, codex -> the device URL wins.
function parseLoginOutput(text, providerId) {
  const source = String(text == null ? '' : text);
  const provider = String(providerId == null ? '' : providerId).trim().toLowerCase();
  const result = { verificationUrl: '', state: '', userCode: '', callbackPort: null, codeEntry: '' };

  let authorizeUrl = '';
  for (const match of source.matchAll(AUTHORIZE_URL_RE)) {
    if (!_isCompleteMatch(match, source)) continue;
    const url = match[0];
    // The automatic URL the CLI hands to BROWSER is loopback-redirected: port evidence only.
    if (isLoopbackUrl(url)) {
      if (result.callbackPort === null) result.callbackPort = loopbackPortOf(url);
      continue;
    }
    if (!authorizeUrl) authorizeUrl = url;
  }

  const deviceMatch = DEVICE_URL_RE.exec(source);
  const deviceUrl = deviceMatch && _isCompleteMatch(deviceMatch, source) ? deviceMatch[0] : '';
  const codeMatch = DEVICE_CODE_LINE_RE.exec(source);
  const userCode = codeMatch ? codeMatch[1] : '';

  const chosen = provider === 'codex' ? (deviceUrl || authorizeUrl) : (authorizeUrl || deviceUrl);
  result.verificationUrl = chosen;
  result.state = chosen ? _stateParamOf(chosen) : '';
  result.codeEntry = !chosen ? '' : (chosen === authorizeUrl ? 'paste' : 'browser');
  result.userCode = userCode;
  return result;
}

/**
 * createLoginCapture({ providerId, seed, onUpdate }) -> { feed(chunk), snapshot() }
 * feed() appends to the rolling window and re-parses it; every field that changes
 * from ''/null to a value is FROZEN (a later, different value never overwrites it) and the
 * whole set of fields changed by this feed() is passed to onUpdate() exactly once.
 * `seed` (the session's `_textTail`) is fed synchronously at creation, closing the
 * attach-after-first-bytes race.
 *
 * The window keeps RAW bytes and is stripped at parse time, not per chunk: a PTY chunk is
 * arbitrary bytes, so an OSC-8 hyperlink (which the CLI wraps its URL in) can be split
 * across two chunks -- stripping the halves separately would eat the `ESC ]` but leave
 * `8;;` glued in front of the payload and the payload glued to the following text, and the
 * card would get `…&state=<43>If`. Stripping the reassembled window removes the whole
 * sequence, payload included (proved by the chunk-split test).
 */
function createLoginCapture({ providerId, seed = '', onUpdate } = {}) {
  let window = '';
  const frozen = { verificationUrl: '', state: '', userCode: '', callbackPort: null, codeEntry: '' };
  const notify = typeof onUpdate === 'function' ? onUpdate : null;

  const feed = (chunk) => {
    window = `${window}${String(chunk == null ? '' : chunk)}`.slice(-CAPTURE_WINDOW_CHARS);
    const parsed = parseLoginOutput(stripAnsi(window), providerId);
    const changed = {};
    for (const field of CAPTURE_FIELDS) {
      if (frozen[field] !== '' && frozen[field] !== null) continue; // frozen once set
      const next = parsed[field];
      if (next === '' || next === null || next === undefined) continue;
      frozen[field] = next;
      changed[field] = next;
    }
    if (notify && Object.keys(changed).length) notify(changed);
  };

  if (seed) feed(seed);
  return { feed, snapshot: () => ({ ...frozen }) };
}

module.exports = {
  CAPTURE_WINDOW_CHARS,
  isLoopbackUrl,
  loopbackPortOf,
  parseLoginOutput,
  createLoginCapture,
};
