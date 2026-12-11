#!/usr/bin/env node
'use strict';

// The PROGRAM LANE pre-check mode decision, extracted from tools/pre-commit-hook.sh so it is
// unit-testable.
//
// The hook asks this script two questions and nothing else:
//
//   decide        `node tools/program-precheck-mode.js --git-dir <dir> --branch <b> [--landing-target <t>] [--tree <hash>]`
//                 -> one `key=value` line per field on stdout:
//                      mode=program-precheck|full
//                      reason=<why, snake_case>          (lane_branch | no_marker | branch_mismatch | ...)
//                      receipt_path=<path>|(empty)       (empty in `full` mode, or before the tree is known)
//                      program_id=... / ticket_id=... / branch=...
//                 `--json` prints the same object as JSON instead.
//
//   write-receipt `node tools/program-precheck-mode.js --write-receipt --git-dir <dir> --tree <hash>
//                    --program-id <p> --ticket-id <t> --branch <b> [--verdict PASS] [--command <c>]`
//                 -> writes `<git-dir>/ctm-program-precheck/<tree>.json` and prints its path.
//
// PRE-CHECK MODE HOLDS when ALL of these do:
//   * `<git-dir>/ctm-program-lane.json` exists and parses  (CTM wrote it at lane creation);
//   * its `branch` equals the branch being committed          (a stale marker can never mis-fire);
//   * that branch is not `main`, not `master`, and not the landing integration branch.
//
// Everything else — no marker, no branch (detached HEAD), a protected branch, an unreadable or
// incomplete marker — is `mode=full`, i.e. EXACTLY today's commit gate. That asymmetry is the whole
// safety argument: pre-check mode needs positive evidence, and every missing or doubtful input
// degrades to the stricter path. The landing queue's own commits and batch commit run on
// their own branches, which no lane marker names, so they keep the full gate too.
//
// NO NETWORK, NO ENVIRONMENT SWITCH: the decision is a repo-state read (a file in the git dir and the
// branch git hands the hook), never a hub call and never a variable a caller could set.
//
// WHY THE FILENAME IS RESTATED HERE. The writer lives in
// packages/ctm/lib/program/lane-marker.js; this file is the reader, run by the hook in the
// worktree being committed. It stays dependency-free (no cross-tree require) so the hook's decision
// cannot be broken by a module-resolution change -- the two constants below are the whole contract.

const fs = require('node:fs');
const path = require('node:path');

/** `packages/ctm/lib/program/lane-marker.js` writes this name; keep the two in step. */
const MARKER_FILENAME = 'ctm-program-lane.json';
/** The receipt directory, under the same per-worktree git dir (`precheck.receipt_path`). */
const PRECHECK_DIR = 'ctm-program-precheck';
/** A program lane pre-check is never run on an integration branch. */
const PROTECTED_BRANCHES = Object.freeze(['main', 'master']);
/** Default change-scoped command; the hook records its actual staged path and arguments. */
const GATE_COMMAND = 'bash tools/test-gate.sh --commit';
/** The verdict a hand-in accepts (`program_handin` refuses any other value). */
const PRECHECK_PASS = 'PASS';

const MODE_PRECHECK = 'program-precheck';
const MODE_FULL = 'full';

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function fullDecision(reason, extra = {}) {
  return {
    mode: MODE_FULL,
    reason,
    receiptPath: null,
    programId: null,
    ticketId: null,
    branch: extra.branch || null,
  };
}

/** The receipt path for one staged tree: one file per tree, so a re-run for the same tree overwrites. */
function precheckReceiptPath(gitDir, tree) {
  return path.join(gitDir, PRECHECK_DIR, `${tree}.json`);
}

/**
 * The whole decision. Pure except for the one read of the marker file.
 *
 * @param {{gitDir?:string, branch?:string, landingTarget?:string, tree?:string}} args
 * @returns {{mode:string, reason:string, receiptPath:string|null, programId:string|null,
 *   ticketId:string|null, branch:string|null}}
 */
