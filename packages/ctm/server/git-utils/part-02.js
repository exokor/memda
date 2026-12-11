// @a4-section server/git-utils/part-02 -- moved verbatim from ../../git-utils.js (V lines 1198-2353) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let DEFAULT_GIT_TIMEOUT_MS, DEFAULT_WORKTREE_CREATE_TIMEOUT_MS, WORKTREE_COMMIT_TIMEOUT_MS,
  WORKTREE_GIT_CONCURRENCY, _mapWorktreesBounded, _requireGitCwd, _withGitProbe, execFile, getBranch,
  gitExitCode, gitStrict, listWorktrees, mergeWorktree, mergeWorktreePreCheck, path,
  resolveWorktreeRemovalTarget;
srv.$mirrors({
  DEFAULT_GIT_TIMEOUT_MS: (v) => { DEFAULT_GIT_TIMEOUT_MS = v; },
  DEFAULT_WORKTREE_CREATE_TIMEOUT_MS: (v) => { DEFAULT_WORKTREE_CREATE_TIMEOUT_MS = v; },
  WORKTREE_COMMIT_TIMEOUT_MS: (v) => { WORKTREE_COMMIT_TIMEOUT_MS = v; },
  WORKTREE_GIT_CONCURRENCY: (v) => { WORKTREE_GIT_CONCURRENCY = v; },
  _mapWorktreesBounded: (v) => { _mapWorktreesBounded = v; }, _requireGitCwd: (v) => { _requireGitCwd = v; },
  _withGitProbe: (v) => { _withGitProbe = v; }, execFile: (v) => { execFile = v; },
  getBranch: (v) => { getBranch = v; }, gitExitCode: (v) => { gitExitCode = v; },
  gitStrict: (v) => { gitStrict = v; }, listWorktrees: (v) => { listWorktrees = v; },
  mergeWorktree: (v) => { mergeWorktree = v; }, mergeWorktreePreCheck: (v) => { mergeWorktreePreCheck = v; },
  path: (v) => { path = v; }, resolveWorktreeRemovalTarget: (v) => { resolveWorktreeRemovalTarget = v; },
});
// @a4-prelude-end

function _oneLineCommitMessage(message, fallback) {
  const value = String(message || fallback || 'Finish local work')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
  return value || 'Finish local work';
}

async function commitWorktreeChanges(worktreePath, message) {
  const status = String(await gitStrict(worktreePath, ['status', '--porcelain=v1', '--untracked-files=all']) || '');
  if (!status.trim()) {
    return { committed: false, dirty: false };
  }
  await gitStrict(worktreePath, [
    'add', '-A', '--', '.',
    ':(exclude).claude/worktrees',
    ':(exclude).claude/worktrees/**',
    ':(exclude).memda/worktrees',
    ':(exclude).memda/worktrees/**',
  ]);
  const stagedExit = await gitExitCode(worktreePath, ['diff', '--cached', '--quiet']);
  if (stagedExit === 0) {
    return { committed: false, dirty: true, ignoredOnly: true };
  }
  if (stagedExit !== 1) {
    throw new Error('Could not inspect staged worktree changes before committing.');
  }
  const subject = _oneLineCommitMessage(message, 'Finish local work');
  await gitStrict(worktreePath, ['commit', '-m', subject], {
    timeoutMs: WORKTREE_COMMIT_TIMEOUT_MS,
    operation: 'commit worktree changes',
  });
  const commit = String(await gitStrict(worktreePath, ['rev-parse', '--short', 'HEAD']) || '').trim();
  return { committed: true, dirty: true, commit, message: subject };
}

async function _findWorktreeForFinish(cwd, branchName, opts) {
  const worktreePath = String(opts?.worktreePath || '').trim();
  const wantedPath = worktreePath ? _realpath(worktreePath) : '';
  const worktrees = await listWorktrees(cwd);
  let wt = null;
  if (wantedPath) {
    wt = worktrees.find(item => _realpath(item.path) === wantedPath);
  }
  if (!wt && branchName) {
    wt = worktrees.find(item => item.branch === branchName || item.worktreeName === branchName);
  }
  if (!wt && branchName === 'main') {
    wt = worktrees.find(item => item.isMain);
  }
  if (!wt) throw new Error(`Worktree not found for branch: ${branchName || worktreePath}`);
  return wt;
}

async function finishWorktree(cwd, branchName, opts) {
  opts = opts || {};
  const targetBranch = opts.targetBranch || 'main';
  const strategy = opts.strategy;
  const commitDirty = opts.commitDirty !== false;
  const wt = await _findWorktreeForFinish(cwd, branchName, opts);
  const branch = wt.branch || branchName || await getBranch(wt.path);
  if (!branch || branch === 'HEAD') throw new Error('Cannot finish a detached worktree from the phone. Recover a branch first.');

  let commitResult = { committed: false, dirty: false };
  const dirtyStatus = String(await gitStrict(wt.path, ['status', '--porcelain=v1', '--untracked-files=all']) || '');
  if (dirtyStatus.trim()) {
    if (!commitDirty) {
      throw new Error('Worktree has uncommitted changes. Commit or stash before merging.');
    }
    commitResult = await commitWorktreeChanges(wt.path, opts.commitMessage || `Finish ${branch} work`);
  }

  if (branch === targetBranch) {
    return {
      merged: false,
      alreadyMain: true,
      branch,
      into: targetBranch,
      worktreePath: wt.path,
      committed: !!commitResult.committed,
      commit: commitResult.commit || '',
      commitMessage: commitResult.message || '',
    };
  }

  const pre = await mergeWorktreePreCheck(cwd, branch, targetBranch);
  if (pre.conflicts) {
    const err = new Error('Merge would have conflicts. Resolve manually.');
    err.code = 'MERGE_CONFLICTS';
    throw err;
  }
  const merged = await mergeWorktree(cwd, branch, targetBranch, strategy);
  return {
    ...merged,
    worktreePath: wt.path,
    committed: !!commitResult.committed,
    commit: commitResult.commit || '',
    commitMessage: commitResult.message || '',
  };
}

// Remove a worktree and optionally delete its branch.
//
// The target is the SELECTED registered row, chosen by the same pure selector the
// API handler uses from a FRESH inventory read on every call. An absent, non-absolute or primary
// path is refused (typed statusCode + code) BEFORE any Git mutation - even when deleteBranch is
// false - and an inventory failure propagates instead of removing the checkout silently. The branch
// comes from that row, never from the directory basename (a reusable slot label is not a branch).
async function removeWorktree(cwd, worktreePath, deleteBranch, { force = true } = {}) {
  const target = await resolveWorktreeRemovalTarget(await listWorktrees(cwd), { worktreePath });
  // Default true keeps every caller as-is; false (the one-off reaper) makes git refuse a dirty tree.
  await gitStrict(cwd, force ? ['worktree', 'remove', target.path, '--force'] : ['worktree', 'remove', target.path]);

  let branchDeleted = false;
  if (target.branch && deleteBranch) {
    try {
      await gitStrict(cwd, ['branch', '-D', target.branch]);
      branchDeleted = true;
    } catch (e) {
      console.warn(`[removeWorktree] branch -D ${target.branch} failed:`, e.message);
    }
  }

  return { removed: true, path: target.path, branchDeleted };
}

