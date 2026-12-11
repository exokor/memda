'use strict';

// Port of codex-rs/tui/src/markdown_render/local_links.rs (plus the `#L..` fragment helper at
// codex-rs/utils/string/src/lib.rs:73-104).
//
// Codex keeps a local link's label and ALSO shows its target, shortening an absolute destination
// relative to the session working directory when that path lies strictly underneath it. A local
// link therefore draws as `label (target)`, or as `target` alone when the label is blank. Rows CTM
// paints must equal the rows the live Codex screen paints, so this is a display rule, not a
// filesystem lookup: it never resolves files, symlinks or the frontend home, and it never collapses
// `.` / `..`.
//
// Names follow the Rust 1:1 in camelCase. `renderLocalLinkTarget` returns null only for a `file://`
// URL that does not parse into a local path; plain path-like input always yields a target.

/** Path-like destinations: `file://`, absolute, `~/`, `./`, `../`, `\\`, or `X:/` / `X:\`. */
function isLocalPathLikeLink(destUrl) {
  const value = String(destUrl == null ? '' : destUrl);
  return value.startsWith('file://') || value.startsWith('/') || value.startsWith('~/')
    || value.startsWith('./') || value.startsWith('../') || value.startsWith('\\\\')
    || /^[A-Za-z]:[\\/]/.test(value);
}

/** Trailing `:line`, `:line:col` or `:a-b` run (an en dash is accepted, as in Codex's regex). */
const COLON_LOCATION_SUFFIX_RE = /:\d+(?::\d+)?(?:[-\u2013]\d+(?::\d+)?)?$/;
/** `L12`, `L12C3`, `L12-L14`, `L12C3-L14C9` — a markdown `#L..` location fragment. */
const HASH_LOCATION_SUFFIX_RE = /^L\d+(?:C\d+)?(?:-L\d+(?:C\d+)?)?$/;
const HEX_PAIR_RE = /^[0-9A-Fa-f]{2}$/;

/**
 * A local link's display target, or null when a `file://` URL does not parse into a local path.
 * The path is normalized and shortened relative to `cwd` when it lies strictly under it; the
 * location suffix (`#L..` normalised to `:line[:col]`) is appended back.
 */
function renderLocalLinkTarget(destUrl, cwd) {
  const parsed = parseLocalLinkTarget(destUrl);
  if (!parsed) return null;
  let rendered = displayLocalLinkPath(parsed[0], cwd);
  if (parsed[1] != null) rendered += parsed[1];
  return rendered;
}

/** Split a local-link destination into `[normalizedPathText, locationSuffixOrNull]`, or null. */
function parseLocalLinkTarget(destUrl) {
  const dest = String(destUrl == null ? '' : destUrl);
  if (dest.startsWith('file://')) {
    let url;
    try { url = new URL(dest); } catch { return null; } // an unparseable file:// URL has no target
    // `PathUri::parse(&url[..Position::AfterPath])`: the query and fragment are not part of the path.
    const pathText = pathUriNativePath(`${url.protocol}//${url.host}${url.pathname}`);
    if (pathText == null) return null;
    const fragment = url.hash === '' ? null : url.hash.slice(1);
    const locationSuffix = fragment == null ? null : normalizeHashLocationSuffixFragment(fragment);
    return [normalizeLocalLinkPathText(pathText), locationSuffix];
  }

  let pathText = dest;
  let locationSuffix = null;
  // Prefer `#L..` when both forms are present so `path#L10` is not misread as a path ending in `:10`.
  const hash = dest.lastIndexOf('#');
  if (hash >= 0) {
    const normalized = normalizeHashLocationSuffixFragment(dest.slice(hash + 1));
    if (normalized != null) { pathText = dest.slice(0, hash); locationSuffix = normalized; }
  }
  if (locationSuffix == null) {
    const suffix = extractColonLocationSuffix(pathText);
    if (suffix != null) { pathText = pathText.slice(0, pathText.length - suffix.length); locationSuffix = suffix; }
  }
  return [normalizeLocalLinkPathText(urlDecode(pathText)), locationSuffix];
}

/** `#L12`-style fragment -> `:12[:3][-14[:9]]`, or null when the fragment is not a location. */
function normalizeHashLocationSuffixFragment(fragment) {
  const text = String(fragment == null ? '' : fragment);
  return HASH_LOCATION_SUFFIX_RE.test(text) ? normalizeMarkdownHashLocationSuffix(`#${text}`) : null;
}