function resolvePrecheckMode(args = {}) {
  const gitDir = nonEmptyString(args.gitDir) ? String(args.gitDir).trim() : '';
  if (!gitDir) return fullDecision('no_git_dir');
  const branch = nonEmptyString(args.branch) ? String(args.branch).trim() : '';
  // Detached HEAD (or an unreadable ref): `git symbolic-ref` gives nothing, and a pre-check is only
  // ever justified by a named lane branch.
  if (!branch) return fullDecision('no_branch');
  const landingTarget = nonEmptyString(args.landingTarget) ? String(args.landingTarget).trim() : 'main';
  if (PROTECTED_BRANCHES.includes(branch) || branch === landingTarget) {
    return fullDecision('protected_branch', { branch });
  }

  const markerPath = path.join(gitDir, MARKER_FILENAME);
  let marker = null;
  let markerText = '';
  try {
    markerText = fs.readFileSync(markerPath, 'utf8');
  } catch (error) {
    /* expected: no marker -- every commit outside a program lane */
    return fullDecision('no_marker', { branch });
  }
  try {
    const parsed = JSON.parse(markerText);
    marker = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (error) {
    /* expected: a partial/corrupt marker; treat it as absent rather than failing the commit path */
    marker = null;
  }
  if (!marker) return fullDecision('marker_unreadable', { branch });
  // The marker counts ONLY when it names the branch being committed.
  if (String(marker.branch || '') !== branch) return fullDecision('branch_mismatch', { branch });
  const programId = nonEmptyString(marker.programId) ? String(marker.programId).trim() : '';
  const ticketId = nonEmptyString(marker.ticketId) ? String(marker.ticketId).trim() : '';
  if (!programId || !ticketId) return fullDecision('marker_incomplete', { branch });

  const tree = nonEmptyString(args.tree) ? String(args.tree).trim() : '';
  return {
    mode: MODE_PRECHECK,
    reason: 'lane_branch',
    receiptPath: tree ? precheckReceiptPath(gitDir, tree) : null,
    programId,
    ticketId,
    branch,
  };
}

/**
 * Write the pre-check receipt handed to `program_handin`.
 *
 * SYNC fs is deliberate: this runs in the hook's own process (never on CTM's event loop), the file is
 * a few hundred bytes, and a rename is the only atomicity this needs.
 *
 * @param {{gitDir:string, tree:string, programId:string, ticketId:string, branch:string,
 *   verdict?:string, command?:string, atMs?:number}} args
 * @returns {string} the receipt path
 * @throws {Error} when the git dir or the tree is missing — the caller refuses the commit
 */
function writePrecheckReceipt(args = {}) {
  const gitDir = nonEmptyString(args.gitDir) ? String(args.gitDir).trim() : '';
  const tree = nonEmptyString(args.tree) ? String(args.tree).trim() : '';
  if (!gitDir) throw new Error('program-precheck-mode: --git-dir is required to write a receipt');
  if (!tree) throw new Error('program-precheck-mode: --tree (the staged tree hash) is required to write a receipt');
  const atMs = Number(args.atMs);
  const receipt = {
    mode: MODE_PRECHECK,
    programId: String(args.programId || ''),
    ticketId: String(args.ticketId || ''),
    branch: String(args.branch || ''),
    tree,
    verdict: nonEmptyString(args.verdict) ? String(args.verdict) : PRECHECK_PASS,
    command: nonEmptyString(args.command) ? String(args.command) : GATE_COMMAND,
    atMs: Number.isFinite(atMs) ? atMs : Date.now(),
  };
  const dir = path.join(gitDir, PRECHECK_DIR);
  const receiptPath = path.join(dir, `${tree}.json`);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${receiptPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, receiptPath);
  return receiptPath;
}

function parseArgs(argv) {
  const out = { unknown: '' };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = index + 1 < argv.length ? argv[index + 1] : '';
    switch (arg) {
      case '--git-dir': out.gitDir = value; index += 1; break;
      case '--branch': out.branch = value; index += 1; break;
      case '--landing-target': out.landingTarget = value; index += 1; break;
      case '--tree': out.tree = value; index += 1; break;
      case '--program-id': out.programId = value; index += 1; break;
      case '--ticket-id': out.ticketId = value; index += 1; break;
      case '--command': out.command = value; index += 1; break;
      case '--verdict': out.verdict = value; index += 1; break;
      case '--write-receipt': out.writeReceipt = true; break;
      case '--json': out.json = true; break;
      default: out.unknown = arg; break;
    }
  }
  return out;
}

/** The `key=value` stdout the hook's read loop consumes (one line per field, never multi-line values). */
function renderDecisionLines(decision) {
  return [
    `mode=${decision.mode}`,
    `reason=${decision.reason}`,
    `receipt_path=${decision.receiptPath || ''}`,
    `program_id=${decision.programId || ''}`,
    `ticket_id=${decision.ticketId || ''}`,
    `branch=${decision.branch || ''}`,
    '',
  ].join('\n');
}

function main(argv) {
  const args = parseArgs(argv);
  if (args.unknown) {
    process.stderr.write(`[program-precheck] unknown argument: ${args.unknown}\n`);
    return 2;
  }
  if (args.writeReceipt) {
    process.stdout.write(`${writePrecheckReceipt(args)}\n`);
    return 0;
  }
  const decision = resolvePrecheckMode(args);
  process.stdout.write(args.json ? `${JSON.stringify(decision)}\n` : renderDecisionLines(decision));
  return 0;
}

if (require.main === module) {
  process.exit(main(process.argv.slice(2)));
}

module.exports = {
  resolvePrecheckMode, writePrecheckReceipt, precheckReceiptPath, renderDecisionLines, main,
  MARKER_FILENAME, PRECHECK_DIR, PROTECTED_BRANCHES, GATE_COMMAND, PRECHECK_PASS, MODE_PRECHECK, MODE_FULL,
};
