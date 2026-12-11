'use strict';

// The Claude launch canary + condition-triggered re-check.
//
// Claude Code auto-updates itself, and CTM must NOT hold the version (a written anti-goal: never
// inject `DISABLE_AUTOUPDATER`) — EXCEPT when CTM's
// own updater owns an npm-global claude install, where CTM-spawned LEAD sessions carry it so the
// ~1/min same-version reify stops.
// The canary never injects it either way: this launch env is unchanged. 2.1.326 added the
// add-dir trust startup dialog that stopped every restored session. So CTM
// DETECTS instead of pinning: once per newly installed Claude version it performs ONE real launch
// against a throwaway configuration and alarms if that launch never reaches its composer.
//
// Everything here is disposable and hermetic:
//   * its own temp `CLAUDE_CONFIG_DIR`, seeded READ-ONLY from the real config's non-`projects` keys
//     (so an authenticated install still authenticates) -- the real file is NEVER opened for write;
//   * a temp cwd and a temp `--add-dir`, both pre-trusted through the SAME `ensureClaudeFoldersTrust`
//     a real launch uses, so the probe measures the launch, not the trust write;
//   * a PTY at 120x40 spawned as `<binary> --add-dir <addDir>` -- the plan's argv shape.
//
// It sends NO prompt and answers no dialog (anti-goal: no keystroke answering). It reads bytes until
// the claude-code detector says the composer is up (`pass`), the screen is a LOGIN screen
// (`unmeasured` -- the canary cannot measure an unauthenticated install), the child exits before a
// composer (`unmeasured`), or the deadline expires with the child still alive and NOT at a login
// screen (`fail`, carrying the last 1 200-character screen). The child is always killed and the temp
// dir always removed before the promise settles.
//
// The INSTALLED VERSION is an INPUT, never read here: this module starts no `--version` child (a
// second process-role surface for a value the caller already has), and it starts exactly one
// process at all -- the node-pty launch below. `lib/agent-auto-update-runtime.js` passes the version
// its version service already resolved; `bin/claude-launch-canary.js` reads it itself, in bin/,
// where a CLI's own child_process belongs.

const os = require('node:os');
const path = require('node:path');
const stripAnsi = require('strip-ansi');

const { resolveCommand, win32PtyCommandLine } = require('@memda/shared/platform/shell.js');
const { claudeConfigPath, ensureClaudeFoldersTrust } = require('./claude-folder-trust');
const {
  advanceRenderedFrameProbe,
  DEFAULT_RENDERED_FRAME_PROBE_CHARS,
} = require('./rendered-frame-stream');
const claudeCodeDetector = require('../workers/state-detectors/claude-code');

const DEFAULT_DEADLINE_MS = 20000;
// The EVIDENCE_SAMPLE_CHARS value (lib/resume-viewport-classifier.js:14): the screen a FAIL hands
// the owner is capped here.
const SCREEN_CHARS = 1200;
const PROBE_COLS = 120;
const PROBE_ROWS = 40;
// The rendered-screen read: the detector only ever looks at the last ~20 lines, so a bounded window
// above the 40-row viewport is enough, and it keeps a long startup animation from costing anything.
const GRID_READ_ROWS = 80;
const GRID_SCROLLBACK_ROWS = 200;
const TEMP_PREFIX = 'ctm-claude-canary-';

// Claude Code's LOGIN screens (source screens, Claude Code CLI 2.x): the method chooser ("Select
// login method", "Log in to Claude Code"), the browser hand-off ("Paste this code into your
// browser") and the unauthenticated refusal ("Invalid API key · Please run /login"). A login screen
// is NOT a startup dialog: on an unauthenticated install the canary cannot measure the composer at
// all, so it reports `unmeasured` (detect, never guess) instead of alarming. The shared
// `detectClaudeStartupDialog` owns the canonical `{kind:'login'}` vocabulary; this is the canary's
// own narrow matcher so the canary never depends on the shared file.
const LOGIN_SCREEN_RE = /(?:Select login method|Choose how to log in|Log in to Claude Code|Paste this code into your browser|Invalid API key|Please run \/login)/i;

function isLoginScreen(text) {
  return LOGIN_SCREEN_RE.test(String(text || ''));
}

