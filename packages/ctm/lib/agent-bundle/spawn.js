'use strict';

/**
 * The BOX side of "the
 * session spawns with the hub's bundle".
 *
 * A hub-created session has a `sessions/<id>.json` record and the hub's bundle is materialized
 * in the store. A box with EXACTLY ONE hub pointer also applies that hub's bundle to a session
 * with no record at all — the pre-fix hub-created sessions (and box-local creates on a one-hub box)
 * cannot otherwise be told apart from a local create. This module turns the store's
 * resolution of that bundle into argv/env for ONE spawn. Nothing here is persisted: the `--add-dir`
 * pair and CLAUDE_CODE_PLUGIN_DIRS live only in the argv/env handed to `_spawnSessionPty`, so a
 * restore re-resolves the hub's CURRENT tree instead of replaying a stale path.
 *
 * Measured:
 *   `claude --add-dir <treeDir>/claude`         loads `<treeDir>/claude/.claude/skills/*` bare-named
 *   `CLAUDE_CODE_PLUGIN_DIRS=<treeDir>/plugins` loads every plugin folder under it (parent form)
 * A missing `<treeDir>/plugins` is harmless to Claude (measured), so nothing here stats the
 * filesystem — the transform stays PURE and unit-testable.
 *
 * (argv placement): `--add-dir` is VARIADIC — it swallows every following positional until the
 * next option (tests/worker-launch-argv.test.js:206-208,231). Inserted before a positional prompt it
 * would eat that prompt, so the pair goes immediately before the FIRST option token of the argv (and
 * at the end when the argv has no option token at all).
 */

const os = require('node:os');
const path = require('node:path');
const fsPromises = require('node:fs').promises;
// The Claude folder pre-trust writer. It only pulls `node:fs`.promises and ./env-flags at load
// (its Memda client-config requires are lazy inside its own functions), so this adds no cycle —
// verified with `node ../../tools/dependency-lint.js --config lint/dependency-rules.json`.
const { ensureClaudeFoldersTrust } = require('../claude-folder-trust');
const { createEnvFlags } = require('../env-flags');

// The directory CTM writes every
// delegated worker's report into — lib/session-create/delegate-worker/parts/01-read-worker.js:94
// resolves `<dataDir>/worker-reports` — is the one directory a LEAD reads a file from that is not
// already a working directory of its own session, and Claude Code 2.1.328 answers a read outside them
// with its one-time "Read outside the working directories" dialog (which parks a program lane until
// somebody answers it). `--add-dir` counts as a working directory, so every Claude LEAD launch carries
// it and the read never reaches the dialog.
//
// NOT for a worker: a worker writes its report, it does not read its peers', so its argv
// stays byte-for-byte what it was.
const LEAD_REPORTS_ADD_DIR_FLAG = 'CTM_LEAD_REPORTS_ADD_DIR';
const LEAD_REPORTS_DIR_NAME = 'worker-reports';

function noopWarn() {}

/**
 * `<dataDir>/worker-reports`, resolved absolute, or null when it does not apply (the flag is
 * off, or no data dir is known). PURE — path arithmetic only, never a stat; creating the directory is
 * `ensureLeadReportsDir`'s job, so `applyAgentBundleToSpawn` stays a pure transform.
 *
 * The flag is read from the CTM process env by default, the same way `CTM_CLAUDE_FOLDER_TRUST` is
 * read; a caller holding the LAUNCH env passes it so the launch decides.
 *
 * @param {{dataDir?: string, env?: object}} [o]
 * @returns {string|null}
 */
function leadReportsDir({ dataDir, env = process.env } = {}) {
  if (!createEnvFlags({ env: env || {}, warn: noopWarn }).boolFlag(LEAD_REPORTS_ADD_DIR_FLAG, true)) return null;
  const base = typeof dataDir === 'string' ? dataDir.trim() : '';
  if (!base) return null;
  return path.resolve(base, LEAD_REPORTS_DIR_NAME);
}

