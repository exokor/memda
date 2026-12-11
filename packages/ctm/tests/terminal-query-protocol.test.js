'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const protocol = require('../lib/terminal-query-protocol');

const ESC = '\x1b';
const ST = `${ESC}\\`;

const REPLIES = [
  ['osc-color', `${ESC}]10;rgb:c0c0/caca/f5f5${ST}`],
  ['osc-color', `${ESC}]11;#1a1b26\x07`],
  ['osc-palette', `${ESC}]4;7;rgb:ffff/ffff/ffff${ST}`],
  ['osc-clipboard', `${ESC}]52;c;dGVzdA==${ST}`],
  ['dsr-status', `${ESC}[0n`],
  ['dsr-cpr', `${ESC}[12;34R`],
  ['dsr-cpr', `${ESC}[?12;34R`],
  ['dsr-mode-997', `${ESC}[?997;1n`],
  ['da1', `${ESC}[?1;2c`],
  ['da2', `${ESC}[>0;276;0c`],
  ['xtversion', `${ESC}P>|xterm.js(6.0.0)${ST}`],
  ['decrpm', `${ESC}[?2004;1$y`],
  ['window-op', `${ESC}[8;40;120t`],
  ['kitty-kbd', `${ESC}[?7u`],
  ['focus', `${ESC}[I`],
  ['focus', `${ESC}[O`],
];

const QUERIES = [
  ['osc-10', `${ESC}]10;?${ST}`],
  ['osc-11', `${ESC}]11;?;?${ST}`],
  ['osc-12', `${ESC}]12;?${ST}`],
  ['osc-4', `${ESC}]4;7;?${ST}`],
  ['osc-5', `${ESC}]5;0;?${ST}`],
  ['osc-52', `${ESC}]52;c;?${ST}`],
  ['dsr-5', `${ESC}[5n`],
  ['dsr-6', `${ESC}[6n`],
  ['dec-dsr-6', `${ESC}[?6n`],
  ['da1', `${ESC}[c`],
  ['da2', `${ESC}[>c`],
  ['da3', `${ESC}[=c`],
  ['da1', `${ESC}Z`],
  ['xtversion', `${ESC}[>q`],
  ['decrqm', `${ESC}[?2004$p`],
  ['window-op', `${ESC}[18t`],
  ['kitty-kbd', `${ESC}[?u`],
  ['decrqss', `${ESC}P$qm${ST}`],
  ['xtgettcap', `${ESC}P+q544e${ST}`],
  ['decrqcra', `${ESC}[1;1;1;80;24*y`],
  ['enq', '\x05'],
];

test('classifies the complete xterm host-bound reply inventory', () => {
  for (const [kind, seq] of REPLIES) {
    const classified = protocol.classifyHostBoundReply(seq);
    assert.ok(classified, `expected reply classification for ${kind}`);
    assert.equal(classified.kind, kind);
    assert.equal(classified.seq, seq);
  }
  const compound = protocol.classifyHostBoundReply(REPLIES[0][1] + REPLIES[1][1]);
  assert.equal(compound.kind, 'compound');
  assert.equal(compound.replies.length, 2);
});

test('never classifies typing, mouse, arrows, mixed input, or bracketed paste as a reply', () => {
  const literal = `${ESC}]10;rgb:c0c0/caca/f5f5${ST}`;
  const negatives = [
    'plain text ]10;rgb:c0c0/caca/f5f5',
    `${ESC}[A`,
    `${ESC}[<0;10;20M`,
    `a${literal}`,
    `${literal}a`,
    `${ESC}[200~${literal}${ESC}[201~`,
  ];
  for (const value of negatives) {
    assert.equal(protocol.classifyHostBoundReply(value), null, JSON.stringify(value));
  }
});

test('does not mistake DA query forms for DA replies', () => {
  assert.equal(protocol.classifyHostBoundReply(`${ESC}[?0c`), null);
  assert.equal(protocol.classifyHostBoundReply(`${ESC}[>0c`), null);
  assert.equal(protocol.classifyHostBoundReply(`${ESC}[=0c`), null);
  assert.equal(protocol.classifyHostBoundReply(`${ESC}[?1c`).kind, 'da1');
  assert.equal(protocol.classifyHostBoundReply(`${ESC}[>0;276;0c`).kind, 'da2');
});

test('does not mistake clipboard, window, or kitty queries for replies', () => {
  assert.equal(protocol.classifyHostBoundReply(`${ESC}]52;c;?${ST}`), null);
  assert.equal(protocol.classifyHostBoundReply(`${ESC}[18t`), null);
  assert.equal(protocol.classifyHostBoundReply(`${ESC}[?u`), null);
  assert.equal(protocol.classifyHostBoundReply(`${ESC}]52;c;dGVzdA==${ST}`).kind, 'osc-clipboard');
  assert.equal(protocol.classifyHostBoundReply(`${ESC}[8;40;120t`).kind, 'window-op');
  assert.equal(protocol.classifyHostBoundReply(`${ESC}[?7u`).kind, 'kitty-kbd');
});

