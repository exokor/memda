'use strict';

// The CTM↔Memda pair protocol's BUMP DISCIPLINE.
//
// WHY. If Memda is restarted alone onto a build whose population-read route requires the
// internal-caller proof, while the running CTM predates the proof sender, every memory read 403'd. The refusal in lib/api/worktrees.js compares ONE
// integer (`version` in packages/shared/ctm-memda-pair-protocol.json), so that integer is only trustworthy if
// a commit that makes Memda require something new from its CTM cannot forget to bump it. This test
// is that enforcement: it counts the `hasInternalCallerProof(` CALL sites in the real memda tree and
// requires the JSON's `proof_gated_call_sites` map to match — so adding a proof-gated call site
// without bumping the version fails here, by name.
//
// The map's keys are the file's path INSIDE the agent package (`api-memda.js`, `http/sync-api.js`),
// never a repository-relative path. The JSON ships as-is in tools but is carried through the OSS
// export's content pass (the brand rename) with no path map, so a repository-relative key
// (`packages/agent/api-memda.js`) would ship as `memda/api-memda.js` — a directory no layout carries —
// while this walk names the exported file `packages/agent/api-memda.js`. An agent-relative key is
// the one spelling both layouts agree on: the export respells the key and the file name by the same
// rule, so the walk's own relative path matches it.
//
// Comments and string/template/regex literals are MASKED with the repo's shared tokenizer
// (tools/lib/lint-mask.js, the same maskNonCode used by tools/source-slice.js and several lints) before
// counting: a documented example inside a comment or a log string must not read as a call site.
//
// Tier: unit. No process is spawned, no port is bound, no temp file is created.
// Run from the repo root as one file of the root suite, e.g.
// node tools/with-test-slots.js --phase root-full -- node --test tests/ctm-memda-pair-protocol.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { maskNonCode } = require('../tools/lib/lint-mask');
const { resolveRepoRoot, resolveAgentDir } = require('../packages/shared/repo-root');
const { projectDirs } = require('../tools/lib-repo-layout');

// Every layout name comes from the tree's own resolvers (layout-literal-lint): the OSS export
// renames the agent directory to `packages/agent` and the shared directory to `packages/shared`, and
// both members of the pair map to the SAME payload directory there. Nothing here spells a layout.
const REPO_ROOT = resolveRepoRoot(__dirname);
const SHARED_DIRS = projectDirs(REPO_ROOT);
const SHARED_DIR = path.join(REPO_ROOT, SHARED_DIRS['shared-storage']);
const AGENT_DIR = resolveAgentDir(__dirname);
const SHARED_LEAF = path.basename(SHARED_DIR);

const PAIR_NAME = 'ctm-memda-pair-protocol';
const PAIR_JSON = path.join(SHARED_DIR, `${PAIR_NAME}.json`);
const PAIR_JS = path.join(SHARED_DIR, `${PAIR_NAME}.js`);
// The agent package's own copy. The export path map sends both <agent>/shared/ and <shared>/ to the
// SAME payload directory, so there the two members are one file: absent means collapsed, which is
// satisfied by construction (see the parity lint's own note in tools/lint-shared-copy-parity.js).
const PAIR_TWINS = [PAIR_JSON, PAIR_JS].map((file) => path.join(AGENT_DIR, SHARED_LEAF, path.basename(file)));

// The briefed failure text, with the JSON's own repo-relative spelling spliced in — 'packages/shared/…' here,
// 'packages/shared/…' in the export.
const PAIR_JSON_REL = `${projectDirs(REPO_ROOT)['shared-storage']}/${PAIR_NAME}.json`;
const BUMP_MESSAGE = `proof-gated call sites changed: bump ${PAIR_JSON_REL} version and update proof_gated_call_sites`;

// The definition itself is not a call site: `function hasInternalCallerProof(req, token) {` matches
// the call shape, so the module that DEFINES the proof is excluded by path, exactly as the brief
// specifies. Tests are excluded because they call the real predicate on synthetic requests.
const DEFINITION_PATH = path.join(AGENT_DIR, SHARED_LEAF, 'internal-caller-proof.js');
const SKIP_DIR_NAMES = new Set(['node_modules', '.git']);
const isTestDirName = (name) => name === 'tests' || name.startsWith('tests-');

