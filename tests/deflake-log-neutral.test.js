'use strict';

// Neutral deflake evidence (routing rule `deflake-evidence`).
//
// A `.deflake/**` log is cited by quarantine.json and shipped by an export, so it may not carry the
// writer's home directory, host name, login name or a company term. tools/deflake-log-sanitize.js
// now neutralizes at the writer, and this file holds the two halves of the guard:
//
// * the unit half drives `neutralizeLog` with SYNTHETIC identities only -- never this machine's
// real home, hostname or login name -- and pins idempotence, the boundary rules and the things
// that must NOT move (TAP test names, repo-relative paths, tallies, timestamps);
// * the tree half runs the same `--check` logic over every checked-in `.deflake/**` file, so the
// one-time scrub cannot silently regress and a newly written log cannot land un-neutralized.
//
// The tree half is RED until the lead runs the one-time scrub
// (`node tools/deflake-log-sanitize.js --scrub packages/ctm/tests/.deflake tests/.deflake
// packages/agent/tests/.deflake`); its failure message is the offender census, not a bug in this file.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { execFileSync, spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const { binScript, binDirName } = require('../packages/shared/repo-root');
const { sanitizedGitEnv } = require('../tools/git-test-env');
const { makeHookFixture, runHook, sh } = require('./helpers/fast-precommit-hook-fixture');
const {
  neutralizeLog, neutralTmpPrefix, checkNeutral, loadDenyTerms, defaultOptions,
  checkStagedNeutral, isDeflakePath,
} = require('../tools/deflake-log-sanitize');

const DEFLAKE_DIRS = ['packages/ctm/tests/.deflake', 'tests/.deflake', 'packages/agent/tests/.deflake'];

// The two cases below pin the token-boundary matcher (tools/privacy/match.js) and the term
// source (tools/privacy/policy.js's
// loadPolicy, so neither is tied to the export tree any more -- `tools/privacy/**` routes OSS and
// ships. The bin directory NAME still differs per layout ('bin' in tools, 'tools' in the export)
// and is resolved through the repo's own resolver; the cases SKIP with that reason only on a tree
// that legitimately lacks the file they pin.
const BIN_DIR = binDirName(__dirname);
const absentFromTree = (file, what) => (fs.existsSync(file) ? false : `${what} is tools-only: no ${path.relative(REPO_ROOT, file)} in this tree`);
const TERM_MATCH_JS = path.join(REPO_ROOT, BIN_DIR, 'privacy', 'match.js');
const ROUTING_JSON = path.join(REPO_ROOT, BIN_DIR, 'export', 'routing.json');

// Synthetic identities: a home, a host (with its short and mDNS forms), a login and two terms, none
// of which is this machine's. A fixture that leaked the real values would still pass locally and
// fail on every other machine, so the values here are deliberately fictional.
const SYNTHETIC = {
  repoRoot: '/srv/ci/build/repo',
  tmpRoot: '/srv/ci/build/repo/work/tmp',
  homeDir: '/Users/example-ada',
  hostNames: ['Builder-01.example.net'],
  userNames: ['ada'],
  terms: [
    { name: 'sample-owner-name', kind: 'company', re: 'initech', joinCamel: true },
    { name: 'sample-compound', kind: 'company', re: 'samplecorp' },
  ],
};

test('roots are replaced longest first, so a nested temp root keeps its own token', () => {
  const text = [
    'repo=/srv/ci/build/repo/ctm-project/tests/.deflake/sample.log',
    'tmp=/srv/ci/build/repo/work/tmp/deflake-run.abc',
 // The pre-existing sanitizeDeflakeOutput contract is a LITERAL substring replacement (that is
 // what lets a root holding regex metacharacters be replaced verbatim), so a path that merely
 // begins with the root text is replaced as well. Kept as-is here: this change adds identities,
 // it does not re-spell the two roots.
    'neighbor=/srv/ci/build/repox',
  ].join('\n');
  assert.equal(
    neutralizeLog(text, SYNTHETIC),
    [
      'repo=<repo>/ctm-project/tests/.deflake/sample.log',
      'tmp=<tmpdir>/deflake-run.abc',
      'neighbor=<repo>x',
    ].join('\n'),
  );
});

test('a platform temp scratch path carries no rule of its own, so a root NEIGHBOR stays literal', () => {
 // The same contract packages/ctm/tests-integration/run-test-suite-args.test.js pins: the
 // two roots are replaced as literal strings and nothing else in that shape moves. If a
 // `/private/tmp` rule were ever added back, this fixture's neighbor path would drift and that
 // integration test would fail -- which is exactly how this case was found.
  const options = {
    ...SYNTHETIC,
    repoRoot: '/private/tmp/ctrScratch01/repo[ab]+',
    tmpRoot: '/private/tmp/ctrScratch01/tmp[cd]+',
  };
  const text = [
    'root=/private/tmp/ctrScratch01/repo[ab]+/x',
    'tmp=/private/tmp/ctrScratch01/tmp[cd]+/y',
    'root-neighbor=/private/tmp/ctrScratch01/repoa+',
    'tmp-neighbor=/private/tmp/ctrScratch01/tmpc+',
  ].join('\n');
  assert.equal(
    neutralizeLog(text, options),
    [
      'root=<repo>/x',
      'tmp=<tmpdir>/y',
      'root-neighbor=/private/tmp/ctrScratch01/repoa+',
      'tmp-neighbor=/private/tmp/ctrScratch01/tmpc+',
    ].join('\n'),
  );
});

test('the canonical /tmp root is the same rule whatever this machine\'s tmpRoot is', (t) => {
 // os.tmpdir() is /var/folders/<...>/T on macOS and /tmp on Linux, and tools/deflake.sh hands the
 // writer `${TMPDIR:-/tmp}`. A literal temp path in a checked-in log would then be "neutral" on one
 // OS and "not neutral" on the other, so `/tmp` is a temp root on BOTH -- and the guard must
 // produce one answer for one fixture whichever tmpRoot it is run with.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deflake-neutral-tmp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fixture = [
    'scratch=/tmp/x',
    'cwd=/tmp',
    'private=/private/tmp/x',
    'var=/var/tmp/x',
    'nested=/srv/ci/work/tmp/x',
    'prefix=/tmpfoo',
    'already=<tmpdir>/x',
    'already-under=<tmpdir>/tmp/x',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'dirty.log'), `${fixture}\n`);

  const runs = ['/tmp', '/var/folders/zz/abc/T'].map((tmpRoot) => ({
    tmpRoot,
    text: neutralizeLog(fixture, { ...SYNTHETIC, tmpRoot }),
    check: checkNeutral([dir], { repoRoot: SYNTHETIC.repoRoot, tmpRoot }),
  }));
  const [slashTmp, foldersTmp] = runs;

  assert.deepEqual(
    slashTmp.check.offenders,
    foldersTmp.check.offenders,
    'the offender list may not depend on os.tmpdir()',
  );
  assert.equal(slashTmp.check.scanned, 1);
  assert.equal(slashTmp.text, foldersTmp.text, 'the neutral form may not depend on os.tmpdir()');
  assert.equal(slashTmp.text, [
    'scratch=<tmpdir>/x',
    'cwd=<tmpdir>',
    'private=/private/tmp/x',
    'var=/var/tmp/x',
    'nested=/srv/ci/work/tmp/x',
    'prefix=/tmpfoo',
    'already=<tmpdir>/x',
    'already-under=<tmpdir>/tmp/x',
  ].join('\n'));

 // End of text is a boundary too: `cwd=/tmp` has nothing after the root to bound it.
  assert.equal(neutralizeLog('cwd=/tmp', { ...SYNTHETIC, tmpRoot: '/tmp' }), 'cwd=<tmpdir>');
 // Idempotent, including the `<tmpdir>` the rule itself wrote: `/tmp/tmp/x` keeps its nested
 // `tmp` name and a second pass is a no-op.
  for (const run of runs) {
    assert.equal(neutralizeLog(run.text, { ...SYNTHETIC, tmpRoot: run.tmpRoot }), run.text);
  }
  const nested = neutralizeLog('scratch=/tmp/tmp/x', { ...SYNTHETIC, tmpRoot: '/tmp' });
  assert.equal(nested, 'scratch=<tmpdir>/tmp/x');
  assert.equal(neutralizeLog(nested, { ...SYNTHETIC, tmpRoot: '/tmp' }), nested);
});

test('neutralTmpPrefix is the same /tmp rule for a caller predicting the writer\'s output', () => {
  assert.equal(neutralTmpPrefix('/tmp/ctm-deflake-base-x/repoa+'), '<tmpdir>/ctm-deflake-base-x/repoa+');
  assert.equal(neutralTmpPrefix('/tmp'), '<tmpdir>');
 // A machine whose tmpdir is not /tmp: nothing to do, and the /private/tmp subpath is not the root.
  assert.equal(
    neutralTmpPrefix('/var/folders/zz/abc/T/ctm-deflake-base-x/repoa+'),
    '/var/folders/zz/abc/T/ctm-deflake-base-x/repoa+',
  );
  assert.equal(neutralTmpPrefix('/private/tmp/x'), '/private/tmp/x');
  assert.equal(neutralTmpPrefix('/tmpfoo'), '/tmpfoo');
});

test('the owner home and any /Users/<name> or /home/<name> prefix become ~', () => {
  const text = 'self=/Users/example-ada/src/project other=/Users/example-bob/work lin=/home/example-carol/src neutral=/Users/<user>/x';
  assert.equal(
    neutralizeLog(text, SYNTHETIC),
    'self=~/src/project other=~/work lin=~/src neutral=/Users/<user>/x',
  );
});

test('the host name, its short form and its .local / .lan spellings become <host>, on token boundaries', () => {
  const text = [
    'full=Builder-01.example.net',
    'short=builder-01',
    'mdns=builder-01.local',
    'lan=Builder-01.lan',
    'embedded=ctm-builder-01-4987',
    'not-a-token=notbuilder-01',
  ].join('\n');
  assert.equal(
    neutralizeLog(text, SYNTHETIC),
    [
      'full=<host>',
      'short=<host>',
      'mdns=<host>',
      'lan=<host>',
      'embedded=ctm-<host>-4987',
      'not-a-token=notbuilder-01',
    ].join('\n'),
  );
});

test('the login name becomes <user> only as a standalone token', () => {
  const text = 'owner=ada, path=adam/x plain=ada bare=ada';
  assert.equal(
    neutralizeLog(text, SYNTHETIC),
    'owner=<user>, path=adam/x plain=<user> bare=<user>',
  );
});

test('deny terms are redacted on the repository token-boundary rule', {
 // A term's boundary semantics (the camel-step exception, the type change to Upper) live in
 // the engine's own matcher, tools/privacy/match.js, so this case can only run where it is.
  skip: absentFromTree(TERM_MATCH_JS, "the repository's ONE token-boundary rule"),
}, () => {
  const text = 'a=initech b=InitechCo c=samplecorp d=sampleCorp e=xinitech';
  assert.equal(
    neutralizeLog(text, SYNTHETIC),
    'a=<redacted> b=<redacted>Co c=<redacted> d=sampleCorp e=xinitech',
  );
});

