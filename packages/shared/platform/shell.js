'use strict';

// The shell,
// command-resolution and quoting seam.
//
// Node core only. The argument-escapers are a port of cross-spawn's lib/util/escape.js (MIT), which
// credits https://qntm.org/cmd; the algorithm is reproduced here (with attribution) rather than
// added as a dependency.

const nodeFs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fsPath = require('./fs-path.js');

const WINDOWS_POWERSHELL_REL = ['System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'];
const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';
const PS1 = '.ps1';
// cross-spawn's lib/parse.js: a `.cmd` shim under node_modules/.bin double-escapes its meta chars,
// because the shim hands the line to a second cmd.exe.
const CMD_SHIM_RE = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i;

function seamError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// Windows environment NAMES are case-insensitive. Node's own `process.env` is
// a special object that resolves any casing, but a PLAIN COPY (`{ ...process.env }`, `{ ...d.env }`)
// keeps Windows' own spelling — `Path`, `ComSpec`, `PathExt` — so `copy.PATH` is undefined and a PATH
// lookup finds nothing. Read win32 variables by folded name; POSIX stays case-sensitive and unchanged.
// On a collision (several keys differing only by case) the EXACT spelling wins, otherwise the FIRST
// key in insertion order does — deterministic, and the same order a plain copy preserves.
function envValue(env, name, platform = process.platform) {
  if (!env) return undefined;
  if (platform !== 'win32') return env[name];
  const wanted = String(name).toLowerCase();
  let first;
  let seen = false;
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() !== wanted) continue;
    if (key === name) return env[key];
    if (!seen) { first = env[key]; seen = true; }
  }
  return first;
}

// `SystemRoot` is read the same case-insensitive way: a copied win32 env spells it `SystemRoot`, not
// `SYSTEMROOT`, and neither spelling is guaranteed.
function windowsPowerShellPath(env) {
  const systemRoot = envValue(env, 'SystemRoot', 'win32') || 'C:\\Windows';
  return path.win32.join(systemRoot, ...WINDOWS_POWERSHELL_REL);
}

// The PATHEXT list, split and trimmed, defaulted to cmd.exe's own default when the env carries none.
// One reader, shared by `where` below and `packages/ctm/lib/agent-cli-cache.js` (the discovery
// probe), so the extension rule exists once.
function win32PathExtensions(pathext) {
  return String(pathext === undefined || pathext === null || pathext === '' ? DEFAULT_PATHEXT : pathext)
    .split(';').map((ext) => ext.trim()).filter((ext) => ext.length > 0);
}

// The DOS-header magic every Win32 PE image starts with. npm's global install also drops an
// extension-less POSIX `#!/bin/sh` shim (`codex`) beside the launchable batch shim (`codex.cmd`);
// that shim is not a PE image and `CreateProcess` refuses it (Win32 error 193, ERROR_BAD_EXE_FORMAT).
const PE_MAGIC = 'MZ';

// True when `file` starts with a PE image's DOS header. Only meaningful for an extension-less path,
// where the extension cannot tell a real image from npm's POSIX sh shim. Read-only and best effort:
// an absent, unreadable or non-file path is simply not a PE image.
function isPeImage(file, { fs = nodeFs } = {}) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const header = Buffer.alloc(2);
    return fs.readSync(fd, header, 0, 2, 0) === 2 && header.toString('latin1') === PE_MAGIC;
  } catch {
    // expected: an absent, unreadable or non-file path is not a PE image -- never fatal
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* expected: the descriptor was already released */ }
    }
  }
}

// Can Windows launch this file directly? A name carrying an extension (a `.exe` image, or a
// `.cmd`/`.bat` the batch rule below wraps) can; an extension-less file only when it is a real PE
// image. npm's global install leaves `codex` (a POSIX `#!/bin/sh` shim, NOT a PE) BESIDE `codex.cmd`
// -- only the `.cmd` is launchable, and the shim can never be CreateProcess'ed. Shared by discovery
// (`packages/ctm/lib/agent-cli-cache.js`) and the spawn seam so the rule exists once.
function isLaunchableWin32File(filePath, { fs = nodeFs } = {}) {
  if (path.win32.extname(String(filePath)).length > 0) return true;
  return isPeImage(filePath, { fs });
}

