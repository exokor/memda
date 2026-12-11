'use strict';
const S = require('../state');
const prunGitleaks = require('./01-run-gitleaks');
// The committed hashed-term list. It needs no routing and no private input, so it is a plain
// sibling require (the module ships beside the engine in tools/privacy/**).
const hashedTerms = require('../../../../hashed-terms');
// The `shape` check: structural rules over the shape of unpublished working material. Like the
// hashed-term list it is a plain sibling require (it ships beside the engine, needs no routing and no
// private input).
const shapeRules = require('../../../../shape-rules');
// The private-corpus fingerprint check. Like the two above it is a plain sibling require (it
// ships beside the engine, needs no routing and no private input beyond the corpus file it reads
// itself). Its id is registered in the split entry (tools/privacy/scan.js); THIS is its run.
const corpusFp = require('../../../../corpus-fp');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const GITLEAKS_VERSION = '8.30.1';
const GITLINK_MODE = '160000';
const ROUTING_REPO_PATH = 'tools/export/routing.json';
const PRIVATE_CONTENT_CHECK = 'private-content';
const EMPTY_SOURCE_REASON = 'empty source: 0 files read';
const DESTINATION_CLASS_ALLOW = 'destination-class';



/**
 * The part's text in the INDEX being committed, or null. The listing (`ls-files -s`) decides whether
 * the path is there at all: `cat-file --batch` answers `missing` for a spec that is not in the index,
 * and a missing spec must be "no part", never a failed read.
 */
function stagedPublicPolicyText(repo, { indexFile } = {}) {
  const opts = indexFile === undefined ? {} : { indexFile };
  for (const file of S.S.publicPolicyPaths()) {
    const listed = S.S.gitText(repo, ['ls-files', '-s', '-z', '--', file], opts).split('\0').filter(Boolean);
    if (!listed.length) continue;
    const mode = listed[0].slice(0, listed[0].indexOf('\t')).split(' ')[0];
    if (mode === GITLINK_MODE) continue;
    const blob = S.S.catBlobs(repo, [`:${file}`], opts).get(`:${file}`);
    if (blob === undefined) {
      throw new S.S.ScanError('public-policy-unreadable', `the staged public policy part ${file} could not be read`);
    }
    return { text: blob.toString('utf8'), label: file };
  }
  return null;
}

/**
 * `policy` with a DESTINATION-origin source's public part applied. Every source kind reads its own
 * place (`tree`/`tracked` a root, `git`/`history` a revision, `staged` an index, `working-tree` the
 * filesystem the proposed delta came from); an unknown kind carries no part and is refused by
 * readSource ('source-kind') instead.
 */
function withSourcePublicPolicy(policy, source, { now } = {}) {
  let found = null;
  if (source.kind === 'tree') return S.S.withTreePublicPolicy(policy, source.root, { now });
  // A `tracked` source is the repository's own tracked set, so its policy part is the one at the
  // repository root, exactly as a `--tree` scan of that root reads it.
  if (source.kind === 'tracked') return S.S.withTreePublicPolicy(policy, source.repo, { now });
  // A `--working-tree` source is the filesystem view of the tree a commit is about to create, so its
  // part is the one ON DISK -- exactly what a `--tree` scan of that same tree reads. The part is
  // normally already committed (the delta is about content), so it is deliberately not required to be
  // one of the proposed files: the waivers apply to the delta the same way they apply to the tree.
  if (source.kind === 'working-tree') return S.S.withTreePublicPolicy(policy, source.repo, { now });
  if (source.kind === 'git') found = prunGitleaks.gitPublicPolicyText(source.repo, source.rev);
  else if (source.kind === 'history') found = prunGitleaks.gitPublicPolicyText(source.repo, source.ref);
  else if (source.kind === 'staged') found = stagedPublicPolicyText(source.repo, { indexFile: source.indexFile });
  if (found === null) return policy;
  return S.S.applyPublicPolicy(policy, S.S.parsePublicPolicy(found.text, { label: found.label, now }));
}

/**
 * The staged paths (index vs HEAD) with their index blobs, read through `:<path>` batch specs.
 *
 * `--diff-filter=d` excludes DELETIONS, and that is load-bearing: a deleted path has no index blob,
 * so reading it as `:<path>` makes `cat-file --batch` answer `missing` and `catBlobs` throw -- one
 * deleted file used to take the WHOLE batch down, every staged path was then skipped and a commit
 * that added fifty files while deleting one reported `scanned=0 ... clean`, i.e. it was never
 * scanned. A deleted path has no content to scan, so it is simply not an entry.
 *
 * One entry per listed path, ALWAYS (defence in depth): a listing that held content can never
 * come back empty, so a scan can never report clean having read nothing it was asked to read. A
 * failure that survives `--diff-filter=d` (an unreadable or missing index object) marks every listed
 * path `unreadable`, which scanFile turns into unmeasured exactly like a tree source's unreadable
 * file -- never a silent zero-file pass.
 *
 * Each listed path's MODE is read FIRST (one `ls-files -s -z` for the whole listing) because a
 * staged GITLINK may not go into the `:<path>` batch at all: `cat-file --batch` answers
 * a gitlink whose commit is absent with `<oid> submodule` -- no size, no content -- and that header
 * used to make catBlobs parse every LATER spec from a garbage offset, so a term staged after a
 * submodule pointer was scanned as an EMPTY file and never reported. A gitlink entry is returned as
 * `{ path, mode: '160000', oid: null, data: null }` -- exactly how readBlobs treats a gitlink of a
 * `--rev` source: there is nothing to read, so it is never in the batch and never `unreadable`
 * (scanFile's rule still covers a gitlink whose path IS this destination's business).
 *
 * `indexFile` is the caller's alternate index (`GIT_INDEX_FILE`), already resolved by cli.js at
 * the edge: every index-reading call here -- `diff --cached`, `ls-files -s` and the `:<path>` batch
 * -- is passed it, and nothing else in this module reads process.env.
 *
 * `changedFrom` is a base commit the caller's staged delta is measured AGAINST: the
 * listing becomes `git diff --cached --no-renames --name-only -z --diff-filter=d <base> --`, i.e.
 * exactly the paths this commit changes relative to that base, instead of the default `HEAD`. It is
 * what keeps an author's merge-of-main from judging main's incoming files as this branch's own work
 * even when the bytes are byte-identical to main. Only the LISTING moves: the modes come from the
 * caller's index
 * (`ls-files -s`) and the bytes from `:<path>` of that SAME index, so an alternate index and a
 * staged-vs-working divergence stay authoritative. readSource resolves the caller's ref to one
 * commit SHA before calling this (failing closed when it cannot), so a bad base never reaches here.
 */
function stagedEntries(repo, { indexFile, changedFrom } = {}) {
  const opts = indexFile === undefined ? {} : { indexFile };
  const diffArgs = ['diff', '--cached', '--no-renames', '--name-only', '-z', '--diff-filter=d'];
  if (changedFrom !== undefined) diffArgs.push(String(changedFrom));
  diffArgs.push('--');
  const names = S.S.gitText(repo, diffArgs, opts)
    .split('\0').filter(Boolean);
  const modes = new Map();
  if (names.length) {
    for (const record of S.S.gitText(repo, ['ls-files', '-s', '-z', '--', ...names], opts).split('\0')) {
      if (!record) continue;
      const tab = record.indexOf('\t');
      if (tab === -1) continue;
      modes.set(record.slice(tab + 1), record.slice(0, tab).split(' ')[0]);
    }
  }
  const batch = names.filter((name) => modes.get(name) !== GITLINK_MODE);
  let blobs = null;
  let failure = null;
  if (batch.length) {
    try {
      blobs = S.S.catBlobs(repo, batch.map((name) => `:${name}`), opts);
    } catch (error) {
      failure = prunGitleaks.blobReadFailure(error);
    }
  }
  return names.map((name) => {
    const mode = modes.get(name) || '100644';
    if (mode === GITLINK_MODE) return { path: name, mode, oid: null, data: null };
    const data = blobs === null ? null : (blobs.get(`:${name}`) || null);
    return data === null
      ? { path: name, mode, oid: null, data: null, unreadable: failure || 'unreadable' }
      : { path: name, mode, oid: null, data };
  });
}

/**
 * `--changed-from BASE` on a `--rev` source: the tree entries of REV for exactly the paths BASE..REV
 * adds or modifies (deleted paths have no content). Fail closed: every listed path must be an
 * entry of REV's tree -- a listing that names files can never come back as fewer entries, so a range
 * with content can never report clean having read nothing.
 */
function changedEntries(repo, base, rev) {
  const names = S.S.gitText(repo, ['diff', '--name-only', '-z', '--no-renames', '--diff-filter=d', base, rev])
    .split('\0').filter(Boolean);
  if (!names.length) return [];
  const wanted = new Set(names);
  const entries = S.S.treeEntries(repo, rev).filter((entry) => wanted.has(entry.path));
  if (entries.length !== wanted.size) {
    throw new S.S.ScanError('changed-range',
      `--changed-from ${base}: ${wanted.size} changed path(s) in ${base}..${rev} but ${entries.length} found in ${rev}'s tree -- unmeasured, never a partial scan`);
  }
  return entries;
}

/** The index's own mode map (`ls-files -s -z`): path -> git mode, so a submodule pointer is known. */
function indexModes(repo) {
  const modes = new Map();
  for (const record of S.S.gitText(repo, ['ls-files', '-s', '-z']).split('\0')) {
    const tab = record.indexOf('\t');
    if (tab === -1) continue;
    modes.set(record.slice(tab + 1), record.slice(0, tab).split(' ')[0]);
  }
  return modes;
}

