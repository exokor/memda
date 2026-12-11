#!/usr/bin/env node
'use strict';

// tools/gitleaks-waiver-scan.js — the ONE hash-checking scan entry for the OSS destination's secret
// scan (exported as tools/gitleaks-waiver-scan.js; both callers run THESE bytes). It replaces the
// `File:RuleID:StartLine` `.gitleaksignore` carry with a value-free waiver file and closes the gap
// the fingerprint had: a fingerprint suppresses a DIFFERENT value of the same rule on the same line,
// and a revoked/expired waiver left an effective stale ignore behind until the next sync.
//
// WHERE IT IS WIRED (the two entry points that scan a memda-oss tree):
//   * the OSS round's hard `gitleaks` release-check step (the release-checks step),
//     cwd = the scanned tree;
//   * memda-oss CI `.github/workflows/ci.yml`, the `scans` job's gitleaks step -- a DESTINATION-OWNED
//     file (no tools counterpart), so wiring it is a resolve-plan destination edit, not an export.
//
// HOW IT MEASURES. gitleaks 8.30.1 reads a `.gitleaksignore` from the SCANNED ROOT whatever
// `--gitleaks-ignore-path` says (with `-i` at an
// empty dir, a stale `<source>/.gitleaksignore` still dropped its finding), so "stored ignores
// disabled" is: hold `<source>/.gitleaksignore` aside for the pass AND point `-i` at an empty dir.
// The report is parsed in memory and every `Secret` is hashed the moment it is read; nothing but the
// finding's path, rule id, line and value DIGEST ever leaves this process.
//
// WHAT IT PASSES. Only a finding whose path AND rule id AND value digest (sha256 of the captured
// `Secret`) all match one unexpired waiver. Fail closed, always:
//   * a finding with no matching, unexpired waiver            -> exit 1;
//   * a waiver entry that is expired, malformed, or missing a field -> exit 1, even with 0 findings;
//   * the pinned gitleaks missing/not 8.30.1, or a report that will not parse -> exit 2 (unmeasured).
// The failure lines name the FILE, RULE, LINE and the waiver's owner/expiry only -- never a value.
//
// The waiver file is `<source>/.gitleaks-waivers.json`, produced by the export tooling from a
// configured privacy allow-list and never holding a value:
//   { "contract": "oss-gitleaks-waivers/1",
//     "waivers": [ { path, rule, valueSha256, owner, expires } ] }
//
// CLI: node tools/gitleaks-waiver-scan.js [--source <dir>] [--config <path>] [--waivers <path>]
//                                          [--gitleaks <bin>] [--now <YYYY-MM-DD>] [--redact]
//   --source    the scanned tree root (default `.`); `File` paths are reported relative to it.
//   --config    the gitleaks config (default `<source>/.gitleaks.toml`).
//   --waivers   the value-free waiver file (default `<source>/.gitleaks-waivers.json`).
//   --gitleaks  an explicit pinned binary (default: the user cache tools/privacy/scan.js resolves).
//   --now       the clock as YYYY-MM-DD (tests pin it); default today, UTC.
//   --redact    accepted and ignored: this script only ever prints path/rule/line, never a value.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const crypto = require('node:crypto');

const scan = require('./privacy/scan');
const { isCalendarDate, utcDay } = require('./privacy/waiver');