/**
 * Create the directory `leadReportsDir` names (recursive), and hand it back — or null when it
 * does not apply or could not be created.
 *
 * ASYNC on purpose: `mkdirSync` here would be a NEW unledgered main-thread sync-io site
 * (bin/main-thread-lint.js scans lib/**), and this module is a require()-able lib. Never throws and
 * never blocks a launch: a failure is REPORTed through `report(event, details)` and costs only the
 * directory (the argv then keeps today's shape, and the dialog can still appear).
 *
 * @param {{dataDir?: string, env?: object, report?: (event: string, details: object) => void}} [o]
 * @returns {Promise<string|null>}
 */
async function ensureLeadReportsDir({ dataDir, env = process.env, report } = {}) {
  const dir = leadReportsDir({ dataDir, env });
  if (!dir) return null;
  try {
    await fsPromises.mkdir(dir, { recursive: true });
  } catch (error) {
    // REPORT: an uncreatable directory costs the add-dir pair, never the launch.
    if (typeof report === 'function') {
      report('lead-reports-dir-failed', {
        message: String((error && (error.code || error.message)) || error).slice(0, 200),
      });
    }
    return null;
  }
  return dir;
}

/** Everything from the first `-`-prefixed token on is "option territory" as far as the insertion helpers are concerned. */
function _isOptionToken(value) {
  return typeof value === 'string' && value.startsWith('-');
}

/**
 * `launchArgs` with `['--add-dir', dir]` inserted before its first option token (appended when
 * there is none). Every original token keeps its relative order; a fresh array is always returned.
 *
 * @param {string[]} launchArgs
 * @param {string} dir
 * @returns {string[]}
 */
function insertAddDir(launchArgs, dir) {
  return insertAddDirs(launchArgs, [dir]);
}

/**
 * For SEVERAL directories at once: every `['--add-dir', dir]` pair goes in front of the first
 * option token, in the order given, so the base folder stays first and no pair is ever separated from
 * the next by a positional (which the variadic `--add-dir` would swallow).
 *
 * @param {string[]} launchArgs
 * @param {string[]} dirs
 * @returns {string[]}
 */
function insertAddDirs(launchArgs, dirs) {
  const args = Array.isArray(launchArgs) ? launchArgs : [];
  const tokens = dirs.flatMap((dir) => ['--add-dir', dir]);
  if (tokens.length === 0) return [...args];
  const at = args.findIndex(_isOptionToken);
  return at === -1 ? [...args, ...tokens] : [...args.slice(0, at), ...tokens, ...args.slice(at)];
}

/**
 * `launchArgs` with
 * `['--plugin-dir', dir]` inserted before its first option token (appended when there is none) —
 * the same placement rule as `insertAddDir`, and for the same reason: our dir must never be left
 * where a variadic option would swallow it. A fresh array is always returned.
 *
 * @param {string[]} launchArgs
 * @param {string} dir
 * @returns {string[]}
 */
function insertPluginDir(launchArgs, dir) {
  const args = Array.isArray(launchArgs) ? launchArgs : [];
  const tokens = ['--plugin-dir', dir];
  const at = args.findIndex(_isOptionToken);
  return at === -1 ? [...args, ...tokens] : [...args.slice(0, at), ...tokens, ...args.slice(at)];
}

/** The ctm plugin dir of the boot-materialised tree, or null. Lazy: the boot step may not have
 *  run yet (a launch then proceeds without the flag, which lib/managed-skills-boot.js reports). */
function resolveCtmPluginDir() {
  const plugin = require('../ctm-plugin');
  if (!plugin.ctmPluginEnabled()) return null;
  const tree = plugin.getCtmPluginTree();
  return (tree && tree.claudePluginDir) || null;
}

function resolvedPluginDir(ctmPluginDir) {
  if (ctmPluginDir === undefined) return resolveCtmPluginDir();
  return typeof ctmPluginDir === 'string' && ctmPluginDir !== '' ? ctmPluginDir : null;
}

/**
 * `<cwd>` expressed POSIX-relative to `<homeDir>`, or '' when that is meaningless (either side
 * missing, or cwd outside home). PURE: `path.relative` is arithmetic on two strings, never a stat.
 */
