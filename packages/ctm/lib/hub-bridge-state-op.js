'use strict';

// The op body
// of `machine.state` — a TYPED, READ-ONLY snapshot of this machine's repo heads (`main`,
// `origin/main`, ahead/behind, dirty) plus the CTM build it is running. The op body lives here, not
// in lib/hub-bridge-ops.js, because that file is 1,010 lines and the op is a self-contained read
// (the same reason lib/hub-bridge-put-op.js exists for `fs.put`).
//
// A typed read, never a shell string: no caller-supplied command, path or ref ever
// reaches a shell. Every git invocation is a FIXED argument vector handed to `execFile('git',
// argv, ...)`; the five vectors are literals in this module, so the op cannot be talked into
// running anything else.
// Tier `read`, the same tier `hub_read_file` uses, so comparing branches never needs the
// destructive exec grant: the run is audited by the existing `runLocalOp` row.
// Bounded: each call 10 s / 64 KiB stdout, and the five calls run CONCURRENTLY, so the
// op as a whole cannot outlast one per-call deadline (well inside the 15 s allowed). A
// timed-out or failed field is `null` with an `errors[field]` code; one bad git call never fails
// the op.
// Anti-goals: no `git fetch` (a read must not write refs or touch the network), and no
// argument of any kind — `{ref:'x'}` is `invalid_request`.

const { execFile } = require('node:child_process');
const path = require('node:path');

const { resolveBootBuildSha } = require('./build-info');
// The plugin report — the inventory this
// box loaded, the hash of its configured specs and its engine pins. Additive to the op, so a
// peer that never reads `plugins` sees the same MachineState it always did.
const { collectLocalPluginReport } = require('./plugin-parity/report');

// The CTM repo root on the target is the SAME constant lib/fleet-update.js (`DEFAULT_REPO_ROOT`)
// and lib/host-closure-hash.js use — `lib/` is one level below it — so this op reads the tree the
// landing queue reads, never `process.cwd()`.
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

// Per git call. GIT_MAX_BUFFER is the 64 KiB stdout cap.
const GIT_TIMEOUT_MS = 10000;
const GIT_MAX_BUFFER = 65536;
// The op's own ceiling. The five calls run concurrently and NONE may be given a longer
// deadline than this, so "the op is bounded at 15 s" holds by construction.
const OP_TIMEOUT_MS = 15000;
// The only three `errors[field]` values.
const GIT_TIMEOUT_CODE = 'timeout';
const GIT_NOT_A_REPO_CODE = 'not_a_repo';
const GIT_FAILED_CODE = 'git_failed';
// git's own "fatal: not a git repository (or any of the parent directories): .git" (exit 128).
const NOT_A_REPO_RE = /not a git repository/i;

// The five fixed argument vectors. `counts` is the one that answers TWO fields — left is
// behind, right is ahead — and `dirty` is the one whose raw stdout is read rather than trimmed.
const GIT_ARGV = Object.freeze({
  branch: ['symbolic-ref', '--short', '-q', 'HEAD'],
  main: ['rev-parse', '--short=10', 'refs/heads/main'],
  originMain: ['rev-parse', '--short=10', 'refs/remotes/origin/main'],
  counts: ['rev-list', '--left-right', '--count', 'refs/remotes/origin/main...refs/heads/main'],
  dirty: ['status', '--porcelain=v1', '-uno'],
});

// `ctm.version` is this server's own package version, read ONCE (the file cannot change under
// a running process). An unreadable package.json is "no version", never a failed op.
const CTM_VERSION = _readVersion();

function _readVersion() {
  try {
    const pkg = require('../package.json');
    return pkg && pkg.version ? String(pkg.version) : null;
  } catch {
    // REPORT via null: a broken package.json is an absent version, not a broken state read.
    return null;
  }
}

/** A refusal as the lane speaks it: the code rides the error, never the message. */
function _namedError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * The args contract — `{}` (or nothing) only. ANY own key is a malformed call: the op takes
 * no ref, no path, no command, and a caller that sends one asked for a different op.
 */
function _assertNoArgs(rawArgs) {
  if (rawArgs === undefined || rawArgs === null) return {};
  if (typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    throw _namedError('invalid_request', 'machine.state takes no arguments');
  }
  if (Object.keys(rawArgs).length > 0) {
    throw _namedError('invalid_request', 'machine.state takes no arguments');
  }
  return {};
}

