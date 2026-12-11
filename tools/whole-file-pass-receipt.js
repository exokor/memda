#!/usr/bin/env node
'use strict';
// WHOLE-FILE PASS RECEIPT (release rule).
//
// A lane can release a quarantine row whose CASE passes alone while the WHOLE FILE still fails at
// the current main tip, and the post-merge verifier then re-quarantines the row. The release fence
// (`tools/quarantine-release-guard.js`) therefore demands a RECEIPT as well as the older proofs: proof
// that the whole FILE passed, in a named layout, at a named commit, produced by one of the two
// sanctioned producers (`tools/deflake.sh` for `layout: 'tools'`, `tools/export-layout-deflake.js` for
// `layout: 'export'`).
//
// A receipt is JSON (`whole-file-pass-receipt/v1`); it is NEVER a tracked file -- it rides the RELEASE
// COMMIT MESSAGE as a `Whole-File-Pass-Receipt:` trailer (see PATH below):
//
//   {
//     "schema": "whole-file-pass-receipt/v1",
//     "file": "packages/ctm/tests/x.test.js",
//     "layout": "tools",
//     "sha": "<40-hex commit the run tested>",
//     "testBlob": "<git blob oid of the file at sha>",
//     "scope": "file",
//     "runs": 3, "passed": 3, "failed": 0,
//     "at": "2026-01-01T00:00:00.000Z",
//     "producer": "tools/deflake.sh"
//   }
//
// PATH (2026-12-07): the receipt is LOCAL EVIDENCE, never a tracked file. `writeReceipt` writes the JSON
// to the content-addressed state store
// `<XDG_STATE_HOME|~/.local/state>/ctm-memda/deflake-evidence/receipts/<file with '/' replaced by '__'>.<layout>.json`,
// one per (file, layout); a new run OVERWRITES it, so the store always names the freshest proof. The
// RELEASE COMMIT carries the same JSON as a trailer line (`Whole-File-Pass-Receipt: <compact JSON>`), and
// the fence reads it from the commit MESSAGE (`receiptsFromMessage`), not from the tree.
//
// A WRITE HAPPENS ONLY for a complete, green, whole-file run: `scope === 'file'`, `runs >= 1`,
// `failed === 0`, `passed === runs`. An incomplete, inconclusive or skip/name-filtered run writes
// NOTHING (`writeReceipt` says why) -- a run that judged nothing is never evidence.
//
// `receiptVerdict` is the fence's reader: it answers `{ok, reason}` with reasons `missing` (no receipt
// text at all), `bad_schema`, `file_mismatch`, `case_only` (scope/name-pattern filtered), `not_green`
// and `stale_tip` (the receipt's tree is not the tip the release is checked against).
//
// This module is READ-ONLY except for `writeReceipt`; it never touches a ledger, a baseline or a ref.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { owningDirectory, layoutFor } = require('./lib-repo-layout');

const SCHEMA = 'whole-file-pass-receipt/v1';
const LAYOUTS = Object.freeze(['tools', 'export']);
const RECEIPT_DIR = 'receipts';
const LOGS_DIR = 'logs';
// The release commit trailer carrying one receipt (`Whole-File-Pass-Receipt: <compact JSON>`).
const TRAILER_KEY = 'Whole-File-Pass-Receipt:';
const TRAILER_RE = /^[ \t]*Whole-File-Pass-Receipt:[ \t]*(\S.*?)[ \t]*$/;
const DEFAULT_PRODUCER = 'tools/whole-file-pass-receipt.js';
const HEX40 = /^[0-9a-f]{40}$/;
// `tools/` is the tools tree's own tool directory; the export re-spells it `tools/`, and the fence's
// command strings are read by humans/sessions that run in whichever tree they are standing in.
const DEFLAKE_PRODUCER = 'bash tools/deflake.sh';
const EXPORT_PRODUCER = 'node tools/export-layout-deflake.js';

function normalizeRel(file) {
  const normalized = path.posix.normalize(String(file === undefined || file === null ? '' : file));
  return normalized.startsWith('./') ? normalized.slice(2) : normalized;
}

