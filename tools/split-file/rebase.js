'use strict';

// Normalize both sides of a split so the owner's branch replays with no conflict.
//
//   node tools/split-file.js rebase --plan <plan> --branch <b> [--onto main] [--allow-sha-mismatch]
//
// A branch created before a file was split conflicts with the split itself: git cannot rename-detect a
// 1 -> N split, so the branch's edit to the monolithic entry collides with every new part file. This answers
// it the way `git renormalize` does — apply the SAME deterministic transform to both sides of the merge —
// then hand the owner the ordinary rebase command to run:
//
//   1. base' = a synthetic commit of `merge-base(<onto>, <b>)` + `apply --plan P`.
//   2. tip'  = a synthetic commit of <b>'s tip + the same transform, whose parent is base'.
//   3. print the two shas, `git rebase --onto <onto> <base'> <tip'>`, and whether that rebase will be clean.
//
// <b> and <onto> are never modified: everything happens in a temporary `git worktree` that is removed in a
// `finally`, on every path out of the function.
//
// Two details of the transform, both read off the plan rather than invented here:
//   * the branch side is re-planned from the branch tip's own bytes (its SHA-256 differs from the plan's by
//     definition — the branch edited the file), keeping P's part membership for every name P knows and
//     placing a name P does not know in the part of its nearest preceding known name (cut placement);
//   * both sides apply the SAME COPY of P (same bytes as P whenever P describes the base), so the
//     loader/state header comments that quote the plan path are equal on both sides and the replay carries
//     only the branch's own change; the plan the owner passed is never written to or moved.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const { analyze } = require('./analyze.js');
const { plan } = require('./plan.js');
const { MANIFEST_DIR, slugFor } = require('./emit-cjs.js');

const DISPATCHER = path.join(__dirname, '..', 'split-file.js');
const USAGE = 'usage: node tools/split-file.js rebase --plan <plan> --branch <b> [--onto main] [--allow-sha-mismatch]';

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function optionValue(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function parseArgs(argv) {
  const known = new Set(['--plan', '--branch', '--onto', '--allow-sha-mismatch']);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--allow-sha-mismatch') continue;
    if (!known.has(arg)) return { error: `unknown option ${arg}\n${USAGE}` };
    if (argv[i + 1] === undefined) return { error: `${arg} needs a value\n${USAGE}` };
    i += 1;
  }
  const planArg = optionValue(argv, '--plan');
  const branch = optionValue(argv, '--branch');
  if (!planArg || !branch) return { error: USAGE };
  return {
    planArg,
    branch,
    onto: optionValue(argv, '--onto') || 'main',
    allowShaMismatch: argv.includes('--allow-sha-mismatch'),
  };
}

// ---------------------------------------------------------------------------------------------------
// git plumbing. execFileSync('git', args) everywhere (never a shell string), cwd pinned to the tree the
// command belongs to.
// ---------------------------------------------------------------------------------------------------

// stderr is piped, not inherited: git's progress chatter is not this command's output, and a caller that
// captures the tool's stderr (the tests, the dispatcher) must not receive it either.
const GIT_STDIO = ['ignore', 'pipe', 'pipe'];

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: GIT_STDIO });
}

// A synthetic normalization commit is not the user's authored work, but `git commit`/`git commit-tree`
// still need an identity. Use the repo's own when it has one; fall back to a fixed one so the tool works in
// a bare fixture repo (tests) exactly as it does in a configured checkout.
function identityArgs(cwd) {
  try {
    const email = execFileSync('git', ['config', '--get', 'user.email'], { cwd, encoding: 'utf8', stdio: GIT_STDIO }).trim();
    if (email.length > 0) return [];
  } catch (error) {
    /* handled: exit 1 simply means "no identity configured"; the fixed fallback below is used instead */
    if (error.status !== 1) throw error;
  }
  return ['-c', 'user.name=split-file', '-c', 'user.email=split-file@example.invalid'];
}

function commit(cwd, args) {
  return git(cwd, [...identityArgs(cwd), ...args]);
}