// Delete a local branch. `-d` refuses to drop unmerged work; `force` uses `-D`.
// Caller is responsible for ensuring the branch has no worktree and is not in use
// by a live session. Throws on git failure (e.g. unmerged without force).
async function deleteBranch(cwd, branchName, force) {
  const flag = force ? '-D' : '-d';
  await gitStrict(cwd, ['branch', flag, branchName]);
  return { deleted: true, branch: branchName, forced: !!force };
}

// Best-effort realpath resolution — falls back to the input if it can't be
// resolved (e.g. already deleted, permission issue).
function _realpath(p) {
  try { return require('fs').realpathSync(p); } catch { return p; }
}

// --- Rich worktree status ---
//
// listRichWorktrees(cwd, mainBranch) returns each worktree augmented with:
//   - state: 'primary'|'clean'|'ahead'|'behind'|'diverged'|'dirty'|'detached'|'ghost'
//   - isCanonical: path lives under an agent-owned <repo>/.claude|.memda/worktrees/<name>
//   - isGhost: path contains /~/ corruption OR path doesn't exist on disk
//   - ahead/behind vs mainBranch
//   - dirtyFiles: count of tracked dirty + untracked files
//   - trackedDirtyFiles/untrackedFiles: split counts so untracked-only
//     generated artifacts do not block safe sync from main
//   - unmergedCommits: rev-list count main..HEAD (0 ⇒ safe to delete)
//   - lastActivity: ISO timestamp of HEAD commit
//   - summary: 1-line human-readable status
//
// All git calls are best-effort — failures degrade gracefully to nulls.
let fs; srv.$step(() => { (fs = require('fs')); }, 'const');

async function _gitSafe(cwd, args, timeoutMs = 5000) {
  try { cwd = _requireGitCwd(cwd); } catch { return null; }
  return _withGitProbe(() => new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(null);
      resolve(String(stdout || '').trim());
    });
  }));
}

async function _gitSafeRaw(cwd, args, timeoutMs = 5000) {
  try { cwd = _requireGitCwd(cwd); } catch { return null; }
  return _withGitProbe(() => new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(null);
      resolve(String(stdout || ''));
    });
  }));
}

// Above this many commits ahead, skip the merge-tree net-content check (perf guard for
// pathological histories) and conservatively assume the branch has real unmerged work.
let _NETDIFF_MAX_AHEAD; srv.$step(() => { (_NETDIFF_MAX_AHEAD = Math.max(1, Number(process.env.CTM_WT_NETDIFF_MAX_AHEAD) || 500)); }, 'const');

// Compute ACCURATE divergence of one worktree branch vs the base branch.
//
// The naive `git rev-list --count base..HEAD` counts *commits*, which over-reports: an
// integrate-base MERGE commit and any cherry-picked / rebased / patch-equivalent commit
// (content already in base) all inflate the number even though they contribute nothing.
// We instead compute:
//   - ahead / behind: PATCH-aware and MERGE-aware via `--cherry-mark --no-merges`
//     (drops integrate-base merges and patch-equivalent commits).
//   - netContentDiffers: would merging this branch into base actually change base's tree?
//     `git merge-tree --write-tree base branch` and compare the merged tree to base's tree.
//     This catches the "commits exist but net change is zero" case (e.g. a change added on
//     the branch then dropped by a later sync-merge, or a superseded-by-different-commit
//     approach) that commit-counting fundamentally cannot. Computed only when ahead>0.
//
// Best-effort: never throws. Falls back to the raw symmetric count if --cherry-mark is
// unavailable, and to a conservative netContentDiffers=true if merge-tree is inconclusive.
let _computeWorktreeDivergence; srv.$step(() => { (_computeWorktreeDivergence = require('./lib/worktree-divergence')({ gitSafe: _gitSafe, gitStrict, maximumAhead: _NETDIFF_MAX_AHEAD })); }, 'const');

// The legacy count path used to
// assume its base was local `main`. It now resolves the base through lib/integration-base.js — the
// fresher of local <T> and <T>'s upstream — so a forwarding box (local main 278 behind origin/main)
// stops reporting a stale local base, while an integrator box still counts its unpushed landings.
// `_gitSafe` output-on-error is not enough here: integration-base needs exit codes (merge-base
// --is-ancestor), which only the rejecting `gitStrict` runner reports. A repo where the resolver can name no
// base keeps the caller's ref, so behaviour there is unchanged. Pure read: no fetch, no fast-forward
// (the landing queue's own target resolution is untouched).
async function _countIntegrationBase(cwd, targetName) {
  try {
    const { resolveIntegrationBase } = require('./lib/integration-base');
    const base = await resolveIntegrationBase({ cwd, git: gitStrict, target: targetName || null });
    return { base, ref: base.state === 'known' ? base.label : null, target: base.target || null };
  } catch {
    /* expected: an unreadable repository is "no resolved base" — the row then reports no base and no
       count rather than a fabricated one */
    return { base: null, ref: null, target: targetName || null };
  }
}

function _parsePorcelainStatusZ(out) {
  const entries = String(out || '').split('\0').filter(Boolean);
  const result = {
    dirtyFiles: 0,
    trackedDirtyFiles: 0,
    untrackedFiles: 0,
    ignoredFiles: 0,
    unmergedFiles: 0,
    stagedFiles: 0,
    unstagedFiles: 0,
    untrackedPaths: [],
  };

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.length < 3) continue;
    const xy = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (xy === '??') {
      result.untrackedFiles += 1;
      result.untrackedPaths.push(filePath);
      continue;
    }
    if (xy === '!!') {
      result.ignoredFiles += 1;
      continue;
    }

    result.trackedDirtyFiles += 1;
    if (xy[0] && xy[0] !== ' ') result.stagedFiles += 1;
    if (xy[1] && xy[1] !== ' ') result.unstagedFiles += 1;
    if (xy.includes('U') || ['AA', 'DD'].includes(xy)) result.unmergedFiles += 1;
    // In porcelain v1 -z, rename/copy records include the source path as a
    // second NUL-terminated field. Skip it so one rename counts once.
    if (xy[0] === 'R' || xy[0] === 'C') i += 1;
  }

  result.dirtyFiles = result.trackedDirtyFiles + result.untrackedFiles;
  result.hasOnlyUntrackedFiles = result.untrackedFiles > 0 && result.trackedDirtyFiles === 0;
  return result;
}

function _trackedDirtyCount(wt) {
  if (!wt) return 0;
  if (wt.trackedDirtyFiles != null) return Number(wt.trackedDirtyFiles || 0);
  const dirty = Number(wt.dirtyFiles || 0);
  const untracked = Number(wt.untrackedFiles || 0);
  return Math.max(0, dirty - untracked);
}

