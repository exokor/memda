'use strict';

// run_shell surfaces a non-fatal advisory when the agent recursively clones a
// project/site into a working copy — the scatter antipattern.
// The actual ENFORCEMENT is now a location boundary (writes confined to the project
// root; see tests/output-boundary.test.js + the OS sandbox), not this name heuristic.
// This advisory just nudges the model; it never blocks.

const test = require('node:test');
const assert = require('node:assert');

const { looksLikeProjectClone } = require('../tools/local-tools');

test('flags recursive directory copies (the clone antipattern) for the soft advisory', () => {
  assert.ok(looksLikeProjectClone('cp -R /a/site /a/site-v2-fixed'));
  assert.ok(looksLikeProjectClone('cp -r src dst'));
  assert.ok(looksLikeProjectClone('cp -a project backup'));
  assert.ok(looksLikeProjectClone('cp -Rf /a /b'));
  assert.ok(looksLikeProjectClone('cp --recursive a b'));
  assert.ok(looksLikeProjectClone('cd /work && DEST=site-v2-fixed-$(date +%H%M%S) && cp -R ../site "$DEST"'));
  assert.ok(looksLikeProjectClone('rsync -a site/ site-copy/'));
});

test('does NOT flag plain single-file copies or unrelated commands', () => {
  assert.ok(!looksLikeProjectClone('cp index.html index.bak'), 'single-file cp without -r is fine');
  assert.ok(!looksLikeProjectClone('cp -p a.txt b.txt'), 'preserve-attrs but non-recursive');
  assert.ok(!looksLikeProjectClone('scp -r host:/a /b'), 'scp is remote copy, not a local project clone');
  assert.ok(!looksLikeProjectClone('ls -R src'));
  assert.ok(!looksLikeProjectClone('grep -r TODO .'));
  assert.ok(!looksLikeProjectClone(''));
  assert.ok(!looksLikeProjectClone(undefined));
});