const GITLEAKS_VERSION = scan.GITLEAKS_VERSION;
const WAIVER_FILE = '.gitleaks-waivers.json';
const IGNORE_FILE = '.gitleaksignore';
const CONFIG_FILE = '.gitleaks.toml';
const CONTRACT = 'oss-gitleaks-waivers/1';
const SHA256_RE = /^[0-9a-f]{64}$/;
const ENTRY_FIELDS = ['path', 'rule', 'valueSha256', 'owner', 'expires'];

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const posix = (p) => String(p === undefined || p === null ? '' : p).split(path.sep).join('/').replace(/^\.\//, '');
const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;

class WaiverScanError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** The pinned gitleaks version as a bare `x.y.z`, or null when the binary cannot report one. */
function versionOf(file) {
  try {
    const out = cp.execFileSync(file, ['version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return out.trim().split(/\s+/).find((token) => /^\d+\.\d+\.\d+/.test(token)) || null;
  } catch {
    /* expected: an unreadable/not-runnable binary makes the scan unmeasured -- the caller reports it */
    return null;
  }
}

/**
 * The pinned gitleaks to run: `--gitleaks <file>` when given (verified by running `version`), else the
 * user-cache binary tools/privacy/scan.js resolves. `null` means the scan cannot be measured (exit 2).
 */
function resolveBinary(opts, env) {
  if (opts.gitleaks) {
    const version = versionOf(opts.gitleaks);
    if (version !== GITLEAKS_VERSION) {
      return { file: opts.gitleaks, version, reason: `${opts.gitleaks} reports ${version === null ? 'no version' : version}, not ${GITLEAKS_VERSION}` };
    }
    return { file: opts.gitleaks, version, reason: null };
  }
  return scan.resolveGitleaks({ env });
}

/**
 * Read and validate the value-free waiver file. Returns `{ entries, error }`; `error` is a message
 * naming the entry index and its owner/expiry (never a value) and makes the run exit 1. An absent file
 * is ZERO waivers -- legitimate; an unreadable or unparseable one fails closed.
 */
function loadWaivers(file, today) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { entries: [], error: null, present: false };
    return { entries: [], error: `cannot read ${file} (${error.code || 'unreadable'})`, present: true };
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {
    // REPORT: an unparseable waiver file is a fail-closed verdict (exit 1), never "no waivers".
    return { entries: [], error: `${file} is not valid JSON`, present: true };
  }
  const list = Array.isArray(doc) ? doc : (doc && Array.isArray(doc.waivers) ? doc.waivers : null);
  if (list === null) return { entries: [], error: `${file} carries no "waivers" array`, present: true };
  const entries = [];
  for (let index = 0; index < list.length; index += 1) {
    const entry = list[index];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { entries: [], error: `waiver ${index} in ${file} is not an object`, present: true };
    }
    const owner = isNonEmptyString(entry.owner) ? entry.owner : '(no owner)';
    const expires = isNonEmptyString(entry.expires) ? entry.expires : '(no expires)';
    for (const field of ENTRY_FIELDS) {
      if (!isNonEmptyString(entry[field])) {
        return { entries: [], error: `waiver ${index} (owner=${owner}, expires=${expires}) in ${file} needs a non-empty ${field}`, present: true };
      }
    }
    if (!SHA256_RE.test(entry.valueSha256)) {
      return { entries: [], error: `waiver ${index} (owner=${owner}) in ${file} valueSha256 is not 64 lowercase hex`, present: true };
    }
    if (!isCalendarDate(entry.expires)) {
      return { entries: [], error: `waiver ${index} (owner=${owner}) in ${file} expires=${entry.expires} is not a YYYY-MM-DD date`, present: true };
    }
    if (entry.expires < today) {
      return { entries: [], error: `waiver ${index} (owner=${owner}) in ${file} expired before ${today}`, present: true };
    }
    entries.push({ path: posix(entry.path), rule: entry.rule, valueSha256: entry.valueSha256, owner, expires: entry.expires });
  }
  return { entries, error: null, present: true };
}

/** One gitleaks report entry -> `{ file, rule, line, valueSha256 }`, hashing and dropping `Secret`. */
function adaptReport(raw) {
  const file = posix(raw && raw.File);
  const rule = String((raw && raw.RuleID) || '');
  const line = Number(raw && raw.StartLine) || 0;
  const secret = raw && raw.Secret !== undefined && raw.Secret !== null ? String(raw.Secret) : '';
  return { file, rule, line, valueSha256: sha256(secret) };
}

/** The waiver index that covers a finding, or null. Path AND rule AND value digest must all match. */
function findWaiver(entries, finding) {
  return entries.find((entry) => entry.path === finding.file
    && entry.rule === finding.rule
    && entry.valueSha256 === finding.valueSha256) || null;
}

/**
 * Run the pinned gitleaks over `source` with the tree's own `.gitleaksignore` held aside and `-i` at
 * an empty dir (stored ignores disabled), returning `{ findings, error }`. The held bytes are restored
 * in a finally, so a failed pass leaves the tree exactly as it found it.
 */
function runScan(binary, opts) {
  const ignoreAbs = path.join(opts.source, IGNORE_FILE);
  const held = fs.existsSync(ignoreAbs) ? fs.readFileSync(ignoreAbs) : null;
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitleaks-waiver-empty-')); // owner-only by mkdtemp; stays empty
  try {
    if (held !== null) fs.rmSync(ignoreAbs, { force: true });
    const args = [...scan.gitleaksArgs('dir', '.', opts.config), '--gitleaks-ignore-path', emptyDir];
    return scan.runGitleaks(binary, args, { cwd: opts.source });
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
    if (held !== null) fs.writeFileSync(ignoreAbs, held);
  }
}

function parseArgs(argv) {
  const value = (flag) => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (['--source', '--config', '--waivers', '--gitleaks', '--now'].includes(arg)) { i += 1; continue; }
    if (arg === '--redact') continue;
    throw new WaiverScanError('usage', `unknown argument ${JSON.stringify(arg)}`);
  }
  const nowRaw = value('--now');
  if (nowRaw !== undefined && !isCalendarDate(nowRaw)) {
    throw new WaiverScanError('usage', `--now must be a YYYY-MM-DD date (got ${JSON.stringify(nowRaw)})`);
  }
  const source = path.resolve(value('--source') || '.');
  return {
    source,
    config: path.resolve(value('--config') || path.join(source, CONFIG_FILE)),
    waivers: path.resolve(value('--waivers') || path.join(source, WAIVER_FILE)),
    gitleaks: value('--gitleaks'),
    now: nowRaw,
  };
}

