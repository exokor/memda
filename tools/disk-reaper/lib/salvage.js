'use strict';

// For a dirty or unmerged worktree that would otherwise be report-only: commit the WIP, tag it
// `salvage/<YYYYMMDD>/<name>`, copy ignored-but-valuable files out, verify, and hand the
// tree to `remove.removeWorktree` (which this module never calls itself -- run.js owns the
// removal + ledger, exactly like the clean path).
//
// The kept prior-art constants -- DROP_DIRS, SECRETISH, DBISH and the 50 MB cap -- are
// copied verbatim from the original salvage script. Its NEVER/NEVER_CONTAINS lane lists
// are deliberately NOT ported: NEVER was a snapshot of the lanes live on one machine at
// one time (stale and machine-specific for a permanent daily tool -- live lanes are already
// protected by the ownership "ended" rule, holders and idle time, and salvage only sees
// items that already passed those checks), and NEVER_CONTAINS' `memda-*pack*` shapes are
// already covered by DEFAULT_PROTECT_GLOBS in constants.js ('memda-*', '*-pack*', '*pack-*'),
// whose items carry verdict `skip` and so can never reach salvage. The only git writes are
// `add`, `commit`, `tag` and `switch -c` (detached HEAD only); nothing here deletes a
// branch or tag, pushes or fetches, and no hooks run (`-c core.hooksPath=/dev/null`, the way
// the original did it -- it ALSO passed `--no-verify`, which this port drops).

const fs = require('node:fs');
const path = require('node:path');

const { REASONS, SALVAGE_TARGET_REASONS } = require('./constants');
// A symlink copied out of a salvaged worktree is created through packages/shared/platform/ (the platform
// seam: POSIX symlink, win32 hard link or copy), never by a raw fs call.
const { linkFile } = require('../../../packages/shared/platform/link-primitives.js');

// Files at or over this size are never committed or copied.
const BIG = 50 * 1024 * 1024;
const DROP_DIRS = Object.freeze(new Set([
  'node_modules', '.cache', 'build', 'dist', 'coverage', '.next', '.turbo', '__pycache__',
  '.pytest_cache', '.worktrees', '.npm', 'playwright-report', 'test-results',
]));
const SECRETISH = /(^|\/)(\.env(\..*)?|.*\.pem|.*\.key|id_rsa.*|id_ed25519.*|credentials.*|.*\.p12|provider\.key)$/;
const DBISH = /\.(db|sqlite|sqlite3)(-wal|-shm|-journal)?$/;

// A fixed author identity via env, so a salvage commit is attributable
// on any machine regardless of the repo's local config.
const SALVAGE_AUTHOR = Object.freeze({
  name: 'disk-reaper salvage',
  email: 'disk-reaper-salvage@localhost',
});

// The `git -c ...` prefix prepended to every git call so no hook runs.
const HOOKLESS = Object.freeze(['-c', 'core.hooksPath=/dev/null']);

/** The report reasons `--salvage` acts on -- dirty or unmerged, and nothing else. */
function isSalvageCandidate(reasons) {
  return Array.isArray(reasons)
    && reasons.length > 0
    && reasons.every((reason) => SALVAGE_TARGET_REASONS.has(reason));
}

