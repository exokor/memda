'use strict';

// The ssh-forward LaunchAgent WRITE adapter behind the descriptor's rows.
//
// The classifier is the whole rule and it is stated once, in lib/access-methods/launch-agents.js (the READ side).
// This file reuses that classifier (`classifySshPlist`) instead of restating it, so the read rows and
// the write adapter can never disagree about which plist is switchable.
//
// What CTM is allowed to do (fence — all of it reversible, none of it CTM's own services):
//   off:  `launchctl bootout gui/<uid>/<label>`  then rename `<file>` -> `<file>.disabled`
//   on:   rename `<file>.disabled` -> `<file>`   then `launchctl bootstrap gui/<uid> <file>`
// `bootout` and `bootstrap` are the ONLY launchd verbs this file can ever name; a label under
// `^com\.(ctm|<legacy brand>|memda)\.` and any plist carrying `-R`/`-D`/`-W`/`RemoteForward` are refused
// (`managed_outside_ctm`), exactly as the read side refuses them.
//
// Non-darwin answers `platform_unsupported` and writes nothing.
//
// The launcher is injected (`execFile`), so a unit test drives this with a fake launchctl that records
// argv and never spawns a process or touches launchd. The plist directory is injectable too (`dir`), so
// a test uses a temp directory.
//
// `source.where` never carries the directory (the read side owns that); this file's only outward paths are the
// launchd domain (`gui/<uid>`) and the plist file name it renames.

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
// The one brokered launcher (lib/process-launch.js). Called in METHOD position on the bag below —
// `launcher.execFile(` — the idiom lib/access-methods/launch-agents.js documents, so
// bin/main-thread-lint.js does not read this write path as a new, unledgered main-thread spawn site.
const processLaunch = require('./process-launch');
const { classifySshPlist, programBasename } = require('./access-methods/launch-agents');
// The per-user id (`gui/<uid>` domain) comes from the platform seam, never a raw process call
// (platform-seam-lint pattern 4): a uid number on POSIX, the SID on win32.
const { currentUserKey } = require('@memda/shared/platform/secure-fs.js');
const { renameReplace } = require('@memda/shared/platform/fs-replace.js');

const LAUNCH_AGENTS_DIRNAME = 'Library/LaunchAgents';
// The two verbs this module may ever run. Exported so the fence test asserts against the same
// list the code carries.
const LAUNCHCTL_VERBS = Object.freeze(['bootout', 'bootstrap']);
const PLUTIL_TIMEOUT_MS = 3000;
const LAUNCHCTL_TIMEOUT_MS = 3000;

/** The basename-agnostic label a plist declares, falling back to its file stem. */
function labelOf(plist, file) {
  const declared = plist && typeof plist.Label === 'string' ? plist.Label.trim() : '';
  if (declared) return declared;
  return path.basename(String(file || '')).replace(/\.plist(\.disabled)?$/, '');
}

/** The active (not `.disabled`) file name for a listed entry. */
function activeFileName(file) {
  const name = String(file || '');
  return name.endsWith('.disabled') ? name.slice(0, -'.disabled'.length) : name;
}

/**
 * The write adapter.
 *
 * @param {object} [input]
 * @param {Function} [input.execFile] the launcher (default: lib/process-launch.js's brokered `execFile`)
 * @param {string} [input.platform] `process.platform` (default)
 * @param {string} [input.dir] the LaunchAgents directory to scan (default `<homeDir>/Library/LaunchAgents`)
 * @param {string} [input.homeDir] the home whose LaunchAgents are read (default `os.homedir()`)
 * @param {number} [input.uid] the `gui/<uid>` domain (default `process.getuid()`)
 * @param {object} [input.fs] an fs implementation (default `node:fs`)
 * @returns {{list: () => Promise<object[]>, set: (label: string, enabled: boolean) => Promise<object>,
 *   isEnabled: (label: string) => Promise<'on'|'off'|'unknown'>}}
 */
