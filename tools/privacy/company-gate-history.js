'use strict';

// tools/privacy/company-gate-history.js — the HISTORY reader of the company gate.
//
// A git history is not a tree: the same PATH carries many different BLOBS over time. Reading one blob
// per path (the newest, as the first version of this reader did) silently misses every term that only
// an older revision of a still-existing file ever held. So the inventory here is keyed by BLOB OID:
//
//   * `path`        the newest path that carried the blob (what a reader should look at);
//   * `firstCommit` the OLDEST commit in rev-list order that carried it (rev-list is newest-first, so
//                   the last commit that mentions the oid wins) -- the finding's `commit`;
//   * `inTip`       whether any scanned ref's TIP tree still carries it. A blob that is only in
//                   history is exactly the case a tree scan of the tip cannot see.
//
// Two revisions of one path are therefore two findings (their `firstCommit` differs), while a blob
// that several commits share is read and reported once.
//
// This module is required by ./company-gate.js (which owns the surface dispatch) and requires
// ./company-gate-surfaces.js for the finding sink and the per-file scanners. The dependency is ONE
// WAY -- the surface layer never requires this file -- so no cycle exists.

const {
  newSurface, pushFinding, scanPathInto, scanViewInto, scanSurfaceFile, matchesOf, runGit, CP8_IDENTITY,
} = require('./company-gate-surfaces');
const { lsTree, catBlobs } = require('./git-plumbing');

/** The `git log` record format: the commit sha, the four identity fields, then the raw message. */
const LOG_FORMAT = '%H%x00%an%x00%ae%x00%cn%x00%ce%x00%B';

/**
 * The commit records of `git log --format=<LOG_FORMAT>`: `{ sha, authorName, authorEmail,
 * committerName, committerEmail, message }`. A record STARTS on the line carrying NUL separators (the
 * message's later lines never do), so a multi-line message is re-joined verbatim.
 */
function parseLogRecords(text) {
  const records = [];
  let current = null;
  for (const line of text.split('\n')) {
    if (line.includes('\0')) {
      const parts = line.split('\0');
      if (current !== null) records.push(current);
      current = {
        sha: parts[0] || '',
        authorName: parts[1] || '', authorEmail: parts[2] || '',
        committerName: parts[3] || '', committerEmail: parts[4] || '',
        message: parts.length > 5 ? parts.slice(5).join('\0') : '',
      };
    } else if (current !== null) {
      current.message += `\n${line}`;
    }
  }
  if (current !== null) records.push(current);
  return records;
}

/**
 * `Map<oid, { oid, path, firstCommit, inTip }>` of every DISTINCT blob reachable from `commits`
 * (newest-first), plus the blob-mode entries a submodule pointer has none of. `tipOids` is the union
 * of the scanned refs' tip trees.
 */
function reachableBlobs(repo, commits, tipOids) {
  const blobs = new Map();
  for (const commit of commits) {
    for (const [repoPath, entry] of lsTree(repo, commit)) {
      const existing = blobs.get(entry.oid);
      if (existing === undefined) {
        blobs.set(entry.oid, {
          oid: entry.oid, path: repoPath, firstCommit: commit, inTip: tipOids.has(entry.oid),
        });
        continue;
      }
      // rev-list walks newest-first, so the LAST commit that carried this oid is its oldest.
      existing.firstCommit = commit;
    }
  }
  return blobs;
}

/** The union of every blob oid in the tip trees of `refs` -- what a tree scan of those refs can see. */
function tipOidsOf(repo, refs, env) {
  const oids = new Set();
  for (const refname of refs) {
    for (const [, entry] of lsTree(repo, refname)) oids.add(entry.oid);
  }
  void env;
  return oids;
}

/** Match every term against one identity string, recorded against the commit it came from. */
function scanIdentity(ctx, state, { value, commit }) {
  if (value === undefined || value === null || value === '') return;
  for (const term of ctx.terms) {
    for (const match of matchesOf(term.source, term, value)) {
      pushFinding(ctx, state, {
        cls: CP8_IDENTITY, termId: term.termId, where: 'identity', view: 'raw', filePath: '', commit, value: match.text,
      });
    }
  }
}

