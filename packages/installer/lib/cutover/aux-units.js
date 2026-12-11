'use strict';

// The per-machine switch (lib/cutover/switch.js)
// moves the MAIN service from the legacy checkout to the new one. Each machine also runs OTHER user
// jobs whose definitions name the legacy checkout (e.g. `<legacy checkout>/<bin dir>/nightly-schedule.js`)
// or the legacy DATA home (e.g. `<legacy data home>/...`). This module is that step's engine: discover
// them, re-point the ones that are a pure prefix swap, and disable the rest for the owner checklist.
//
// THREE PURE-ISH STEPS, the same shape as lib/service-unit.js:
//
//   discoverAuxJobs({ platform, home, legacyRoots: [legacyCheckout, legacyHome], fs })
//     Scan the user unit dir (linux: <home>/.config/systemd/user/*.service|*.timer) or the LaunchAgents
//     dir (darwin: <home>/Library/LaunchAgents/*.plist) and return every job whose ExecStart /
//     WorkingDirectory / EnvironmentFile (linux) or ProgramArguments / WorkingDirectory (darwin) names
//     a path under one of `legacyRoots`. Only those keys are read: an `Environment=` line (linux) or
//     `EnvironmentVariables` dict (darwin) is never parsed, so no value can reach a job object, a plan,
//     a log line or a report. The main legacy service (brand.Legacy.serviceUnit / serviceLabel) and the
//     unit the switch installs for the new checkout (brand.current.checkoutServiceUnit / serviceLabel)
//     are excluded: the switch owns both.
//
//   planAuxSwitch(jobs, { platform, home, newCheckout, legacyCheckout, legacyHome, newDataHome, uid, fs, brand })
//     Per job, ONE step. A job whose legacy paths are ALL a pure prefix swap
//     legacyCheckout -> newCheckout AND whose swapped targets exist in the new checkout is `rewrite`:
//     its file is backed up (0600, in the switch's own state dir -- service-unit.js cutoverDir/
//     backupDir), the job is stopped/disabled, the unit/plist is rewritten in place with the swapped
//     paths, and the job is enabled/bootstrapped again. Every other job is `manual` with a `reason`
//     ('legacy-data-home': a path under the legacy DATA home; 'missing-in-new-checkout': the swapped
//     target does not exist; 'not-a-prefix-swap': a path under a legacy root that is not a prefix of the
//     checkout). A manual job is only stopped/disabled -- never rewritten -- and is listed for the owner
//     checklist. A per-instance relay client job is the one exception to the data-home rule: when it is
//     named like the relay client, runs `ctm-relay-client.js`, and its ONLY legacy references are
//     data-home paths under `<legacyHome>/data`, it is `rewrite` with `relayClient: true` -- its
//     `<old>/data` prefix is swapped onto the new data home, and it is stopped, rewritten and started
//     again EXACTLY like any other rewrite, so the definition the service manager has loaded is the new
//     one (leaving it enabled but untouched would leave the OLD ExecStart cached until a daemon-reload,
//     and the relay reconciler would report ok against the stale loaded job forever). The fresh process
//     retries the ingress socket until CTM serves it (Restart=always). On linux a
//     `.service` and its sibling `.timer` are one job (the timer is stopped and restarted with its
//     service; the timer names no path, so only the service is rewritten).
//
//   applyAuxSwitch(plan, { fs, exec, dryRun, log }) / rollbackAuxSwitch(plan, { fs, exec, dryRun, log })
//     `exec` is the switch's GUARDED exec (switch.js makeServiceExec): inside a sandbox it refuses
//     systemctl/launchctl unless CUTOVER_FAKE_SERVICE_BIN names the fakes, and it reaches the real
//     service manager only under --real-home. Nothing here runs a service command any other way, and a
//     dry run neither writes nor runs. The undo of a step is exactly its backup (bytes + the mode the
//     file had) plus the reverse command: a linux step re-enables the unit, a darwin step re-bootstraps
//     the label from the restored plist.
//
// INTENDED CALL FROM A NEW `aux` STEP (NOT wired in yet -- another change is being gated; the lead adds
// the step between `service` and `start` in switch.js's STEPS):
//
//   const legacyHome = from;                       // the migrator's --from (the legacy data home)
//   const jobs = auxUnits.discoverAuxJobs({ platform, home, legacyRoots: [legacySource, legacyHome], fs });
//   const plan = auxUnits.planAuxSwitch(jobs, {
//     platform, home, newCheckout: checkout, legacyCheckout: legacySource, legacyHome, uid, fs, brand,
//   });
//   // journal, recorded at 'started' (JSON-serializable and secret-free -- it carries PATHS, modes,
//   // commands and prefix replacements, never a file's bytes):
//   //   undo: { auxSwitch: plan }
//   // work:   auxUnits.applyAuxSwitch(plan, { fs, exec, log });
//   // runRollback: auxUnits.rollbackAuxSwitch(plan, { fs, exec, dryRun, log });
//   // report: plan.steps.filter((s) => s.action === 'manual') is the owner checklist.
//
// The three brand identifiers this module needs come from lib/brand.js; no owner job name, machine
// nickname, hostname or session id appears here (this file is published in the OSS export).

