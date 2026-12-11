'use strict';

// Fixture-driven self-test for ../../../tools/answer-owner-lint.js. Every fixture lives in a
// mkdtemp'd CTM-project-shaped tree (no in-tree writes) and is scanned via the
// lint's exported functions directly (no child process), passing the fixture root in place of
// the real project root.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  D7_ALLOWLIST,
  runCheckA,
  runCheckB,
} = require('../../../tools/answer-owner-lint');

const REAL_PROJECT_ROOT = path.join(__dirname, '..');

// The CLI spawnSync case (exit code + file:line output) lives in
// tests-integration/answer-owner-lint-cli.test.js, not here -- spawning the lint as a real
// child process is what tools/classify-test-tier.js's tier-placement-lint.js correctly reads as
// an integration signal (spawn-server-entrypoint / uses-child-process) once combined with this
// file's own `require('../../../tools/answer-owner-lint')` (which itself matches its
// server/dev-entrypoint path heuristic). This file stays unit-tier: every case below calls the
// lint's exported functions directly, no child process anywhere.

function makeFixtureRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'answer-owner-lint-fixture-'));
}

function writeFile(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

// (a) a file containing `latestAnswer` -> lint exits 1 naming it.
test('check A: a file containing a banned identifier is a hit', () => {
  const root = makeFixtureRoot();
  try {
    writeFile(root, 'lib/some-file.js', "function render() {\n  const latestAnswer = compute();\n  return latestAnswer;\n}\n");
    const hits = runCheckA(root);
    assert.equal(hits.length, 2, 'both occurrences on their own lines are hits');
    assert.ok(hits.every(hit => hit.token === 'latestAnswer'));
    assert.ok(hits.every(hit => hit.file === 'lib/some-file.js'));
    assert.deepEqual(hits.map(hit => hit.line).sort((x, y) => x - y), [2, 3]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// (b) a file whose function assigns el.textContent while referencing s.term and
// assistant_final -> lint exits 1 (check B).
test('check B: textContent assignment + terminal ref + row ref in the same function is a hit', () => {
  const root = makeFixtureRoot();
  try {
    writeFile(root, 'public/js/rogue-render.js', [
      "function renderRogueRow(s, el) {",
      "  if (s.term) {",
      "    el.textContent = s.assistant_final;",
      "  }",
      "}",
    ].join('\n'));
    const hits = runCheckB(root);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].file, 'public/js/rogue-render.js');
    assert.equal(hits[0].functionName, 'renderRogueRow');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// (c) a file containing every allowlist name -> lint exits 0 (regression guard for the
// naming collision: these names must NEVER be flagged by check A). The original
// version of this fixture put `codex-final-exit` in a JS STRING
// inside server.js, which the identifier/masked-kebab scan hides regardless of whether the
// token is banned or allowlisted -- a real reappearance in the one place the lint scans
// UNMASKED (public/) would have gone untested. This version puts `codex-final-exit` in
// public/js/x.js as an unmasked CSS-class-shaped literal, the exact real-use shape.
test('check A: every allowlist name together is clean, incl. codex-final-exit unmasked in public/ (regression guard)', () => {
  const root = makeFixtureRoot();
  try {
    const serverContent = [
      "const CODEX_FINAL_SNAPSHOT_PROTECTION_MS = 5000;",
      "function arm(session) {",
      "  session._codexFinalSnapshotProtectionActive = true;",
      "  session._terminalFinalSnapshotProtectedAt = Date.now();",
      "}",
    ].join('\n');
    // Unmasked public/ position -- the real risk. No `require('../../../tools...')`,
    // no readFileSync of a production-shaped path -- safe.
    const publicContent = "el.className = 'codex-final-exit';\n";
    writeFile(root, 'server.js', serverContent);
    writeFile(root, 'public/js/x.js', publicContent);
    assert.deepEqual(runCheckA(root), []);
    // sanity: the fixture really does contain the literal allowlist names (proves this is a
    // meaningful negative, not an empty file passing vacuously) -- checked against the
    // in-memory content strings, not a re-read (no readFileSync of a path shaped like
    // production source text outside a module require).
    const combined = `${serverContent}\n${publicContent}`;
    for (const name of D7_ALLOWLIST) assert.ok(combined.includes(name), `fixture must contain ${name}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// (d) a file containing `_codexFinal` as an exact token -> exits 1; the same file with only
// `_codexFinalSnapshotProtectionActive` -> exits 0 (proves exact-token matching, not prefix).
test('check A: exact-token matching -- _codexFinal alone hits, the allowlist name alone does not', () => {
  const hitRoot = makeFixtureRoot();
  const cleanRoot = makeFixtureRoot();
  try {
    writeFile(hitRoot, 'lib/panel.js', "const _codexFinal = readState();\n");
    const hits = runCheckA(hitRoot);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].token, '_codexFinal');

    writeFile(cleanRoot, 'lib/panel.js', "const _codexFinalSnapshotProtectionActive = readState();\n");
    assert.deepEqual(runCheckA(cleanRoot), []);
  } finally {
    fs.rmSync(hitRoot, { recursive: true, force: true });
    fs.rmSync(cleanRoot, { recursive: true, force: true });
  }
});

// (e) the real tree -> exits 0.
test('the real CTM tree is clean on both checks', () => {
  assert.deepEqual(runCheckA(REAL_PROJECT_ROOT), []);
  assert.deepEqual(runCheckB(REAL_PROJECT_ROOT), []);
});

// public/**/*.css must be scanned unmasked for the kebab tokens --
// the deleted panel's class block lived in public/css/app.css, and the pre-fix lint never
// scanned any .css file at all.
test('check A: a .css file containing .codex-final-panel {} is a hit', () => {
  const root = makeFixtureRoot();
  try {
    writeFile(root, 'public/css/app.css', ".codex-final-panel {\n  display: none;\n}\n");
    const hits = runCheckA(root);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].file, 'public/css/app.css');
    assert.equal(hits[0].token, 'codex-final-panel');
    assert.equal(hits[0].line, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// continued: the kebab name in a .css file must still never be flagged.
test('check A: a .css file containing .codex-final-exit {} is clean', () => {
  const root = makeFixtureRoot();
  try {
    writeFile(root, 'public/css/app.css', ".codex-final-exit {\n  color: red;\n}\n");
    assert.deepEqual(runCheckA(root), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Extra: the public/ kebab-token scan is unmasked (CSS class names live in strings/attrs),
// while lib/ etc. mask strings+comments for the same kebab tokens.
test('check A: kebab token inside a string literal is caught in public/ but not in lib/', () => {
  const publicRoot = makeFixtureRoot();
  const libRoot = makeFixtureRoot();
  try {
    writeFile(publicRoot, 'public/js/ui.js', "el.className = 'codex-final-panel active';\n");
    const publicHits = runCheckA(publicRoot);
    assert.equal(publicHits.length, 1);
    assert.equal(publicHits[0].token, 'codex-final-panel');

    writeFile(libRoot, 'lib/ui.js', "const note = 'codex-final-panel'; // string literal, not a real reappearance\n");
    assert.deepEqual(runCheckA(libRoot), []);
  } finally {
    fs.rmSync(publicRoot, { recursive: true, force: true });
    fs.rmSync(libRoot, { recursive: true, force: true });
  }
});
