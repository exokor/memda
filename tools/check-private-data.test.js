'use strict';

// tools/check-private-data.js is a THIN WRAPPER over the ONE engine.
//
// These tests pin the WRAPPER's contract, not the engine's (tests/privacy-*.test.js owns that):
//
//   * exit 0 clean / generic-only, 1 leak, 2 unmeasured-or-PolicyError;
//   * the scan root is PRIVATE_DATA_SCAN_ROOT when set, else this file's repository root, read as
//     its git-TRACKED set (`--tracked`, the wrapper's default: what the repository contains, not the
//     untracked files a dirty worktree carries). Every fixture below is a bare temp directory and so
//     not a checkout at all, so it spells `--tree <root>` -- the explicit path argument -- and a
//     caller's own source flag is what the wrapper passes through;
//   * a tree WITH the export routing registry gets the tools policy, and `--generic-only` is refused
//     there (guard c); a tree WITHOUT it gets the engine's generic policy, which needs a local
//     denylist or an explicit `--generic-only` (guard b);
//   * no output line carries a matched value -- a finding names the path, the line, the check
//     and the rule id, and nothing else. The assertions below grep the whole output for the planted
//     term and the planted home path;
//   * the module exports no matcher, no extension allowlist, no fingerprint helper and no
//     baseline reader, and a stale `.private-data-baseline.json` in the tree suppresses nothing;
//   * `--no-baseline` is an accepted NO-OP (the flag callers still spell) and `--print-baseline`
//     (since removed) prints no document;
//   * `--export` is the tools-only verb: a tree that carries the
//     engine but no export-side scanner refuses it with exit 2 rather than
//     scanning something else, and in this repository `--export --help` is the verb's usage text.
//
// Every fixture lives under os.tmpdir() and every value is synthetic and built from parts; the tree
// the scan reads never contains this repository.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
// This directory is `tools/` here and `tools/` in an export (tools/layout-literal-lint): the one
// resolver owns that name, so the fixture is copied to the same relative place the export would use.
const { binDirName, resolveRepoRoot } = require('../packages/shared/repo-root');

const SCANNER = path.join(__dirname, 'check-private-data.js');
const BIN_DIR = binDirName(__dirname);
const PRIVACY_ENGINE = path.join(__dirname, '..', BIN_DIR, 'privacy');
// The engine's engine-side verb (the export-side scanner), which routes personal: the
// export does not carry it, so only a tree that has the file can check the verb's own usage text.
const EXPORT_VERB = path.join(__dirname, '..', BIN_DIR, 'export', 'scan-private-export.js');
// The routing compiler the engine LOADS a tools policy with (tools/privacy/policy.js requires
// the routing compiler), also personal-routed: its own header calls an oss export "policy-less
// by design", so only a tree that carries this file can load a routing.json policy and report a leak
// from it. A tree that has a routing.json but no compiler is still refused a policy-free scan
// (guard c), which needs the file alone.
const POLICY_COMPILER = path.join(__dirname, '..', BIN_DIR, 'export', 'lib', 'routing.js');
// The scanner's own directory, relative to the repository root (`tools/` here, `tools/` in an
// export). A fixture copies the wrapper and the engine to the same relative places this tree keeps
// them, so the copy's own relative require resolves in either layout.
const SCANNER_DIR = path.relative(resolveRepoRoot(__dirname), __dirname).split(path.sep).join('/');
// The policy document the scanner looks for, relative to the scanned root: the export routing registry.
const ROUTING_SEGMENTS = [BIN_DIR, 'export', 'routing.json'];
const BASELINE_NAME = ['.private-data', 'baseline.json'].join('-');

// Synthetic values, assembled from parts: this test file lives in the repository the tools-side run
// reads, so it must not spell a shape the engine reports.
const PLANTED_TERM = 'zz' + 'plantedterm';
const USER_ROOT = '/Users/' + 'fixtureperson';