/** `codex_utils_string::normalize_markdown_hash_location_suffix` (`#L74C3-L76C9` -> `:74:3-76:9`). */
function normalizeMarkdownHashLocationSuffix(suffix) {
  const text = String(suffix == null ? '' : suffix);
  if (!text.startsWith('#')) return null;
  const fragment = text.slice(1);
  const dash = fragment.indexOf('-');
  const start = parseMarkdownHashLocationPoint(dash < 0 ? fragment : fragment.slice(0, dash));
  if (!start) return null;
  let normalized = `:${start.line}`;
  if (start.column != null) normalized += `:${start.column}`;
  if (dash >= 0) {
    const end = parseMarkdownHashLocationPoint(fragment.slice(dash + 1));
    if (!end) return null;
    normalized += `-${end.line}`;
    if (end.column != null) normalized += `:${end.column}`;
  }
  return normalized;
}

function parseMarkdownHashLocationPoint(point) {
  const text = String(point == null ? '' : point);
  if (!text.startsWith('L')) return null;
  const rest = text.slice(1);
  const column = rest.indexOf('C');
  return column < 0 ? { line: rest, column: null } : { line: rest.slice(0, column), column: rest.slice(column + 1) };
}

/** A trailing `:line[:col][-line[:col]]` run at the very end of a plain path-like string. */
function extractColonLocationSuffix(pathText) {
  const matched = COLON_LOCATION_SUFFIX_RE.exec(String(pathText == null ? '' : pathText));
  return matched ? matched[0] : null;
}

/**
 * Local-path display normalisation: forward slashes everywhere, and UNC-style `\\server\share`
 * rewritten to `//server/share` so the prefix checks below see one stable spelling.
 */
function normalizeLocalLinkPathText(pathText) {
  const text = String(pathText == null ? '' : pathText);
  if (text.startsWith('\\\\')) return `//${text.slice(2).replace(/\\/g, '/').replace(/^\/+/, '')}`;
  return text.replace(/\\/g, '/');
}

function isAbsoluteLocalLinkPath(pathText) {
  const text = String(pathText == null ? '' : pathText);
  return text.startsWith('/') || text.startsWith('//') || /^[A-Za-z]:\//.test(text);
}

/** Trim trailing separators without destroying root semantics (`/`, `//`, `C:/` stay intact). */
function trimTrailingLocalPathSeparator(pathText) {
  const text = String(pathText == null ? '' : pathText);
  if (text === '/' || text === '//' || /^[A-Za-z]:\/$/.test(text)) return text;
  return text.replace(/\/+$/, '');
}

/** The part of `pathText` strictly under `cwdText`, without a leading slash; null when it is not. */
function stripLocalPathPrefix(pathText, cwdText) {
  const path = trimTrailingLocalPathSeparator(pathText);
  const cwd = trimTrailingLocalPathSeparator(cwdText);
  if (path === cwd) return null; // the path IS the cwd: keep it whole rather than render an empty target
  if (cwd === '/' || cwd === '//') return path.startsWith('/') ? path.slice(1) : null;
  if (!path.startsWith(cwd)) return null;
  const rest = path.slice(cwd.length);
  return rest.startsWith('/') ? rest.slice(1) : null;
}

/** Relative paths (including `~/...`) stay relative; absolute paths prefer the cwd-relative form. */
function displayLocalLinkPath(pathText, cwd) {
  const path = normalizeLocalLinkPathText(pathText);
  if (!isAbsoluteLocalLinkPath(path)) return path;
  if (typeof cwd === 'string') {
    const stripped = stripLocalPathPrefix(path, normalizeLocalLinkPathText(cwd));
    if (stripped != null) return stripped;
  }
  return path;
}

// --- PathUri (codex-rs/utils/path-uri): only what a `file://` link destination needs ---

/** The native path a `file:` URI names, or null when it is not a usable local path URI. */
function pathUriNativePath(uri) {
  let url;
  try { url = new URL(uri); } catch { return null; }
  if (url.protocol !== 'file:') return null;
  if (url.username !== '' || url.password !== '' || url.port !== '') return null;
  // A decoded NUL cannot be a native path (Codex rejects it the same way).
  if (decodeBinaryUtf8(url.pathname).includes('\u0000')) return null;
  const host = url.hostname === 'localhost' ? '' : url.hostname; // a localhost authority is dropped
  const pathname = host === '' ? withNormalizedWindowsDriveLetter(url.pathname) : url.pathname;
  const segments = pathSegments(pathname);
  const rendered = inferPathConvention(host, segments) === 'windows'
    ? renderWindowsPath(host, segments) : renderPosixPath(host, segments);
  return rendered == null ? `file://${host}${pathname}` : rendered; // fallback: the canonical URI text
}

