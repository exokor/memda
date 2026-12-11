#!/usr/bin/env node
'use strict';

// The pre-commit check that an ARM-B trial lane commit carries a
// CTM-written checkpoint review receipt APPROVING the EXACT staged tree.
//
// WHY. An arm-B lane is the trial's economy arm; every non-merge commit it authors must
// have passed a checkpoint review before it lands. CTM writes the receipt when a `kind:'diff'` review
// settles: `<git-dir>/ctm-checkpoint/<tree>.json`, one file per reviewed staged tree. This
// script is the hook-side reader -- exit 0 admits the commit, exit 1 refuses it -- and it is the
// enforcement half of the door.
//
// NO OPT-OUT (design rule). This script reads NO environment switch, takes no flag, and consults no
// file that turns it off; it is invoked unconditionally by tools/pre-commit-hook.sh. A lane that cannot
// produce a receipt cannot commit, which is the point.
//
// STATE IT READS, all of it repository state (never a hub call, so a commit never depends on CTM being
// up):
//   * `<git-dir>/ctm-program-lane.json`  -- the lane marker tools/program-precheck-mode.js also reads.
//     Written by packages/ctm/lib/program/lane-marker.js; a later WP adds the optional
//     `trialArm` key ('A' | 'B'). This WP only READS it: only 'B' is gated.
//   * `<git-dir>/ctm-checkpoint/<tree>.json` -- the receipt for the staged tree.
//
// FAIL-CLOSED ASYMMETRY. Every missing or doubtful input refuses the commit EXCEPT the two that
// positively prove this is not an arm-B commit: no marker at all (not a program lane) and a marker
// whose `trialArm` is not 'B'. An unreadable/malformed marker refuses, because the arm cannot be ruled
// out and admitting it would be the one hole the check exists to close.
//
// GIT. Runs with execFileSync (an argv array, never a shell), cwd = process.cwd(), and inherits the
// caller's GIT_INDEX_FILE, so `git write-tree` snapshots the commit's REAL index -- the bytes git is
// about to commit, not the working tree. The hook hands it that index explicitly; an EMPTY value means
// "unset" here exactly as it does to tools/privacy/cli.js, because git reads an empty GIT_INDEX_FILE as
// an EMPTY index rather than the repo's own.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

/** tools/program-precheck-mode.js and packages/ctm/lib/program/lane-marker.js write this name. */
const MARKER_FILENAME = 'ctm-program-lane.json';
/** The receipt directory, under the same per-worktree git dir. */
const RECEIPT_DIR = 'ctm-checkpoint';
/** the receipt's own kind and schema version. */
const RECEIPT_KIND = 'ctm-checkpoint-receipt';
const RECEIPT_VERSION = 1;
/** only arm B is gated (arm A is the control arm and commits through the ordinary path). */
const ARM_B = 'B';
const VERDICT_APPROVE = 'approve';
const VERDICT_REQUEST_CHANGES = 'request_changes';
/** the exact next step a refusal names, so the author does not have to guess. */
const NEXT_STEP = "call memda_checkpoint_review({kind:'diff'}) with exactly this staging, wait for the reviewer (memda_worker_wait), then commit without changing the staging";

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * The env every git call runs under: the caller's own, minus an EMPTY GIT_INDEX_FILE.
 *
 * The hook passes `GIT_INDEX_FILE="$COMMIT_INDEX_FILE"` and an ordinary commit's index is the repo's
 * own (the variable is empty). git does NOT read an empty value as "the repo's own index" -- verified
 * on git 2.43, `GIT_INDEX_FILE= git write-tree` prints the EMPTY tree 4b825dc... -- so an empty value
 * would compute the wrong tree. Treat it as unset, exactly as tools/privacy/cli.js does at its edge.
 *
 * @returns {NodeJS.ProcessEnv}
 */
function gitEnv() {
  const env = { ...process.env };
  if (env.GIT_INDEX_FILE === '') delete env.GIT_INDEX_FILE;
  return env;
}

