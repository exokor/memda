'use strict';

// A provider sign-in runs in a REAL, user-visible CTM terminal tab — identical on
// the desktop and on a phone/remote page. The CLI runs under the tab's PTY with
// the headless `BROWSER` shim (tools/open-url-headless.sh), so the URL it would
// have opened is recorded in the broker's sink and rendered by the card instead
// of being scraped out of the tab's output.
//
// WHY A SHELL RUNS THE CLI:
//   * The session's agent type is derived from `cmd` (lib/session-create/prepared.js
//     -> detectAgentType), so `cmd = <claude path>` would make this a CLAUDE tab —
//     hooks, resume row, model pin — while what we want here is agent type `shell`.
//   * lib/create/resolve-launch-params.js appends `--session-id <uuid>` to any argv
//     whose `cmd` matches /(^|\/)claude(\s|$)/, and the approval hook appends
//     `--settings <json>` to the same command. The real CLI rejects both after a
//     subcommand:
//       $ claude auth login --session-id 00000000-0000-0000-0000-000000000000
//       error: unknown option '--session-id'
//       $ claude auth login --settings '{}'
//       error: unknown option '--settings'
//     so the literal `cmd = claude` form kills the login tab on its first frame.
// A login shell that `exec`s the resolved CLI keeps the agent type `shell` and
// hands the CLI the login argv byte-exact.

const os = require('os');
const path = require('path');

// The command seam. win32 has no login shell to `-l -c exec` through, so the
// CLI is resolved to a spawnable command and started directly; POSIX keeps today's login-shell line.
const { resolveCommand } = require('@memda/shared/platform/shell.js');

const BROWSER_SHIM_PATH = require('@memda/shared/repo-root').binScript('open-url-headless.sh', __dirname);

// One row per provider that signs in through its own CLI. `args` mirror
// DEFAULT_PROVIDERS[id].command.slice(1) in lib/provider-login-broker.js (that
// module stays the single place the login invocation is declared); `gws` has no
// CLI login tab and keeps its routing-map path.
const LOGIN_TABS = Object.freeze({
  claude: Object.freeze({
    providerId: 'claude',
    title: 'Sign in: Claude Code',
    cli: 'claude',
    args: Object.freeze(['auth', 'login']),
    agentId: 'claude-code',
  }),
  codex: Object.freeze({
    providerId: 'codex',
    title: 'Sign in: Codex',
    cli: 'codex',
    args: Object.freeze(['login', '--device-auth']),
    agentId: 'codex',
  }),
});

function browserShimPath() {
  return BROWSER_SHIM_PATH;
}