function errorCode(error) {
  return String((error && (error.code || error.message)) || 'unknown_error');
}

function loadNodePty() {
  // The same loader every CTM spawn site uses (server/init/01.js): lib/pty-exit-drain.js keeps the
  // read socket alive long enough to drain the final frame of a child that exits mid-paint.
  const { withPtyExitDrain } = require('./pty-exit-drain');
  return withPtyExitDrain(require('node-pty'));
}

function spawnPtyChild(d, { bin, args, cwd, env }) {
  const pty = d.pty || loadNodePty();
  // `resolveCommand` hands a `.cmd`/`.bat` shim to `%ComSpec% /d /s /c …` (a
  // batch file cannot be CreateProcess'ed directly). node-pty has NO `windowsVerbatimArguments` option
  // (grep node-pty/lib: absent), and its `argsToCommandLine` re-escapes every `"` inside an ARGUMENT
  // ARRAY as `\"`, so that wrapper must be joined into ONE command line first (`win32PtyCommandLine`);
  // POSIX and a normal win32 argv are returned unchanged, so today's launch is byte-identical there.
  args = win32PtyCommandLine(bin, args, { platform: d.platform });
  const proc = pty.spawn(bin, args, {
    name: 'xterm-256color', cols: PROBE_COLS, rows: PROBE_ROWS, cwd, env,
  });
  return {
    pid: proc.pid,
    onData: (cb) => proc.onData(cb),
    onExit: (cb) => proc.onExit(cb),
    kill: () => {
      try {
        proc.kill();
      } catch {
        /* expected: the child may already have exited (its exit is what ended the probe); a kill
           that races that exit is not a canary failure. */
      }
    },
  };
}

// The test seams. Every one defaults to the real machinery, so production takes the path the unit
// tests exercise.
function resolveDeps(deps) {
  const seams = deps && typeof deps === 'object' ? deps : {};
  const env = seams.env && typeof seams.env === 'object' ? seams.env : process.env;
  return {
    fs: seams.fs || require('node:fs').promises,
    env,
    homeDir: typeof seams.homeDir === 'string' ? seams.homeDir : os.homedir(),
    tmpRoot: typeof seams.tmpRoot === 'string' ? seams.tmpRoot : os.tmpdir(),
    realConfigPath: typeof seams.realConfigPath === 'string' ? seams.realConfigPath : '',
    detector: seams.detector || claudeCodeDetector,
    pty: seams.pty || null,
    spawn: seams.spawn || spawnPtyChild,
    // The platform and the sync fs seam the launch resolver reads. Production is the host
    // platform and `node:fs`; a test injects `platform: 'win32'` plus a statSync seam, the way the
    // other Windows launch tests reach the seam from Linux.
    platform: seams.platform || process.platform,
    resolveFs: seams.resolveFs || require('node:fs'),
    createTerminal: seams.createTerminal || createTerminal,
    // Observation seam: the caller sees the live child handle (its pid, its exit event) so a test
    // can prove the launch was really killed. It never changes the probe.
    onChild: seams.onChild || null,
    ensureTrust: seams.ensureTrust || ensureClaudeFoldersTrust,
    now: seams.now || Date.now,
    setTimeoutImpl: seams.setTimeoutImpl || setTimeout,
    trustDeps: seams.trustDeps,
  };
}

// "$CLAUDE_CONFIG_DIR/.claude.json when the launch env sets it, else <homeDir>/.claude.json" --
// lib/claude-folder-trust.js's own rule, reused so the seed source is the file a launch would read.
function realConfigPathFor(d) {
  if (d.realConfigPath) return d.realConfigPath;
  return claudeConfigPath({ homeDir: d.homeDir, env: d.env });
}

// Seed the temp config: copy the real config's keys EXCEPT `projects` (auth/telemetry
// still work, while the folder-trust rows are written fresh into the throwaway file). The real file
// is opened for READ only, ever.
async function seedConfig(d, configDir) {
  const target = path.join(configDir, '.claude.json');
  const source = realConfigPathFor(d);
  let seed = {};
  if (source) {
    try {
      const parsed = JSON.parse(await d.fs.readFile(source, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const key of Object.keys(parsed)) if (key !== 'projects') seed[key] = parsed[key];
      }
    } catch {
      // HANDLE: no real config, or it is unreadable/not a JSON object -- an EMPTY seed is the right
      // answer (the canary still measures the launch), and the real file is never written.
      seed = {};
    }
  }
  await d.fs.writeFile(target, `${JSON.stringify(seed, null, 2)}\n`, { mode: 0o600 });
  return target;
}