function _homeRelativeCwd(homeDir, cwd) {
  const from = typeof homeDir === 'string' ? homeDir : '';
  const to = typeof cwd === 'string' ? cwd : '';
  if (!from || !to) return '';
  const rel = path.relative(from, to).split(path.sep).join('/');
  if (!rel || rel.startsWith('../') || rel === '..' || rel.startsWith('/')) return '';
  return rel;
}

/**
 * The bundle's argv/env contribution for THIS spawn, plus the ctm plugin dir every
 * non-worker Claude LEAD launch carries.
 *
 * PURE: the inputs are never mutated and the identity (`applied:false`, the caller's own objects) is
 * returned for every case that is not a Claude spawn with a resolved bundle and/or plugin dir — a
 * `null` bundle, and every non-Claude agent (Codex has no session-scoped skills lever; installs
 * instead). `applied` keeps its meaning ("bundle applied"); `ctmPluginApplied` is the new,
 * independent bit. A worker launch (no Memda MCP, so no /sa or /delegate) gets neither.
 *
 * The plugin pair is inserted FIRST so the bundle's own `--add-dir` pair lands immediately ahead of
 * it: `... --add-dir <tree>/claude --plugin-dir <ctm> <first option> ...`.
 *
 * A repo-scoped item is
 * cwd-conditional, so this transform also receives the SPAWN's `cwd` and the box's `homeDir` and adds
 * one `--add-dir <treeDir>/projects/<rel>` per repo root the session's cwd actually sits in. Still
 * PURE — the roots come from the manifest (store.js), never from a stat here — and `projectRoots` on
 * the result names exactly the roots that matched, so the caller can report them.
 *
 * @param {{launchArgs?: string[], spawnEnv?: object, agentType?: string,
 *   bundle?: ?{treeDir: string, projectRoots?: string[]}, agentRole?: string, ctmPluginDir?: ?string,
 *   cwd?: string, homeDir?: string, dataDir?: string}} spawn
 * @returns {{launchArgs: string[], spawnEnv: object, applied: boolean, ctmPluginApplied: boolean,
 *   projectRoots: string[]}}
 */
function applyAgentBundleToSpawn({ launchArgs, spawnEnv, agentType, bundle, agentRole, ctmPluginDir, cwd = '', homeDir = '', dataDir = '' }) {
  if (agentType !== 'claude') return { launchArgs, spawnEnv, applied: false, ctmPluginApplied: false, projectRoots: [] };
  const treeDir = bundle && typeof bundle === 'object' ? String(bundle.treeDir == null ? '' : bundle.treeDir) : '';
  const pluginDir = agentRole === 'worker' ? null : resolvedPluginDir(ctmPluginDir);
  // The same role gate as the plugin dir — a lead gets the report directory, a worker
  // never does. `dataDir` is explicit rather than resolved here: this transform is PURE, and a caller
  // that does not know the data dir keeps today's argv byte for byte. The directory itself is created
  // and pre-trusted by the launch plan's own trust step (lib/launch-plan-worker.js#runClaudeTrustStep),
  // which runs before this transform does.
  const reportsDir = agentRole === 'worker' ? null : leadReportsDir({ dataDir });
  const reportsDirs = reportsDir ? [reportsDir] : [];
  const args = pluginDir ? insertPluginDir(launchArgs, pluginDir) : launchArgs;
  if (!treeDir) {
    return {
      launchArgs: reportsDirs.length ? insertAddDirs(args, reportsDirs) : args,
      spawnEnv,
      applied: false,
      ctmPluginApplied: Boolean(pluginDir),
      projectRoots: [],
    };
  }
  const env = spawnEnv && typeof spawnEnv === 'object' ? spawnEnv : {};
  const existing = String(env.CLAUDE_CODE_PLUGIN_DIRS == null ? '' : env.CLAUDE_CODE_PLUGIN_DIRS).trim();
  const pluginDirs = path.join(treeDir, 'plugins');
  // Sorted, so two spawns of one session produce byte-identical argv; a root matches when the
  // cwd IS it or sits UNDER it — `ws/exampleX` is not `ws/example`, which is what the '/' boundary is for.
  const roots = (Array.isArray(bundle.projectRoots) ? bundle.projectRoots : [])
    .filter((root) => typeof root === 'string' && root.length > 0)
    .slice()
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const cwdRel = _homeRelativeCwd(homeDir, cwd);
  const matched = cwdRel
    ? roots.filter((root) => cwdRel === root || cwdRel.startsWith(`${root}/`))
    : [];
  return {
    launchArgs: insertAddDirs(
      args,
      // The lead's report directory rides the SAME variadic `--add-dir` run as the bundle
      // dirs, last (no pair may be separated from the next by a positional).
      [
        path.join(treeDir, 'claude'),
        ...matched.map((root) => path.join(treeDir, 'projects', root)),
        ...reportsDirs,
      ],
    ),
    // Ours FIRST: the hub's plugins win a name collision against anything the box already had.
    spawnEnv: { ...env, CLAUDE_CODE_PLUGIN_DIRS: existing ? `${pluginDirs}:${existing}` : pluginDirs },
    applied: true,
    ctmPluginApplied: Boolean(pluginDir),
    projectRoots: matched,
  };
}

