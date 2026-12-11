'use strict';

// The generated MESSAGE_TABLE block is duplicated in two
// places -- protocol/messages.js (server, CommonJS) and public/js/protocol.js (client, browser
// script). Both are meant to be regenerated together from protocol/message-table.json by
// bin/generate-protocol-table.js and are byte-identical inside their GENERATED:BEGIN/END markers.
// A hand-edit to only one side (client/server protocol drift) is exactly the failure this test
// guards against, so it pins the block in three places:
//   1. the GENERATED block text is byte-identical between the two files;
//   2. protocol/message-table.json (the canonical source) matches protocol/messages.js's
//      MESSAGE_TABLE, key for key;
//   3. the terminal-bootstrap frame family is present and identical in all three mirrors.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SERVER_PATH = path.join(ROOT, 'protocol', 'messages-table.js');
const CLIENT_PATH = path.join(ROOT, 'public', 'js', 'protocol.js');
const TABLE_JSON_PATH = path.join(ROOT, 'protocol', 'message-table.json');

const BEGIN_MARK = '/* GENERATED:BEGIN -- run `node bin/generate-protocol-table.js` to regenerate; do not hand-edit */';
const END_MARK = '/* GENERATED:END */';

function extractGeneratedBlock(text) {
  const start = text.indexOf(BEGIN_MARK);
  const end = text.indexOf(END_MARK, start);
  assert.ok(start >= 0 && end > start, 'GENERATED:BEGIN/END markers must be present');
  return text.slice(start, end + END_MARK.length);
}

const serverText = fs.readFileSync(SERVER_PATH, 'utf8');
const clientText = fs.readFileSync(CLIENT_PATH, 'utf8');
const tableJson = JSON.parse(fs.readFileSync(TABLE_JSON_PATH, 'utf8'));

test('the GENERATED MESSAGE_TABLE block is byte-identical between server and client protocol modules', () => {
  const serverBlock = extractGeneratedBlock(serverText);
  const clientBlock = extractGeneratedBlock(clientText);
  assert.equal(serverBlock, clientBlock,
    'client/server protocol drift: public/js/protocol.js and protocol/messages.js disagree');
});

test('protocol/message-table.json (canonical source) matches protocol/messages.js MESSAGE_TABLE', () => {
  const { MESSAGE_TABLE } = require('../protocol/messages.js');
  const jsonTypes = tableJson.types;
  assert.deepEqual(
    Object.keys(jsonTypes).sort(),
    Object.keys(MESSAGE_TABLE).sort(),
    'message-table.json and messages.js MESSAGE_TABLE must register the same set of types',
  );
  for (const type of Object.keys(jsonTypes)) {
    assert.deepEqual(jsonTypes[type], MESSAGE_TABLE[type], `type "${type}" drifted between message-table.json and messages.js`);
  }
});

test('terminal bootstrap request, ACK, result, failure, ready, and flush-complete proof are exact no-envelope frame protocol messages in all mirrors', () => {
  const { MESSAGE_TABLE } = require('../protocol/messages.js');
  const expected = {
    'terminal-bootstrap': { direction: 'c2s', family: 'frame', envelope: 'exempt' },
    'terminal-bootstrap-ack': { direction: 'c2s', family: 'frame', envelope: 'exempt' },
    'terminal-bootstrap-result': { direction: 's2c', family: 'frame', envelope: 'exempt' },
    'terminal-bootstrap-failed': { direction: 's2c', family: 'frame', envelope: 'exempt' },
    'terminal-bootstrap-flush-complete': { direction: 's2c', family: 'frame', envelope: 'exempt' },
    'terminal-bootstrap-ready': { direction: 's2c', family: 'frame', envelope: 'exempt' },
  };
  const clientBlock = extractGeneratedBlock(clientText);
  for (const [type, entry] of Object.entries(expected)) {
    assert.deepEqual(tableJson.types[type], entry, `message-table.json: ${type}`);
    assert.deepEqual(MESSAGE_TABLE[type], entry, `protocol/messages.js: ${type}`);
    assert.match(clientBlock, new RegExp(`"${type}": \\{\\n    "direction": "${entry.direction}",\\n    "family": "frame",\\n    "envelope": "exempt"`));
  }
});