function _hasOnlyUntrackedFiles(wt) {
  if (!wt) return false;
  const dirty = Number(wt.dirtyFiles || 0);
  return dirty > 0 && _trackedDirtyCount(wt) === 0;
}

function _splitNulPaths(out) {
  return String(out || '').split('\0').filter(Boolean);
}

function _pathsOverlap(a, b) {
  const left = String(a || '').replace(/\/+$/, '');
  const right = String(b || '').replace(/\/+$/, '');
  if (!left || !right) return false;
  return left === right || left.startsWith(right + '/') || right.startsWith(left + '/');
}

async function _untrackedSyncCollisions(worktreePath, targetBranch) {
  const status = _parsePorcelainStatusZ(await _gitSafeRaw(worktreePath, ['status', '--porcelain=v1', '-uall', '-z']) || '');
  if (status.trackedDirtyFiles > 0 || status.untrackedPaths.length === 0) {
    return { status, collisions: [] };
  }
  const changedOut = await _gitSafeRaw(worktreePath, ['diff', '--name-only', '-z', 'HEAD', targetBranch], 8000);
  const changedPaths = _splitNulPaths(changedOut);
  if (changedPaths.length === 0) return { status, collisions: [] };
  const collisions = [];
  for (const untrackedPath of status.untrackedPaths) {
    const hit = changedPaths.find(changedPath => _pathsOverlap(untrackedPath, changedPath));
    if (hit) collisions.push({ untrackedPath, incomingPath: hit });
  }
  return { status, collisions };
}

function _checkpointRefSlug(branchName) {
  let slug = String(branchName || 'branch')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+/, '')
    .replace(/\.+$/, '')
    .replace(/\.\.+/g, '.')
    .slice(0, 80);
  if (!slug || slug === '.' || slug.toLowerCase().endsWith('.lock')) slug = 'branch';
  return slug;
}

function _checkpointRefName(branchName, head, now = Date.now(), suffix = '') {
  const stamp = new Date(now).toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const shortHead = String(head || '').slice(0, 10) || 'unknown';
  return `ctm/pre-sync/${_checkpointRefSlug(branchName)}/${stamp}-${shortHead}${suffix}`;
}

async function _createWorktreeCheckpoint(repoRoot, branchName, head) {
  if (!head) return '';
  for (let i = 0; i < 5; i++) {
    const refName = _checkpointRefName(branchName, head, Date.now(), i ? `-${i + 1}` : '');
    const out = await _gitSafe(repoRoot, ['branch', refName, head], 8000);
    if (out !== null) return refName;
  }
  return '';
}

function _parseGitHubRemoteUrl(remoteUrl) {
  const raw = String(remoteUrl || '').trim();
  if (!raw) return null;

  let host = 'github.com';
  let owner = '';
  let repo = '';
  let match = raw.match(/^git@([^:]+):([^/]+)\/(.+)$/);
  if (match) {
    host = match[1];
    owner = match[2];
    repo = match[3];
  } else {
    match = raw.match(/^ssh:\/\/(?:[^@/]+@)?([^/]+)\/([^/]+)\/(.+)$/);
    if (match) {
      host = match[1];
      owner = match[2];
      repo = match[3];
    } else {
      match = raw.match(/^https?:\/\/([^/]+)\/([^/]+)\/(.+)$/);
      if (!match) return null;
      host = match[1];
      owner = match[2];
      repo = match[3];
    }
  }

  repo = repo.replace(/(?:\.git)?\/?$/, '');
  if (!host || !owner || !repo || repo.includes('/')) return null;
  const nameWithOwner = `${owner}/${repo}`;
  return {
    host,
    owner,
    repo,
    nameWithOwner,
    ghRepo: host === 'github.com' ? nameWithOwner : `${host}/${nameWithOwner}`,
  };
}

async function _githubRemoteSpec(cwd, remoteName) {
  if (!remoteName) return null;
  const urls = [
    await _gitSafe(cwd, ['remote', 'get-url', remoteName]),
    await _gitSafe(cwd, ['remote', 'get-url', '--push', remoteName]),
  ].filter(Boolean);
  for (const url of urls) {
    const spec = _parseGitHubRemoteUrl(url);
    if (spec) return { ...spec, remote: remoteName, url };
  }
  return null;
}

async function _selectPrBaseRemote(cwd, base, remoteNames) {
  const remotes = Array.isArray(remoteNames) ? remoteNames : [];
  if (remotes.includes('upstream') && await _githubRemoteSpec(cwd, 'upstream')) {
    return 'upstream';
  }

  const configured = await _gitSafe(cwd, ['config', '--get', `branch.${base}.remote`]);
  if (configured && configured !== '.' && remotes.includes(configured)
      && await _githubRemoteSpec(cwd, configured)) {
    return configured;
  }

  if (remotes.includes('origin') && await _githubRemoteSpec(cwd, 'origin')) {
    return 'origin';
  }

  for (const remote of remotes) {
    if (await _githubRemoteSpec(cwd, remote)) return remote;
  }
  return null;
}

async function _buildGhPrCreateArgs(cwd, branchName, opts) {
  opts = opts || {};
  const base = opts.base || 'main';
  const title = opts.title || branchName;
  const body = opts.body || `Branch \`${branchName}\` opened.`;
  const remoteOut = await _gitSafe(cwd, ['remote']);
  const remoteNames = remoteOut ? remoteOut.split('\n').map(s => s.trim()).filter(Boolean) : [];
  const pushRemote = remoteNames.includes('origin') ? 'origin' : remoteNames[0];
  const baseRemote = await _selectPrBaseRemote(cwd, base, remoteNames);
  const baseSpec = await _githubRemoteSpec(cwd, baseRemote);
  const pushSpec = await _githubRemoteSpec(cwd, pushRemote);

  let head = branchName;
  if (baseSpec && pushSpec
      && (baseSpec.host !== pushSpec.host
        || baseSpec.owner !== pushSpec.owner
        || baseSpec.repo !== pushSpec.repo)) {
    head = `${pushSpec.owner}:${branchName}`;
  }

  const args = ['pr', 'create'];
  if (baseSpec) args.push('--repo', baseSpec.ghRepo);
  args.push('--base', base, '--head', head, '--title', title, '--body', body);
  return { args, baseRemote, pushRemote, baseSpec, pushSpec, head };
}

function _isGhostPath(p) {
  if (!p) return true;
  if (p.includes('/~/')) return true;          // literal-tilde corruption
  try { return !fs.existsSync(p); } catch { return true; }
}

function _isCanonicalPath(repoRoot, p, isMain) {
  if (isMain) return true;
  const value = String(p || '');
  const expectedClaude = path.join(repoRoot, '.claude', 'worktrees') + path.sep;
  const expectedMemda = path.join(repoRoot, '.memda', 'worktrees') + path.sep;
  return value.startsWith(expectedClaude) || value.startsWith(expectedMemda);
}