/** Every annotated tag: its ref name, its tagger name/email and its message, all against the tag oid. */
function scanTags(ctx, state, { repo, env }) {
  const listing = runGit(['-C', repo, 'for-each-ref', '--format=%(refname)%09%(objecttype)%09%(objectname)', 'refs/tags'],
    { cwd: repo, env }).toString('utf8');
  for (const line of listing.split('\n')) {
    if (line.trim() === '') continue;
    const [refname, objectType, oid] = line.split('\t');
    scanPathInto(ctx, state, { filePath: refname });
    if (objectType !== 'tag') continue;
    const text = runGit(['-C', repo, 'cat-file', '-p', oid], { cwd: repo, env }).toString('utf8');
    const tagger = /^tagger (.+) <([^>]*)>/m.exec(text);
    if (tagger !== null) {
      scanIdentity(ctx, state, { value: tagger[1], commit: oid });
      scanIdentity(ctx, state, { value: tagger[2], commit: oid });
    }
    const blank = text.indexOf('\n\n');
    const message = blank === -1 ? '' : text.slice(blank + 2);
    if (message !== '') {
      scanViewInto(ctx, state, {
        text: message, view: 'raw', filePath: refname, where: 'content', commit: oid, classOf: (term) => term.cp,
      });
    }
  }
}

/** Every commit message of the scanned range, each finding attributed to the commit it came from. */
function scanMessages(ctx, state, text) {
  for (const record of parseLogRecords(text)) {
    scanIdentity(ctx, state, { value: record.authorName, commit: record.sha });
    scanIdentity(ctx, state, { value: record.authorEmail, commit: record.sha });
    scanIdentity(ctx, state, { value: record.committerName, commit: record.sha });
    scanIdentity(ctx, state, { value: record.committerEmail, commit: record.sha });
    for (const term of ctx.terms) {
      for (const match of matchesOf(term.source, term, record.message)) {
        pushFinding(ctx, state, {
          cls: term.cp, termId: term.termId, where: 'commit-message', view: 'raw', filePath: '',
          commit: record.sha, value: match.text,
        });
      }
    }
  }
}

/** The refs whose TIP trees decide `inTip`: the named ref, or every ref (plus HEAD) for `--all-refs`. */
function scannedRefs(repo, { ref, allRefs, env }) {
  if (!allRefs) return [ref];
  const listed = runGit(['-C', repo, 'for-each-ref', '--format=%(refname)'], { cwd: repo, env })
    .toString('utf8').split('\n').filter(Boolean);
  return [...new Set(['HEAD', ...listed])];
}

/** Gate a history surface: every distinct blob, every message, every identity and (all-refs) names. */
function scanHistory(ctx, state, { repo, ref, allRefs, env }) {
  try {
    const commits = runGit(['-C', repo, 'rev-list', ...(allRefs ? ['--all'] : [ref])], { cwd: repo, env })
      .toString('utf8').split('\n').filter(Boolean);
    state.report.scanned.commits = commits.length;
    const refs = scannedRefs(repo, { ref, allRefs, env });
    if (allRefs) {
      for (const refname of refs) scanPathInto(ctx, state, { filePath: refname });
      scanTags(ctx, state, { repo, env });
    }
    scanMessages(ctx, state, runGit([
      '-C', repo, 'log', `--format=${LOG_FORMAT}`, ...(allRefs ? ['--all'] : [ref]),
    ], { cwd: repo, env }).toString('utf8'));
    const blobs = reachableBlobs(repo, commits, tipOidsOf(repo, refs, env));
    let data = new Map();
    try {
      data = catBlobs(repo, [...blobs.keys()]);
    } catch (error) {
      state.report.measured = false;
      state.report.error = state.report.error || error.code || 'blob-unreadable';
      return state;
    }
    for (const entry of blobs.values()) {
      const bytes = data.get(entry.oid);
      if (bytes === undefined) continue;
      scanSurfaceFile(ctx, state, {
        filePath: entry.path, data: bytes, commit: entry.firstCommit, inTip: entry.inTip,
        manualReview: ctx.manualReview,
      });
    }
  } catch (error) {
    state.report.measured = false;
    state.report.error = state.report.error || error.code || 'history-unreadable';
    return state;
  }
  return state;
}

/** `--history`: every blob, message, identity and (all-refs) ref/tag name reachable from the ref. */
function historySurface(ctx, { repo, ref, allRefs }) {
  const label = allRefs ? `${repo} --all-refs` : `${repo} ${ref}`;
  const state = newSurface('history', ctx.redact(label));
  try {
    scanHistory(ctx, state, { repo, ref, allRefs, env: ctx.env });
  } catch (error) {
    state.report.measured = false;
    state.report.error = state.report.error || error.code || 'history-unreadable';
  }
  return state.report;
}

module.exports = {
  LOG_FORMAT, parseLogRecords, reachableBlobs, tipOidsOf, scannedRefs, scanIdentity, scanTags, scanMessages,
  scanHistory, historySurface,
};
