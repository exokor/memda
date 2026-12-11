'use strict';
// Failure identities for a WORKSPACE
// repository's verifier log — the shape a repo with no `packages/ctm` tree produces, which the gate's
// own `[test-gate] >>> <phase>` transcript parser never sees.
//
// WHY A SECOND READER. A workspace repo's verifier runs `npm run test --workspaces --if-present`, so its
// log is npm's per-workspace noise: a `> <pkg>@<ver> test` header, that workspace's own `node:test`
// output (or an UNCAUGHT error before the runner even starts), then npm's `npm error path|workspace|
// command` block naming the directory and the command. There is no gate phase header, no `[test-suite]
// FAILED (N file(s)):` block and no `[lint-parallel] FAIL` row — `train-log-parser.js#parseLogFailures`
// reads none of it, so `identitiesFromLog` returned ZERO identities and `readable: false`, and the fence
// could only ever answer `unclassified_fail` for the whole run. This module names what the log really
// says: one identity per FAILING TEST FILE, and — for a workspace that crashed before it ran a single
// test — one identity for the workspace itself.
//
// PURE: one string in, one array out. No fs, no child process, no clock, no repository. It never throws
// (junk or truncated input yields `[]` or a partial list), so it is safe on the tail of a log the runner
// cut off mid-write.
//
// SHAPES, read from the gate's own capture:
//   * a workspace segment header:  `> @scope/pkg@1.2.3 test`
//   * a failing test row (only inside a `✖ failing tests:` summary):
//                                  `test at tests/link-watch.test.js:315:1`
//   * the workspace's directory:   `npm error path <absolute>/trains/<name>/<wsdir>`
// The segment's directory is the `npm error path` with everything up to and including `/trains/<name>/`
// removed; a test row's key is `<wsdir>/<file as printed>`. A segment that failed with NO test row is
// the workspace itself (`{kind:'workspace', key:'<wsdir>'}`), which the fence holds on — a crash-before-run
// is not a file anybody can re-run on base, so it must never certify a tip as "main's old debt".

// The absolute path prefix the caller passes in (`trainRoot`), or — when it is not — the `/trains/<name>/`
// segment of the path itself. Greedy on the leading side so a path with several `/trains/` components
// (which a real one never has) still resolves to the LAST one.
const TRAIN_PREFIX = /^(?:.*\/)?trains\/[^/]+\/(.+)$/;
// `> @scope/pkg@1.2.3 test` at column 0, ending at the line break. The trailing ` test` is exact: the
// gate's own root header `> @memda/ctm@1.0.0 test:unit` is a DIFFERENT script and must not
// start a workspace segment.
const WORKSPACE_HEADER = /^>\s+(\S+)\s+test\s*$/;
// `npm error path <abs>` — the workspace directory npm failed in. `npm error location` is the same path
// and is deliberately not matched, so one segment yields exactly one directory.
const NPM_ERROR_PATH = /^npm error path\s+(\S.*?)\s*$/;
// The `node:test` failure summary marker. `test at` rows are only meaningful INSIDE this block (a bare
// `test at` in a stack is prose), so the parser tracks whether it has seen the marker in the segment.
const FAILING_TESTS = /^\s*✖ failing tests:\s*$/;
// `test at <file>:<line>:<col>`. `<file>` is relative to the workspace directory (node:test's cwd), so
// the caller prefixes the segment's directory.
const TEST_AT = /^\s*test at\s+(\S+?):\d+:\d+\s*$/;

/**
 * The workspace directory a `npm error path` names, relative to the train root. `trainRoot`, when given,
 * is the exact prefix (including the trailing `/trains/<name>/`); otherwise the prefix is taken from the
 * path itself. `null` when neither yields a non-empty directory — the segment then contributes nothing
 * rather than inventing a key.
 */