function _classifyState(wt) {
  if (wt.isGhost) return 'ghost';
  if (wt.isMain) return 'primary';
  if (!wt.branch || wt.branch === 'HEAD') return 'detached';
  if (_trackedDirtyCount(wt) > 0) return 'dirty';
  if (wt.comparisonState && wt.comparisonState !== 'known') return 'unknown';
  const ahead = wt.ahead || 0;
  const behind = wt.behind || 0;
  if (ahead > 0 && behind > 0) return 'diverged';
  if (ahead > 0 || (wt.rawAhead || 0) > 0) return 'ahead';
  if (behind > 0) return 'behind';
  return 'clean';
}

function _formatRelativeTime(iso) {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (!t) return '';
  const sec = Math.max(0, Math.floor((Date.now() - t) / 1000));
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
  const d = Math.floor(sec / 86400);
  if (d < 30) return `${d}d ago`;
  if (d < 365) return `${Math.floor(d / 30)}mo ago`;
  return `${Math.floor(d / 365)}y ago`;
}

function _buildSummary(wt) {
  if (wt.isGhost) return 'Ghost worktree — corrupt or missing path. Click Prune to clean up.';
  if (wt.isMain) {
    const remote = wt.mainRemote || {};
    if (remote.state === 'behind') return `Primary worktree — main is ${remote.behind} behind ${remote.remote}.`;
    if (remote.state === 'ahead') return `Primary worktree — main has ${remote.ahead} unpushed commit(s).`;
    if (remote.state === 'diverged') return `Primary worktree — main has diverged from ${remote.remote}.`;
    return 'Primary worktree';
  }
  if (wt.state === 'detached') return 'Detached HEAD — commits here are at risk. Click Recover branch.';
  const trackedDirty = _trackedDirtyCount(wt);
  const untrackedFiles = Number(wt.untrackedFiles || 0);
  const parts = [];
  if (wt.ahead > 0) parts.push(`${wt.ahead} ahead`);
  if (wt.behind > 0) parts.push(`${wt.behind} behind`);
  if (trackedDirty > 0) parts.push(`${trackedDirty} dirty`);
  if (untrackedFiles > 0) parts.push(`${untrackedFiles} untracked`);
  if (parts.length === 0) return 'Clean — synced with main';
  let suffix = '';
  if (wt.state === 'ahead') suffix = ' — ready to merge';
  else if (wt.state === 'behind') suffix = ' — sync from main';
  else if (wt.state === 'diverged') suffix = ' — needs sync first';
  else if (wt.state === 'dirty') suffix = ' — commit or stash';
  else if (wt.state === 'clean' && untrackedFiles > 0) suffix = ' — untracked files kept local';
  return parts.join(', ') + suffix;
}

function _classifyMainRemote(mainRemote) {
  if (!mainRemote || !mainRemote.remote) return 'unknown';
  const ahead = mainRemote.ahead || 0;
  const behind = mainRemote.behind || 0;
  if (ahead > 0 && behind > 0) return 'diverged';
  if (ahead > 0) return 'ahead';
  if (behind > 0) return 'behind';
  return 'synced';
}

async function _mainRemoteStatus(repoRoot, mainBranch) {
  const remoteCandidates = [];
  const upstream = await _gitSafe(repoRoot, ['rev-parse', '--abbrev-ref', `${mainBranch}@{upstream}`]);
  if (upstream && !upstream.startsWith('fatal')) remoteCandidates.push(upstream);
  remoteCandidates.push(`origin/${mainBranch}`);

  let remote = null;
  const seen = new Set();
  for (const candidate of remoteCandidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    const exists = await _gitSafe(repoRoot, ['rev-parse', '--verify', '--quiet', candidate]);
    if (exists) { remote = candidate; break; }
  }

  const result = {
    branch: mainBranch,
    remote,
    ahead: 0,
    behind: 0,
    state: 'unknown',
    summary: 'No upstream configured for main',
  };
  if (!remote) return result;

  const revlist = await _gitSafe(repoRoot, ['rev-list', '--left-right', '--count', `${remote}...${mainBranch}`]);
  if (revlist) {
    const parts = revlist.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      // left = commits on remote not in local main; right = local main not on remote.
      result.behind = parseInt(parts[0], 10) || 0;
      result.ahead = parseInt(parts[1], 10) || 0;
    }
  }
  result.state = _classifyMainRemote(result);
  if (result.state === 'synced') result.summary = `main is synced with ${remote}`;
  else if (result.state === 'ahead') result.summary = `main has ${result.ahead} unpushed commit(s)`;
  else if (result.state === 'behind') result.summary = `main is ${result.behind} behind ${remote}`;
  else if (result.state === 'diverged') result.summary = `main and ${remote} both have unique commits`;
  return result;
}

function _recommendedAction(wt) {
  if (wt.isGhost) return { kind: 'prune', label: 'Prune', tone: 'danger', reason: 'Git metadata points at a missing or corrupt path.' };
  if (wt.isMain) {
    const remote = wt.mainRemote || {};
    if (remote.state === 'behind') return { kind: 'update_main', label: 'Update main', tone: 'warning', reason: remote.summary };
    if (remote.state === 'ahead') return { kind: 'push_main', label: 'Push main', tone: 'info', reason: remote.summary };
    if (remote.state === 'diverged') return { kind: 'reconcile_main', label: 'Review main', tone: 'danger', reason: remote.summary };
    return { kind: 'primary', label: 'Primary', tone: 'neutral', reason: 'Main checkout.' };
  }
  if (!wt.branch || wt.branch === 'HEAD') return { kind: 'recover_branch', label: 'Recover branch', tone: 'danger', reason: 'Detached HEAD commits can become hard to find.' };
  const trackedDirty = _trackedDirtyCount(wt);
  if (trackedDirty > 0) return { kind: 'review_dirty', label: 'Open session', tone: 'warning', reason: `${trackedDirty} tracked dirty file(s).` };
  if ((wt.ahead || 0) > 0 && (wt.behind || 0) > 0) return { kind: 'sync_branch', label: 'Sync first', tone: 'warning', reason: 'Branch has commits and is behind main.' };
  if ((wt.behind || 0) > 0) return { kind: 'sync_branch', label: 'Sync', tone: 'warning', reason: 'Branch is behind main.' };
  if ((wt.ahead || 0) > 0) return { kind: 'finish_work', label: 'Finish', tone: 'success', reason: 'Branch has committed work not on main.' };
  if (_hasOnlyUntrackedFiles(wt)) return { kind: 'review_dirty', label: 'Open session', tone: 'warning', reason: `${wt.untrackedFiles || wt.dirtyFiles} untracked file(s).` };
  return { kind: 'cleanup', label: 'Clean up', tone: 'neutral', reason: 'No unmerged commits or dirty files.' };
}