// The content-addressed evidence store root, `${XDG_STATE_HOME:-$HOME/.local/state}/ctm-memda/deflake-evidence`.
// Both the local deflake logs' settled copies (`logs/`) and the receipts (`receipts/`) live under it.
// `env` is injectable so a test points XDG_STATE_HOME at a scratch dir and never writes the real one.
function evidenceRoot(env = process.env) {
  const base = (env && env.XDG_STATE_HOME) || path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'ctm-memda', 'deflake-evidence');
}

// The directory the settled deflake logs' sha256 copies land in (`<sha256>.log`).
function logsStoreRoot(env = process.env) {
  return path.join(evidenceRoot(env), LOGS_DIR);
}

// The directory the receipt JSON files land in (`<flat>.<layout>.json`).
function receiptStoreRoot(env = process.env) {
  return path.join(evidenceRoot(env), RECEIPT_DIR);
}

// The `.deflake/receipts` directory of the project that OWNS `file` (never the ledger's spelling). The
// TREE spelling is retained only for the location of the deflake LOGS (`tools/deflake.sh` keeps its log
// at `<project>/tests/.deflake`); receipts are no longer written under it.
function receiptDir(file, repoRoot = process.cwd()) {
  const dir = owningDirectory(normalizeRel(file), layoutFor(repoRoot));
  return dir ? path.posix.join(dir, 'tests', '.deflake', RECEIPT_DIR) : path.posix.join('tests', '.deflake', RECEIPT_DIR);
}

// The STORE-RELATIVE receipt name for one (file, layout): the file's `/`s are flattened to `__` so one
// directory holds one file per (file, layout) with no nesting. Joined against `receiptStoreRoot()` by the
// writer and against the producer's own `--store` by the sweep, so the same name resolves in both.
function receiptPath(file, layout) {
  return `${normalizeRel(file).split('/').join('__')}.${layout}.json`;
}

// The one release-commit trailer line for a receipt document.
function receiptTrailerLine(doc) {
  return `${TRAILER_KEY} ${JSON.stringify(doc)}`;
}

// The receipts a release commit MESSAGE carries, as a map of `${file}\t${layout}` -> compact JSON text.
// One trailer line per (file, layout); a LATER duplicate WINS (the newest proof a message carries), and
// an unparsable trailer line is ignored (a malformed line is never evidence of a pass).
function receiptsFromMessage(message) {
  const out = new Map();
  if (typeof message !== 'string' || !message) return out;
  for (const raw of message.split('\n')) {
    const match = TRAILER_RE.exec(raw.replace(/\r$/, ''));
    if (!match) continue;
    const doc = parseReceipt(match[1]);
    if (!doc || typeof doc.file !== 'string' || !doc.file || typeof doc.layout !== 'string') continue;
    out.set(`${normalizeRel(doc.file)}\t${doc.layout}`, JSON.stringify(doc));
  }
  return out;
}

// git against one repo, in the same `{status, stdout}` shape `tools/quarantine-release-guard.js`'s
// runner uses, so the fence can pass its own (injectable) runner straight through.
function defaultRun(cwd, args) {
  try {
    const stdout = execFileSync('git', ['--no-optional-locks', ...args], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024,
    });
    return { status: 0, stdout: stdout === undefined || stdout === null ? '' : String(stdout) };
  } catch (error) {
    const status = typeof error.status === 'number' ? error.status : 1;
    const stdout = error.stdout === undefined || error.stdout === null ? '' : String(error.stdout);
    return { status, stdout };
  }
}

function isAncestor(run, cwd, commit, ref) {
  return run(cwd, ['merge-base', '--is-ancestor', commit, ref]).status === 0;
}

function treesEqual(run, cwd, a, b) {
  return run(cwd, ['diff', '--quiet', a, b]).status === 0;
}

// The paths changed between two commits, or null when git could not answer (never evidence of sameness).
function changedPathsBetween(run, cwd, from, to) {
  const res = run(cwd, ['diff', '--name-only', from, to]);
  if (res.status !== 0) return null;
  return String(res.stdout || '').split('\n').map((line) => line.trim()).filter(Boolean);
}

// The git blob oid of `file` at `sha`, or null when the tree does not hold it at that commit.
function blobAt(run, cwd, sha, file) {
  const res = run(cwd, ['rev-parse', '--verify', '--quiet', `${sha}:${normalizeRel(file)}`]);
  const oid = res.stdout.trim();
  return res.status === 0 && HEX40.test(oid) ? oid : null;
}