function loginTabSpec(providerId) {
  const id = String(providerId || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(LOGIN_TABS, id) ? LOGIN_TABS[id] : null;
}

// Single-quote for /bin/sh: ' -> '\''. Only ever a resolved CLI path or a fixed flag.
function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

// `exec` is what makes the tab's exit code the CLI's exit code — the broker reads
// it to settle the flow completed/failed.
function loginTabExecLine(spec, cliPath) {
  return `exec ${shellQuote(cliPath || spec.cli)} ${spec.args.join(' ')}`;
}

// The (cmd, argv) the tab's PTY is spawned with. POSIX is today's login shell running
// `exec <cli> <args>`; win32 resolves the CLI through the seam and spawns it directly -- a `.cmd`
// shim (how the agent CLIs are installed there) comes back as `%ComSpec% /d /s /c …` with
// `verbatim: true`. `resolveEnv`/`fs` are the seam's own injection points (defaults: `env`, the real
// filesystem), so a Linux test can drive the win32 branch with a fixture PATH.
function loginTabLaunch(spec, cliPath, { platform = process.platform, env = process.env, resolveEnv = env, fs } = {}) {
  if (platform === 'win32') {
    const resolved = resolveCommand(cliPath || spec.cli, [...spec.args], { platform, env: resolveEnv, fs });
    return { cmd: resolved.file, args: resolved.args, verbatim: resolved.verbatim === true };
  }
  // -l: the user's own login profile (their PATH, proxy and CLI env are part of a
  //     login succeeding); -c: one command.
  return { cmd: loginTabShell(env), args: ['-l', '-c', loginTabExecLine(spec, cliPath)], verbatim: false };
}

function loginTabArgs(spec, cliPath, options) {
  return loginTabLaunch(spec, cliPath, options).args;
}

// SHELL is often unset for a service-launched CTM (and is in the hermetic test env); then the
// user's login shell comes from the passwd record, never a hard-coded /bin/zsh -- which does not
// exist on a default Ubuntu host, where the tab died with exit 1 and no output. /bin/zsh stays the last resort (macOS default).
function loginTabShell(env = process.env, { userShell = () => os.userInfo().shell } = {}) {
  const shell = String((env && env.SHELL) || '').trim();
  if (shell) return shell;
  let account = '';
  try { account = String(userShell() || '').trim(); } catch { /* expected: no passwd entry (some containers) -- fall through */ }
  return account || '/bin/zsh';
}

function loginTabEnv({ env = process.env, providerId, urlSink }) {
  return {
    ...env,
    BROWSER: browserShimPath(),
    CTM_PROVIDER_LOGIN_PROVIDER: providerId,
    CTM_PROVIDER_LOGIN_URL_SINK: urlSink,
  };
}

// The create message handleCreatePrepared() consumes. `createCwd: false` — the cwd
// is chosen (and validated) by the broker, never created.
function loginTabCreateMessage({ spec, sessionId, cliPath, cwd, env, urlSink, platform = process.platform, resolveEnv, fs }) {
  const launch = loginTabLaunch(spec, cliPath, { platform, env, resolveEnv, fs });
  return {
    id: sessionId,
    cmd: launch.cmd,
    args: launch.args,
    // win32 only: the caller must pass windowsVerbatimArguments (resolveCommand's contract). Absent
    // on POSIX, so the create message there is byte-for-byte today's.
    ...(launch.verbatim ? { verbatim: true } : {}),
    cwd,
    env: loginTabEnv({ env, providerId: spec.providerId, urlSink }),
    title: spec.title,
    createCwd: false,
  };
}

// Exit observation. node-pty's EventEmitter2 supports several listeners, so this
// never competes with CTM's own teardown handler; returns a subscription (or null
// when the host cannot take one — the caller then falls back to loginTabExited()).
function subscribeLoginTabExit(session, onExit) {
  const host = session && (session.ptyProcess || session.pty);
  if (!host || typeof host.onExit !== 'function') return null;
  try {
    const subscription = host.onExit((event) => {
      onExit({
        exitCode: event && typeof event.exitCode === 'number' ? event.exitCode : null,
        signal: (event && event.signal) || '',
      });
    });
    return subscription || null;
  } catch (error) {
    // HANDLE: a host that refuses a second subscriber must not fail the login — the
    // flow still settles on the next login-state read via loginTabExited().
    return null;
  }
}

// CTM stamps these on the session in its own PTY exit handler (server.js).
function loginTabExited(session) {
  if (!session) return false;
  return Object.prototype.hasOwnProperty.call(session, '_exitCode')
    || Object.prototype.hasOwnProperty.call(session, '_exitSignal');
}

function loginTabExitCode(session) {
  const code = session && session._exitCode;
  if (typeof code === 'number') return code;
  // Exited without a numeric code (signal): never a completed login.
  return loginTabExited(session) ? 1 : null;
}

function loginTabAlive(session) {
  if (!session || loginTabExited(session)) return false;
  return !!(session.ptyProcess || session.pty);
}

module.exports = {
  LOGIN_TABS,
  BROWSER_SHIM_PATH,
  browserShimPath,
  loginTabSpec,
  loginTabArgs,
  loginTabLaunch,
  loginTabExecLine,
  loginTabShell,
  loginTabEnv,
  loginTabCreateMessage,
  subscribeLoginTabExit,
  loginTabExited,
  loginTabExitCode,
  loginTabAlive,
  shellQuote,
};