test('finds response-eliciting queries with bounded carry across every split', () => {
  for (const [kind, seq] of QUERIES) {
    for (let split = 0; split <= seq.length; split += 1) {
      const first = protocol.findResponseEliciting(seq.slice(0, split), '');
      const second = protocol.findResponseEliciting(seq.slice(split), first.carry);
      const found = [...first.queries, ...second.queries];
      assert.equal(found.length, 1, `${kind} split=${split}`);
      assert.equal(found[0].kind, kind, `${kind} split=${split}`);
      assert.ok(second.carry.length <= protocol.MAX_CARRY_BYTES);
    }
  }
});

test('stateful reply stripping survives every byte-boundary split', () => {
  for (const [kind, seq] of REPLIES.filter(([, value]) => value.endsWith(ST) || value.endsWith('\x07'))) {
    for (let split = 0; split <= seq.length; split += 1) {
      const first = protocol.stripRepliesStateful(`before${seq.slice(0, split)}`, '');
      const second = protocol.stripRepliesStateful(`${seq.slice(split)}after`, first.carry);
      assert.equal(first.cleaned + second.cleaned + second.carry, 'beforeafter', `${kind} split=${split}`);
      assert.equal(first.stripped.length + second.stripped.length, 1, `${kind} split=${split}`);
    }
  }
});

test('neuters queries and replies from replay payloads without changing display bytes', () => {
  const payload = `before${QUERIES[0][1]}middle${REPLIES[0][1]}after`;
  assert.equal(protocol.neuterQueries(payload), 'beforemiddleafter');
  assert.equal(protocol.neuterQueries('ordinary ]10;? text'), 'ordinary ]10;? text');
});

test('authoritative answers use harvested theme and mirror cursor state', () => {
  assert.equal(
    protocol.answerFor({ kind: 'osc-10' }, { theme: { fg: '#123456' } }),
    `${ESC}]10;rgb:1212/3434/5656${ST}`,
  );
  assert.equal(
    protocol.answerFor({ kind: 'dsr-6' }, { cursor: { row: 17, col: 42 } }),
    `${ESC}[17;42R`,
  );
  assert.equal(protocol.answerFor({ kind: 'decrqss' }, {}), null);
  assert.equal(protocol.answerFor({ kind: 'xtgettcap' }, {}), null);
  assert.equal(protocol.answerFor({ kind: 'osc-52' }, {}), null);
  assert.equal(protocol.answerFor({ kind: 'decrqcra' }, {}), null);
});

test('firewall drops replies before a mock PTY write and exempts the authority', () => {
  const writes = [];
  const drops = [];
  const reply = `${ESC}[0n`;
  // The firewall now
  // returns the writer's own return value rather than a hardcoded `true` -- these mocks
  // return an explicit boolean (what a real HostedPtyAdapter.write posted result looks
  // like) instead of relying on Array.prototype.push's length return.
  assert.equal(protocol.writeWithDeviceReplyFirewall({
    data: reply,
    write: data => { writes.push(data); return true; },
    onDrop: classification => drops.push(classification.kind),
  }), false);
  assert.deepEqual(writes, []);
  assert.deepEqual(drops, ['dsr-status']);

  assert.equal(protocol.writeWithDeviceReplyFirewall({ data: 'a', write: data => { writes.push(data); return true; } }), true);
  assert.equal(protocol.writeWithDeviceReplyFirewall({ data: reply, exempt: true, write: data => { writes.push(data); return true; } }), true);
  assert.deepEqual(writes, ['a', reply]);
});

test('server, worker, and client use the shared implementation and old window guards stay deleted', () => {
  const root = path.join(__dirname, '..');
  const client = fs.readFileSync(path.join(root, 'public/js/terminal-query-protocol.js'), 'utf8');
  const lib = fs.readFileSync(path.join(root, 'lib/terminal-query-protocol.js'), 'utf8');
  assert.match(client, /CTMTerminalQueryProtocol/);
  assert.match(lib, /public\/js\/terminal-query-protocol/);

  const index = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  assert.doesNotMatch(index, /_terminalRestoreReplayActive|_suppressTerminalGeneratedInputUntil/);
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.doesNotMatch(server, /function _restoreScrollbackCacheFromChunks/);
  const worker = require('./helpers/source-slice').readLogicalSource('packages/ctm/workers/db-owner-worker.js');
  assert.doesNotMatch(server + worker, /stripLeakedTerminalGeneratedColorReplies/);
});