function parseReceipt(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  try {
    const doc = JSON.parse(text);
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : null;
  } catch {
    return null; /* expected: an unparsable receipt is never evidence of a pass */
  }
}

// A complete receipt object. `at`/`producer` default here so a producer only has to name the facts it
// owns; `testBlob` is the git blob of the file at `sha` (the producers pass it, a fixture may not).
function buildReceipt({
  file, layout, sha, testBlob = '', runs, passed, failed = 0, scope = 'file',
  at = new Date().toISOString(), producer = DEFAULT_PRODUCER,
} = {}) {
  return {
    schema: SCHEMA,
    file: normalizeRel(file),
    layout,
    sha,
    testBlob,
    scope,
    runs,
    passed,
    failed,
    at,
    producer,
  };
}

/**
 * Write the receipt for one (file, layout) -- ONLY for a complete, green, whole-file run. The JSON lands
 * in the local state store (`receiptStoreRoot()`, or an explicit `storeRoot`), NEVER in the repo tree.
 * Returns `{written: true, path, abs, text, trailer}` on a write, or `{written: false, reason}` when the
 * run is not evidence (`case_only` / `incomplete` / `not_green`). A write failure throws (the caller
 * decides whether that is fatal; `tools/deflake.sh` warns and keeps its own exit code).
 *
 * `repoRoot` is accepted and ignored, kept only so an older caller does not silently write into the tree.
 */
function writeReceipt({
  repoRoot, storeRoot = receiptStoreRoot(), file, layout, sha, testBlob, runs, passed, failed = 0,
  scope = 'file', at = new Date().toISOString(), producer = DEFAULT_PRODUCER,
} = {}) {
  void repoRoot;
  if (scope !== 'file') return { written: false, reason: 'case_only' };
  if (layout !== 'tools' && layout !== 'export') return { written: false, reason: 'bad_layout' };
  if (!Number.isInteger(runs) || runs < 1) return { written: false, reason: 'incomplete' };
  if (!Number.isInteger(passed) || !Number.isInteger(failed) || failed !== 0 || passed !== runs) {
    return { written: false, reason: 'not_green' };
  }
  const doc = buildReceipt({ file, layout, sha, testBlob, runs, passed, failed, scope, at, producer });
  const relative = receiptPath(file, layout);
  const abs = path.join(storeRoot, relative);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  // Compact single-line JSON: the same bytes that ride the release commit as a `Whole-File-Pass-Receipt:`
  // trailer, so the store copy and the trailer never disagree.
  const text = JSON.stringify(doc);
  fs.writeFileSync(abs, `${text}\n`);
  return { written: true, path: relative, abs, text, trailer: receiptTrailerLine(doc) };
}

// The `not_green` predicate, stated once: a run is green when it ran at least once, failed nothing and
// passed every repetition. `passed > runs` is not green either (a forged/duplicated tally).
function isGreen(doc) {
  const runs = Number(doc.runs);
  const passed = Number(doc.passed);
  const failed = Number(doc.failed);
  return Number.isInteger(runs) && Number.isInteger(passed) && Number.isInteger(failed)
    && runs >= 1 && failed === 0 && passed >= runs;
}

// The field shape the schema promises, or null.
function schemaProblem(doc) {
  if (doc.schema !== SCHEMA) return 'schema';
  if (typeof doc.file !== 'string' || !doc.file) return 'file';
  if (typeof doc.layout !== 'string') return 'layout';
  if (typeof doc.sha !== 'string' || !HEX40.test(doc.sha)) return 'sha';
  if (typeof doc.scope !== 'string') return 'scope';
  if (typeof doc.testBlob !== 'string') return 'testBlob';
  return null;
}

/**
 * The fence's reader for one (file, layout) receipt text. `mainTip` is the tip the release is checked
 * against (commit-msg phase: `refs/heads/main`; range phase: the range tip). `rev` is the RELEASE
 * COMMIT in the range phase, where main has usually moved since the proof was made.
 *
 * Freshness, two arms:
 *   * commit-msg (no `rev`): accept when the proof's sha IS the main tip, or when their TREES are equal
 *     (`git diff --quiet <mainTip> <sha>`); else `stale_tip`, naming both shas.
 *   * range (`rev` set): accept when the proof's sha is an ancestor of the release commit AND no commit
 *     in `<sha>..<mainTip>` touches the test file itself; else `stale_tip`.
 *
 * @returns {{ok: boolean, reason?: string, sha?: string, mainTip?: string|null, runs?: number, passed?: number}}
 */
