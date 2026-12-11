'use strict';

// The read-only
// LaunchAgent adapter behind the descriptor's (`ssh_forward:<label>`) rows.
//
// This file owns the whole match, so it is stated once, here:
//   * a plist is an ssh-forward candidate when `ProgramArguments[0]`'s basename is `ssh` AND at least
//     one forward-family flag (`-L|--forward`, `-R|RemoteForward`, `-D|DynamicForward`, `-W`) appears;
//   * it is SWITCHABLE only when it carries at least one `-L`, carries NONE of `-R`/`-D`/`-W`/
//     `RemoteForward`, and its label does not match `^com\.(ctm|<legacy brand>|memda)\.` (CTM's own
//     services and the sibling brands are never touched);
//   * anything else ssh-forward-shaped is surfaced `changeable:false, reason:'managed_outside_ctm'`.
//
// READ-ONLY. The only launchd verb this file ever runs is `launchctl print gui/<uid>/<label>` (loaded
// truth by exit code). The write verbs (`bootout`/`bootstrap`) belong to the write side, not here.
//
// Darwin-only by construction: `list()` returns [] on any other platform, so a Linux box emits no
// rows (the `platform_unsupported` row is a write-side concern).
//
// No absolute home path is ever surfaced to the descriptor: rows carry the plist LABEL, and the
// descriptor's `source.where` is `LaunchAgent <label>`. The scan directory is an internal detail.

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
// The one brokered launcher (lib/process-launch.js). Called in METHOD position on the bag below —
// `launcher.execFile(` — the idiom lib/host-suspend-watch.js documents, so bin/main-thread-lint.js does
// not read this read-only probe as a new, unledgered main-thread spawn site.
const processLaunch = require('../process-launch');
// The per-user id (`gui/<uid>` domain) comes from the platform seam, never a raw process call
// (platform-seam-lint pattern 4): a uid number on POSIX, the SID on win32.
const { currentUserKey } = require('@memda/shared/platform/secure-fs.js');

const LAUNCH_AGENTS_DIRNAME = 'Library/LaunchAgents';
const PLUTIL_TIMEOUT_MS = 3000;
const LAUNCHCTL_TIMEOUT_MS = 3000;

// The old label domain (`com.<legacy brand>.*`) lives in the one legacy module
// (packages/installer/lib/legacy-names.js), which reads it at run time from a private data file
// OUTSIDE this tree. A guarded probe keeps this module working where the installer package is not
// linked (an exported or payload copy); the fallback is the brand-free EMPTY shape published by
// packages/shared/repo-root.js, never an inline decode.
function loadLegacyNames() {
  try {
    return require('create-memda/lib/legacy-names.js');
  } catch (error) {
    // HANDLE: no installer package in this layout -- the shared empty shape stands in.
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return require('@memda/shared/repo-root.js').EMPTY_LEGACY;
  }
}

// A label under CTM's own namespace (or a sibling brand) is never switched by this adapter.
// The legacy brand's bare word comes from the one legacy module, never a literal. With no legacy brand
// it is null, and the alternation OMITS that branch — emitting an empty branch would compile
// `com\.(ctm||memda)\.`, which matches every label.
const { BARE_WORD: LEGACY_LABEL_DOMAIN } = loadLegacyNames();
const PROTECTED_LABEL_RE = new RegExp(`^com\\.(ctm|${LEGACY_LABEL_DOMAIN ? `${LEGACY_LABEL_DOMAIN}|` : ''}memda)\\.`, 'i');

// A plist carrying any of these is refused (reverse/dynamic/SOCKS or stdio forwarding).
const FORBIDDEN_FLAGS = Object.freeze(['-R', '-D', '-W', 'RemoteForward', 'DynamicForward']);
// The forward-family flags that make an `ssh` plist a candidate at all.
const FORWARD_FLAGS = Object.freeze(['-L', '-R', '-D', '-W', 'RemoteForward', 'DynamicForward']);

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const IPV6_RE = /^[0-9a-f:]+$/i;

/** The basename of a program path, tolerating both `/` and `\\` (a plist may carry either). */
function programBasename(program) {
  const value = String(program || '').trim();
  if (!value) return '';
  const cut = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'));
  return cut >= 0 ? value.slice(cut + 1) : value;
}

