'use strict';

// Admission for a RECORDED browser-split maintained edit: the proof path a recorded
// commit takes instead of the rule's re-split of the parent's monolith.
//
// Every case runs against a temp git repo holding a canonical v2 browser cohort (memda.js +
// message-renderer.js, plus their three shared companion files), built with the splitter's own
// modules the way tests/split-file-browser-record.test.js builds it. A maintained edit is applied,
// `split-file.js record --browser --resplit` records it, the recording is staged with its message,
// and the two isolation halves (pre-commit staged check and commit-msg trailer check) are driven through
// their real CLI entry points. Nothing here touches this repository's own index or tree.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const test = require('node:test');

const { analyze } = require('../tools/split-file/analyze');
const { plan } = require('../tools/split-file/plan');
const { sortValue } = require('../tools/split-file');
const { sha256, MANIFEST_DIR } = require('../tools/split-file/browser-common');
const { bindPlanCompanions } = require('../tools/split-file/browser-delivery');
const canonical = require('../tools/split-file/browser-canonical');
const { LEDGER } = require('../tools/split-file/browser-record');
const { planPathFor } = require('../tools/logical-source');
const { sanitizedGitEnv } = require('../tools/git-test-env');
const { checkIsolatedCommit } = require('../tools/check-isolated-commit');
const { splitRecordResult, SPLIT_RECORDS_LEDGER } = require('../tools/check-isolated-split-record');

const { binScript } = require('../packages/shared/repo-root');
const { projectDirs } = require('../tools/lib-repo-layout');

const ROOT = path.join(__dirname, '..');
const SPLIT_BIN = binScript('split-file.js', __dirname);
const CHECKER = binScript('check-isolated-commit.js', __dirname);
const CTM = projectDirs().ctm;
const ENTRIES = [`${CTM}/public/js/memda.js`, `${CTM}/public/js/message-renderer.js`];
const DESKTOP = `${CTM}/public/index.html`;
const MOBILE = `${CTM}/public/m/index.html`;
const SHELL = `${CTM}/public/m/sw.js`;

const line = (...parts) => `${parts.join('\n')}\n`;

function git(cwd, args) {
  return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8' });
}

function write(root, file, text) {
  const absolute = path.join(root, file);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, text);
}

function readTree(root, file) {
  return fs.readFileSync(path.join(root, file), 'utf8');
}