// `git worktree add --detach <dir> <sha>` — the temp dir must not exist yet.
function addWorktree(cwd, dir, sha) {
  git(cwd, ['worktree', 'add', '--detach', dir, sha]);
}

// Every path out of runRebase goes through this, and it never throws. `removed` says whether the
// worktree was actually created — a failed `worktree add` should not send a spurious failure to stderr.
function cleanup(cwd, dir, tmpRoot, removed) {
  let needsPrune = !removed;
  if (removed) {
    try {
      git(cwd, ['worktree', 'remove', '--force', dir]);
    } catch (error) {
      /* handled: rm -rf below takes the directory and `git worktree prune` drops the leftover record */
      needsPrune = true;
      process.stderr.write(`rebase: git worktree remove --force failed: ${error.message.trim()}\n`);
    }
  }
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch (error) {
    /* handled: a temp directory left behind is reported, never thrown out of the cleanup path */
    process.stderr.write(`rebase: could not remove ${tmpRoot}: ${error.message}\n`);
  }
  if (needsPrune) {
    try {
      git(cwd, ['worktree', 'prune']);
    } catch (error) {
      /* expected: prune is best-effort tidy-up of a record whose directory is already gone */
    }
  }
}

// `node tools/split-file.js apply --plan <plan>` inside <dir>. The dispatcher path is absolute so the command
// works in a worktree that does not itself contain the tool.
function applyIn(dir, planPath) {
  return execFileSync(process.execPath, [DISPATCHER, 'apply', '--plan', planPath], {
    cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: GIT_STDIO,
  });
}

// ---------------------------------------------------------------------------------------------------
// The branch-side plan ("cut placement"): P's membership is the template.
// ---------------------------------------------------------------------------------------------------

// planWithTemplate(model, planOptions, template) -> the branch tip's plan.
//
// Every top-level name the template knows keeps the template's part (same id, alias and order); a name the
// template does not know goes to the part of its nearest preceding known name, or — when nothing precedes
// it — of the nearest following one, and part 0 when the template lists no names at all. Ranges are
// re-derived from THIS model's statements, because the branch's line numbers are the only ones `apply` will
// splice; everything else (state lists, init grouping, refusals, notes) is the ordinary planner's answer.
function planWithTemplate(model, planOptions, template) {
  const fresh = plan(model, planOptions);
  const templateParts = Array.isArray(template.parts) ? template.parts : [];
  if (templateParts.length === 0) return fresh;
  const partIndexByName = new Map();
  templateParts.forEach((part, index) => {
    for (const name of part.names || []) partIndexByName.set(name, index);
  });

  const functions = (model.statements || []).filter((statement) => statement.kind === 'fn' && statement.name);
  const known = functions.map((statement) => partIndexByName.get(statement.name));
  const slots = templateParts.map((part) => ({ id: part.id, alias: part.alias, names: [], ranges: [] }));
  let previous = null;
  functions.forEach((statement, position) => {
    let index = known[position];
    if (index === undefined) {
      if (previous !== null) {
        index = previous;
      } else {
        const next = known.slice(position + 1).find((candidate) => candidate !== undefined);
        index = next === undefined ? 0 : next;
      }
    }
    previous = index;
    const slot = slots[index];
    slot.names.push(statement.name);
    slot.ranges.push([statement.line, statement.endLine]);
  });
  return { ...fresh, parts: slots };
}

// ---------------------------------------------------------------------------------------------------
// Conflict report: `git merge-tree --write-tree --merge-base=<base'> <onto> <tip'>` performs exactly the
// three-way merge `git rebase --onto <onto> <base'> <tip'>` will perform for the single commit it replays
// (merge base = base'), so it answers "will the owner's rebase conflict?" without touching any ref.
// Without --merge-base git would compute the merge base from the commit graph instead — base' is synthetic
// and unknown to <onto>, that answer is a whole-tree add/add conflict and says nothing about the rebase.
// ---------------------------------------------------------------------------------------------------

