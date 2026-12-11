'use strict';
const S = require('../state');
const gitleaksBinary = require('../parts/01-gitleaks-binary');
const prunGitleaks = require('../parts/02-run-gitleaks');
const pscanMessage = require('../parts/03-scan-message');
const crypto = require('node:crypto');
const GITLEAKS_VERSION = '8.30.1';
const REDACT_OPEN = '\u00ab';
const REDACT_CLOSE = '\u00bb';



// tools/privacy/scan.js — OSS leak prevention.
//
// The adapter. gitleaks 8.30.1 is the ONLY thing that matches content; this module generates the
// config, runs the pinned binary, turns its JSON report into value-free Findings, applies the waiver
// file, and produces the tri-state verdict. The custom content walker and every JS
// term/secret matcher (tools/privacy/match.js is gone, tools/privacy/rules.js keeps only the TOML
// templates for shapes gitleaks' own ruleset does not carry).
//
// What stays custom, because no fetched tool does it (the custom remainder):
//   paths            route() classifies every blob; an unmapped path is a leak
//   binaries         the Scorecard heuristic (non-text in the first 1024 bytes, or a known binary
//                    extension) plus the sha256 allow-by-hash; printable strings still reach gitleaks
//   private-content  fingerprints of the routed-away bytes
//   commits          identity, message and trailers (the message goes through gitleaks)
//   gitleaks         the pin itself, so its own absence is a verdict and not a silent pass
//
// Three invariants this module keeps:
//   * TRI-STATE. A check that could not run — an exception, an unreadable blob, an unexpected
//     gitlink, an empty policy class, a missing or mis-versioned gitleaks, a report that will not
//     parse, a non-zero exit (126 included) — is 'unmeasured', which fails exactly like a leak.
//     Nothing converts unmeasured into clean, and no flag turns a check off.
//   * ONE INTERNAL CALL. gitleaksArgs() is the argv every invocation
//     uses: NO --redact (the adapter needs the raw Secret to compute valueSha256) and
//     `--report-path -` (the JSON report goes to stdout and is captured in memory by execFile, so
//     gitleaks writes no file at all). The report is hashed and dropped: no Finding carries Secret
//     or Match, and a parse failure reports the byte length and digest only. Every human-facing
//     invocation (cli run --gitleaks-only) passes --redact.
//   * NO VALUE IN A REPORT. A finding carries its id, check, rule, redacted path, pathSha256,
//     line, class/termId, valueSha256, severity and the waiver verdict. redactLocation() is kept
//     as is.






{ const __split_t = require('../../gitleaks-config'); S.buildGitleaksConfig = __split_t.buildGitleaksConfig; S.materializeGitleaksConfig = __split_t.materializeGitleaksConfig; }
{ const __split_t = require('../../waiver'); S.applyWaivers = __split_t.applyWaivers; }
// The EXPORTED public policy part -- what a DESTINATION-origin scan adds, and what generic
// mode reads (through policy.js). See tools/privacy/public-policy.js.
{ const __split_t = require('../../public-policy'); S.withTreePublicPolicy = __split_t.withTreePublicPolicy; S.parsePublicPolicy = __split_t.parsePublicPolicy; S.applyPublicPolicy = __split_t.applyPublicPolicy; S.PUBLIC_POLICY_DIRS = __split_t.PUBLIC_POLICY_DIRS; }
// The engine's own matcher: redaction only, never a verdict.
{ const __split_t = require('../../match'); S.matchTerms = __split_t.matchTerms; S.coreSpan = __split_t.coreSpan; }