const nodeFs = require('node:fs');
const path = require('node:path');
// The one atomic-write implementation lives in the platform seam.
const { writeFileAtomicSync } = require('../../../shared/platform/fs-replace.js');
const { CURRENT, LEGACY } = require('../brand');
const { InstallError } = require('../layout');
const serviceUnit = require('../service-unit');

// The backup subdirectory of the switch's own state dir (service-unit.js backupDir): the service kit
// numbers its own backups at the top level, so the aux step keeps its files in a sibling directory.
const AUX_BACKUP_DIR_NAME = 'aux';
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

const LINUX_UNIT_EXTENSIONS = Object.freeze(['.service', '.timer']);
const DARWIN_UNIT_EXTENSIONS = Object.freeze(['.plist']);
// The ONLY keys this module reads. `Environment=` (linux) and `EnvironmentVariables` (darwin) are
// deliberately absent: a service definition may carry a secret, and nothing here may return one.
const LINUX_KEYS = Object.freeze(['ExecStart', 'WorkingDirectory', 'EnvironmentFile']);
const DARWIN_KEYS = Object.freeze(['ProgramArguments', 'WorkingDirectory']);

// Why a job is `manual` (never rewritten) -- a stable, reportable reason per job.
const MANUAL_REASONS = Object.freeze({
  DATA_HOME: 'legacy-data-home',
  MISSING_TARGET: 'missing-in-new-checkout',
  NOT_A_SWAP: 'not-a-prefix-swap',
});

// The per-instance relay client job (the bug this module's relay rule fixes): a linux systemd unit
// named `ctm-relay-client-<12 hex>.service`, or a launchd label under the brand's relay-client label
// (brand.js relayClientLabel, `local.ctm-relay-client`). Its program runs from a checkout and its ONLY
// legacy references are the data-home paths in its `--config/--state/--ingress/--policy` args. The
// data-home rule below would otherwise leave it `manual` (stopped and never rewritten), which loses
// phone access. A relay client rewrite instead swaps the `<old>/data` prefix onto the new data home
// and takes the SAME stop -> rewrite -> start path as any other rewrite, so the service manager
// reloads the definition it has loaded (linux `daemon-reload`, then `enable --now`; darwin
// `bootstrap`). That matters: leaving the job enabled but untouched would keep the OLD ExecStart (or
// plist) cached, and the relay reconciler would report ok against the stale loaded job forever. The
// fresh process retries the ingress socket until CTM serves it (Restart=always).
const RELAY_CLIENT_PROGRAM = 'ctm-relay-client.js';
const RELAY_CLIENT_LINUX_UNIT = /^ctm-relay-client-[0-9a-f]{12}\.service$/i;
// The subdirectory of the data home a relay client's own state lives under (`<data home>/data/relay/…`).
const RELAY_CLIENT_DATA_DIR = 'data';

// ---- paths -------------------------------------------------------------------------------------

function unitDirFor(platform, home) {
  return platform === 'linux'
    ? path.join(home, '.config', 'systemd', 'user')
    : path.join(home, 'Library', 'LaunchAgents');
}

function extensionsFor(platform) {
  return platform === 'linux' ? LINUX_UNIT_EXTENSIONS : DARWIN_UNIT_EXTENSIONS;
}

// True iff `child` is `parent` or lives under it. Both are already resolved absolute paths.
function inside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// The pure prefix swap legacyCheckout -> newCheckout, or null when `value` is not under the legacy
// checkout. This is the ONLY rewrite this module performs: a path that is not a prefix swap (a data
// home, or anything else) is a manual job, never a guess.
function swapPrefix(value, legacyCheckout, newCheckout) {
  const rel = path.relative(legacyCheckout, value);
  if (rel === '') return newCheckout;
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return path.join(newCheckout, rel);
}

// ---- the relay client job ----------------------------------------------------------------------