// A canonical two-owner cohort, written by the splitter's own canonical construction: the tree the
// recorder is supposed to accept as already canonical (the same fixture
// tests/split-file-browser-record.test.js uses).
function recordFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'g6-record-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sources = new Map([
    [ENTRIES[0], line('window.Memda = (function () {', "  'use strict';", "  const label = 'Memda';",
      '  function title() { return label; }', '  function subtitle() { return `${label}!`; }',
      '  return { title, subtitle };', '})();')],
    [ENTRIES[1], line('(function () {', "  'use strict';",
      "  const contract = typeof module !== 'undefined' ? require('./memda-message-contract') : globalThis.MemdaMessageContract;",
      '  function identity(value) { return value; }',
      '  function renderMessage(value) {', '    let out = value;',
      ...Array.from({ length: 40 }, () => "    out += '';"),
      '    return identity(out);', '  }',
      '  const api = { renderMessage, contract };',
      "  if (typeof module !== 'undefined' && module.exports) module.exports = api;",
      "  if (typeof window !== 'undefined') window.MessageRenderer = api;", '})();')],
  ]);
  const companions = new Map([
    [DESKTOP, line('<!doctype html><!-- outside the owner groups -->', '<script src="/js/earlier.js"></script>',
      '  <script src="/js/memda.js?v=desktop-MEMDA"></script>', '<!-- between owners -->',
      "  <script src='js/message-renderer.js?v=desktop-MEMDA'></script>", '<footer>untouched</footer>')],
    [MOBILE, line('<!-- mobile shell -->', '    <script src="../js/message-renderer.js?v=mobile-MEMDA"></script>', '<aside>tail</aside>')],
    [SHELL, line("const CACHE_NAME = 'Memda-v1';", "const SHELL_ASSETS = ['../js/earlier.js', '../js/message-renderer.js?v=mobile-MEMDA', '/keep.svg'];",
      "self.addEventListener('install', event => event.waitUntil(caches.open(CACHE_NAME)));")],
  ].map(([file, text]) => [file, { text, sha256: sha256(text), mode: file === MOBILE ? 0o755 : 0o644 }]));

  const families = ENTRIES.map((entry, index) => {
    const source = sources.get(entry);
    const model = analyze(source, { entry, kind: 'browser-iife' });
    assert.deepEqual(model.refusals, [], `${entry} analyzes without refusals`);
    const planned = plan(model, { entry, target: 1000, cap: 1200, sourceSha256: sha256(source), sourceMode: index ? 0o755 : 0o644 });
    planned.container = { file: DESKTOP, src: path.posix.basename(entry) };
    bindPlanCompanions(planned, companions);
    const planBytes = `${JSON.stringify(sortValue(planned), null, 2)}\n`;
    return { source, model, plan: JSON.parse(planBytes), planSha256: sha256(planBytes), planBytes, planPath: planPathFor(entry) };
  });
  const emitted = canonical.emitWithPlans(families, companions);
  for (const [file, text] of emitted.files) {
    write(root, file, text);
    fs.chmodSync(path.join(root, file), (emitted.modes.get(file) ?? 0o644) === 0o755 ? 0o755 : 0o644);
  }
  write(root, `${CTM}/public/js/earlier.js`, 'function unrelated() { return 7; }\n');
  write(root, `${CTM}/public/js/memda-message-contract.js`, "module.exports = { label: 'Memda' };\n");
  write(root, 'package.json', '{"type":"commonjs"}\n');
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.email', 'g6-record@example.invalid']);
  git(root, ['config', 'user.name', 'record fixture']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'canonical browser pair']);
  return { root, families, head: git(root, ['rev-parse', 'HEAD']).trim() };
}

function recordedPair(root, index = 1) {
  const entry = ENTRIES[index];
  return {
    entry,
    manifest: JSON.parse(readTree(root, `${MANIFEST_DIR}/${entry.replaceAll('/', '-')}.json`)),
    plan: JSON.parse(readTree(root, planPathFor(entry))),
  };
}

function ownerPart(root, index) {
  const file = recordedPair(root, index).manifest.browserFiles.find(candidate => candidate.includes('/parts/'));
  assert.ok(file, `${ENTRIES[index]} has a canonical part member`);
  return file;
}

function ownerMember(root, index, segment) {
  const file = recordedPair(root, index).manifest.browserFiles.find(candidate => candidate.includes(segment));
  assert.ok(file, `${ENTRIES[index]} has a canonical ${segment} member`);
  return file;
}

// A canonical in-place edit: the logical source (and therefore the recorded plan digest) changes
// while the emitted members still reproduce the tree exactly, so no member is rewritten. Each edit
// stays INSIDE a framed statement, which is what makes it canonical. Rounds are successive edits to
// the same statement, for a lane that records a second maintained edit on top of a first.
const CANONICAL_EDITS = [
  { // memda.js: the identity declaration the init member frames
    file: (root) => ownerMember(root, 0, '/init/'),
    rounds: [
      { from: "S.label = 'Memda';", to: "S.label = 'Memda!';" },
      { from: "S.label = 'Memda!';", to: "S.label = 'Memda!!';" },
    ],
  },
  { // message-renderer.js: the framed function body its part carries
    file: (root) => ownerPart(root, 1),
    rounds: [
      { from: 'return identity(out);', to: 'return identity(out) + "";' },
      { from: 'return identity(out) + "";', to: 'return identity(out) + "!";' },
    ],
  },
];

function plantCanonicalEdit(root, index, round = 0) {
  const edit = CANONICAL_EDITS[index];
  const { from, to } = edit.rounds[round];
  const file = edit.file(root);
  const text = readTree(root, file);
  assert.ok(text.includes(from), `${file} holds the canonical body (${from})`);
  write(root, file, text.replace(from, to));
  return file;
}