function receiptVerdict({ run = defaultRun, cwd = process.cwd(), receiptText, file, layout, mainTip = null, rev = null } = {}) {
  const raw = typeof receiptText === 'string' ? receiptText : '';
  if (!raw.trim()) return { ok: false, reason: 'missing', mainTip };
  const doc = parseReceipt(raw);
  if (!doc || schemaProblem(doc)) return { ok: false, reason: 'bad_schema', mainTip };
  if (normalizeRel(doc.file) !== normalizeRel(file) || doc.layout !== layout) {
    return { ok: false, reason: 'file_mismatch', sha: doc.sha, mainTip };
  }
  if (doc.scope !== 'file' || doc.namePattern != null || doc.caseFilter != null) {
    return { ok: false, reason: 'case_only', sha: doc.sha, mainTip };
  }
  if (!isGreen(doc)) {
    return { ok: false, reason: 'not_green', sha: doc.sha, mainTip, runs: doc.runs, passed: doc.passed };
  }
  if (rev) {
    if (!isAncestor(run, cwd, doc.sha, rev)) return { ok: false, reason: 'stale_tip', sha: doc.sha, mainTip };
    const touched = changedPathsBetween(run, cwd, doc.sha, mainTip || rev);
    if (touched === null) return { ok: false, reason: 'stale_tip', sha: doc.sha, mainTip };
    const want = normalizeRel(file);
    if (touched.some((changed) => normalizeRel(changed) === want)) {
      return { ok: false, reason: 'stale_tip', sha: doc.sha, mainTip };
    }
    return { ok: true, sha: doc.sha, mainTip };
  }
  if (mainTip && doc.sha === mainTip) return { ok: true, sha: doc.sha, mainTip };
  if (mainTip && treesEqual(run, cwd, mainTip, doc.sha)) return { ok: true, sha: doc.sha, mainTip };
  return { ok: false, reason: 'stale_tip', sha: doc.sha, mainTip };
}

// The one human sentence per refusal reason; the raw token is kept so a reader can grep it.
function receiptReasonText(row, tip) {
  if (row.reason === 'stale_tip') return `stale_tip -- the proof tested ${row.sha || '(unknown)'}, but the tip is ${tip}`;
  if (row.reason === 'case_only') return 'case_only -- a case/name-filtered run, not a whole-file pass';
  if (row.reason === 'not_green') return 'not_green -- the run did not pass every repetition';
  if (row.reason === 'file_mismatch') return 'file_mismatch -- the receipt names another file or layout';
  if (row.reason === 'bad_schema') return 'bad_schema -- the receipt is malformed';
  return 'missing -- no receipt in the release commit';
}

// The refusal text: per row, the file, which receipt is missing/stale/case-only/not-green, the tip
// it was checked against, and the exact command that produces it. `rows` are
// `{ledger, entry, tools, layout, reason, sha}`.
function receiptRefusalText(rows, { mainTip } = {}) {
  const tip = mainTip || '(main tip could not be resolved)';
  const body = (rows || []).map((row) => {
    const command = row.layout === 'export'
      ? `${EXPORT_PRODUCER} --file ${row.tools}`
      : `git switch --detach ${tip} && ${DEFLAKE_PRODUCER} ${row.tools} 3`;
    return `  ${row.ledger}: ${row.entry.file} :: ${row.entry.test}`
      + `\n    ${row.layout}-layout receipt ${receiptReasonText(row, tip)}`
      + `\n    produce it with: ${command}`;
  });
  return 'QUARANTINE RELEASE REFUSED -- a released row needs a whole-file pass receipt at the current main tip.\n'
    + '  R1: a CASE that passes alone is not proof; the whole FILE must have passed at the\n'
    + '  tip this release is checked against, in every layout the file runs in.\n'
    + `  main tip = ${tip}\n`
    + `${body.join('\n')}\n`
    + '  A green producer run prints the trailer to paste into the release commit message\n'
    + `    ${TRAILER_KEY} <compact JSON>\n`
    + '  (one line per file+layout; deflake.sh echoes it after a settled campaign).\n'
    + '  Wait for the green run, or if a release is ordered now, add the trailer line\n'
    + '    Quarantine-Release-Override: <the release order, quoted>';
}

