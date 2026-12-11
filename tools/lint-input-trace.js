'use strict';

// THE LINT INPUT TRACER.
//
// The content-keyed result store (tools/lint-result-store.js) keys an entry on its declared
// `inputs` globs. A declaration that is WIDER than what the script reads costs cache hits (every
// unrelated edit moves the key); a declaration NARROWER than what the script reads is a WRONG
// VERDICT -- the store serves a stale PASS for a tree the script would have failed. The declaration
// therefore has to be measured, not guessed, and this module is the measurement.
//
// As a preload --
//
//     LINT_TRACE_OUT=/tmp/entry.json node -r tools/lint-input-trace.js <script> [args...]
//
// -- it records every path the process opens through `fs` (sync and `fs.promises`), every directory
// it lists, and every child it spawns, then writes `{ reads, dirs, spawns }` (absolute paths, sorted,
// deduplicated) to $LINT_TRACE_OUT on exit. A node child inherits the preload through NODE_OPTIONS, so
// a script that shells out to node is traced too, and every writer unions with whatever the file
// already holds: the child's discoveries are never lost by the parent's later write.
//
// Three rules make it safe to run under a real lint:
//
//   * a recording failure is never a script failure -- every hook swallows its own errors and the
//     process exit handler is the only writer, wrapped so a bad output path cannot change an exit code;
//   * the wrappers are transparent -- the original function is called with the caller's own `this`,
//     arguments and return value, and a callback form keeps its callback position;
//   * the output is written ATOMICALLY (temp file + rename in the same directory), so a reader never
//     sees half a trace, and a trace that was never written reads as an empty one rather than as an
//     error.

const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');

// The fs surface the tracer instruments: the sync readers, the promise readers, and the directory
// LISTERS (which land in `dirs`, not `reads` -- a listing is a read of the directory's NAMES, and the
// declaration checker judges it against the children-name globs `dir/*`, never against the directory path itself).
const SYNC_READERS = Object.freeze([
  'readFileSync', 'readdirSync', 'statSync', 'lstatSync', 'existsSync', 'openSync',
  'realpathSync', 'accessSync', 'opendirSync',
]);
const SYNC_LISTERS = Object.freeze(['readdirSync', 'opendirSync']);
const PROMISE_READERS = Object.freeze([
  'readFile', 'readdir', 'stat', 'lstat', 'open', 'access', 'opendir', 'realpath',
]);
const PROMISE_LISTERS = Object.freeze(['readdir', 'opendir']);
// Every way a script reaches another program. `fork` is node by definition; the rest are judged by
// their command name when the preload is inherited (see nodeChildEnv).
const SPAWNERS = Object.freeze(['spawnSync', 'execFileSync', 'execSync', 'spawn', 'execFile', 'exec', 'fork']);

const TRACE_ENV = 'LINT_TRACE_OUT';
// The preload as node itself will spell it in a child's NODE_OPTIONS: this file's absolute path.
const TRACER_PATH = __filename;

function traceFile(env = process.env) {
  const value = env[TRACE_ENV];
  return typeof value === 'string' && value ? value : null;
}

// A path argument as an absolute path, or null for anything that is not a path (an fd number, a
// buffer, a callback). `URL` file objects are accepted the way node accepts them.
function absPathOf(target) {
  if (typeof target === 'string') return target ? path.resolve(target) : null;
  if (target instanceof URL) {
    try {
      return path.resolve(target.pathname);
    } catch {
      /* REPORT: a file URL the platform cannot name is simply not a path this tracer records */
      return null;
    }
  }
  return null;
}

function isNodeCommand(cmd) {
  const base = path.basename(String(cmd)).toLowerCase();
  return base === 'node' || base === 'node.exe' || /^node(?:js)?(?:\.[a-z]+)?$/.test(base);
}

/**
 * The env a child should run with: the caller's own (or the process's) plus this tracer prepended to
 * NODE_OPTIONS, so a node child is traced too. Only node commands are touched (a shell script that
 * spawns node inherits the var it already had), and a NODE_OPTIONS that already names this tracer is
 * left alone rather than doubled.
 */
function nodeChildEnv(cmd, env) {
  if (!isNodeCommand(cmd)) return env;
  const base = { ...(env || process.env) };
  const options = typeof base.NODE_OPTIONS === 'string' ? base.NODE_OPTIONS : '';
  if (options.includes(TRACER_PATH)) return base;
  base.NODE_OPTIONS = `-r ${JSON.stringify(TRACER_PATH)}${options ? ` ${options}` : ''}`;
  return base;
}

// The record. Sets, so a file read a thousand times is one entry.
const reads = new Set();
const dirs = new Set();
const spawns = new Set();
// One write at the end: a hook that fires after `exit` cannot happen, and a partially written trace is
// worse than none.
let installed = false;
let wrote = false;
// True while the tracer reads a child's trace and writes its own: see record().
let inSelfIO = false;

function record(target, into) {
  // The tracer's own I/O is not the traced script's: merging a child's trace and writing this one
  // must not add the output file itself to the evidence.
  if (inSelfIO) return;
  try {
    const abs = absPathOf(target);
    if (abs !== null) into.add(abs);
  } catch {
    /* expected: a non-path argument is not a path this tracer records */
  }
}