// The RENDERED screen: the predicate below is a predicate over a viewport, not over raw bytes.
// Production feeds it the headless mirror's grid (`_getHeadlessViewportRead` /
// `semanticViewport(read)`, server/parts/13-remote-terminal.js:375), and Claude 2.1.326 paints its
// footer word by word with `\x1b[<n>G` cursor moves -- on raw bytes those words concatenate
// ("⏵⏵automodeon…"), so a raw-bytes feed can never see the composer. A bare @xterm/headless
// Terminal, exactly the emulator the mirror runs, is what makes the byte stream a screen again.
function createTerminal() {
  const { Terminal } = require('@xterm/headless');
  return new Terminal({ cols: PROBE_COLS, rows: PROBE_ROWS, allowProposedApi: true, scrollback: GRID_SCROLLBACK_ROWS });
}

function gridText(term) {
  const buffer = term.buffer.active;
  const from = Math.max(0, buffer.length - GRID_READ_ROWS);
  const rows = [];
  for (let i = from; i < buffer.length; i += 1) {
    const line = buffer.getLine(i);
    if (line) rows.push(line.translateToString(true));
  }
  return rows.join('\n');
}

function disposeTerminal(term) {
  try {
    term.dispose();
  } catch {
    /* expected: disposal is best-effort; the terminal only ever held our own bytes. */
  }
}

// One launch, read to the first verdict. Never rejects; always resolves to {verdict, reason, screen}.
function probe(d, { bin, args, verbatim, cwd, env, addDir, deadlineMs, onChild }) {
  return new Promise((resolve) => {
    let raw = '';
    let carry = '';
    let settled = false;
    let timer = null;
    let term = null;
    const readScreen = () => {
      if (!term) return stripAnsi(raw).trim().slice(-SCREEN_CHARS);
      try {
        return stripAnsi(gridText(term)).trim().slice(-SCREEN_CHARS);
      } catch {
        // HANDLE: a terminal that cannot be read falls back to the raw tail -- worse evidence, still
        // evidence, and never a throw out of a canary.
        return stripAnsi(raw).trim().slice(-SCREEN_CHARS);
      }
    };
    const settle = (verdict, reason) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      const screen = readScreen();
      if (term) {
        disposeTerminal(term);
        term = null;
      }
      resolve({ verdict, reason, screen });
    };
    try {
      term = d.createTerminal ? d.createTerminal() : createTerminal();
    } catch {
      // HANDLE: no emulator (a broken @xterm/headless build) degrades to raw-byte detection rather
      // than refusing to measure at all.
      term = null;
    }
    let child = null;
    const launch = { bin, args: args || ['--add-dir', addDir], verbatim: verbatim === true, cwd, env };
    try {
      child = d.spawn(d, launch);
    } catch (error) {
      settle('unmeasured', `spawn_error:${errorCode(error)}`);
      return;
    }
    if (child && typeof onChild === 'function') onChild(child, launch);
    child.onData((chunk) => {
      if (settled) return;
      const text = String(chunk || '');
      raw = (raw + text).slice(-DEFAULT_RENDERED_FRAME_PROBE_CHARS);
      if (isLoginScreen(text)) {
        settle('unmeasured', 'login');
        return;
      }
      // The same cross-chunk rendered-frame probe the restore path uses (server/parts/
      // 03-complete-restore.js `_isRenderedFramePtyChunk`): a cursor-addressed TUI frame is the
      // authoritative "the interactive session is up" signal.
      const frame = advanceRenderedFrameProbe({
        carry, chunk: text, isRenderedFrame: (value) => d.detector.isRenderedFrameChunk(value),
      });
      carry = frame.carry;
      if (!term) {
        if (frame.rendered) settle('pass', 'rendered_frame');
        else if (d.detector.detectReadyComposer(raw)) settle('pass', 'composer');
        return;
      }
      term.write(text, () => {
        if (settled) return;
        const grid = gridText(term);
        if (isLoginScreen(grid)) {
          settle('unmeasured', 'login');
          return;
        }
        if (d.detector.detectReadyComposer(grid)) {
          settle('pass', 'composer');
          return;
        }
        if (frame.rendered) settle('pass', 'rendered_frame');
      });
    });
    child.onExit(() => settle('unmeasured', 'exited_before_composer'));
    timer = d.setTimeoutImpl(() => settle('fail', 'no_composer_at_deadline'), deadlineMs);
  });
}