/** A throwaway tree. `files` is path -> contents; `denylist` adds the local gitignored term file. */
function tempTree(t, files = {}, { denylist = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'private-data-tree-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    const abs = path.join(root, name);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
  if (denylist !== null) fs.writeFileSync(path.join(root, '.private-data-denylist'), `${denylist}\n`);
  return root;
}

/**
 * Run the scanner the way a caller does: as a child process (the module resolves SCAN_ROOT once, at
 * load), with PRIVATE_DATA_SCAN_ROOT pointed at `root`. A private HOME keeps the machine's own
 * `~/.codex` denylist files out of the fixture's verdict -- the engine reads them through
 * os.homedir(), which honours HOME.
 */
function runScanner(t, root, args = [], scanner = SCANNER) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'private-data-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [scanner, ...args], {
    cwd: root,
    encoding: 'utf8',
    // XDG_CACHE_HOME stays the REAL one: the pinned gitleaks lives in the user cache, while HOME
    // (which the engine's local denylist chain reads) is the fixture's.
    env: {
      ...process.env,
      PRIVATE_DATA_SCAN_ROOT: root,
      HOME: home,
      XDG_CACHE_HOME: process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
    },
  });
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

/** The one-line-per-check summary the engine prints, e.g. `[privacy] terms leak scanned=2 ...`. */
const CHECK_LINE_RE = /^\[privacy\] \w+ (clean|leak|unmeasured) scanned=\d+ findings=\d+ review=\d+$/m;

/** The smallest routing.json the tools policy accepts: four term classes, one term each. */
function fixtureRouting() {
  return {
    version: 2,
    destinations: {
      oss: {
        export: true,
        terms: { error: ['company', 'owner', 'fleet', 'hosted'] },
        hostMap: [['private.example', 'public.example']],
        pathMap: [['tools/', 'tools/'], ['tools/', 'tools/']],
      },
      personal: { terms: {}, mayRequire: ['oss'] },
    },
    rules: [
      { id: 'privacy-engine', dest: 'personal', match: [ROUTING_SEGMENTS.join('/')], reason: 'the policy stays in tools' },
      { id: 'core', dest: 'oss', match: ['**'], reason: 'everything else' },
    ],
    regenerate: [],
    denyTerms: {
      company: [{ name: 'brand', re: PLANTED_TERM }],
      owner: [{ name: 'holder', re: `${PLANTED_TERM}owner` }],
      fleet: [{ name: 'machine', re: `${PLANTED_TERM}fleet` }],
      hosted: [{ name: 'service', re: `${PLANTED_TERM}hosted` }],
    },
    privacy: {
      commitIdentity: { name: 'Fixture Sync', email: 'sync@example.invalid' },
      canaries: [],
      allow: [],
      binaryAllow: [],
      publish: { allow: ['README.md'] },
    },
  };
}

test('a planted denylist term and a planted home path are reported by rule id, never by value', (t) => {
  // the local denylist is a POLICY INPUT -- the engine never reports the file it read its own
  // terms from. So the term it declares is planted in ANOTHER file of the scanned tree, which is
  // where it has to be found, and the denylist file itself must stay out of the report.
  const root = tempTree(t, {
    'notes.md': `an internal note about ${PLANTED_TERM}\n`,
    'leak.md': `the home is ${USER_ROOT}/ws/x\n`,
  }, { denylist: PLANTED_TERM });
  const run = runScanner(t, root, ['--tree', root, '--no-baseline']);

  assert.equal(run.status, 1, `expected a leak\n${run.stdout}${run.stderr}`);
  assert.match(run.stdout, CHECK_LINE_RE, 'the engine one-line-per-check summary is what is printed');
  // The local denylist is a policy term, so the rule id is its `local#<n>` id: the wrapper
  // never names the term itself.
  assert.match(run.stdout, /^notes\.md:1 terms term:local#0 local#0$/m,
    'the denylist term is reported by its policy id, in the file it was planted in');
  assert.match(run.stdout, /pii home-path/, 'the home-path structural rule is the rule id reported');
  assert.match(run.stdout, /^leak\.md:1 pii home-path$/m, 'the finding names the path and the line');
  assert.match(run.stdout, /\[privacy\] verdict leak$/m);
  assert.equal(run.stdout.includes('.private-data-denylist'), false,
    'the policy\'s own input file is never reported as a finding');

  // no line of the report, stdout or stderr, carries a matched value.
  const printed = `${run.stdout}${run.stderr}`;
  assert.equal(printed.includes(PLANTED_TERM), false, 'the report printed the planted term');
  assert.equal(printed.includes(USER_ROOT), false, 'the report printed the planted home path');
  assert.equal(printed.includes('fixtureperson'), false, 'the report printed the home directory name');
});