const STATE_SORT_RANK = {
  ghost: 0,
  detached: 1,
  diverged: 2,
  ahead: 3,
  behind: 4,
  dirty: 5,
  clean: 6,
  primary: 7,
};

// Detached-HEAD auto-recovery: create a branch at HEAD so commits
// don't orphan. Idempotent — skips when this worktree is already checked out
// on any branch (regardless of whether other branches happen to share HEAD).
async function recoverDetachedHead(worktreePath) {
  const head = await _gitSafe(worktreePath, ['rev-parse', 'HEAD'], DEFAULT_GIT_TIMEOUT_MS);
  if (!head) return null;
  // If the worktree's HEAD is already a branch (not detached), nothing to do.
  const current = await _gitSafe(worktreePath, ['symbolic-ref', '--quiet', '--short', 'HEAD'], DEFAULT_GIT_TIMEOUT_MS);
  if (current) return null;
  const dirName = path.basename(worktreePath).replace(/[^a-zA-Z0-9_-]/g, '-');
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const branchName = `recovered/${dirName}-${date}`;
  const out = await _gitSafe(worktreePath, ['checkout', '-B', branchName], DEFAULT_WORKTREE_CREATE_TIMEOUT_MS);
  if (out === null) return null;
  return branchName;
}

function _sameWorktreePath(a, b) {
  if (!a || !b) return false;
  return _realpath(a) === _realpath(b);
}

async function recoverWorktree(cwd, selector) {
  selector = selector || {};
  const requestedName = selector.name || '';
  const requestedPath = selector.path || selector.worktreePath || '';
  const worktrees = await listWorktrees(cwd);
  const wt = worktrees.find(w => requestedPath && _sameWorktreePath(w.path, requestedPath))
    || worktrees.find(w => requestedName && w.worktreeName === requestedName)
    || worktrees.find(w => requestedName && w.branch === requestedName);

  if (!wt) {
    const target = requestedPath || requestedName || 'requested worktree';
    throw new Error(`Worktree not found: ${target}`);
  }
  if (wt.isMain) {
    return {
      ok: true,
      branch: wt.branch || null,
      worktreeName: wt.worktreeName,
      path: wt.path,
      message: 'No recovery needed for the primary checkout.',
    };
  }
  if (wt.branch && wt.branch !== 'HEAD') {
    return {
      ok: true,
      branch: wt.branch,
      worktreeName: wt.worktreeName,
      path: wt.path,
      message: `No recovery needed (already on branch ${wt.branch}).`,
    };
  }

  const branch = await recoverDetachedHead(wt.path);
  if (!branch) throw new Error(`Recovery failed for detached worktree: ${wt.path}`);
  return {
    ok: true,
    branch,
    worktreeName: wt.worktreeName,
    path: wt.path,
    message: `Recovered to branch ${branch}`,
  };
}

// Sync main into a worktree. Returns {merged, conflicts, message}.
async function syncWorktree(cwd, branchName, strategy, opts) {
  strategy = strategy || 'merge';
  opts = opts || {};
  const snapshot = opts.worktreeSnapshot && typeof opts.worktreeSnapshot === 'object'
    ? { ...opts.worktreeSnapshot }
    : null;
  if (snapshot && snapshot.branch !== branchName) {
    const error = new Error('Worktree snapshot does not match the requested branch.');
    error.code = 'WORKTREE_SNAPSHOT_MISMATCH';
    throw error;
  }
  const repoRoot = opts.repoRoot
    || (snapshot ? cwd : ((await _gitSafe(cwd, ['rev-parse', '--show-toplevel'])) || cwd));
  const wt = snapshot || (await listWorktrees(repoRoot)).find(w => w.branch === branchName);
  if (!wt) throw new Error(`Worktree not found for branch: ${branchName}`);
  // A supplied inventory row is only a policy snapshot. Re-read HEAD immediately before
  // mutation so queue time cannot turn expectedHead into a self-comparison against stale data.
  const liveHead = await _gitSafe(wt.path, ['rev-parse', 'HEAD']);
  if (!liveHead) {
    return {
      merged: false,
      headUnavailable: true,
      code: 'WORKTREE_HEAD_UNAVAILABLE',
      expectedHead: opts.expectedHead || '',
      message: 'Could not verify the worktree HEAD immediately before sync.',
    };
  }
  const beforeHead = liveHead;
  if (opts.expectedHead && beforeHead && opts.expectedHead !== beforeHead) {
    return {
      merged: false,
      stale: true,
      beforeHead,
      expectedHead: opts.expectedHead,
      message: 'Worktree HEAD changed before sync could start.',
    };
  }
  // Make sure main is up to date locally — try a fast-forward fetch but
  // don't fail if there's no remote.
  await _gitSafe(repoRoot, ['fetch', 'origin', 'main', '--quiet'], 8000);

  // Pre-check for conflicts using merge-tree (git 2.38+).
  const preCheck = await mergeWorktreePreCheck(repoRoot, 'main', branchName).catch(() => ({ conflicts: false }));
  if (preCheck.conflicts) {
    return { merged: false, conflicts: true, message: 'Merge would conflict — open the worktree in a terminal to resolve.' };
  }

  const syncSafety = await _untrackedSyncCollisions(wt.path, 'main');
  if (syncSafety.status.trackedDirtyFiles > 0) {
    return {
      merged: false,
      blocked: true,
      code: 'TRACKED_DIRTY',
      beforeHead,
      message: 'Commit or stash tracked dirty files before syncing from main.',
    };
  }
  if (syncSafety.collisions.length > 0) {
    return {
      merged: false,
      blocked: true,
      code: 'UNTRACKED_COLLISION',
      beforeHead,
      untrackedCollisions: syncSafety.collisions,
      message: `Sync would overwrite untracked file(s): ${syncSafety.collisions.map(c => c.untrackedPath).slice(0, 3).join(', ')}`,
    };
  }

  let checkpointRef = '';
  if (opts.createCheckpoint) {
    checkpointRef = await _createWorktreeCheckpoint(repoRoot, branchName, beforeHead);
    if (!checkpointRef) {
      return {
        merged: false,
        conflicts: false,
        checkpointFailed: true,
        beforeHead,
        message: 'Could not create a pre-sync checkpoint; sync was not started.',
      };
    }
  }

  const args = strategy === 'rebase' ? ['rebase', 'main'] : ['merge', 'main', '--no-edit'];
  const out = await _gitSafe(wt.path, args, 30000);
  if (out === null) {
    return {
      merged: false,
      conflicts: false,
      beforeHead,
      checkpointRef,
      message: 'Merge failed. Check the worktree for unresolved state.',
    };
  }
  const afterHead = await _gitSafe(wt.path, ['rev-parse', 'HEAD']);
  return { merged: true, strategy, beforeHead, afterHead, checkpointRef, message: out || 'Already up to date.' };
}