/**
 * run(argv, io) -> exit code. `io` is the test seam (`{ out, err, env, now }`); with no `io` this is
 * production's own path. 0 = every finding waived (or none); 1 = fail closed; 2 = unmeasured.
 */
function run(argv = process.argv.slice(2), io = {}) {
  const out = io.out || process.stdout;
  const err = io.err || process.stderr;
  const env = io.env || process.env;
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    err.write(`gitleaks-waiver-scan: ${error.message}\n`);
    return 2;
  }
  if (!fs.existsSync(opts.source) || !fs.statSync(opts.source).isDirectory()) {
    err.write(`gitleaks-waiver-scan: --source ${opts.source} is not a directory\n`);
    return 2;
  }
  const today = opts.now || utcDay((io.now || new Date()).getTime());

  const binary = resolveBinary(opts, env);
  if (binary.version === null || binary.reason) {
    err.write(`gitleaks-waiver-scan: unmeasured -- the pinned gitleaks ${GITLEAKS_VERSION} is not usable (${binary.reason || 'no version'})\n`);
    return 2;
  }

  const waivers = loadWaivers(opts.waivers, today);
  if (waivers.error) {
    err.write(`gitleaks-waiver-scan: ${waivers.error}\n`);
    return 1;
  }

  const run1 = runScan(binary.file, opts);
  if (run1.findings === null) {
    err.write(`gitleaks-waiver-scan: unmeasured -- ${run1.error}\n`);
    return 2;
  }

  const unwaived = [];
  let waived = 0;
  for (const raw of run1.findings) {
    const finding = adaptReport(raw);
    if (findWaiver(waivers.entries, finding) === null) unwaived.push(finding);
    else waived += 1;
  }

  out.write(`gitleaks-waiver-scan: ${run1.findings.length} finding(s), ${waived} waived, ${unwaived.length} unwaived`
    + `${waivers.present ? '' : ' (no waiver file)'}\n`);
  for (const finding of unwaived) {
    err.write(`gitleaks-waiver-scan: UNWAIVED ${finding.file}:${finding.rule}:${finding.line}\n`);
  }
  return unwaived.length ? 1 : 0;
}

if (require.main === module) process.exitCode = run();

module.exports = {
  GITLEAKS_VERSION,
  WAIVER_FILE,
  IGNORE_FILE,
  CONFIG_FILE,
  CONTRACT,
  WaiverScanError,
  versionOf,
  resolveBinary,
  loadWaivers,
  adaptReport,
  findWaiver,
  runScan,
  parseArgs,
  run,
};