/** Classify one failed git call into its three codes. Never throws. */
function _gitFailureCode(error, stderr) {
  if (!error) return GIT_FAILED_CODE;
  // A maxBuffer overflow also kills the child, so it is checked BEFORE `killed` — a truncated
  // status read is a git failure, not a deadline.
  if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return GIT_FAILED_CODE;
  // execFile's deadline kills the child (code null, killed true, signal SIGTERM); some Node
  // versions surface ETIMEDOUT instead.
  if (error.killed === true || error.signal || error.code === 'ETIMEDOUT') return GIT_TIMEOUT_CODE;
  // A missing git binary (ENOENT) is a plain failure.
  if (typeof error.code === 'number' && error.code === 128 && NOT_A_REPO_RE.test(String(stderr == null ? '' : stderr))) {
    return GIT_NOT_A_REPO_CODE;
  }
  return GIT_FAILED_CODE;
}

/**
 * ONE fixed-argv git call (`execFile`, never a shell). Resolves `{ stdout }` on success and
 * `{ code }` on failure — it NEVER rejects, so a single bad field can never fail the op.
 */
function _runGit(argv, { cwd, timeout, env }) {
  return new Promise((resolve) => {
    try {
      execFile('git', argv, { cwd, timeout, maxBuffer: GIT_MAX_BUFFER, env }, (error, stdout, stderr) => {
        if (error) {
          resolve({ code: _gitFailureCode(error, stderr) });
          return;
        }
        resolve({ stdout: String(stdout == null ? '' : stdout) });
      });
    } catch (threw) {
      // REPORT via the failure code: a synchronously-throwing execFile (a bad option shape) is a
      // failed field, never a rejected op.
      resolve({ code: _gitFailureCode(threw, '') });
    }
  });
}

/** `{ instanceId, displayName }` of THIS machine. Lazy default (see below); never throws. */
function _selfIdentity(deps) {
  try {
    const read = typeof deps.selfIdentity === 'function' ? deps.selfIdentity : _defaultSelfIdentity;
    const identity = read() || {};
    return {
      instanceId: String(identity.instanceId || ''),
      displayName: String(identity.displayName || ''),
    };
  } catch {
    // REPORT via the empty identity: this leaf is registered before identity is ready at boot
    // (lib/hub-bridge.js `selfIdentity` already answers '' in that window).
    return { instanceId: '', displayName: '' };
  }
}

/**
 * The bridge's own identity — the SAME resolver the hello and every other op answer with
 * (server/init/13.js wires `S.hubBridge.selfIdentity`). Required LAZILY: this module is loaded by
 * lib/hub-bridge-ops.js at boot, and an eager require would just move the load-order problem.
 */
function _defaultSelfIdentity() {
  return require('./hub-bridge').selfIdentity();
}

/** The per-call deadline — the injected test value, else 10 s, never above the op ceiling. */
function gitTimeoutMsFor(deps) {
  const requested = Number(deps.gitTimeoutMs);
  if (!Number.isFinite(requested) || requested <= 0) return GIT_TIMEOUT_MS;
  return Math.min(Math.trunc(requested), OP_TIMEOUT_MS);
}

/**
 * `machine.state` — `{ tier: 'read', run(args, ctx) }` returning the MachineState
 * shape. Args `{}` only; everything else is this machine's own view of itself.
 */