function createForwardsAdapter({ execFile: execFileImpl, platform = process.platform, dir, homeDir, uid, fs: fsImpl = fs } = {}) {
  const launcher = execFileImpl ? { execFile: execFileImpl } : processLaunch;
  const home = homeDir || os.homedir();
  const directory = dir ? String(dir) : path.join(home, LAUNCH_AGENTS_DIRNAME);

  function run(file, args, timeout) {
    return new Promise((resolve) => {
      launcher.execFile(file, args, { timeout }, (error, stdout) => {
        if (error) resolve({ ok: false, code: typeof error.code === 'number' ? error.code : null, stdout: '' });
        else resolve({ ok: true, code: 0, stdout: String(stdout || '') });
      });
    });
  }

  /** Parse one plist through `plutil -convert json`; an unreadable plist is skipped, never a throw. */
  async function readPlist(filePath) {
    const result = await run('plutil', ['-convert', 'json', '-o', '-', filePath], PLUTIL_TIMEOUT_MS);
    if (!result.ok) return null;
    try {
      return JSON.parse(result.stdout);
    } catch {
      return null; // expected: an unparseable plist is skipped, never a throw out of the adapter
    }
  }

  /**
   * Every `ssh` plist in the directory, with the verdict already attached. Non-darwin is [].
   * @returns {Promise<{label:string, file:string, active:string, args:string[], disabled:boolean,
   *   changeable:boolean, reason:string|null}[]>}
   */
  async function list() {
    if (platform !== 'darwin') return [];
    let names = [];
    try {
      names = await fsImpl.promises.readdir(directory);
    } catch {
      return []; // expected: no LaunchAgents directory is "no forwards", never a failed list
    }
    const out = [];
    for (const name of names) {
      if (!name.endsWith('.plist') && !name.endsWith('.plist.disabled')) continue;
      const parsed = await readPlist(path.join(directory, name));
      if (!parsed) continue;
      const argv = Array.isArray(parsed.ProgramArguments) ? parsed.ProgramArguments.map((a) => String(a)) : [];
      if (programBasename(argv[0]) !== 'ssh') continue;
      const label = labelOf(parsed, name);
      const verdict = classifySshPlist({ label, args: argv });
      out.push({
        label,
        file: name,
        active: activeFileName(name),
        args: argv,
        disabled: name.endsWith('.disabled'),
        changeable: verdict.changeable,
        reason: verdict.reason,
      });
    }
    return out;
  }

  /** The verdict for one label present in the directory, or null when it is not there. */
  async function entryFor(label) {
    const wanted = String(label || '').trim();
    if (!wanted) return null;
    return (await list()).find((row) => row.label === wanted) || null;
  }

  /** AWAIT an existence probe — never a synchronous stat on the request path (main-thread-lint). */
  async function pathExists(p) {
    try {
      await fsImpl.promises.access(p);
      return true;
    } catch {
      return false; // expected: an unreadable path is "not there", never a failed rename decision
    }
  }

  /**
   * Switch one forward on or off. Only ever `bootout`/`bootstrap`; a refused plist writes nothing.
   *
   * @param {string} label the LaunchAgent label (the `ssh_forward:<label>` row id minus its prefix)
   * @param {boolean} enabled true = bootstrapped + `.plist`, false = booted out + `.plist.disabled`
   * @returns {Promise<{ok:boolean, label?:string, enabled?:boolean, launchctl?:object, status?:number, error?:string}>}
   */
  async function set(label, enabled) {
    if (platform !== 'darwin') return { ok: false, status: 409, error: 'platform_unsupported' };
    const domainUid = Number.isInteger(uid) ? uid : await currentUserKey({ platform });
    const entry = await entryFor(label);
    if (!entry) return { ok: false, status: 404, error: 'forward_not_found' };
    if (!entry.changeable) return { ok: false, status: 409, error: entry.reason || 'managed_outside_ctm' };
    const activePath = path.join(directory, entry.active);
    const disabledPath = `${activePath}.disabled`;
    if (enabled === true) {
      if (await pathExists(disabledPath)) await renameReplace(disabledPath, activePath, { fs: fsImpl });
      const launchctl = await run('launchctl', ['bootstrap', `gui/${domainUid}`, activePath], LAUNCHCTL_TIMEOUT_MS);
      return { ok: true, label: entry.label, enabled: true, launchctl };
    }
    const launchctl = await run('launchctl', ['bootout', `gui/${domainUid}/${entry.label}`], LAUNCHCTL_TIMEOUT_MS);
    if (await pathExists(activePath)) await renameReplace(activePath, disabledPath, { fs: fsImpl });
    return { ok: true, label: entry.label, enabled: false, launchctl };
  }

  /** The read side's own truth for one label ('unknown' when the plist is not switchable/absent). */
  async function isEnabled(label) {
    const entry = await entryFor(label);
    if (!entry || !entry.changeable) return 'unknown';
    return entry.disabled ? 'off' : 'on';
  }

  return { list, set, isEnabled, dir: directory };
}

module.exports = {
  createForwardsAdapter,
  activeFileName,
  labelOf,
  LAUNCHCTL_VERBS,
  LAUNCH_AGENTS_DIRNAME,
};