// tools/privacy/** routes OSS, so it ships to the destination, where
// the export tooling does not exist at all. The GIT PLUMBING therefore lives beside this file
// (./git-plumbing.js, also routed `oss`) and is required plainly: `--staged` is the mode a
// destination tree commits through, and a commit hook whose engine cannot read the index has no
// business degrading to an empty answer. The two modules that remain TOOLS-side -- the routing
// compiler and the export transform -- are required OPTIONALLY and FAIL CLOSED with a ScanError
// (exit 2, unmeasured) instead: a destination has no routing.json to compile and no private-content
// index to build, so neither is ever reached there.
{ const __split_t = require('../../git-plumbing'); S.gitText = __split_t.gitText; S.revParse = __split_t.revParse; S.lsTree = __split_t.lsTree; S.catBlobs = __split_t.catBlobs; }
S.routingModule = null;
try {
  // export: optional (tools/export/** stays in tools; a destination tree has no routing.json)
  S.routingModule = require('../../../export/lib/routing');
} catch { S.routingModule = null; }
S.transformModule = null;
try {
  // export: optional (tools/export/** stays in tools; only the private-content index needs it)
  S.transformModule = require('../../../export/lib/transform');
} catch { S.transformModule = null; }

// `pii` is a check of its own. It carries every structural rule whose `kind` is `pii`
// (home paths, e-mails, private addresses, mDNS hostnames) -- the class that is scoped to OSS paths.
// Before the split those findings reported as `secrets`, so a caller could not ask for credentials
// without also getting unpublished-path PII.
S.CHECK_IDS = Object.freeze([
  'paths', 'names', 'terms', 'pii', 'secrets', 'binaries', 'private-content', 'commits', 'gitleaks',
]);
/** The only gitleaks version accepted; anything else is unmeasured, never "close enough". */

/** The binary is resolved from the user-level cache ONLY -- no PATH fallback, no download. */
S.GITLEAKS_CACHE_SEGMENTS = ['ctm-memda', 'tools', 'gitleaks', GITLEAKS_VERSION, 'gitleaks'];
/** The checks that cannot run without the pinned binary (their content matching lives in gitleaks). */
S.GITLEAKS_DEPENDENT = Object.freeze(['names', 'terms', 'pii', 'secrets', 'binaries', 'commits', 'gitleaks']);
/** Text is a blob with no NUL byte in its first 1024 bytes (Scorecard's binaryTestLen). */

/** A binary's printable-string runs count from six characters up. */

/** The strings pass writes one text file per binary; nothing may grow past this (guard 4). */
S.MAX_BUFFER = 512 * 1024 * 1024;



/** A source or argument this module refuses to scan at all (not a check that went unmeasured). */
S.ScanError = class ScanError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ScanError';
    this.code = code;
  }
};;

S.sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
S.sha1 = (buf) => crypto.createHash('sha1').update(buf).digest('hex');

// The text/binary classifier lives in ./binary: non-text in the first 1024 bytes OR a
// Scorecard binary extension (a strict superset of the earlier local list, so nothing binary became text).
{ const __split_t = require('../../binary'); S.isText = __split_t.isText; S.isBinaryFile = __split_t.isBinaryFile; }

/** The marker a redacted span becomes -- `docs/«term:company-4»-notes.md`. */


S.marker = (label) => `${REDACT_OPEN}${label}${REDACT_CLOSE}`;

S.isNonEmpty = (value) => typeof value === 'string' && value.trim().length > 0;

// ---------------------------------------------------------------------------------------------
// One check's running state
// ---------------------------------------------------------------------------------------------

S.CheckResult = class CheckResult {
  constructor(id) {
    this.id = id;
    this.scanned = 0;
    this.raw = [];
    // Advisory hits that never become findings and never move a verdict (the `shape` check's rank
    // tier). A check carries them only when it has such a rule; they travel in the report's `rank`.
    this.rank = [];
    this.error = null;
  }

  /** A check that could not run. The FIRST reason is kept: it is the one a reader has to fix. */
  unmeasured(message) {
    if (!this.error) this.error = message;
    return this;
  }

  add(finding) {
    this.raw.push(finding);
    return finding;
  }
};