function conflictPaths(text) {
  const paths = new Set();
  for (const raw of String(text).split('\n')) {
    const match = /^CONFLICT \([^)]*\): (.*)$/.exec(raw.trim());
    if (!match) continue;
    const rest = match[1].replace(/^Merge conflict in /, '').split(/ (?:deleted|modified|renamed|added) in /)[0];
    if (rest.length > 0) paths.add(rest.trim());
  }
  return [...paths].sort();
}

function mergeTreeVerdict(cwd, onto, mergeBase, tip) {
  try {
    execFileSync('git', ['merge-tree', '--write-tree', `--merge-base=${mergeBase}`, onto, tip],
      { cwd, encoding: 'utf8', stdio: GIT_STDIO });
    return { clean: true, paths: [] };
  } catch (error) {
    // RETHROW: exit 1 is the documented "conflicts" answer and is returned as a verdict; anything else is a
    // real git failure and is re-raised so the caller reports it instead of calling an unknown failure clean.
    if (error.status !== 1) throw error;
    return { clean: false, paths: conflictPaths(`${error.stdout || ''}\n${error.stderr || ''}`) };
  }
}

// ---------------------------------------------------------------------------------------------------

function readPlanFile(planAbs) {
  let raw = null;
  try {
    raw = fs.readFileSync(planAbs, 'utf8');
  } catch (error) {
    /* handled: an unreadable --plan is a usage error reported by the caller */
    return { error: `rebase: cannot read --plan ${planAbs}: ${error.message}` };
  }
  try {
    return { raw, plan: JSON.parse(raw) };
  } catch (error) {
    /* handled: a plan that is not JSON is a usage error reported by the caller */
    return { error: `rebase: ${planAbs} is not JSON: ${error.message}` };
  }
}

// The manifest records the digest of the plan file that produced it; the branch side applies a derived plan
// written to a temp path, so that one field is set back to the digest of the plan the owner passed. Every
// other byte of the manifest is left as `apply` wrote it.
function normalizeManifest(worktree, entry, planDigest) {
  const rel = path.posix.join(MANIFEST_DIR, `${slugFor(entry)}.json`);
  const abs = path.join(worktree, rel);
  let manifest = null;
  try {
    manifest = JSON.parse(fs.readFileSync(abs, 'utf8'));
  } catch (error) {
    /* handled: an apply that wrote no manifest leaves nothing to normalize; the commit still lands */
    return null;
  }
  manifest.planSha256 = planDigest;
  fs.writeFileSync(abs, `${JSON.stringify(manifest, null, 2)}\n`);
  return rel;
}