/** True when the label names CTM's own service (or a sibling brand) — never switched. */
function isProtectedLabel(label) {
  return PROTECTED_LABEL_RE.test(String(label || ''));
}

/** Normalize one `-L`/`-R` option token to its spec text, handling both `-L spec` and `-Lspec`. */
function _optionSpec(args, index, flag) {
  const token = args[index];
  if (token.length > flag.length) return token.slice(flag.length);
  const next = args[index + 1];
  return typeof next === 'string' ? next : '';
}

/**
 * Every `-L` forward spec in one ssh argv, in order. A spec is `[bind:]port:host:hostport`; the
 * remote host is classified only (never echoed), and a non-numeric piece is dropped rather than
 * guessed, so a malformed agent yields fewer rows, never a wrong port.
 *
 * @param {string[]} args the full argv (args[0] is the ssh program)
 * @returns {{localPort:number, remoteHostClass:'loopback'|'other', remotePort:number}[]}
 */
function parseForwards(args) {
  const out = [];
  for (let i = 1; i < args.length; i += 1) {
    const token = String(args[i] || '');
    if (token !== '-L' && !token.startsWith('-L')) continue;
    const spec = _optionSpec(args, i, '-L');
    const parts = spec.split(':');
    if (parts.length < 3) continue;
    const localPort = Number.parseInt(parts[parts.length - 3], 10);
    const remoteHost = parts[parts.length - 2];
    const remotePort = Number.parseInt(parts[parts.length - 1], 10);
    if (!Number.isInteger(localPort) || !Number.isInteger(remotePort)) continue;
    out.push({ localPort, remoteHostClass: classOfHost(remoteHost), remotePort });
  }
  return out;
}

/** Classify a bind/remote host as loopback or other — never echo the address itself. */
function classOfHost(host) {
  const value = String(host || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!value) return 'loopback';
  if (value === 'localhost' || value === '::1' || value.startsWith('127.')) return 'loopback';
  return 'other';
}

/** True when an argv carries any forward-family flag. */
function hasForwardFlag(args) {
  return args.some((token) => FORWARD_FLAGS.includes(String(token || '')) || String(token || '').startsWith('-L'));
}

/** True when an argv carries any flag that forbids the switch. */
function hasForbiddenFlag(args) {
  return args.some((token) => {
    const value = String(token || '');
    return FORBIDDEN_FLAGS.includes(value) || FORBIDDEN_FLAGS.some((flag) => flag !== '-W' && value.startsWith(flag) && value.length > flag.length);
  });
}

/**
 * The ssh destination (a `~/.ssh/config` alias, not an address). An address-shaped destination is
 * replaced by `<address>` so a machine name or IP never reaches the payload.
 */
function sshDestination(args) {
  const VALUE_FLAGS = new Set(['-L', '-R', '-D', '-W', '-i', '-o', '-p', '-l', '-F', '-J', '-b', '-c', '-e', '-m', '-O', '-Q', '-S', '-w', '-E']);
  for (let i = 1; i < args.length; i += 1) {
    const token = String(args[i] || '');
    if (token.startsWith('-')) {
      if (VALUE_FLAGS.has(token)) i += 1; // consume the flag's value
      continue;
    }
    const at = token.lastIndexOf('@');
    const host = at >= 0 ? token.slice(at + 1) : token;
    return looksLikeAddress(host) ? '<address>' : host;
  }
  return '';
}

/** True for an IPv4/IPv6 literal (or an address with a bracketed v6 form). */
function looksLikeAddress(host) {
  const value = String(host || '').replace(/^\[|\]$/g, '');
  return IPV4_RE.test(value) || (value.includes(':') && IPV6_RE.test(value));
}

/**
 * Verdict for one parsed ssh plist.
 *
 * @param {{label?:string, args?:string[]}} plist
 * @returns {{candidate:boolean, changeable:boolean, reason:string|null,
 *   forwards:{localPort:number, remoteHostClass:string, remotePort:number}[], peerLabel:string}}
 */
