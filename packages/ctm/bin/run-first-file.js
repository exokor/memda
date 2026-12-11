'use strict';

// The `--run-first-file <path>` carrier. A newline-separated list of REPO-relative test
// paths (blank lines and `#` comments ignored); parsed off the runner's own argv
// rather than in bin/test-cli-args.js so that file, which this module does not own, stays
// untouched, and removed from the argv handed to parseCliArgs so it is never mistaken
// for a test file. Both project runners share this parse/normalize contract --
// packages/ctm/bin/run-test-suite.js and packages/agent/tests/run-hermetic-lib.js --
// so it lives in one module instead of two copies. Split out of run-test-suite.js
// (a lint follow-up) so that runner stays inside its file-size ceiling.
const fs = require('node:fs');
const path = require('node:path');

// This project's own root (packages/ctm/, packages/ctm/ in the OSS export) --
// the same base run-test-suite.js's ROOT resolves to, so the defaults below are
// unchanged by the move.
const ROOT = path.resolve(__dirname, '..');

const RUN_FIRST_USAGE = 'usage: --run-first-file <path> expects a newline-separated list of repo-relative test paths';

function parseRunFirstFileArg(argv) {
  const rest = [];
  let runFirstFile;
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === '--run-first-file') {
      const next = argv[index + 1];
      if (typeof next !== 'string' || !next.trim() || next.startsWith('--')) throw new Error(RUN_FIRST_USAGE);
      runFirstFile = next;
      index += 1;
      continue;
    }
    if (value.startsWith('--run-first-file=')) {
      const next = value.slice('--run-first-file='.length);
      if (!next.trim()) throw new Error(RUN_FIRST_USAGE);
      runFirstFile = next;
      continue;
    }
    rest.push(value);
  }
  return { runFirstFile, argv: rest };
}

// Reads the list and normalizes every entry to THIS project's own root-relative
// form (the launcher's `relativeFile(projectRoot, ...)` shape). Entries that name no
// file under this project's root are dropped -- the list is repo-wide and one runner
// covers one project. A missing list file is a usage error, never a silent empty run.
function readRunFirstFile(filePath, { repoRoot = path.resolve(ROOT, '../..'), projectRoot = ROOT } = {}) {
  let raw;
  try {
    raw = fs.readFileSync(path.resolve(repoRoot, filePath), 'utf8');
  } catch {
    throw new Error(`--run-first-file: cannot read ${filePath}`);
  }
  const out = [];
  const seen = new Set();
  for (const line of raw.split('\n')) {
    const entry = line.trim();
    if (!entry || entry.startsWith('#')) continue;
    const rel = path.relative(projectRoot, path.resolve(repoRoot, entry)).split(path.sep).join('/');
    if (!rel || rel.startsWith('..') || seen.has(rel)) continue;
    seen.add(rel);
    out.push(rel);
  }
  return out;
}

module.exports = {
  RUN_FIRST_USAGE,
  parseRunFirstFileArg,
  readRunFirstFile,
};