// The directory-mate a launch probe finds for an extension-less win32 path: the same base with a
// PATHEXT extension, `.exe` (a real image) preferred over the rest, exactly as `where` orders them.
// The `.cmd`/`.bat` sibling here is the launchable form of npm's sh shim; a `.exe` is the preferred
// image. Matched case-insensitively through the directory listing (the same authority discovery uses),
// so the REAL on-disk spelling is returned and a case-sensitive test volume still resolves the npm
// layout (`codex.cmd` beside PATHEXT's `.CMD`). Returns null when no sibling exists.
function win32LaunchableSibling(absolute, { fs = nodeFs, env } = {}) {
  const dir = path.win32.dirname(absolute);
  const base = path.win32.basename(absolute);
  const exts = win32PathExtensions(envValue(env, 'PATHEXT', 'win32'));
  const ordered = ['.exe', ...exts.filter((ext) => ext.toLowerCase() !== '.exe')];
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return null; // expected: an absent or unreadable directory names no sibling -- never fatal
  }
  const byLower = new Map();
  for (const entry of entries) {
    const lower = String(entry).toLowerCase();
    if (!byLower.has(lower)) byLower.set(lower, entry);
  }
  for (const ext of ordered) {
    const hit = byLower.get((base + ext).toLowerCase());
    if (!hit) continue;
    const candidate = path.win32.join(dir, hit);
    if (isLaunchableWin32File(candidate, { fs })) return candidate;
  }
  return null;
}

// Find a program. POSIX: PATH lookup (replaces every `which` call). win32: PATH x PATHEXT, '.exe'
// preferred over '.cmd'. Returns an absolute path, or null when not found.
function where(name, { platform = process.platform, env = process.env, fs = nodeFs } = {}) {
  const wanted = String(name);
  if (wanted.length === 0) return null;
  const isFile = (candidate) => {
    try { return fs.statSync(candidate).isFile(); } catch { return false; } // expected: absent candidate
  };
  if (platform === 'win32') {
    const dirs = String(envValue(env, 'PATH', platform) || '').split(';').filter((dir) => dir.length > 0);
    const pathext = win32PathExtensions(envValue(env, 'PATHEXT', platform));
    const ordered = ['.exe', ...pathext.filter((ext) => ext.toLowerCase() !== '.exe')];
    const hasExtension = path.win32.extname(wanted).length > 0;
    for (const dir of dirs) {
      if (hasExtension) {
        const candidate = path.win32.join(dir, wanted);
        if (isFile(candidate)) return candidate;
        continue;
      }
      for (const ext of ordered) {
        const candidate = path.win32.join(dir, wanted + ext);
        if (isFile(candidate)) return candidate;
      }
    }
    return null;
  }
  const dirs = String(envValue(env, 'PATH', platform) || '').split(':').filter((dir) => dir.length > 0);
  for (const dir of dirs) {
    const candidate = path.posix.join(dir, wanted);
    if (isFile(candidate)) return candidate;
  }
  return null;
}

// Default interactive shell for a new terminal session.
//   POSIX : env.SHELL || os.userInfo().shell || '/bin/sh'
//   win32 : pwsh.exe when PATH has it, else Windows PowerShell at its fixed system path.
function defaultSessionShell({ platform = process.platform, env = process.env, where: whereFn = where } = {}) {
  if (platform === 'win32') {
    const pwsh = whereFn('pwsh.exe', { platform, env });
    return { file: pwsh || windowsPowerShellPath(env), args: [] };
  }
  return { file: env.SHELL || os.userInfo().shell || '/bin/sh', args: [] };
}