// A statement the canonical layout does not produce: a maintained function inserted at the end of a
// part's framed body, ahead of its exports footer. Reconstruction tolerates it (trailing unanchored
// body text is appended to the last statement), but the canonical re-emission frames it as its own
// statement and lists it in the footer -- so the emitted members differ from the tree and only
// --resplit can record it.
function plantNoncanonicalEdit(root) {
  const file = ownerPart(root, 1);
  const text = readTree(root, file);
  const footer = text.lastIndexOf('C.parts.');
  assert.ok(footer > 0, 'the renderer part carries its exports footer');
  write(root, file, `${text.slice(0, footer)}\n\nfunction maintainedExtra() { return 7; }\n${text.slice(footer)}`);
  return file;
}

function runRecord(root, ...args) {
  return spawnSync(process.execPath, [SPLIT_BIN, 'record', ...args], { cwd: root, env: sanitizedGitEnv(), encoding: 'utf8' });
}

// Record a maintained edit with the real CLI and stage its whole output, exactly as a lane would
// before committing. The maintained edit is its OWN commit first: the rule stages exactly
// payload ∪ removals ∪ {ledger}, so the record commit carries the recorder's output and nothing else.
function recordAndStage(t, { canonical = [1], noncanonical = false, extra = [] } = {}) {
  const fixture = recordFixture(t);
  for (const index of canonical) plantCanonicalEdit(fixture.root, index);
  if (noncanonical) plantNoncanonicalEdit(fixture.root);
  git(fixture.root, ['add', '-A']);
  git(fixture.root, ['commit', '-qm', 'the maintained edit']);
  fixture.head = git(fixture.root, ['rev-parse', 'HEAD']).trim();
  const record = runRecord(fixture.root, '--browser', '--resplit');
  assert.equal(record.status, 0, `${record.stdout}${record.stderr}`);
  for (const file of extra) write(fixture.root, file, 'an unrelated lane edit\n');
  git(fixture.root, ['add', '-A']);
  return fixture;
}

function stagedFiles(root) {
  return git(root, ['diff', '--cached', '--no-renames', '--name-only']).split('\n').filter(Boolean);
}

// The Split-File trailer the checker requires for every staged split manifest: the entry the staged
// manifest names, and the sha256 of the plan bytes AS STAGED.
function stagedTrailers(root) {
  return stagedFiles(root).filter(file => file.startsWith(`${MANIFEST_DIR}/`) && file.endsWith('.json')
    && !file.endsWith('.logical.json')).map(manifestPath => {
    const entry = JSON.parse(readTree(root, manifestPath)).entry;
    return `Split-File: ${entry} plan=${sha256(git(root, ['show', `:${planPathFor(entry)}`]))}`;
  });
}

function runChecker(root, args = []) {
  return spawnSync(process.execPath, [CHECKER, ...args], { cwd: root, env: sanitizedGitEnv(), encoding: 'utf8' });
}

function stagedCheck(root) {
  return runChecker(root);
}

function messageCheck(root, message) {
  const messageFile = path.join(root, 'COMMIT_EDITMSG.test');
  const listFile = path.join(root, 'staged-files.test');
  fs.writeFileSync(messageFile, message);
  fs.writeFileSync(listFile, `${stagedFiles(root).join('\n')}\n`);
  return runChecker(root, ['--check-commit-message', messageFile, '--staged-files', listFile, '--repo-root', root]);
}

function ledgerRows(root, ref = '') {
  let text;
  try {
    text = git(root, ['show', `${ref}:${LEDGER}`]);
  } catch {
    return [];
  }
  return text.split('\n').filter(Boolean).map(row => JSON.parse(row));
}

function writeLedger(root, rows) {
  write(root, LEDGER, rows.map(row => `${JSON.stringify(row)}\n`).join(''));
}

// ---- 1. the recorded commit is admitted by both halves -----------------------------------------