// ---------------------------------------------------------------------------------------------
// Git and filesystem sources
// ---------------------------------------------------------------------------------------------

/**
 * The directory names the engine never reads. `.git` holds no content of the tree -- its object
 * store is compressed history, and (review fix) a `--tree` scan of a checkout
 * must not walk it: a tools repo's `.git` can be many gigabytes, and gitleaks' `dir` mode
 * DOES report files under `.git` (a planted token in `.git/planted.txt` is reported, so its own
 * directory skipping cannot be relied on). This list is
 * the ONE exclusion: the tree walk and the temp tree gitleaks is pointed at both come from
 * `readSource`, so no check -- gitleaks' or custom -- can see a path under one of these names.
 */
S.EXCLUDED_DIR_NAMES = new Set(['.git', 'node_modules']);
S.isExcludedDirName = (name) => S.EXCLUDED_DIR_NAMES.has(name);

S.treeEntries = (repo, rev) => [...S.lsTree(repo, rev)].map(([p, v]) => ({ path: p, mode: v.mode, oid: v.oid }));

// ---------------------------------------------------------------------------------------------
// The public policy part of a DESTINATION-origin source, read through the source's own plumbing
// ---------------------------------------------------------------------------------------------
//
// A destination tree carries the PUBLIC part of the tools policy next to the engine
// (`tools/privacy/public-policy.json`, see ./public-policy.js) and every DESTINATION-origin source is
// judged by it: a `--tree` scan reads the file, a `--repo/--rev` or `--history` scan reads the blob
// at that revision, a `--staged` scan reads the index blob. All three hand the same text to the same
// validator and the same rule -- absent part: unchanged; malformed: PolicyError; written for another
// policy: `public-policy-stale`. A TOOLS-origin source never reads one (its own routing.json is the
// policy), and generic mode reads it through policy.js instead (loadGenericPolicy).

/** The part's candidate tree paths, in the spelling the running engine knows (`tools/privacy` here). */
S.publicPolicyPaths = () => S.PUBLIC_POLICY_DIRS.map((dir) => `${dir}/public-policy.json`);

// ---------------------------------------------------------------------------------------------
// The private-content index
// ---------------------------------------------------------------------------------------------

/** The git blob id of `buf`: the same 20 bytes `git hash-object` writes, computed in-process. */
S.gitBlobSha = (buf) => S.sha1(Buffer.concat([Buffer.from(`blob ${buf.length}\0`, 'utf8'), buf]));

/** The two origins a source can have: the tools repo that carries the routing, or a destination. */
S.SOURCE_ORIGINS = Object.freeze(['tools', 'dest']);

S.__module.exports = {
  a4EntryAliases: prunGitleaks.a4EntryAliases,
  scan: prunGitleaks.scan, scanMessage: pscanMessage.scanMessage, scanMessages: pscanMessage.scanMessages, runGitleaksOnly: pscanMessage.runGitleaksOnly, buildPrivateIndex: prunGitleaks.buildPrivateIndex, buildGitleaksConfig: S.buildGitleaksConfig, materializeGitleaksConfig: S.materializeGitleaksConfig,
  gitleaksArgs: gitleaksBinary.gitleaksArgs,
  runGitleaks: prunGitleaks.runGitleaks, resolveGitleaks: gitleaksBinary.resolveGitleaks, gitleaksBinaryPath: gitleaksBinary.gitleaksBinaryPath, bindingProblems: prunGitleaks.bindingProblems, isText: S.isText, isBinaryFile: S.isBinaryFile, printableRuns: gitleaksBinary.printableRuns,
  computeTreeHash: prunGitleaks.computeTreeHash, redactLocation: gitleaksBinary.redactLocation, CHECK_IDS: S.CHECK_IDS, GITLEAKS_VERSION, ScanError: S.ScanError, gitleaksBinaryCandidates: gitleaksBinary.gitleaksBinaryCandidates,
};