/**
 * (blocker fix): the ctm plugin tree, built (or awaited) on the launch path.
 *
 * Boot restores respawn Claude sessions BEFORE `scheduleManagedSkillsRefreshAtBoot` runs (it is called
 * from the boot listener's tail, after the restore window), so `getCtmPluginTree()` is still null when
 * they launch. Every Claude launch already awaits `resolveSpawnBundleForSession`, so the shared memo
 * (lib/ctm-plugin.js `ensureDefaultCtmPluginTree`) is awaited here — whichever runs first builds, the
 * other waits, and `applyAgentBundleToSpawn` finds `claudePluginDir` by the time it reads it.
 *
 * Never changes what this module returns: a build failure only costs the flag on this launch, and is
 * REPORTed as `ctm-plugin-unavailable`.
 *
 * `plugin` is the ctm-plugin module (or a test double with `ctmPluginEnabled`/`ensureDefaultCtmPluginTree`,
 * short aliases `enabled`/`ensure` accepted); omitted -> the real module.
 */
async function ensureCtmPluginTreeForLaunch({ plugin, report }) {
  const mod = plugin || require('../ctm-plugin');
  const enabled = typeof mod.ctmPluginEnabled === 'function' ? mod.ctmPluginEnabled
    : (typeof mod.enabled === 'function' ? mod.enabled : null);
  const ensure = typeof mod.ensureDefaultCtmPluginTree === 'function' ? mod.ensureDefaultCtmPluginTree
    : (typeof mod.ensure === 'function' ? mod.ensure : null);
  if (typeof ensure !== 'function') return;
  if (enabled && !enabled()) return;
  try {
    await ensure();
  } catch (error) {
    // REPORT: an unavailable tree is a missing flag, never a failed launch.
    report('ctm-plugin-unavailable', { message: String((error && error.message) || error).slice(0, 200) });
  }
}

/**
 * Pre-trust the agent-bundle
 * directories THIS launch will carry as `--add-dir`.
 *
 * Claude Code 2.1.326 gates every `--add-dir` value behind its own "Adding a new directory … trust?"
 * startup prompt unless the user config already records `projects[<dir>].hasTrustDialogAccepted`, and
 * an interactive launch that stops there never reaches its composer (see the launch matrix).
 * `applyAgentBundleToSpawn` inserts these directories at the SPAWN SITE, after the launch plan's own
 * trust step (`lib/launch-plan-worker.js#runClaudeTrustStep`) has already run, so the plan worker can
 * never see them — resolving them HERE, on the one path every bundle-carrying spawn already awaits, is
 * what closes the gap without touching either spawn site.
 *
 * EVERY root is trusted, not only the cwd-matched ones: both dirs of a pair are CTM-owned (the hub's
 * tree under <data dir>/agent-bundles), the whole list costs ONE lock acquisition and ONE
 * read-modify-write (lib/claude-folder-trust.js), and a directory that does not exist is skipped
 * by the writer rather than created. One call, never one per directory.
 *
 * NEVER blocks or fails a launch: a trust failure or throw is REPORTed as `agent-bundle-trust-failed`
 * and the bundle is returned unchanged. `options.ensureTrust` is the test seam; omitted, this
 * is the real `ensureClaudeFoldersTrust`.
 */
