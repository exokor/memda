'use strict';

// The fence never
// selects the grid. In PTY-grid mode `_pushSecondarySnapshots` used to serialize a fenced
// viewer at ITS OWN (stale) grid instead of the PTY grid -- a static source-gate pinned the
// `invalidBaseline` grid-selection clause's absence.
//
// The fence itself (`ws._invalidBaseline`) is deleted, along with the
// keyframe-grant check this file used to pin as the one permitted occurrence pair. Zero
// `_invalidBaseline` references remain anywhere in either function now.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { extractFunctionSource, maskStringsAndComments } = require('./helpers/source-slice.js');

const SERVER_PATH = path.join(__dirname, '..', 'server.js');
const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

test('(i) _pushSecondarySnapshots body has no invalidBaseline grid-selection clause and no fence reference left', () => {
  const { text } = extractFunctionSource(server, '_pushSecondarySnapshots', {
    kind: 'function',
    sourcePath: SERVER_PATH,
  });
  assert.equal(text.includes('!invalidBaseline'), false, 'no more `!invalidBaseline` grid clause');
  assert.equal(text.includes('const invalidBaseline'), false, 'no more local `invalidBaseline` variable');
  const codeOnly = maskStringsAndComments(text);
  assert.equal(codeOnly.includes('_invalidBaseline'), false, 'the fence is deleted -- no code reference remains');
});

test('(ii) _secondaryPushRecipients body has no _invalidBaseline reference in CODE (comments may still narrate the removed fallback)', () => {
  const { text } = extractFunctionSource(server, '_secondaryPushRecipients', {
    kind: 'function',
    sourcePath: SERVER_PATH,
  });
  const codeOnly = maskStringsAndComments(text);
  assert.equal(codeOnly.includes('_invalidBaseline'), false, 'the fence must not select recipients any more');
});