function pathSegments(pathname) {
  const path = String(pathname);
  return path.startsWith('/') ? path.slice(1).split('/') : path.split('/');
}

/** Uppercase a leading `c:` drive segment so later comparison is stable across spellings. */
function withNormalizedWindowsDriveLetter(pathname) {
  const matched = /^(\/*)([^/]*)([\s\S]*)$/.exec(String(pathname));
  if (!matched) return pathname;
  const [, slashes, drive, rest] = matched;
  if (!isWindowsDriveUriSegment(drive) || !/^[a-z]/.test(drive)) return pathname;
  return `${slashes}${drive[0].toUpperCase()}${drive.slice(1)}${rest}`;
}

function isWindowsDriveUriSegment(segment) {
  const text = String(segment == null ? '' : segment);
  return /^[A-Za-z]:$/.test(text) || /^[A-Za-z]%3[Aa]$/.test(text);
}

/** An authority means Windows (UNC); otherwise a leading drive segment does, else POSIX. */
function inferPathConvention(host, segments) {
  if (host !== '') return 'windows';
  const first = segments.find((segment) => segment !== '');
  return first != null && isWindowsDriveUriSegment(first) ? 'windows' : 'posix';
}

function renderPosixPath(host, segments) {
  if (host !== '') return null; // a UNC authority cannot be spelled as a POSIX path
  return segments.map((segment) => `/${decodeNativeSegment(segment)}`).join('');
}

function renderWindowsPath(host, segments) {
  let rendered;
  let rest;
  if (host !== '') {
    // `file://server/share/file` -> `\\server\share\file`; the share name must be present.
    if (!segments.length) return null;
    const share = decodeNativeSegment(segments[0]);
    if (share === '') return null;
    rendered = `\\\\${host}\\${share}`;
    rest = segments.slice(1);
  } else {
    // Without an authority Windows needs a drive root: `file:///C:/src` -> `C:\src`.
    if (!segments.length) return null;
    const drive = decodeNativeSegment(segments[0]);
    if (!/^[A-Za-z]:$/.test(drive)) return null;
    rendered = drive;
    rest = segments.slice(1);
  }
  for (const segment of rest) rendered += `\\${decodeNativeSegment(segment)}`;
  // `file:///C:` and `file:///C:/` both name the drive root, never the drive-relative `C:`.
  return /^[A-Za-z]:$/.test(rendered) ? `${rendered}\\` : rendered;
}

/** `urlencoding::decode_binary` + lossy UTF-8: a URI path segment as native path text. */
function decodeNativeSegment(segment) {
  return decodeBinaryUtf8(segment);
}

/** `urlencoding::decode`: percent-decoding that fails (and keeps the input) on invalid UTF-8. */
function urlDecode(text) {
  const decoded = decodeBinaryUtf8(text, true);
  return decoded == null ? String(text) : decoded;
}

function decodeBinaryUtf8(text, strict = false) {
  const bytes = [];
  const value = String(text == null ? '' : text);
  for (let index = 0; index < value.length; index += 1) {
    const pair = value[index] === '%' ? value.slice(index + 1, index + 3) : '';
    if (HEX_PAIR_RE.test(pair)) { bytes.push(parseInt(pair, 16)); index += 2; continue; }
    const codePoint = value.codePointAt(index);
    const character = String.fromCodePoint(codePoint);
    if (character.length === 2) index += 1; // a surrogate pair is one code point
    for (const byte of Buffer.from(character, 'utf8')) bytes.push(byte);
  }
  const buffer = Buffer.from(bytes);
  if (!strict) return buffer.toString('utf8');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer); } catch { return null; }
}

module.exports = {
  isLocalPathLikeLink,
  renderLocalLinkTarget,
  // Exported for the ported Codex test table (same functions, same behaviour).
  _internal: {
    parseLocalLinkTarget,
    displayLocalLinkPath,
    normalizeLocalLinkPathText,
    trimTrailingLocalPathSeparator,
    stripLocalPathPrefix,
    extractColonLocationSuffix,
    normalizeMarkdownHashLocationSuffix,
  },
};