/**
 * Run `git <args>` in the process's own cwd, capturing output instead of throwing.
 *
 * @param {string[]} args
 * @returns {{ok:boolean, stdout:string, stderr:string, status:number|null}}
 */
function runGit(args) {
  try {
    const stdout = execFileSync('git', args, {
      cwd: process.cwd(), env: gitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout: String(stdout).trim(), stderr: '', status: 0 };
  } catch (error) {
    /* expected: a git command that reports failure (a missing ref, an unmerged index) -- the caller
     * decides what the failure means; this helper must not throw past it. */
    const stdout = error && error.stdout !== undefined ? String(error.stdout).trim() : '';
    const stderr = error && error.stderr !== undefined ? String(error.stderr).trim() : '';
    const status = error && typeof error.status === 'number' ? error.status : null;
    return { ok: false, stdout, stderr: stderr || (error && error.message ? String(error.message) : 'git failed'), status };
  }
}

/**
 * PURE (step 8): the first receipt field that makes `receipt` unusable, or null when it is valid.
 *
 * @param {unknown} receipt the parsed receipt JSON
 * @param {{tree:string, ticketId:unknown}} expected the staged tree and the lane marker's ticket id
 * @returns {string|null} a field name for `receipt invalid: <field>`, else null
 */
function validateReceipt(receipt, expected) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return 'receipt';
  if (receipt.version !== RECEIPT_VERSION) return 'version';
  if (receipt.kind !== RECEIPT_KIND) return 'kind';
  if (receipt.tree !== expected.tree) return 'tree';
  if (receipt.ticket_id !== expected.ticketId) return 'ticket_id';
  const reviewer = receipt.reviewer;
  if (!reviewer || typeof reviewer !== 'object' || Array.isArray(reviewer) || !nonEmptyString(reviewer.model)) {
    return 'reviewer.model';
  }
  if (!nonEmptyString(reviewer.worker_ctm_session_id)) return 'reviewer.worker_ctm_session_id';
  if (receipt.verdict !== VERDICT_APPROVE && receipt.verdict !== VERDICT_REQUEST_CHANGES) return 'verdict';
  return null;
}

/**
 * PURE (step 6): whether a merge replay proves this staged tree is the automatic merge result.
 *
 * `git merge-tree --write-tree HEAD MERGE_HEAD` prints the merge's tree oid on its FIRST line and
 * exits 0 for a clean merge (a hand-resolved conflict exits non-zero, or the tree differs). Only the
 * clean replay is exempt: a hand-resolved conflict is authored code and needs a receipt.
 *
 * @param {{ok:boolean, stdout:string}} mergeTree
 * @param {string} tree the staged tree (git write-tree)
 * @returns {boolean}
 */
function isCleanMergeReplay(mergeTree, tree) {
  if (!mergeTree || !mergeTree.ok) return false;
  const firstLine = String(mergeTree.stdout || '').split('\n')[0].trim();
  return firstLine !== '' && firstLine === tree;
}