/**
 * The repository's TRACKED set: every path `git ls-files` names, with the index blobs it names for
 * them (`:<path>` batch specs) -- the same read path `stagedEntries` uses, for the same reasons.
 *
 * The INDEX is read, never the working tree: the tracked set is a statement about the REPOSITORY, so
 * a file the operator merely deleted or edited locally cannot change the answer (a worktree read
 * fails closed on a deleted tracked file, and uncommitted edits would move the verdict). A CI
 * checkout reads exactly this index.
 *
 * The MODE comes first, for the whole index in one `ls-files -s -z`, because a GITLINK entry must not
 * enter the batch at all: it is returned as
 * `{ path, mode: '160000', oid: null, data: null }`, exactly how readBlobs treats a `--rev` gitlink.
 * One entry per tracked path, ALWAYS: a batch that could not be read marks every non-gitlink
 * path `unreadable`, which scanFile turns into unmeasured -- never a dropped path, never a zero-file
 * clean run.
 */
function trackedEntries(repo) {
  const modes = indexModes(repo);
  const names = [...modes.keys()];
  const batch = names.filter((name) => modes.get(name) !== GITLINK_MODE);
  let blobs = null;
  let failure = null;
  if (batch.length) {
    try {
      blobs = S.S.catBlobs(repo, batch.map((name) => `:${name}`));
    } catch (error) {
      failure = prunGitleaks.blobReadFailure(error);
    }
  }
  return names.map((name) => {
    const mode = modes.get(name) || '100644';
    if (mode === GITLINK_MODE) return { path: name, mode, oid: null, data: null };
    const data = blobs === null ? null : (blobs.get(`:${name}`) || null);
    return data === null
      ? { path: name, mode, oid: null, data: null, unreadable: failure || 'unreadable' }
      : { path: name, mode, oid: null, data };
  });
}

/**
 * An Error's own `message` is never safe to report -- a git or fs message can spell a path (a
 * location, and sometimes the term inside it), so only the machine code is, and only when it has the
 * shape of a code. Anything else reports the caller's own constant instead of the raw string.
 */
function safeErrorCode(error, fallback) {
  const code = error && typeof error.code === 'string' ? error.code : '';
  return /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(code) ? code : fallback;
}

/**
 * The `--working-tree` source: the files a commit is ABOUT to create -- the union of the staged
 * delta vs HEAD, the unstaged delta vs the index, and the non-ignored untracked files -- read as the
 * CURRENT filesystem bytes. The commit gate's own input is this, not `--rev HEAD`: HEAD is the
 * commit already on disk, so a freshly introduced leak in the working tree was invisible to it.
 *
 * Three rules keep the file set honest:
 *   * a confirmed tracked deletion (in either delta) has no content and is skipped -- but ONLY when
 *     the path is really gone (ENOENT): a path staged as deleted and then recreated on disk is
 *     content the commit would carry, so a read error on it is a refusal, not a skip;
 *   * a submodule pointer is not content (as in every other source) and is skipped by its mode;
 *   * every OTHER path that cannot be read is a ScanError -- the run is unmeasured, never quietly
 *     clean, and never silently short of a file the deltas named.
 *
 * Both diffs are run with --no-renames so a rename is the pair it is in the object store: the old
 * path is gone (a deletion) and the new one is read from the filesystem. Order is deterministic:
 * the union is sorted and de-duplicated before anything is read.
 */
function workingTreeEntries(repo) {
  const changed = new Set();
  const deleted = new Set();
  const delta = (args) => {
    let text;
    try {
      text = S.S.gitText(repo, args);
    } catch (error) {
      throw new S.S.ScanError('working-tree-discovery',
        `the working tree delta could not be discovered (${safeErrorCode(error, 'git-failed')})`);
    }
    const fields = text.split('\0');
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const status = fields[i];
      const name = fields[i + 1];
      if (!status || !name) continue;
      if (status[0] === 'D') deleted.add(name);
      else changed.add(name);
    }
  };
  let untracked = '';
  let modes = new Map();
  let unmerged = '';
  try {
    untracked = S.S.gitText(repo, ['ls-files', '--others', '--exclude-standard', '-z']);
    modes = indexModes(repo);
    unmerged = S.S.gitText(repo, ['ls-files', '-u', '-z']);
  } catch (error) {
    throw new S.S.ScanError('working-tree-discovery',
      `the working tree listing could not be read (${safeErrorCode(error, 'git-failed')})`);
  }
  // An unmerged index has no single proposed content: any answer would be about one stage of a
  // conflict, so the run is unmeasured rather than guessed. It is checked BEFORE the diffs, whose
  // own failure mode on such an index would be a vaguer error.
  if (unmerged.trim() !== '') {
    throw new S.S.ScanError('working-tree-unmerged',
      'the index carries unmerged entries, so the working tree has no single proposed content');
  }
  // The DELTA is the two diffs plus the untracked walk; a discovery failure is fail-closed.
  delta(['diff', '--cached', '--name-status', '--no-renames', '-z']);
  delta(['diff', '--name-status', '--no-renames', '-z']);
  const files = [];
  for (const repoPath of [...new Set([...changed, ...untracked.split('\0').filter(Boolean)])].sort()) {
    if (modes.get(repoPath) === GITLINK_MODE) continue;
    try {
      files.push(prunGitleaks.readTreeFile(repo, repoPath));
    } catch (error) {
      // ENOENT is the only error a confirmed deletion may explain. A path that is in the deletion
      // set AND on disk (staged delete + recreate) is read, and a permission/IO error on it (EACCES,
      // EIO, EISDIR, ELOOP) is the run being unable to see content it was told about: unmeasured.
      if (deleted.has(repoPath) && error.code === 'ENOENT') continue;
      throw new S.S.ScanError('working-tree-unreadable',
        `a changed file could not be read (${safeErrorCode(error, 'unreadable')})`);
    }
  }
  return files;
}

/**
 * Every commit in range, oldest first: `{ sha, author, committer, message }`. Identity fields are
 * read as written, never normalized; the two are compared byte for byte.
 */
function commitRecords(repo, { since, rev, ref }) {
  const range = since === undefined ? [ref] : [`${since}..${rev}`];
  const shas = S.S.gitText(repo, ['rev-list', '--reverse', ...range]).split('\n').filter(Boolean);
  return shas.map((sha) => {
    const raw = S.S.gitText(repo, ['log', '-1', '--no-show-signature', '--format=%an%x00%ae%x00%cn%x00%ce%x00%B', sha]);
    const parts = raw.split('\0');
    return {
      sha,
      author: { name: parts[0], email: parts[1] },
      committer: { name: parts[2], email: parts[3] },
      message: parts.slice(4).join('\0'),
    };
  });
}

/**
 * Every distinct blob ever reachable from `ref`, with the first commit that introduced it, the last
 * commit that still carried it and whether the tip carries it (`{ firstCommit, lastCommit,
 * inTip }`). The path is the tip's spelling when the blob is in the tip, else the last one seen.
 */
function historyObjects(repo, ref) {
  const shas = S.S.gitText(repo, ['rev-list', '--reverse', ref]).split('\n').filter(Boolean);
  const tip = S.S.revParse(repo, ref);
  const byOid = new Map();
  for (const sha of shas) {
    for (const [repoPath, value] of S.S.lsTree(repo, sha)) {
      if (value.mode === GITLINK_MODE) continue;
      let seen = byOid.get(value.oid);
      if (!seen) {
        seen = { firstCommit: sha, lastCommit: sha, path: repoPath, tipPath: null };
        byOid.set(value.oid, seen);
      }
      seen.lastCommit = sha;
      seen.path = repoPath;
    }
  }
  const tipPaths = new Map();
  for (const [repoPath, value] of S.S.lsTree(repo, tip)) if (value.mode !== GITLINK_MODE) tipPaths.set(value.oid, repoPath);
  return { shas, tip, byOid, tipPaths };
}

/**
 * A history source materializes every blob at `<oid>/<display path>` (its `diskPath`), because
 * two versions of one path are two blobs and the display path is therefore not unique on disk. This
 * maps what gitleaks REPORTS (the on-disk path it walked) back to the display path every report,
 * waiver and routing decision names, plus that blob's own commit metadata -- never another version's.
 * `null` for a source whose paths are already unique (every other kind), so those stay byte-identical.
 */
function historyLocator(files) {
  const byDiskPath = new Map();
  for (const file of files) if (file.diskPath !== undefined) byDiskPath.set(file.diskPath, file);
  if (byDiskPath.size === 0) return null;
  return (reported) => {
    const file = byDiskPath.get(reported);
    if (!file) return null;
    return {
      path: file.path,
      meta: file.firstCommit === undefined ? undefined
        : { oid: file.oid, firstCommit: file.firstCommit, lastCommit: file.lastCommit, inTip: file.inTip },
    };
  };
}

function gitTreeObject(entries) {
  const body = Buffer.concat(entries.map((entry) => Buffer.concat([
    Buffer.from(`${entry.mode} ${entry.name}\0`, 'utf8'), Buffer.from(entry.sha, 'hex'),
  ])));
  return S.S.sha1(Buffer.concat([Buffer.from(`tree ${body.length}\0`, 'utf8'), body]));
}

/** Git sorts a tree by name, with a directory's name compared as if it ended in `/`. */
function compareTreeEntries(a, b) {
  const key = (entry) => `${entry.name}${entry.mode === '40000' ? '/' : ''}`;
  return Buffer.compare(Buffer.from(key(a), 'utf8'), Buffer.from(key(b), 'utf8'));
}