async function trustBundleDirs(bundle, options) {
  const report = typeof options.report === 'function' ? options.report : () => undefined;
  const treeDir = bundle && bundle.treeDir != null ? String(bundle.treeDir) : '';
  if (!treeDir) return;
  const ensureTrust = typeof options.ensureTrust === 'function' ? options.ensureTrust : ensureClaudeFoldersTrust;
  const roots = (Array.isArray(bundle.projectRoots) ? bundle.projectRoots : [])
    .filter((root) => typeof root === 'string' && root.length > 0);
  const dirs = [path.join(treeDir, 'claude'), ...roots.map((root) => path.join(treeDir, 'projects', root))];
  let result = null;
  try {
    result = await ensureTrust({
      dirs,
      homeDir: options.homeDir || os.homedir(),
      env: options.env || process.env,
    });
  } catch (error) {
    // REPORT: the dialog then appears — never a failed launch.
    report('agent-bundle-trust-failed', {
      message: String((error && (error.code || error.message)) || error).slice(0, 200),
    });
    return;
  }
  if (result && result.error) {
    // The writer reports its own failures in-band: an unreadable/locked config, a conflict, a
    // refused test process. Same event, same "the launch proceeds" outcome.
    report('agent-bundle-trust-failed', { message: String(result.error).slice(0, 200) });
    return;
  }
  if (result && result.added) report('agent-bundle-trusted', { keys: (result.keys || []).length });
}

/**
 * The ATTACH path: the
 * stand-alone twin of the one thing the launch PLAN does for its report directory — create
 * `<dataDir>/worker-reports` and pre-trust it — for a Claude LEAD whose spawn never goes through a
 * plan (`lib/api/session-attach.js` spawns `claude --resume <thread>` itself). Same two helpers, never
 * a second copy of either: `ensureLeadReportsDir` creates the directory, `ensureClaudeFoldersTrust`
 * records its `hasTrustDialogAccepted` row in ONE locked write, in the same config file the launch env
 * names.
 *
 * A worker returns `null` before either runs: a worker writes its report, it never reads its
 * peers', so its spawn stays byte-for-byte what it was.
 *
 * NEVER blocks or fails a spawn — the same contract as `trustBundleDirs`: a failure is REPORTed as
 * `lead-reports-dir-failed` / `lead-reports-trust-failed` (`lead-reports-trusted` on success) and the
 * spawn proceeds; the directory is then simply not on the argv and the one-time dialog can still appear.
 *
 * @param {{dataDir?: string, homeDir?: string, env?: object, agentRole?: string,
 *   report?: (event: string, details: object) => void}} [o]
 * @returns {Promise<null | {dir: string, added?: boolean, keys?: string[], disabled?: boolean,
 *   error?: string}>} null when it does not apply (a worker, the flag off, no data dir, an
 *   uncreatable directory); otherwise the folder-trust report with `dir` added, so a caller can gate a
 *   follow-up step on `error`/`disabled` exactly as the plan path does.
 */
async function ensureLeadReportsTrusted({ dataDir, homeDir, env = process.env, agentRole, report } = {}) {
  const emit = typeof report === 'function' ? report : () => undefined;
  if (agentRole === 'worker') return null;
  const dir = await ensureLeadReportsDir({ dataDir, env, report: emit });
  if (!dir) return null;
  let result = null;
  try {
    result = await ensureClaudeFoldersTrust({ dirs: [dir], homeDir: homeDir || os.homedir(), env });
  } catch (error) {
    const message = String((error && (error.code || error.message)) || error).slice(0, 200);
    // REPORT: the dialog then appears — never a failed spawn.
    emit('lead-reports-trust-failed', { message });
    return { dir, error: message };
  }
  if (result && result.error) {
    // The writer reports its own failures in-band: same event, same "the spawn proceeds" outcome.
    emit('lead-reports-trust-failed', { message: String(result.error).slice(0, 200) });
  } else if (result && result.added) {
    emit('lead-reports-trusted', { keys: (result.keys || []).length });
  }
  return { dir, ...(result || {}) };
}

