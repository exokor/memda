'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const SourceView = require('../public/js/reviews');

test('source request carries cwd, path, and owning session identity', () => {
  assert.equal(
    SourceView.buildSourceRequestPath({
      cwd: '/repo',
      path: 'src/app.js',
      sessionId: 'session-1',
    }),
    '/reviews/source?project=%2Frepo&path=src%2Fapp.js&sessionId=session-1'
  );
});


test('source hash preserves column for native navigation and reload', () => {
  const hash = SourceView.buildSourceHash({
    path: 'src/app.js',
    line: 12,
    col: 4,
    cwd: '/repo',
    sessionId: 'session-1',
  });
  const params = new URLSearchParams(hash.replace(/^#review&/, '').replace(/#L\d+$/, ''));
  assert.equal(params.get('line'), '12');
  assert.equal(params.get('col'), '4');
  assert.equal(params.get('session'), 'session-1');
});


test('source response keeps request identity separate from display location', () => {
  const view = SourceView.classifySourceResponse(200, {
    exists: true,
    path: '/scratch/generated.js',
    relPath: 'generated.js',
    project: '/scratch',
    requestPath: '/scratch/generated.js',
    requestProject: '/repo',
    sessionId: 'session-1',
    lines: [],
  });
  assert.equal(view.requestPath, '/scratch/generated.js');
  assert.equal(view.requestProject, '/repo');
  assert.equal(view.sessionId, 'session-1');
});