async function removeTree(d, root) {
  try {
    await d.fs.rm(root, { recursive: true, force: true });
  } catch {
    /* expected: a temp dir that will not delete (a file still open, a permission oddity) must never
       turn a measured verdict into a throw -- os.tmpdir() reclaims it. */
  }
}

/**
 * Resolve the launch command the way CTM resolves agent CLIs for a real
 * launch — `packages/shared/platform/shell.js`'s `resolveCommand`, the seam `lib/create/resolve-launch-params.js`
 * already uses. A bare name (`claude`, the bin's default) is looked up on PATH; on win32 that also
 * applies PATHEXT, and a `.cmd`/`.bat` shim comes back wrapped for `%ComSpec% /d /s /c …`. Node-pty
 * searches neither PATH nor PATHEXT on Windows, which is why the bare name failed there.
 *
 * Returns `{ ok: true, file, args, verbatim }` or `{ ok: false, reason }` — the reason NAMES the
 * missing CLI (`claude_not_found`) instead of the empty file name the raw node-pty error carried.
 *
 * POSIX is deliberately untouched: `platform !== 'win32'` keeps today's bare name byte for byte (the
 * resolver was not used here), because node-pty's own PATH search is what already worked there.
 */
function resolveCanaryLaunch({ requested, platform, env, fs, args }) {
  const name = String(requested || 'claude');
  if (platform !== 'win32') return { ok: true, file: name, args: [...args], verbatim: false };
  // An already-absolute win32 path is the caller's own resolution (`--binary C:\\…\\claude.exe`); its
  // batch-wrapper rule is the only thing `resolveCommand` adds. A non-absolute name is looked up.
  try {
    const resolved = resolveCommand(name, args, { platform, env, fs });
    return { ok: true, file: resolved.file, args: resolved.args, verbatim: resolved.verbatim === true };
  } catch (error) {
    const base = path.win32.basename(name, path.win32.extname(name)) || name;
    return { ok: false, reason: `${base}_not_found` };
  }
}

/**
 * Run ONE real Claude launch
 * against a throwaway config and report whether it reached its composer.
 *
 * @param {object} o
 * @param {string} o.binary        the `claude` executable to probe
 * @param {number} [o.deadlineMs]  how long to wait for the composer before reporting `fail`
 * @param {string} [o.version]     the INSTALLED version this launch measures, already resolved by the
 *                                 caller (lib/agent-auto-update-runtime.js reads it from the version
 *                                 service; bin/claude-launch-canary.js from the binary). This module
 *                                 never starts a `--version` child of its own.
 * @param {object} [o.deps]        test seams: { fs, env, homeDir, tmpRoot, realConfigPath, detector,
 *                                 spawn, pty, ensureTrust, now, setTimeoutImpl, trustDeps }
 * @returns {Promise<{verdict:'pass'|'fail'|'unmeasured', version:string, screen:string,
 *                     reason:string, ms:number}>}
 */