// The launchd labels a relay client job may carry: the brand's own relay-client label on each side
// (equal today). A per-instance label is that label plus a suffix, so a `startsWith` match is enough.
function relayClientLabels(brand) {
  const legacy = brand && brand.legacy && brand.legacy.relayClientLabel;
  const current = brand && brand.current && brand.current.relayClientLabel;
  return [legacy, current].filter((label) => typeof label === 'string' && label.length);
}

// The name test alone: a linux systemd unit `ctm-relay-client-<12 hex>.service`, or a launchd label
// starting with the brand's relay-client label.
function isRelayClientName(job, brand) {
  if (job.platform === 'linux') return RELAY_CLIENT_LINUX_UNIT.test(job.unit);
  const label = job.label || '';
  return relayClientLabels(brand).some((prefix) => label.startsWith(prefix));
}

// The replacements for a relay client job, or null when this is not one. A relay client job:
//   * is named like the relay client (isRelayClientName);
//   * runs `ctm-relay-client.js` (the program basename);
//   * has at least one legacy reference, and EVERY legacy reference is a data-home path under
//     `<legacyHome>/data` -- nothing else (a program under the legacy checkout is not this rule's job,
//     and keeps the existing `manual` classification).
// The rewrite swaps the legacy data-home prefix onto the new data home, so `<old>/data/relay/…`
// becomes `<newDataHome>/data/relay/…`.
function relayClientReplacements(job, { legacyHome, newDataHome, brand }) {
  if (!legacyHome || !newDataHome) return null;
  if (!isRelayClientName(job, brand)) return null;
  if (!job.paths.some((entry) => path.basename(entry.value) === RELAY_CLIENT_PROGRAM)) return null;
  if (!job.legacy.length) return null;
  const dataDir = path.join(legacyHome, RELAY_CLIENT_DATA_DIR);
  if (!job.legacy.every((entry) => inside(dataDir, entry.value))) return null;
  const replacements = [];
  for (const entry of job.legacy) {
    const to = swapPrefix(entry.value, legacyHome, newDataHome);
    if (to === null) return null; // not under the legacy home at all: never the relay rule's job
    if (!replacements.some((item) => item.from === entry.value)) replacements.push({ from: entry.value, to });
  }
  return replacements;
}

// The basenames the switch owns: the legacy main service and the unit it installs for the new
// checkout. Both spellings are brand-derived, never written out here.
function excludedNames(platform, brand) {
  const { legacy, current } = brand;
  if (platform === 'linux') {
    return new Set([legacy.serviceUnit, current.serviceUnit, current.checkoutServiceUnit].filter(Boolean));
  }
  return new Set([
    legacy.serviceLabel && `${legacy.serviceLabel}.plist`,
    current.serviceLabel && `${current.serviceLabel}.plist`,
  ].filter(Boolean));
}

