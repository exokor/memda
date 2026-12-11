'use strict';
// The lint chain a TREE carries, in the gate's phase order. Moved out of merge-first.js unchanged
// (that file is at its 1500-line cap); merge-first.js re-exports `LINT_PHASES` and `lintChain`, so
// every caller (`merge-first`, `sync-cli`, the tests) reads the same names it always did.

const fs = require('fs');
const path = require('path');
const failureIdentity = require('./failure-identity');
const { binDirName } = require('@memda/shared/repo-root');

// The bin directory's name in THIS tree (never a literal: the export spells it `tools`).
const BIN_NAME = binDirName(__dirname);
// The gate's own lint phases, in the gate's own order, resolved through the phase table
// `failure-identity` builds from the layout (`ctm-lint`, `memda-lint`, `oss-lint`).
const LINT_PHASES = Object.freeze(['ctm-lint', 'memda-lint', 'oss-lint']);
const LINT_CHAIN_FILE = path.join('lint', 'lint-chain.json');

// A tree carries a lint chain only when that chain's own config is there. The check is async
// (`fs.promises`) because lib/ is main-thread-lint territory and this runs beside a live gate.
async function chainCarried(treeRoot, dir) {
  const base = dir === '.' ? treeRoot : path.join(treeRoot, dir);
  try {
    await fs.promises.stat(path.join(base, LINT_CHAIN_FILE));
    return true;
  } catch (error) {
    /* expected: a project with no lint chain has no lint phase to run — the gate runs none either */
    return false;
  }
}

// The chain this tree carries, in the gate's phase order: `{ phase, dir, cmd }`, where `dir` is the
// project directory (relative to the tree root) and `cmd` is the gate's own spelling, reached from
// inside that directory — `../` once per level, so the command is the same one `npm run lint` runs.
async function lintChain(treeRoot) {
  const chain = [];
  for (const phase of LINT_PHASES) {
    const dir = failureIdentity.PHASE_PROJECT[phase];
    if (dir === undefined) continue;
    if (!(await chainCarried(treeRoot, dir))) continue; // eslint-disable-line no-await-in-loop
    const prefix = dir === '.' ? '' : '../'.repeat(dir.split('/').length);
    chain.push({ phase, dir, cmd: `node ${prefix}${BIN_NAME}/lint-parallel.js --config lint/lint-chain.json` });
  }
  return chain;
}

module.exports = { LINT_PHASES, LINT_CHAIN_FILE, chainCarried, lintChain };