/**
 * The tree object id of `files` ([{path, mode, data}]): the value `git write-tree` produces for that
 * exact tree, computed here so a tree source and a staged source both get a `bound.tree` without
 * writing an object into any repository.
 */
function computeTreeHash(files) {
  const root = { dirs: new Map(), files: [] };
  for (const file of files) {
    const segments = file.path.split('/');
    const name = segments.pop();
    let node = root;
    for (const segment of segments) {
      if (!node.dirs.has(segment)) node.dirs.set(segment, { dirs: new Map(), files: [] });
      node = node.dirs.get(segment);
    }
    node.files.push({ name, mode: file.mode, sha: S.S.gitBlobSha(file.data) });
  }
  const hashNode = (node) => {
    const entries = [...node.files];
    for (const [name, child] of node.dirs) entries.push({ name, mode: '40000', sha: hashNode(child) });
    entries.sort(compareTreeEntries);
    return gitTreeObject(entries);
  };
  return hashNode(root);
}

/**
 * The private-content index. Hashes the raw bytes of every tools blob routed company, site or
 * personal at `rev`, plus its transformed bytes wherever the export transform applies, MINUS every
 * hash an oss-routed blob also has -- a file the export carries is not private content just because
 * the same bytes exist on the private side.
 */
function buildPrivateIndex({ toolsRoot, rev = 'HEAD' } = {}) {
  if (!toolsRoot) throw new S.S.ScanError('tools-root-missing', 'buildPrivateIndex needs toolsRoot');
  const cfg = JSON.parse(fs.readFileSync(path.join(toolsRoot, ROUTING_REPO_PATH), 'utf8'));
  const routing = S.gitleaksBinary.routingCompiler().compile(cfg);
  const entries = prunGitleaks.readBlobs(toolsRoot, S.S.treeEntries(toolsRoot, rev));
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  const transforms = new Map();
  const transformFor = (destName) => {
    if (!transforms.has(destName)) {
      transforms.set(destName, S.gitleaksBinary.transformTools().makeTransform(routing.destinations[destName] || {}, {
        exists: S.gitleaksBinary.transformTools().treeExistsFrom(entries.map((entry) => entry.path), (p) => {
          const hit = byPath.get(p);
          return hit ? hit.data : null;
        }),
      }));
    }
    return transforms.get(destName);
  };
  const oss = new Set();
  const raw = new Set();
  const transformed = new Set();
  const skipped = [];
  let unreadable = 0;
  let untransformed = 0;
  for (const entry of entries) {
    const destName = routing.route(entry.path).dest;
    if (destName === null) continue;
    if (entry.data === null) {
      unreadable += 1;
      continue;
    }
    const rawSha = S.S.sha256(entry.data);
    if (destName === 'oss') {
      oss.add(rawSha);
      // The bytes the export SHIPS for this blob are public too. A private twin of an oss file (the
      // same content under a personal path) transforms to exactly these bytes, so without this its
      // transformed hash stayed in the index and the shipped oss copy read as private content.
      try {
        oss.add(S.S.sha256(transformFor(destName).mapContent(entry.data, entry.mode, entry.path)));
      } catch {
        /* expected: a blob the oss transform cannot map keeps only its raw hash in the exclusion */
      }
      continue;
    }
    raw.add(rawSha);
    try {
      transformed.add(S.S.sha256(transformFor(destName).mapContent(entry.data, entry.mode, entry.path)));
    } catch (error) {
      untransformed += 1;
      skipped.push(entry.path);
    }
  }
  for (const hash of oss) {
    raw.delete(hash);
    transformed.delete(hash);
  }
  return {
    schema: 'privacy-index/1',
    rev,
    raw,
    transformed,
    counts: { raw: raw.size, transformed: transformed.size, unreadable, untransformed },
    skipped,
  };
}

/** The routing rule a path matched, as a `(path) -> dest|null` function. */
function routingFor(policy, toolsRoot) {
  if (typeof policy.route === 'function') return policy.route;
  const cfg = JSON.parse(fs.readFileSync(path.join(toolsRoot, ROUTING_REPO_PATH), 'utf8'));
  const routing = S.gitleaksBinary.routingCompiler().compile(cfg);
  return (repoPath) => routing.route(repoPath).dest;
}

// ---------------------------------------------------------------------------------------------
// scan()
// ---------------------------------------------------------------------------------------------

