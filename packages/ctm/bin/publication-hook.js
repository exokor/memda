#!/usr/bin/env node
'use strict';
// The DRIVER the
// installed v2 publication hooks execute.
//
// It is a normal Node CLI living INSIDE the pinned checkout (`<pinned>/packages/ctm/bin/`), and
// the installer only accepts it from there, so what runs is the engine revision the runtime pin proved —
// never whatever `main` currently contains. The wrapper bakes five values and forwards the original Git
// argv; this file parses exactly its own four options (`--hook`, `--root`, `--target`, `--chain`) and
// treats everything after them as Git's argv.
//
// Contract, per hook:
//   reference-transaction <phase>
//     stdin is git's `<old-oid> <new-oid> <refname>` rows. Only `prepared` is a decision point;
//     `committed`/`aborted` are informational and are forwarded to the chained hook after this driver's
//     own no-op. The decision is lib/landing/publication-hooks.js#handleReferenceTransaction with
//     `hookVersion: 2` HARD-CODED here (never read from the environment), so the v2 policy — not the v1
//     freeze rules — is what authorizes the movement.
//   pre-push <remote-name> <remote-url>
//     stdin is git's `<local-ref> <local-oid> <remote-ref> <remote-oid>` rows. This is an ADMISSION
//     GUARD ONLY: it runs no tests, and it uses the remote URL git actually passed to decide whether the
//     push targets the control's publication remote.
//
// Certificate content is the certificate's: no verifier is supplied here (no allow stub, no receipt from the
// environment, no log parsing), so a certified movement or push refuses with
// `certificate_verifier_unavailable` until that work lands. Refusing is the intended state.
//
// Stdin is read ONCE into bytes and that exact buffer is re-fed to the chained hook, so a foreign hook
// sees the identical stream; it is invoked with `spawnSync` (no shell) and its non-zero status — or its
// signal — becomes this hook's refusal. With no chained hook the exit status is 0.
//
// Exit codes: 0 allowed · 1 refused · 2 usage. Errors are printed as `refused: [<code>] <message>`;
// nothing from the environment is ever echoed.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const publicationHooks = require('../lib/landing/publication-hooks');
const { runGitRaw } = require('../lib/landing/git');

// The wrapper version this driver speaks. Fixed in code: the installed wrapper's own bytes are verified
// to bake it, and nothing here may be widened by an environment variable.
const HOOK_VERSION = 2;
const HOOK_REFERENCE_TRANSACTION = 'reference-transaction';
const HOOK_PRE_PUSH = 'pre-push';
const HOOK_NAMES = Object.freeze([HOOK_REFERENCE_TRANSACTION, HOOK_PRE_PUSH]);
const OWN_OPTIONS = Object.freeze(['--hook', '--root', '--target', '--chain']);
// A full, lowercase Git object id: the only thing a ref read may hand back.
const FULL_OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const EXIT_OK = 0;
const EXIT_REFUSED = 1;
const EXIT_USAGE = 2;
// A refusal's own code is echoed only when it is a plain token: one line, no whitespace, no quoting, no
// path or shell metacharacter. Anything else is not a diagnostic this driver prints.
const CODE_TOKEN_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function refusal(code, message) {
  const error = new Error(`[${code}] ${message}`);
  error.code = code;
  return error;
}

// The ONE diagnostic line: `refused: <text>`, where <text> names the refusal's own stable code when the
// thrower carried one (`error.code` — the policy, store and hook modules all set it) and is the bare
// message otherwise. Two producers already spell the code inside the message (this file's `refusal()`
// and lib/landing/publication-hooks.js's `hookError()`), so a message that opens with its own code is
// never decorated twice, and a thrower with no code — or a code that is not a plain token — keeps
// exactly the message it always printed. Only the code and the message are written: never a stack, an
// argv value, a path or an environment value.
function refusalText(error) {
  const message = error && error.message ? String(error.message) : String(error);
  const code = error && typeof error.code === 'string' && CODE_TOKEN_RE.test(error.code) ? error.code : null;
  if (code === null || message.startsWith(`[${code}] `)) return message;
  return `[${code}] ${message}`;
}