/** The `salvage/<YYYYMMDD>/...` date stamp, local time. */
function salvageDateStamp(ms) {
  const d = new Date(ms);
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}${month}${day}`;
}

/** Run one git command through the ctx invoker with hooks disabled. Throws on non-zero. */
function gitRun(ctx, args, cwd, env) {
  return ctx.invoke('git', [...HOOKLESS, ...args], { cwd, env: env || ctx.gitEnv });
}

/** As gitRun, but capture the failure (the original's `check=False` calls). */
function gitTry(ctx, args, cwd, env) {
  try {
    return { ok: true, stdout: String(gitRun(ctx, args, cwd, env)), status: 0 };
  } catch (error) {
    return {
      ok: false,
      stdout: '',
      status: typeof error.status === 'number' ? error.status : null,
      error,
    };
  }
}

function splitZ(raw) {
  return String(raw).split('\0').filter((token) => token.length > 0);
}

/** Parse `git status --porcelain -uall -z` into `{code, file}` entries (rename-aware). */
function parseStatusZ(raw) {
  const tokens = String(raw).split('\0');
  const out = [];
  for (let i = 0; i < tokens.length;) {
    const entry = tokens[i];
    i += 1;
    if (!entry) continue;
    const code = entry.slice(0, 2);
    const file = entry.slice(3);
    if (code[0] === 'R' || code[0] === 'C') i += 1; // a rename/copy source follows
    out.push({ code, file });
  }
  return out;
}

/**
 * Step 1: refuse when any status entry is a secret/db shape, lives under node_modules,
 * or is over the 50 MB cap. Returns `{ bad: [...] }`; an empty `bad` means the committable
 * set is safe to salvage.
 */
function screenEntries(worktree, entries) {
  const bad = [];
  for (const { file } of entries) {
    let size = 0;
    try {
      size = fs.lstatSync(path.join(worktree, file)).size;
    } catch {
      // expected: the path is a bare directory entry or was raced away -- size 0.
      size = 0;
    }
    if (`/${file}`.includes('/node_modules/') || SECRETISH.test(file) || DBISH.test(file) || size > BIG) {
      bad.push(`${file}(${size})`);
    }
  }
  return { bad };
}

/** Collect every file/symlink under `root`, skipping `.git` and DROP_DIRS subtrees. */
function collectFiles(root, out = []) {
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      // expected: EACCES / raced deletion -- the subtree contributes no files.
      continue;
    }
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        if (!DROP_DIRS.has(entry.name)) stack.push(full);
      } else {
        out.push(full);
      }
    }
  }
  return out;
}

/** Copy one ignored entry (file, symlink or dir tree) to `dest`, listing skips. */
function copyIgnoredEntry(worktree, rel, dest, copied, listed) {
  const clean = rel.replace(/\/$/, '');
  if (clean.split('/').some((part) => DROP_DIRS.has(part))) return;
  const src = path.join(worktree, clean);
  let stat;
  try {
    stat = fs.lstatSync(src);
  } catch {
    // expected: the ignored path vanished between listing and copying -- nothing to copy.
    return;
  }
  const files = stat.isDirectory() && !stat.isSymbolicLink() ? collectFiles(src) : [src];
  for (const file of files) {
    const relPath = path.relative(worktree, file);
    let size = 0;
    try {
      size = fs.lstatSync(file).size;
    } catch {
      // expected: the file vanished -- skip it.
      continue;
    }
    if (size > BIG) {
      listed.push(`${relPath}(${size})`);
      continue;
    }
    const out = path.join(dest, relPath);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    try {
      if (fs.lstatSync(file).isSymbolicLink()) {
        try {
          fs.unlinkSync(out);
        } catch {
          // expected: no stale destination entry to clear.
        }
        linkFile(fs.readlinkSync(file), out);
      } else {
        fs.copyFileSync(file, out);
      }
      copied.push(relPath);
    } catch (error) {
      listed.push(`${relPath}(copy-error:${error.code || 'error'})`);
    }
  }
}

/**
 * Step 5: copy every ignored file not under DROP_DIRS to `<stateDir>/salvage/<name>/`.
 * Returns the destination, the copied relative paths (for verify step 6) and the skips.
 */
function copyIgnored(ctx, worktree, name, stateDir) {
  const dest = path.join(stateDir, 'salvage', name);
  fs.mkdirSync(dest, { recursive: true });
  const copied = [];
  const listed = [];
  const raw = gitTry(ctx, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], worktree);
  for (const rel of splitZ(raw.stdout)) copyIgnoredEntry(worktree, rel, dest, copied, listed);
  return { dest, copied, listed };
}

/** True when every copied file's destination bytes equal its source bytes. */
function verifyCopies(worktree, dest, copied) {
  for (const rel of copied) {
    const src = path.join(worktree, rel);
    const out = path.join(dest, rel);
    try {
      const srcStat = fs.lstatSync(src);
      if (srcStat.isSymbolicLink()) {
        if (fs.readlinkSync(src) !== fs.readlinkSync(out)) return { ok: false, reason: `copy-mismatch:${rel}` };
      } else if (!fs.readFileSync(src).equals(fs.readFileSync(out))) {
        return { ok: false, reason: `copy-mismatch:${rel}` };
      }
    } catch {
      // expected: a copied file we can no longer read -- a verify failure, never a pass.
      return { ok: false, reason: `copy-missing:${rel}` };
    }
  }
  return { ok: true };
}

/**
 * The 4-way verify plus the copied-files check
 * this port adds: the tag resolves to the tip, the non-ignored status is empty, the index tree equals
 * the tag tree, the worktree equals the tag tree, and every copied file matches its source.
 */
function verifySalvage(ctx, { path: worktree, tag, tip, dest, copied }) {
  const resolved = gitTry(ctx, ['rev-parse', `${tag}^{commit}`], worktree);
  if (!resolved.ok || resolved.stdout.trim() !== tip) return { ok: false, reason: 'tag-tip' };
  const status = gitTry(ctx, ['status', '--porcelain', '-uall'], worktree);
  if (!status.ok || status.stdout.trim() !== '') return { ok: false, reason: 'status-not-clean' };
  const indexTree = gitTry(ctx, ['write-tree'], worktree);
  const tagTree = gitTry(ctx, ['rev-parse', `${tag}^{tree}`], worktree);
  if (!indexTree.ok || !tagTree.ok || indexTree.stdout.trim() !== tagTree.stdout.trim()) {
    return { ok: false, reason: 'index-tree' };
  }
  const diff = gitTry(ctx, ['diff', '--quiet', tag], worktree);
  if (!diff.ok) return { ok: false, reason: 'worktree-differs' };
  return verifyCopies(worktree, dest, copied);
}

/** Create (or reuse) the `salvage/<date>/<name>` tag at `tip`, disambiguating a clash. */
function ensureTag(ctx, worktree, name, tip, branch, stamp) {
  let tag = `salvage/${stamp}/${name}`;
  const present = gitTry(ctx, ['rev-parse', '--verify', '-q', `refs/tags/${tag}`], worktree);
  if (present.ok) {
    const existing = gitTry(ctx, ['rev-parse', `${tag}^{commit}`], worktree).stdout.trim();
    if (existing !== tip) tag = `${tag}-${tip.slice(0, 8)}`;
  }
  if (!gitTry(ctx, ['rev-parse', '--verify', '-q', `refs/tags/${tag}`], worktree).ok) {
    const created = gitTry(ctx, ['tag', '-a', tag, tip, '-m', `disk-reaper salvage ${stamp}: ${name} (branch ${branch})`], worktree);
    if (!created.ok) return { ok: false, reason: `tag-failed:${created.status}` };
  }
  return { ok: true, tag };
}

/** The refusal result: keep the worktree, report `salvage-refused:<why>`. */
function refuse(log, why) {
  log('salvage-refused', { reason: why });
  return { ok: false, refused: true, reason: why, reasonForReport: `${REASONS.salvageRefused}:${why}` };
}

/**
 * Run the salvage procedure for one dirty/unmerged worktree. Returns
 * `{ ok:true, branch, tag, tip, filesCommitted, copied, dest }` or
 * `{ ok:false, reasonForReport, reason }`. The caller removes the worktree on `ok`.
 *
 * @param {{path: string, head: (string|null)}} item
 * @param {object} ctx  run.js context (invoke, gitEnv, now, stateDir, salvageLog)
 * @param {{verify?: Function}} [deps]  test seam: override the 4-way verify
 */
function salvageWorktree(item, ctx, deps = {}) {
  const worktree = item.path;
  const name = path.basename(worktree);
  const log = typeof ctx.salvageLog === 'function' ? ctx.salvageLog : () => {};
  log('salvage-begin');

  // 1. screen the committable set: secrets, DBs, node_modules and >50 MB are refused.
  const status = gitTry(ctx, ['status', '--porcelain', '-uall', '-z'], worktree);
  if (!status.ok) return refuse(log, `status-failed:${status.status}`);
  const screen = screenEntries(worktree, parseStatusZ(status.stdout));
  if (screen.bad.length > 0) return refuse(log, `secret-db-or-large: ${screen.bad.join('; ')}`);

  // 2. a detached HEAD gets a branch before the commit.
  let branch;
  const sym = gitTry(ctx, ['symbolic-ref', '--quiet', '--short', 'HEAD'], worktree);
  if (!sym.ok || sym.stdout.trim() === '') {
    branch = `salvage/${name}`;
    if (gitTry(ctx, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`], worktree).ok) {
      branch = `${branch}-${String(item.head || 'detached').slice(0, 8)}`;
    }
    const switched = gitTry(ctx, ['switch', '-c', branch], worktree);
    if (!switched.ok) return refuse(log, `branch-create-failed:${switched.status}`);
    log('salvage-branch', { branch });
  } else {
    branch = sym.stdout.trim();
  }

  // 3. commit the WIP (tracked + untracked non-ignored) with the fixed identity.
  if (!gitTry(ctx, ['add', '-A'], worktree).ok) return refuse(log, 'add-failed');
  const staged = splitZ(gitTry(ctx, ['diff', '--cached', '--name-only', '-z'], worktree).stdout);
  const stamp = salvageDateStamp(ctx.now());
  let filesCommitted = 0;
  if (staged.length > 0) {
    const env = {
      ...ctx.gitEnv,
      GIT_AUTHOR_NAME: SALVAGE_AUTHOR.name,
      GIT_AUTHOR_EMAIL: SALVAGE_AUTHOR.email,
      GIT_COMMITTER_NAME: SALVAGE_AUTHOR.name,
      GIT_COMMITTER_EMAIL: SALVAGE_AUTHOR.email,
    };
    const message = `salvage WIP, not reviewed: ${name}\n\nArchival commit by the disk-reaper --salvage phase (${stamp}) before\n`
      + 'removing an idle worktree; committed with core.hooksPath disabled, not on main.';
    const committed = gitTry(ctx, ['commit', '-q', '-m', message], worktree, env);
    if (!committed.ok) return refuse(log, `commit-failed:${committed.status}`);
    filesCommitted = staged.length;
    log('salvage-commit', { filesCommitted });
  }
  const tip = gitTry(ctx, ['rev-parse', 'HEAD'], worktree).stdout.trim();

  // 4. tag the WIP commit.
  const tagged = ensureTag(ctx, worktree, name, tip, branch, stamp);
  if (!tagged.ok) return refuse(log, tagged.reason);
  log('salvage-tag', { tag: tagged.tag, tip });

  // 5. copy ignored-but-valuable files out.
  const copied = copyIgnored(ctx, worktree, name, ctx.stateDir);
  log('salvage-copy', { dest: copied.dest, copied: copied.copied.length, skipped: copied.listed.length });

  // 6. verify before any removal.
  const verify = typesafeVerify(deps.verify);
  const verdict = verify(ctx, { path: worktree, tag: tagged.tag, tip, dest: copied.dest, copied: copied.copied });
  if (!verdict.ok) {
    log('salvage-verify', { ok: false, reason: verdict.reason });
    return { ok: false, verified: false, reasonForReport: `${REASONS.salvageRefused}:verify-failed:${verdict.reason}` };
  }
  log('salvage-verify', { ok: true });
  return { ok: true, branch, tag: tagged.tag, tip, filesCommitted, copied: copied.copied.length, dest: copied.dest };
}

function typesafeVerify(override) {
  return typeof override === 'function' ? override : verifySalvage;
}

module.exports = {
  BIG,
  DROP_DIRS,
  SECRETISH,
  DBISH,
  SALVAGE_AUTHOR,
  isSalvageCandidate,
  salvageDateStamp,
  parseStatusZ,
  screenEntries,
  copyIgnored,
  verifySalvage,
  ensureTag,
  salvageWorktree,
};