function _syncAllEligibility(wt) {
  if (!wt || wt.isMain) return { eligible: false, reason: 'primary checkout' };
  if (wt.isGhost || wt.state === 'ghost') return { eligible: false, reason: 'ghost worktree' };
  if (!wt.branch || wt.branch === 'HEAD' || wt.state === 'detached') return { eligible: false, reason: 'detached HEAD' };
  const trackedDirty = _trackedDirtyCount(wt);
  if (trackedDirty > 0) return { eligible: false, reason: `${trackedDirty} tracked dirty file(s)` };
  if ((wt.behind || 0) <= 0) return { eligible: false, reason: 'not behind main' };
  return { eligible: true, reason: '' };
}

async function syncAllWorktrees(cwd, strategy, opts) {
  strategy = strategy || 'merge';
  opts = opts || {};
  if (!['merge', 'rebase'].includes(strategy)) throw new Error('Invalid sync strategy. Use: merge or rebase');

  const providedWorktrees = Array.isArray(opts.worktrees) ? opts.worktrees : null;
  const worktrees = providedWorktrees || await listRichWorktrees(cwd);
  const repoRoot = opts.repoRoot || worktrees.find(wt => wt.isMain)?.path || cwd;
  const results = [];
  const skippedBranches = [];
  const excludeBranches = new Set(opts.excludeBranches || []);
  const excludePaths = new Set((opts.excludePaths || []).map(p => {
    try { return fs.realpathSync(p); } catch { return p; }
  }));
  const excludePathReasons = new Map(Object.entries(opts.excludePathReasons || {}).map(([p, reason]) => {
    let key = p;
    try { key = fs.realpathSync(p); } catch {}
    return [key, reason];
  }));
  const activeSyncTargets = new Map((opts.activeSyncTargets || []).map(target => {
    let key = target.path || '';
    try { key = fs.realpathSync(key); } catch {}
    return [key, target];
  }));

  for (const wt of worktrees) {
    if (wt.isMain) continue;
    const branch = wt.branch || wt.worktreeName || wt.path;
    const wtPath = wt.path ? (() => { try { return fs.realpathSync(wt.path); } catch { return wt.path; } })() : '';
    if ((wt.branch && excludeBranches.has(wt.branch)) || (wtPath && excludePaths.has(wtPath))) {
      if ((wt.behind || 0) > 0 || ['dirty', 'detached', 'ghost'].includes(wt.state)) {
        skippedBranches.push({
          branch,
          worktreeName: wt.worktreeName || '',
          state: wt.state,
          reason: excludePathReasons.get(wtPath) || 'active session',
        });
      }
      continue;
    }
    const eligibility = _syncAllEligibility(wt);
    if (!eligibility.eligible) {
      if ((wt.behind || 0) > 0 || ['dirty', 'detached', 'ghost'].includes(wt.state)) {
        skippedBranches.push({
          branch,
          worktreeName: wt.worktreeName || '',
          state: wt.state,
          reason: eligibility.reason,
        });
      }
      continue;
    }

    const row = {
      branch: wt.branch,
      worktreeName: wt.worktreeName || '',
      state: wt.state,
      behind: wt.behind || 0,
      ahead: wt.ahead || 0,
    };
    const activeTarget = wtPath ? activeSyncTargets.get(wtPath) : null;
    const syncOpts = {
      ...(activeTarget ? { createCheckpoint: true } : {}),
      expectedHead: activeTarget?.expectedHead || wt.head || '',
      worktreeSnapshot: wt,
      repoRoot,
    };
    const syncStrategy = activeTarget ? 'merge' : strategy;
    try {
      const result = await syncWorktree(repoRoot, wt.branch, syncStrategy, syncOpts);
      results.push({
        ...row,
        ok: !!result.merged && !result.conflicts,
        merged: !!result.merged,
        conflicts: !!result.conflicts,
        stale: !!result.stale,
        headUnavailable: !!result.headUnavailable,
        code: result.code || '',
        message: result.message || '',
        strategy: result.strategy || syncStrategy,
        checkpointRef: result.checkpointRef || '',
        beforeHead: result.beforeHead || '',
        afterHead: result.afterHead || '',
        activeSession: activeTarget ? {
          id: activeTarget.sessionId || '',
          label: activeTarget.sessionLabel || activeTarget.label || '',
          status: activeTarget.sessionStatus || activeTarget.status || 'idle',
        } : undefined,
      });
    } catch (e) {
      results.push({
        ...row,
        ok: false,
        merged: false,
        conflicts: false,
        error: e.message,
      });
    }
  }

  const synced = results.filter(r => r.ok).length;
  const failed = results.filter(r => !r.ok).length;
  return {
    ok: failed === 0,
    strategy,
    total: results.length,
    synced,
    failed,
    skipped: skippedBranches.length,
    results,
    skippedBranches,
    inventorySource: providedWorktrees ? 'provided' : 'computed',
  };
}

// Prune ghost worktrees. Returns {prunedPaths}.
async function pruneGhosts(cwd) {
  const worktrees = await listWorktrees(cwd);
  const pruned = [];
  for (const wt of worktrees) {
    if (!_isGhostPath(wt.path) || wt.isMain) continue;
    // Try `worktree remove --force` first — it handles the registered-but-missing
    // case and clears the .git/worktrees/<name> bookkeeping. If that fails, fall
    // back to `worktree prune` which clears stale entries by path-existence check.
    let ok = await _gitSafe(cwd, ['worktree', 'remove', '--force', wt.path]);
    if (ok === null) {
      // The registered path may have literal `~` that git can't resolve — fall
      // back to deleting the bookkeeping directory directly under .git/worktrees/.
      const wtName = path.basename(wt.path);
      const bookkeeping = path.join(cwd, '.git', 'worktrees', wtName);
      try { fs.rmSync(bookkeeping, { recursive: true, force: true }); } catch {}
    }
    pruned.push(wt.path);
  }
  // Final sweep for any remaining stale entries
  await _gitSafe(cwd, ['worktree', 'prune']);
  return { prunedPaths: pruned };
}

