'use strict';
const S = require('../state');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const GITLEAKS_VERSION = '8.30.1';
const MIN_STRING_RUN = 6;



/** The routing compiler, or a ScanError when this tree is a destination. */
function routingCompiler() {
  if (S.routingModule === null) {
    throw new S.ScanError('routing-unavailable',
      'a git source needs the routing compiler, which stays in the source tree');
  }
  return S.routingModule;
}

/** The export transform, or a ScanError: only `index` (the private-content index) needs it. */
function transformTools() {
  if (S.transformModule === null) {
    throw new S.ScanError('transform-unavailable',
      'the private-content index needs the export transform, which stays in the source tree');
  }
  return S.transformModule;
}

/** The finding id is a hash of its identity, so no field of it can be a value. */
function findingId(check, rule, filePath, valueSha256) {
  return S.sha256(Buffer.from([check, rule, filePath, valueSha256].join('|'), 'utf8'));
}

/**
 * `location` with every span a policy term matches replaced by
 * `«term:<id>»`. A LOCATION is a string the engine did not write -- a file name,
 * a directory, a ref -- and it can itself carry a term, which is exactly the `names` check's hit.
 * The finding still names the directory and the term's id, and carries `pathSha256` (the digest of
 * the REAL path), so a reviewer can act on it and a waiver can match without either side ever
 * comparing a redacted string.
 *
 * This is the ONE place a policy term is still matched in JS: it is redaction, not detection -- the
 * verdict already came from gitleaks.
 */
function redactLocation(policy, location) {
  const text = String(location);
  const spans = [];
  for (const term of policy.terms || []) {
    const rx = new RegExp(term.value, 'gi');
    if (term.mode === 'token') {
      for (const hit of S.matchTerms(text, rx, { joinCamel: term.joinCamel === true })) {
        spans.push({ start: hit.index, end: hit.index + hit.text.length, label: `term:${term.id}` });
      }
      continue;
    }
    rx.lastIndex = 0;
    let match = rx.exec(text);
    while (match !== null) {
      if (match[0] === '') { rx.lastIndex += 1; match = rx.exec(text); continue; }
      const core = S.coreSpan(text, match.index, match[0].length);
      if (core.len > 0) spans.push({ start: core.start, end: core.start + core.len, label: `term:${term.id}` });
      match = rx.exec(text);
    }
  }
  if (spans.length === 0) return text;
  spans.sort((a, b) => (a.start - b.start) || (b.end - a.end));
  let out = '';
  let at = 0;
  for (const span of spans) {
    if (span.start < at) continue;
    out += text.slice(at, span.start) + S.marker(span.label);
    at = span.end;
  }
  return out + text.slice(at);
}

/**
 * A report's `bound` names the repo, rev and `--since` it read -- three strings the CALLER
 * wrote, and a branch or clone directory can carry a term just as a file name can. They are
 * redacted for display with the same rule; `tree`, `policySha` and `gitleaksVersion` are digests and
 * a version and stay as they are. Binding is unaffected for every rev a real run uses: a term-free
 * rev redacts to itself, and a term-bearing rev redacts to something that cannot equal the staged
 * rev, so a binding check refuses rather than silently passing.
 */
function redactBound(policy, bound) {
  const out = { ...bound };
  for (const field of ['repo', 'rev', 'since', 'changedFrom']) {
    if (typeof out[field] === 'string') out[field] = redactLocation(policy, out[field]);
  }
  return out;
}

/** The printable ASCII runs of at least six characters in a binary blob. */
function printableRuns(buf) {
  const runs = [];
  let start = -1;
  for (let i = 0; i < buf.length; i += 1) {
    const printable = buf[i] >= 0x20 && buf[i] <= 0x7e;
    if (printable) {
      if (start < 0) start = i;
      continue;
    }
    if (start >= 0 && i - start >= MIN_STRING_RUN) runs.push(buf.toString('latin1', start, i));
    start = -1;
  }
  if (start >= 0 && buf.length - start >= MIN_STRING_RUN) runs.push(buf.toString('latin1', start));
  return runs;
}

// ---------------------------------------------------------------------------------------------
// The pinned binary: user-level cache only
// ---------------------------------------------------------------------------------------------

/**
 * `${XDG_CACHE_HOME:-$HOME/.cache}/ctm-memda/tools/gitleaks/8.30.1/gitleaks`. No PATH fallback and
 * no download: the cache is filled by a separate owner-gated fetch script, and a cache that is
 * empty (or holds another version) makes the gitleaks-backed checks unmeasured.
 */