test('a recorded maintained edit is admitted by the staged check and the commit-msg check', t => {
 // Both owners' plans/manifests/records change, so this commit stages TWO split manifests: the
 // trailer rule must require exactly the two matching trailers.
  const fixture = recordAndStage(t, { canonical: [0, 1] });
  const manifests = stagedFiles(fixture.root).filter(file => file.startsWith(`${MANIFEST_DIR}/`) && file.endsWith('.json')
    && !file.endsWith('.logical.json'));
  assert.equal(manifests.length, 2, manifests.join(', '));
  const rows = ledgerRows(fixture.root);
  assert.equal(rows.length, 2, JSON.stringify(rows));
  assert.ok(rows.every(row => row.resplit === true));
  assert.ok(rows.every(row => row.parent === fixture.head));

  const staged = stagedCheck(fixture.root);
  assert.equal(staged.status, 0, `${staged.stdout}${staged.stderr}`);
  assert.match(staged.stdout, /split record admitted: lint\/split-records\.jsonl \+2 row\(s\)/);

  const trailers = stagedTrailers(fixture.root);
  assert.equal(trailers.length, 2, trailers.join('\n'));
  const message = messageCheck(fixture.root, `feat(browser): record the maintained edit\n\n${trailers.join('\n')}\n`);
  assert.equal(message.status, 0, `${message.stdout}${message.stderr}`);
  assert.match(message.stdout, /split-commit trailer verified/);
});


test('a commit whose only edit is noncanonical is recorded with --resplit and admitted', t => {
  const fixture = recordAndStage(t, { canonical: [], noncanonical: true });
  const staged = stagedCheck(fixture.root);
  assert.equal(staged.status, 0, `${staged.stdout}${staged.stderr}`);
  const rows = ledgerRows(fixture.root);
  assert.equal(rows.length, 1, JSON.stringify(rows));
 // The rewritten member is part of the recorded change set, and the ledger row says so.
  assert.ok(stagedFiles(fixture.root).some(file => file.includes('/parts/')), 'a member was rewritten');
});

// ---- 2. a hand-edited recorded byte is refused by the staged check ------------------------------

test('a hand-edited plan, manifest or logical record byte is refused by the staged check', t => {
  for (const [label, tamper] of [
    ['plan', (root) => {
      const file = planPathFor(ENTRIES[1]);
      const plan = JSON.parse(readTree(root, file));
      plan.sourceSha256 = 'f'.repeat(64);
      write(root, file, `${JSON.stringify(plan, null, 2)}\n`);
      return file;
    }],
    ['manifest', (root) => {
      const file = `${MANIFEST_DIR}/${ENTRIES[1].replaceAll('/', '-')}.json`;
      const manifest = JSON.parse(readTree(root, file));
      manifest.planSha256 = 'f'.repeat(64);
      write(root, file, `${JSON.stringify(manifest, null, 2)}\n`);
      return file;
    }],
    ['logical record', (root) => {
      const file = `${MANIFEST_DIR}/${ENTRIES[1].replaceAll('/', '-')}.logical.json`;
      write(root, file, `${readTree(root, file).trimEnd()} \n`);
      return file;
    }],
  ]) {
    const fixture = recordAndStage(t, { canonical: [1] });
    const file = tamper(fixture.root);
    git(fixture.root, ['add', '--', file]);
    const staged = stagedCheck(fixture.root);
    assert.equal(staged.status, 1, `${label}: ${staged.stdout}${staged.stderr}`);
    assert.match(`${staged.stdout}${staged.stderr}`, /split record failed its proof \(lint\/split-records\.jsonl\)/, label);
    assert.match(`${staged.stdout}${staged.stderr}`, /staged bytes differ from the recording|recorded path not staged|staged path outside/, label);
  }
});

// ---- 3. an extra staged path outside the recorder's output set is refused -----------------------

test('a staged path outside the recorded change set is refused', t => {
  const fixture = recordAndStage(t, { canonical: [1], extra: [`${CTM}/public/js/unrelated-lane.js`] });
  const staged = stagedCheck(fixture.root);
  assert.equal(staged.status, 1, `${staged.stdout}${staged.stderr}`);
  assert.match(`${staged.stdout}${staged.stderr}`, /staged path outside the recorded change set/);
  assert.match(`${staged.stdout}${staged.stderr}`, new RegExp(`${CTM}/public/js/unrelated-lane\\.js`));
});

// ---- 4. the commit-msg half: the trailer is required and must be right --------------------------