// ---- reading the allowed keys ------------------------------------------------------------------

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function xmlUnescape(text) {
  return String(text)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

// systemd's own word splitting, near enough for the shapes these units use: double-quoted and
// single-quoted runs survive as one word, bare whitespace separates the rest.
function systemdWords(value) {
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|([^\s"']+)/g;
  let match = re.exec(value);
  while (match !== null) {
    tokens.push(match[1] !== undefined ? match[1] : (match[2] !== undefined ? match[2] : match[3]));
    match = re.exec(value);
  }
  return tokens;
}

// The linux keys this module reads, as raw values: `ExecStart=...` (one per unit), `WorkingDirectory=`
// and `EnvironmentFile=` (the `-` optional-file prefix is stripped later). A line continuation is
// deliberately not followed -- these units are one-line-per-key by construction -- and every other
// key, `Environment=` above all, is never looked at.
function linuxKeyValues(text) {
  const out = [];
  for (const line of String(text).split(/\r\n|\n|\r/)) {
    const match = /^\s*([A-Za-z][A-Za-z0-9]*)\s*=\s*(.*)$/.exec(line);
    if (!match || !LINUX_KEYS.includes(match[1])) continue;
    out.push({ key: match[1], raw: match[2].trim() });
  }
  return out;
}

// The darwin keys this module reads, as raw values. The plist shape is the one this kit's own
// renderer (service-unit.js plistContent) writes, plus the owners' hand-written ones: an
// `<array><string>…</string></array>` for ProgramArguments and a single `<string>` for
// WorkingDirectory. `EnvironmentVariables` is never matched.
function darwinKeyValues(text) {
  const out = [];
  const programArguments = new RegExp(`<key>\\s*ProgramArguments\\s*</key>\\s*<array>([\\s\\S]*?)</array>`).exec(text);
  if (programArguments) {
    const stringRe = /<string>([\s\S]*?)<\/string>/g;
    let match = stringRe.exec(programArguments[1]);
    while (match !== null) {
      out.push({ key: 'ProgramArguments', raw: xmlUnescape(match[1]).trim() });
      match = stringRe.exec(programArguments[1]);
    }
  }
  const workingDirectory = new RegExp(`<key>\\s*WorkingDirectory\\s*</key>\\s*<string>([\\s\\S]*?)</string>`).exec(text);
  if (workingDirectory) out.push({ key: 'WorkingDirectory', raw: xmlUnescape(workingDirectory[1]).trim() });
  return out;
}

function keyValuesFor(platform, text) {
  return platform === 'linux' ? linuxKeyValues(text) : darwinKeyValues(text);
}

// Every absolute path the allowed keys name, as `{ key, value }`. `%h` is expanded to `home` (systemd's
// own home specifier) and a leading `-` (EnvironmentFile's "may be missing" prefix) is dropped; a
// non-absolute token (a bare binary on PATH, an argv flag) is not a path here.
function namedPaths({ platform, text, home }) {
  const out = [];
  for (const entry of keyValuesFor(platform, text)) {
    const tokens = entry.key === 'WorkingDirectory' ? [entry.raw] : systemdWords(entry.raw);
    for (const token of tokens) {
      // EnvironmentFile's leading `-` ("may be missing") comes off before the specifier is expanded.
      const bare = entry.key === 'EnvironmentFile' ? token.replace(/^[-@+]/, '') : token;
      const value = bare.startsWith('%h') ? path.join(home, bare.slice(2)) : bare;
      if (!path.isAbsolute(value)) continue;
      out.push({ key: entry.key, value: path.normalize(value) });
    }
  }
  return out;
}

// ---- discovery ---------------------------------------------------------------------------------

/**
 * Every user job under this machine's unit directory whose service definition names a path under one
 * of `legacyRoots`. Reads ONLY LINUX_KEYS / DARWIN_KEYS, returns only those (names and path values),
 * and never a value out of `Environment=` / `EnvironmentVariables`.
 *
 * @returns {{id, platform, unit, label, file, companion, paths, legacy}[]} sorted by file name.
 */
function discoverAuxJobs({ platform, home, legacyRoots = [], fs = nodeFs, brand = { legacy: LEGACY, current: CURRENT } } = {}) {
  if (platform !== 'linux' && platform !== 'darwin') {
    throw new InstallError(`no aux-job discovery for platform ${platform}; only linux and darwin are supported`);
  }
  if (!home) throw new InstallError('discoverAuxJobs needs a home directory');
  const dir = unitDirFor(platform, home);
  const roots = legacyRoots.filter(Boolean).map((root) => path.resolve(String(root)));
  const excluded = excludedNames(platform, brand);
  const extensions = extensionsFor(platform);

  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    // HANDLE: no unit directory at all is the clean case -- this machine has no user jobs.
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return [];
    throw error; // RETHROW: EACCES must not read as "no jobs"
  }

  const jobs = [];
  for (const name of [...names].sort()) {
    if (!extensions.some((extension) => name.endsWith(extension))) continue;
    if (excluded.has(name)) continue;
    const file = path.join(dir, name);
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      // expected: removed (or made unreadable) between readdir and read; a name we cannot read names
      // no path, so it cannot be a job here.
      if (error && (error.code === 'ENOENT' || error.code === 'EISDIR')) continue;
      throw error; // RETHROW: EACCES on a unit file must be reported, not silently skipped
    }
    const named = namedPaths({ platform, text, home });
    const legacy = named
      .filter((entry) => roots.some((root) => inside(root, entry.value)))
      .map((entry) => ({ ...entry, root: roots.find((root) => inside(root, entry.value)) }));
    if (!legacy.length) continue;
    const label = platform === 'darwin' ? name.replace(/\.plist$/, '') : null;
    jobs.push({
      id: name,
      platform,
      unit: platform === 'linux' ? name : label,
      label,
      file,
      companion: null,
      paths: named,
      legacy,
    });
  }

  // linux: a `.service` and its sibling `.timer` are one job. The timer names no path of its own (it
  // reaches its service through `Unit=`), so it is attached to the service it triggers and moves with it.
  if (platform === 'linux') {
    for (const job of jobs) {
      if (!job.unit.endsWith('.service')) continue;
      const timer = `${job.unit.slice(0, -'.service'.length)}.timer`;
      if (excluded.has(timer)) continue;
      const timerPath = path.join(dir, timer);
      if (fs.existsSync(timerPath)) job.companion = { unit: timer, file: timerPath };
    }
  }
  return jobs;
}

// ---- planning ----------------------------------------------------------------------------------

function stopCommandsFor({ platform, unit, label, uid }) {
  if (platform === 'linux') return [{ file: 'systemctl', args: ['--user', 'disable', '--now', unit] }];
  return [{ file: 'launchctl', args: ['bootout', `gui/${uid}/${label}`] }];
}

function startCommandsFor({ platform, unit, label, uid, file }) {
  if (platform === 'linux') {
    return [
      { file: 'systemctl', args: ['--user', 'daemon-reload'] },
      { file: 'systemctl', args: ['--user', 'enable', '--now', unit] },
    ];
  }
  return [{ file: 'launchctl', args: ['bootstrap', `gui/${uid}`, file] }];
}

// The inverse of stopCommandsFor: what a rollback runs after the original bytes are back.
function undoCommandsFor({ platform, unit, label, uid, file }) {
  if (platform === 'linux') {
    return [
      { file: 'systemctl', args: ['--user', 'daemon-reload'] },
      { file: 'systemctl', args: ['--user', 'enable', '--now', unit] },
    ];
  }
  return [{ file: 'launchctl', args: ['bootstrap', `gui/${uid}`, file] }];
}

// `value` with the from-path replaced only where it is a whole path token: a following path character
// (`/ . _ - alnum`) means a longer path, not a match.
function swapPaths(text, replacements) {
  let out = String(text);
  for (const { from, to } of replacements) {
    out = out.replace(new RegExp(`${escapeRegExp(from)}(?![A-Za-z0-9_./-])`, 'g'), to);
  }
  return out;
}

// The mode a definition file has NOW, read before any write so a rollback restores the mode it HAD.
// Refuses rather than plans a write against a file this run cannot restore.
function definitionMode(job, fs) {
  try {
    return fs.statSync(job.file).mode & 0o777;
  } catch (error) {
    // REPORT: the definition vanished (or became unreadable) between discovery and planning.
    throw new InstallError(`aux job ${job.unit} is no longer readable: ${error && error.message ? error.message : error}`);
  }
}

function planJob(job, { platform, newCheckout, legacyCheckout, legacyHome, newDataHome, uid, fs, brand }) {
  const unit = job.unit;
  const label = job.label;
  const commandCtx = { platform, unit, label, uid, file: job.file };
  const stopCommands = stopCommandsFor(commandCtx);
  const undoCommands = undoCommandsFor(commandCtx);
  const timerCommands = job.companion
    ? {
      stop: platform === 'linux' ? [{ file: 'systemctl', args: ['--user', 'disable', '--now', job.companion.unit] }] : [],
      start: platform === 'linux' ? [{ file: 'systemctl', args: ['--user', 'enable', '--now', job.companion.unit] }] : [],
    }
    : { stop: [], start: [] };
  const base = {
    id: job.id,
    platform,
    unit,
    label,
    file: job.file,
    companion: job.companion,
    legacy: job.legacy,
    replacements: [],
    stopCommands: [...stopCommands, ...timerCommands.stop],
    startCommands: [],
    undoCommands: [...undoCommands, ...timerCommands.start],
    // Filled by applyAuxSwitch: [{ path, backup, mode, moved }]. `mode` is the ORIGINAL mode.
    backups: [],
  };

  // The per-instance relay client: the data-home rule below would leave it `manual` (stopped, never
  // rewritten), which loses phone access. Rewrite its data-home paths onto the new data home and take
  // the SAME stop -> rewrite -> start path as any other rewrite, so the loaded definition is the new
  // one. (Leaving it enabled but untouched would keep the OLD ExecStart/plist cached and the relay
  // reconciler would report ok against the stale job forever.)
  const relayReplacements = relayClientReplacements(job, { legacyHome, newDataHome, brand });
  if (relayReplacements) {
    return {
      ...base,
      action: 'rewrite',
      reason: null,
      relayClient: true,
      replacements: relayReplacements,
      backup: { path: job.file, mode: definitionMode(job, fs) },
      // Exactly a normal rewrite: stop, rewrite in place, reload + enable --now / bootstrap. darwin
      // moves the plist into the backup dir like any rewrite. The base stop/timer/undo commands above
      // are kept; only startCommands is added here.
      moveAside: platform === 'darwin',
      startCommands: [...startCommandsFor(commandCtx), ...timerCommands.start],
    };
  }

  const dataHome = job.legacy.filter((entry) => legacyHome && inside(legacyHome, entry.value));
  if (dataHome.length) {
    return {
      ...base,
      action: 'manual',
      reason: MANUAL_REASONS.DATA_HOME,
      // Never rewritten, never re-enabled: the owner checklist owns it.
      backup: null,
      detail: `names the legacy data home: ${dataHome.map((entry) => entry.value).join(', ')}`,
    };
  }
  const replacements = [];
  const missing = [];
  for (const entry of job.legacy) {
    const to = swapPrefix(entry.value, legacyCheckout, newCheckout);
    if (to === null) {
      return {
        ...base,
        action: 'manual',
        reason: MANUAL_REASONS.NOT_A_SWAP,
        backup: null,
        detail: `${entry.key} ${entry.value} is not under the legacy checkout ${legacyCheckout}`,
      };
    }
    if (!fs.existsSync(to)) missing.push(to);
    if (!replacements.some((item) => item.from === entry.value)) replacements.push({ from: entry.value, to });
  }
  if (missing.length) {
    return {
      ...base,
      action: 'manual',
      reason: MANUAL_REASONS.MISSING_TARGET,
      backup: null,
      detail: `no such path in the new checkout: ${missing.join(', ')}`,
    };
  }
  // The mode is read before the write, so the rollback restores the mode the file HAD.
  return {
    ...base,
    action: 'rewrite',
    reason: null,
    replacements,
    backup: { path: job.file, mode: definitionMode(job, fs) },
    // darwin: launchd has no "disable" that keeps the definition loadable, so the plist is MOVED into
    // the backup dir and the rewritten one written in its place; linux keeps the unit file, disabled.
    moveAside: platform === 'darwin',
    startCommands: [...startCommandsFor(commandCtx), ...timerCommands.start],
  };
}

/**
 * One step per job. Pure: it reads the filesystem (existence of the swapped targets, each file's
 * mode) and writes/runs nothing. The result is JSON-serializable and carries no file contents.
 *
 * @returns {{platform, home, newCheckout, legacyCheckout, backupDir, steps: object[]}}
 */
function planAuxSwitch(jobs, { platform, home, newCheckout, legacyCheckout, legacyHome = null, newDataHome = null, uid = 0, fs = nodeFs, brand = { legacy: LEGACY, current: CURRENT } } = {}) {
  if (platform !== 'linux' && platform !== 'darwin') {
    throw new InstallError(`no aux-job planner for platform ${platform}; only linux and darwin are supported`);
  }
  if (!home || !newCheckout || !legacyCheckout) {
    throw new InstallError('planAuxSwitch needs home, newCheckout and legacyCheckout');
  }
  const homeResolved = path.resolve(String(home));
  // The new data home the rewritten relay client's data paths land in: the caller's own value when it
  // passes one, else the new brand's home dir under `home` (`<home>/<current home dir>`, the same
  // `<homeDirName>/data` placement the env step's pool file uses). No brand.current home dir keeps the
  // relay rule off.
  const currentHomeDir = brand && brand.current && brand.current.homeDirName;
  const resolved = {
    platform,
    newCheckout: path.resolve(String(newCheckout)),
    legacyCheckout: path.resolve(String(legacyCheckout)),
    legacyHome: legacyHome ? path.resolve(String(legacyHome)) : null,
    newDataHome: newDataHome ? path.resolve(String(newDataHome)) : (currentHomeDir ? path.join(homeResolved, currentHomeDir) : null),
    uid,
    fs,
    brand,
  };
  // The retired-legacy drop-in descriptor. The aux step runs AFTER the service step,
  // which is what already ran `disable --now <legacyUnit>`, so writing it here is exactly "after
  // disable"; the rollback deletes it before the service step's undo re-enables the legacy unit
  // (STEPS is walked in reverse: aux before service). Linux only — darwin has no drop-in.
  //
  // Only when the legacy unit is ACTUALLY installed: a box with no legacy unit has nothing to retire,
  // and writing an empty `<legacyUnit>.d/` for it would leave a stray directory (and an extra
  // `daemon-reload`) on every switch. The service step keeps the legacy unit on disk (it only disables
  // it), so a real cutover always sees the file here.
  const legacyUnit = brand && brand.legacy ? brand.legacy.serviceUnit : null;
  const legacyUnitPath = legacyUnit ? path.join(unitDirFor(platform, homeResolved), legacyUnit) : null;
  const dropIn = platform === 'linux' && legacyUnitPath && fs.existsSync(legacyUnitPath)
    ? serviceUnit.retiredLegacyDropIn({
        home: homeResolved,
        legacyUnit,
        checkoutUnit: brand && brand.current ? brand.current.checkoutServiceUnit : null,
      })
    : { path: null, content: null };
  const retireLegacy = dropIn.path
    ? {
        ...dropIn,
        // Recorded so the rollback can put the tree back byte-for-byte: remove the `.d` dir it created
        // (ONLY when it created it, and only while it is empty).
        dirCreated: !fs.existsSync(path.dirname(dropIn.path)),
      }
    : null;
  return {
    platform,
    home: homeResolved,
    newCheckout: resolved.newCheckout,
    legacyCheckout: resolved.legacyCheckout,
    backupDir: path.join(serviceUnit.backupDir(home, brand.current), AUX_BACKUP_DIR_NAME),
    retireLegacy,
    steps: (jobs || []).map((job) => planJob(job, resolved)),
  };
}

// ---- effects -----------------------------------------------------------------------------------

// tmp + rename, so a crash mid-write never leaves a half-written service definition behind.
function writeAtomic(fs, file, content, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // The write+fsync+rename is the one implementation in packages/shared/platform/fs-replace.js; the injected
  // `fs` is threaded through so every effect still goes through the caller's filesystem.
  writeFileAtomicSync(file, content, { mode, fs });
  // open(2) masks the mode with the umask; a service definition lands at ITS OWN mode whatever the
  // caller's umask is (0600 here, like lib/service-unit.js).
  if (typeof fs.chmodSync === 'function') fs.chmodSync(file, mode);
}

function describe(step) {
  return step.action === 'rewrite'
    ? `rewrite ${step.unit} -> ${step.replacements.map((item) => item.to).join(', ')}`
    : `manual (${step.reason}) ${step.unit}`;
}

/**
 * Apply a plan: per step, back the definition up (0600, in the switch's own state dir), stop+disable
 * the job (with its timer, on linux), rewrite it in place when it is a `rewrite` step, then enable it
 * again. Every command goes through the injected `exec` -- the switch's guarded one in production --
 * and a dry run neither writes nor runs.
 */
function applyAuxSwitch(plan, { fs = nodeFs, exec = () => {}, dryRun = false, log = () => {} } = {}) {
  const retireLegacy = plan.retireLegacy && plan.retireLegacy.path ? plan.retireLegacy : null;
  if (dryRun) {
    for (const step of plan.steps) {
      log(`would ${describe(step)}`);
      if (step.backup) log(`would back up ${step.backup.path} (0600, mode ${step.backup.mode.toString(8)})`);
      for (const command of [...step.stopCommands, ...step.startCommands]) log(`would run: ${command.file} ${command.args.join(' ')}`);
    }
    if (retireLegacy) log(`would write ${retireLegacy.path} (0600) and run systemctl --user daemon-reload`);
    return { ok: true, dryRun: true, steps: plan.steps.map((step) => ({ id: step.id, action: step.action, reason: step.reason, wrote: [] })) };
  }
  fs.mkdirSync(plan.backupDir, { recursive: true, mode: DIR_MODE });
  const applied = [];
  plan.steps.forEach((step, index) => {
    // The ORIGINAL bytes are read before anything moves (a darwin step renames the file away).
    const original = step.action === 'rewrite' ? fs.readFileSync(step.file, 'utf8') : null;
    if (step.backup) {
      const dest = path.join(plan.backupDir, `${index}-${path.basename(step.backup.path)}`);
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: DIR_MODE });
      if (step.moveAside) {
        fs.renameSync(step.backup.path, dest);
      } else {
        fs.copyFileSync(step.backup.path, dest);
      }
      if (typeof fs.chmodSync === 'function') fs.chmodSync(dest, FILE_MODE);
      step.backups = [{ path: step.backup.path, backup: dest, mode: step.backup.mode, moved: Boolean(step.moveAside) }];
      log(`backed up ${step.backup.path} -> ${dest}`);
    }
    serviceUnit.runCommands(exec, step.stopCommands, { log });
    if (step.action === 'rewrite') {
      writeAtomic(fs, step.file, swapPaths(original, step.replacements), FILE_MODE);
      log(`rewrote ${step.file}`);
      serviceUnit.runCommands(exec, step.startCommands, { log });
    } else {
      log(`left ${step.file} disabled and unrewritten (${step.reason})`);
    }
    applied.push({
      id: step.id,
      action: step.action,
      reason: step.reason,
      wrote: step.action === 'rewrite' ? [step.file] : [],
      backups: step.backups,
    });
  });
  // Retire the legacy unit AFTER the jobs above are stopped/rewritten (all of this runs after the
  // service step's `disable --now <legacyUnit>`), then reload so systemd reads the drop-in now.
  if (retireLegacy) {
    writeAtomic(fs, retireLegacy.path, retireLegacy.content, FILE_MODE);
    serviceUnit.runCommands(exec, [{ file: 'systemctl', args: ['--user', 'daemon-reload'] }], { log });
    log(`wrote ${retireLegacy.path}; the legacy unit can no longer start while the new checkout is enabled`);
  }
  return { ok: true, dryRun: false, steps: applied };
}