/**
 * The bundle for `sessionId`, or null. A bundle can never fail, delay or change a spawn.
 *
 * `options.report(event, details)` is the caller's diagnostic seam (wired to `recordSessionDiagnostic`
 * at the spawn site) and is called with exactly one of:
 *   `agent-bundle-resolve-failed`  the store could not answer (REPORT, then spawn without the overlay)
 *   `agent-bundle-missing`         this session WAS created by a hub, but no tree resolves for it —
 *                                  deleted/GC'd, or the hub has never pushed
 *   `agent-bundle-trusted`         a resolved bundle's dirs were pre-trusted (`keys` written)
 *   `agent-bundle-trust-failed`    that write failed — the launch proceeds, the dialog appears
 * A session with no hub record at all reports nothing: there was never a bundle to miss. On a
 * one-hub box such a session still RESOLVES — `store.resolveSpawnBundle` falls back to
 * the sole hub — so this path only stays silent when the box has zero or several hub pointers. When a
 * sole hub exists but its tree is gone, `resolveSpawnBundle` returns null and `sessionHubRecord` is
 * null too, so nothing is reported (acceptable: with no record there is no hub to name).
 *
 * @param {string} sessionId
 * @param {{store?: object, report?: (event: string, details: object) => void, dataDir?: string,
 *          ctmPlugin?: object, homeDir?: string, env?: object, timing?: {mark: (field: string) => unknown},
 *          ensureTrust?: (o: {dirs: string[], homeDir: string, env: object}) => Promise<object>}} [options]
 * @returns {Promise<null | {treeDir: string, treeHash: string, hubPeerId: string}>}
 */
async function resolveSpawnBundleForSession(sessionId, options = {}) {
  const store = options.store || require('./store');
  const report = typeof options.report === 'function' ? options.report : () => undefined;
  // The caller's optional sub-span timer — the same `{ mark(field) }`
  // object the `[resume-prep]` line is built from. Purely observational: no branch reads it.
  const timing = options.timing && typeof options.timing.mark === 'function' ? options.timing : null;
  // createProviderSession has no data dir in scope, so the canonical resolver is required lazily here
  // rather than threaded through every caller.
  const dataDir = options.dataDir || require('../data-dir').getDataDir();
  await ensureCtmPluginTreeForLaunch({ plugin: options.ctmPlugin, report });
  timing?.mark('pluginTreeMs');
  let bundle = null;
  try {
    bundle = await store.resolveSpawnBundle(dataDir, sessionId);
  } catch (error) {
    // REPORT: an unreadable store is not a spawn failure — the session starts without the overlay.
    report('agent-bundle-resolve-failed', { message: String((error && error.message) || error).slice(0, 200) });
    return null;
  }
  timing?.mark('bundleResolveMs');
  if (bundle) {
    // Trust the dirs this bundle is about to turn into `--add-dir` pairs (see trustBundleDirs).
    await trustBundleDirs(bundle, options);
    timing?.mark('trustMs');
    return bundle;
  }
  let record = null;
  try {
    record = await store.sessionHubRecord(dataDir, sessionId);
  } catch (error) {
    // REPORT: bundle bookkeeping never blocks a launch.
    report('agent-bundle-resolve-failed', { message: String((error && error.message) || error).slice(0, 200) });
    return null;
  }
  if (record) report('agent-bundle-missing', { hubPeerId: record.hubPeerId });
  return null;
}

module.exports = {
  applyAgentBundleToSpawn,
  insertAddDir,
  // The lead report directory (`<dataDir>/worker-reports`) — the pure path decision and
  // the async creator the launch plan's trust step awaits before the spawn.
  leadReportsDir,
  ensureLeadReportsDir,
  // The same two steps for a spawn site with no launch plan (lib/api/session-attach.js).
  ensureLeadReportsTrusted,
  // The multi-directory form the transform uses (base folder + one per matching repo root).
  insertAddDirs,
  // The ctm plugin dir pair every non-worker Claude lead launch carries.
  insertPluginDir,
  resolveSpawnBundleForSession,
};