test('a clean tree with --generic-only exits 0 and its verdict reads generic-only, never clean', (t) => {
  const root = tempTree(t, { 'ok.md': 'nothing to see here\n' });
  const run = runScanner(t, root, ['--tree', root, '--generic-only']);

  assert.equal(run.status, 0, `expected no findings\n${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /\[privacy\] verdict generic-only$/m,
    'a scan with no tools policy behind it may not read as clean');
  assert.match(run.stdout, /\[privacy\] terms clean scanned=1 findings=0/);
});

/** Init a throwaway git repo. `add` maps a path -> contents, force-added to the index (a `.deflake`
 *  path is gitignored in the real repo, and this simulates the `git add -f` a mistake would use). */
function gitRepo(t, add = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'private-data-git-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const run = (args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  const init = run(['init', '-q']);
  assert.equal(init.status, 0, `git init failed: ${init.stderr}`);
  for (const [name, text] of Object.entries(add)) {
    const abs = path.join(root, name);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
    const staged = run(['add', '-f', '--', name]);
    assert.equal(staged.status, 0, `git add failed for ${name}: ${staged.stderr}`);
  }
  return root;
}

test('a git-TRACKED .deflake path is refused before the scan runs (owner rule: local evidence only)', (t) => {
  // The default source is the repository's git-tracked set, so a `.deflake` run log or receipt that
  // reached the index is refused here even without the pre-commit hook -- which is what CI needs.
  const root = gitRepo(t, { 'tests/.deflake/fixture-2026-12-07.log': 'run-log\n' });
  const run = runScanner(t, root, ['--generic-only']);

  assert.equal(run.status, 1, `expected the .deflake refusal\n${run.stdout}${run.stderr}`);
  assert.match(run.stderr, /\.deflake.*local evidence and are never committed/i);
  assert.match(run.stderr, /git rm --cached/, 'the refusal tells the author how to untrack it');
  assert.equal(run.stdout.includes('verdict'), false, 'the scan never runs when the path is refused');
  assert.equal(`${run.stdout}${run.stderr}`.includes('run-log'), false, 'the refused run prints no log content');
});

test('a tracked path merely PREFIXED with .deflake is not refused, and a clean repo scans as before', (t) => {
  // The boundary is a DIRECTORY component: `.deflake-notes.md` is not evidence under `.deflake/`.
  const prefixed = gitRepo(t, { 'tests/.deflake-notes.md': 'a normal tracked note\n' });
  const run = runScanner(t, prefixed, ['--generic-only']);
  assert.equal(run.status, 0, `a prefixed name must not be refused\n${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /\[privacy\] verdict generic-only$/m, 'the ordinary scan still runs');
});


test('a tree with no routing.json and no local denylist is exit 2, with no verdict at all', (t) => {
  const root = tempTree(t, { 'ok.md': 'nothing to see here\n' });
  const run = runScanner(t, root);

  assert.equal(run.status, 2, `expected a PolicyError\n${run.stdout}${run.stderr}`);
  assert.match(run.stderr, /PolicyError/);
  assert.match(run.stderr, /--generic-only/, 'the refusal says which flag makes the run possible');
  assert.equal(run.stdout.includes('verdict'), false, 'an unmeasured run prints no verdict');
});

test('a tree with routing.json gets the tools policy, and --generic-only is refused there (guard c)', (t) => {
  const root = tempTree(t, {
    'notes.md': `an internal note about ${PLANTED_TERM}\n`,
    [ROUTING_SEGMENTS.join('/')]: `${JSON.stringify(fixtureRouting(), null, 2)}\n`,
  });
  // The tools policy is compiled by the routing compiler, which routes personal (the
  // export does not carry it), so only a tree that HAS the compiler can load this policy at all.
  if (fs.existsSync(POLICY_COMPILER)) {
    const tools = runScanner(t, root, ['--tree', root, '--no-baseline']);
    assert.equal(tools.status, 1, `expected a leak\n${tools.stdout}${tools.stderr}`);
    assert.match(tools.stdout, /term:brand/, 'a routing deny term is reported by its policy id');
    assert.equal(`${tools.stdout}${tools.stderr}`.includes(PLANTED_TERM), false, 'the term itself is never printed');
  }

  // Guard c (P1): the tools policy exists in this tree, so a policy-free scan is refused. It reads
  // the policy FILE's existence, not the compiler's, so it holds in both layouts.
  const refused = runScanner(t, root, ['--generic-only']);
  assert.equal(refused.status, 2, `expected the guard-c refusal\n${refused.stdout}${refused.stderr}`);
  assert.match(refused.stderr, /--generic-only is refused/);
});

test('--no-baseline is an accepted no-op: the verdict is the same with and without it', (t) => {
  const root = tempTree(t, { 'leak.md': `the home is ${USER_ROOT}/ws/x\n` }, { denylist: PLANTED_TERM });
  const withFlag = runScanner(t, root, ['--tree', root, '--no-baseline']);
  const without = runScanner(t, root, ['--tree', root]);

  assert.equal(withFlag.status, without.status);
  assert.equal(withFlag.stdout, without.stdout, 'the flag changes neither the verdict nor the report');
  assert.equal(withFlag.status, 1);
});

test('--print-baseline is gone: an ordinary scan, and no fingerprints are printed', (t) => {
  // A stale v2 baseline sits in the tree; nothing may be suppressed by it and no document may be
  // written or printed in its place (the wrapper does not read the file at all).
  const root = tempTree(t, {
    'leak.md': `the home is ${USER_ROOT}/ws/x\n`,
    [BASELINE_NAME]: `${JSON.stringify({ version: 2, fingerprints: ['deadbeef'] }, null, 2)}\n`,
  }, { denylist: PLANTED_TERM });
  const run = runScanner(t, root, ['--tree', root, '--print-baseline']);

  assert.equal(run.status, 1, `the finding survives the stale baseline\n${run.stdout}${run.stderr}`);
  assert.equal(run.stdout.includes('fingerprint'), false, 'no baseline document is printed');
  assert.equal(run.stdout.includes('{'), false, 'nothing JSON-shaped reaches stdout');
  assert.match(run.stdout, /\[privacy\] verdict leak$/m);
});

test('--export needs the tools repository, and in this repository its --help is usage, exit 0', (t) => {
  // `--export` scans an export of HEAD through the TOOLS-only verb
  // the export-side scanner, which the export rewrites away. A tree that carries the
  // engine but not that verb (the destination, or any copy) must refuse the flag with exit 2 --
  // never fall back to scanning the tree it was pointed at. The wrapper and the engine are COPIED
  // out of this checkout, so the fixture really is a repository with <bin dir>/privacy and no
  // the export tooling.
  const root = tempTree(t);
  fs.mkdirSync(path.join(root, SCANNER_DIR), { recursive: true });
  const copied = path.join(root, SCANNER_DIR, 'check-private-data.js');
  fs.copyFileSync(SCANNER, copied);
  fs.cpSync(PRIVACY_ENGINE, path.join(root, BIN_DIR, 'privacy'), { recursive: true });

  const refused = runScanner(t, root, ['--export'], copied);
  assert.equal(refused.status, 2, `a tree with no ${BIN_DIR}/export refuses --export\n${refused.stdout}${refused.stderr}`);
  assert.match(refused.stderr, /--generic-only/, 'the refusal names the flag that makes a scan possible');
  assert.equal(refused.stdout.includes('verdict'), false, 'a refused run prints no verdict');

  // In THIS repository the verb exists, so --export --help is that verb's usage text and exit 0. The
  // verb routes personal, so the export does not carry it: only a tree that HAS the file can check
  // its usage text (derived, not a layout literal).
  if (fs.existsSync(EXPORT_VERB)) {
    const repo = path.resolve(__dirname, '..');
    const help = runScanner(t, repo, ['--export', '--help']);
    assert.equal(help.status, 0, `--export --help is a usage run\n${help.stdout}${help.stderr}`);
    assert.match(help.stdout, new RegExp(`^usage: node ${BIN_DIR}/export/scan-private-export\\.js `, 'm'),
      'a usage line is printed');
  }
});

test('the engine home-path rule covers a non-reserved account, and the value never reaches output', (t) => {
  const root = tempTree(t, { 'leak.md': `home is ${USER_ROOT}/ws/x\n` });
  const run = runScanner(t, root, ['--tree', root, '--generic-only']);

  assert.equal(run.status, 1, `expected a leak\n${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /pii home-path/);
  assert.equal(`${run.stdout}${run.stderr}`.includes('fixtureperson'), false);
});

test('the wrapper exports no matcher, no extension allowlist and no baseline API', () => {
  // In-process on purpose: the module is required, not read as text.
  const wrapper = require('./check-private-data');
  assert.deepEqual(Object.keys(wrapper).sort(), ['CHECKS', 'SCAN_ROOT', 'main']);
  assert.equal(typeof wrapper.CHECKS, 'string');
  assert.equal(typeof wrapper.main, 'function');
  for (const gone of [
    'TEXT_EXTENSIONS', 'SECRET_PATTERNS', 'scanEmails', 'scanLocalPaths', 'scanPrivateTerms',
    'scanSecrets', 'scanRepository', 'loadPrivateTerms', 'loadBaseline', 'applyBaseline',
    'fingerprintsForFindings', 'packageRelativePath', 'baselineDocument', 'BASELINE_VERSION',
  ]) {
    assert.equal(gone in wrapper, false, `${gone} is legacy scanner code and must be deleted`);
  }
  assert.equal(wrapper.CHECKS.includes('private-content'), false,
    'private-content needs a tools-side index; a later --checks (or --index) is how a caller gets it');
});

test('the wrapper does no content I/O and knows no baseline document', () => {
  const text = fs.readFileSync(SCANNER, 'utf8');
  assert.equal(text.includes(BASELINE_NAME), false, `${BASELINE_NAME} must not be read by the wrapper`);
  // The only filesystem read the wrapper owns is the TRACKED-PATH refusal, and it reads no file
  // content: it asks the engine's own git plumbing (`./privacy/git-plumbing`) for `git ls-files`.
  // No file is read, no directory is walked and no git is spawned directly here.
  assert.equal(/readFileSync|readdirSync|execFileSync/.test(text), false, 'the wrapper reads no file content');
  assert.match(text, /require\('\.\/privacy\/git-plumbing'\)/,
    'the tracked-path refusal reads the index through the engine\'s git plumbing');
  // The wrapper must require the engine's own file, `<bin dir>/privacy/cli.js`, spelled relatively
  // from the wrapper's directory (`./privacy/cli` here, `./privacy/cli` in an export). Resolve
  // the specifier the file actually spells, so the pin holds in both layouts without a literal.
  const engineCli = path.join(__dirname, '..', BIN_DIR, 'privacy', 'cli.js');
  // File candidates Node's resolver would try for a relative specifier, compared by real path
  // (no require.resolve of a computed path: that is a dynamic-require site in either layout).
  const engineReal = fs.realpathSync(engineCli);
  const resolvesToEngine = (abs) => [abs, `${abs}.js`, path.join(abs, 'index.js')]
    .some((file) => fs.existsSync(file) && fs.statSync(file).isFile() && fs.realpathSync(file) === engineReal);
  const requiresEngine = [...text.matchAll(/require\(['"](\.[^'"]*)['"]\)/g)]
    .map((match) => path.resolve(path.dirname(SCANNER), match[1]))
    .some(resolvesToEngine);
  assert.equal(requiresEngine, true, `the engine is the one implementation (${path.relative(__dirname, engineCli)})`);
});