// ── quoting ─────────────────────────────────────────────────────────────────────────────────────
// Ported from cross-spawn@7.0.6 lib/util/escape.js (MIT), itself based on https://qntm.org/cmd.
// The metacharacter class and both replacements are cross-spawn's, verbatim.
const CMD_META_CHARS_RE = /([()\][%!^"`<>&|;, *?])/g;

function escapeCmdCommand(arg) {
  return String(arg).replace(CMD_META_CHARS_RE, '^$1');
}

function escapeCmdArgument(arg, doubleEscapeMetaChars) {
  let text = `${arg}`;
  // Sequence of backslashes followed by a double quote: double up all the backslashes and escape
  // the double quote. (cross-spawn's non-backtracking form of /(\\*)"/g.)
  text = text.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"');
  // Sequence of backslashes at the end of the string (which becomes a double quote later).
  text = text.replace(/(?=(\\+?)?)\1$/, '$1$1');
  // All other backslashes occur literally. Quote the whole thing, then escape meta chars.
  text = `"${text}"`;
  text = text.replace(CMD_META_CHARS_RE, '^$1');
  if (doubleEscapeMetaChars) text = text.replace(CMD_META_CHARS_RE, '^$1');
  return text;
}

function quoteCmdArg(value) {
  return escapeCmdArgument(value, false);
}

function quoteCmd(file) {
  return escapeCmdCommand(file);
}

// The sh single-quote rule (replaces the eleven private copies).
function quotePosix(value) {
  return fsPath.quoteArg(value, fsPath.POSIX);
}

// The PowerShell single-quote rule (verbatim string, about_Quoting_Rules).
function quotePowerShell(value) {
  return fsPath.quoteArg(value, fsPath.WIN32);
}

// Turn (name, args) into something child_process.spawn and pty.spawn can both run with no shell
// option. `verbatim: true` means the caller passes windowsVerbatimArguments: true.
function resolveCommand(name, args = [], { platform = process.platform, env = process.env, fs } = {}) {
  // An already-absolute win32 path is not looked up again: the caller resolved it (a `.cmd`/`.bat`
  // shim under a global npm prefix, a bundled `.exe`). The batch-wrapper rule below is the only thing
  // left to apply. POSIX keeps the PATH lookup for both shapes.
  const isAbsoluteWin32 = platform === 'win32' && path.win32.isAbsolute(String(name));
  const absolute = isAbsoluteWin32 ? String(name) : where(name, { platform, env, fs });
  if (!absolute) throw seamError('COMMAND_NOT_FOUND', `command not found on PATH: ${name}`);
  if (platform === 'win32') {
    const ext = path.win32.extname(absolute).toLowerCase();
    // Script files are blocked by the default execution policy; this seam refuses them rather than
    // silently running a different one.
    if (ext === PS1) throw seamError('PS1_REFUSED', `refusing to spawn a PowerShell script: ${absolute}`);
    if (ext === '.cmd' || ext === '.bat') {
      const comspec = envValue(env, 'ComSpec', platform) || path.win32.join(envValue(env, 'SystemRoot', platform) || 'C:\\Windows', 'System32', 'cmd.exe');
      const doubleEscape = CMD_SHIM_RE.test(absolute);
      const line = [
        escapeCmdCommand(path.win32.normalize(absolute)),
        ...args.map((arg) => escapeCmdArgument(arg, doubleEscape)),
      ].join(' ');
      return { file: comspec, args: ['/d', '/s', '/c', `"${line}"`], verbatim: true };
    }
    if (ext === '') {
      // An extension-less path must be a real PE image. npm's global install leaves a
      // `#!/bin/sh` shim at `<prefix>\codex` beside the launchable `<prefix>\codex.cmd`; the shim is
      // not a PE image, so CreateProcess failed with 193 (ERROR_BAD_EXE_FORMAT). Prefer the launchable
      // PATHEXT sibling when there is one, otherwise refuse loudly -- never hand the PTY a path that
      // can only die.
      if (isPeImage(absolute, { fs })) return { file: absolute, args: [...args], verbatim: false };
      const sibling = win32LaunchableSibling(absolute, { fs, env });
      if (sibling) return resolveCommand(sibling, args, { platform, env, fs });
      throw seamError('NOT_A_WIN32_EXECUTABLE', `not a launchable Win32 image and no PATHEXT sibling: ${absolute}`);
    }
    return { file: absolute, args: [...args], verbatim: false };
  }
  return { file: absolute, args: [...args], verbatim: false };
}

// node-pty has no `windowsVerbatimArguments` option. Its own
// `argsToCommandLine` (node_modules/node-pty/lib/windowsPtyAgent.js:220-260) re-escapes every `"`
// inside an ARGUMENT ARRAY as `\"`, so the seam's ready-made `%ComSpec% /d /s /c "<line>"` wrapper
// (already quoted for cmd.exe) reached cmd.exe as `/d /s /c "\"C:\…\codex.cmd\""`; `/s` then stripped
// the outer pair, leaving `\"C:\…\codex.cmd\"` and ERROR_INVALID_NAME ("The filename, directory name,
// or volume label syntax is incorrect."). node-pty DOES pass a STRING through untouched -- its
// `isCommandLine(args)` (:274) returns true for a string, and `argsToCommandLine` then yields
// `file + ' ' + args` -- so a ComSpec wrapper is joined into ONE ready command line here, and every
// other launch keeps its array (node-pty's own quoting is correct for a normal program). POSIX callers
// pass the array straight on, unchanged.
function win32PtyCommandLine(file, args, { platform = process.platform } = {}) {
  if (platform !== 'win32') return args;
  if (typeof args === 'string') return args; // already a command line -- node-pty passes it through
  if (!Array.isArray(args)) return args;
  // Only the seam's %ComSpec% wrapper is pre-quoted for cmd.exe; anything else is a normal argv whose
  // quoting node-pty must do itself. Decided by name + shape, the same way the host's own guard
  // accepts a ComSpec command, so no launch plan has to carry the `verbatim` flag this far.
  if (path.win32.basename(String(file)).toLowerCase() !== 'cmd.exe') return args;
  if (args.length !== 4 || args[0] !== '/d' || args[1] !== '/s' || args[2] !== '/c') return args;
  return args.join(' ');
}

// What a Windows session host must tell xterm.js about its terminal backend. ConPTY is
// the only PTY node-pty builds on Windows, and xterm.js needs the OS build number to pick its
// per-build reflow rules (build 21376 and later). `null` on every other platform, so a caller can
// spread the result and the key never appears at all.
function windowsPtyInfo({ platform = process.platform, release = os.release() } = {}) {
  if (platform !== 'win32') return null;
  return { backend: 'conpty', buildNumber: Number(String(release).split('.')[2]) };
}

// The frame-field form: `{ windowsPty: … }` on win32, `{}` elsewhere. Spread into a host frame (or a
// snapshot payload) so the key is absent — never null, never undefined — when there is nothing to say.
function windowsPtyMetadata(options) {
  const info = windowsPtyInfo(options);
  return info ? { windowsPty: info } : {};
}

// Run a user-authored command string. POSIX: /bin/sh -c. win32: PowerShell -Command.
function userCommandInvocation(command, { platform = process.platform, env = process.env, where: whereFn = where } = {}) {
  if (platform === 'win32') {
    const powershell = whereFn('pwsh.exe', { platform, env }) || windowsPowerShellPath(env);
    return { file: powershell, args: ['-NoProfile', '-NonInteractive', '-Command', command], dialect: 'powershell' };
  }
  return { file: '/bin/sh', args: ['-c', command], dialect: 'sh' };
}

module.exports = {
  defaultSessionShell,
  where,
  resolveCommand,
  // The pty-side companion of `resolveCommand` -- a ComSpec wrapper becomes the one command
  // line node-pty must hand cmd.exe (it has no `windowsVerbatimArguments` of its own).
  win32PtyCommandLine,
  userCommandInvocation,
  windowsPtyInfo,
  windowsPtyMetadata,
  quotePosix,
  quotePowerShell,
  quoteCmdArg,
  quoteCmd,
  // The win32 launch rule (`isLaunchableWin32File`/`isPeImage`/`win32LaunchableSibling`) and
  // the PATHEXT reader (`win32PathExtensions`) are the seam's, exported so discovery
  // (packages/ctm/lib/agent-cli-cache.js) and the installer (packages/installer/lib/join-install.js)
  // apply the one rule instead of a second copy.
  isLaunchableWin32File,
  isPeImage,
  win32LaunchableSibling,
  win32PathExtensions,
  // The case-insensitive win32 env reader, exported so the other PATH/PATHEXT reader
  // (packages/ctm/lib/agent-cli-cache.js) applies the one rule instead of a second copy.
  envValue,
};