function createMachineStateOp(deps = {}) {
  return {
    tier: 'read',
    run: async (rawArgs) => {
      _assertNoArgs(rawArgs);

      const root = String(deps.repoRoot || DEFAULT_REPO_ROOT);
      const now = typeof deps.now === 'function' ? deps.now : Date.now;
      const resolveBuildSha = typeof deps.resolveBuildSha === 'function' ? deps.resolveBuildSha : resolveBootBuildSha;
      const self = _selfIdentity(deps);
      const collectPluginReport = typeof deps.collectPluginReport === 'function' ? deps.collectPluginReport : collectLocalPluginReport;
      // The child env is built from the parent AT CALL TIME (never captured at module load), and
      // only these three keys survive: CTM's own runtime env (peer token, ports, data dir) is not
      // handed to git.
      const parentEnv = deps.env || process.env;
      const env = { PATH: parentEnv.PATH, HOME: parentEnv.HOME, LANG: 'C' };
      const callOptions = { cwd: root, timeout: gitTimeoutMsFor(deps), env };

      // All five calls go out TOGETHER — one hung git costs the op one deadline, not five. The
      // plugin report rides the same fan-out: it is its own bounded read (a 1500 ms Memda
      // deadline inside the collector), so it never extends the op past the ten-second git ceiling.
      const [branch, main, originMain, counts, status, pluginReport] = await Promise.all([
        _runGit(GIT_ARGV.branch, callOptions),
        _runGit(GIT_ARGV.main, callOptions),
        _runGit(GIT_ARGV.originMain, callOptions),
        _runGit(GIT_ARGV.counts, callOptions),
        _runGit(GIT_ARGV.dirty, callOptions),
        _pluginReport(collectPluginReport),
      ]);

      const errors = {};
      /** One field: a failed call is `null` + its code; a good one is the transformed stdout. */
      const field = (name, result, transform = (text) => text.trim()) => {
        if (result.code) {
          errors[name] = result.code;
          return null;
        }
        return transform(result.stdout);
      };

      // ONE read answers TWO fields; an unparsable answer is a failure for both, never a silent 0.
      const parsed = counts.code ? { ahead: null, behind: null } : _counts(counts.stdout);
      const repo = {
        root,
        branch: field('branch', branch),
        main: field('main', main),
        originMain: field('originMain', originMain),
        aheadOfOrigin: parsed.ahead,
        behindOrigin: parsed.behind,
        dirty: field('dirty', status, (text) => text.trim().length > 0),
      };
      if (counts.code) {
        errors.aheadOfOrigin = counts.code;
        errors.behindOrigin = counts.code;
      } else if (parsed.ahead === null || parsed.behind === null) {
        errors.aheadOfOrigin = GIT_FAILED_CODE;
        errors.behindOrigin = GIT_FAILED_CODE;
      }
      // "not a git repository" is not a per-field fact: there is no repo block to describe, so the
      // resolver's root goes with the fields it was resolved for.
      if (Object.values(errors).includes(GIT_NOT_A_REPO_CODE)) repo.root = null;

      // The plugin block is ADDITIVE. A report that never arrived is `plugins: null`, and
      // its own error code (`plugins_memda`) joins `errors` — a missing plugin report never turns a
      // good state read into a failed one, and the git field codes keep their own keys.
      const plugins = pluginReport && pluginReport.plugins && typeof pluginReport.plugins === 'object'
        ? pluginReport.plugins
        : null;
      if (pluginReport && pluginReport.errors && typeof pluginReport.errors === 'object') {
        for (const [key, value] of Object.entries(pluginReport.errors)) {
          if (!(key in errors)) errors[key] = value;
        }
      }

      return {
        instanceId: self.instanceId,
        displayName: self.displayName,
        at: Number(now()) || 0,
        ctm: { build: _buildSha(resolveBuildSha, root), version: CTM_VERSION },
        repo,
        plugins,
        errors,
      };
    },
  };
}

/**
 * `git rev-list --left-right --count A...B`: the LEFT count is commits reachable from A only
 * (`origin/main`), i.e. behind; the RIGHT count is B only (`main`), i.e. ahead. A shape that
 * is not two integers answers `{ahead: null, behind: null}`.
 */
function _counts(stdout) {
  const parts = String(stdout == null ? '' : stdout).trim().split(/\s+/);
  if (parts.length !== 2) return { ahead: null, behind: null };
  const behind = Number(parts[0]);
  const ahead = Number(parts[1]);
  if (!Number.isInteger(behind) || !Number.isInteger(ahead)) return { ahead: null, behind: null };
  return { ahead, behind };
}

/** The running server's own build sha — `null` (never the literal 'unknown') when unknown. */
function _buildSha(resolveBuildSha, root) {
  try {
    const sha = String(resolveBuildSha(root) || '').trim();
    return sha && sha !== 'unknown' ? sha : null;
  } catch {
    // REPORT via null: an unknown build sha is a null field, never a failed state read.
    return null;
  }
}

/**
 * The plugin report, or null. It NEVER rejects — the collector already degrades a dead
 * Memda to `{ memda: null, errors:{plugins_memda} }`, and any other throw is reported as "no plugin
 * block" rather than failing the whole state read.
 */
async function _pluginReport(collect) {
  try {
    const report = await collect({});
    return report && typeof report === 'object' ? report : null;
  } catch {
    // REPORT via null: a failed plugin report omits the block, never a failed MachineState.
    return null;
  }
}

module.exports = {
  DEFAULT_REPO_ROOT,
  GIT_TIMEOUT_MS,
  GIT_MAX_BUFFER,
  OP_TIMEOUT_MS,
  GIT_ARGV,
  gitTimeoutMsFor,
  createMachineStateOp,
};