function gitleaksBinaryPath({ env = process.env } = {}) {
  const home = S.isNonEmpty(env.HOME) ? env.HOME : os.homedir();
  const cache = S.isNonEmpty(env.XDG_CACHE_HOME) ? env.XDG_CACHE_HOME : path.join(home, '.cache');
  return path.join(cache, ...S.GITLEAKS_CACHE_SEGMENTS);
}

function readGitleaksVersion(file) {
  try {
    const out = cp.execFileSync(file, ['version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return out.trim().split(/\s+/).find((token) => /^\d+\.\d+\.\d+/.test(token)) || null;
  } catch {
    return null;
  }
}

/**
 * The OS account's own home (passwd entry), which a process that redirected `$HOME` -- a hermetic test
 * runner, a package build -- still belongs to. Null when the platform cannot say.
 */
function accountHome() {
  try {
    return os.userInfo().homedir || null;
  } catch {
    return null;
  }
}

/**
 * The cache paths tried, in order. An explicit XDG_CACHE_HOME is the ONLY candidate (a caller that
 * names a cache -- every "binary absent" test does -- gets exactly that cache). Without one, the
 * `$HOME` cache comes first and the OS account's own cache second, so a redirected `$HOME` still
 * finds the operator's pinned binary (batch-9 gate: build.sh under a temp HOME read unmeasured).
 */
function gitleaksBinaryCandidates({ env = process.env } = {}) {
  const primary = gitleaksBinaryPath({ env });
  if (S.isNonEmpty(env.XDG_CACHE_HOME)) return [primary];
  const home = accountHome();
  const fallback = home ? path.join(home, '.cache', ...S.GITLEAKS_CACHE_SEGMENTS) : null;
  return fallback && fallback !== primary ? [primary, fallback] : [primary];
}

/** `{ file, version, reason }` -- `version === null` means the gitleaks-backed checks are unmeasured. */
function resolveGitleaks(options = {}) {
  const candidates = gitleaksBinaryCandidates(options);
  const file = candidates.find((candidate) => {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
  if (!file) {
    let code = 'ENOENT';
    try { fs.accessSync(candidates[0], fs.constants.X_OK); } catch (error) { code = error.code; }
    return { file: candidates[0], version: null, reason: `the pinned gitleaks is not in the user cache (${code})` };
  }
  const version = readGitleaksVersion(file);
  if (version === null) return { file, version: null, reason: 'the cached gitleaks did not report a version' };
  if (version !== GITLEAKS_VERSION) {
    return { file, version, reason: `the cached gitleaks reports ${version}, not ${GITLEAKS_VERSION}` };
  }
  return { file, version, reason: null };
}

// ---------------------------------------------------------------------------------------------
// The ONE internal call
// ---------------------------------------------------------------------------------------------

/**
 * The argv every adapter invocation uses (guard 1): no `--redact` (redact DOES redact the
 * report, so valueSha256 could not be computed from it), no `-v`/`--verbose`, `--report-path -` so
 * the report is stdout and no file is written, `--no-banner` and `--log-level error` so stdout holds
 * the JSON report and nothing else, and `--exit-code 0` so a leak is parsed rather than thrown.
 */
function gitleaksArgs(verb, target, configPath, maxArchiveDepth = 0) {
  // Archive scanning is OFF by default; a positive depth opts in (--max-archive-depth).
  return [verb, target, '--config', configPath, '--report-format', 'json', '--report-path', '-',
    '--no-banner', '--log-level', 'error', '--exit-code', '0',
    ...(maxArchiveDepth > 0 ? ['--max-archive-depth', String(maxArchiveDepth)] : [])];
}
exports.routingCompiler = routingCompiler;
exports.transformTools = transformTools;
exports.findingId = findingId;
exports.redactLocation = redactLocation;
exports.redactBound = redactBound;
exports.printableRuns = printableRuns;
exports.gitleaksBinaryPath = gitleaksBinaryPath;
exports.readGitleaksVersion = readGitleaksVersion;
exports.accountHome = accountHome;
exports.gitleaksBinaryCandidates = gitleaksBinaryCandidates;
exports.resolveGitleaks = resolveGitleaks;
exports.gitleaksArgs = gitleaksArgs;
