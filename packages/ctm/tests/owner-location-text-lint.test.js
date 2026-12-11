'use strict';

// Self-test for bin/owner-location-text-lint.js — the text ratchet that fences the "owner is at the
// hub" guesses and the two claimed authority columns, both at a ceiling of zero.
//
// Three layers, in this order:
//   * `occurrencesIn` — the literal, case-insensitive matcher, at line granularity;
//   * `scanRule` — the walk + `allowFiles` arithmetic, over a temp tree (never in-tree, H-7);
//   * the lint's own `run()` entry point — a PLANTED NEGATIVE CONTROL (a temp tree that must fail,
//     status 1) beside the SHIPPED
//     config's own zero baseline (the tree the commit gate scans must pass, exit 0), so a matcher
//     that silently stopped matching would fail here instead of passing quietly.
//
// The phrases below are written as data on purpose: this file lives under `tests/`, which the walk
// skips at every rule, so the fence never scans its own test.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const lint = require('../bin/owner-location-text-lint');
const PROJECT_ROOT = path.join(__dirname, '..');
const SHIPPED_CONFIG = path.join(PROJECT_ROOT, 'lint', 'owner-location-text.config.json');

const HUB_GUESS = 'normally the hub';
const HUB_FALLBACK = "|| 'hub'";

/** A temp dir that is always removed, even when a case fails. */
function tempDir(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

/**
 * The lint's own `run()` entry point — the function `main()` calls — with the two streams captured, so
 * the status asserted here is the status the commit gate exits with. A thrown config error (a missing
 * `--config`, no rules, no phrases) is the same 2 `main()` reports.
 */
function runLint(args) {
  let stdout = '';
  let stderr = '';
  try {
    return { status: lint.run(args, { stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; } }), stdout, stderr };
  } catch (error) {
    return { status: 2, stdout, stderr: stderr + `[owner-location-text-lint] ${error.message}\n` }; // HANDLE: main()'s own exit-2 path
  }
}

test('occurrencesIn: a literal phrase matches case-insensitively, once per line, with 1-based lines', () => {
  const text = [
    'const untouched = 1;',
    `// ${HUB_GUESS} Mac drives the browser`,
    `  const name = given ${HUB_FALLBACK};`,
    `${HUB_GUESS.toUpperCase()} is the same guess`,
    'const near = "normal ly the hub";',
  ].join('\n');
  assert.deepEqual(lint.occurrencesIn(text, [HUB_GUESS, HUB_FALLBACK]), [
    { line: 2, phrase: HUB_GUESS },
    { line: 3, phrase: HUB_FALLBACK },
    { line: 4, phrase: HUB_GUESS },
  ]);
  // Two different phrases can hit the same line; each is its own occurrence.
  assert.deepEqual(lint.occurrencesIn(`${HUB_GUESS} ${HUB_FALLBACK}`, [HUB_GUESS, HUB_FALLBACK]), [
    { line: 1, phrase: HUB_GUESS },
    { line: 1, phrase: HUB_FALLBACK },
  ]);
  assert.deepEqual(lint.occurrencesIn('nothing to see here', [HUB_GUESS]), []);
  assert.deepEqual(lint.occurrencesIn('', [HUB_GUESS]), []);
  // A non-string body is stringified, never a throw (the walk feeds it raw bytes).
  assert.equal(lint.occurrencesIn(null, [HUB_GUESS]).length, 0);
});