// `--hook/--root/--target/--chain`, each exactly once, then Git's own argv. Deliberately positional and
// exhaustive: an unknown leading option is a usage error, never a silently ignored argument.
function parseOwnArgs(argv) {
  const opts = { hook: null, root: null, target: null, chain: null };
  let index = 0;
  const seen = new Set();
  while (index < argv.length && OWN_OPTIONS.includes(argv[index])) {
    const flag = argv[index];
    if (seen.has(flag)) throw refusal('hook_usage', `option ${flag} was given more than once`);
    seen.add(flag);
    const value = argv[index + 1];
    if (typeof value !== 'string') throw refusal('hook_usage', `option ${flag} needs a value`);
    opts[flag.slice(2)] = value;
    index += 2;
  }
  for (const flag of OWN_OPTIONS) {
    if (!seen.has(flag)) throw refusal('hook_usage', `option ${flag} is required`);
  }
  if (!HOOK_NAMES.includes(opts.hook)) {
    throw refusal('hook_usage', `--hook must be one of ${HOOK_NAMES.join(', ')}`);
  }
  for (const key of ['root', 'target']) {
    if (opts[key] === '') throw refusal('hook_usage', `--${key} must not be empty`);
  }
  return { opts, gitArgv: argv.slice(index) };
}

// The git common directory this hook is running inside must be the parent of the baked landing root.
// A hook copied into another repository (or run from a different worktree of another repository) would
// otherwise decide against the wrong control, so the mismatch is refused before any decision.
function assertRepositoryIdentity(root, cwd, runGit = runGitRaw) {
  const expected = path.dirname(path.resolve(root));
  let res;
  try {
    res = runGit(cwd, ['rev-parse', '--git-common-dir']);
  } catch (error) {
    throw refusal('hook_repository_unknown', `cannot resolve the git common directory in ${cwd}: ${error.message}`);
  }
  if (res.status !== 0 || String(res.stdout).trim() === '') {
    throw refusal('hook_repository_unknown', `cannot resolve the git common directory in ${cwd}`);
  }
  const actual = path.resolve(cwd, String(res.stdout).trim());
  let canonicalExpected;
  let canonicalActual;
  try {
    canonicalExpected = fs.realpathSync(expected);
    canonicalActual = fs.realpathSync(actual);
  } catch (error) {
    throw refusal('hook_repository_unknown', `cannot canonicalize the repository for ${root}: ${error.message}`);
  }
  if (canonicalExpected !== canonicalActual) {
    throw refusal('hook_repository_mismatch', `this hook is installed for ${expected} but git here uses ${actual}`);
  }
}

// The only way this driver looks at a ref. EXACTLY one outcome is "the ref does not exist": git exits 1
// for `rev-parse --verify --quiet` on a missing ref. Every other outcome is a typed refusal, never a
// `null` a caller could read as a genuine creation:
//   * a spawn error (no git, no directory)   -> hook_ref_read_failed
//   * a signal (status null) or any other exit status -> hook_ref_read_failed
//   * success whose output is not a full lowercase object id -> hook_ref_read_failed
function resolveOid(cwd, ref, runGit = runGitRaw) {
  let res;
  try {
    res = runGit(cwd, ['rev-parse', '--verify', '--quiet', ref]);
  } catch (error) {
    throw refusal('hook_ref_read_failed', `cannot read ${ref}: ${error.message}`);
  }
  if (res.status === 1) return null;
  if (res.status !== 0) {
    const how = res.status === null || res.status === undefined ? 'was killed by a signal' : `exited ${res.status}`;
    throw refusal('hook_ref_read_failed', `cannot read ${ref}: git ${how}`);
  }
  const value = String(res.stdout).trim();
  if (!FULL_OID_RE.test(value)) {
    throw refusal('hook_ref_read_failed', `cannot read ${ref}: git printed ${JSON.stringify(value)}`);
  }
  return value;
}