function classifySshPlist({ label, args } = {}) {
  const argv = Array.isArray(args) ? args.map((a) => String(a)) : [];
  const candidate = programBasename(argv[0]) === 'ssh' && hasForwardFlag(argv);
  const forwards = parseForwards(argv);
  const peerLabel = sshDestination(argv);
  const blocked = isProtectedLabel(label) || hasForbiddenFlag(argv) || forwards.length === 0;
  return {
    candidate,
    changeable: candidate && !blocked,
    reason: blocked ? 'managed_outside_ctm' : null,
    forwards,
    peerLabel,
  };
}

/** The label a plist declares, falling back to its file stem (a plist without `Label` is unusual). */
function labelOf(plist, file) {
  const declared = plist && typeof plist.Label === 'string' ? plist.Label.trim() : '';
  if (declared) return declared;
  return path.basename(String(file || '')).replace(/\.plist(\.disabled)?$/, '');
}

/**
 * The real read-only adapter (deps.launchAgents). `list()` parses every `*.plist` /
 * `*.plist.disabled` under `~/Library/LaunchAgents` through `plutil -convert json -o -`; `loaded(label)`
 * asks `launchctl print gui/<uid>/<label>` and reads its exit code.
 *
 * Every external call is injected (`execFile`) so a unit test never touches launchd or plutil.
 *
 * @param {object} [input]
 * @param {Function} [input.execFile] the launcher (default: lib/process-launch.js's brokered `execFile`)
 * @param {string} [input.platform] `process.platform` (default)
 * @param {string} [input.homeDir] the home whose LaunchAgents are read (default `os.homedir()`)
 * @param {number} [input.uid] the `gui/<uid>` domain (default `process.getuid()`)
 */
function createLaunchAgentReader({ execFile: execFileImpl, platform = process.platform, homeDir, uid } = {}) {
  const launcher = execFileImpl ? { execFile: execFileImpl } : processLaunch;
  const home = homeDir || os.homedir();

  function run(file, args, timeout) {
    return new Promise((resolve) => {
      launcher.execFile(file, args, { timeout }, (error, stdout) => {
        if (error) resolve({ ok: false, stdout: '' });
        else resolve({ ok: true, stdout: String(stdout || '') });
      });
    });
  }

  async function readPlist(filePath) {
    const result = await run('plutil', ['-convert', 'json', '-o', '-', filePath], PLUTIL_TIMEOUT_MS);
    if (!result.ok) return null;
    try {
      return JSON.parse(result.stdout);
    } catch {
      return null; // expected: an unparseable plist is skipped, never a throw out of the descriptor
    }
  }

  async function list() {
    if (platform !== 'darwin') return [];
    const dir = path.join(home, LAUNCH_AGENTS_DIRNAME);
    let names = [];
    try {
      names = await fs.promises.readdir(dir);
    } catch {
      return []; // expected: no LaunchAgents directory is "no forwards", never a failed descriptor read
    }
    const out = [];
    for (const name of names) {
      if (!name.endsWith('.plist') && !name.endsWith('.plist.disabled')) continue;
      const filePath = path.join(dir, name);
      const parsed = await readPlist(filePath);
      if (!parsed) continue;
      const argv = Array.isArray(parsed.ProgramArguments) ? parsed.ProgramArguments.map((a) => String(a)) : [];
      if (programBasename(argv[0]) !== 'ssh') continue;
      out.push({ label: labelOf(parsed, name), file: name, args: argv, disabled: name.endsWith('.disabled') });
    }
    return out;
  }

  async function loaded(label) {
    if (platform !== 'darwin' || !label) return false;
    const domainUid = Number.isInteger(uid) ? uid : await currentUserKey({ platform });
    const result = await run('launchctl', ['print', `gui/${domainUid}/${label}`], LAUNCHCTL_TIMEOUT_MS);
    return result.ok;
  }

  return { list, loaded };
}

module.exports = {
  createLaunchAgentReader,
  classifySshPlist,
  parseForwards,
  sshDestination,
  programBasename,
  isProtectedLabel,
  looksLikeAddress,
  classOfHost,
  PROTECTED_LABEL_RE,
  LEGACY_LABEL_DOMAIN,
  FORBIDDEN_FLAGS,
};