function resolveChecks(checks) {
  if (checks === undefined || checks === null) return [...S.S.CHECK_IDS];
  const list = Array.isArray(checks) ? checks : String(checks).split(',');
  const out = [];
  for (const raw of list) {
    const id = String(raw).trim();
    if (!id) continue;
    if (!S.S.CHECK_IDS.includes(id)) throw new S.S.ScanError('check-unknown', `unknown check ${id}`);
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * A check applies to a path unless the routing sends that path somewhere else.
 *
 * `secrets` -- every CREDENTIAL rule, its check id from the start -- applies to every path: a published
 * file must not carry a live credential, and neither must a file that is about to be split out.
 * `names`, `terms` and `pii` are statements about THIS destination, so they apply only where the path
 * is routed. Previously the PII rules reported as `secrets` and were therefore checked everywhere,
 * which is what made a personal file's own home path a blocker for an unrelated commit that touched
 * it.
 */
function appliesToPath(checkId, destOfPath, dest, isToolsSource) {
  if (!isToolsSource) return true;
  if (checkId === 'paths' || checkId === 'secrets') return true;
  return destOfPath === dest;
}

/**
 * The ORIGIN of a source, never inferred from the scan mode. Only a TOOLS source has a routing to
 * apply, so `isToolsSource` may never come from `kind`: `kind` says how to READ (a tree, a tracked
 * set, an index, a commit range), not what is being read -- a `--repo/--rev` or `--history` scan of
 * an EXPORTED destination clone is a DESTINATION source, and inferring otherwise routed its own
 * destination paths through tools' routing.json, silently dropping every term finding on a path that
 * does not route to `dest`. So `git` and `history` REQUIRE the caller to say which it is (a missing
 * or unknown value is a ScanError, exit 2 through the CLI, before anything is read); `staged`
 * defaults to `tools` (the index of the repo being committed) and `tree`/`tracked` to `dest` (neither
 * has a routing to apply -- `tools` is refused there), and an explicit value wins in both.
 */
function sourceOrigin(source) {
  const given = source.origin;
  if (given !== undefined && !S.S.SOURCE_ORIGINS.includes(given)) {
    throw new S.S.ScanError('source-origin',
      `unknown source origin ${JSON.stringify(given)} (expected 'tools' or 'dest')`);
  }
  if (given === undefined) {
    if (source.kind === 'staged' || source.kind === 'working-tree') return 'tools';
    if (source.kind === 'tree' || source.kind === 'tracked') return 'dest';
    if (source.kind === 'git' || source.kind === 'history') {
      throw new S.S.ScanError('source-origin',
        `a ${source.kind} source needs source.origin: 'tools' or 'dest' (the origin is explicit, never inferred from the scan mode)`);
    }
    return 'dest'; // an unknown kind is refused by readSource ('source-kind'), never here
  }
  if ((source.kind === 'tree' || source.kind === 'tracked') && given === 'tools') {
    throw new S.S.ScanError('source-origin',
      'a tree/tracked source carries no routing to apply: origin \'tools\' is refused (use --repo/--rev, --staged or --history)');
  }
  return given;
}

/** The four classes a policy must carry; an empty one is unmeasured. */
function emptyTermClass(policy) {
  const present = new Set((policy.terms || []).map((term) => term.class));
  for (const cls of ['company', 'owner', 'fleet', 'hosted']) if (!present.has(cls)) return cls;
  return null;
}

/**
 * How many files gitleaks was pointed at; a check's own `scanned`, not its finding count. It is the
 * walked file set minus the gitlinks (a submodule pointer is not content), counted from the same
 * `files` the checks iterate rather than from the temp tree gitleaks reads, so the number does not
 * depend on whether a copy could be written: a tree of one unreadable file still reports one path --
 * and that check is unmeasured, which is the tri-state rule, not the count.
 */
function countScannedFiles(files) {
  return files.filter((file) => file.mode !== GITLINK_MODE).length;
}

/**
 * Whether `source` names a WHOLE TREE (`tree`, `tracked`, `history`, `git` without `changedFrom` --
 * `--since` narrows only the commits check) rather than a DELTA (`staged`, `working-tree` = the
 * commit's own staged + unstaged + untracked files, `git` with `changedFrom`). scan() reads it: a
 * whole tree that read 0 files could not see its source, so every check is unmeasured; a delta's 0
 * files is the legitimate "nothing changed". (A `--staged` scan on a built commit reads 0 files and
 * passes, so the train uses `--rev --changed-from`, which fails closed.) `tracked` is a whole-tree
 * read for the same reason the CI checkout guard exists: a
 * checkout whose tracked set is empty is a broken source, never a clean scan.
 */
function isWholeTreeSource(source) {
  if (source.kind === 'tree' || source.kind === 'tracked' || source.kind === 'history') return true;
  if (source.kind === 'git') return source.changedFrom === undefined;
  return false;
}

/**
 * Write `files` into `dir` so gitleaks has a real tree to walk (a `dir` pass, never stdin).
 *
 * `diskPath` is the ON-DISK name and `path` the DISPLAY name; they differ only for a history
 * source, where two versions of one path are two blobs, so the display path is not unique and the
 * unique on-disk name is `<oid>/<display path>` (see the history branch of readSource). Writing
 * `path` there would let the later version overwrite the earlier one, and gitleaks would then judge
 * one version per path while `scanned` counted every blob.
 */
function materializeFiles(files, dir) {
  for (const file of files) {
    if (file.data === null || file.mode === GITLINK_MODE) continue;
    const abs = path.join(dir, file.diskPath === undefined ? file.path : file.diskPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, file.data);
  }
  return dir;
}

/**
 * The policy's OWN input files are never content of the tree it judges, so every source kind
 * drops them before gitleaks or any custom check sees them. The list is `policy.inputFiles`, which
 * policy.js computes from the denylist chain it actually read -- never a hard-coded file name or
 * extension pattern, so a chain change cannot silently stop being excluded. Without this, a `--tree`
 * scan of a root that carries `.private-data-denylist` reports the policy file as a finding on
 * itself (`term:local#N`), which is the scanner reporting its own input rather than the tree.
 *
 * The comparison is on RESOLVED absolute paths, so a policy loaded from another tree (the tools
 * policy a `pii-scan.js` template run uses, say) excludes nothing in the tree being scanned.
 */
function policyInputExcluder(policy, root) {
  const inputs = new Set((policy.inputFiles || []).map((file) => path.resolve(file)));
  if (inputs.size === 0) return null;
  const base = path.resolve(root);
  return (repoPath) => inputs.has(path.resolve(base, repoPath));
}

/**
 * The ADDED-LINES mask. `files` is a source's entry list, `diffs` one parsed diff per parent
 * (tools/privacy/added-lines.js), and `shouldMask(repoPath)` decides WHICH paths this mode masks --
 * every path for the hooks, the non-OSS paths for the gate and the train, none anywhere else.
 *
 * A path whose added lines cannot be computed is left WHOLE (added-lines.js reports `null` for a
 * binary change, for a diff it cannot trust, and for an empty parent list -- the initial commit,
 * where every line is new): the narrowing may never make a scan read LESS than the file, which is the
 * lesson this whole design exists to keep.
 *
 * The bytes are masked through LATIN-1, which round-trips every byte value: a line the mask keeps is
 * the same byte sequence gitleaks would have read unmasked, a file that is not valid UTF-8 included.
 *
 * A path the engine classifies as BINARY is never masked. git decides "binary" by content alone, so a
 * NUL-free recording under a binary extension (a raw PTY stream, `*.bin`) gets a line diff; masking it
 * made the binaries check hash a fragment instead of the file, and a reviewed binary could never
 * match its own `binaryAllow` digest after an edit. The binaries check needs the whole
 * bytes, and reading MORE of a file is always within this mask's contract.
 */
function maskSourceFiles(files, { diffs, shouldMask }) {
  if (diffs.length === 0) return files;
  return files.map((file) => {
    if (file.data === null || file.mode === GITLINK_MODE || !shouldMask(file.path)) return file;
    if (S.S.isBinaryFile(file.path, file.data)) return file;
    const added = S.addedLines.addedLinesAcrossParents(diffs, file.path);
    if (added === null) return file;
    return { ...file, data: Buffer.from(S.addedLines.maskToAddedLines(file.data.toString('latin1'), added), 'latin1') };
  });
}

/** The non-ignored untracked paths of `repo`: files no commit of it carries yet. */
function untrackedPaths(repo) {
  return S.S.gitText(repo, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
}

/**
 * One `git diff -U0` between a parent and the content being judged, parsed into an added-lines map.
 * `core.quotePath=false` keeps a non-ASCII path literal: a quoted path is one this module cannot read
 * out of the diff, and added-lines.js refuses the whole diff rather than mask a path it mis-read.
 * A diff that will not run is a ScanError (exit 2): the mask is what decides how much of a file is
 * read, so it may never be skipped silently.
 */
function addedLinesDiff(repo, args, opts) {
  try {
    return S.addedLines.addedLinesByPath(
      S.S.gitText(repo, ['-c', 'core.quotePath=false', 'diff', '-U0', '--no-color', '--no-renames', ...args], opts),
    );
  } catch (error) {
    throw new S.S.ScanError('added-lines-unreadable',
      `the added lines of a parent could not be read (${safeErrorCode(error, 'git-failed')})`);
  }
}

/**
 * Read the source into `{ files, treeDir, bound }`; throws ScanError on an unknown kind.
 *
 * `origin` is the source's origin, resolved by scan() BEFORE anything is read. The added-lines mask
 * needs it: "non-OSS" is a statement about the tools routing, and only a tools source has one.
 */
function readSource({ policy, source, tempRoot, dest, origin = null }) {
  const bound = { repo: null, rev: null, tree: null, policySha: policy.sha256, since: null };
  if (source.since !== undefined) bound.since = source.since;
  // One predicate per source root; `keep` drops the policy's own input files from every kind.
  const excludeInput = policyInputExcluder(policy, source.kind === 'tree' ? source.root : source.repo);
  const keep = (files) => (excludeInput === null ? files : files.filter((file) => !excludeInput(file.path)));
  // The gate and the train mask a path only when it is NOT this destination's business -- a
  // destination source's paths are all its own, so nothing is non-OSS there and nothing is masked.
  // The routing is resolved LAZILY (a hook path never reads routing.json, and a tools tree that
  // carries none fails here rather than in the middle of a file list).
  const isToolsSource = origin === 'tools';
  const indexOpts = source.indexFile === undefined ? {} : { indexFile: source.indexFile };
  let routeOf = null;
  const nonOssPath = (repoPath) => {
    if (!isToolsSource) return false;
    if (routeOf === null) routeOf = routingFor(policy, bound.repo);
    return routeOf(repoPath) !== dest;
  };
  if (source.kind === 'tree') {
    bound.repo = source.root;
    const files = keep(prunGitleaks.walkTree(source.root).map((repoPath) => {
      try {
        return prunGitleaks.readTreeFile(source.root, repoPath);
      } catch (error) {
        return { path: repoPath, mode: '100644', data: null, unreadable: error.code || error.name };
      }
    }));
    bound.tree = computeTreeHash(files.filter((file) => file.data !== null));
    // Review fix: gitleaks is pointed at a MATERIALIZED copy of the walked file
    // set, never at the raw root. A tree source is where `.git` can be present, and gitleaks' `dir`
    // mode reports files under it (measured, see EXCLUDED_DIR_NAMES); the copy makes the engine's
    // file set identical to the custom checks' file set by construction, instead of relying on
    // gitleaks' own skipping. Nothing about the tree is lost: `bound.tree` is computed from the same
    // `files` (below and above), and only the bytes of the files the walk found are written out.
    return { files, treeDir: materializeFiles(files, fs.mkdtempSync(path.join(tempRoot, 'tree-'))), bound };
  }
  if (source.kind === 'tracked') {
    // The repository's TRACKED set, read from its INDEX (`trackedEntries`): what the repository
    // CONTAINS, independent of whatever the operator's dirty worktree happens to hold. `--tree DIR`
    // is the explicit path argument a caller uses for anything else (an export copy, a scratch tree,
    // a directory that is not a checkout). No added-lines mask: a whole-tree read is never narrowed
    // (only the gate/train deltas are), exactly like `--tree`.
    bound.repo = source.repo;
    const files = keep(trackedEntries(source.repo));
    bound.tree = computeTreeHash(files.filter((file) => file.data !== null));
    return { files, treeDir: materializeFiles(files, fs.mkdtempSync(path.join(tempRoot, 'tracked-'))), bound };
  }
  if (source.kind === 'staged') {
    bound.repo = source.repo;
    bound.rev = 'staged';
    // A staged source is the ONE kind that may name an alternate index (source.indexFile, set by
    // cli.js from the caller's GIT_INDEX_FILE). Every other kind reads objects, never the index.
    // The caller's base -- the merge/train side this commit's delta is measured from --
    // is resolved ONCE here, to a commit, and recorded on the report's `bound`. An unresolvable base
    // is a ScanError (exit 2, unmeasured), never a silent fall-back to the whole staged index and
    // never a clean zero-file run. The base changes ONLY the file SELECTION: the policy was already
    // loaded by the caller (from its own tools root, never from the base) and every selected
    // `:<path>` blob's bytes still come from the caller's exact index.
    let changedFrom;
    if (source.changedFrom !== undefined) {
      try {
        changedFrom = S.S.revParse(source.repo, source.changedFrom);
      } catch {
        throw new S.S.ScanError('changed-base',
          '--changed-from names a base this repository cannot resolve -- unmeasured, never a partial scan');
      }
      bound.changedFrom = changedFrom;
    }
    const files = keep(stagedEntries(source.repo, { indexFile: source.indexFile, changedFrom }));
    bound.tree = computeTreeHash(files.filter((file) => file.data !== null));
    // A commit is judged by the lines it ADDS, against every parent it has -- HEAD and, in
    // a merge, each MERGE_HEAD. A whole-blob read is what reported the two sides' own pre-existing
    // personal-path PII as a leak of the merge commit that resolved them. `bound.tree` above is
    // computed from the UNMASKED bytes (it is what a caller's binding expectation compares).
    const parents = S.addedLines.stagedParents(source.repo, indexOpts);
    const masked = maskSourceFiles(files, {
      diffs: parents.map((parent) => addedLinesDiff(source.repo, ['--cached', parent], indexOpts)),
      shouldMask: () => true,
    });
    return { files: masked, treeDir: materializeFiles(masked, fs.mkdtempSync(path.join(tempRoot, 'staged-'))), bound };
  }
  if (source.kind === 'working-tree') {
    // The commit gate's own source: the delta the commit would create, at its current bytes.
    bound.repo = source.repo;
    bound.rev = 'working-tree';
    const files = keep(workingTreeEntries(source.repo));
    bound.tree = computeTreeHash(files.filter((file) => file.data !== null));
    // The gate keeps its OSS boundary WHOLE -- an OSS file is read in full, so a pre-existing
    // PII line in one is still reported. Only a non-OSS path is narrowed to its added lines,
    // and an UNTRACKED path is never masked at all: it is not in `diff HEAD` and every line of it is
    // new. A tree with no HEAD has no parent to compare against and is not masked either.
    const head = S.addedLines.headCommit(source.repo);
    const untracked = head === null ? new Set() : new Set(untrackedPaths(source.repo));
    const masked = maskSourceFiles(files, {
      diffs: head === null ? [] : [addedLinesDiff(source.repo, [head], {})],
      shouldMask: (repoPath) => !untracked.has(repoPath) && nonOssPath(repoPath),
    });
    return { files: masked, treeDir: materializeFiles(masked, fs.mkdtempSync(path.join(tempRoot, 'working-tree-'))), bound };
  }
  if (source.kind === 'git') {
    bound.repo = source.repo;
    bound.rev = source.rev;
    bound.tree = S.S.gitText(source.repo, ['rev-parse', `${source.rev}^{tree}`]).trim();
    const entries = source.changedFrom === undefined
      ? S.S.treeEntries(source.repo, source.rev)
      : changedEntries(source.repo, source.changedFrom, source.rev);
    if (source.changedFrom !== undefined) bound.changedFrom = source.changedFrom;
    const files = keep(prunGitleaks.readBlobs(source.repo, entries));
    // The train's source is `--rev X --changed-from B`, whose one parent is B. Only a
    // non-OSS path is narrowed; an OSS path of the destination is read in full, exactly as
    // the gate reads it. A plain `--rev`/`--history`/`--tree` is a scan of already-published content
    // and is NEVER masked.
    const masked = source.changedFrom === undefined ? files : maskSourceFiles(files, {
      diffs: [addedLinesDiff(source.repo, [source.changedFrom, source.rev], {})],
      shouldMask: nonOssPath,
    });
    return { files: masked, treeDir: materializeFiles(masked, fs.mkdtempSync(path.join(tempRoot, 'rev-'))), bound };
  }
  if (source.kind === 'history') {
    bound.repo = source.repo;
    bound.rev = source.ref;
    bound.tree = S.S.gitText(source.repo, ['rev-parse', `${source.ref}^{tree}`]).trim();
    const history = historyObjects(source.repo, source.ref);
    const oids = [...history.byOid.keys()];
    const blobs = prunGitleaks.readBlobs(source.repo, oids.map((oid) => ({ path: oid, mode: '100644', oid })));
    const files = keep(blobs.map((blob) => {
      const seen = history.byOid.get(blob.oid);
      const display = history.tipPaths.get(blob.oid) || seen.path;
      return {
        path: display,
        // Two versions of one path are two blobs, so the DISPLAY path is not unique here: the
        // on-disk name is `<oid>/<display path>`, unique per blob, and materializeFiles writes it.
        // `path` stays what every report, waiver and routing decision names.
        diskPath: `${blob.oid}/${display}`,
        oid: blob.oid,
        mode: '100644',
        data: blob.data,
        firstCommit: seen.firstCommit,
        lastCommit: seen.lastCommit,
        inTip: history.tipPaths.has(blob.oid),
      };
    }));
    // A history scan may never walk fewer files than it read blobs. A collision on the
    // on-disk name (or a blob dropped between the read and the file list) would silently scan one
    // version per path while `scanned` counted every blob -- a ScanError (unmeasured), never a
    // quiet undercount.
    const readable = files.filter((file) => file.data !== null);
    const distinctIds = new Set(readable.map((file) => file.oid));
    const distinctDiskPaths = new Set(readable.map((file) => file.diskPath));
    if (readable.length !== distinctIds.size || readable.length !== distinctDiskPaths.size) {
      throw new S.S.ScanError('history-materialize-mismatch',
        `a history source read ${readable.length} blobs at ${distinctIds.size} ids but would materialize ${distinctDiskPaths.size} files`);
    }
    return { files, treeDir: materializeFiles(files, fs.mkdtempSync(path.join(tempRoot, 'history-'))), bound };
  }
  throw new S.S.ScanError('source-kind', `unknown source kind ${source.kind}`);
}

/**
 * The main gitleaks pass: one `dir` run over the materialized tree. Findings are routed to their own
 * check by rule id -- `term:*` to terms, `name:*` to names, everything else (gitleaks' default
 * ruleset included) to secrets -- and a term or name finding on a path routed elsewhere is dropped
 * (That path's content is not this destination's business).
 */
function runMainPass({ policy, check, gitleaks, config, files, treeDir, route, isToolsSource, dest, pathOf, metaFor }) {
  const result = prunGitleaks.runGitleaks(gitleaks.file, S.gitleaksBinary.gitleaksArgs('dir', '.', config.path, gitleaks.maxArchiveDepth), { cwd: treeDir });
  if (result.error) {
    for (const id of S.S.GITLEAKS_DEPENDENT) if (check(id)) check(id).unmeasured(result.error);
    return null;
  }
  for (const raw of result.findings) {
    // What gitleaks names is the ON-DISK path it walked (`diskPath`); `pathOf` maps it back to the
    // display path, and `metaFor` reads the metadata of THAT blob -- never another version's.
    const reported = String(raw.File === undefined || raw.File === null ? '' : raw.File);
    const finding = prunGitleaks.adaptFinding(raw, { policy, ruleIds: config.ruleIds, pathOf });
    const target = check(finding.check);
    if (!target) continue;
    // On a tools source a term, name or PII finding counts only on a path routed to `dest`
    // (`pii` rides the same branch: it is a statement about the destination, unlike `secrets`, which
    // is a credential and is dropped nowhere).
    if (isToolsSource && !appliesToPath(finding.check, route(finding.path), dest, isToolsSource)) continue;
    // A history scan annotates a finding with the commit that introduced the blob it names.
    target.add({ ...finding, ...(metaFor(reported) || {}) });
  }
  return countScannedFiles(files);
}

/**
 * A binary's printable strings still reach gitleaks, so a term inside a binary is a `binaries`
 * finding. The strings are written under their own name plus `.strings` (gitleaks skips a `.png` by
 * extension, and would otherwise never look inside), and the config for this pass carries no
 * path-only rule -- the temp file names it writes are the engine's, not the tree's.
 */
function runStringsPass({ policy, check, config, gitleaks, files, tempRoot, pathOf, metaFor }) {
  const binaries = files.filter((file) => file.data !== null && S.S.isBinaryFile(file.path, file.data));
  if (binaries.length === 0) return;
  const dir = materializeFiles(binaries.map((file) => ({
    // `.strings` is appended to the ON-DISK name: two versions of one binary path must not share a
    // strings file either.
    path: `${file.diskPath === undefined ? file.path : file.diskPath}.strings`,
    mode: '100644',
    data: Buffer.from(S.gitleaksBinary.printableRuns(file.data).join('\n'), 'utf8'),
  })), fs.mkdtempSync(path.join(tempRoot, 'strings-')));
  const result = prunGitleaks.runGitleaks(gitleaks.file, S.gitleaksBinary.gitleaksArgs('dir', '.', config.stringsPath, gitleaks.maxArchiveDepth), { cwd: dir });
  if (result.error) {
    if (check('binaries')) check('binaries').unmeasured(result.error);
    return;
  }
  // gitleaks' DEFAULT config (pulled in by `[extend] useDefault`) carries a global allowlist that skips
  // .bin/.png/.pdf/.exe/... by path (`DBG skipping file: global allowlist`), so a
  // term or secret inside such a binary is only ever seen here, in its printable strings.
  const target = check('binaries');
  if (!target) return;
  // gitleaks names the strings FILE it walked, so the `.strings` suffix comes off before `pathOf`
  // resolves the display path and `metaFor` the blob's own commits.
  const walked = (reported) => String(reported).replace(/\.strings$/, '');
  const displayOf = (reported) => pathOf(walked(reported));
  for (const raw of result.findings) {
    const onDisk = walked(raw.File === undefined || raw.File === null ? '' : raw.File);
    target.add({
      ...prunGitleaks.adaptFinding(raw, { policy, ruleIds: config.ruleIds, pathOf: displayOf, check: 'binaries' }),
      ...(metaFor(onDisk) || {}),
    });
  }
}

/** The commits check: the identity on every commit in range, and the message itself. */
function runCommitsPass({ policy, source, check, config, gitleaks, tempRoot }) {
  const result = check('commits');
  let commits;
  try {
    commits = commitRecords(source.repo, source.kind === 'git' ? { since: source.since, rev: source.rev } : { ref: source.ref });
  } catch (error) {
    result.unmeasured(`the commit range could not be read (${error.code || error.name})`);
    return;
  }
  result.scanned = commits.length;
  const identity = policy.commitIdentity;
  // Reads the identity from the policy. A GENERIC policy (guard b: a tree with no routing.json)
  // declares none, and an identity is not something an engine may invent, so the check reports
  // itself unmeasured -- never "every commit is foreign" and never clean.
  if (!identity || typeof identity.name !== 'string' || typeof identity.email !== 'string') {
    result.unmeasured('the policy declares no commit identity (a generic policy cannot judge)');
    return;
  }
  const dir = fs.mkdtempSync(path.join(tempRoot, 'messages-'));
  for (const [index, commit] of commits.entries()) {
    for (const [role, who] of [['author', commit.author], ['committer', commit.committer]]) {
      if (who.name === identity.name && who.email === identity.email) continue;
      result.add({
        check: 'commits',
        rule: 'commit-identity',
        path: commit.sha,
        line: 1,
        valueSha256: S.S.sha256(`${role}:${who.name} <${who.email}>`),
        severity: 'error',
      });
    }
    // The message and its trailers go through gitleaks on a temp file -- gitleaks' git
    // mode is file-scoped, so the message half of this rule is custom code that calls the engine.
    const file = `message-${index}.txt`;
    fs.writeFileSync(path.join(dir, file), commit.message);
    const scanned = prunGitleaks.runGitleaks(gitleaks.file, S.gitleaksBinary.gitleaksArgs('dir', file, config.stringsPath, gitleaks.maxArchiveDepth), { cwd: dir });
    if (scanned.error) {
      result.unmeasured(scanned.error);
      return;
    }
    for (const raw of scanned.findings) {
      const adapted = prunGitleaks.adaptFinding(raw, { policy, ruleIds: config.ruleIds, pathOf: () => commit.sha, check: 'terms' });
      result.add({ ...adapted, path: commit.sha, line: 0 });
    }
  }
}

/** One file, every custom check that applies to it. */
function scanFile({ policy, file, dest, check, privateIndex, hashedIndex, corpus, route, isToolsSource }) {
  const destOfPath = isToolsSource ? route(file.path) : dest;
  const applies = (id) => check(id) !== undefined && appliesToPath(id, destOfPath, dest, isToolsSource);
  if (file.data === null) {
    // A blob that cannot be read, and a gitlink (a submodule pointer is content this
    // scan cannot see), make every check that would have read it unmeasured.
    const reason = file.mode === GITLINK_MODE ? `unexpected gitlink at ${file.path}`
      : `a blob could not be read (${file.unreadable || 'unknown'})`;
    for (const id of S.S.CHECK_IDS) if (applies(id)) check(id).unmeasured(reason);
    return;
  }
  const meta = file.firstCommit
    ? { firstCommit: file.firstCommit, lastCommit: file.lastCommit, inTip: file.inTip }
    : {};
  if (applies('paths')) {
    const result = check('paths');
    result.scanned += 1;
    if (destOfPath === null) {
      result.add({
        check: 'paths', rule: 'unmapped-path', path: file.path, line: 0,
        valueSha256: S.S.sha256(file.path), severity: 'error',
      });
    }
  }
  if (applies('binaries')) {
    const result = check('binaries');
    result.scanned += 1;
    const digest = S.S.sha256(file.data);
    if (S.S.isBinaryFile(file.path, file.data) && !policy.binaryAllow.some((entry) => entry.sha256 === digest)) {
      result.add({
        check: 'binaries', rule: 'binary-unlisted', path: file.path, line: 1,
        valueSha256: digest, severity: 'error', ...meta,
      });
    }
  }
  if (applies('private-content')) {
    const result = check('private-content');
    result.scanned += 1;
    if (!privateIndex) {
      result.unmeasured('no private index was supplied');
    } else {
      const raw = S.S.sha256(file.data);
      if (privateIndex.raw.has(raw) || privateIndex.transformed.has(raw)) {
        result.add({
          check: 'private-content', rule: 'private-content', path: file.path, line: 1,
          valueSha256: raw, severity: 'error', ...meta,
        });
      }
    }
  }
  // The committed hashed-term list. It matches TEXT only: a binary's bytes are not a phrase a
  // separator split produced, and decoding them as UTF-8 would only invent tokens. The digest map is
  // loaded once per scan (scan()); a null one means the list could not be read, and scan() has already
  // marked the check unmeasured -- never a silent pass.
  if (applies('hashed-terms') && hashedIndex !== null && hashedIndex !== undefined) {
    const result = check('hashed-terms');
    result.scanned += 1;
    if (S.S.isText(file.data)) {
      for (const finding of hashedTerms.scanText(file.data.toString('utf8'), hashedIndex)) {
        result.add({
          check: 'hashed-terms', rule: finding.rule, path: file.path, line: finding.line,
          termId: finding.termId, class: finding.class,
          valueSha256: finding.valueSha256, valueSha8: finding.valueSha8,
          severity: 'error', ...meta,
        });
      }
    }
  }
  // The `shape` check: structural rules over the TEXT's shape (see tools/privacy/shape-rules.js). It
  // matches text only -- a binary is not a sentence. A block-tier hit is an ordinary finding; a
  // rank-tier hit is advisory, goes on result.rank, and finalize() copies it into the report without
  // ever moving a verdict. A rule that could not run leaves the check unmeasured, never clean.
  if (applies('shape') && !check('shape').error) {
    const result = check('shape');
    result.scanned += 1;
    if (S.S.isText(file.data)) {
      try {
        for (const hit of shapeRules.scanText(file.data.toString('utf8'), { path: file.path })) {
          const rule = `${shapeRules.CHECK_ID}:${hit.rule}`;
          if (hit.tier === 'block') {
            result.add({
              check: 'shape', rule, path: file.path, line: hit.line,
              valueSha256: S.S.sha256(`${file.path}\u0000${hit.line}\u0000${hit.rule}`), severity: 'error', ...meta,
            });
          } else {
            result.rank.push({
              check: 'shape', rule, path: S.gitleaksBinary.redactLocation(policy, file.path),
              pathSha256: S.S.sha256(file.path), line: hit.line, tier: hit.tier,
              ...(hit.score === undefined ? {} : { score: hit.score }),
            });
          }
        }
      } catch (error) {
        result.unmeasured((error && error.message) || 'the shape rules could not run');
      }
    }
  }
  // The private-corpus fingerprint check (see tools/privacy/corpus-fp.js). `corpus` is the
  // loaded corpus -- `null` when none is present on this machine, which is the normal state and makes
  // the check a no-op (mirroring the hashed-term check's absent private list). A corpus that is present
  // but malformed is caught in scan() and never reaches here as a silent pass. Text only: a binary's
  // bytes are not a token run. A block-tier hit is an ordinary finding; a rank-tier hit is advisory and
  // travels on result.rank (finalize() copies it into the report without moving a verdict).
  if (applies(corpusFp.CHECK_ID) && corpus !== null && corpus !== undefined) {
    const result = check(corpusFp.CHECK_ID);
    result.scanned += 1;
    if (S.S.isText(file.data)) {
      try {
        for (const hit of corpusFp.scanText(file.data.toString('utf8'), corpus)) {
          const rule = `${corpusFp.CHECK_ID}:${hit.rule}`;
          if (hit.tier === 'block') {
            result.add({
              check: corpusFp.CHECK_ID, rule, path: file.path, line: hit.line,
              valueSha256: S.S.sha256(`${file.path}\u0000${hit.line}\u0000${hit.rule}`), severity: 'error', ...meta,
            });
          } else {
            result.rank.push({
              check: corpusFp.CHECK_ID, rule, path: S.gitleaksBinary.redactLocation(policy, file.path),
              pathSha256: S.S.sha256(file.path), line: hit.line, tier: hit.tier,
              ...(hit.run === undefined ? {} : { run: hit.run }),
            });
          }
        }
      } catch (error) {
        result.unmeasured((error && error.message) || 'the corpus fingerprints could not be read');
      }
    }
  }
}

/**
 * The report is bound to {repo, rev, tree, policySha, gitleaksVersion}; a caller that has an
 * expectation compares it with this and treats a difference as unmeasured, never as a pass.
 */
function bindingProblems(report, expected = {}) {
  const bound = (report && report.bound) || {};
  const problems = [];
  for (const field of ['repo', 'rev', 'tree', 'policySha', 'gitleaksVersion']) {
    if (expected[field] === undefined) continue;
    if (bound[field] !== expected[field]) {
      problems.push(`bound.${field} is ${bound[field] === null || bound[field] === undefined ? 'absent' : 'not the expected value'}`);
    }
  }
  return problems;
}

/**
 * Review fix: one value at one location is ONE finding, whatever matched it.
 * gitleaks reports `labelled-secret` AND `url-query-secret` for one `?token=<value>` (the label rule
 * sees `token=`, the query rule sees the `?`), and a report that listed both would need two waivers
 * for one reviewed value. The merge keeps a stable `rule` (the sorted-first rule id) and carries
 * every rule id in `rules`, so `applyWaivers` matches a waiver whose rule is ANY of them, and takes
 * the WORST severity: a review rule merged with an error rule is a leak, never a review.
 */
function mergeDuplicates(findings) {
  const byKey = new Map();
  for (const finding of findings) {
    const key = `${finding.path}\u0000${finding.line}\u0000${finding.valueSha256}`;
    const seen = byKey.get(key);
    if (!seen) {
      byKey.set(key, finding);
      continue;
    }
    const rules = [...new Set([...(seen.rules || [seen.rule]), finding.rule])].sort();
    seen.rules = rules;
    [seen.rule] = rules;
    if (finding.severity !== 'review') seen.severity = 'error';
  }
  return [...byKey.values()];
}

/**
 * A tools path as the DESTINATION spells it: the destination's raw `pathMap` prefix pairs, and the
 * path itself when no pair matches (the reading the export checks use). Only a TOOLS-origin
 * finding is mapped -- a destination-origin path is already a destination path.
 */
function mapDestinationPath(pathMap, repoPath) {
  for (const pair of Array.isArray(pathMap) ? pathMap : []) {
    const from = String(pair[0]);
    if (from === '') continue;
    if (from.endsWith('/') ? repoPath.startsWith(from) : repoPath === from) {
      return `${pair[1]}${repoPath.slice(from.length)}`;
    }
  }
  return repoPath;
}

/**
 * The class a `term:`/`name:` rule id belongs to, read from the policy's OWN terms -- the same
 * lookup adaptFinding does for a finding's primary rule. `null` for anything else (a rule that is
 * not a term rule, or a term this policy does not carry): an unknown rule is never an allowance.
 */
function termClassOfRule(policy, rule) {
  const text = String(rule);
  const separator = text.indexOf(':');
  const kind = separator === -1 ? '' : text.slice(0, separator);
  if (kind !== 'term' && kind !== 'name') return null;
  const term = (policy.terms || []).find((candidate) => candidate.id === text.slice(separator + 1));
  return term === undefined || typeof term.class !== 'string' ? null : term.class;
}

/**
 * The `privacy.destinationAllow` entry that ALLOWS this finding, or null. `policy.destinationAllow`
 * is validated and compiled by policy.js; this is the ONE place the rule is applied.
 *
 * Every clause is load-bearing, and each is a condition on the RUN, not just the policy:
 *   * the finding's check is `terms`, `names` (its term's class has to be listed) or
 *     `private-content` (the entry opts in by naming 'private-content' among its classes);
 *   * the scan is JUDGED AGAINST that destination -- the destination the source's paths belong to
 *     (`dest` for a destination-origin source; `policy.route(path)` for a tools-origin one, where a
 *     path routed elsewhere was already dropped and is never re-admitted here);
 *   * the path matches one of the entry's globs, read with the routing module's own matcher: the
 *     scanned path for a destination-origin source, the path mapped through that destination's
 *     `pathMap` for a tools-origin one (the same source-side path map api/export use);
 *   * nothing else -- secrets, binaries, gitleaks, paths, commits -- is ever touched by this rule,
 *     and an explicit `--consumer` changes none of it (the allowance is policy DATA keyed by
 *     destination, and the consumer only selects a severity overlay).
 */
function destinationAllowEntry(policy, finding, { sourceOrigin, dest } = {}) {
  const allow = policy && policy.destinationAllow;
  if (!allow || !finding) return null;
  // A tools-origin source is judged against the destination its path ROUTES to; a destination-origin
  // source is judged against the destination being scanned. A tools-origin policy with no routing to
  // ask is never guessed at -- there is no destination to allow anything for.
  const destName = sourceOrigin === 'tools'
    ? (typeof policy.route === 'function' ? policy.route(finding.path) : null)
    : dest;
  if (typeof destName !== 'string') return null;
  const entry = allow[destName];
  if (!entry) return null;
  const realPath = String(finding.path === undefined || finding.path === null ? '' : finding.path);
  const subject = sourceOrigin === 'tools' ? mapDestinationPath(entry.pathMap, realPath) : realPath;
  if (!entry.test(subject)) return null;
  if (finding.check === PRIVATE_CONTENT_CHECK) {
    return entry.classes.includes(PRIVATE_CONTENT_CHECK) ? entry : null;
  }
  if (finding.check !== 'terms' && finding.check !== 'names') return null;
  // One value at one location is ONE finding carrying every rule that matched it (mergeDuplicates),
  // so EVERY rule has to be permitted: an owner-class term merged onto the same value is a leak,
  // whatever the company-class rule beside it is allowed to do.
  const ruleIds = Array.isArray(finding.rules) && finding.rules.length ? finding.rules : [finding.rule];
  for (const rule of ruleIds) {
    const cls = termClassOfRule(policy, rule);
    if (cls === null || !entry.classes.includes(cls)) return null;
  }
  return entry;
}

/**
 * Mark a finding the destination allowance covers, the way a waiver marks one (`allowed: true`, with
 * its own reason): reported, never a leak, and never a new severity. A finding a waiver already
 * accounted for keeps the waiver's marking.
 */
function allowByDestination(policy, finding, context) {
  if (finding.allowed === true) return finding;
  const entry = destinationAllowEntry(policy, finding, context);
  if (entry === null) return finding;
  return { ...finding, allowed: true, allowedBy: DESTINATION_CLASS_ALLOW, allowReason: entry.reason };
}

// An A4 section names the entry it was moved verbatim from on its FIRST line (tools/split-section.js
// writes it; the same header the export's checker reads, which cannot be required here -- a
// destination ships the public privacy engine but not the export tooling, so the shape is spelled once more).
// Repo path of the section -> repo path of that entry, for every section in the scanned files;
// waiver.js lets an entry's waiver cover the same value in one of its sections.
const A4_SECTION_HEADER_RE = /^\/\/ @a4-section \S+[^\n]*? -- moved verbatim from (\S+)/;
function a4EntryAliases(files) {
  const aliases = new Map();
  for (const file of files || []) {
    if (!file || typeof file.path !== 'string' || !file.data) continue;
    const head = Buffer.isBuffer(file.data) ? file.data.subarray(0, 512).toString('utf8') : String(file.data).slice(0, 512);
    const match = A4_SECTION_HEADER_RE.exec(head);
    if (!match) continue;
    const entry = path.posix.normalize(path.posix.join(path.posix.dirname(file.path), match[1]));
    if (!entry.startsWith('../') && entry !== file.path) aliases.set(file.path, entry);
  }
  return aliases;
}

function finalize({ policy, results, bound, now, sourceOrigin, dest, aliases = new Map() }) {
  const checks = {};
  // The advisory rank list (the `shape` check's rank tier): it travels in the report for a reader,
  // never as a finding and never as a verdict.
  const rank = [];
  // Guard b: a scan that ran on the GENERIC (policy-less) policy may
  // never read as `clean`. Its per-check states stay tri-state, but the report's own verdict
  // is the fourth value `generic-only`, so a caller -- or a CI gate -- that looks for `clean` sees
  // that no tools policy stood behind the run. unmeasured still wins, and a finding is still a leak.
  let verdict = policy.generic === true ? 'generic-only' : 'clean';
  for (const result of results.values()) {
    const withAliases = mergeDuplicates(result.raw)
      .map((finding) => (aliases.has(finding.path) ? { ...finding, aliasPath: aliases.get(finding.path) } : finding));
    const findings = S.S.applyWaivers(policy, withAliases, { now })
      .map((finding) => allowByDestination(policy, finding, { sourceOrigin, dest }))
      .map((finding) => {
        const record = prunGitleaks.renderFinding(policy, finding);
        // A custom check may carry the eight-hex digest of the matched value (company-gate.js's
        // convention); renderFinding keeps only the fields it knows, so carry it across here.
        if (finding.valueSha8 !== undefined) record.valueSha8 = finding.valueSha8;
        return record;
      });
    const review = findings.filter((finding) => finding.severity === 'review').length;
    const leakCount = findings.filter((finding) => !finding.allowed && finding.severity !== 'review').length;
    const state = result.error ? 'unmeasured' : leakCount > 0 ? 'leak' : 'clean';
    checks[result.id] = { verdict: state, scanned: result.scanned, findings, review };
    if (result.error) checks[result.id].error = result.error;
    if (Array.isArray(result.rank) && result.rank.length > 0) rank.push(...result.rank);
    if (state === 'unmeasured') verdict = 'unmeasured';
    else if (state === 'leak' && verdict !== 'unmeasured') verdict = 'leak';
  }
  const report = { schema: 'privacy-report/1', verdict, bound: S.gitleaksBinary.redactBound(policy, bound), checks };
  if (rank.length > 0) report.rank = rank;
  return report;
}

/**
 * The engine. Reads `source`, runs every applicable check against `policy`, and returns a
 * privacy-report/1. `privateIndex` is required as soon as 'private-content' is requested: without
 * it, that check is unmeasured, never quietly clean.
 */
async function scan({ policy, source, checks, privateIndex, dest = 'oss', env = process.env, now = Date.now(), maxArchiveDepth = 0 } = {}) {
  if (!policy || typeof policy !== 'object') throw new S.S.ScanError('policy-missing', 'scan needs a policy');
  if (!source || typeof source !== 'object') throw new S.S.ScanError('source-missing', 'scan needs a source');
  // The origin decides WHETHER a routing applies, so it is resolved -- and refused -- before anything
  // is read, the tree public policy below included.
  const origin = sourceOrigin(source);
  // A scan of an EXPORTED tree -- `npm run scan:private` scans an export copy with the
  // full policy, and a DESTINATION-origin `--repo/--rev`, `--history` or `--staged` scan asks the same
  // question about the same tree. The tools policy's waivers are written in TOOLS paths, so they cannot
  // match a path inside the export; the export's own public part carries the same waivers under their
  // DESTINATION paths, and says which policy it came from. A part whose sourcePolicySha is not this
  // policy's is a PolicyError ('public-policy-stale', exit 2); a source with no part adds nothing. A
  // TOOLS-origin source has its own routing.json and never reads a part.
  if (origin === 'dest' && policy.generic !== true) {
    policy = withSourcePublicPolicy(policy, source, { now });
  }
  // A destination-origin source's paths are destination paths: the per-destination consumer map
  // (policy.pathRules) routes TOOLS paths, so it does not apply here.
  if (origin === 'dest' && policy.pathRules) policy = { ...policy, pathRules: undefined };
  const wanted = resolveChecks(checks);
  // Only a TOOLS source is routed; a destination source's paths are already destination
  // paths, so every check applies to every path of it.
  const isToolsSource = origin === 'tools';
  // The `shape` check is ON by default; PRIVACY_SHAPE=0 takes it out of a run that did not name it.
  // A caller that names it explicitly while the switch is off gets an unmeasured check, never a
  // silent pass. The switch is read from the run's own env object, so a test that passes one gets
  // the same answer as a caller's shell.
  const shapeOff = env.PRIVACY_SHAPE === '0';
  const shapeNamed = checks !== undefined && checks !== null
    && (Array.isArray(checks) ? checks : String(checks).split(',')).some((id) => String(id).trim() === shapeRules.CHECK_ID);
  const applicable = wanted.filter((id) => {
    if (id === 'paths') return isToolsSource;
    if (id === 'commits') return source.kind === 'git' || source.kind === 'history';
    if (id === shapeRules.CHECK_ID && shapeOff && !shapeNamed) return false;
    // The index is a statement about the TOOLS repository: buildPrivateIndex({toolsRoot}) reads
    // routing.json to hash the blobs the export routes away, so it is undefined in a tree with no
    // routing.json. Guard b therefore declares private-content INAPPLICABLE on a generic
    // policy, exactly like `paths` on a tree source -- it is not a check that failed to run, and
    // the run is not a pass because of it (its verdict is `generic-only`). The index is enforced at
    // the tools side, which is the only layer that has one.
    if (id === 'private-content' && policy.generic === true) return false;
    return true;
  });
  const results = new Map(applicable.map((id) => [id, new S.S.CheckResult(id)]));
  const check = (id) => results.get(id);
  if (shapeOff && check(shapeRules.CHECK_ID)) {
    check(shapeRules.CHECK_ID).unmeasured('the shape check is switched off by PRIVACY_SHAPE=0');
  }
  // The committed hashed-term list is loaded ONCE. A list that cannot be read makes the check
  // unmeasured -- never a scan that quietly skipped it.
  let hashedIndex = null;
  if (check('hashed-terms')) {
    try {
      hashedIndex = hashedTerms.loadIndex();
    } catch (error) {
      check('hashed-terms').unmeasured((error && error.message) || 'the hashed-term list could not be read');
    }
  }
  // The private-corpus fingerprint file is loaded ONCE too. An ABSENT corpus (either the
  // fingerprint file or its key is missing) is the NORMAL state of a machine that has none: it is a
  // no-op, exactly like the hashed-term check's absent private list (`hashed-terms.js:157-160,172-177`)
  // -- `corpus` stays null and the per-file dispatch is skipped, so a corpus-less tree is never refused.
  // A corpus that is PRESENT but malformed (`corrupt`) or key-mismatched is NOT that: the check is
  // unmeasured, never a silent clean pass.
  let corpus = null;
  if (check(corpusFp.CHECK_ID)) {
    const loaded = corpusFp.load();
    if (loaded.ok) corpus = loaded;
    else if (loaded.reason !== 'absent') {
      check(corpusFp.CHECK_ID).unmeasured(`the corpus could not be read (${loaded.reason})`);
    }
  }

  const gitleaks = { ...S.gitleaksBinary.resolveGitleaks({ env }), maxArchiveDepth };
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'privacy-scan-'));
  let configDir = null;
  try {
    // An empty policy CLASS makes the checks that read it unmeasured -- a tools policy that
    // lost its company/owner/fleet/hosted terms is broken, not permissive. A GENERIC policy (guard b)
    // has no routing classes at all, which is the destination's normal state rather than a defect;
    // its guard is the `generic-only` verdict, not an empty class.
    const emptyClass = policy.generic === true ? null : emptyTermClass(policy);
    for (const id of ['names', 'terms', 'binaries', 'commits']) {
      if (check(id) && emptyClass) check(id).unmeasured(`policy class ${emptyClass} is empty`);
    }
    const { files, treeDir, bound } = readSource({ policy, source, tempRoot, dest, origin });
    bound.gitleaksVersion = gitleaks.version;
    // Fail closed on an EMPTY WHOLE-TREE source (isWholeTreeSource). Marked FIRST: unmeasured keeps
    // the first reason and nothing resets it, so no later pass can clear it and the reason is the same
    // with or without a gitleaks binary; the passes gated on `!error` (strings, commits) are skipped.
    if (isWholeTreeSource(source) && countScannedFiles(files) === 0) {
      for (const result of results.values()) result.unmeasured(EMPTY_SOURCE_REASON);
    }
    // A missing or mis-versioned binary makes the gitleaks-backed checks unmeasured -- and the
    // custom checks (paths, private-content and the binaries HASH half) still run, because
    // they never needed it. Skipping them would report a check that did not run as clean.
    const binaryReady = gitleaks.version === GITLEAKS_VERSION;
    if (!binaryReady) {
      for (const id of S.S.GITLEAKS_DEPENDENT) {
        if (check(id) && !check(id).error) check(id).unmeasured(gitleaks.reason);
      }
    }
    let config = null;
    let stringsDir = null;
    if (binaryReady) {
      const built = S.S.buildGitleaksConfig(policy);
      const materialized = S.S.materializeGitleaksConfig(built.toml);
      configDir = materialized.dir;
      const strings = S.S.materializeGitleaksConfig(S.S.buildGitleaksConfig(policy, { names: false }).toml);
      stringsDir = strings.dir;
      config = { path: materialized.path, stringsPath: strings.path, ruleIds: built.ruleIds };
    }
    try {
      const route = isToolsSource ? routingFor(policy, bound.repo) : () => dest;
      // A history source reports each blob's own first/last commit and whether the tip still
      // carries it. Both lookups are by the path gitleaks NAMES (a history blob's unique `diskPath`),
      // because one display path can hold several versions -- see historyLocator.
      const locate = historyLocator(files);
      const pathOf = (reported) => {
        const hit = locate === null ? null : locate(reported);
        return hit === null ? reported : hit.path;
      };
      const metaFor = (reported) => {
        const hit = locate === null ? null : locate(reported);
        return hit === null ? undefined : hit.meta;
      };
      if (binaryReady) {
        const scanned = runMainPass({
          policy, check, gitleaks, config, files, treeDir, route, isToolsSource, dest, pathOf, metaFor,
        });
        if (scanned !== null) {
          for (const id of ['names', 'terms', 'pii', 'secrets']) if (check(id)) check(id).scanned = scanned;
          if (check('gitleaks')) check('gitleaks').scanned = scanned;
        }
      }
      for (const file of files) scanFile({ policy, file, dest, check, privateIndex, hashedIndex, corpus, route, isToolsSource });
      if (binaryReady && check('binaries') && !check('binaries').error) {
        runStringsPass({ policy, check, config, gitleaks, files, tempRoot, pathOf, metaFor });
      }
      if (check('commits') && !check('commits').error) {
        if (source.kind === 'git' && source.since === undefined) {
          check('commits').unmeasured('a git source without since cannot judge commit identity');
        } else if (binaryReady) {
          runCommitsPass({ policy, source, check, config, gitleaks, tempRoot });
        }
      }
    } finally {
      if (stringsDir) fs.rmSync(stringsDir, { recursive: true, force: true });
    }
    // `sourceOrigin`/`dest` are what the destination allowance is judged against, so they travel
    // with the report: a destination-origin source's paths are destination paths, a tools-origin
    // one's are routed and mapped. A caller that names neither (a message scan) reads no allowance.
    return finalize({ policy, results, bound, now, sourceOrigin: origin, dest, aliases: a4EntryAliases(files) });
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    if (configDir) fs.rmSync(configDir, { recursive: true, force: true });
  }
}
exports.stagedPublicPolicyText = stagedPublicPolicyText;
exports.withSourcePublicPolicy = withSourcePublicPolicy;
exports.stagedEntries = stagedEntries;
exports.changedEntries = changedEntries;
exports.indexModes = indexModes;
exports.trackedEntries = trackedEntries;
exports.safeErrorCode = safeErrorCode;
exports.workingTreeEntries = workingTreeEntries;
exports.commitRecords = commitRecords;
exports.historyObjects = historyObjects;
exports.historyLocator = historyLocator;
exports.gitTreeObject = gitTreeObject;
exports.compareTreeEntries = compareTreeEntries;
exports.computeTreeHash = computeTreeHash;
exports.buildPrivateIndex = buildPrivateIndex;
exports.routingFor = routingFor;
exports.resolveChecks = resolveChecks;
exports.appliesToPath = appliesToPath;
exports.sourceOrigin = sourceOrigin;
exports.emptyTermClass = emptyTermClass;
exports.countScannedFiles = countScannedFiles;
exports.isWholeTreeSource = isWholeTreeSource;
exports.materializeFiles = materializeFiles;
exports.policyInputExcluder = policyInputExcluder;
exports.maskSourceFiles = maskSourceFiles;
exports.untrackedPaths = untrackedPaths;
exports.addedLinesDiff = addedLinesDiff;
exports.readSource = readSource;
exports.runMainPass = runMainPass;
exports.runStringsPass = runStringsPass;
exports.runCommitsPass = runCommitsPass;
exports.scanFile = scanFile;
exports.bindingProblems = bindingProblems;
exports.mergeDuplicates = mergeDuplicates;
exports.a4EntryAliases = a4EntryAliases;
exports.mapDestinationPath = mapDestinationPath;
exports.termClassOfRule = termClassOfRule;
exports.destinationAllowEntry = destinationAllowEntry;
exports.allowByDestination = allowByDestination;
exports.finalize = finalize;
exports.scan = scan;