test('neutralization is idempotent', () => {
  const dirty = [
    '/srv/ci/build/repo/work/tmp/deflake-run.abc',
    '/Users/example-ada/src/project/.claude/worktrees/x',
    '/Users/example-bob/private',
    'host=Builder-01.local owner=ada',
    'company=initech and InitechCo',
  ].join('\n');
  const once = neutralizeLog(dirty, SYNTHETIC);
  assert.notEqual(once, dirty, 'the fixture must actually be dirty');
  assert.equal(neutralizeLog(once, SYNTHETIC), once);
});

test('a clean evidence log is byte-identical: test names, repo paths, tallies and timestamps survive', () => {
  const clean = [
    'META: strict-first-attempt; fresh=no-cache; quarantine=disabled; rerun=disabled; load=off',
    '=== run 1/3: PASS (2026-11-05T10:11:12Z) ===',
    'TAP version 13',
    '# Subtest: replay row 16: mkdir -p <repo>/ctm-project/tests/.deflake',
    'ok 1 - replay row 16: mkdir -p <repo>/ctm-project/tests/.deflake',
    '  duration_ms: 12.5',
    '1..1',
    '# tests 1',
    '# pass 1',
    '# fail 0',
    'TALLY: 3/3 passed, 0/3 failed, 0/3 incomplete',
  ].join('\n');
  assert.equal(neutralizeLog(clean, SYNTHETIC), clean);
});