// Get a rich list of worktrees with status. Read-only by default —
// pass `{ autoRecover: true }` to also create branches for detached-HEAD
// worktrees in the same call. Auto-recovery is gated to keep list polls
// side-effect-free.
async function listRichWorktrees(cwd, opts) {
  opts = opts || {};
  const autoRecover = opts.autoRecover === true;
  const worktrees = await listWorktrees(cwd);
  // The MAIN repo root is the first entry in `git worktree list` (isMain=true).
  // Don't use `git rev-parse --show-toplevel` here — that returns the *current
  // worktree's* root, which makes the canonical-path check incorrect when this
  // helper is called from a non-primary worktree.
  const repoRoot = (worktrees[0] && worktrees[0].path) || cwd;
  // One base resolution for the whole fan-out (not one per worktree). The target NAME
  // (opts.mainBranch) still labels the row and drives `isMain`/mainRemote; the BASE each branch is
  // counted against is the resolved one.
  const integration = await _countIntegrationBase(repoRoot, opts.mainBranch || null);
  const mainBranch = opts.mainBranch || integration.target || 'main';
  const baseRef = integration.ref;
  const mainRemote = await _mainRemoteStatus(repoRoot, mainBranch);

  // Recovery checks out a branch, so it is a mutation. Keep those operations
  // sequential even though the read-only enrichment below is intentionally bounded
  // and concurrent.
  if (autoRecover) {
    for (const wt of worktrees) {
      if (wt.branch || wt.isMain || _isGhostPath(wt.path)) continue;
      try {
        const recoveredBranch = await recoverDetachedHead(wt.path);
        if (recoveredBranch) {
          wt.branch = recoveredBranch;
          wt.recoveredBranch = recoveredBranch;
        }
      } catch (e) {
        console.error('[listRichWorktrees] auto-recover failed for', wt.path, e.message);
      }
    }
  }

  // Bound enrichment jobs as well as the underlying Git process starts. At large
  // worktree counts, the old unbounded Promise.all launched hundreds of children.
  const enriched = await _mapWorktreesBounded(worktrees, async (wt) => {
    const isGhost = _isGhostPath(wt.path);
    const isCanonical = _isCanonicalPath(repoRoot, wt.path, wt.isMain);

    // Ghost worktrees can't have any of the live-status fields filled.
    if (isGhost) {
      return {
        ...wt, isGhost: true, isCanonical, ahead: 0, behind: 0, dirtyFiles: 0,
        unmergedCommits: 0, netContentDiffers: false, lastActivity: null, lastActivityRel: '',
        mainBranch,
        baseRef,
        mainRemote,
        isFullySynced: false,
        safeCleanup: false,
        state: 'ghost',
        summary: 'Ghost worktree — corrupt or missing path. Click Prune to clean up.',
        recommendedAction: { kind: 'prune', label: 'Prune', tone: 'danger', reason: 'Git metadata points at a missing or corrupt path.' },
      };
    }

    // Gather status fields in parallel. Divergence (ahead/behind/unmergedCommits/
    // netContentDiffers) is computed accurately — patch- and merge-aware, plus the
    // merge-tree net-content check — by _computeWorktreeDivergence.
    const [divergence, statusOut, lastIso] = await Promise.all([
      wt.branch
        ? _computeWorktreeDivergence(wt.path, wt.branch, null, integration.base)
        : Promise.resolve({ ahead: 0, behind: 0, unmergedCommits: 0, netContentDiffers: false }),
      _gitSafeRaw(wt.path, ['status', '--porcelain=v1', '-uall', '-z']),
      _gitSafe(wt.path, ['log', '-1', '--format=%cI', 'HEAD']),
    ]);

    const ahead = divergence.ahead;
    const behind = divergence.behind;
    const netContentDiffers = divergence.netContentDiffers;
    const status = _parsePorcelainStatusZ(statusOut || '');
    const dirtyFiles = status.dirtyFiles;
    const unmergedCommits = divergence.unmergedCommits;

    const out = {
      ...wt, isGhost: false, isCanonical, ahead, behind, dirtyFiles, unmergedCommits, netContentDiffers,
      rawAhead: divergence.rawAhead, rawBehind: divergence.rawBehind,
      mergeEffect: divergence.mergeEffect, comparisonState: divergence.comparisonState,
      trackedDirtyFiles: status.trackedDirtyFiles,
      untrackedFiles: status.untrackedFiles,
      unmergedFiles: status.unmergedFiles,
      stagedFiles: status.stagedFiles,
      unstagedFiles: status.unstagedFiles,
      hasOnlyUntrackedFiles: status.hasOnlyUntrackedFiles,
      lastActivity: lastIso || null,
      lastActivityRel: _formatRelativeTime(lastIso),
      mainBranch,
      baseRef,
      mainRemote,
      recoveredBranch: wt.recoveredBranch || null,
    };
    out.state = _classifyState(out);
    out.isFullySynced = !out.isMain
      ? out.state === 'clean' && mainRemote.state === 'synced'
      : dirtyFiles === 0 && mainRemote.state === 'synced';
    out.safeCleanup = !out.isMain && out.comparisonState === 'known' && out.state === 'clean'
      && dirtyFiles === 0 && unmergedCommits === 0 && out.rawAhead === 0;
    out.recommendedAction = _recommendedAction(out);
    out.summary = _buildSummary(out);
    return out;
  // The caller may hand in a yield hook; only listRichWorktrees is given one today
  // (workers/worktree-worker.js), and every other caller keeps the plain bounded mapper.
  }, { concurrency: opts.concurrency || WORKTREE_GIT_CONCURRENCY, beforeJob: opts.yieldToInteractive });

  // Sort: ghosts first, then by actionability rank, then by branch name for
  // stability within a tier.
  enriched.sort((a, b) => {
    const ra = STATE_SORT_RANK[a.state] ?? 99;
    const rb = STATE_SORT_RANK[b.state] ?? 99;
    if (ra !== rb) return ra - rb;
    return String(a.branch || '').localeCompare(String(b.branch || ''));
  });

  return enriched;
}

// Lean single-worktree status for ONE path — the fast counterpart to
// listRichWorktrees(). Used by the on-turn-finish refresh so the sidebar
// dirty/commit badge updates in ~seconds instead of waiting on the 30s
// listRichWorktrees() fan-out (a CPU hog: several git spawns PER worktree).
// This does those same calls for just the one worktree.
// Computes only the fields the session worktree-status badge needs (live branch,
// ahead/behind vs main, dirty counts, unmerged commits, state). Best-effort:
// returns null if the path is missing or not a git worktree. mainRemote is a
// stub here (only meaningful for the primary worktree, which never shows the
// attention badge); callers needing remote state use listRichWorktrees().
async function richWorktreeStatusForPath(worktreePath, opts = {}) {
  if (!worktreePath || _isGhostPath(worktreePath)) return null;
  // The base this ONE worktree is counted against, resolved from the worktree's own repo
  // (so a session in a foreign checkout no longer gets CTM-checkout numbers). The target NAME still
  // drives `isMain`; when the caller named none, the resolver's own target is used so the two agree.
  const integration = await _countIntegrationBase(worktreePath, opts.mainBranch || null);
  const mainBranch = opts.mainBranch || integration.target || 'main';
  const baseRef = integration.ref;
  const branch = await _gitSafe(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!branch) return null;
  const detached = branch === 'HEAD';
  const isMain = !detached && (branch === mainBranch || branch === 'main' || branch === 'master');
  const [divergence, statusOut, lastIso] = await Promise.all([
    !detached
      ? _computeWorktreeDivergence(worktreePath, branch, null, integration.base)
      : Promise.resolve({ ahead: 0, behind: 0, unmergedCommits: 0, netContentDiffers: false }),
    _gitSafeRaw(worktreePath, ['status', '--porcelain=v1', '-uall', '-z']),
    _gitSafe(worktreePath, ['log', '-1', '--format=%cI', 'HEAD']),
  ]);
  const ahead = divergence.ahead;
  const behind = divergence.behind;
  const status = _parsePorcelainStatusZ(statusOut || '');
  const out = {
    path: worktreePath,
    worktreeName: path.basename(worktreePath || ''),
    branch: detached ? '' : branch,
    head: null,
    isMain,
    isGhost: false,
    isCanonical: true,
    ahead, behind,
    dirtyFiles: status.dirtyFiles,
    trackedDirtyFiles: status.trackedDirtyFiles,
    untrackedFiles: status.untrackedFiles,
    unmergedFiles: status.unmergedFiles,
    stagedFiles: status.stagedFiles,
    unstagedFiles: status.unstagedFiles,
    hasOnlyUntrackedFiles: status.hasOnlyUntrackedFiles,
    unmergedCommits: divergence.unmergedCommits,
    netContentDiffers: divergence.netContentDiffers,
    rawAhead: divergence.rawAhead,
    rawBehind: divergence.rawBehind,
    mergeEffect: divergence.mergeEffect,
    comparisonState: divergence.comparisonState,
    lastActivity: lastIso || null,
    lastActivityRel: _formatRelativeTime(lastIso),
    mainBranch,
    baseRef,
    mainRemote: { branch: mainBranch, remote: null, ahead: 0, behind: 0, state: 'unknown' },
  };
  out.state = _classifyState(out);
  out.summary = _buildSummary(out);
  return out;
}

