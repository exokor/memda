#!/usr/bin/env node
'use strict';

// Neutral evidence writer for `<project>/tests/.deflake/` logs.
//
// A deflake log is LOCAL, gitignored scratch (`.deflake/**` is never committed; a
// `quarantine.json` cites the settled run by content hash, and a release commit carries the receipt as
// a `Whole-File-Pass-Receipt:` trailer). It is written for a developer's own machine, so it carries
// that machine's identity: the user's home directory, the host name, the login name and whatever
// company term a test happened to print. Neutralizing at the WRITER still keeps a maintainer's own
// logs clean (and the content-addressed copy in the state store carries no identity).
//
// What is neutral (one pass, in this order):
//   1. the repo root      -> `<repo>`     (longest root first, so a nested tmp root cannot win)
//      the temp root      -> `<tmpdir>`
//   2. the canonical `/tmp` root -> `<tmpdir>`   (BOUNDED; see below)
//   3. the home directory and any `/Users/<name>` or `/home/<name>` prefix -> `~`
//   4. the host name, its short form and the `.local` / `.lan` mDNS spellings of it -> `<host>`
//   5. the login name, as a standalone token -> `<user>`
//   6. every policy term -- the tools policy's denyTerms, or (a tree with no policy file)
//      the generic policy's local denylist terms -- judged by the repository's ONE
//      token-boundary rule, tools/privacy/match.js (no copy of the
//      matcher lives outside tools/privacy) -> `<redacted>`
//   7. a key-shaped secret -- the value of `token=` / `secret=` / `key=` (query or assignment), of
//      an `Auth token:` / `API key:` label, or of `Bearer` -> `<redacted-token>` (see
//      SECRET_NAME_RE; a bare digest or git sha is NOT a secret and is left alone)
//
// Rules 1 and 3 are plain string replacement; 4 and 5 are case-insensitive and bounded by
// alphanumerics, so `ctm-HOSTTOKEN-4987` is a host hit while `xlogin` is not a login hit (for login `login`).
//
// Rule 2 exists because rule 1's temp root is only ever THIS machine's: tools/deflake.sh passes
// `${TMPDIR:-/tmp}`, i.e. `/var/folders/<...>/T` on macOS and `/tmp` on Linux. A log that
// spells the POSIX temp root literally would therefore read "neutral" on the machine that wrote it
// and "not neutral" on another OS -- the guard would flip with the OS -- so `/tmp` is a temp root
// on EVERY OS, and it is matched BOUNDED instead of as a literal split. It counts only where it
// STARTS a path: the preceding character must be start-of-text or outside `[A-Za-z0-9._~/-]` and
// the next character must end the path or be outside `[A-Za-z0-9._-]`. So `/private/tmp/x`,
// `/var/tmp/x`, `/srv/ci/work/tmp/x` and `/tmpfoo` are their own paths, not `/tmp` subpaths, and are
// left exactly as they are -- `<tmpdir>` is excluded as a prefix for the same reason (the rule may
// not re-consume its own output). A tmpRoot that IS `/tmp` (`/tmp`, `/tmp/`) skips rule 1's literal
// split for that same reason: a literal split of `/tmp` would rewrite `/private/tmp/...` mid-path.
//
// A third-party scratch directory under the platform temp root (`/private/tmp/ctr7Qq2Xa/...`,
// `/private/tmp/claude-501/...`) is deliberately NOT its own rule, and rule 2 does not reach it
// either: the character before its `/tmp` is `e` (from `private`), so it is a subpath of
// `/private`, not of `/tmp`. That is also what keeps
// packages/ctm/tests-integration/run-test-suite-args.test.js's NEIGHBOR contract intact --
// a fixture root built under os.tmpdir() has a nonmatching neighbor left exactly as it was. It is
// also not needed for identity: such a path carries no home, host or login spelling (the login rule
// already rewrites the flattened `-Users-<name>-` form inside it), it is not a routing.json deny
// term, and packages/installer/scripts/pii-scan.js only ever reads .html/.js/.json/.md/.sh, never a `.log`.
//
// Deterministic and idempotent: `neutralize(sanitize(x)) === sanitize(x)`, because none of
// `<repo>`, `<tmpdir>`, `~`, `<host>`, `<user>`, `<redacted>` or `<redacted-token>` is itself a
// root, a home prefix, a host spelling, a login token, a deny-term hit or a key-shaped secret, and
// rule 2 cannot match the `<tmpdir>` its own output ends a path with. Pass/fail tallies,
// timestamps, test names and the numbers in them are untouched by every rule; only identity strings
// (and named secrets) change.
//
// Four verbs:
//   --in-place <repo-root> <tmp-root> <log>...   what tools/deflake.sh calls once per run
//   --scrub [--check] <dir>...                   one-time neutralization of local evidence logs
//   (--check changes nothing, prints every non-neutral file and exits 1)
//   --check-staged [--repo <root>]               commit-time refusal: every STAGED added/modified
//                                                `.deflake/**` blob must be neutral (see checkStagedNeutral)

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const REPO_TOKEN = '<repo>';
const TMP_TOKEN = '<tmpdir>';
const HOME_TOKEN = '~';
const HOST_TOKEN = '<host>';
const USER_TOKEN = '<user>';
const REDACTED_TOKEN = '<redacted>';
const SECRET_TOKEN = '<redacted-token>';