function recordSpawn(line) {
  try {
    if (typeof line === 'string' && line) spawns.add(line);
  } catch {
    /* expected: an argument the tracer cannot stringify is not a command line it records */
  }
}

/** One command line per spawn, in the shape the shell would show: `<cmd> <arg> <arg>…`. */
function spawnLine(name, args) {
  const words = (value) => (Array.isArray(value) ? value : []).map((arg) => (typeof arg === 'string' ? arg : String(arg)));
  // `fork(modulePath, args?, options?)` runs node itself; every other API names its command first.
  if (name === 'fork') return ['node', ...words([args[0]]), ...words(args[1])].join(' ').trim();
  return [typeof args[0] === 'string' ? args[0] : String(args[0]), ...words(args[1])].join(' ').trim();
}

function wrapFn(owner, name, handler) {
  const original = owner && owner[name];
  if (typeof original !== 'function') return;
  function wrapper(...args) {
    try {
      handler(args);
    } catch {
      /* expected: recording never changes what the traced call does */
    }
    return original.apply(this, args);
  }
  try {
    Object.defineProperty(owner, name, { value: wrapper, writable: true, configurable: true, enumerable: false });
  } catch {
    /* REPORT: a frozen fs export is left unwrapped; the trace is smaller, never wrong */
  }
}

// A `fs.Dir` (returned by opendir/opendirSync, or constructed directly) reads through its own methods
// rather than through a path argument, so the directory it names is recorded from the Dir instance.
function wrapDirClass() {
  const Dir = fs.Dir;
  if (typeof Dir !== 'function' || !Dir.prototype) return;
  for (const name of ['read', 'readSync', 'close', 'closeSync']) {
    const original = Dir.prototype[name];
    if (typeof original !== 'function') continue;
    Dir.prototype[name] = function wrappedDirMethod(...args) {
      try {
        record(this && this.path, dirs);
      } catch {
        /* expected: recording never changes what the traced call does */
      }
      return original.apply(this, args);
    };
  }
}

function install() {
  if (installed) return;
  installed = true;
  for (const name of SYNC_READERS) {
    wrapFn(fs, name, (args) => record(args[0], SYNC_LISTERS.includes(name) ? dirs : reads));
  }
  const promises = fs.promises;
  for (const name of PROMISE_READERS) {
    wrapFn(promises, name, (args) => record(args[0], PROMISE_LISTERS.includes(name) ? dirs : reads));
  }
  wrapDirClass();
  for (const name of SPAWNERS) {
    wrapFn(childProcess, name, (args) => {
      const cmd = name === 'fork' ? 'node' : args[0];
      recordSpawn(spawnLine(name, args));
      // The child's environment: the options object's position varies by API -- `spawn(cmd, args,
      // opts)`, `execFile(file, args, opts, cb)`, `spawn(cmd, opts)` -- so it is found by shape, and
      // an options object without `env` is completed rather than replaced.
      const options = args.find((arg) => arg && typeof arg === 'object' && !Array.isArray(arg)
        && !Buffer.isBuffer(arg) && !(arg instanceof URL) && typeof arg !== 'function');
      if (options) options.env = nodeChildEnv(cmd, options.env);
    });
  }
}

/** The merged record already on disk, or empty sets: what a child process wrote before this one. */
function readExisting(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    /* expected: nothing on disk yet, or a trace this process cannot read -- start from empty */
    return {};
  }
}

function addAll(target, values) {
  if (!Array.isArray(values)) return;
  for (const value of values) if (typeof value === 'string' && value) target.add(value);
}

/** Write `{ reads, dirs, spawns }` atomically: a temp file in the same directory, then rename. */
function writeTrace(file = traceFile()) {
  if (!file || wrote) return false;
  wrote = true;
  inSelfIO = true;
  try {
    const existing = readExisting(file);
    addAll(reads, existing.reads);
    addAll(dirs, existing.dirs);
    addAll(spawns, existing.spawns);
    const body = JSON.stringify({
      reads: [...reads].sort(),
      dirs: [...dirs].sort(),
      spawns: [...spawns].sort(),
    });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, file);
    return true;
  } catch {
    /* REPORT: an unwritable trace path loses evidence, never a lint result; the caller sees no error */
    return false;
  } finally {
    inSelfIO = false;
  }
}

// ── the declaration checker ─────────────────────────────────────────────────────────────────────
//
// The tracer and the judge live together on purpose: the judge is the only consumer of the trace
// format, and a trace whose shape the judge cannot read is the one way this pair can drift. It is
// exported (never auto-run) so packages/ctm/tests-slow/lint-input-honesty.test.js can judge a
// real chain and tests/lint-input-trace.test.js can judge a fixture.

// The glob matcher the result store keys on: tools/test-impact-graph.js#globRe, the ONE matcher, so a
// declaration is judged by exactly the reader that will use it. Compiled once per glob.
const MATCHERS = new Map();
function matcherFor(glob) {
  if (MATCHERS.has(glob)) return MATCHERS.get(glob);
  // Require lazily: the preload must not pull the graph parser into every traced lint process.
  const { globRe } = require('./test-impact-graph.js');
  const re = globRe(glob);
  MATCHERS.set(glob, re);
  return re;
}