function runRebase(argv = [], options = {}) {
  const args = parseArgs(argv);
  if (args.error) {
    process.stderr.write(`${args.error}\n`);
    return { code: 2, lines: [] };
  }
  const cwd = options.cwd || process.cwd();
  const planAbs = path.resolve(cwd, args.planArg);
  const read = readPlanFile(planAbs);
  if (read.error) {
    process.stderr.write(`${read.error}\n`);
    return { code: 2, lines: [] };
  }
  const { raw, plan: template } = read;
  if (template.version === 3 || template.kind === 'browser-classic') {
    const line = 'BC-REBASE: classic v3 requires fresh canonical planning on genuine source revisions; synthetic rebase normalization is unsupported';
    process.stderr.write(`${line}\n`);
    return { code: 3, lines: [line] };
  }
  if (!template.entry) {
    process.stderr.write(`rebase: ${planAbs} has no entry\n`);
    return { code: 2, lines: [] };
  }

  let base = null;
  try {
    base = git(cwd, ['merge-base', args.onto, args.branch]).trim();
  } catch (error) {
    /* handled: an unknown --onto/--branch is a usage error, reported instead of throwing out of the tool */
    process.stderr.write(`rebase: git merge-base ${args.onto} ${args.branch}: ${error.message.trim()}\n`);
    return { code: 2, lines: [] };
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'split-file-rebase-'));
  const worktree = path.join(tmpRoot, 'worktree');
  let added = false;
  try {
    addWorktree(cwd, worktree, base);
    added = true;

    // 1. the base side. The plan must describe the base tree: a mismatch means the plan was made on another
    // commit and applying it here would splice the wrong lines.
    const baseEntry = fs.readFileSync(path.join(worktree, template.entry), 'utf8');
    const baseDigest = sha256(baseEntry);
    if (template.sourceSha256 && template.sourceSha256 !== baseDigest && !args.allowShaMismatch) {
      process.stderr.write(`rebase: plan was made for ${template.sourceSha256}, base has ${baseDigest}; `
        + 're-plan on the base or pass --allow-sha-mismatch\n');
      return { code: 2, lines: [] };
    }
    // ONE plan path for both applies: the loader and the state header quote the `--plan` argument, so the
    // two synthetic commits must name the same file or the replay would try to rewrite that comment line.
    const sidePlanPath = path.join(tmpRoot, 'plan.json');
    // `apply` re-checks the digest itself, so the copy carries the digest of the tree it is applied to —
    // byte-identical to the plan the owner passed whenever the plan already described the base (the normal
    // case), and the observed digest under --allow-sha-mismatch.
    const basePlanBytes = baseDigest === template.sourceSha256
      ? raw
      : `${JSON.stringify({ ...template, sourceSha256: baseDigest }, null, 2)}\n`;
    fs.writeFileSync(sidePlanPath, basePlanBytes);
    applyIn(worktree, sidePlanPath);
    git(worktree, ['add', '-A']);
    commit(worktree, ['commit', '-q', '-m', 'split-file: normalized base']);
    const basePrime = git(worktree, ['rev-parse', 'HEAD']).trim();

    // 2. the branch side, transformed with the same plan in the same worktree.
    git(worktree, ['checkout', '--detach', args.branch]);
    const tipEntry = fs.readFileSync(path.join(worktree, template.entry), 'utf8');
    const tipDigest = sha256(tipEntry);
    const tipPlan = planWithTemplate(
      // The plan's own block selector must be re-applied here, or an html-inline rebase
      // would silently re-plan the kind's historical `largest` block instead of the one the plan names.
      analyze(tipEntry, { kind: template.kind || 'cjs', ...(template.block ? { block: template.block } : {}) }),
      { entry: template.entry, target: template.target, cap: template.cap, layoutDir: template.layout?.dir, sourceSha256: tipDigest },
      template,
    );
    fs.writeFileSync(sidePlanPath, `${JSON.stringify(tipPlan, null, 2)}\n`);
    applyIn(worktree, sidePlanPath);
    normalizeManifest(worktree, template.entry, sha256(basePlanBytes));
    git(worktree, ['add', '-A']);
    const tree = git(worktree, ['write-tree']).trim();
    const tipPrime = commit(worktree, ['commit-tree', tree, '-p', basePrime, '-m', `split-file: normalized ${args.branch}`]).trim();

    // 3. the verdict.
    const verdict = mergeTreeVerdict(cwd, args.onto, basePrime, tipPrime);
    const lines = [
      `rebase: base'=${basePrime} tip'=${tipPrime}`,
      `rebase: git rebase --onto ${args.onto} ${basePrime} ${tipPrime}`,
      verdict.clean ? 'rebase: clean' : `rebase: conflicts ${verdict.paths.join(' ') || '(unreported by git merge-tree)'}`,
    ];
    for (const line of lines) process.stdout.write(`${line}\n`);
    return { code: 0, lines, base: basePrime, tip: tipPrime, clean: verdict.clean, conflicts: verdict.paths };
  } catch (error) {
    /* handled: any failing child (`apply` refusing, a plan with refusals, a broken repo) is reported as a
       tool error and the temp worktree is still removed by the finally below */
    const detail = String(error.stderr || error.message || '').trim();
    process.stderr.write(`rebase: ${detail}\n`);
    return { code: error.status === 3 ? 3 : 2, lines: [] };
  } finally {
    cleanup(cwd, worktree, tmpRoot, added);
  }
}

if (require.main === module) process.exitCode = runRebase(process.argv.slice(2)).code;

module.exports = { runRebase, planWithTemplate, USAGE };