function workspaceDirOf(absolutePath, trainRoot) {
  const full = String(absolutePath).replace(/\\/g, '/');
  if (typeof trainRoot === 'string' && trainRoot) {
    const root = trainRoot.replace(/\\/g, '/').replace(/\/+$/, '');
    if (root && full.startsWith(`${root}/`)) return full.slice(root.length + 1);
  }
  const match = TRAIN_PREFIX.exec(full);
  return match ? match[1] : null;
}

/**
 * The identity key for one failing test row: the workspace directory joined with the file node:test
 * printed. An ABSOLUTE `test at` path (a runner that printed a full path) is made relative to the train
 * root instead of being concatenated, so the key never grows a doubled separator.
 */
function testKeyOf(wsdir, file, trainRoot) {
  const cleaned = String(file).replace(/\\/g, '/').replace(/^\.\//, '');
  if (cleaned.startsWith('/')) return workspaceDirOf(cleaned, trainRoot) || cleaned;
  return `${wsdir}/${cleaned}`;
}

/**
 * Split the log into workspace segments at each `> <pkg>@<ver> test` header. Text before the first
 * header (the root script, the lint phase) is not a workspace and is dropped.
 */
function segmentsOf(text, trainRoot) {
  const segments = [];
  let current = null;
  for (const line of text.split('\n')) {
    const header = WORKSPACE_HEADER.exec(line);
    if (header) {
      if (current) segments.push(current);
      current = { workspaceDir: null, testFiles: [], inFailing: false };
      continue;
    }
    if (!current) continue;
    if (current.workspaceDir === null) {
      const pathRow = NPM_ERROR_PATH.exec(line);
      if (pathRow) {
        current.workspaceDir = workspaceDirOf(pathRow[1], trainRoot);
        continue;
      }
    }
    if (FAILING_TESTS.test(line)) {
      current.inFailing = true;
      continue;
    }
    if (current.inFailing) {
      const row = TEST_AT.exec(line);
      if (row) current.testFiles.push(row[1]);
    }
  }
  if (current) segments.push(current);
  return segments;
}

/**
 * The identities a WORKSPACE repo's verifier log names. One `{kind:'test', key:'<wsdir>/<file>'}` per
 * failing test file, deduped by identity key; a failed workspace with NO test row is one
 * `{kind:'workspace', key:'<wsdir>'}`. `phase` is empty for both (there is no gate phase in this log).
 * PURE, and never throws: a `null`/non-string/junk/truncated input yields `[]` or the rows it could read.
 *
 * @param {string} text
 * @param {{trainRoot?: string}} [opts] the prefix (through `/trains/<name>/`) the `npm error path` rows
 *   are relative to; omitted, it is taken from each path.
 * @returns {Array<{kind: string, phase: string, key: string, project: null, detail: string[], reason: null, loadAttributed: boolean}>}
 */
function workspaceNodeTestIdentities(text, opts = {}) {
  const trainRoot = opts && typeof opts.trainRoot === 'string' ? opts.trainRoot : null;
  const source = typeof text === 'string' ? text : (text === undefined || text === null ? '' : String(text));
  const identities = [];
  const seen = new Set();
  const push = (kind, key) => {
    if (!key) return;
    // `kind\0phase\0key` with an empty phase — the exact key `failure-identity.js#identityKey` mints, so
    // the caller's own dedup sees the same string this module did.
    const dedupKey = `${kind}\u0000\u0000${key}`;
    if (seen.has(dedupKey)) return;
    seen.add(dedupKey);
    identities.push({ kind, phase: '', key, project: null, detail: [], reason: null, loadAttributed: false });
  };
  for (const segment of segmentsOf(source, trainRoot)) {
    if (!segment.workspaceDir) continue;
    if (segment.testFiles.length > 0) {
      for (const file of segment.testFiles) push('test', testKeyOf(segment.workspaceDir, file, trainRoot));
    } else {
      push('workspace', segment.workspaceDir);
    }
  }
  return identities;
}

module.exports = { workspaceNodeTestIdentities };
