'use strict';
const S = require('../state');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const GITLINK_MODE = '160000';





/**
 * Run gitleaks and parse its report, in memory. Guard 4: a spawn failure, a maxBuffer overflow, a
 * signal or any non-zero exit (126 included) is `{ findings: null, error }` -- unmeasured, never
 * clean. Guard 2: the stdout that failed to parse is NEVER echoed, logged or written; the error
 * carries its byte length and digest only.
 */
function runGitleaks(bin, args, { cwd } = {}) {
  let stdout;
  try {
    stdout = cp.execFileSync(bin, args, {
      cwd, encoding: 'utf8', maxBuffer: S.S.MAX_BUFFER, stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const why = error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'its report exceeded the buffer'
      : error.signal ? `it was killed (${error.signal})` : `it exited ${error.status === undefined ? error.code : error.status}`;
    return { findings: null, error: `gitleaks did not complete: ${why}; no report was read` };
  }
  let findings;
  try {
    findings = JSON.parse(stdout);
    if (!Array.isArray(findings)) throw new Error('the report is not an array');
  } catch {
    return {
      findings: null,
      error: `the gitleaks report did not parse (${Buffer.byteLength(stdout)} bytes, sha256 ${S.S.sha256(stdout)})`,
    };
  }
  return { findings, error: null };
}

/**
 * The severity a rule's findings carry: the policy term's own, else the rule map -- the one for the
 * finding's destination when the policy names a consumer per destination (policy.pathRules, a TOOLS
 * scan only), else the policy's global map.
 */
function severityFor(policy, rule, termId, filePath) {
  if (termId !== undefined) {
    const term = (policy.terms || []).find((candidate) => candidate.id === termId);
    if (term) return term.severity === 'review' ? 'review' : 'error';
  }
  const destMap = filePath !== undefined && typeof policy.pathRules === 'function' ? policy.pathRules(filePath) : null;
  const map = destMap || (policy.severity && policy.severity.rules) || {};
  return map[rule] === 'review' ? 'review' : 'error';
}

/**
 * Guard 3: one raw gitleaks report entry -> a Finding, hash-then-drop. The raw object is never
 * kept, so no Finding leaving this adapter carries `Secret` or `Match`. A `name:` rule is PATH-ONLY:
 * its Secret is empty and its Match is the interleaved
 * "file detected: …" string, so the location comes from `File` and the value is the file NAME --
 * never from Match.
 */
function adaptFinding(raw, { policy, ruleIds, pathOf, check: forcedCheck }) {
  const rule = String(raw.RuleID || '');
  const kind = forcedCheck || ruleIds.get(rule) || (rule.startsWith('name:') ? 'names'
    : rule.startsWith('term:') ? 'terms' : 'secrets');
  const filePath = pathOf(String(raw.File === undefined || raw.File === null ? '' : raw.File));
  const isTermRule = rule.startsWith('term:') || rule.startsWith('name:');
  const termId = isTermRule ? rule.slice(rule.indexOf(':') + 1) : undefined;
  // The class is the policy term's own (a term's id is its neutral name, routing terms and
  // reviewTerms alike). A rule the policy does not carry -- a stub report, or a config from another
  // tree -- has no class to name, and the id no longer encodes one (it is a name, not `<class>#<n>`).
  const termClass = termId === undefined ? undefined
    : ((policy.terms || []).find((candidate) => candidate.id === termId) || {}).class;
  const value = rule.startsWith('name:') ? path.basename(filePath)
    : String(raw.Secret === undefined || raw.Secret === null ? '' : raw.Secret);
  return {
    check: kind,
    rule,
    path: filePath,
    line: Number(raw.StartLine) || 0,
    ...(termId === undefined ? {} : { termId, class: termClass }),
    valueSha256: S.S.sha256(value),
    severity: severityFor(policy, rule, termId, filePath),
  };
}

/**
 * A raw finding -> the record a report carries. The display path is redacted when it
 * carries a term span; `pathSha256` is the digest of the REAL path, so a waiver matches
 * on the real path and a redacted display path can never make a waiver match or miss.
 */
function renderFinding(policy, finding) {
  const realPath = String(finding.path);
  const record = {
    id: S.gitleaksBinary.findingId(finding.check, finding.rule, realPath, finding.valueSha256),
    check: finding.check,
    rule: finding.rule,
    path: S.gitleaksBinary.redactLocation(policy, realPath),
    pathSha256: S.S.sha256(realPath),
    line: finding.line,
  };
  if (finding.class) record.class = finding.class;
  if (finding.termId) record.termId = finding.termId;
  record.valueSha256 = finding.valueSha256;
  record.severity = finding.severity === 'review' ? 'review' : 'error';
  record.allowed = finding.allowed === true;
  // A finding two rules matched carries every rule id, so one waiver (whose `rule`
  // is any of them) covers it. A single-rule finding stays byte-for-byte what it was.
  if (Array.isArray(finding.rules) && finding.rules.length > 1) record.rules = [...finding.rules];
  if (finding.allowed) {
    // A WAIVER records the entry that covered it; a destination-class allowance (see
    // allowByDestination) records only its reason, so the two are never confusable and neither
    // brings a field the other's reader does not expect.
    if (finding.waiverEntry !== undefined) {
      record.allowEntry = finding.allowEntry;
      record.waiverEntry = finding.waiverEntry;
    }
    if (finding.allowedBy !== undefined) record.allowedBy = finding.allowedBy;
    if (finding.allowReason !== undefined) record.allowReason = finding.allowReason;
  }
  if (finding.firstCommit) record.firstCommit = finding.firstCommit;
  if (finding.lastCommit) record.lastCommit = finding.lastCommit;
  if (finding.inTip !== undefined) record.inTip = finding.inTip;
  // The blob this finding names, so a reader can tell two versions of one path apart. A git
  // object id is a content digest (like the pathSha256/valueSha256 the record already carries), never
  // a value: a scan's report is bound to a tree a reader can already read.
  if (finding.oid) record.oid = finding.oid;
  return record;
}

/** One open directory of the walk: its root-relative path, its name-sorted entries, the next index. */
function openDir(root, rel) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch (error) {
    throw new S.S.ScanError('tree-unreadable', `cannot read directory ${rel || '.'} (${error.code})`);
  }
  return { rel, entries: entries.sort((a, b) => (a.name < b.name ? -1 : 1)), next: 0 };
}

/**
 * Walk a plain directory: every regular file and symlink, EXCLUDED_DIR_NAMES pruned, in
 * name-sorted depth-first order -- a subdirectory's contents are emitted at the subdirectory's own
 * position, exactly as the per-directory recursion this replaced produced them.
 *
 * The walk is a WORKLIST of one cursor per OPEN directory, never one call frame per entry and never
 * a spread. The recursion it replaced (`out.push(...walkTree(root, repoPath))`) handed a child's
 * ENTIRE subtree to the argument list, so V8 raised `RangeError: Maximum call stack size exceeded`
 * once one subtree held enough entries (a larger `--stack-size` only moves the boundary) -- the
 * failure was the WIDTH of one subtree, not the nesting depth. Nothing here is applied with a spread
 * and the worklist holds
 * one small frame per directory on the current path, so neither a wide tree nor a deep one costs
 * stack. A symlink is a LEAF (`Dirent#isDirectory()` is false for one), so the walk never descends
 * through a link and a symlink cycle cannot run away.
 */
function walkTree(root, rel = '') {
  const out = [];
  const open = [openDir(root, rel)];
  while (open.length > 0) {
    const frame = open[open.length - 1];
    const entry = frame.entries[frame.next];
    frame.next += 1;
    if (entry === undefined) {
      open.pop();
      continue;
    }
    if (S.S.isExcludedDirName(entry.name)) continue;
    const repoPath = frame.rel ? `${frame.rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) open.push(openDir(root, repoPath));
    else out.push(repoPath);
  }
  return out;
}

/** One file of a tree source: its path, its git mode and its bytes. */
function readTreeFile(root, repoPath) {
  const abs = path.join(root, repoPath);
  const stat = fs.lstatSync(abs);
  if (stat.isSymbolicLink()) return { path: repoPath, mode: '120000', data: Buffer.from(fs.readlinkSync(abs), 'utf8') };
  return { path: repoPath, mode: stat.mode & 0o111 ? '100755' : '100644', data: fs.readFileSync(abs) };
}

/**
 * The value-free tag for a `cat-file --batch` failure: an error CODE or NAME, never `error.message`
 * (which names the spec it could not read). A read that cannot happen is a reason to fail
 * closed, never a reason to answer with an empty set.
 */
function blobReadFailure(error) {
  return (error && (error.code || error.name)) || 'unreadable';
}

/** Read the blobs of `entries` ([{path, mode, oid}]) in one cat-file --batch. Null data = gone. */
function readBlobs(repo, entries) {
  const wanted = entries.filter((entry) => entry.mode !== GITLINK_MODE && entry.oid);
  let blobs = null;
  let failure = null;
  try {
    blobs = S.S.catBlobs(repo, wanted.map((entry) => entry.oid));
  } catch (error) {
    failure = blobReadFailure(error);
  }
  // A batch that could not be read leaves EVERY entry unreadable, and an unreadable entry makes
  // its checks unmeasured (scanFile) -- never a dropped path, and never "nothing to scan, clean".
  return entries.map((entry) => {
    if (entry.mode === GITLINK_MODE) return { ...entry, data: null };
    const data = blobs === null ? null : (blobs.get(entry.oid) || null);
    return data === null ? { ...entry, data: null, unreadable: failure || 'missing' } : { ...entry, data };
  });
}

/** The part's text at `rev`, or null when the tree carries none. Reads objects, never a checkout. */
function gitPublicPolicyText(repo, rev) {
  const tree = S.S.lsTree(repo, rev);
  for (const file of S.S.publicPolicyPaths()) {
    const entry = tree.get(file);
    if (!entry || entry.mode === GITLINK_MODE) continue;
    const blob = S.S.catBlobs(repo, [entry.oid]).get(entry.oid);
    if (blob === undefined) {
      // The tree named it and the object store did not answer with it -- unmeasured, never a
      // silent "no part" (the message names no content, only the revision).
      throw new S.S.ScanError('public-policy-unreadable', `the public policy part ${file} at ${rev} could not be read`);
    }
    return { text: blob.toString('utf8'), label: file };
  }
  return null;
}
exports.runGitleaks = runGitleaks;
exports.severityFor = severityFor;
exports.adaptFinding = adaptFinding;
exports.renderFinding = renderFinding;
exports.walkTree = walkTree;
exports.readTreeFile = readTreeFile;
exports.blobReadFailure = blobReadFailure;
exports.readBlobs = readBlobs;
exports.gitPublicPolicyText = gitPublicPolicyText;