// Get the list of unmerged commits between main and a worktree branch
// (used by safe-delete and PR-body generation).
async function getUnmergedCommitList(cwd, branchName, baseBranch) {
  baseBranch = baseBranch || 'main';
  // Patch- and merge-aware (matches the badge count): drop integrate-base merge commits
  // and cherry-picked/rebased/patch-equivalent commits already present in base.
  const sym = `${baseBranch}...${branchName}`;
  let out = await _gitSafe(cwd, ['log', '--no-merges', '--cherry-pick', '--right-only', '--format=%h %s', sym]);
  if (out === null) {
    // Fallback to the raw range if --cherry-pick is unavailable.
    out = await _gitSafe(cwd, ['log', '--format=%h %s', `${baseBranch}..${branchName}`]);
  }
  if (!out) return [];
  return out.split('\n').filter(Boolean).map(line => {
    const i = line.indexOf(' ');
    return { sha: line.slice(0, i), subject: line.slice(i + 1) };
  });
}

// Push branch and open a PR via gh. The push is the user's
// explicit intent (button click) — never invoke this without UI confirmation.
async function pushAndCreatePR(cwd, branchName, opts) {
  opts = opts || {};
  const base = opts.base || 'main';
  const repoRoot = (await _gitSafe(cwd, ['rev-parse', '--show-toplevel'])) || cwd;
  const worktrees = await listWorktrees(repoRoot);
  const wt = worktrees.find(w => w.branch === branchName);
  if (!wt) throw new Error(`Worktree not found for branch: ${branchName}`);

  // Check remote exists.
  const remotes = await _gitSafe(wt.path, ['remote']);
  if (!remotes || !remotes.split('\n').includes('origin')) {
    const err = new Error('No `origin` remote configured for this repository.');
    err.code = 'NO_REMOTE';
    throw err;
  }

  // Push (sets upstream).
  const pushOut = await new Promise((resolve, reject) => {
    execFile('git', ['push', '-u', 'origin', branchName], { cwd: wt.path, timeout: 60000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`git push failed: ${stderr || err.message}`));
      resolve((stdout || '') + (stderr || ''));
    });
  });

  // Build title/body if not supplied.
  let title = opts.title;
  let body = opts.body;
  if (!title) {
    title = await _gitSafe(wt.path, ['log', '-1', '--format=%s', branchName]) || branchName;
  }
  if (!body) {
    const log = await _gitSafe(wt.path, ['log', `--format=- %s`, `${base}..${branchName}`]);
    body = log ? `## Summary\n\n${log}\n` : `Branch \`${branchName}\` opened.`;
  }

  // gh pr create. Do not let gh infer the repository from `origin`: in forked
  // or stale-remote checkouts that can point it at an inaccessible repo.
  const prCommand = await _buildGhPrCreateArgs(wt.path, branchName, { base, title, body });
  const ghOut = await new Promise((resolve, reject) => {
    execFile('gh', prCommand.args,
      { cwd: wt.path, timeout: 60000 }, (err, stdout, stderr) => {
        if (err) {
          const target = prCommand.baseSpec
            ? `${prCommand.baseSpec.ghRepo} from ${prCommand.head}`
            : `the repository inferred by gh from ${wt.path}`;
          return reject(new Error(`gh pr create failed for ${target}: ${stderr || err.message}`));
        }
        resolve((stdout || '').trim());
      });
  });
  // gh prints the PR URL on stdout
  const url = (ghOut.match(/https:\/\/github\.com\/[^\s]+/) || [null])[0];
  return { ok: true, pushed: true, url, raw: ghOut, pushOut };
}
// @a4-epilogue-begin
srv.$provide({
  get commitWorktreeChanges() { return commitWorktreeChanges; },
  get finishWorktree() { return finishWorktree; }, get removeWorktree() { return removeWorktree; },
  get deleteBranch() { return deleteBranch; }, get _gitSafe() { return _gitSafe; },
  get _checkpointRefSlug() { return _checkpointRefSlug; },
  get _checkpointRefName() { return _checkpointRefName; },
  get _parseGitHubRemoteUrl() { return _parseGitHubRemoteUrl; },
  get _githubRemoteSpec() { return _githubRemoteSpec; },
  get _buildGhPrCreateArgs() { return _buildGhPrCreateArgs; }, get _isGhostPath() { return _isGhostPath; },
  get _isCanonicalPath() { return _isCanonicalPath; }, get _classifyState() { return _classifyState; },
  get _buildSummary() { return _buildSummary; }, get _classifyMainRemote() { return _classifyMainRemote; },
  get _recommendedAction() { return _recommendedAction; }, get STATE_SORT_RANK() { return STATE_SORT_RANK; },
  get recoverDetachedHead() { return recoverDetachedHead; },
  get _sameWorktreePath() { return _sameWorktreePath; }, get recoverWorktree() { return recoverWorktree; },
  get syncWorktree() { return syncWorktree; }, get _syncAllEligibility() { return _syncAllEligibility; },
  get syncAllWorktrees() { return syncAllWorktrees; }, get pruneGhosts() { return pruneGhosts; },
  get listRichWorktrees() { return listRichWorktrees; },
  get richWorktreeStatusForPath() { return richWorktreeStatusForPath; },
  get getUnmergedCommitList() { return getUnmergedCommitList; },
  get pushAndCreatePR() { return pushAndCreatePR; },
}, 'ffffffffffffffffcfffffffffff');
}; // @a4-epilogue-end
