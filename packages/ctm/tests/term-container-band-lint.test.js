'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { analyze } = require('../bin/term-container-band-lint');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const source = readDashboardClientSource(path.join(__dirname, '..'));
// The index.html <style> block moved to public/css/app.css; the
// .term-container band CSS lives there now, so the lint (and this test) must
// look at both sources.
const appCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'app.css'), 'utf8');

test('current terminal container bands satisfy the overlay contract', () => {
  const result = analyze(source, appCss);
  assert.deepEqual(result.failures, []);
  assert.ok(result.mounts.length >= 6);
  assert.ok(result.mounts.some(item => item.className === 'resume-option-strip'));
});

test('a deliberate in-flow attachment shelf fails with the house precedent', () => {
  const brokenCss = appCss.replace(
    /\.resume-option-strip \{[\s\S]*?position:\s*absolute/,
    '.resume-option-strip {\n    position: relative;\n    flex: 0 0 64px;\n    min-height: 64px'
  );
  const result = analyze(source, brokenCss);
  assert.ok(result.failures.some(message => message.includes('.resume-option-strip')));
  assert.ok(result.failures.some(message => message.includes('absolute overlay precedent')));
});

test('container class rename fails closed instead of passing with zero discovery', () => {
  const renamedCss = appCss.replaceAll('.term-container', '.renamed-terminal-container');
  const result = analyze(source, renamedCss);
  assert.ok(result.failures.some(message => message.includes('container discovery is stale')));
});