test('scanRule: every hit is reported, sorted by file then line, and skipped dirs are never read', (t) => {
  const root = tempDir(t, 'owner-location-lint-scan-');
  fs.mkdirSync(path.join(root, 'skim', 'nested'), { recursive: true });
  fs.mkdirSync(path.join(root, 'skim', 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(root, 'skim', 'b.js'), `const who = given ${HUB_FALLBACK};\n// ${HUB_GUESS}\n`);
  fs.writeFileSync(path.join(root, 'skim', 'nested', 'a.js'), `// ${HUB_GUESS} Mac\n`);
  fs.writeFileSync(path.join(root, 'skim', 'notes.md'), `The ${HUB_GUESS} guess.\n`);
  fs.writeFileSync(path.join(root, 'skim', 'node_modules', 'vendored.js'), `// ${HUB_GUESS}\n`);
  fs.writeFileSync(path.join(root, 'skim', 'clean.js'), 'const owner = machineSelf.current().displayName;\n');

  const rule = { id: 'fixture', roots: ['skim'], phrases: [HUB_GUESS, HUB_FALLBACK] };
  assert.deepEqual(lint.scanRule(rule, root), [
    { file: 'skim/b.js', line: 1, phrase: HUB_FALLBACK },
    { file: 'skim/b.js', line: 2, phrase: HUB_GUESS },
    { file: 'skim/nested/a.js', line: 1, phrase: HUB_GUESS },
    { file: 'skim/notes.md', line: 1, phrase: HUB_GUESS },
  ], 'the walk is recursive and `.md` is in the default extension set');
  assert.equal(lint.scanRule(rule, root).some((hit) => hit.file.includes('node_modules')), false,
    'node_modules is skipped at every depth');
});

test('scanRule allows one file, or one phrase in one file, through allowFiles — nothing wider', (t) => {
  const root = tempDir(t, 'owner-location-lint-allow-');
  fs.mkdirSync(path.join(root, 'skim'), { recursive: true });
  fs.writeFileSync(path.join(root, 'skim', 'kept.js'), `// ${HUB_GUESS}\nconst name = given ${HUB_FALLBACK};\n`);
  fs.writeFileSync(path.join(root, 'skim', 'other.js'), `// ${HUB_GUESS}\n`);
  const base = { id: 'fixture', roots: ['skim'], phrases: [HUB_GUESS, HUB_FALLBACK] };

  // A phrases-less row allows EVERY phrase in that one file — and only that file.
  assert.deepEqual(lint.scanRule(Object.assign({}, base, {
    allowFiles: [{ file: 'skim/kept.js', reason: 'fixture: the file the row names' }],
  }), root), [{ file: 'skim/other.js', line: 1, phrase: HUB_GUESS }]);

  // A row that names its phrases lets exactly those through: the other phrase in the SAME file still trips.
  assert.deepEqual(lint.scanRule(Object.assign({}, base, {
    allowFiles: [{ file: 'skim/kept.js', phrases: [HUB_FALLBACK], reason: 'fixture: one phrase only' }],
  }), root), [
    { file: 'skim/kept.js', line: 1, phrase: HUB_GUESS },
    { file: 'skim/other.js', line: 1, phrase: HUB_GUESS },
  ]);

  // A row for a file that is not there, or with a leading `./`, is inert / normalized — never a throw.
  assert.equal(lint.scanRule(Object.assign({}, base, {
    allowFiles: [{ file: './skim/absent.js' }, null, {}, { phrases: [HUB_GUESS] }],
  }), root).length, 3);
});

test('the CLI: a planted violation fails (exit 1) and names the file, line and phrase', (t) => {
  const root = tempDir(t, 'owner-location-lint-plant-');
  fs.mkdirSync(path.join(root, 'cfg'), { recursive: true });
  fs.mkdirSync(path.join(root, 'proj', 'skim'), { recursive: true });
  const configPath = path.join(root, 'cfg', 'owner-location-text.config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    version: 1,
    projectRoot: '../proj',
    rules: [{ id: 'planted', roots: ['skim'], phrases: [HUB_GUESS] }],
  }));
  const planted = path.join(root, 'proj', 'skim', 'planted.js');
  fs.writeFileSync(planted, `const name = '${HUB_GUESS}';\n`);

  const failed = runLint(['--config', configPath]);
  assert.equal(failed.status, 1, 'a planted occurrence must fail the lint');
  assert.match(failed.stderr, /planted: 1 > ceiling 0/);
  assert.match(failed.stderr, /skim\/planted\.js:1: "normally the hub"/);

  // The SAME config over a clean file passes: the failure above was the phrase, not the fixture.
  fs.writeFileSync(planted, 'const name = machineSelf.current().displayName;\n');
  const clean = runLint(['--config', configPath]);
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /ok \(1 rule\(s\), 0 occurrences\)/);

  // --report is the same walk, exit 0, and prints every occurrence instead of failing.
  fs.writeFileSync(planted, `// ${HUB_GUESS}\n`);
  const report = runLint(['--config', configPath, '--report']);
  assert.equal(report.status, 0, report.stderr);
  assert.match(report.stdout, /rule planted: 1 occurrence\(s\)/);
  assert.match(report.stdout, /total 1 occurrence\(s\) across 1 rule\(s\)/);
});

test('the CLI: a bad invocation or an unusable config exits 2, never 0', (t) => {
  assert.equal(runLint([]).status, 2, 'no --config is a usage error');
  assert.match(runLint([]).stderr, /usage: owner-location-text-lint\.js --config <path>/);

  const root = tempDir(t, 'owner-location-lint-badcfg-');
  const empty = path.join(root, 'no-rules.json');
  fs.writeFileSync(empty, JSON.stringify({ version: 1, rules: [] }));
  assert.equal(runLint(['--config', empty]).status, 2, 'a config with no rules is unusable');

  const phraseLess = path.join(root, 'no-phrases.json');
  fs.writeFileSync(phraseLess, JSON.stringify({ rules: [{ id: 'x', roots: ['.'] }] }));
  assert.equal(runLint(['--config', phraseLess]).status, 2, 'a rule with no phrases is unusable');

  assert.equal(runLint(['--config', path.join(root, 'absent.json')]).status, 2, 'a missing config is unusable');
});

test('the shipped config: two rules, resolved against the repo root, and a ZERO baseline', () => {
  const { config, projectRoot } = lint.loadConfig(['--config', SHIPPED_CONFIG]);
  assert.equal(projectRoot, path.resolve(PROJECT_ROOT, '../..'), 'projectRoot resolves to the repo root');
  assert.deepEqual(config.rules.map((rule) => rule.id), ['owner-location-text', 'authority-column']);
  // Fences the four hub-guess phrases; the second rule fences the two claimed authority columns.
  assert.deepEqual(config.rules[0].phrases, ['driving this session', 'normally the hub', 'owner sits at', "|| 'hub'"]);
  assert.deepEqual(config.rules[1].phrases, ['claimed_actor', 'claimed_source']);
  // Every allow-listed row carries a reason (itself a reviewed diff — there is no baseline file).
  for (const rule of config.rules) {
    for (const row of rule.allowFiles || []) {
      assert.equal(typeof row.file, 'string');
      assert.ok(row.reason && row.reason.length > 10, `${rule.id}:${row.file} needs a reason`);
    }
  }

  // The real tree — what the commit gate scans — is at the zero ceiling, and the walk really saw files.
  const result = runLint(['--config', SHIPPED_CONFIG]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ok \(2 rule\(s\), 0 occurrences\)/);
  assert.equal(runLint(['--config', SHIPPED_CONFIG, '--report']).status, 0, '--report agrees with the default run');
});
