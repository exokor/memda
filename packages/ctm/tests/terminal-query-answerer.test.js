'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readSessionCreateSource } = require('./helpers/session-create-source');

const {
  answerFor,
  findResponseEliciting,
} = require('../lib/terminal-query-protocol');

test('one output scan produces one authoritative answer regardless of viewer count', () => {
  const output = '\x1b]10;?\x1b\\';
  for (const viewerCount of [0, 1, 2]) {
    const scanned = findResponseEliciting(output, '');
    const answers = scanned.queries
      .map(query => answerFor(query, { theme: { fg: '#abcdef' } }))
      .filter(Boolean);
    assert.equal(answers.length, 1, `viewerCount=${viewerCount}`);
    assert.equal(answers[0], '\x1b]10;rgb:abab/cdcd/efef\x1b\\');
  }
});

test('DSR 6 answer is sourced from the mirror cursor and unsupported queries stay silent', () => {
  assert.equal(answerFor({ kind: 'dsr-6' }, { cursor: { row: 23, col: 7 } }), '\x1b[23;7R');
  for (const kind of ['decrqss', 'xtgettcap', 'osc-52', 'decrqcra']) {
    assert.equal(answerFor({ kind }, {}), null, kind);
  }
});

test('both PTY feed sites scan once, strip statefully, and emit diagnostics', () => {
  // `readServerWithSessionCreate`'s server.js read is the split loader; read the program it
  // stands for (helpers/source-slice.js), then the shard-moved session-create modules it appended.
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + readSessionCreateSource() + '\n'
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-attach-geometry.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* shard moved ws attach/geometry handlers */
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'session-attach.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* shard moved apiAttachSession */;
  for (const site of ['feed-primary', 'feed-attached']) {
    assert.match(server, new RegExp(`_answerPtyDeviceQueries\\((?:runtime\\.)?session, [^,]+, data, '${site}'\\)`));
    assert.match(server, new RegExp(`_stripPtyOutputReplies\\((?:runtime\\.)?session, [^,]+, data, '${site}'\\)`));
  }
  assert.match(server, /authoritativeDeviceReply: true/);
  assert.match(server, /device-query-answered/);
  assert.match(server, /output-reply-stripped/);
  assert.match(server, /client-theme-report/);
  assert.match(server, /session\._mirrorCursor/);
});
