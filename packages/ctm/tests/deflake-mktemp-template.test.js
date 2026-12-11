'use strict';

// tools/deflake.sh creates its per-run log with mktemp. BSD mktemp (macOS) substitutes only a
// TRAILING run of Xs: a template like `deflake-run-XXXXXX.log` creates the LITERAL file, so a
// killed run leaves it behind and every later run dies with "mkstemp: File exists" (hit while
// gathering flake evidence for tests-integration/coding-orchestrator.test.js). Portable templates
// end in the Xs. This guard reads the script so the regression cannot come back on either libc.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const SCRIPT = path.join(__dirname, '..', '..', '..', 'tools', 'deflake.sh');
const { sanitizeDeflakeOutput } = require('../../../tools/deflake-log-sanitize');

// Only real templates (a `${...}`- or `/`-rooted path argument) — prose such as "mktemp (macOS)"
// in comments must not match.
function mktempTemplates(source) {
  return [...source.matchAll(/mktemp\s+"?((?:\$\{|\/)[^"\s)]+)"?/g)].map((m) => m[1]);
}

test('red-first fixture: a template with a suffix after the Xs is rejected', () => {
  const bad = mktempTemplates('LOG="$(mktemp "${TMPDIR:-/tmp}/deflake-run-XXXXXX.log")"');
  assert.equal(bad.length, 1);
  assert.doesNotMatch(bad[0], /X{6,}"?$/, 'fixture must NOT end in Xs (that is the bug shape)');
});

test('every mktemp template in tools/deflake.sh ends in its X run (BSD mktemp portability)', () => {
  const templates = mktempTemplates(fs.readFileSync(SCRIPT, 'utf8'));
  assert.ok(templates.length >= 1, 'deflake.sh must still create its run log with mktemp');
  for (const t of templates) {
    assert.match(t, /X{6,}$/, `mktemp template "${t}" must end in its X run — BSD mktemp ignores Xs followed by a suffix`);
  }
});

test('CTM rendering specs use the pinned Playwright runner in deflake.sh', () => {
  const source = fs.readFileSync(SCRIPT, 'utf8');
  const renderingGuard = source.indexOf('tests/rendering/*.spec.js');
  const playwrightCommand = source.indexOf(
    'npx --no-install playwright test --config tests/rendering/playwright.config.js "$REL" --project=full --retries=0'
  );
  const ordinaryRunner = source.indexOf('node "$RUNNER" "$REL"');

  assert.ok(renderingGuard >= 0, 'rendering-spec branch must target CTM tests/rendering/*.spec.js');
  assert.ok(playwrightCommand > renderingGuard, 'rendering specs must invoke Playwright after the branch guard');
  assert.ok(ordinaryRunner > playwrightCommand, 'ordinary CTM/Memda files must retain the existing runner path');
});

test('deflake evidence logs redact a separate copy while preserving raw run diagnostics', () => {
  const source = fs.readFileSync(SCRIPT, 'utf8');
  assert.match(source, /cp -- "\$RUN_LOG" "\$BODY_LOG"/);
  assert.match(
    source,
    /deflake-log-sanitize\.js" --in-place "\$ROOT" "\$\{TMPDIR:-\/tmp\}" "\$BODY_LOG"/
  );
  assert.match(source, /cat "\$BODY_LOG"/);
  assert.doesNotMatch(source, /deflake-log-sanitize\.js[^\n]*"\$RUN_LOG"/);
  assert.doesNotMatch(source, /sed -e "s#\$\{ROOT\}/);
});

test('deflake sanitizer replaces metacharacter roots literally and preserves distinct neighbors', () => {
  const repo = '/tmp/repo[ab]+';
  const tmp = '/tmp/repo[ab]+/tmp[cd]+';
  const output = [
    `repo=${repo}`,
    `tmp=${tmp}`,
    'repo-neighbor=/tmp/repoa+',
    'tmp-neighbor=/tmp/repo[ab]+/tmpc+',
  ].join('\n');
  assert.deepEqual(sanitizeDeflakeOutput(output, repo, tmp).split('\n'), [
    'repo=<repo>',
    'tmp=<tmpdir>',
    'repo-neighbor=<tmpdir>/repoa+', // a /tmp path root is the temp root on every OS
    'tmp-neighbor=<repo>/tmpc+',
  ]);
});