// The driver's own decision. Throws a typed refusal (or the policy module's own) when the movement or
// push is not authorized; returns nothing when it is.
function authorize(parsed, ctx) {
  const { hook, root, target } = parsed.opts;
  assertRepositoryIdentity(root, ctx.cwd, ctx.runGit);
  if (hook === HOOK_REFERENCE_TRANSACTION) {
    const phase = parsed.gitArgv[0];
    if (typeof phase !== 'string' || phase === '') {
      throw refusal('hook_input_invalid', 'the reference-transaction hook needs the transaction phase as its first argument');
    }
    publicationHooks.handleReferenceTransaction(root, {
      phase,
      input: String(ctx.input),
      targetRef: `refs/heads/${target}`,
      env: ctx.env,
      hookVersion: HOOK_VERSION,
      resolveOid: (ref) => resolveOid(ctx.cwd, ref, ctx.runGit),
    }, ctx.deps);
    return;
  }
  const remoteUrl = parsed.gitArgv[1];
  if (typeof parsed.gitArgv[0] !== 'string' || typeof remoteUrl !== 'string' || remoteUrl === '') {
    throw refusal('hook_input_invalid', 'the pre-push hook needs <remote-name> <remote-url> as its arguments');
  }
  publicationHooks.handlePrePush(root, {
    input: String(ctx.input),
    env: ctx.env,
    remoteUrl,
    parentPid: ctx.ppid,
  }, ctx.deps);
}

// Run the chained (foreign) hook with the ORIGINAL argv and the ORIGINAL stdin bytes. `spawnSync` runs the
// file directly — never through a shell — and a non-zero status or a signal becomes this hook's refusal.
function runChained(chainPath, gitArgv, input, ctx) {
  if (typeof chainPath !== 'string' || chainPath === '') return EXIT_OK;
  let stat;
  try {
    stat = fs.statSync(chainPath);
  } catch (error) {
    if (error && error.code === 'ENOENT') return EXIT_OK;
    throw refusal('hook_chain_unreadable', `cannot stat the chained hook ${chainPath}: ${error.message}`);
  }
  if (!stat.isFile()) throw refusal('hook_chain_invalid', `the chained hook ${chainPath} is not a file`);
  const spawn = ctx.spawn || spawnSync;
  const res = spawn(chainPath, gitArgv, { cwd: ctx.cwd, env: ctx.env, input, stdio: ['pipe', 'inherit', 'inherit'] });
  if (res.error) throw refusal('hook_chain_failed', `cannot run the chained hook ${chainPath}: ${res.error.message}`);
  if (res.signal) return EXIT_REFUSED;
  if (typeof res.status === 'number' && res.status !== 0) return res.status;
  return EXIT_OK;
}

// Testable entry point: everything process-shaped (stdin bytes, env, cwd, ppid, spawn, deps) is injected,
// so a test can drive the whole driver in-process without a child (including a faulting `runGit`, so a
// ref-read failure is provable without a real git). Returns the exit status; it never calls process.exit.
function main(argv, options = {}) {
  const stderr = options.stderr || process.stderr;
  let parsed;
  try {
    parsed = parseOwnArgs(Array.isArray(argv) ? argv.slice() : []);
  } catch (error) {
    stderr.write(`refused: ${refusalText(error)}\n`);
    return EXIT_USAGE;
  }
  const ctx = {
    cwd: options.cwd || process.cwd(),
    env: options.env || process.env,
    input: options.input === undefined ? fs.readFileSync(0) : options.input,
    ppid: options.ppid === undefined ? process.ppid : options.ppid,
    spawn: options.spawn || spawnSync,
    runGit: options.runGit || runGitRaw,
    deps: options.deps || {},
  };
  try {
    authorize(parsed, ctx);
  } catch (error) {
    stderr.write(`refused: ${refusalText(error)}\n`);
    return EXIT_REFUSED;
  }
  try {
    return runChained(parsed.opts.chain, parsed.gitArgv, ctx.input, ctx);
  } catch (error) {
    stderr.write(`refused: ${refusalText(error)}\n`);
    return EXIT_REFUSED;
  }
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = {
  HOOK_VERSION,
  HOOK_NAMES,
  OWN_OPTIONS,
  FULL_OID_RE,
  EXIT_OK,
  EXIT_REFUSED,
  EXIT_USAGE,
  assertRepositoryIdentity,
  parseOwnArgs,
  refusalText,
  resolveOid,
  runChained,
  main,
};