/** Does any declared glob match `rel` (a repo-root-relative, `/`-separated path)? */
function matchesInputs(rel, inputs) {
  for (const glob of inputs) {
    if (typeof glob !== 'string' || !glob) continue;
    if (matcherFor(glob).test(rel)) return true;
  }
  return false;
}

// A path no declaration has to cover: `node_modules/` is not source (the store's own snapshot is
// `git ls-files`, which never names it), and `.git/` is git's metadata, which git reports as neither
// tracked nor untracked -- a read of either can never make a stored key stale, so demanding a glob
// for it would only push every declaration wider than the tree it describes.
function isIgnoredTreePath(rel) {
  const segments = rel.split('/');
  return segments.includes('node_modules') || segments[0] === '.git';
}

/**
 * Every traced read that the entry's declaration does not cover.
 *
 * @param {object}   o
 * @param {string}   o.entry    the entry's argv.join(' ') -- how a failure is named
 * @param {string}   o.repoRoot the repository root every path is made relative to
 * @param {string[]} o.inputs   the entry's declared globs; `['**']` covers everything
 * @param {string[]} [o.reads]  absolute file paths the trace recorded
 * @param {string[]} [o.dirs]   absolute directory paths whose children names were listed
 * @param {Set<string>|string[]} [o.closure] files the entry's script requires (the store's own closure)
 * @param {(abs:string)=>boolean} [o.isDirectory] an oracle for "is this traced path a directory";
 *        defaults to fs.statSync. A directory is judged on its children's NAMES, never on its path.
 * @returns {{ entry: string, path: string, rel: string, kind: 'read'|'dir', reason: string }[]}
 */
function undeclaredReads({
  entry,
  repoRoot,
  inputs,
  reads: readPaths = [],
  dirs: dirPaths = [],
  closure = [],
  isDirectory,
  readdir,
} = {}) {
  const declared = Array.isArray(inputs) && inputs.length ? inputs : ['**'];
  if (declared.includes('**')) return [];
  const covered = closure instanceof Set ? closure : new Set(closure || []);
  const statIsDir = isDirectory || ((abs) => {
    try {
      return fs.statSync(abs).isDirectory();
    } catch {
      /* expected: a path that vanished between the run and the judgement is not a directory here */
      return false;
    }
  });
  const listDir = readdir || ((abs) => {
    try {
      return fs.readdirSync(abs);
    } catch {
      /* expected: a directory this process cannot list has no children to judge against */
      return [];
    }
  });
  const relOf = (abs) => {
    const rel = path.relative(repoRoot, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    return rel.split(path.sep).join('/');
  };
  const skip = (rel) => rel === null || isIgnoredTreePath(rel);
  const problems = [];
  // The declaration must cover a directory's CHILDREN, by name, for both kinds of evidence: a listing
  // (`dirs`) enumerated them, and a read of a directory (statSync/existsSync/openSync on one) can
  // reach them without the tracer seeing which name was used. `dir/*` or broader, never the bare path.
  const childrenCovered = (abs, rel) => {
    const children = listDir(abs);
    const names = children.length ? children : ['x'];
    return names.every((name) => matchesInputs(`${rel}/${name}`, declared));
  };
  const check = (abs, kind) => {
    const rel = relOf(abs);
    if (skip(rel)) return;
    if (covered.has(abs)) return;
    if (kind === 'dir') {
      if (childrenCovered(abs, rel)) return;
      problems.push({
        entry, path: abs, rel, kind, reason: `lists \`${rel}\` and no declared input covers its children names`,
      });
      return;
    }
    if (matchesInputs(rel, declared)) return;
    if (statIsDir(abs) && childrenCovered(abs, rel)) return;
    problems.push({
      entry, path: abs, rel, kind, reason: `reads \`${rel}\` and no declared input matches it`,
    });
  };
  for (const abs of readPaths) if (typeof abs === 'string' && abs) check(abs, 'read');
  for (const abs of dirPaths) if (typeof abs === 'string' && abs) check(abs, 'dir');
  return problems;
}

/** The declaration checker's one-liner: the failure text a test prints, or [] when the declaration is honest. */
function formatProblems(problems) {
  return problems.map((p) => `${p.entry}: ${p.reason}`);
}

if (traceFile()) {
  try {
    install();
    // `exit` is the last moment a synchronous write is possible; an async write here would be cut off.
    process.on('exit', () => {
      writeTrace();
    });
  } catch {
    /* REPORT: a preload that cannot install is a missing trace, never a failure of the traced script */
  }
}

module.exports = {
  TRACE_ENV,
  TRACER_PATH,
  absPathOf,
  isNodeCommand,
  nodeChildEnv,
  install,
  writeTrace,
  matchesInputs,
  undeclaredReads,
  formatProblems,
  // The recorder's own state, for a test that installs the hooks in-process rather than in a child.
  state: { reads, dirs, spawns },
};
