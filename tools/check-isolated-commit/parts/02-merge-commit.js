'use strict';
const S = require('../state');
const isFreeze = require('./01-is-freeze');
const fs = require('node:fs');
const KEY_LINE = /^\s*"([^"]*)"\s*:\s*(\d+),?\s*$/;



function mergeCommitInProgress(cwd = process.cwd(), env = process.env) {
  if (env.CTM_TEST_GATE_MERGE_COMMIT === '1') return true;
  if (env.CTM_TEST_GATE_MERGE_COMMIT === '0') return false;
  try {
    S.execFileSync('git', ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
}

function listStagedFiles(cwd = process.cwd()) {
  const out = S.execFileSync('git', ['diff', '--cached', '--no-renames', '--name-only'], { cwd, encoding: 'utf8' });
  return out.split('\n').filter(Boolean);
}

// A meta-test drives this via CTM_TEST_GATE_STAGED_FILES (comma-separated) or
// --files, instead of mutating the real git index.
function resolveFiles(argv) {
  const filesFlagIndex = argv.indexOf('--files');
  if (filesFlagIndex !== -1) {
    return (argv[filesFlagIndex + 1] || '').split(',').filter(Boolean);
  }
  if (process.env.CTM_TEST_GATE_STAGED_FILES !== undefined) {
    return process.env.CTM_TEST_GATE_STAGED_FILES.split(',').filter(Boolean);
  }
  return listStagedFiles();
}

// The CTM directory rename does not edit a ledger when Git proves identical blobs AND
// modes at the exact old/new paths. Modified baselines remain ordinary G-6 edits.
function unchangedCtmRelocations(raw) {
  const fields = raw.split('\0');
  const relocations = new Set();
  for (let i = 0; i < fields.length && fields[i];) {
    const header = fields[i++].split(' ');
    const oldPath = fields[i++];
    const status = header[4] || '';
    const newPath = /^[RC]/.test(status) ? fields[i++] : undefined;
    if (header.length === 5 && status === 'R100'
        && header[0].slice(1) === header[1] && header[2] === header[3]
        && oldPath?.startsWith('legacy-ctm/')
        && newPath === `packages/ctm/${oldPath.slice('legacy-ctm/'.length)}`) {
      relocations.add(oldPath);
      relocations.add(newPath);
    }
  }
  return relocations;
}

function stagedCtmRelocations() {
  return unchangedCtmRelocations(S.execFileSync('git', [
    'diff', '--cached', '--raw', '--no-abbrev', '-z', '--find-renames=100%',
  ], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
}

function parseKeyLine(text) {
  const match = KEY_LINE.exec(text);
  if (!match) return null;
  const key = match[1];
  const separator = key.indexOf('::');
  return {
    key,
    filePart: separator === -1 ? key : key.slice(0, separator),
    suffix: separator === -1 ? '' : key.slice(separator),
    count: Number(match[2]),
  };
}

// Kuhn's augmenting-path matching: every added key needs its own removed partner.
function keysPairExactly(removed, added) {
  const partnerOfRemoved = new Array(removed.length).fill(-1);
  const tryAssign = (addedIndex, seen) => {
    for (let removedIndex = 0; removedIndex < removed.length; removedIndex += 1) {
      if (seen[removedIndex]) continue;
      const candidate = added[addedIndex];
      const gone = removed[removedIndex];
      if (candidate.count !== gone.count) continue;
      if (candidate.suffix !== gone.suffix) continue;
      if (candidate.filePart === gone.filePart) continue;
      seen[removedIndex] = true;
      if (partnerOfRemoved[removedIndex] === -1 || tryAssign(partnerOfRemoved[removedIndex], seen)) {
        partnerOfRemoved[removedIndex] = addedIndex;
        return true;
      }
    }
    return false;
  };
  for (let addedIndex = 0; addedIndex < added.length; addedIndex += 1) {
    if (!tryAssign(addedIndex, new Array(removed.length).fill(false))) return false;
  }
  return true;
}

function isKeyMoveOnlyDiff(diff) {
  const removed = [];
  const added = [];
  for (const raw of String(diff).split('\n')) {
    if (!raw) continue;
    const marker = raw[0];
    if (marker !== '+' && marker !== '-') continue;
    if (raw.startsWith('+++') || raw.startsWith('---')) continue;
    const parsed = parseKeyLine(raw.slice(1));
    if (!parsed) return false;
    (marker === '-' ? removed : added).push(parsed);
  }
  if (!removed.length) return false;
  if (!added.length) return true;
  return keysPairExactly(removed, added);
}

// For path-VALUED ledgers (the layout-literal and repo-root-join baselines spell a file as
// `{"file": "tests/x.test.js", ...}`, never as a `"key": n` line, so the line proof above cannot see
// their moves). Such a ledger is the ledger half of a move-only commit when its staged JSON equals
// its HEAD JSON with every string that names a renamed file replaced by that file's new path, and
// nothing else changed. The renames come from Git, not from the ledger: only identical-blob,
// identical-mode renames staged in this same commit (`R100`) count, so an entry can follow a file
// that really moved unchanged, and every other edit -- a count, a rule, an added or dropped entry, a
// retarget to a path nothing moved to -- leaves the ledger sensitive.
function stagedIdenticalRenames(raw) {
  // One strict parser for these two callers (tools/split-file/metadata-relocation.js). It is a
  // filter over the parsed records and NOTHING else -- status R100 with an equal mode and an equal
  // object id -- so an unparsable or partial diff (null) yields the same empty map the tolerant
  // line-by-line reader used to, and the ledger semantics of every caller below are unchanged.
  const changes = S.parseStagedChanges(raw);
  const renames = new Map();
  if (!changes) return renames;
  for (const change of changes) {
    if (change.status !== 'R100') continue;
    if (change.oldMode !== change.newMode || change.oldOid !== change.newOid) continue;
    renames.set(change.oldPath, change.newPath);
  }
  return renames;
}

function retargetRenamedPaths(value, renames, counter) {
  if (typeof value === 'string') {
    if (!renames.has(value)) return value;
    counter.n += 1;
    return renames.get(value);
  }
  if (Array.isArray(value)) return value.map((item) => retargetRenamedPaths(item, renames, counter));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = retargetRenamedPaths(item, renames, counter);
    return out;
  }
  return value;
}

function isRenameRetargetOnlyLedger(headText, stagedText, renames) {
  if (!renames.size) return false;
  let head;
  let staged;
  try {
    head = JSON.parse(headText);
    staged = JSON.parse(stagedText);
  } catch (error) {
    return false; // HANDLE: an unparsable ledger is never evidence of a move; its own lint fails closed.
  }
  const counter = { n: 0 };
  const retargeted = retargetRenamedPaths(head, renames, counter);
  return counter.n > 0 && JSON.stringify(retargeted) === JSON.stringify(staged);
}

function keyMoveOnlyLedgers(cwd = process.cwd(), files = listStagedFiles(cwd)) {
  const exempt = new Set();
  let renames = null;
  for (const file of files) {
    if (!isFreeze.isLintBaseline(file)) continue;
    let diff;
    try {
      diff = S.execFileSync('git', ['diff', '--cached', '-U0', '--', file], {
        cwd,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      });
    } catch (error) {
      continue; // HANDLE: an unreadable diff is never evidence of a key move; the ledger stays sensitive.
    }
    if (isKeyMoveOnlyDiff(diff)) {
      console.log(`[G-6] key-move-only ledger exempt: ${file}`);
      exempt.add(file);
      continue;
    }
    let headText;
    let stagedText;
    try {
      if (renames === null) {
        renames = stagedIdenticalRenames(S.execFileSync('git', [
          'diff', '--cached', '--raw', '--no-abbrev', '-z', '--find-renames=100%',
        ], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
      }
      headText = S.execFileSync('git', ['show', `HEAD:${file}`], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      stagedText = S.execFileSync('git', ['show', `:${file}`], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    } catch (error) {
      continue; // HANDLE: a ledger new in this commit, or an unreadable one, is never a move; it stays sensitive.
    }
    if (isRenameRetargetOnlyLedger(headText, stagedText, renames)) {
      console.log(`[G-6] rename-retarget-only ledger exempt: ${file}`);
      exempt.add(file);
    }
  }
  return exempt;
}

// The single caller path that builds relocations for an ordinary commit: identical-blob
// directory relocations (CTM rename) plus key-move-only ledgers plus the G-6 hash-pin retarget
// companion (tools/check-isolated-hash-pin.js -- a lint baseline whose only staged change is retargeting
// its declared hash_pins rides with any co-staged file, exactly like a key-move-only ledger). Wired in
// from ../init/01.js, so a copy of the checker without that module simply skips it (guarded below).
function stagedRelocations(files = listStagedFiles()) {
  const relocations = stagedCtmRelocations();
  for (const file of keyMoveOnlyLedgers(process.cwd(), files)) relocations.add(file);
  if (typeof S.hashPinRetargetLedgers === 'function') {
    for (const file of S.hashPinRetargetLedgers(process.cwd(), files)) relocations.add(file);
  }
  return relocations;
}

function optionValue(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : null;
}

// The commit-msg half. Same flag shape as tools/doc-status-lint.js, so
// tools/commit-msg-hook.sh can call it the same way:
//
//   node tools/check-isolated-commit.js --check-commit-message <msgFile> --staged-files <listFile> [--repo-root <dir>]
//
// `--staged-files` is a newline-separated list of repo-relative paths (git diff --cached --name-only).
function checkCommitMessageMode(argv) {
  const messageFile = optionValue(argv, '--check-commit-message');
  const listFile = optionValue(argv, '--staged-files');
  if (!messageFile || !listFile) {
    throw new Error('check-isolated-commit: --check-commit-message needs --staged-files <listFile>');
  }
  const repoRoot = optionValue(argv, '--repo-root') || process.cwd();
  const files = fs.readFileSync(listFile, 'utf8').split('\n').map((line) => line.trim()).filter(Boolean);
  let message = '';
  try {
    message = fs.readFileSync(messageFile, 'utf8');
  } catch {
    message = ''; /* expected: an unreadable message file carries no trailer */
  }
  const result = isFreeze.checkCommitMessage(message, files, { cwd: repoRoot, mergeCommit: mergeCommitInProgress(repoRoot) });
  if (!result.ok) {
    console.error(`[G-6] ${result.reason}`);
    process.exitCode = 1;
    return;
  }
  console.log(`[G-6] ${result.reason}`);
}

// The READ-ONLY classification mode the batch integrator spawns (see classifyFiles). It
// prints `{"batchFiles":[...],"followupFiles":[...]}`, exits 0 and stages nothing; the file list is
// the caller's, through the same `--files a,b,c` flag every other mode accepts.
function classifyJsonMode(argv) {
  process.stdout.write(`${JSON.stringify(isFreeze.classifyFiles(resolveFiles(argv)))}\n`);
}

function main(argv = process.argv.slice(2)) {
  if (argv.includes('--check-commit-message')) {
    checkCommitMessageMode(argv);
    return;
  }
  if (argv.includes('--classify-json')) {
    classifyJsonMode(argv);
    return;
  }
  const files = resolveFiles(argv);
  const relocationsForced = argv.includes('--files') || process.env.CTM_TEST_GATE_STAGED_FILES !== undefined;
  // The freeze-ledger proof is read from the real index of whatever work tree this runs in — also
  // under a forced file list, where the caller supplied a fixture repo as cwd.
  const mergeCommit = mergeCommitInProgress();
  const freezeRaises = isFreeze.freezeLedgerRaises(process.cwd(), files, { mergeCommit });
  // The split-move refusal is read from the real index of this work tree as well (the staged rows
  // carry Git's own rename detection, which a --files list cannot). A merge commit is checked like
  // any other: a healthily merged tree carries the manifest WITH its files, so the only merge this
  // refuses is one that would land a ledger naming files nothing holds.
  const splitOrphanMoves = S.orphanedSplitMoves();
  const { ok, reason } = isFreeze.checkIsolatedCommit(files, {
    mergeCommit,
    relocations: relocationsForced ? new Set() : stagedRelocations(files),
    freezeRaises,
    splitOrphanMoves,
  });
  if (!ok) {
    console.error(`[G-6] ${reason}`);
    process.exitCode = 1;
    return;
  }
  console.log(`[G-6] ${reason}`);
}
exports.mergeCommitInProgress = mergeCommitInProgress;
exports.listStagedFiles = listStagedFiles;
exports.resolveFiles = resolveFiles;
exports.unchangedCtmRelocations = unchangedCtmRelocations;
exports.stagedCtmRelocations = stagedCtmRelocations;
exports.parseKeyLine = parseKeyLine;
exports.keysPairExactly = keysPairExactly;
exports.isKeyMoveOnlyDiff = isKeyMoveOnlyDiff;
exports.stagedIdenticalRenames = stagedIdenticalRenames;
exports.retargetRenamedPaths = retargetRenamedPaths;
exports.isRenameRetargetOnlyLedger = isRenameRetargetOnlyLedger;
exports.keyMoveOnlyLedgers = keyMoveOnlyLedgers;
exports.stagedRelocations = stagedRelocations;
exports.optionValue = optionValue;
exports.checkCommitMessageMode = checkCommitMessageMode;
exports.classifyJsonMode = classifyJsonMode;
exports.main = main;