function readMarker(gitDir) {
  const markerPath = path.join(gitDir, MARKER_FILENAME);
  let raw;
  try {
    raw = fs.readFileSync(markerPath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { present: false, path: markerPath };
    /* expected: present but unreadable (permissions, a directory) -- fail closed below */
    return { present: true, unreadable: true, path: markerPath };
  }
  let parsed = null;
  try {
    const value = JSON.parse(raw);
    parsed = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch (error) {
    /* expected: a corrupt/partial marker -- fail closed below */
    parsed = null;
  }
  return { present: true, unreadable: parsed === null, marker: parsed, path: markerPath };
}

function main() {
  // 1. The per-worktree git dir, then the lane marker inside it.
  const gitDirResult = runGit(['rev-parse', '--absolute-git-dir']);
  if (!gitDirResult.ok || !gitDirResult.stdout) {
    process.stderr.write(`[checkpoint] blocked: cannot resolve the git directory: ${gitDirResult.stderr}\n`);
    return 1;
  }
  const gitDir = gitDirResult.stdout;

  // 2/3. Not a program lane (admit) vs a marker we cannot read (refuse -- the arm cannot be ruled out).
  const marker = readMarker(gitDir);
  if (!marker.present) {
    process.stdout.write('[checkpoint] not a program lane\n');
    return 0;
  }
  if (marker.unreadable) {
    process.stderr.write(`[checkpoint] blocked: lane marker unreadable (${marker.path})\n`);
    return 1;
  }

  // 4. Only arm B is gated. Return BEFORE any further git call (no write-tree), so an arm-A or
  //    unarmed lane costs one rev-parse and nothing else.
  if (marker.marker.trialArm !== ARM_B) {
    process.stdout.write('[checkpoint] not a trial arm-B lane\n');
    return 0;
  }

  // 5. The staged tree -- what git is actually about to commit.
  const treeResult = runGit(['write-tree']);
  if (!treeResult.ok || !treeResult.stdout) {
    process.stderr.write(`[checkpoint] blocked: git write-tree failed (unmerged index?): ${treeResult.stderr}\n`);
    return 1;
  }
  const tree = treeResult.stdout;

  // 6. A clean merge replay is the automatic merge of sides that were each reviewed: no new authored
  //    code, so no new review. MERGE_HEAD absent (or unreadable) skips this entirely.
  const mergeHead = runGit(['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
  if (mergeHead.ok && mergeHead.stdout) {
    const mergeTree = runGit(['merge-tree', '--write-tree', 'HEAD', 'MERGE_HEAD']);
    if (isCleanMergeReplay(mergeTree, tree)) {
      process.stdout.write('[checkpoint] clean merge (replay of the automatic merge) — no review needed\n');
      return 0;
    }
  }

  // 7. The receipt for THIS tree. One file per staged tree, so a re-review of the same tree overwrites.
  const receiptPath = path.join(gitDir, RECEIPT_DIR, `${tree}.json`);
  let receiptText;
  try {
    receiptText = fs.readFileSync(receiptPath, 'utf8');
  } catch (error) {
    /* expected: no receipt for this tree -- the ordinary arm-B refusal */
    process.stderr.write(`[checkpoint] blocked: no checkpoint review receipt for staged tree ${tree.slice(0, 12)} -- ${NEXT_STEP}\n`);
    return 1;
  }

  // 8. Validate the receipt against the staged tree and the lane's ticket.
  let receipt;
  try {
    receipt = JSON.parse(receiptText);
  } catch (error) {
    /* expected: a corrupt/partial receipt -- fail closed below */
    receipt = undefined;
  }
  const badField = validateReceipt(receipt, { tree, ticketId: marker.marker.ticketId });
  if (badField) {
    process.stderr.write(`[checkpoint] blocked: receipt invalid: ${badField}\n`);
    return 1;
  }

  // 9. The reviewer asked for changes: the author must fix, restage and request a new review.
  if (receipt.verdict === VERDICT_REQUEST_CHANGES) {
    process.stderr.write(`[checkpoint] blocked: the reviewer requested changes (round ${receipt.round}): fix what it named, restage, and request a new review\n`);
    return 1;
  }

  // 10. Approved: admit, naming WHO approved and with what confidence (value-free otherwise).
  process.stdout.write(`[checkpoint] ok: approved by ${receipt.reviewer.model} (confidence ${receipt.confidence}, round ${receipt.round})\n`);
  return 0;
}

if (require.main === module) {
  process.exit(main());
}

module.exports = {
  main,
  validateReceipt,
  isCleanMergeReplay,
  gitEnv,
  MARKER_FILENAME,
  RECEIPT_DIR,
  RECEIPT_KIND,
  RECEIPT_VERSION,
  ARM_B,
  VERDICT_APPROVE,
  VERDICT_REQUEST_CHANGES,
  NEXT_STEP,
};
