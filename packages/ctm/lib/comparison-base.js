'use strict';

// The one rule every "commits not yet on main" comparison uses to pick its base commit
// (the session-row badge via lib/worktree-git-observation.js, the worktree cards via
// lib/worktree-divergence.js).
//
// A local base branch can be strictly behind its upstream (someone fetched, nobody fast-forwarded
// local main). Comparing against the stale local tip counts commits already on the remote main as
// "unique" (the session row once showed an inflated unique count for commits already on origin/main);
// so when the base is a local branch whose upstream (`branch.<name>.merge`, else
// `refs/remotes/origin/<name>`) strictly contains it, compare against the upstream tip instead. A
// local base that is ahead of or diverged from its upstream keeps its own tip: local work there is
// real. Refs already present only; this never fetches.
//
// Cost: one git spawn in the common case; one more only when the upstream must be resolved or
// ancestry checked.
//
// `run(args)` runs one git command in the repository and resolves its stdout, or null on any
// failure (git-utils.js `_gitSafe` has this shape).
// Resolves { oid, ref } — `ref` is the short name of the upstream used — or null to keep the base.

const FULL_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function shortRef(refname) {
  return refname.replace(/^refs\/remotes\//, '').replace(/^refs\/heads\//, '');
}

async function newerUpstreamBase(run, baseRef, baseOid) {
  if (typeof baseRef !== 'string' || !baseRef || !baseOid) return null;
  if (baseRef.startsWith('refs/') && !baseRef.startsWith('refs/heads/')) return null;
  const name = baseRef.replace(/^refs\/heads\//, '');
  if (!name || FULL_OID.test(name) || /[\s\0]/.test(name)) return null;
  const local = `refs/heads/${name}`;
  const originRef = `refs/remotes/origin/${name}`;
  const out = await run(['--no-optional-locks', 'for-each-ref',
    '--format=%(refname)%09%(objectname)%09%(upstream)%09%(upstream:track,nobracket)', local, originRef]);
  if (!out) return null;
  const rows = new Map();
  for (const line of String(out).split('\n')) {
    const [refname, oid, upstream = '', track = ''] = line.split('\t');
    if (refname && oid) rows.set(refname, { oid, upstream, track: track.trim() });
  }
  const head = rows.get(local);
  // The base did not resolve through this local branch (a tag, a remote ref, an oid): keep it.
  if (!head || head.oid !== baseOid) return null;
  if (head.upstream) {
    // Git's own tracking summary: "behind N" alone means the upstream strictly contains local.
    if (!/^behind \d+$/.test(head.track)) return null;
    const known = rows.get(head.upstream);
    const oid = known ? known.oid
      : String(await run(['--no-optional-locks', 'rev-parse', '--verify', '--quiet', `${head.upstream}^{commit}`]) || '').trim();
    return FULL_OID.test(oid) ? { oid, ref: shortRef(head.upstream) } : null;
  }
  const origin = rows.get(originRef);
  if (!origin || origin.oid === baseOid) return null;
  // No configured upstream: origin/<name> counts only when it strictly contains the local tip.
  const localOnly = String(await run(['--no-optional-locks', 'rev-list', '--count', `${origin.oid}..${baseOid}`]) || '').trim();
  return localOnly === '0' ? { oid: origin.oid, ref: shortRef(originRef) } : null;
}

module.exports = { newerUpstreamBase };