test('a missing or wrong Split-File trailer is refused by the commit-msg check', t => {
  const fixture = recordAndStage(t, { canonical: [1] });
  const plan = planPathFor(ENTRIES[1]);
  const digest = sha256(git(fixture.root, ['show', `:${plan}`]));
  const required = `Split-File: ${ENTRIES[1]} plan=${digest}`;

  const missing = messageCheck(fixture.root, 'feat(browser): record the maintained edit\n\nno trailer here\n');
  assert.equal(missing.status, 1, `${missing.stdout}${missing.stderr}`);
  assert.match(missing.stderr, /must end with the trailer line/);
  assert.ok(missing.stderr.includes(required), missing.stderr);

  const wrong = messageCheck(fixture.root, `feat(browser): record the maintained edit\n\nSplit-File: ${ENTRIES[1]} plan=${'8'.repeat(64)}\n`);
  assert.equal(wrong.status, 1, `${wrong.stdout}${wrong.stderr}`);
  assert.match(wrong.stderr, /does not name this commit's split/);
  assert.ok(wrong.stderr.includes(required), wrong.stderr);

  const right = messageCheck(fixture.root, `feat(browser): record the maintained edit\n\n${required}\n`);
  assert.equal(right.status, 0, `${right.stdout}${right.stderr}`);
});

// ---- 5. a tampered ledger row is refused --------------------------------------------------------

test('a tampered record ledger row is refused field by field', t => {
  const tamper = (row, field, head) => ({
    toSourceSha256: { ...row, toSourceSha256: '0'.repeat(64) },
    fromSourceSha256: { ...row, fromSourceSha256: '0'.repeat(64) },
    entry: { ...row, entry: `${CTM}/public/js/other-entry.js` },
    parent: { ...row, parent: head },
    at: { ...row, at: 'not-a-timestamp' },
  })[field];
  for (const field of ['toSourceSha256', 'fromSourceSha256', 'entry', 'parent', 'at']) {
    const fixture = recordAndStage(t, { canonical: [1] });
    const rows = ledgerRows(fixture.root);
    assert.equal(rows.length, 1, JSON.stringify(rows));
    writeLedger(fixture.root, [tamper(rows[0], field, 'a'.repeat(40))]);
    git(fixture.root, ['add', '--', LEDGER]);
    const staged = stagedCheck(fixture.root);
    assert.equal(staged.status, 1, `${field}: ${staged.stdout}${staged.stderr}`);
    assert.match(`${staged.stdout}${staged.stderr}`, new RegExp(`staged ${LEDGER} row 1 ${field} `), field);
  }

 // `resplit` is the one field the proof FEEDS BACK into the recording, so a flip is refused by the
 // recording it makes impossible rather than by the comparison. Flipping it is invisible over a
 // canonical tree (nothing is rewritten either way), but a noncanonical one cannot be recorded
 // without --resplit: the replayed recorder refuses.
  const noncanonical = recordAndStage(t, { canonical: [], noncanonical: true });
  const [row] = ledgerRows(noncanonical.root);
  assert.equal(row.resplit, true, JSON.stringify(row));
  writeLedger(noncanonical.root, [{ ...row, resplit: false }]);
  git(noncanonical.root, ['add', '--', LEDGER]);
  const flipped = stagedCheck(noncanonical.root);
  assert.equal(flipped.status, 1, `${flipped.stdout}${flipped.stderr}`);
  assert.match(`${flipped.stdout}${flipped.stderr}`, /noncanonical maintained edit /);
});

test('a valid ISO-8601 at is the one field the proof does not compare', t => {
  const fixture = recordAndStage(t, { canonical: [1] });
  const rows = ledgerRows(fixture.root);
  writeLedger(fixture.root, [{ ...rows[0], at: '2020-01-02T03:04:05.678Z' }]);
  git(fixture.root, ['add', '--', LEDGER]);
  const staged = stagedCheck(fixture.root);
  assert.equal(staged.status, 0, `${staged.stdout}${staged.stderr}`);
});

test('editing an EXISTING ledger row is refused; appending a row to it is admitted', t => {
  const committed = (root, message) => {
    git(root, ['add', '-A']);
    git(root, ['commit', '-qm', message]);
  };
  const fixture = recordFixture(t);
 // A first recorded commit: the ledger now exists at HEAD with one row.
  plantCanonicalEdit(fixture.root, 1);
  committed(fixture.root, 'maintained edit 1');
  assert.equal(runRecord(fixture.root, '--browser', '--resplit').status, 0);
  committed(fixture.root, 'record 1');
  const first = ledgerRows(fixture.root, 'HEAD');
  assert.equal(first.length, 1, JSON.stringify(first));

 // A second maintained edit, recorded on top: the staged ledger is HEAD's bytes plus one row.
  plantCanonicalEdit(fixture.root, 1, 1);
  committed(fixture.root, 'maintained edit 2');
  assert.equal(runRecord(fixture.root, '--browser', '--resplit').status, 0);
  git(fixture.root, ['add', '-A']);
  const appended = stagedCheck(fixture.root);
  assert.equal(appended.status, 0, `${appended.stdout}${appended.stderr}`);
  assert.equal(ledgerRows(fixture.root).length, 2, 'the ledger is append-only');

 // Rewriting the FIRST row -- even only its `at` -- is refused: the staged ledger must carry HEAD's
 // bytes verbatim.
  const rows = ledgerRows(fixture.root);
  writeLedger(fixture.root, [{ ...rows[0], at: '2020-01-02T03:04:05.678Z' }, rows[1]]);
  git(fixture.root, ['add', '--', LEDGER]);
  const rewritten = stagedCheck(fixture.root);
  assert.equal(rewritten.status, 1, `${rewritten.stdout}${rewritten.stderr}`);
  assert.match(`${rewritten.stdout}${rewritten.stderr}`, new RegExp(`staged ${LEDGER} rewrites an existing row`));
});

// ---- 6. a member edited after recording is refused ---------------------------------------------

test('a member edited after recording is refused (the staged member no longer matches)', t => {
 // A noncanonical edit is the recording that REWRITES a member, so the member is in the payload:
 // editing it after `record` is exactly the drift this proof exists to catch.
  const fixture = recordAndStage(t, { canonical: [], noncanonical: true });
  const part = stagedFiles(fixture.root).find(file => file.includes('/parts/'));
  assert.ok(part, 'the recording staged a rewritten member');
  write(fixture.root, part, `${readTree(fixture.root, part)}\n// a later lane edit\n`);
  git(fixture.root, ['add', '--', part]);
  const staged = stagedCheck(fixture.root);
  assert.equal(staged.status, 1, `${staged.stdout}${staged.stderr}`);
  assert.match(`${staged.stdout}${staged.stderr}`, /staged bytes differ from the recording/);
});

test('a staged member the recorder never emitted is refused', t => {
 // The lane deletes a recorded payload member: the staged change set is no longer the recording's
 // output.
  const fixture = recordAndStage(t, { canonical: [], noncanonical: true });
  const removed = stagedFiles(fixture.root).find(file => file.includes('/parts/'));
  git(fixture.root, ['rm', '-qf', '--', removed]);
  const staged = stagedCheck(fixture.root);
  assert.equal(staged.status, 1, `${staged.stdout}${staged.stderr}`);
  assert.match(`${staged.stdout}${staged.stderr}`, /payload path absent from the index|recorded path not staged|staged bytes differ/);
});

test('--verify-staged refuses a recorder refusal and writes nothing', t => {
 // Nothing staged at all is a refusal, never an admission.
  const clean = recordFixture(t);
  const nothing = runRecord(clean.root, '--browser', '--verify-staged');
  assert.equal(nothing.status, 3, `${nothing.stdout}${nothing.stderr}`);
  assert.match(nothing.stderr, new RegExp(`no ${LEDGER} staged`));
  assert.equal(git(clean.root, ['status', '--porcelain']), '', 'the mode writes nothing');

 // A ledger row that claims no resplit, over a tree that is NOT canonical, is the recorder's own
 // refusal (exit 3) and writes nothing.
  const fixture = recordFixture(t);
  plantNoncanonicalEdit(fixture.root);
  git(fixture.root, ['add', '-A']);
  git(fixture.root, ['commit', '-qm', 'noncanonical maintained edit']);
  const head = git(fixture.root, ['rev-parse', 'HEAD']).trim();
  writeLedger(fixture.root, [{ at: new Date().toISOString(), entry: ENTRIES[1], fromSourceSha256: '0'.repeat(64), parent: head, resplit: false, toSourceSha256: '1'.repeat(64) }]);
  git(fixture.root, ['add', '--', LEDGER]);
  const before = git(fixture.root, ['status', '--porcelain']);
  const refused = runRecord(fixture.root, '--browser', '--verify-staged');
  assert.equal(refused.status, 3, `${refused.stdout}${refused.stderr}`);
  assert.match(refused.stderr, /noncanonical maintained edit /);
  assert.equal(git(fixture.root, ['status', '--porcelain']), before, 'a refusal writes nothing');
});

// ---- 7. the ledger is the switch: without it the original verify path is unchanged ---------------

test('the record proof runs ONLY when the ledger is staged', () => {
  const manifest = `${MANIFEST_DIR}/packages-ctm-server.js.json`;
  const plan = planPathFor(`${CTM}/server.js`);
  const files = [`${CTM}/server.js`, `${CTM}/server/parts/01.js`, manifest, plan];
  const manifestText = `${JSON.stringify({ version: 1, entry: `${CTM}/server.js`, kind: 'cjs', files: [`${CTM}/server/parts/01.js`] }, null, 2)}\n`;
  const planText = `${JSON.stringify({ entry: `${CTM}/server.js` })}\n`;
  const readStaged = (rel) => ({ [manifest]: manifestText, [plan]: planText })[rel] ?? null;

 // No ledger: the split verify path decides, and the record proof is never even spawned.
  const verified = checkIsolatedCommit(files, {
    readStaged,
    runVerify: (args) => {
      assert.deepEqual(args, ['verify', '--staged', '--plan', plan]);
      return { status: 0, stdout: '', stderr: '' };
    },
    runRecordVerify: () => { throw new Error('the record proof must not run without the ledger staged'); },
  });
  assert.equal(verified.ok, true, verified.reason);
  assert.equal(verified.exemption, 'split-commit');

 // With the ledger staged, the record proof is the ONLY proof: verify must not run.
  const recorded = checkIsolatedCommit([...files, SPLIT_RECORDS_LEDGER], {
    readStaged,
    runVerify: () => { throw new Error('verify must not run for a recorded edit'); },
    runRecordVerify: (args) => {
      assert.deepEqual(args, ['record', '--browser', '--verify-staged']);
      return { status: 0, stdout: 'split record admitted: lint/split-records.jsonl +1 row(s)\n', stderr: '' };
    },
  });
  assert.equal(recorded.ok, true, recorded.reason);
  assert.equal(recorded.exemption, 'split-record');
  assert.match(recorded.reason, /^split record admitted: /);

 // A failed proof is refused and quotes the proof's own output.
  const failed = checkIsolatedCommit([...files, SPLIT_RECORDS_LEDGER], {
    readStaged,
    runRecordVerify: () => ({ status: 3, stdout: '', stderr: `staged bytes differ from the recording: ${CTM}/server.js\n` }),
  });
  assert.equal(failed.ok, false);
  assert.match(failed.reason, /split record failed its proof \(lint\/split-records\.jsonl\)/);
  assert.match(failed.reason, /staged bytes differ from the recording: packages\/ctm\/server\.js/);
});

test('splitRecordResult fails closed on a spawn error or a missing status', () => {
  const thrown = splitRecordResult({ runRecordVerify: () => { throw new Error('spawn ENOENT'); } });
  assert.equal(thrown.ok, false);
  assert.match(thrown.reason, /could not run/);
  assert.match(thrown.reason, /spawn ENOENT/);

  const empty = splitRecordResult({ runRecordVerify: () => ({ status: null, stdout: '', stderr: '' }) });
  assert.equal(empty.ok, false);
  assert.match(empty.reason, /exited without a status/);

  const quiet = splitRecordResult({ runRecordVerify: () => ({ status: 3, stdout: '', stderr: '' }) });
  assert.equal(quiet.ok, false);
  assert.match(quiet.reason, /exited 3/);
});