async function runClaudeLaunchCanary({ binary, deadlineMs = DEFAULT_DEADLINE_MS, version = '', deps } = {}) {
  const d = resolveDeps(deps);
  const limitMs = Math.max(0, Number(deadlineMs) || DEFAULT_DEADLINE_MS);
  // The launch command is resolved the way CTM resolves agent CLIs (see resolveCanaryLaunch).
  // The GIVEN name is preserved here; win32 resolution happens inside the try (it needs the throwaway
  // `--add-dir`), and a name that cannot be resolved reports a NAMED reason instead of an empty file.
  const requested = String(binary || (deps && deps.binary) || 'claude');
  const startedAt = d.now();
  const installedVersion = String(version || '');
  const finish = (verdict, reason, screen) => ({
    verdict,
    version: installedVersion,
    screen: String(screen || '').slice(-SCREEN_CHARS),
    reason,
    ms: Math.max(0, d.now() - startedAt),
  });
  let root = null;
  let child = null;
  try {
    root = await d.fs.mkdtemp(path.join(d.tmpRoot, TEMP_PREFIX));
    const configDir = path.join(root, 'config');
    const cwd = path.join(root, 'cwd');
    const addDir = path.join(root, 'add-dir');
    for (const dir of [configDir, cwd, addDir]) await d.fs.mkdir(dir, { recursive: true });
    // The launch env the plan would build: the throwaway config dir, and NOTHING that holds the
    // version (the canary itself never injects DISABLE_AUTOUPDATER — it is carried only on CTM-spawned
    // LEAD sessions when CTM's own updater owns an npm-global install).
    const launchEnv = { ...d.env, CLAUDE_CONFIG_DIR: configDir };
    await seedConfig(d, configDir);
    await d.ensureTrust({ dirs: [cwd, addDir], homeDir: d.homeDir, env: launchEnv, deps: d.trustDeps });
    const launchPlan = resolveCanaryLaunch({
      requested, platform: d.platform, env: launchEnv, fs: d.resolveFs, args: ['--add-dir', addDir],
    });
    // A name that cannot be resolved is `unmeasured` with a reason that NAMES the CLI, never a
    // spawn of the bare name (which node-pty cannot find on win32).
    if (!launchPlan.ok) return finish('unmeasured', launchPlan.reason, '');
    const outcome = await probe(d, {
      bin: launchPlan.file, args: launchPlan.args, verbatim: launchPlan.verbatim,
      cwd, env: launchEnv, addDir, deadlineMs: limitMs,
      onChild: (c, launch) => {
        child = c;
        if (typeof d.onChild === 'function') d.onChild(c, launch);
      },
    });
    return finish(outcome.verdict, outcome.reason, outcome.screen);
  } catch (error) {
    // REPORT: a temp-dir or spawn failure is `unmeasured`, never `fail` -- there is no evidence a
    // startup dialog is the cause, and a canary must never alarm on its own plumbing.
    return finish('unmeasured', `setup_error:${errorCode(error)}`, '');
  } finally {
    if (child) child.kill();
    if (root) await removeTree(d, root);
  }
}

// The owner alert for a `fail` verdict. It writes ONE `system-alert`
// session_diagnostics row -- the sink the image-upload canary alerts through
// (server/init/05.js:891) -- so the alarm is durable and lands on the same operator surfaces. The
// row is a POINTER to the evidence, not the evidence: the last ALERT_SCREEN_CHARS of the screen,
// while the full SCREEN_CHARS stay in <dataDir>/agent-canary.json.
//
// Both the sentinel session id and the diagnostic sink are injected: server/init/04.js owns the id
// (its sibling of the image canary's, defined there like 05.js defines that one) and passes
// wsOutbound.recordSessionDiagnostic. Nothing here is async and nothing can throw: the runtime
// already guards the call (a canary must never fail the tick it rides).
const ALERT_SCREEN_CHARS = 500;

function canaryAlertDetails(record) {
  return {
    subsystem: 'claude-launch',
    code: 'claude_launch_canary_failed',
    reason: String((record && record.reason) || ''),
    version: String((record && record.version) || ''),
    screen: String((record && record.screen) || '').slice(0, ALERT_SCREEN_CHARS),
  };
}

function createClaudeLaunchCanaryAlert({ recordDiagnostic, sessionId } = {}) {
  const sink = typeof recordDiagnostic === 'function' ? recordDiagnostic : null;
  const sentinelId = String(sessionId || '');
  if (!sink || !sentinelId) {
    // HANDLE: an unwired sink is a no-op alert, never a throw -- a boot path that wires no
    // diagnostics still measures the launch (the log line and agent-canary.json carry the verdict).
    return () => null;
  }
  return function claudeLaunchCanaryAlert(record) {
    const details = canaryAlertDetails(record);
    sink(sentinelId, 'system-alert', details);
    return details;
  };
}

module.exports = {
  runClaudeLaunchCanary,
  createClaudeLaunchCanaryAlert,
  createClaudeLaunchCanaryAlert,
  isLoginScreen,
  DEFAULT_DEADLINE_MS,
  SCREEN_CHARS,
  ALERT_SCREEN_CHARS,
};
