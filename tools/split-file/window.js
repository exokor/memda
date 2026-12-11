'use strict';

// The conflict window check. Before a file is split the landing queue wants to know how
// many local branches currently hold a change to it, because git cannot rename-detect a 1->N split and a
// branch that added six lines to a 54,000-line file conflicts with exactly the split of the whole file.
//
//   node tools/split-file.js window <file> [--since 7d] [--require-empty]
//
// prints `window: <file> branches=<n>` then one `  <branch> +<added>/-<deleted>` line per local branch
// whose diff against its merge-base with `main` touches <file>, sorted by changed lines descending.
// Exit 0; exit 3 when n > 0 and --require-empty. Usage errors exit 2.
//
// Every git call goes through execFileSync('git', [args…]) — never a shell string — so a branch name or a
// path with spaces, `%`, or `$(…)` cannot be reinterpreted by a shell.

const { execFileSync } = require('node:child_process');

const USAGE = 'usage: node tools/split-file.js window <file> [--since 7d] [--require-empty]';
const DEFAULT_SINCE = '7d';
const UNIT_MS = { s: 1000, m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000, w: 7 * 24 * 60 * 60 * 1000 };

// stderr is piped rather than inherited: git's progress chatter is not this command's output, and a caller
// that captures the tool's stderr (the tests) must not also receive it.
const GIT_STDIO = ['ignore', 'pipe', 'pipe'];

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: GIT_STDIO });
}

// `7d`, `12h`, `30m`, `90s`, `2w`, or a bare number of seconds. Anything else is a usage error: a
// silently-ignored --since would widen or narrow the window the landing decision is made on.
function parseSince(value) {
  const match = /^(\d+)([smhdw]?)$/.exec(String(value).trim());
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2] || 's';
  return amount * UNIT_MS[unit];
}

function parseArgs(argv) {
  const positional = [];
  let since = DEFAULT_SINCE;
  let requireEmpty = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--require-empty') { requireEmpty = true; continue; }
    if (arg === '--since') {
      since = argv[i + 1];
      i += 1;
      if (since === undefined) return { error: `--since needs a value\n${USAGE}` };
      continue;
    }
    if (arg.startsWith('--since=')) { since = arg.slice('--since='.length); continue; }
    if (arg.startsWith('-')) return { error: `unknown option ${arg}\n${USAGE}` };
    positional.push(arg);
  }
  if (positional.length !== 1) return { error: USAGE };
  const windowMs = parseSince(since);
  if (windowMs === null) return { error: `window: cannot parse --since ${since} (use 90s, 30m, 12h, 7d or 2w)\n${USAGE}` };
  return { file: positional[0], since, windowMs, requireEmpty };
}

// `%(committerdate:unix)` is the branch tip's own commit date — the same clock the landing queue reasons
// about, not the reflog or the file's mtime.
function branchRows(cwd) {
  const out = git(['for-each-ref', '--format=%(refname:short) %(committerdate:unix)', 'refs/heads'], cwd);
  return out.split('\n').filter((line) => line.trim().length > 0).map((line) => {
    const [name, unix] = line.split(' ');
    return { name, committerdate: Number(unix) };
  });
}

function isAncestorOfMain(branch, onto, cwd) {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', branch, onto], { cwd, stdio: 'ignore' });
    return true;
  } catch (error) {
    // RETHROW: exit 1 is "not an ancestor" — the ordinary answer here, not a failure. Anything else (a
    // branch that vanished, a broken repo) is re-raised so the caller reports it instead of counting 0.
    if (error.status === 1) return false;
    throw error;
  }
}

// `git diff --numstat <merge-base> <branch> -- <file>` -> '+added -deleted', or `-`/`-` for a binary
// change. A binary change still opens the window (the branch touches the file), so it counts with +0/-0.
function numstat(branch, mergeBase, file, cwd) {
  const out = git(['diff', '--numstat', mergeBase, branch, '--', file], cwd).trim();
  if (out.length === 0) return null;
  const rows = out.split('\n').filter((line) => line.trim().length > 0).map((line) => {
    const [added, deleted] = line.split('\t');
    const number = (value) => (/^\d+$/.test(value) ? Number(value) : 0);
    return { added: number(added), deleted: number(deleted), binary: added === '-' };
  });
  return rows.reduce((total, row) => ({
    added: total.added + row.added,
    deleted: total.deleted + row.deleted,
    binary: total.binary || row.binary,
  }), { added: 0, deleted: 0, binary: false });
}

// Lists local open branches whose diff against their merge-base touches the file.
function collect(args, options) {
  const cwd = options.cwd || process.cwd();
  const onto = options.onto || 'main';
  const cutoff = Date.now() - args.windowMs;
  const rows = [];
  for (const branch of branchRows(cwd)) {
    if (branch.committerdate * 1000 < cutoff) continue; // no commit newer than --since
    if (isAncestorOfMain(branch.name, onto, cwd)) continue; // already merged into the target
    const mergeBase = git(['merge-base', onto, branch.name], cwd).trim();
    const delta = numstat(branch.name, mergeBase, args.file, cwd);
    if (delta === null) continue; // the branch does not touch the file: no window
    rows.push({ branch: branch.name, ...delta, lines: delta.added + delta.deleted });
  }
  rows.sort((left, right) => right.lines - left.lines || left.branch.localeCompare(right.branch));
  return { cwd, onto, rows };
}

function runWindow(argv = [], options = {}) {
  const args = parseArgs(argv);
  if (args.error) {
    process.stderr.write(`${args.error}\n`);
    return { code: 2, lines: [] };
  }
  const cwd = options.cwd || process.cwd();
  let count = 0;
  let rows = [];
  try {
    ({ rows } = collect(args, options));
    count = rows.length;
  } catch (error) {
    /* handled: a git failure (no such ref, not a repository) is a usage error on stderr, never a window of 0 */
    process.stderr.write(`window: ${error.message.trim()}\n`);
    return { code: 2, lines: [] };
  }
  const lines = [`window: ${args.file} branches=${count}`];
  for (const row of rows) lines.push(`  ${row.branch} +${row.added}/-${row.deleted}`);
  for (const line of lines) process.stdout.write(`${line}\n`);
  return { code: count > 0 && args.requireEmpty ? 3 : 0, lines, branches: count, rows };
}

if (require.main === module) process.exitCode = runWindow(process.argv.slice(2)).code;

module.exports = { runWindow, parseSince, parseArgs, USAGE };