/**
 * Undo an applied plan, in reverse: put each definition's original bytes AND mode back, then re-enable
 * / re-bootstrap the job (with its timer, on linux). Idempotent on a plan that was never applied: a
 * missing backup is reported, not an error.
 *
 * The backup location is DERIVED from the plan (`<backupDir>/<index>-<basename>`, the same path
 * applyAuxSwitch used), not read out of `step.backups`: a rollback usually runs in a LATER process
 * that read the plan back out of the switch journal, where the in-memory `backups` array apply filled
 * never survived.
 */
function rollbackAuxSwitch(plan, { fs = nodeFs, exec = () => {}, dryRun = false, log = () => {} } = {}) {
  const indexed = plan.steps.map((step, index) => ({ step, index }));
  const retireLegacy = plan.retireLegacy && plan.retireLegacy.path ? plan.retireLegacy : null;
  if (dryRun) {
    for (const { step, index } of [...indexed].reverse()) {
      for (const entry of backupEntries(plan, step, index)) log(`would restore ${entry.path} <- ${entry.backup} (mode ${entry.mode.toString(8)})`);
      for (const command of step.undoCommands) log(`would run: ${command.file} ${command.args.join(' ')}`);
    }
    if (retireLegacy) log(`would delete ${retireLegacy.path} and run systemctl --user daemon-reload`);
    return { ok: true, dryRun: true, steps: [] };
  }
  // Delete the drop-in FIRST, before the service step's undo re-enables the legacy unit (the
  // reverse walk reaches `service` after `aux`), so the re-enabled unit can start again. Then reload.
  if (retireLegacy) {
    fs.rmSync(retireLegacy.path, { force: true });
    // Restore the tree exactly: remove the `.d` directory apply created, but ONLY when it created it
    // (dirCreated) and only while it is empty — the operator's own drop-ins in a pre-existing dir stay.
    if (retireLegacy.dirCreated) {
      try { fs.rmdirSync(path.dirname(retireLegacy.path)); } catch { /* HANDLE: a non-empty or already-gone dir is left alone */ }
    }
    serviceUnit.runCommands(exec, [{ file: 'systemctl', args: ['--user', 'daemon-reload'] }], { log });
    log(`removed ${retireLegacy.path}; the legacy unit can start again`);
  }
  const undone = [];
  for (const { step, index } of [...indexed].reverse()) {
    for (const entry of backupEntries(plan, step, index)) {
      if (!fs.existsSync(entry.backup)) {
        log(`no backup at ${entry.backup}; nothing to restore for ${step.unit}`);
        continue;
      }
      fs.mkdirSync(path.dirname(entry.path), { recursive: true });
      fs.copyFileSync(entry.backup, entry.path);
      if (Number.isInteger(entry.mode) && typeof fs.chmodSync === 'function') fs.chmodSync(entry.path, entry.mode);
      log(`restored ${entry.path}`);
    }
    serviceUnit.runCommands(exec, step.undoCommands, { log });
    undone.push(step.id);
  }
  return { ok: true, dryRun: false, steps: undone };
}

// What this step's backup file is: the recorded entry when apply ran in THIS process, else the
// deterministic path applyAuxSwitch would have used (a plan read back out of the journal).
function backupEntries(plan, step, index) {
  if (Array.isArray(step.backups) && step.backups.length) return step.backups;
  if (!step.backup) return [];
  return [{
    path: step.backup.path,
    backup: path.join(plan.backupDir, `${index}-${path.basename(step.backup.path)}`),
    mode: step.backup.mode,
  }];
}

module.exports = {
  AUX_BACKUP_DIR_NAME,
  LINUX_KEYS,
  DARWIN_KEYS,
  MANUAL_REASONS,
  RELAY_CLIENT_PROGRAM,
  retiredLegacyDropIn: serviceUnit.retiredLegacyDropIn,
  isRelayClientName,
  unitDirFor,
  swapPrefix,
  swapPaths,
  namedPaths,
  discoverAuxJobs,
  planAuxSwitch,
  applyAuxSwitch,
  rollbackAuxSwitch,
};