const USAGE = 'usage: node tools/whole-file-pass-receipt.js write --file <tools path> --layout <tools|export> '
  + '--sha <40-hex> [--repo <root>] [--store <dir>] [--runs N=1] [--passed N=runs] [--failed N=0] '
  + '[--test-blob <oid>] [--producer <name>] [--at <ISO>] [--help]';

function parseArgs(argv) {
  const o = {
    command: argv[0] || '', file: '', layout: 'tools', sha: '', repo: process.cwd(), store: null, runs: 1,
    passed: null, failed: 0, testBlob: null, producer: DEFAULT_PRODUCER, at: null, help: false, error: null,
  };
  const value = (i, flag) => {
    const v = argv[i + 1];
    if (typeof v !== 'string' || v.startsWith('--')) throw new Error(`${flag} needs a value`);
    return v;
  };
  try {
    for (let i = 1; i < argv.length; i += 1) {
      const arg = argv[i];
      if (arg === '--file') { o.file = value(i, arg); i += 1; } else if (arg === '--layout') { o.layout = value(i, arg); i += 1; } else if (arg === '--sha') {
        o.sha = value(i, arg); i += 1;
      } else if (arg === '--repo') { o.repo = path.resolve(value(i, arg)); i += 1; } else if (arg === '--store') { o.store = path.resolve(value(i, arg)); i += 1; } else if (arg === '--runs') { o.runs = Number(value(i, arg)); i += 1; } else if (arg === '--passed') { o.passed = Number(value(i, arg)); i += 1; } else if (arg === '--failed') { o.failed = Number(value(i, arg)); i += 1; } else if (arg === '--test-blob') { o.testBlob = value(i, arg); i += 1; } else if (arg === '--producer') { o.producer = value(i, arg); i += 1; } else if (arg === '--at') { o.at = value(i, arg); i += 1; } else if (arg === '--help' || arg === '-h') { o.help = true;
      } else throw new Error(`unknown argument: ${arg}`);
    }
  } catch (error) {
    o.error = error.message;
  }
  if (o.passed === null) o.passed = o.runs;
  return o;
}

function main(argv) {
  const o = parseArgs(argv);
  if (o.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  if (o.error) { process.stderr.write(`[whole-file-pass-receipt] ${o.error}\n${USAGE}\n`); return 2; }
  if (o.command !== 'write') { process.stderr.write(`[whole-file-pass-receipt] unknown command '${o.command}'\n${USAGE}\n`); return 2; }
  if (!o.file || !HEX40.test(o.sha)) { process.stderr.write(`[whole-file-pass-receipt] --file and a 40-hex --sha are required\n${USAGE}\n`); return 2; }
  const run = defaultRun;
  const testBlob = o.testBlob || blobAt(run, o.repo, o.sha, o.file) || '';
  const result = writeReceipt({
    file: o.file, layout: o.layout, sha: o.sha, testBlob,
    storeRoot: o.store || receiptStoreRoot(), runs: o.runs, passed: o.passed, failed: o.failed,
    at: o.at || new Date().toISOString(), producer: o.producer,
  });
  if (!result.written) {
    process.stdout.write(`[whole-file-pass-receipt] not written: ${result.reason}\n`);
    return 0;
  }
  process.stdout.write(`[whole-file-pass-receipt] wrote ${result.path}\n`);
  // The exact trailer line to paste into the release commit message.
  process.stdout.write(`${result.trailer}\n`);
  return 0;
}

module.exports = {
  SCHEMA, LAYOUTS, RECEIPT_DIR, LOGS_DIR, DEFAULT_PRODUCER, DEFLAKE_PRODUCER, EXPORT_PRODUCER,
  TRAILER_KEY,
  normalizeRel, evidenceRoot, logsStoreRoot, receiptStoreRoot, receiptDir, receiptPath, receiptTrailerLine,
  receiptsFromMessage,
  defaultRun, isAncestor, treesEqual, changedPathsBetween, blobAt,
  buildReceipt, writeReceipt, isGreen, schemaProblem, receiptVerdict, receiptReasonText, receiptRefusalText,
  parseArgs, main, USAGE,
};

if (require.main === module) process.exit(main(process.argv.slice(2)));
