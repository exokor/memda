//@provides: CtmFsPath
// The ONE copy of the client's path rules.
//
// Dual mode, exactly like js/core/grant-card.js and js/core/owner-asks-inbox.js: a plain classic
// script (no bundler, no module system on the page) that publishes `CtmFsPath` on the global object,
// and a CommonJS module the Node tests and the platform seam require. There is NO require() and no
// Node builtin in this file. `packages/shared/platform/fs-path.js` re-exports it and adds the three Node-only
// helpers (homeDir, homeEnv, tmpRoot) on top, so the rules exist once and the server and the browser
// can never disagree about a path.
//
// Every comparison folds ONE flavor's rules and never the ambient platform: the flavor is an argument
// ('win32' or 'posix'), and the win32 branch never consults path.win32 — it is spelled out below so
// this file runs in a browser. Nothing here touches the DOM, timers or the network, and nothing runs
// at load beyond defining the functions: the page may load this file before the machine list exists.

(function (root) {
  'use strict';

  const WIN32 = 'win32';
  const POSIX = 'posix';

  // 'win32' -> 'win32', anything else -> 'posix'. 's flavorForMachine is this fold applied to a
  // machine manifest's `os`.
  function pathFlavor(platform) {
    return platform === WIN32 ? WIN32 : POSIX;
  }

  function sepFor(flavor) {
    return flavor === WIN32 ? '\\' : '/';
  }

  function lower(value) {
    return String(value).toLowerCase();
  }

  function stripTrailingSep(value, flavor) {
    const sep = sepFor(flavor);
    if (value.length <= 1) return value;
    // Keep a drive root (`C:\`, `C:/`) intact.
    if (flavor === WIN32 && /^[a-zA-Z]:[\\/]$/.test(value)) return value;
    let out = value;
    while (out.length > 1 && out.endsWith(sep)) out = out.slice(0, -1);
    return out;
  }

  // The process working directory when there is one (Node), '' in a browser. Only a RELATIVE input
  // needs it, and every seam caller passes an absolute session path.
  function processCwd() {
    try {
      if (typeof process !== 'undefined' && process && typeof process.cwd === 'function') return String(process.cwd());
    } catch (_) { /* expected: no process object in a browser */ }
    return '';
  }

  const WIN32_DRIVE_RE = /^([a-zA-Z]):(?:\\|$)/;

  // path.win32.resolve's folding, written out so the browser needs no path module: fold separators,
  // upper-case the drive, drop '.' and empty segments, pop on '..', and re-attach the prefix (a drive
  // root, a bare rooted '\', or the working directory for a relative input).
  function win32Resolve(value) {
    let text = String(value).replace(/\//g, '\\');
    let prefix = '';
    const drive = WIN32_DRIVE_RE.exec(text);
    if (drive) {
      prefix = drive[1].toUpperCase() + ':\\';
      text = text.slice(drive[1].length + 2);
      if (!text) return prefix;
    } else if (text.startsWith('\\')) {
      prefix = '\\';
      text = text.replace(/^\\+/, '');
    } else {
      const cwd = processCwd().replace(/\//g, '\\');
      if (!WIN32_DRIVE_RE.test(cwd) && !cwd.startsWith('\\')) return win32Resolve('\\' + text);
      return win32Resolve(cwd + '\\' + text);
    }
    const stack = [];
    for (const segment of text.split('\\')) {
      if (segment === '' || segment === '.') continue;
      if (segment === '..') { stack.pop(); continue; }
      stack.push(segment);
    }
    return prefix + stack.join('\\');
  }

  // path.posix.resolve's folding, same reasoning as win32Resolve above.
  function posixResolve(value) {
    let text = String(value);
    if (!text.startsWith('/')) {
      const cwd = processCwd();
      if (!cwd.startsWith('/')) return posixResolve('/' + text);
      text = cwd + '/' + text;
    }
    const stack = [];
    for (const segment of text.split('/')) {
      if (segment === '' || segment === '.') continue;
      if (segment === '..') { stack.pop(); continue; }
      stack.push(segment);
    }
    return '/' + stack.join('/');
  }

  // Can this path be compared at all? The seam only ever compares the flavors it knows.
  function normalizeForCompare(p, flavor) {
    if (flavor === WIN32) {
      const resolved = win32Resolve(p);
      const stripped = stripTrailingSep(resolved, WIN32);
      // A bare drive root has no trailing separator to keep after folding (`c:`), which is the one
      // case win32Resolve can only produce for `C:\`; keep it comparable to itself.
      return lower(stripped === '' ? resolved : stripped);
    }
    return stripTrailingSep(posixResolve(p), POSIX);
  }

  function samePath(a, b, flavor) {
    return normalizeForCompare(a, flavor) === normalizeForCompare(b, flavor);
  }

  // candidate === root, or candidate is root plus a separator and more. Case-folded on win32.
  function isUnder(candidate, root, flavor) {
    const c = normalizeForCompare(candidate, flavor);
    const r = normalizeForCompare(root, flavor);
    if (c === r) return true;
    const sep = sepFor(flavor);
    const prefix = r.endsWith(sep) ? r : r + sep;
    return c.startsWith(prefix);
  }

  // win32 splits on both separators and keeps 'C:' as the first segment; posix splits on '/'.
  function splitSegments(p, flavor) {
    const value = String(p);
    if (flavor === WIN32) {
      let text = value.replace(/\//g, '\\');
      const drive = /^[a-zA-Z]:/.test(text) ? text.slice(0, 2) : null;
      if (drive) text = text.slice(2);
      const rest = text.split('\\').filter((segment) => segment.length > 0);
      return drive ? [drive, ...rest] : rest;
    }
    return value.split('/').filter((segment) => segment.length > 0);
  }

  function baseName(p, flavor) {
    const segments = splitSegments(p, flavor);
    return segments.length ? segments[segments.length - 1] : '';
  }

  // home given (server): '~' + the rest when p is under home. home omitted (browser): the prefix
  // /Users/<name>, /home/<name> or <drive>:\Users\<name> becomes '~'. Otherwise p is unchanged.
  function shortenHome(p, flavor, home) {
    const value = String(p);
    const sep = sepFor(flavor);
    if (home !== undefined && home !== null && String(home).length > 0) {
      if (!isUnder(value, home, flavor)) return value;
      const rest = value.slice(String(home).length);
      if (rest.length === 0) return '~';
      return '~' + (rest.startsWith(sep) || rest.startsWith('/') || rest.startsWith('\\') ? rest : sep + rest);
    }
    const patterns = flavor === WIN32
      ? [/^[a-zA-Z]:[\\/]Users[\\/][^\\/]+/]
      : [/^\/Users\/[^/]+/, /^\/home\/[^/]+/];
    for (const pattern of patterns) {
      const match = pattern.exec(value);
      if (match) return '~' + value.slice(match[0].length);
    }
    return value;
  }

  // Absolute in THIS flavor? win32 needs a drive prefix (`C:\`, `C:/`) or a rooted `\` (which covers a
  // UNC `\\server\share`); posix needs a leading `/`. `C:x` (drive-relative) is NOT absolute -- the
  // caller that must not guess a relative path (the editor's link) asks this instead of assuming posix.
  function isAbsolutePath(p, flavor) {
    const value = String(p);
    if (flavor === WIN32) return /^[a-zA-Z]:[\\/]/.test(value) || value.startsWith('\\');
    return value.startsWith('/');
  }

  // posix: the sh single-quote rule. win32: the PowerShell single-quote rule. shell.js's quotePosix
  // and quotePowerShell delegate here, so the browser and the server share one copy.
  function quoteArg(value, flavor) {
    const text = String(value);
    if (flavor === WIN32) return `'${text.replace(/'/g, "''")}'`;
    return `'${text.replace(/'/g, `'\\''`)}'`;
  }

  // win32 'C:\a b\c' -> '/C:/a%20b/c'; posix returns the path unchanged.
  function toFileUrlPath(p, flavor) {
    const value = String(p);
    if (flavor !== WIN32) return value;
    const segments = splitSegments(value, WIN32);
    const encoded = segments.map((segment) => (/^[a-zA-Z]:$/.test(segment) ? segment : encodeURIComponent(segment)));
    return '/' + encoded.join('/');
  }

  const DEVICE_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
  const NAMESPACE_PREFIX_RE = /^\\\\[.?]\\/;

  // Reasons a win32 path cannot be canonicalised with certainty. Empty array = certain.
  // A namespace prefix and a UNC prefix are reported alone: both already mean "do not try".
  function uncertainPathReasons(p, flavor) {
    if (flavor !== WIN32) return [];
    const value = String(p);
    if (NAMESPACE_PREFIX_RE.test(value)) return ['namespace-prefix'];
    if (/^\\\\/.test(value)) return ['unc'];
    const reasons = [];
    const body = value.replace(/\//g, '\\');
    // A colon after the drive-letter position (`C:` is legal; `file.txt:s` is an alternate data stream).
    if (body.indexOf(':', 2) > 1) reasons.push('ads');
    const star = stripTrailingSep(body, WIN32);
    if (/[. ]$/.test(star)) reasons.push('trailing-dot-space');
    const segments = splitSegments(body, WIN32);
    for (const segment of segments) {
      if (segment === '' || /^[a-zA-Z]:$/.test(segment)) continue;
      if (/~\d/.test(segment)) { reasons.push('short-name'); break; }
    }
    for (const segment of segments) {
      const stem = segment.split('.')[0];
      if (DEVICE_NAME_RE.test(stem)) { reasons.push('device-name'); break; }
    }
    return reasons;
  }

  // Git Bash form to Windows form: '/c/Users/me' -> 'C:\Users\me'. Null for any other rooted POSIX
  // path ('/tmp/x', '/usr/bin'), which callers treat as "cannot map".
  function msysToWindows(p) {
    const value = String(p);
    const match = /^\/([a-zA-Z])(?:\/(.*))?$/.exec(value);
    if (!match) return null;
    const tail = match[2] === undefined ? '' : match[2].replace(/\//g, '\\');
    return `${match[1].toUpperCase()}:\\${tail}`;
  }

  // --- the machine a session runs on ------------------------------------------------
  //
  // Every machine manifest carries `os` — the box's own process.platform (`lib/instance-manifest.js`
  // `executionHost.os`, surfaced on each `/api/machines` row) — and every session carries the
  // instanceId of the machine that runs it (`session.meta.machine`). The client never used the pair to
  // choose path rules until this function.
  //
  // The rows live in the new-session machine picker's module state (js/core/session-commands.js binds
  // them to a top-level `const _nsMachineState`), which is a script binding, not a window property —
  // so it is reached by bare name under a typeof guard, and only from CALL time, never at load.
  function machineRow(machineId) {
    const wanted = String(machineId == null ? '' : machineId).trim();
    if (!wanted) return null;
    try {
      const state = (typeof _nsMachineState !== 'undefined') ? _nsMachineState : null;
      const rows = state && Array.isArray(state.machines) ? state.machines : [];
      for (const row of rows) {
        if (row && String(row.instanceId || '') === wanted) return row;
      }
    } catch (_) { /* expected: the picker module is not on this page, or has not fetched yet */ }
    return null;
  }

  // 'win32' when that machine's manifest says win32; 'posix' for every other machine AND for a
  // machine this page has never heard of — a wrong guess about a path is worse than a plain one.
  function flavorForMachine(machineId) {
    const row = machineRow(machineId);
    return pathFlavor(row && row.os);
  }

  // The flavor to READ a path with. A session's machine wins when it is known; otherwise the path
  // itself says which flavor it is written in — a drive letter or a backslash is only ever win32.
  // This is what 's display sites call: they shorten a path that may have come from any box on
  // the fleet and have no per-machine fetch of their own.
  const WIN32_SHAPE_RE = /^[a-zA-Z]:[\\/]|\\/;

  function flavorForPath(value, machineId) {
    if (machineId !== undefined && machineId !== null && String(machineId).trim() !== '') {
      return flavorForMachine(machineId);
    }
    return WIN32_SHAPE_RE.test(String(value)) ? WIN32 : POSIX;
  }

  const api = {
    WIN32,
    POSIX,
    pathFlavor,
    normalizeForCompare,
    samePath,
    isUnder,
    splitSegments,
    baseName,
    isAbsolutePath,
    shortenHome,
    quoteArg,
    toFileUrlPath,
    uncertainPathReasons,
    msysToWindows,
    flavorForMachine,
    flavorForPath,
  };

  // The global the page reads. `const CtmFsPath` is what client-globals-lint.js looks for as this
  // module's declaration of the name it @provides.
  const CtmFsPath = api;

  if (typeof module !== 'undefined' && module && module.exports) module.exports = CtmFsPath;
  if (root) root.CtmFsPath = CtmFsPath;
}(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this)));