const CALL_PATTERN = /\bhasInternalCallerProof\s*\(/g;

function walkJsFiles(dir, relDir, files) {
  if (!fs.existsSync(dir)) return files;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIR_NAMES.has(entry.name)) continue;
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (isTestDirName(entry.name)) continue;
      walkJsFiles(path.join(dir, entry.name), rel, files);
      continue;
    }
    if (!entry.isFile() || path.extname(entry.name) !== '.js') continue;
    const abs = path.join(dir, entry.name);
    if (abs === DEFINITION_PATH) continue;
    files.push({ abs, rel });
  }
  return files;
}

// { '<agent-relative file>': <call-site count> } over the whole memda tree — the key is the path
// INSIDE the agent package, so it carries no directory the export renames and no prefix the two
// layouts spell differently. `rootDir` is a seam for a synthetic tree (the detection half);
// the real assertion below reads the real tree.
//
// The JSON is a shared payload beside this test, so the export carries it through its content pass
// and nothing else: a key spelled `<agent dir>/api-memda.js` there would be brand-renamed to
// `memda/api-memda.js` (a directory no layout carries) instead of path-mapped to
// `packages/agent/api-memda.js`. An AGENT-RELATIVE key is the one spelling both layouts agree on: the
// export's brand rename respells the key and the file's own name by the SAME rule, so
// `api-memda.js` -> `api-memda.js` on both sides and the walk's own `rel` matches it exactly.
function scanProofGatedCallSites(rootDir = AGENT_DIR) {
  const counts = {};
  for (const { abs, rel } of walkJsFiles(rootDir, '', [])) {
    let source;
    try {
      source = fs.readFileSync(abs, 'utf8');
    } catch {
 /* expected: the tree can change under the walk (a build output racing the scan); a file that
 vanished carries no call site, and the next run re-reads the tree. */
      continue;
    }
 // maskNonCode blanks comment/string/template/regex contents IN PLACE (offsets preserved), so a
 // call site quoted in a comment or a log message can never be counted as code.
    const code = maskNonCode(source);
    const matches = code.match(CALL_PATTERN);
    if (!matches || matches.length === 0) continue;
    counts[rel] = matches.length;
  }
  return counts;
}

function readPairJson() {
  return JSON.parse(fs.readFileSync(PAIR_JSON, 'utf8'));
}

test('the pair protocol version is a positive integer and the twins are byte-identical', () => {
  const pair = readPairJson();
  assert.ok(
    Number.isSafeInteger(pair.version) && pair.version > 0,
    `${PAIR_JSON_REL} version must be a positive safe integer, got ${JSON.stringify(pair.version)}`,
  );
  assert.ok(
    Array.isArray(pair.requires) && pair.requires.length > 0,
    'the JSON must name what Memda requires of its CTM in `requires` (the human half of the bump)',
  );
  const pairs = [[PAIR_JSON, PAIR_TWINS[0]], [PAIR_JS, PAIR_TWINS[1]]];
  for (const [canonical, twin] of pairs) {
    if (!fs.existsSync(twin)) continue; // one payload copy in this layout (see PAIR_TWINS above)
    assert.ok(
      fs.readFileSync(canonical).equals(fs.readFileSync(twin)),
      `${path.relative(REPO_ROOT, twin)} must be a byte-identical copy of ${path.relative(REPO_ROOT, canonical)}`,
    );
  }
});

test('proof_gated_call_sites matches the real memda tree', () => {
 // Self-check of the scanner: the map is built from the tree, so a scanner that stopped matching
 // anything must fail loudly instead of agreeing with an empty expectation.
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pair-protocol-scan-'));
  try {
    assert.deepEqual(scanProofGatedCallSites(emptyRoot), {}, 'an empty tree has no call sites');
    fs.mkdirSync(path.join(emptyRoot, 'http'), { recursive: true });
    fs.writeFileSync(path.join(emptyRoot, 'http', 'fixture.js'), '// hasInternalCallerProof(req, token)\nconst s = \'hasInternalCallerProof(\';\nfunction f(req) { return hasInternalCallerProof(req, \'t\'); }\n');
    assert.deepEqual(
      scanProofGatedCallSites(emptyRoot),
 // Keys are the path inside the scanned tree (see scanProofGatedCallSites). The comment and the
 // two string literals above are masked; only the real call counts.
      { 'http/fixture.js': 1 },
      'the scanner must count masked CODE only — comments and string literals never count',
    );
  } finally {
    fs.rmSync(emptyRoot, { recursive: true, force: true });
  }

  const pair = readPairJson();
  assert.deepEqual(scanProofGatedCallSites(), pair.proof_gated_call_sites, BUMP_MESSAGE);
});