test('a dirty log keeps everything but the identity strings', () => {
  const dirty = [
    '=== run 1/1: PASS (2026-11-05T10:11:12Z) ===',
    'ok 1 - replay row 7: cat > /Users/example-ada/src/project/.claude/worktrees/x/log',
    'TALLY: 1/1 passed, 0/1 failed, 0/1 incomplete',
  ].join('\n');
  const neutral = neutralizeLog(dirty, SYNTHETIC);
  assert.match(neutral, /=== run 1\/1: PASS \(2026-11-05T10:11:12Z\) ===/);
  assert.match(neutral, /ok 1 - replay row 7: cat > ~\/src\/project\/\.claude\/worktrees\/x\/log/);
  assert.match(neutral, /TALLY: 1\/1 passed, 0\/1 failed, 0\/1 incomplete/);
  assert.doesNotMatch(neutral, /\/Users\//);
});

test('a key-shaped secret is redacted to <redacted-token> under every named form', () => {
 // The shape a CTM startup banner prints: the run's own access token in a `?token=` URL and again
 // as an `Auth token:` line (packages/ctm/tests/.deflake/client-build-info-e2e-*.log).
  const hex = '9a7c513d1962110feffeefe4f711630058f6d8e7fbf2df87f833c94430788de2';
  const text = [
    `Remote: http://127.0.0.1:42832/?token=${hex}`,
    `Auth token: ${hex}`,
    `curl -H "Authorization: Bearer ${hex}"`,
    'Secret=abcdefghijklmnopqrstuvwxyz0123456789',
    'API key: sk-abcdefghijklmnopqrstuvwx',
    `quoted key="${hex}"`,
  ].join('\n');
  assert.equal(neutralizeLog(text, SYNTHETIC), [
    'Remote: http://127.0.0.1:42832/?token=<redacted-token>',
    'Auth token: <redacted-token>',
    'curl -H "Authorization: Bearer <redacted-token>"',
    'Secret=<redacted-token>',
    'API key: <redacted-token>',
    'quoted key="<redacted-token>"',
  ].join('\n'));
});

test('the key-shaped-secret rule leaves unlabelled digests, git shas and short values alone', () => {
 // "Do not let it touch sha256/sha1 digests or git shas that are evidence": those are bare hex,
 // never preceded by one of the names, so the rule cannot see them at all.
  const sha = '9a7c513d1962110feffeefe4f711630058f6d8e7fbf2df87f833c94430788de2';
  const clean = [
    `sha256: ${sha}`,
    'tree=4b825dc642cb6eb9a060e54bf8d69288fbee4904',
    `commit ${sha}`,
    `not-a-secret-name=monkey=${'a'.repeat(24)}`,
  ].join('\n');
  assert.equal(neutralizeLog(clean, SYNTHETIC), clean);
 // The threshold: a short value is not a secret, and one more character than the bound is.
  const nineteen = `token=${'a'.repeat(19)}`;
  assert.equal(neutralizeLog(nineteen, SYNTHETIC), nineteen);
  assert.equal(neutralizeLog(`token=${'a'.repeat(20)}`, SYNTHETIC), 'token=<redacted-token>');
 // Idempotent: `<redacted-token>` is not itself a value of any of those names.
  const once = neutralizeLog(`Auth token: ${'b'.repeat(64)}`, SYNTHETIC);
  assert.equal(once, 'Auth token: <redacted-token>');
  assert.equal(neutralizeLog(once, SYNTHETIC), once);
});

test('the sanitizer is the only writer of a run body in tools/deflake.sh', () => {
  const source = fs.readFileSync(binScript('deflake.sh', __dirname), 'utf8');
  assert.match(source, /deflake-log-sanitize\.js" --in-place "\$ROOT" "\$\{TMPDIR:-\/tmp\}" "\$BODY_LOG"/);
  assert.match(source, /cat "\$BODY_LOG"/);
  assert.doesNotMatch(source, /deflake-log-sanitize\.js[^\n]*"\$RUN_LOG"/);
});

// The same rule for the export-layout proof producer (`tools/export-layout-deflake.js`, the newer writer
// added in ). Its log is checked-in evidence too, but it once wrote `SOURCE.repo` raw -- the
// writer's home/worktree path -- so it must route its text through the SAME `neutralizeLog` the bodies
// above use, with the same two roots, rather than write the built lines directly.
const EXPORT_PRODUCER_JS = path.join(REPO_ROOT, BIN_DIR, 'export-layout-deflake.js');

test('the export-layout proof producer writes its log through the sanitizer too', {
  skip: absentFromTree(EXPORT_PRODUCER_JS, 'the export-layout proof producer'),
}, () => {
  const source = fs.readFileSync(binScript('export-layout-deflake.js', __dirname), 'utf8');
  assert.match(source, /require\('\.\/deflake-log-sanitize'\)/);
  assert.match(source, /neutralizeLog\(/);
  assert.match(source, /defaultOptions\(/);
 // The write names the neutralized text, never the raw built `lines` array.
  assert.doesNotMatch(source, /writeFileSync\(logPath, `\$\{lines\.join/);
});

// Regression. The producer above wrote `SOURCE.repo` as the RAW repo root, so a proof log
// produced from a worktree under the home directory carried that home path into checked-in evidence --
// exactly the shape the tree guard below rejects. It now routes the finished text through the same
// sanitizer, so the log it writes is already neutral and the release fence (`exportProofVerdict`) still
// reads it: `SOURCE.selectedFile` and the `=== run i/N: PASS` lines are untouched by every rule.
test('the export-layout proof producer writes a neutral log from a root under the home dir', (t) => {
  const exportDeflake = require('../tools/export-layout-deflake');
  const releaseGuard = require('../tools/quarantine-release-guard');
  const file = 'tests-integration/oss-routed-fixture.test.js';
  const ran = [{ tools: file, mapped: 'tools/tests-integration/oss-routed-fixture.test.js', status: 0, pass: 1, fail: 0 }];
  const cliOut = (result) => JSON.stringify({ code: 0, ran, failures: [], skipped: false, ...result }, null, 2) + '\n';
 // A root UNDER the home dir, exactly like a developer's worktree -- the raw writer spelled it.
  const root = fs.mkdtempSync(path.join(os.homedir(), 'deflake-export-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const result = exportDeflake.runCampaign({
    file, runs: 3, root, date: '20261130',
    run: () => ({ status: 0, stdout: cliOut({}) }),
    out: { write() {} },
  });
  const text = fs.readFileSync(result.logPath, 'utf8');
 // No home spelling survives, and the writer's OWN option set is a no-op on what it wrote.
  assert.ok(!text.includes(os.homedir()), text);
  assert.equal(neutralizeLog(text, { ...defaultOptions(root, os.tmpdir()) }), text, text);
 // The guard reads the same bytes as this file's proof: selectedFile and the PASS runs are intact.
  assert.equal(releaseGuard.exportProofVerdict(text, file).ok, true, text);
  const source = text.split('\n')[1];
  assert.match(source, /^SOURCE: \{"phase":"export-layout","selectedFile":"tests-integration\/oss-routed-fixture\.test\.js","repo":"<repo>","rev":"HEAD"\}$/, source);
});

test('routing.json deny terms reach the default option set', {
  skip: absentFromTree(ROUTING_JSON, "routing.json's deny terms"),
}, () => {
  const terms = loadDenyTerms(REPO_ROOT);
  assert.ok(terms.length >= 8, `expected routing.json denyTerms, got ${terms.length}`);
 // Coverage, derived from the denylist rather than pinned to a count or to one class's flag
 // values: EVERY declared term reaches the option set, under its own class and with its own `re`
 // spelling. The per-term `joinCamel` VALUE is the source tree's business (an address may
 // legitimately be a token term) and is pinned by the synthetic case below, so a real row that
 // changes its spelling cannot turn this file red.
  const declared = JSON.parse(fs.readFileSync(ROUTING_JSON, 'utf8')).denyTerms;
  for (const [kind, rows] of Object.entries(declared)) {
    if (kind.startsWith('_')) continue;
    for (const row of rows) {
      assert.ok(terms.some((term) => term.kind === kind && term.re === row.re),
        `routing.json ${kind} term "${row.name}" did not reach the option set`);
    }
  }
  assert.ok(terms.every((term) => typeof term.joinCamel === 'boolean'), 'every term carries the option the matcher reads');
});

// A review-only term (routing.json privacy.reviewTerms, severity 'review') is listed by the scan
// and never blocks, so it must not become a redaction rule here either: when it did, adding the
// session-token review term turned this file's tree guard red on 12 untouched evidence logs.
test('routing.json review terms never reach the deny set', {
  skip: absentFromTree(ROUTING_JSON, "routing.json's review terms"),
}, () => {
  const reviewRows = JSON.parse(fs.readFileSync(ROUTING_JSON, 'utf8')).privacy?.reviewTerms || [];
  const terms = loadDenyTerms(REPO_ROOT);
  for (const row of reviewRows) {
    assert.ok(!terms.some((term) => term.re === row.re), `review term "${row.name}" reached the deny set`);
  }
});

// The `joinCamel` flag belongs to the TERM, not to its class (tools/privacy/policy.js:242): a row
// declaring it matches a joined spelling too, a row omitting it matches on token boundaries only.
// Proved on SYNTHETIC terms in a temp tools root, so the flag's propagation is pinned by data this
// test owns and never by the private denylist's current rows.
test('a term\'s own joinCamel flag survives the policy loader', {
  skip: absentFromTree(ROUTING_JSON, "routing.json's deny terms"),
}, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deflake-policy-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
 // Built from parts: no real term value appears in this fixture or its assertion.
  const joined = 'joined' + '-owner';
  const token = 'token' + '-owner';
  const routing = path.join(root, BIN_DIR, 'export', 'routing.json');
  fs.mkdirSync(path.dirname(routing), { recursive: true });
  fs.writeFileSync(routing, `${JSON.stringify({
    version: 2,
    destinations: {
      oss: { export: true, terms: { error: ['owner'] }, hostMap: [['private.example', 'public.example']] },
      personal: { terms: {}, mayRequire: ['oss'] },
    },
    rules: [
      { id: 'privacy-engine', dest: 'personal', match: [path.join(BIN_DIR, 'export', 'routing.json'), path.join(BIN_DIR, 'privacy', '**')], reason: 'the policy stays in tools' },
      { id: 'core', dest: 'oss', match: ['**'], reason: 'everything else' },
    ],
    regenerate: [],
    denyTerms: {
      owner: [
        { name: 'fixture-joined', re: joined, joinCamel: true },
        { name: 'fixture-token', re: token },
      ],
    },
    privacy: {
      commitIdentity: { name: 'Fixture Sync', email: 'sync@example.invalid' },
      allow: [],
      binaryAllow: [],
      publish: { allow: ['README.md'] },
    },
  }, null, 2)}\n`);

  const owner = loadDenyTerms(root).filter((term) => term.kind === 'owner');
  assert.deepEqual(owner.map((term) => [term.re, term.joinCamel]), [[joined, true], [token, false]],
    'the row that declares joinCamel keeps it; the row that omits it is a token term');
});

// The term source is the engine's loadPolicy, not a private
// parse of routing.json. On a tree with no routing.json that is GUARD B's generic policy, so the
// writer still redacts the local gitignored denylist -- the destination's only term list -- and
// never falls back to a term matcher of its own.
test('destination mode: the local denylist reaches the writer through the generic policy (guard b)', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deflake-generic-policy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const localTerm = 'local' + '-evidence' + '-term';
  fs.writeFileSync(path.join(root, '.private-data-denylist'), `# a comment\n${localTerm}\n`);

  const terms = loadDenyTerms(root);
  const found = terms.filter((term) => term.re === localTerm);
  assert.deepEqual(found.map((term) => [term.kind, term.joinCamel]), [['local', false]],
    'the local term comes back with the policy\'s own class');

 // ... and the writer redacts it, exactly as it redacts a routing term.
  const text = `note=${localTerm} host=Builder-01.example.net`;
  assert.equal(neutralizeLog(text, { ...SYNTHETIC, terms: found }), 'note=<redacted> host=<host>');
});

// --- the tree guard ----------------------------------------------------------------------------

test('every checked-in .deflake/** file is neutral (run the one-time scrub first)', () => {
 // The tools tree carries the maintainers' evidence logs; the public tree routes them to the private
 // destination and carries none until a contributor runs tools/deflake.sh, so only the tools tree (the
 // one that holds the routing file) must have the full evidence set. Any log that IS present is
 // checked either way.
  const toolsTree = fs.existsSync(ROUTING_JSON);
  const dirs = DEFLAKE_DIRS.map((dir) => path.join(REPO_ROOT, dir)).filter((dir) => toolsTree || fs.existsSync(dir));
  if (toolsTree) for (const dir of dirs) assert.ok(fs.existsSync(dir), `missing evidence directory ${dir}`);
  if (dirs.length === 0) return;
  const { offenders, scanned } = checkNeutral(dirs, { repoRoot: REPO_ROOT, tmpRoot: os.tmpdir() });
  if (toolsTree) assert.ok(scanned >= 900, `expected the checked-in evidence tree, scanned only ${scanned} file(s)`);
  if (offenders.length) {
    const sample = offenders.slice(0, 5).map((file) => path.relative(REPO_ROOT, file));
    assert.fail(
      `${offenders.length} of ${scanned} checked-in .deflake file(s) are not neutral; `
      + `run: node tools/deflake-log-sanitize.js --scrub ${DEFLAKE_DIRS.join(' ')}\n  `
      + sample.join('\n  '),
    );
  }
});

test('the --scrub CLI neutralizes with the same tmp root the tree guard checks with', (t) => {
 // Regression: `--scrub` once ran with no repo/tmp root, rewrote 0 files, and left this host's
 // TMPDIR path in checked-in logs that the guard above (tmpRoot: os.tmpdir()) still rejected.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deflake-scrub-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'run.log');
  fs.writeFileSync(log, `# [db] Backup created: ${path.join(fs.realpathSync(os.tmpdir()), 'x-AbCdEf', 'db.bak')}\n`);
  assert.equal(checkNeutral([dir], { repoRoot: REPO_ROOT, tmpRoot: fs.realpathSync(os.tmpdir()) }).offenders.length, 1);
  const out = require('node:child_process').execFileSync(process.execPath, [binScript('deflake-log-sanitize.js', __dirname), '--scrub', dir], { encoding: 'utf8' });
  assert.match(out, /scrubbed 1 of 1 file\(s\)/);
  assert.equal(checkNeutral([dir], { repoRoot: REPO_ROOT, tmpRoot: fs.realpathSync(os.tmpdir()) }).offenders.length, 0);
});

// --- the commit-time refusal (tools/pre-commit-hook.sh + `--check-staged`) -------------------------
//
// Quarantine-release commits once checked in export-layout proof logs written by an old,
// non-neutral writer, and the tree guard above redded main three times. The writer is fixed; these
// cases pin the missing commit-time refusal, so a non-neutral log can never reach main again. Every
// fixture repo is a throwaway under os.tmpdir(), removed in t.after, and every git/child spawn goes
// through tools/git-test-env.js.

const SANITIZER = binScript('deflake-log-sanitize.js', __dirname);

/** A throwaway git repo; `git(...)` runs against it with a sanitized environment. */
function makeRepo(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'deflake-staged-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...sanitizedGitEnv(), GIT_CONFIG_GLOBAL: '/dev/null', HOME: root };
  const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'fixture@example.com');
  git('config', 'user.name', 'Fixture');
  return { root, env, git };
}

/** Write `content` at repo-relative `rel`, creating parent directories. */
function writeFile(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

/** The real `--check-staged` CLI over `root`, in its own process with a sanitized env (so a leaked
 * GIT_INDEX_FILE from a hook-running test can never point it at the real repo). */
function runCheckStaged(root) {
  return spawnSync(process.execPath, [SANITIZER, '--check-staged', '--repo', root], {
    env: sanitizedGitEnv(),
    encoding: 'utf8',
  });
}

// `.deflake` is a DIRECTORY component wherever it appears; a `.deflake`-prefixed sibling is not.
test('isDeflakePath matches `*/.deflake/*` or `.deflake/*` and nothing else', () => {
  for (const hit of ['.deflake/a.log', 'tests/.deflake/a.log', 'a/b/.deflake/c/d.log', 'pkg/tests/.deflake/x']) {
    assert.equal(isDeflakePath(hit), true, hit);
  }
  for (const miss of ['notes.deflake/a.log', '.deflakemanifest.json', 'x/.deflake', 'tests/.deflakes/a.log', '']) {
    assert.equal(isDeflakePath(miss), false, miss);
  }
});

// (a) a neutral staged log passes; (d) no .deflake path staged is a no-op -- even beside a
// `.deflake`-prefixed sibling, which is NOT a match.
test('--check-staged passes a neutral staged log and is a no-op when no .deflake path is staged', (t) => {
  const { root, git } = makeRepo(t);
  writeFile(root, 'tests/.deflake/clean.log', 'ok 1 - replay row 1\n# pass 1\n');
  writeFile(root, 'notes.deflake/keep.log', `owner=${os.homedir()} host=${os.hostname()}\n`);
  writeFile(root, 'docs/readme.md', '# notes\n');
  git('add', '-A');

  const result = runCheckStaged(root);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /1 staged \.deflake file\(s\) neutral/, result.stdout);
});

// (b) a staged log whose SOURCE line carries the owner home is refused, with the exact fix command.
test('--check-staged refuses a staged log carrying the owner home and prints the --scrub command', (t) => {
  const { root, git } = makeRepo(t);
 writeFile(root, 'tests/.deflake/proof.log', `SOURCE: {"repo":"${os.homedir()}/src/project/worktrees/x"}\nok 1 - x\n`);
  git('add', 'tests/.deflake/proof.log');

  const result = runCheckStaged(root);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /not neutral: tests\/\.deflake\/proof\.log/, result.stdout);
  assert.match(result.stdout, /fix: node tools\/deflake-log-sanitize\.js --scrub packages\/ctm\/tests\/\.deflake tests\/\.deflake packages\/agent\/tests\/\.deflake/, result.stdout);
  assert.match(result.stdout, /git add the scrubbed files/, result.stdout);
});

// (c) the verdict reads the INDEX, not the worktree: a file scrubbed in the working tree but not
// re-staged is still refused. This is the exact release-commit shape the guard redded main on.
test('--check-staged reads the staged blob: a scrubbed-but-unstaged log is still refused', (t) => {
  const { root, git } = makeRepo(t);
 writeFile(root, 'tests/.deflake/proof.log', `SOURCE: {"repo":"${os.homedir()}/src/project"}\n`);
  git('add', 'tests/.deflake/proof.log');
 // Scrub the WORKTREE file only -- the staged blob is untouched.
  writeFile(root, 'tests/.deflake/proof.log', 'SOURCE: {"repo":"<repo>"}\n');

  const result = runCheckStaged(root);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /not neutral: tests\/\.deflake\/proof\.log/, result.stdout);
});

// An alternate index (what `git commit <paths>` and some hook runners write) is the one judged.
test('--check-staged judges the index GIT_INDEX_FILE names, not the default one', (t) => {
  const { root, env, git } = makeRepo(t);
  writeFile(root, 'docs/readme.md', '# notes\n');
  git('add', 'docs/readme.md');
  git('commit', '-q', '-m', 'seed');
 // Stage a dirty log ONLY into an alternate index (`git add` under GIT_INDEX_FILE).
  writeFile(root, 'tests/.deflake/proof.log', `note=${os.homedir()}\n`);
  const altIndex = path.join(root, 'alt-index');
  execFileSync('git', ['read-tree', 'HEAD'], { cwd: root, env: { ...env, GIT_INDEX_FILE: altIndex } });
  execFileSync('git', ['add', 'tests/.deflake/proof.log'], { cwd: root, env: { ...env, GIT_INDEX_FILE: altIndex } });

 // The default index carries no .deflake path -> no-op; the alternate index is refused.
  const dflt = runCheckStaged(root);
  assert.equal(dflt.status, 0, dflt.stdout + dflt.stderr);
  const alt = spawnSync(process.execPath, [SANITIZER, '--check-staged', '--repo', root], {
    env: { ...sanitizedGitEnv(), GIT_INDEX_FILE: altIndex }, encoding: 'utf8',
  });
  assert.equal(alt.status, 1, alt.stdout + alt.stderr);
  assert.match(alt.stdout, /tests\/\.deflake\/proof\.log/, alt.stdout);
});

// The in-process entry point agrees with the CLI (one function, two callers).
test('checkStagedNeutral reports the same offenders the CLI does', (t) => {
  const { root, git } = makeRepo(t);
  writeFile(root, 'tests/.deflake/clean.log', 'ok 1 - x\n');
  writeFile(root, 'tests/.deflake/dirty.log', `repo=${os.homedir()}\n`);
  git('add', '-A');
  const verdict = checkStagedNeutral({ repoRoot: root, tmpRoot: os.tmpdir(), gitIndexFile: '' });
  assert.deepEqual(verdict.offenders, ['tests/.deflake/dirty.log']);
  assert.equal(verdict.scanned, 2);
});

// A non-text blob is never judged, exactly as the tree walk skips one.
test('--check-staged skips a non-text staged blob, as the tree walk does', (t) => {
  const { root, git } = makeRepo(t);
  fs.mkdirSync(path.join(root, 'tests/.deflake'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tests/.deflake/blob.log'), Buffer.from([0x41, 0x00, 0x42, 0x0a]));
  git('add', 'tests/.deflake/blob.log');
  const result = runCheckStaged(root);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

// A repo the writer cannot read is a refusal, never a silent pass.
test('--check-staged fails closed when the repo cannot be read', () => {
  const missing = path.join(os.tmpdir(), `deflake-absent-repo-${process.pid}-${Date.now()}`);
  const result = spawnSync(process.execPath, [SANITIZER, '--check-staged', '--repo', missing], {
    env: sanitizedGitEnv(), encoding: 'utf8',
  });
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
});

// The hook wires the refusal in at the SOURCE level (deflake-out): `.deflake` is local,
// gitignored evidence and is never committed, so the hook greps the staged ADDED/MODIFIED set for a
// `.deflake` DIRECTORY component and blocks the commit outright. The neutral-log check this replaced
// (which shelled out to `deflake-log-sanitize.js --check-staged`) is moot -- nothing under `.deflake`
// may be staged at all -- so the hook no longer consults the writer.
test('tools/pre-commit-hook.sh refuses any staged .deflake path at the source level', () => {
  const hook = fs.readFileSync(binScript('pre-commit-hook.sh', __dirname), 'utf8');
  assert.match(hook, /\[pre-commit\] blocked: tests\/\.deflake is local evidence and is never committed/,
    'the hook block names the finding');
  assert.ok(hook.includes("grep -E '(^|/)\\.deflake/'"),
    'the block matches a `.deflake` DIRECTORY component (the same boundary isDeflakePath applies)');
  assert.doesNotMatch(hook, /--check-staged --repo "\$ROOT"/,
    'the hook no longer runs the now-moot staged neutral check');
});

// End to end: the REAL hook refuses a commit that stages a `.deflake` path -- with OR without the
// sanitizer writer present (the check no longer depends on it) -- and admits one that stages none,
// including a `.deflake`-prefixed SIBLING, which is not evidence under the directory.
test('the real hook refuses a staged .deflake path regardless of the writer', (t) => {
  const staged = makeHookFixture(t);
  const rel = 'tests/.deflake/evidence.log';
  fs.mkdirSync(path.join(staged.root, 'tests/.deflake'), { recursive: true });
  fs.writeFileSync(path.join(staged.root, rel), 'ok 1 - x\n');
  sh(staged.root, ['git', 'add', rel], staged.env);

  const refused = runHook(staged.root, staged.env);
  assert.equal(refused.status, 1, refused.out);
  assert.match(refused.out, /\[pre-commit\] blocked: tests\/\.deflake is local evidence and is never committed/, refused.out);

  // The same staged path is refused just the same once the writer IS present: the writer is irrelevant.
  fs.copyFileSync(binScript('deflake-log-sanitize.js', __dirname), path.join(staged.root, BIN_DIR, 'deflake-log-sanitize.js'));
  const refusedWithWriter = runHook(staged.root, staged.env);
  assert.equal(refusedWithWriter.status, 1, refusedWithWriter.out);
  assert.match(refusedWithWriter.out, /\[pre-commit\] blocked: tests\/\.deflake is local evidence and is never committed/, refusedWithWriter.out);
});

test('the real hook admits a commit that stages no .deflake path', (t) => {
  const { root, env } = makeHookFixture(t);
  fs.writeFileSync(path.join(root, 'plain.md'), '# plain\n');
  // A `.deflake`-prefixed sibling is NOT evidence under the directory, so it is admitted too.
  fs.mkdirSync(path.join(root, 'notes.deflake'), { recursive: true });
  fs.writeFileSync(path.join(root, 'notes.deflake', 'keep.log'), 'ok 1 - not evidence\n');
  sh(root, ['git', 'add', 'plain.md', 'notes.deflake/keep.log'], env);

  const result = runHook(root, env);
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /\[pre-commit\] deflake: no staged \.deflake\/\*\* path is ever committed/, result.out);
});

// ------------------------------------------------------------------------------------------------
// AN ATTEMPT THAT NEVER STARTED A TEST IS NOT RUN.
//
// Under host load the export-layout phase can spend its whole run on setup, come back with the broker's
// own `exit 3` (ADMISSION_EXIT_CODE, tools/test-slot-broker/init/03.js), or never select the named file at
// all. `judgeRun` used to grade all of that `FAIL`, so a campaign of pure host-load noise read exactly
// like a file that failed: ten FAILs, no quarantine evidence, and a release ruled out. It is NOT RUN --
// nothing about the file was proved, so it is never a pass, never a failure, never counted in the
// pass/fail ratio, and the campaign RETRIES it inside `--retry-budget` extra attempts so it still aims
// for `--runs` JUDGED attempts. A campaign that judged fewer than `--runs` writes NO receipt and exits
// non-zero ("no receipt", never a release). A JUDGED failure is untouched: still a FAIL, still counted,
// never retried.
const EXPORT_FIXTURE_FILE = 'tests-integration/oss-routed-fixture.test.js';
const EXPORT_FIXTURE_MAPPED = 'tools/tests-integration/oss-routed-fixture.test.js';
// The phase's own `--json` object. Pretty-printed, because `parseJsonResult` looks for a line that is
// exactly `{` and then parses from there to the end of the output (a nested `{` line never matches).
const exportCliJson = (result) => `${JSON.stringify({
  code: 0, dir: '/tmp/export', selected: [], notRun: [], ran: [], failures: [], timings: {}, skipped: false, ...result,
}, null, 2)}\n`;
const exportRanEntry = (status) => ({ tools: EXPORT_FIXTURE_FILE, mapped: EXPORT_FIXTURE_MAPPED, status, pass: status === 0 ? 1 : 0, fail: status === 0 ? 0 : 1 });
const exportParsed = (result) => ({ code: 0, ran: [], failures: [], skipped: false, ...result });

test('the export-layout judge names a not-run attempt, and a judged failure stays a failure', {
  skip: absentFromTree(EXPORT_PRODUCER_JS, 'the export-layout proof producer'),
}, () => {
  const { judgeRun } = require('../tools/export-layout-deflake');
  const notRun = (reason) => ({ ok: false, notRun: true, reason });
 // exit 3 with NO parseable result: the phase proved nothing about anything (an admission expiry, an
 // offline cache miss, a vanished export root). The old rule called this `no json` -> FAIL.
  assert.deepEqual(judgeRun(null, 3, EXPORT_FIXTURE_FILE), notRun('inconclusive (exit 3)'));
 // the phase exited 3 although it did report the named file as selected and run
  assert.deepEqual(judgeRun(exportParsed({ ran: [exportRanEntry(0)] }), 3, EXPORT_FIXTURE_FILE), notRun('inconclusive (exit 3)'));
 // the phase skipped itself even though the file is in `ran`
  assert.deepEqual(judgeRun(exportParsed({ ran: [exportRanEntry(0)], skipped: true }), 3, EXPORT_FIXTURE_FILE), notRun('inconclusive (exit 3)'));
 // THIS file's own runner entry carries the skip convention (another file's failure set the exit code)
  assert.deepEqual(judgeRun(exportParsed({ code: 1, ran: [exportRanEntry(3)] }), 1, EXPORT_FIXTURE_FILE), notRun('inconclusive (exit 3)'));
 // the named file was never selected: exit 0 is NOT RUN (only a failure of the named file is a failure)
  assert.deepEqual(
    judgeRun(exportParsed({ ran: [{ tools: 'tests-integration/other-oss.test.js', mapped: 'tools/tests-integration/other-oss.test.js', status: 0 }] }), 0, EXPORT_FIXTURE_FILE),
    notRun('not run'),
  );
 // ... and so is exit 3 with an empty selection (the phase-wide code wins the reason it is named by)
  assert.deepEqual(judgeRun(exportParsed({ ran: [] }), 3, EXPORT_FIXTURE_FILE), notRun('inconclusive (exit 3)'));
 // A JUDGED failure is a failure: never `notRun`, so the campaign counts it and never retries it.
  const failed = judgeRun(exportParsed({
    code: 1, ran: [exportRanEntry(1)], failures: [{ tools: EXPORT_FIXTURE_FILE, mapped: EXPORT_FIXTURE_MAPPED, status: 1 }],
  }), 1, EXPORT_FIXTURE_FILE);
  assert.deepEqual(failed, { ok: false, reason: 'failed' });
  assert.equal(failed.notRun, undefined);
 // A crash with no JSON at all is a judged failure too -- ONLY exit 3 is the "proved nothing" code.
 // With no termination facts the reason still names the exit code (it used to be a bare `no json`).
  assert.deepEqual(judgeRun(null, 0, EXPORT_FIXTURE_FILE), { ok: false, reason: 'no json (exit 0)' });
  assert.deepEqual(judgeRun(null, 7, EXPORT_FIXTURE_FILE), { ok: false, reason: 'no json (exit 7)' });
 // A genuine pass is unchanged.
  assert.deepEqual(judgeRun(exportParsed({ ran: [exportRanEntry(0)] }), 0, EXPORT_FIXTURE_FILE), { ok: true, othersFailed: 0 });
});

test('--retry-budget is a non-negative integer and defaults to the stated constant', {
  skip: absentFromTree(EXPORT_PRODUCER_JS, 'the export-layout proof producer'),
}, () => {
  const { parseArgs, DEFAULT_RETRY_BUDGET } = require('../tools/export-layout-deflake');
  assert.equal(DEFAULT_RETRY_BUDGET, 2);
  assert.equal(parseArgs(['--file', EXPORT_FIXTURE_FILE]).retryBudget, DEFAULT_RETRY_BUDGET);
  assert.equal(parseArgs(['--file', EXPORT_FIXTURE_FILE, '--retry-budget', '0']).retryBudget, 0);
  assert.equal(parseArgs(['--file', EXPORT_FIXTURE_FILE, '--retry-budget', '5']).retryBudget, 5);
 // A negative or non-integer budget is a usage error -- never a silent default, never a silent 0.
  assert.match(parseArgs(['--file', EXPORT_FIXTURE_FILE, '--retry-budget', '-1']).error, /--retry-budget must be a non-negative integer/);
  assert.match(parseArgs(['--file', EXPORT_FIXTURE_FILE, '--retry-budget', 'x']).error, /--retry-budget must be a non-negative integer/);
});

test('a not-run attempt is retried, the campaign still earns its receipt, and the TALLY says so', {
  skip: absentFromTree(EXPORT_PRODUCER_JS, 'the export-layout proof producer'),
}, (t) => {
  const { runCampaign } = require('../tools/export-layout-deflake');
  const { exportProofVerdict } = require('../tools/quarantine-release-guard');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deflake-r1e-mixed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const attempts = [];
  const result = runCampaign({
    file: EXPORT_FIXTURE_FILE, runs: 3, retryBudget: 2, root: dir, date: '20261201',
 // The rev is injected so the receipt minting does not depend on this process's git environment; the
 // receipt's git facts are covered by the producer's own test in the CTM suite.
    resolve: () => 'a'.repeat(40),
    run: (run) => {
      attempts.push(run.attempt);
 // attempt 1: the phase could not judge (exit 3) -- NOT RUN, retried; the rest pass.
      return run.attempt === 1
        ? { status: 3, stdout: exportCliJson({ ran: [] }) }
        : { status: 0, stdout: exportCliJson({ ran: [exportRanEntry(0)] }) };
    },
    out: { write() {} },
  });
  assert.deepEqual(attempts, [1, 2, 3, 4], 'one extra attempt replaces the not-run one, so 3 runs are JUDGED');
  assert.equal(result.status, 0, 'a retried not-run attempt must not turn the campaign red');
  assert.equal(result.passed, 3);
  assert.equal(result.failed, 0);
  assert.equal(result.notRun, 1);
  const text = fs.readFileSync(result.logPath, 'utf8');
  assert.match(text, /=== run 1\/3: NOT RUN \(inconclusive \(exit 3\);/);
  assert.doesNotMatch(text, /=== run \d+\/\d+: FAIL \(/);
  assert.match(text, /TALLY: 3\/3 passed, 0\/3 failed, 1 not run/);
 // The release fence reads the SAME bytes: three PASS runs and no FAIL run, so the proof stands.
  assert.deepEqual(exportProofVerdict(text, EXPORT_FIXTURE_FILE), { ok: true, passes: 3 });
  assert.equal(result.receipt.written, true, JSON.stringify(result.receipt));
});

test('a campaign that judged nothing writes no receipt and exits non-zero', {
  skip: absentFromTree(EXPORT_PRODUCER_JS, 'the export-layout proof producer'),
}, (t) => {
  const { runCampaign } = require('../tools/export-layout-deflake');
  const { exportProofVerdict } = require('../tools/quarantine-release-guard');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deflake-r1e-none-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let attempts = 0;
  const result = runCampaign({
    file: EXPORT_FIXTURE_FILE, runs: 3, retryBudget: 1, root: dir, date: '20261201',
    resolve: () => 'b'.repeat(40),
    run: () => { attempts += 1; return { status: 3, stdout: exportCliJson({ ran: [] }) }; },
    out: { write() {} },
  });
  assert.equal(attempts, 4, 'runs + retryBudget physical attempts when every one is not run');
  assert.equal(result.status, 1, 'no judged pass may ever be read as green');
  assert.equal(result.passed, 0);
  assert.equal(result.failed, 0);
  assert.equal(result.notRun, 4);
  assert.equal(result.receipt.written, false, 'an all-not-run campaign mints no receipt');
  const text = fs.readFileSync(result.logPath, 'utf8');
  assert.doesNotMatch(text, /=== run \d+\/\d+: PASS \(/);
  assert.match(text, /TALLY: 0\/3 passed, 0\/3 failed, 4 not run/);
 // The fence refuses the log as "not enough proof", never as "the file failed".
  assert.deepEqual(exportProofVerdict(text, EXPORT_FIXTURE_FILE), { ok: false, reason: 'short' });
});

test('--retry-budget 0 makes a not-run attempt final, and the CLI says NOT RUN, never FAIL', {
  skip: absentFromTree(EXPORT_PRODUCER_JS, 'the export-layout proof producer'),
}, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deflake-r1e-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
 // A stub phase CLI in this test's own temp dir: its own silent. `main` runs it through the producer's
 // default child path, so this covers parseArgs -> the campaign -> the summary line and the exit code.
  const stub = path.join(dir, 'stub-export-cli.js');
  fs.writeFileSync(stub, `process.stdout.write(${JSON.stringify(exportCliJson({ ran: [] }))});process.exit(3);\n`);
  const res = spawnSync(process.execPath, [
    EXPORT_PRODUCER_JS, '--file', EXPORT_FIXTURE_FILE, '--repo', dir, '--date', '20261201',
    '--runs', '1', '--retry-budget', '0', '--cli', stub,
  ], { encoding: 'utf8' });
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /\[export-layout-deflake\] NOT RUN 0\/1 /, res.stdout);
  assert.doesNotMatch(res.stdout, /\[export-layout-deflake\] (PASS|FAIL) /, res.stdout);
  const log = fs.readFileSync(path.join(dir, 'tests', '.deflake', `oss-routed-fixture-export-20261201.log`), 'utf8');
  assert.match(log, /=== run 1\/1: NOT RUN \(inconclusive \(exit 3\);/);
  assert.match(log, /TALLY: 0\/1 passed, 0\/1 failed, 1 not run/);
});

// ------------------------------------------------------------------------------------------------
// A NO-JSON RESULT NAMES ITS CAUSE, and the single-file proof runs ONE file.
//
// `judgeRun` used to fold every no-JSON outcome (a maxBuffer overflow, a timeout SIGTERM, a signal kill,
// a spawn error) into a bare `no json`, so a hung or overflowing proof read as an unexplained crash. The
// cause is named now, and overflow / signal / spawn error are FAIL lines (only exit 3 stays NOT RUN).
// `defaultRun` also passes the phase CLI `--only-named`, so a single-file proof is not widened to the
// whole quarantine union.
test('judgeRun names a signal kill, an overflow, a timeout and a spawn error, never a bare `no json`', {
  skip: absentFromTree(EXPORT_PRODUCER_JS, 'the export-layout proof producer'),
}, () => {
  const { judgeRun, CHILD_MAX_BUFFER_BYTES } = require('../tools/export-layout-deflake');
 // A child killed by a signal (spawnSync: status null, signal set, no error).
  assert.deepEqual(judgeRun(null, null, EXPORT_FIXTURE_FILE, { signal: 'SIGKILL' }), { ok: false, reason: 'killed by SIGKILL' });
 // A maxBuffer overflow (spawnSync: error.code ENOBUFS). The reason names the cap it ran under.
  assert.deepEqual(judgeRun(null, null, EXPORT_FIXTURE_FILE, { signal: 'SIGTERM', error: { code: 'ENOBUFS' }, maxBuffer: 4096 }),
    { ok: false, reason: 'maxBuffer overflow (4096)' });
 // ...and falls back to the default cap when the run carried none.
  assert.deepEqual(judgeRun(null, null, EXPORT_FIXTURE_FILE, { error: { code: 'ENOBUFS' } }),
    { ok: false, reason: `maxBuffer overflow (${CHILD_MAX_BUFFER_BYTES})` });
 // A timeout kill (spawnSync: error.code ETIMEDOUT, signal SIGTERM).
  assert.deepEqual(judgeRun(null, null, EXPORT_FIXTURE_FILE, { signal: 'SIGTERM', error: { code: 'ETIMEDOUT' } }),
    { ok: false, reason: 'timeout (signal SIGTERM)' });
 // A spawn error (spawnSync: error.code, no signal).
  assert.deepEqual(judgeRun(null, null, EXPORT_FIXTURE_FILE, { error: { code: 'ENOENT' } }),
    { ok: false, reason: 'spawn error ENOENT' });
 // None of them is a bare `no json`; and exit 3 stays NOT RUN whatever the termination facts say.
  assert.deepEqual(judgeRun(null, 3, EXPORT_FIXTURE_FILE, { signal: 'SIGKILL' }), { ok: false, notRun: true, reason: 'inconclusive (exit 3)' });
 // A parseable result WINS over the termination facts: the new reasons only apply with no JSON.
  assert.deepEqual(judgeRun(exportParsed({ ran: [exportRanEntry(0)] }), 0, EXPORT_FIXTURE_FILE, { signal: 'SIGKILL' }),
    { ok: true, othersFailed: 0 });
});

test('defaultRun records a SIGKILLed child\'s signal separately and the campaign FAIL names it', {
  skip: absentFromTree(EXPORT_PRODUCER_JS, 'the export-layout proof producer'),
}, (t) => {
  const { defaultRun, runCampaign, CHILD_MAX_BUFFER_BYTES } = require('../tools/export-layout-deflake');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deflake-r2-signal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stub = path.join(dir, 'stub-kill.js');
  fs.writeFileSync(stub, 'process.kill(process.pid, "SIGKILL");\n');
 // The run itself: status is numeric (1) for compatibility, signal and error are separate fields.
  const run = defaultRun({ root: dir, rev: 'HEAD', file: EXPORT_FIXTURE_FILE, cli: stub });
  assert.equal(run.status, 1);
  assert.equal(run.signal, 'SIGKILL');
  assert.equal(run.error, null);
  assert.equal(run.maxBuffer, CHILD_MAX_BUFFER_BYTES);
 // ...and through the campaign: a FAIL line whose reason names the signal.
  let err = '';
  const result = runCampaign({
    file: EXPORT_FIXTURE_FILE, runs: 1, retryBudget: 0, root: dir, date: '20261203',
    run: defaultRun, cli: stub, resolve: () => 'HEAD', out: { write: (s) => { err += s; } },
  });
  assert.equal(result.status, 1);
  assert.equal(result.failed, 1);
  const text = fs.readFileSync(result.logPath, 'utf8');
  assert.match(text, /=== run 1\/1: FAIL \(killed by SIGKILL; .* signal SIGKILL, /, text);
  assert.match(err, /killed by SIGKILL/);
});

test('a child that overruns maxBuffer reads `maxBuffer overflow`, never `no json` (small cap injected)', {
  skip: absentFromTree(EXPORT_PRODUCER_JS, 'the export-layout proof producer'),
}, (t) => {
  const { runCampaign } = require('../tools/export-layout-deflake');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deflake-r2-overflow-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stub = path.join(dir, 'stub-flood.js');
  fs.writeFileSync(stub, `process.stdout.write('x'.repeat(200000));process.exit(1);\n`);
  const result = runCampaign({
    file: EXPORT_FIXTURE_FILE, runs: 1, retryBudget: 0, root: dir, date: '20261203', maxBuffer: 4096,
    cli: stub, resolve: () => 'HEAD', out: { write() {} },
  });
  assert.equal(result.status, 1);
  assert.equal(result.failed, 1);
  const text = fs.readFileSync(result.logPath, 'utf8');
  assert.match(text, /=== run 1\/1: FAIL \(maxBuffer overflow \(4096\);/, text);
  assert.doesNotMatch(text, /no json/);
});

test('a spawn error (nonexistent exec path) reads `spawn error <code>`, never `no json`', {
  skip: absentFromTree(EXPORT_PRODUCER_JS, 'the export-layout proof producer'),
}, (t) => {
  const { runCampaign } = require('../tools/export-layout-deflake');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deflake-r2-spawnerr-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const result = runCampaign({
    file: EXPORT_FIXTURE_FILE, runs: 1, retryBudget: 0, root: dir, date: '20261203',
    execPath: path.join(dir, 'no-such-node-binary'), resolve: () => 'HEAD', out: { write() {} },
  });
  assert.equal(result.status, 1);
  assert.equal(result.failed, 1);
  const text = fs.readFileSync(result.logPath, 'utf8');
  assert.match(text, /=== run 1\/1: FAIL \(spawn error ENOENT;/, text);
  assert.doesNotMatch(text, /no json/);
});

test('defaultRun passes the phase CLI --only-named (single-file proof, no quarantine union)', {
  skip: absentFromTree(EXPORT_PRODUCER_JS, 'the export-layout proof producer'),
}, (t) => {
  const { defaultRun } = require('../tools/export-layout-deflake');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deflake-r2-onlynamed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
 // A stub that echoes its own argv as JSON, so the exact child spelling is observable.
  const stub = path.join(dir, 'stub-argv.js');
  fs.writeFileSync(stub, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n');
  const run = defaultRun({ root: dir, rev: 'HEAD', file: EXPORT_FIXTURE_FILE, cli: stub });
  assert.ok(run.stdout.includes('--only-named'), run.stdout);
  assert.deepEqual(JSON.parse(run.stdout), ['--repo', dir, '--rev', 'HEAD', '--only-named', '--file', EXPORT_FIXTURE_FILE, '--json']);
});

test('a non-passing run\'s raw stdout+stderr is kept neutral beside the proof log and named on stderr', {
  skip: absentFromTree(EXPORT_PRODUCER_JS, 'the export-layout proof producer'),
}, (t) => {
  const { runCampaign } = require('../tools/export-layout-deflake');
 // A root UNDER the home dir: the raw child output carries that home path, and the evidence file must
 // be neutralized exactly as the proof log is.
  const dir = fs.mkdtempSync(path.join(os.homedir(), 'deflake-r2-evidence-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stub = path.join(dir, 'stub-fail.js');
  fs.writeFileSync(stub, `process.stdout.write('selected from ${path.join(dir, 'secret')}\\n');process.stderr.write('child stderr ${dir}\\n');process.exit(1);\n`);
  let err = '';
  const result = runCampaign({
    file: EXPORT_FIXTURE_FILE, runs: 1, retryBudget: 0, root: dir, date: '20261203',
    cli: stub, resolve: () => 'HEAD', out: { write: (s) => { err += s; } },
  });
  assert.equal(result.status, 1);
  const evidencePath = `${result.logPath.replace(/\.log$/, '')}.run1.stderr.log`;
  assert.ok(fs.existsSync(evidencePath), `evidence file beside the log: ${evidencePath}`);
  const raw = fs.readFileSync(evidencePath, 'utf8');
  assert.ok(raw.includes('child stderr'), raw);
 // The raw bytes are neutralized: no home spelling survives, and the writer's own option set is a no-op.
  assert.ok(!raw.includes(os.homedir()), raw);
  assert.equal(neutralizeLog(raw, { ...defaultOptions(dir, os.tmpdir()) }), raw);
 // ...and the stderr report names the file.
  assert.ok(err.includes(evidencePath), err);
 // A PASSING campaign writes no evidence file.
  const passStub = path.join(dir, 'stub-pass.js');
  fs.writeFileSync(passStub, `process.stdout.write(${JSON.stringify(exportCliJson({ ran: [exportRanEntry(0)] }))});\n`);
  const pass = runCampaign({
    file: EXPORT_FIXTURE_FILE, runs: 1, retryBudget: 0, root: dir, date: '20261204',
    cli: passStub, resolve: () => 'HEAD', out: { write() {} },
  });
  assert.equal(pass.status, 0);
  assert.ok(!fs.existsSync(`${pass.logPath.replace(/\.log$/, '')}.run1.stderr.log`), 'a passing run keeps no raw evidence');
});

// ------------------------------------------------------------------------------------------------
// BATCH MODE -- ONE phase-CLI invocation proves N files.
//
// Proving 56 files one at a time is 168 export builds (10-25 h). With `--batch` (opt-in; the default
// path is unchanged) each attempt makes ONE phase-CLI invocation naming every file still being proved
// (`--only-named --file f1 --file f2 ... --json`), then judges EACH file from that one JSON object with
// the same `judgeRun`, and writes each file's own proof log and receipt in exactly the single-file format
// the release guard scans. These cases drive `runBatch` with a fake runner (the same seam the
// `runCampaign` cases above use) and count the invocations -- the whole point of the mode -- plus one case
// that runs the REAL `defaultRun` against a fake CLI to pin the `--file` repetition on the child argv.
// Moved here from the CTM landing suite's generated `init/02.js`, which the split entry forbids editing.
//
// Beyond the shapes named above this block also probes: a `skipped` invocation at exit 0, a file whose
// OWN runner entry is the skip convention, a budget that runs out (no receipt), the real-argv path, and
// the empty-list refusal.
// ------------------------------------------------------------------------------------------------
const BATCH_A = 'tests-integration/batch-a.test.js';
const BATCH_B = 'tests-integration/batch-b.test.js';
const BATCH_C = 'tests-integration/batch-c.test.js';
// A real 40-hex rev injected into the runner, so a batch that earns `runs` passes also mints receipts: a
// throwaway root is not a git repo, so the producer's own `resolveRev` would return the literal `HEAD`.
const BATCH_REV = 'a'.repeat(40);
const batchRanEntry = (file, status = 0) => ({ tools: file, mapped: `tools/${file}`, status, pass: status === 0 ? 1 : 0, fail: status === 0 ? 0 : 1 });
const batchFailedEntry = (file) => ({ tools: file, mapped: `tools/${file}`, status: 1, evidence: ['not ok'] });
// The phase's own `--json` object, as the export layout suite prints it: a human line then
// the pretty-printed object (`parseJsonResult` looks for a line that is exactly `{`).
const batchCliOut = (result) => {
  const full = { code: 0, dir: '/tmp/export', selected: [], notRun: [], ran: [], failures: [], timings: {}, skipped: false, ...result };
  return [`export-layout: fixture: ${full.ran.length} run, ${full.failures.length} failed`, JSON.stringify(full, null, 2)].join('\n') + '\n';
};
const batchByFile = (result) => Object.fromEntries(result.files.map((r) => [r.file, r]));

/** A throwaway campaign root; its own `tests/.deflake` receives the proof logs, removed in `t.after`. */
function batchRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deflake-batch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('3 files, B fails run 2 -- A/C prove in 3 invocations, B is dropped after its FAIL', {
  skip: absentFromTree(EXPORT_PRODUCER_JS, 'the export-layout proof producer'),
}, (t) => {
  const { runBatch } = require('../tools/export-layout-deflake');
  const { exportProofVerdict } = require('../tools/quarantine-release-guard');
  const root = batchRoot(t);
  const invocations = [];
  const result = runBatch([BATCH_A, BATCH_B, BATCH_C], {
    runs: 3, root, date: '20261203', resolve: () => BATCH_REV,
    run: (r) => {
      invocations.push([...r.files]);
      const bFails = r.attempt === 2 && r.files.includes(BATCH_B);
      return {
        status: bFails ? 1 : 0,
        stdout: batchCliOut({
          code: bFails ? 1 : 0,
          ran: r.files.map((f) => batchRanEntry(f, bFails && f === BATCH_B ? 1 : 0)),
          failures: bFails ? [batchFailedEntry(BATCH_B)] : [],
        }),
      };
    },
    out: { write() {} },
  });
 // ONE invocation per attempt -- 3 total, not 9 -- and B is not named in run 3.
  assert.deepEqual(invocations, [[BATCH_A, BATCH_B, BATCH_C], [BATCH_A, BATCH_B, BATCH_C], [BATCH_A, BATCH_C]], JSON.stringify(invocations));
  const r = batchByFile(result);
  for (const f of [BATCH_A, BATCH_C]) {
    assert.equal(r[f].status, 0, f);
    assert.equal(r[f].passed, 3, f);
    const text = fs.readFileSync(r[f].logPath, 'utf8');
    assert.equal((text.match(/^=== run \d+\/3: PASS /gm) || []).length, 3, text);
 // The batch-written per-file log passes the guard's OWN verdict function.
    assert.equal(exportProofVerdict(text, f).ok, true, text);
    assert.equal(r[f].receipt.written, true, JSON.stringify(r[f].receipt));
  }
 // The failure is B's ALONE: A and C still passed, with the OTHER-file failure counted in the run line.
  assert.match(fs.readFileSync(r[BATCH_A].logPath, 'utf8'), /^=== run 2\/3: PASS \(.*other files failed: 1\) ===$/m);
  assert.equal(r[BATCH_B].status, 1);
  assert.equal(r[BATCH_B].passed, 1);
  assert.equal(r[BATCH_B].failed, 1);
  const bText = fs.readFileSync(r[BATCH_B].logPath, 'utf8');
  assert.match(bText, /^=== run 2\/3: FAIL /m);
  assert.equal(r[BATCH_B].receipt.written, false, JSON.stringify(r[BATCH_B].receipt));
  assert.equal(exportProofVerdict(bText, BATCH_B).reason, 'fail_run');
 // The non-passing run's raw output is kept once per file per failing attempt (and never for a pass).
  assert.equal(fs.existsSync(r[BATCH_B].logPath.replace(/\.log$/, '.run2.stderr.log')), true);
  assert.equal(fs.existsSync(r[BATCH_A].logPath.replace(/\.log$/, '.run1.stderr.log')), false);
});

test('a file missing from `ran` is NOT RUN for that file only and is retried', {
  skip: absentFromTree(EXPORT_PRODUCER_JS, 'the export-layout proof producer'),
}, (t) => {
  const { runBatch } = require('../tools/export-layout-deflake');
  const root = batchRoot(t);
  const invocations = [];
  const result = runBatch([BATCH_A, BATCH_B], {
    runs: 2, root, date: '20261203', resolve: () => BATCH_REV,
    run: (r) => {
      invocations.push([...r.files]);
 // A always runs; B is absent from `ran` on the FIRST attempt only.
      const ran = r.files.filter((f) => !(f === BATCH_B && r.attempt === 1)).map((f) => batchRanEntry(f));
      return { status: 0, stdout: batchCliOut({ ran }) };
    },
    out: { write() {} },
  });
  const r = batchByFile(result);
 // A is unaffected: two PASS runs, no not-run attempt.
  assert.equal(r[BATCH_A].status, 0);
  assert.equal(r[BATCH_A].passed, 2);
  assert.match(fs.readFileSync(r[BATCH_A].logPath, 'utf8'), /^TALLY: 2\/2 passed, 0\/2 failed$/m);
 // B is NOT RUN for its own absence, then retried to two passes -- one extra attempt, its own budget.
  const bText = fs.readFileSync(r[BATCH_B].logPath, 'utf8');
  assert.match(bText, /^=== run 1\/2: NOT RUN \(not run;/m);
  assert.match(bText, /^=== run 2\/2: PASS /m);
  assert.match(bText, /^=== run 3\/2: PASS /m);
  assert.match(bText, /^TALLY: 2\/2 passed, 0\/2 failed, 1 not run$/m);
  assert.equal(r[BATCH_B].status, 0);
  assert.equal(r[BATCH_B].receipt.written, true, JSON.stringify(r[BATCH_B].receipt));
 // Three invocations: B's retry is the only extra one.
  assert.equal(invocations.length, 3, JSON.stringify(invocations));
});

test('a whole-invocation exit 3 is NOT RUN for all files and retried within the budget', {
  skip: absentFromTree(EXPORT_PRODUCER_JS, 'the export-layout proof producer'),
}, (t) => {
  const { runBatch } = require('../tools/export-layout-deflake');
  const root = batchRoot(t);
  const invocations = [];
  const result = runBatch([BATCH_A, BATCH_B], {
    runs: 2, retryBudget: 2, root, date: '20261203', resolve: () => BATCH_REV,
    run: (r) => {
      invocations.push([...r.files]);
      if (r.attempt <= 2) return { status: 3, stdout: 'export-layout-tests: broker admission expired\n' };
      return { status: 0, stdout: batchCliOut({ ran: r.files.map((f) => batchRanEntry(f)) }) };
    },
    out: { write() {} },
  });
  for (const r of result.files) {
    const text = fs.readFileSync(r.logPath, 'utf8');
    assert.equal((text.match(/^=== run \d+\/2: NOT RUN \(inconclusive \(exit 3\);/gm) || []).length, 2, text);
    assert.equal((text.match(/^=== run \d+\/2: PASS /gm) || []).length, 2, text);
    assert.match(text, /^TALLY: 2\/2 passed, 0\/2 failed, 2 not run$/m);
    assert.equal(r.status, 0, text);
    assert.equal(r.receipt.written, true, JSON.stringify(r.receipt));
  }
  assert.equal(invocations.length, 4, JSON.stringify(invocations)); // 2 not-run + 2 judged
});

test('a `skipped` invocation (exit 0, no failure) is a whole-invocation NOT RUN, retried', {
  skip: absentFromTree(EXPORT_PRODUCER_JS, 'the export-layout proof producer'),
}, (t) => {
  const { runBatch } = require('../tools/export-layout-deflake');
  const root = batchRoot(t);
  const result = runBatch([BATCH_A, BATCH_B], {
    runs: 2, root, date: '20261203', resolve: () => BATCH_REV,
    run: (r) => (r.attempt === 1
      ? { status: 0, stdout: batchCliOut({ ran: r.files.map((f) => batchRanEntry(f)), skipped: true }) }
      : { status: 0, stdout: batchCliOut({ ran: r.files.map((f) => batchRanEntry(f)) }) }),
    out: { write() {} },
  });
  for (const r of result.files) {
    const text = fs.readFileSync(r.logPath, 'utf8');
    assert.match(text, /^=== run 1\/2: NOT RUN \(inconclusive \(exit 3\);/m);
    assert.equal(r.status, 0, text);
    assert.equal(r.receipt.written, true, JSON.stringify(r.receipt));
  }
});

test('a file whose OWN runner entry is inconclusive is the only one retried', {
  skip: absentFromTree(EXPORT_PRODUCER_JS, 'the export-layout proof producer'),
}, (t) => {
  const { runBatch } = require('../tools/export-layout-deflake');
  const root = batchRoot(t);
  const invocations = [];
  const result = runBatch([BATCH_A, BATCH_B], {
    runs: 2, root, date: '20261203', resolve: () => BATCH_REV,
    run: (r) => {
      invocations.push([...r.files]);
 // A's own entry carries the phase's skip convention on attempt 1, though the phase exited 0.
      const ran = r.files.map((f) => batchRanEntry(f, r.attempt === 1 && f === BATCH_A ? 3 : 0));
      return { status: 0, stdout: batchCliOut({ ran }) };
    },
    out: { write() {} },
  });
  const r = batchByFile(result);
  assert.match(fs.readFileSync(r[BATCH_A].logPath, 'utf8'), /^=== run 1\/2: NOT RUN \(inconclusive \(exit 3\);/m);
  assert.equal((fs.readFileSync(r[BATCH_B].logPath, 'utf8').match(/^=== run \d+\/2: PASS /gm) || []).length, 2);
  assert.equal(r[BATCH_A].status, 0);
  assert.equal(r[BATCH_B].status, 0);
  assert.equal(invocations.length, 3, JSON.stringify(invocations));
});

test('a file that never earns `runs` passes spends its budget and gets NO receipt', {
  skip: absentFromTree(EXPORT_PRODUCER_JS, 'the export-layout proof producer'),
}, (t) => {
  const { runBatch } = require('../tools/export-layout-deflake');
  const root = batchRoot(t);
  const invocations = [];
  const result = runBatch([BATCH_A, BATCH_B], {
    runs: 2, retryBudget: 1, root, date: '20261203', resolve: () => BATCH_REV,
    run: (r) => {
      invocations.push([...r.files]);
 // B is never in `ran`; A always passes.
      return { status: 0, stdout: batchCliOut({ ran: r.files.filter((f) => f === BATCH_A).map((f) => batchRanEntry(f)) }) };
    },
    out: { write() {} },
  });
  const r = batchByFile(result);
  assert.equal(invocations.length, 3, JSON.stringify(invocations)); // runs(2) + budget(1)
  assert.equal(r[BATCH_A].status, 0);
  assert.equal(r[BATCH_A].passed, 2);
  assert.equal(r[BATCH_B].status, 1);
  assert.equal(r[BATCH_B].notRun, 3);
  assert.equal(r[BATCH_B].receipt.written, false, JSON.stringify(r[BATCH_B].receipt));
  const bText = fs.readFileSync(r[BATCH_B].logPath, 'utf8');
  assert.equal((bText.match(/^=== run \d+\/2: NOT RUN \(not run;/gm) || []).length, 3, bText);
  assert.match(bText, /^TALLY: 0\/2 passed, 0\/2 failed, 3 not run$/m);
});

// The failure path of the shared run-line/evidence writer: an evidence file that cannot be written is
// REPORTED on `out`, never fatal -- the proof log is still written with its run line.
test('an evidence file that cannot be written is REPORTED, never fatal (the catch both paths share)', {
  skip: absentFromTree(EXPORT_PRODUCER_JS, 'the export-layout proof producer'),
}, (t) => {
  const { runBatch, logPathFor } = require('../tools/export-layout-deflake');
  const root = batchRoot(t);
 // Make the evidence TARGET a directory, so its write throws while the proof log writes fine.
  const evidencePath = `${logPathFor(root, BATCH_A, '20261203').replace(/\.log$/, '')}.run1.stderr.log`;
  fs.mkdirSync(evidencePath, { recursive: true });
  const writes = [];
  const result = runBatch([BATCH_A], {
    runs: 1, root, date: '20261203', resolve: () => BATCH_REV,
    run: () => ({ status: 1, stdout: batchCliOut({ code: 1, ran: [batchRanEntry(BATCH_A, 1)], failures: [batchFailedEntry(BATCH_A)] }), stderr: 'boom' }),
    out: { write: (chunk) => { writes.push(String(chunk)); } },
  });
  assert.equal(result.files[0].status, 1);
  assert.match(fs.readFileSync(result.files[0].logPath, 'utf8'), /^=== run 1\/1: FAIL /m);
  assert.match(writes.join(''), /raw output could not be written/);
});

// A fake phase CLI: it echoes every `--file` it was handed as a `ran` entry, so a batch that passes can
// only do so if the REAL `defaultRun` named every pending file in ONE child argv.
const BATCH_FAKE_CLI = [
  "'use strict';",
  'const args = process.argv.slice(2);',
  'const files = [];',
  "for (let i = 0; i < args.length; i += 1) { if (args[i] === '--file') { files.push(args[i + 1]); i += 1; } }",
  'const ran = files.map((f) => ({ tools: f, mapped: `tools/${f}`, status: 0, pass: 1, fail: 0 }));',
  "process.stdout.write(`export-layout: fake: ${ran.length} run\\n${JSON.stringify({ code: 0, dir: '/tmp/export', selected: [], notRun: [], ran, failures: [], timings: {}, skipped: false }, null, 2)}\\n`);",
].join('\n') + '\n';

test('the REAL defaultRun names every pending file in ONE child argv (`--file` repeated)', {
  skip: absentFromTree(EXPORT_PRODUCER_JS, 'the export-layout proof producer'),
}, (t) => {
  const { runBatch } = require('../tools/export-layout-deflake');
  const { exportProofVerdict } = require('../tools/quarantine-release-guard');
  const root = batchRoot(t);
  const fakeCli = path.join(root, 'fake-cli.js');
  fs.writeFileSync(fakeCli, BATCH_FAKE_CLI);
  const result = runBatch([BATCH_A, BATCH_B, BATCH_C], { runs: 3, root, date: '20261203', cli: fakeCli, resolve: () => BATCH_REV, out: { write() {} } });
  for (const r of result.files) {
    assert.equal(r.status, 0, `${r.file}: ${r.logPath}`);
    assert.equal(r.passed, 3, r.file);
    assert.equal(exportProofVerdict(fs.readFileSync(r.logPath, 'utf8'), r.file).ok, true, r.file);
  }
});

test('--batch is documented in usage, parsed, and the empty list is refused', {
  skip: absentFromTree(EXPORT_PRODUCER_JS, 'the export-layout proof producer'),
}, () => {
  const { parseArgs, runBatch, main } = require('../tools/export-layout-deflake');
  const writes = [];
  const realWrite = process.stdout.write;
  process.stdout.write = (chunk) => { writes.push(String(chunk)); return true; };
  try {
    assert.equal(main(['--help']), 0);
  } finally {
    process.stdout.write = realWrite;
  }
  assert.match(writes.join(''), /--batch/);
  assert.equal(parseArgs(['--batch', '--file', BATCH_A]).batch, true);
  assert.equal(parseArgs(['--file', BATCH_A]).batch, false);
  assert.equal(parseArgs(['--batch']).error, '--file is required');
  assert.throws(() => runBatch([]), /--file is required/);
});

// The batch timeout: ONE invocation runs EVERY pending file inside a single
// export build, so a 20-56 file batch can outlive the single-file 30 min ceiling; the child would be
// SIGTERMed and then EVERY file reads NOT RUN, so the batch silently proves nothing. `--timeout-ms` sets
// the per-invocation child timeout for BOTH paths; in batch mode it defaults per attempt to
// `DEFAULT_TIMEOUT_MS * max(1, ceil(active / BATCH_FILES_PER_TIMEOUT))`, capped at the 6 h
// `BATCH_TIMEOUT_CAP_MS`, and the value used is named on stderr once per attempt.
test('--timeout-ms is parsed as a positive integer and refused otherwise', {
  skip: absentFromTree(EXPORT_PRODUCER_JS, 'the export-layout proof producer'),
}, () => {
  const { parseArgs } = require('../tools/export-layout-deflake');
  assert.equal(parseArgs(['--file', BATCH_A, '--timeout-ms', '5000']).timeoutMs, 5000);
  assert.equal(parseArgs(['--file', BATCH_A]).timeoutMs, null);
  assert.equal(parseArgs(['--help', '--timeout-ms', '5000']).error, null);
 // 0 and a non-integer are usage errors, never a silent default (a 0 ms timeout would SIGTERM every
 // child before it ran -- the exact failure this fix is about).
  assert.equal(parseArgs(['--file', BATCH_A, '--timeout-ms', '0']).error, '--timeout-ms must be a positive integer');
  assert.equal(parseArgs(['--file', BATCH_A, '--timeout-ms', 'abc']).error, '--timeout-ms must be a positive integer');
  assert.equal(parseArgs(['--file', BATCH_A, '--timeout-ms', '-1']).error, '--timeout-ms must be a positive integer');
  assert.equal(parseArgs(['--file', BATCH_A, '--timeout-ms']).error, '--timeout-ms needs a value');
});

test('runBatch defaults the per-invocation timeout to the batch size, capped at 6 h, and names it on stderr', {
  skip: absentFromTree(EXPORT_PRODUCER_JS, 'the export-layout proof producer'),
}, (t) => {
  const { runBatch, batchTimeoutMs, DEFAULT_TIMEOUT_MS, BATCH_FILES_PER_TIMEOUT, BATCH_TIMEOUT_CAP_MS } = require('../tools/export-layout-deflake');
  const root = batchRoot(t);
  const nine = Array.from({ length: 9 }, (_, i) => `tests-integration/batch-t${i}.test.js`);
  const timeouts = [];
  const writes = [];
  const result = runBatch(nine, {
    runs: 1, root, date: '20261203', resolve: () => BATCH_REV,
    run: (r) => {
      timeouts.push(r.timeoutMs);
 // Every file fails on attempt 1, so no receipt is minted and the timeout is the only thing pinned.
      return { status: 1, stdout: batchCliOut({ code: 1, ran: r.files.map((f) => batchRanEntry(f, 1)), failures: r.files.map((f) => batchFailedEntry(f)) }) };
    },
    out: { write: (chunk) => { writes.push(String(chunk)); } },
  });
  assert.equal(result.files.length, 9);
 // 9 files -> ceil(9/4)=3 -> 3 * DEFAULT_TIMEOUT_MS on the ONE attempt.
  assert.deepEqual(timeouts, [3 * DEFAULT_TIMEOUT_MS]);
  assert.match(writes.join(''), /batch attempt 1\/\d+: 9 file\(s\), timeout \d+ms/);
 // The helper's arithmetic and the 6 h cap.
  assert.equal(BATCH_FILES_PER_TIMEOUT, 4);
  assert.equal(BATCH_TIMEOUT_CAP_MS, 6 * 60 * 60 * 1000);
  assert.equal(batchTimeoutMs(1), DEFAULT_TIMEOUT_MS);
  assert.equal(batchTimeoutMs(4), DEFAULT_TIMEOUT_MS);
  assert.equal(batchTimeoutMs(5), 2 * DEFAULT_TIMEOUT_MS);
  assert.equal(batchTimeoutMs(60), BATCH_TIMEOUT_CAP_MS);
});

test('an explicit timeoutMs reaches the runner unchanged in BOTH paths; single-file keeps DEFAULT_TIMEOUT_MS', {
  skip: absentFromTree(EXPORT_PRODUCER_JS, 'the export-layout proof producer'),
}, (t) => {
  const { runBatch, runCampaign, DEFAULT_TIMEOUT_MS } = require('../tools/export-layout-deflake');
  const root = batchRoot(t);
  const failing = (files) => ({ status: 1, stdout: batchCliOut({ code: 1, ran: files.map((f) => batchRanEntry(f, 1)), failures: files.map((f) => batchFailedEntry(f)) }) });
  const batchTimeouts = [];
  runBatch([BATCH_A, BATCH_B], {
    runs: 1, root, date: '20261203', timeoutMs: 1234, resolve: () => BATCH_REV,
    run: (r) => { batchTimeouts.push(r.timeoutMs); return failing(r.files); },
    out: { write() {} },
  });
  assert.deepEqual(batchTimeouts, [1234]);
  const singleTimeouts = [];
  runCampaign({
    file: BATCH_A, runs: 1, root, date: '20261203', timeoutMs: 4321, resolve: () => BATCH_REV,
    run: (r) => { singleTimeouts.push(r.timeoutMs); return failing([BATCH_A]); },
    out: { write() {} },
  });
  assert.deepEqual(singleTimeouts, [4321]);
 // A single-file run with no explicit timeout keeps the pre-batch DEFAULT_TIMEOUT_MS ceiling.
  const defaultTimeouts = [];
  runCampaign({
    file: BATCH_A, runs: 1, root, date: '20261203', resolve: () => BATCH_REV,
    run: (r) => { defaultTimeouts.push(r.timeoutMs); return failing([BATCH_A]); },
    out: { write() {} },
  });
  assert.deepEqual(defaultTimeouts, [DEFAULT_TIMEOUT_MS]);
});

// ------------------------------------------------------------------------------------------------
// A WHOLE-BATCH invocation that produced NO parseable JSON and no termination
// fact (no signal, no timeout, no maxBuffer overflow, no spawn error) proved NOTHING about any file it
// named -- it never reached a verdict for one. A batch can starve in the phase's `npm ci`
// (waited ~361 s for a host slot), ran 0 tests and printed a human summary with no `--json` object, and
// `no json (exit 1)` failed all 14 files. `runBatch` now reads that ONE shape (`isPlainNoJson`) as a
// whole-invocation NOT RUN -- reason `no json (exit N), whole batch` -- so each file retries inside its
// own attempt budget; the single-file `runCampaign` path is UNCHANGED (a no-JSON exit 1 is still a FAIL
// there), and a signal / timeout / overflow / spawn error stays FAIL in BOTH paths. NOT RUN can never
// earn a receipt, so this cannot release anything falsely.
// ------------------------------------------------------------------------------------------------
// The starved invocation's own output: the human summary, no JSON object (`parseJsonResult` -> null).
const BATCH_NO_JSON = 'export-layout: 0 run, 0 failed, 0 not run\n';

test('a whole batch with NO parseable JSON (exit 1) is NOT RUN for all 3, then retried to 3 PASSes', {
  skip: absentFromTree(EXPORT_PRODUCER_JS, 'the export-layout proof producer'),
}, (t) => {
  const { runBatch } = require('../tools/export-layout-deflake');
  const { exportProofVerdict } = require('../tools/quarantine-release-guard');
  const root = batchRoot(t);
  const invocations = [];
  const result = runBatch([BATCH_A, BATCH_B, BATCH_C], {
    runs: 3, root, date: '20261204', resolve: () => BATCH_REV,
    run: (r) => {
      invocations.push([...r.files]);
      if (r.attempt === 2) return { status: 1, stdout: BATCH_NO_JSON };
      return { status: 0, stdout: batchCliOut({ ran: r.files.map((f) => batchRanEntry(f)) }) };
    },
    out: { write() {} },
  });
 // The starved invocation decided nobody: every file is still named on every LATER attempt, so the
 // batch spends exactly one extra invocation (no file was dropped, none was failed) -- attempts 1, 3
 // and 4 are the three judged PASSes.
  assert.equal(invocations.length, 4, JSON.stringify(invocations));
  for (const named of invocations) assert.deepEqual(named, [BATCH_A, BATCH_B, BATCH_C], JSON.stringify(invocations));
  for (const r of result.files) {
    const text = fs.readFileSync(r.logPath, 'utf8');
    assert.equal((text.match(/^=== run \d+\/3: NOT RUN \(no json \(exit 1\), whole batch;/gm) || []).length, 1, text);
    assert.equal((text.match(/^=== run \d+\/3: PASS /gm) || []).length, 3, text);
    assert.equal((text.match(/^=== run \d+\/3: FAIL /gm) || []).length, 0, text);
    assert.match(text, /^TALLY: 3\/3 passed, 0\/3 failed, 1 not run$/m);
    assert.equal(r.status, 0, text);
    assert.equal(r.passed, 3, text);
    assert.equal(r.receipt.written, true, JSON.stringify(r.receipt));
    assert.equal(exportProofVerdict(text, r.file).ok, true, r.file);
  }
});

test('the single-file path still FAILs a no-JSON exit 1 (unchanged)', {
  skip: absentFromTree(EXPORT_PRODUCER_JS, 'the export-layout proof producer'),
}, (t) => {
  const { runCampaign } = require('../tools/export-layout-deflake');
  const root = batchRoot(t);
  let attempts = 0;
  const result = runCampaign({
    file: BATCH_A, runs: 1, root, date: '20261204', resolve: () => BATCH_REV,
    run: () => { attempts += 1; return { status: 1, stdout: BATCH_NO_JSON }; },
    out: { write() {} },
  });
  assert.equal(attempts, 1, 'a judged FAIL is final -- never retried');
  assert.equal(result.status, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.receipt.written, false, JSON.stringify(result.receipt));
  assert.match(fs.readFileSync(result.logPath, 'utf8'), /^=== run 1\/1: FAIL \(no json \(exit 1\);/m);
});

test('probe: a signal kill, a timeout, an overflow and a spawn error stay FAIL in batch, never NOT RUN', {
  skip: absentFromTree(EXPORT_PRODUCER_JS, 'the export-layout proof producer'),
}, (t) => {
  const { runBatch } = require('../tools/export-layout-deflake');
 // The termination facts `defaultRun` records: `noJsonReason` names each one, and none of them is the
 // "exit code and nothing else" shape that means "the child never judged anything".
  const shapes = [
    ['killed by SIGKILL', { status: 1, stdout: '', signal: 'SIGKILL' }],
    ['timeout (signal SIGTERM)', { status: 1, stdout: '', signal: 'SIGTERM', error: { code: 'ETIMEDOUT' } }],
    ['maxBuffer overflow (12)', { status: 1, stdout: '', error: { code: 'ENOBUFS' }, maxBuffer: 12 }],
    ['spawn error ENOENT', { status: 1, stdout: '', error: { code: 'ENOENT' } }],
  ];
  for (const [reason, res] of shapes) {
    const result = runBatch([BATCH_A], { runs: 1, root: batchRoot(t), date: '20261204', resolve: () => BATCH_REV, run: () => res, out: { write() {} } });
    const r = result.files[0];
    const text = fs.readFileSync(r.logPath, 'utf8');
    assert.equal(r.status, 1, reason);
    assert.equal(r.notRun, 0, reason);
    assert.equal(r.receipt.written, false, reason);
    assert.match(text, new RegExp(`^=== run 1/1: FAIL \\(${reason.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')};`, 'm'), text);
  }
});

test('probe: even exit 0 with no parseable JSON is NOT RUN -- it can never be a silent PASS', {
  skip: absentFromTree(EXPORT_PRODUCER_JS, 'the export-layout proof producer'),
}, (t) => {
  const { runBatch } = require('../tools/export-layout-deflake');
  const result = runBatch([BATCH_A], {
    runs: 1, retryBudget: 0, root: batchRoot(t), date: '20261204', resolve: () => BATCH_REV,
    run: () => ({ status: 0, stdout: BATCH_NO_JSON }),
    out: { write() {} },
  });
  const r = result.files[0];
  assert.equal(r.status, 1, 'nothing was judged, so no receipt and a non-zero exit');
  assert.equal(r.passed, 0);
  assert.equal(r.receipt.written, false, JSON.stringify(r.receipt));
  assert.match(fs.readFileSync(r.logPath, 'utf8'), /^=== run 1\/1: NOT RUN \(no json \(exit 0\), whole batch;/m);
});

test('isPlainNoJson is exactly "an exit code and nothing else" -- the one shape runBatch expands', {
  skip: absentFromTree(EXPORT_PRODUCER_JS, 'the export-layout proof producer'),
}, () => {
  const { isPlainNoJson } = require('../tools/export-layout-deflake');
  assert.equal(isPlainNoJson({ signal: null, error: null }), true);
  assert.equal(isPlainNoJson(undefined), true, 'a run with no facts at all is the plain shape');
  assert.equal(isPlainNoJson({ signal: 'SIGKILL', error: null }), false);
  assert.equal(isPlainNoJson({ signal: null, error: { code: 'ETIMEDOUT' } }), false);
  assert.equal(isPlainNoJson({ signal: null, error: { code: 'ENOBUFS' } }), false);
  assert.equal(isPlainNoJson({ signal: null, error: { code: 'ENOENT' } }), false);
});