// Rule 7, the key-shaped secret. A log line that NAMES a secret and then spells its value is a
// credential whatever the value looks like, so the value goes -- the name stays, and the line still
// says what it was. The names are the assignment/query spellings (`token=`, `secret=`, `key=`, and
// their `?token=`/`&key=` URL forms), the prose labels (`Auth token:`, `API key:`) and the
// `Bearer` scheme; each may be followed by a quote.
//
// The value threshold is what keeps this from touching evidence. Only a run of at least 20
// [A-Za-z0-9_-] characters is a secret, and the rule never fires without one of those names in
// front of it -- so a sha256/sha1 digest or a git sha that a tally, a test name or a receipt line
// prints bare is left exactly as it is. A labelled hex value IS a credential-shaped secret, which is
// the case this rule exists for (a `?token=<64 hex>` startup URL and its `Auth token:` echo).
//
// Idempotent: `<redacted-token>` starts with `<`, which is not a value character, so the output of
// the rule can never be its own input.
const SECRET_NAME_RE = /(\b(?:token|secret|key)[ \t]*=[ \t]*|\b(?:auth[ \t]+token|api[ \t]+key)[ \t]*:[ \t]*|\bBearer[ \t]+)(["']?)([A-Za-z0-9_-]{20,})/gi;

function redactKeySecrets(text) {
  // The name and any opening quote stay; only the value is a secret.
  return String(text).replace(SECRET_NAME_RE, (match, name, quote) => `${name}${quote}${SECRET_TOKEN}`);
}

// `/Users/<name>` and `/home/<name>`: any developer's home, not only this machine's, and the same
// shape packages/installer/scripts/pii-scan.js flags. The name class excludes `<`/`>` so an
// already-neutral `/Users/<user>/...` is left exactly as it is.
const HOME_PREFIX_RE = /\/(?:Users|home)\/[A-Za-z0-9._][A-Za-z0-9._-]*/g;
// A file that is not text (a NUL byte in the first 8 KiB) is never rewritten or reported.
const BINARY_PROBE_BYTES = 8192;
const WALK_SKIP = new Set(['.git', 'node_modules']);

// The engine. This module ships to the
// destination, where the identity rules below must keep working even though the policy file does not
// exist there; and the deflake fixture trees copy THIS module alone
// (tests/helpers/deflake-fixture.js, tests-integration/deflake-lifecycle-evidence.test.js), so
// neither the engine nor a policy is guaranteed. Both are therefore required softly:
//
//   * tools/privacy/match.js -- the ONE term matcher. There is no fallback copy here on purpose: a
//     second boundary judge outside tools/privacy is exactly what the single-engine lint forbids;
//   * tools/privacy/policy.js -- loadPolicy, the ONE term source. On a tree with no
//     policy file it builds the GENERIC policy: the structural rules plus the LOCAL
//     gitignored denylist terms, which is exactly what the destination writer must redact.
//
// A tree that has neither (a fixture tree) has no terms at all, and the identity rules 1-5 are
// untouched by that. A caller that HANDED terms to such a tree cannot be served: termSpans throws
// rather than writing a log that still carries the term.
let matchModule = null;
// optional (a deflake fixture tree copies this module alone; tools/privacy/ is not in it)
try { matchModule = require('./privacy/match'); } catch { matchModule = null; }
let policyModule = null;
// optional (a deflake fixture tree copies this module alone; tools/privacy/ is not in it)
try { policyModule = require('./privacy/policy'); } catch { policyModule = null; }

function sanitizeDeflakeOutput(output, repoRoot, tmpRoot) {
  // A tmpRoot that IS the canonical `/tmp` skips the literal split: the bounded rule at the end
  // owns it on every OS.
  const roots = [[repoRoot, REPO_TOKEN], [tmpRoot, TMP_TOKEN]]
    .filter(([root, token]) => typeof root === 'string' && root.length > 0
      && !(token === TMP_TOKEN && isCanonicalTmpRoot(root)))
    .sort((left, right) => right[0].length - left[0].length);
  if (!roots.length) throw new Error('sanitizeDeflakeOutput requires a repo or temp root');
  let sanitized = String(output);
  for (const [root, token] of roots) sanitized = sanitized.split(root).join(token);
  // Rule 2: the canonical `/tmp` root, whatever this machine's tmpRoot is (see tmpRootRuleRe).
  return neutralTmpPrefix(sanitized);
}

function escapeRe(literal) {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Rule 2's bound, in one place. `/tmp` is the canonical temp root only where it STARTS a path:
//   * the character before it is start-of-text or outside [A-Za-z0-9._~/-], so `/private/tmp/x`,
//     `/var/tmp/x` and `/srv/ci/work/tmp/x` are their own absolute paths, not `/tmp` subpaths;
//   * the character after it ends the path or is outside [A-Za-z0-9._-], so `/tmpfoo` is a
//     different name and `/tmp/…`, `/tmp` and `/tmp)` are the root itself;
//   * `<tmpdir>` is excluded as a prefix, so the rule can never re-consume its own output
//     (idempotence: `/tmp/tmp/x` -> `<tmpdir>/tmp/x`, and a second pass changes nothing).
function tmpRootRuleRe() {
  return new RegExp(
    `(?<![A-Za-z0-9._~/-])(?<!${escapeRe(TMP_TOKEN)})\\/tmp(?=\\/|$|[^A-Za-z0-9._-])`,
    'g',
  );
}

/**
 * Rule 2 applied to one string: the form a path under the canonical temp root takes. Exported so a
 * caller that has to PREDICT the writer's output -- the deflake fixture contract in
 * packages/ctm/tests-integration/run-test-suite-args.test.js, whose fixture roots live under
 * os.tmpdir() -- uses the writer's own rule instead of spelling the platform temp root per OS.
 */
function neutralTmpPrefix(str) {
  return String(str).replace(tmpRootRuleRe(), TMP_TOKEN);
}

// `/tmp`, `/tmp/` and any run of trailing slashes on it ARE the canonical root, so rule 1's literal
// split is skipped for them and rule 2 (bounded) owns them instead.
function isCanonicalTmpRoot(root) {
  return typeof root === 'string' && root.replace(/\/+$/, '') === '/tmp';
}

function asList(value) {
  return (Array.isArray(value) ? value : [value])
    .filter((entry) => typeof entry === 'string' && entry.length > 0);
}

// The host spellings of `hostNames`: each name, its short (pre-dot) form, and the `.local`/`.lan`
// mDNS forms of the short form. Longest first, so the short form plus its mDNS suffix is consumed
// before the bare short form would leave a stray suffix behind.
function hostSpellings(hostNames) {
  const byLower = new Map();
  for (const raw of asList(hostNames)) {
    const host = raw.trim();
    if (!host) continue;
    const short = host.split('.')[0];
    const forms = [host, short, `${short}.local`, `${short}.lan`];
    for (const form of forms) if (form && !byLower.has(form.toLowerCase())) byLower.set(form.toLowerCase(), form);
  }
  return [...byLower.values()].sort((left, right) => right.length - left.length || (left < right ? -1 : 1));
}

// A case-insensitive, alphanumeric-bounded literal: `-`, `.`, `/`, `=`, `(`, `:` and a line edge
// are all boundaries, so a machine name followed by its mDNS suffix and `/`, and `owner=login,`, both match.
function boundedRe(literal) {
  return new RegExp(`(?<![A-Za-z0-9])${escapeRe(literal)}(?![A-Za-z0-9])`, 'gi');
}

function compileTermRe(source) {
  // The engine's translation, so a POSIX class in a term means what routing.json says it means.
  return new RegExp(matchModule ? matchModule.posixToJs(source) : source, 'gi');
}

/**
 * The spans of ONE term on ONE line, judged by the engine's matcher. Fail closed: a caller that
 * supplied terms but runs in a tree with no engine gets an error, never a log that kept the term.
 */
function termSpans(line, term) {
  if (!matchModule) {
    throw new Error('tools/privacy/match.js is required to redact deny terms and is not in this tree');
  }
  return matchModule.matchTerms(line, compileTermRe(term.source), { joinCamel: term.joinCamel });
}

function replaceSpans(line, spans, token) {
  let out = '';
  let cursor = 0;
  for (const span of spans) {
    out += line.slice(cursor, span.index) + token;
    cursor = span.index + span.text.length;
  }
  return out + line.slice(cursor);
}

// Terms are judged per LINE, exactly as the isolation check and parity's residue scan judge them
// (routing.json spells one term with `^`/`$` delimiters, which are per-line there too).
function redactTerms(text, terms) {
  const compiled = (Array.isArray(terms) ? terms : [])
    .filter((term) => term && typeof term.re === 'string' && term.re.length > 0)
    .map((term) => ({ source: term.re, joinCamel: term.joinCamel === true }));
  if (!compiled.length) return text;
  return text.split('\n').map((line) => {
    let out = line;
    for (const term of compiled) {
      const spans = termSpans(out, term);
      if (spans.length) out = replaceSpans(out, spans, REDACTED_TOKEN);
    }
    return out;
  }).join('\n');
}

/**
 * The neutral form of one evidence log. PURE: every identity is an option, never read from the
 * environment, so a test can drive it with synthetic identities.
 *
 * options = { repoRoot, tmpRoot, homeDir, homeDirs, hostNames, userNames, terms }
 *   terms: [{ re, joinCamel }] -- routing.json denyTerms entries (POSIX ERE sources).
 */
function neutralizeLog(text, options = {}) {
  const repoRoot = typeof options.repoRoot === 'string' && options.repoRoot ? options.repoRoot : null;
  const tmpRoot = typeof options.tmpRoot === 'string' && options.tmpRoot ? options.tmpRoot : null;

  let out = String(text);
  // 1. The two owned roots, longest first: a temp root nested under the repo root must not be
  //    replaced by a shorter root's token before its own longer root has been consumed. A tmpRoot
  //    that IS the canonical `/tmp` is skipped here and handled by rule 2's bounded match.
  const roots = [[repoRoot, REPO_TOKEN], [tmpRoot, TMP_TOKEN]]
    .filter(([root, token]) => root && !(token === TMP_TOKEN && isCanonicalTmpRoot(root)))
    .sort((left, right) => right[0].length - left[0].length);
  for (const [root, token] of roots) out = out.split(root).join(token);

  // 2. The canonical `/tmp` root, on every OS (see tmpRootRuleRe).
  out = out.replace(tmpRootRuleRe(), TMP_TOKEN);

  // 3. The owner home, then any other developer's home prefix.
  const homes = [...new Set([...asList(options.homeDir), ...asList(options.homeDirs)])]
    .sort((left, right) => right.length - left.length);
  for (const home of homes) out = out.split(home).join(HOME_TOKEN);
  out = out.replace(HOME_PREFIX_RE, HOME_TOKEN);

  // 4. Host spellings, 5. login tokens.
  for (const host of hostSpellings(options.hostNames)) out = out.replace(boundedRe(host), HOST_TOKEN);
  for (const user of asList(options.userNames)) out = out.replace(boundedRe(user), USER_TOKEN);

  // 6. Company / owner / fleet / hosted deny terms.
  out = redactTerms(out, options.terms);

  // 7. A key-shaped secret: whoever is named by the line, its value is not evidence.
  return redactKeySecrets(out);
}

// --- defaults ----------------------------------------------------------------------------------
// The environment-derived half of the options. Kept out of neutralizeLog so the pure function
// stays pure and a test never depends on the machine it runs on.

/**
 * The deny terms, from the engine's ONE policy loader.
 *
 * This module does not parse denyTerms itself; the term source
 * is `loadPolicy` and nothing here reads a policy file directly. Two modes are normal:
 *
 *   * the tools tree: a policy file exists, so the tools policy's denyTerms come back, translated to
 *     JS regex sources by the policy loader (a term's `re` spelling is unchanged for a caller);
 *   * the destination: no policy file, so the GENERIC policy supplies the LOCAL
 *     gitignored denylist terms -- which is what a writer in that tree must redact;
 *   * a deflake fixture tree: neither exists, and there are simply no terms. The identity rules
 *     (1-5, and the key-shaped-secret rule 7) are unconditional, so such a tree is still written
 *     neutral for every identity it carries. That is not a silent pass: there is no term list to
 *     fail closed ON, and a caller that supplies terms itself still gets an error when the matcher
 *     is missing (see termSpans).
 *
 * The term SHAPE stays what this module's own contract documents -- `{ name, kind, re, joinCamel }`
 * -- so neutralizeLog and every existing caller are unchanged; `name`/`kind` are the policy's own
 * neutral id and class (`company#0`, `local#1`), never a value.
 */
function loadDenyTerms(repoRoot) {
  if (typeof repoRoot !== 'string' || !repoRoot || !policyModule) return [];
  let policy;
  try {
    policy = policyModule.loadPolicy({ toolsRoot: repoRoot });
  } catch (error) {
    // PolicyError: this tree has no routing.json and no local denylist, i.e. no policy at all. The
    // identity rules above still apply, so the writer keeps working with no terms.
    if (error instanceof policyModule.PolicyError) return [];
    throw error;
  }
  // A `privacy.reviewTerms` row is severity 'review': the policy lists its hits and never blocks
  // on them (tools/privacy/policy.js reviewTerms), so it is not a deny term and the writer never
  // redacts it. Promoting a term to denyTerms is what makes this writer and the tree guard enforce it.
  return policy.terms
    .filter((term) => term.severity !== 'review')
    .filter((term) => typeof term.value === 'string' && term.value.length > 0)
    .map((term) => ({ name: term.id, kind: term.class, re: term.value, joinCamel: term.joinCamel === true }));
}

// routing.json's literal fleet host names (the fleet machine ids) are host tokens, not
// company text, so they take `<host>`; a patterned fleet term (`192\.0\.2\.\d+`, the RFC 5737
// documentation range) is not literal and stays with the deny-term rule.
function literalHostNames(terms) {
  return (Array.isArray(terms) ? terms : [])
    .filter((term) => term && term.kind === 'fleet' && /^[A-Za-z0-9._-]+$/.test(term.re))
    .map((term) => term.re);
}

function machineIdentities() {
  const identities = { homeDir: null, hostNames: [], userNames: [] };
  identities.homeDir = os.homedir();
  identities.hostNames = [os.hostname()];
  try {
    identities.userNames = [os.userInfo().username];
  } catch { /* expected: a sandbox without a passwd entry has no login name, and the /Users|/home rule still covers the path form */ }
  return identities;
}

function defaultOptions(repoRoot, tmpRoot) {
  const terms = loadDenyTerms(repoRoot);
  const identities = machineIdentities();
  return {
    repoRoot,
    tmpRoot,
    homeDir: identities.homeDir,
    userNames: identities.userNames,
    hostNames: [...identities.hostNames, ...literalHostNames(terms)],
    terms,
  };
}

// --- writing -----------------------------------------------------------------------------------

function isTextBuffer(buffer) {
  const probe = buffer.subarray(0, BINARY_PROBE_BYTES);
  return !probe.includes(0);
}

function writeFileAtomic(source, file, contents, mode) {
  const dir = path.dirname(file);
  const tempDir = source.mkdtempSync(path.join(dir, '.deflake-sanitize-'));
  const tempFile = path.join(tempDir, 'sanitized');
  try {
    const fd = source.openSync(tempFile, 'wx', mode === undefined ? 0o600 : mode);
    try { source.writeFileSync(fd, contents, 'utf8'); } finally { source.closeSync(fd); }
    source.renameSync(tempFile, file);
    source.rmSync(tempDir, { recursive: true, force: true });
    return true;
  } catch (error) {
    try { source.rmSync(tempDir, { recursive: true, force: true }); } catch { /* expected cleanup failure must not replace write error */ }
    throw error;
  }
}

// options.fs is an injection seam (packages/ctm/tests-integration/run-test-suite-args
// .test.js drives the rename fault through it). options.neutralizeOptions carries the identities.
function sanitizeFileInPlace(file, repoRoot, tmpRoot, options = {}) {
  const source = options.fs || fs;
  const original = source.readFileSync(file, 'utf8');
  const sanitized = neutralizeLog(original, options.neutralizeOptions || defaultOptions(repoRoot, tmpRoot));
  if (sanitized === original) return false;
  return writeFileAtomic(source, file, sanitized);
}

// --- the scrub verb ----------------------------------------------------------------------------

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (WALK_SKIP.has(entry.name)) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(abs, out);
    else if (entry.isFile()) out.push(abs);
  }
  return out;
}

/**
 * The `--check` verdict: every file under `dirs` whose bytes are not already neutral.
 * `--check` and the guard test read the same answer from the same function.
 */
function checkNeutral(dirs, options = {}) {
  const neutralizeOptions = options.neutralizeOptions || defaultOptions(options.repoRoot, options.tmpRoot);
  const offenders = [];
  let scanned = 0;
  for (const dir of dirs) {
    for (const file of walkFiles(path.resolve(dir))) {
      const buffer = fs.readFileSync(file);
      if (!isTextBuffer(buffer)) continue;
      scanned += 1;
      const text = buffer.toString('utf8');
      if (neutralizeLog(text, neutralizeOptions) !== text) offenders.push(file);
    }
  }
  return { offenders, scanned };
}

function scrub(dirs, { check = false, repoRoot, tmpRoot } = {}) {
  const neutralizeOptions = defaultOptions(repoRoot, tmpRoot);
  const { offenders, scanned } = checkNeutral(dirs, { neutralizeOptions });
  if (check) return { offenders, scanned, rewrote: 0 };
  let rewrote = 0;
  for (const file of offenders) {
    const source = fs.readFileSync(file, 'utf8');
    writeFileAtomic(fs, file, neutralizeLog(source, neutralizeOptions), fs.statSync(file).mode & 0o777);
    rewrote += 1;
  }
  return { offenders, scanned, rewrote };
}

// --- the staged verb ---------------------------------------------------------------------------
// A `.deflake/**` path is never committed any more (tools/pre-commit-hook.sh REFUSES any
// staged added/modified `.deflake` path outright, and tools/check-private-data.js refuses a tracked
// one), so this verb is now MOOT -- kept only so an older caller or copied hook fixture still resolves
// it. It judges the STAGED BLOB of the commit's index (never the worktree file), so a log scrubbed in
// the worktree but not re-staged is still refused.
//
// A path matches when `.deflake` is a DIRECTORY component: `*/.deflake/*` or `.deflake/*` anywhere.
// A `.deflake`-prefixed sibling (`notes.deflake/x`, `.deflakemanifest.json`) is NOT matched -- the
// same boundary the guard's directory walk has.
const DEFLAKE_PATH_RE = /(?:^|\/)\.deflake\//;

function isDeflakePath(rel) {
  return typeof rel === 'string' && DEFLAKE_PATH_RE.test(rel);
}

// git, against one repo, with the index THAT COMMIT writes. An EMPTY GIT_INDEX_FILE is an EMPTY
// index to git (verified on git 2.43: `GIT_INDEX_FILE= git write-tree` prints the empty tree
// 4b825dc...), so an empty value must vanish rather than be passed -- the same "empty means unset"
// tools/pre-commit-hook.sh applies at its own edges.
function gitEnv(gitIndexFile) {
  const env = { ...process.env };
  if (typeof gitIndexFile === 'string' && gitIndexFile.length > 0) env.GIT_INDEX_FILE = gitIndexFile;
  else delete env.GIT_INDEX_FILE;
  return env;
}

function gitCapture(args, repoRoot, gitIndexFile) {
  return execFileSync('git', ['-C', repoRoot, ...args], {
    env: gitEnv(gitIndexFile),
    maxBuffer: 256 * 1024 * 1024,
  });
}

/** Every STAGED added/modified `.deflake/**` path, in index order (NUL-separated, so a name with a
 * newline cannot be split). */
function stagedDeflakePaths(repoRoot, gitIndexFile) {
  const out = gitCapture(['diff', '--cached', '--name-only', '--diff-filter=AM', '-z'], repoRoot, gitIndexFile);
  return out.toString('utf8').split('\0').filter(isDeflakePath);
}

/** The STAGED blob of one path (`git show :<path>`), never the worktree file. */
function stagedBlob(repoRoot, rel, gitIndexFile) {
  return gitCapture(['show', `:${rel}`], repoRoot, gitIndexFile);
}

/**
 * The `--check-staged` verdict: every STAGED added/modified `.deflake/**` blob whose bytes are not
 * already neutral, judged by the SAME `neutralizeLog` under the SAME `defaultOptions` the `--scrub`
 * verb and the tree guard use. Reads the commit's OWN index (options.gitIndexFile, else
 * GIT_INDEX_FILE, else the default), never the worktree, so a log scrubbed in the working tree but
 * not re-staged is still caught.
 *
 * options = { repoRoot, tmpRoot, gitIndexFile, neutralizeOptions }
 */
function checkStagedNeutral(options = {}) {
  const repoRoot = options.repoRoot || process.cwd();
  const gitIndexFile = options.gitIndexFile !== undefined ? options.gitIndexFile : process.env.GIT_INDEX_FILE;
  const tmpRoot = typeof options.tmpRoot === 'string' && options.tmpRoot ? options.tmpRoot : os.tmpdir();
  const neutralizeOptions = options.neutralizeOptions || defaultOptions(repoRoot, tmpRoot);
  const paths = stagedDeflakePaths(repoRoot, gitIndexFile);
  const offenders = [];
  let scanned = 0;
  for (const rel of paths) {
    const buffer = stagedBlob(repoRoot, rel, gitIndexFile);
    // A non-text blob (a NUL in the first 8 KiB) is never rewritten or reported, exactly as the
    // tree walk skips one.
    if (!isTextBuffer(buffer)) continue;
    scanned += 1;
    const text = buffer.toString('utf8');
    if (neutralizeLog(text, neutralizeOptions) !== text) offenders.push(rel);
  }
  return { offenders, scanned, paths };
}

// The fix command the refusal prints: the one-time scrub the guard's own failure message names, over
// the local evidence roots.
const SCRUB_FIX_COMMAND = 'node tools/deflake-log-sanitize.js --scrub packages/ctm/tests/.deflake tests/.deflake packages/agent/tests/.deflake';

// --- CLI ---------------------------------------------------------------------------------------

const USAGE = [
  'usage: deflake-log-sanitize.js --in-place <repo-root> <tmp-root> <log>...',
  '       deflake-log-sanitize.js --scrub [--check] <dir>...',
  '       deflake-log-sanitize.js --check-staged [--repo <repo-root>]',
].join('\n');

function main(argv = process.argv.slice(2)) {
  if (argv[0] === '--in-place') {
    const [repoRoot, tmpRoot, ...files] = argv.slice(1);
    if (!repoRoot || !tmpRoot || !files.length) throw new Error(USAGE);
    for (const file of files) sanitizeFileInPlace(file, repoRoot, tmpRoot);
    return 0;
  }
  if (argv[0] === '--check-staged') {
    // The repo being committed; defaults to this tree. The index is read from the environment
    // (GIT_INDEX_FILE), which tools/pre-commit-hook.sh sets to THIS commit's index when it is not the
    // default one.
    const repoArg = argv.indexOf('--repo');
    const repoRoot = repoArg >= 0 && argv[repoArg + 1] ? argv[repoArg + 1] : path.resolve(__dirname, '..');
    const result = checkStagedNeutral({ repoRoot, tmpRoot: os.tmpdir() });
    if (result.offenders.length) {
      for (const rel of result.offenders) process.stdout.write(`[deflake-log-sanitize] not neutral: ${rel}\n`);
      process.stdout.write(`[deflake-log-sanitize] ${result.offenders.length} of ${result.scanned} staged .deflake file(s) not neutral\n`);
      process.stdout.write(`[deflake-log-sanitize] fix: ${SCRUB_FIX_COMMAND}\n`);
      process.stdout.write('[deflake-log-sanitize] then: git add the scrubbed files\n');
      return 1;
    }
    if (result.scanned) process.stdout.write(`[deflake-log-sanitize] ${result.scanned} staged .deflake file(s) neutral\n`);
    return 0;
  }
  if (argv[0] === '--scrub') {
    const check = argv.includes('--check');
    const dirs = argv.slice(1).filter((arg) => arg !== '--check');
    if (!dirs.length) throw new Error(USAGE);
    // The same roots the tree guard (tests/deflake-log-neutral.test.js) judges with: without them
    // rule 1 has no temp root, so `--scrub` reported "0 rewritten" on files whose macOS
    // `/var/folders/<...>/T` paths the guard still flags.
    const result = scrub(dirs, { check, repoRoot: path.resolve(__dirname, '..'), tmpRoot: os.tmpdir() });
    if (check) {
      for (const file of result.offenders) process.stdout.write(`[deflake-log-sanitize] not neutral: ${file}\n`);
      process.stdout.write(`[deflake-log-sanitize] ${result.offenders.length} of ${result.scanned} file(s) not neutral\n`);
      return result.offenders.length ? 1 : 0;
    }
    process.stdout.write(`[deflake-log-sanitize] scrubbed ${result.rewrote} of ${result.scanned} file(s)\n`);
    return 0;
  }
  throw new Error(USAGE);
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write(`[deflake-log-sanitize] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  sanitizeDeflakeOutput,
  sanitizeFileInPlace,
  neutralizeLog,
  neutralTmpPrefix,
  defaultOptions,
  loadDenyTerms,
  literalHostNames,
  hostSpellings,
  redactKeySecrets,
  checkNeutral,
  checkStagedNeutral,
  isDeflakePath,
  stagedDeflakePaths,
  scrub,
  walkFiles,
};
