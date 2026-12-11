'use strict';

// The submission wire-name lint compared counts with `!==`, so a
// legacy-identity field that moved OUT of server.js (or was simply removed) failed the lint
// as loudly as one that was added — a burn-down ledger that punishes burn-down. Every other
// ratchet in this repo is a ceiling (only-down). Red-first: a count BELOW the baseline must
// pass; a count ABOVE must fail; the baseline only ever ratchets down.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const lint = require('../bin/submission-wire-name-lint');

function fixture(files, baseline) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-name-ratchet-'));
  for (const [rel, src] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), src);
  }
  const baselinePath = path.join(root, 'baseline.json');
  fs.writeFileSync(baselinePath, JSON.stringify(baseline));
  return { root, baselinePath };
}

const WITH_LEGACY = "send({ type: 'memda-user', messageId: id,\n  text });\n";
const WITHOUT_LEGACY = "send({ type: 'memda-user',\n  text });\n";
const EMPTY = { 'server.js': '', 'lib/memda/turn.js': '', 'lib/prompt-submission-contract.js': '', 'public/js/prompt-submission-client.js': '' };

test('a count BELOW the baseline passes (burn-down and relocation are allowed)', () => {
  const { root, baselinePath } = fixture({ ...EMPTY, 'server.js': WITHOUT_LEGACY }, { 'server.js': { 'memda-user': 1 } });
  assert.equal(lint.run(root, baselinePath).ok, true);
});

test('a count ABOVE the baseline fails (the ratchet still bites)', () => {
  const { root, baselinePath } = fixture({ ...EMPTY, 'server.js': WITH_LEGACY }, { 'server.js': { 'memda-user': 0 } });
  const res = lint.run(root, baselinePath);
  assert.equal(res.ok, false);
  assert.match(res.output, /server\.js memda-user: 1 exceeds baseline 0/);
});

test('a scanned file with no baseline row is held to zero', () => {
  const { root, baselinePath } = fixture({ ...EMPTY, 'lib/prompt-submission-contract.js': WITH_LEGACY }, { 'server.js': { 'memda-user': 0 } });
  assert.equal(lint.run(root, baselinePath).ok, false, 'a legacy field in an unlisted scanned file must not slip through');
});
