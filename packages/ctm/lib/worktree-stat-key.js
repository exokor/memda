'use strict';

const fs = require('node:fs');
const path = require('node:path');

// A stat-only fingerprint of the files Git writes when it acts on a
// checkout. The 30 s workspace sweep paid ~10 git children/s to learn that at most 6 % of probes
// had anything new; this key costs 10 `stat` calls — the earlier 8-part key measured ~0.013 ms; the
// two config files below are two more `stat`s — and moves on every git action
// except an edit made without git, which is display-only.
//
// It adds the two Git
// config files to the same key: the observation may read `remote.origin.url` out of
// `<commonDir>/config`, so a config mutation (a re-pointed origin) must move the key that gates the
// next observation exactly like a ref change does. `<gitDir>/config.worktree` is the linked
// worktree's own config (`extensions.worktreeConfig`); both are "-" when unreadable.
//
// The 11th part stamps `refs/remotes/origin/<base>`: lib/comparison-base.js compares against that
// upstream when local <base> is strictly behind it, so a fetch that moves it must move the key.
//
// No spawn, no watcher, no cached state: the caller compares two readings for equality, so every
// part that cannot be read degrades to '-' rather than throwing. A worktree deleted mid-sweep is
// information, not a failure to report.

const MISSING = '-';

async function statStamp(target) {
  try {
    const stat = await fs.promises.stat(target);
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    /* expected: an absent or unreadable file is itself the signal — the key moves */
    return MISSING;
  }
}

async function inodeStamp(target) {
  try {
    return String((await fs.promises.stat(target)).ino);
  } catch {
    /* expected: an absent or unreadable directory is itself the signal — the key moves */
    return MISSING;
  }
}

async function headContent(gitDir) {
  try {
    return String(await fs.promises.readFile(path.join(gitDir, 'HEAD'), 'utf8')).trim();
  } catch {
    /* expected: an unborn or deleted repository has no readable HEAD — the key moves */
    return MISSING;
  }
}

// The base ref is a path fragment under <commonDir>, so anything that could climb out of the
// repository ('..', a leading '/') is refused rather than resolved.
function baseRefFragment(baseRef) {
  if (typeof baseRef !== 'string' || !baseRef) return null;
  if (baseRef.startsWith('/') || baseRef.includes('..')) return null;
  return baseRef;
}

// `baseRefs` are FULL ref paths
// (`refs/heads/main`, `refs/remotes/origin/main`) — the refs actually counted. The old single
// `baseRef` — a NAME under `refs/heads/`/`refs/remotes/` — cannot name the `both` label
// (`main or origin/main` names no ref at all), so the stat key could not see either base move. A
// caller that knows the resolved refs passes each one here and every base is fingerprinted. Appended
// after the 10 fixed parts, so every earlier caller's key is byte-for-byte unchanged.
async function workspaceStatKey({ root, gitDir, commonDir, baseRef, baseRefs }) {
  const head = await headContent(gitDir);
  const fragment = baseRefFragment(baseRef);
  const parts = await Promise.all([
    head,
    statStamp(path.join(gitDir, 'index')),
    head.startsWith('ref: ') ? statStamp(path.join(commonDir, head.slice(5).trim())) : MISSING,
    fragment ? statStamp(path.join(commonDir, 'refs/heads', fragment)) : MISSING,
    fragment ? statStamp(path.join(commonDir, 'refs/remotes', fragment)) : MISSING,
    statStamp(path.join(commonDir, 'packed-refs')),
    inodeStamp(gitDir),
    inodeStamp(root),
    // The shared config (where `remote.origin.url` lives) and the linked-worktree-local
    // config. Appended, so every earlier part keeps its index.
    statStamp(path.join(commonDir, 'config')),
    statStamp(path.join(gitDir, 'config.worktree')),
    // The comparison base may be the base branch's origin upstream (lib/comparison-base.js), so a
    // fetch that moves it must move the key. Appended, so every earlier part keeps its index.
    fragment ? statStamp(path.join(commonDir, 'refs/remotes/origin', fragment)) : MISSING,
  ]);
  const refs = Array.isArray(baseRefs) ? baseRefs : [];
  for (const ref of refs) {
    const safe = baseRefFragment(ref);
    parts.push(safe ? await statStamp(path.join(commonDir, safe)) : MISSING);
  }
  return parts.join('|');
}

module.exports = { workspaceStatKey };
