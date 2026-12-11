'use strict';

// The pure builder behind the external network
// guard's allowlist-mode pool-origin admission. Every host here is made up (`*.example.test`,
// `100.64.0.x`, `192.0.2.x`) — the builder's ONLY input is persisted machine rows ∩ live pool
// membership, and these tests pin exactly that (and that no request body / session text / in-memory peer
// list can widen it).

const assert = require('node:assert/strict');
const test = require('node:test');

const { poolMemberOrigins } = require('../lib/pool-origin-admission');

// A row in the shape db.listMachineRows() returns (the parsed row: url/urls/lanTls/peer), the same
// shape tests-integration/machine-registry.test/parts/01-create-fake.js produces.
function memberRow(instanceId, overrides = {}) {
  return {
    instanceId,
    displayName: '',
    url: '',
    urls: [],
    lanTls: null,
    peer: null,
    ...overrides,
  };
}

const member = (ids) => (id) => ids.includes(id);

test('poolMemberOrigins: a current member\'s url/urls/lanTls.urls/relayOrigins all produce host:port pairs', () => {
  const rows = [
    memberRow('m-1', {
      url: 'https://100.64.0.10:3466',
      urls: ['https://100.64.0.10:3466', 'http://192.0.2.5:8080'],
      lanTls: { fingerprint: 'AA:BB', urls: ['https://192.0.2.5:3466'] },
      peer: { memberKey: 'k', relayOrigins: ['https://m-1.r.example.test'] },
    }),
  ];
  const set = poolMemberOrigins({ rows, isMember: member(['m-1']) });
  assert.deepEqual([...set].sort(), [
    '100.64.0.10:3466',
    '192.0.2.5:3466',
    '192.0.2.5:8080',
    'm-1.r.example.test:443',
  ].sort());
});

test('poolMemberOrigins: a non-member row contributes nothing (a seed / demoted pre-join row)', () => {
  const rows = [
    memberRow('m-member', { url: 'https://100.64.0.10:3466' }),
    memberRow('m-not-member', { url: 'https://192.0.2.9:3466', peer: { relayOrigins: ['https://m-not-member.r.example.test'] } }),
  ];
  const set = poolMemberOrigins({ rows, isMember: member(['m-member']) });
  assert.deepEqual([...set], ['100.64.0.10:3466']);
});

test('poolMemberOrigins: deleting the row (no longer listed) removes its origins', () => {
  const all = [memberRow('m-1', { url: 'https://100.64.0.10:3466' }), memberRow('m-2', { url: 'https://192.0.2.5:3466' })];
  const before = poolMemberOrigins({ rows: all, isMember: member(['m-1', 'm-2']) });
  assert.ok(before.has('192.0.2.5:3466'));
  const after = poolMemberOrigins({ rows: all.filter((row) => row.instanceId !== 'm-2'), isMember: member(['m-1', 'm-2']) });
  assert.deepEqual([...after], ['100.64.0.10:3466']);
});

test('poolMemberOrigins: loopback / *.localhost entries are skipped (the guard already admits them)', () => {
  const rows = [
    memberRow('m-1', { url: 'http://box-a.localhost:3556', urls: ['http://127.0.0.1:3556'], peer: { relayOrigins: ['https://m-1.r.example.test'] } }),
  ];
  assert.deepEqual([...poolMemberOrigins({ rows, isMember: member(['m-1']) })], ['m-1.r.example.test:443']);
});

test('a non-member row carrying evil.example.test never appears in the admitted set', () => {
  const rows = [
    memberRow('m-member', { url: 'https://100.64.0.10:3466' }),
    memberRow('m-seed', { url: 'https://evil.example.test', urls: ['https://evil.example.test'], peer: { relayOrigins: ['https://evil.example.test'] } }),
  ];
  const set = poolMemberOrigins({ rows, isMember: member(['m-member']) });
  assert.equal([...set].some((pair) => pair.includes('evil.example.test')), false);
  assert.deepEqual([...set], ['100.64.0.10:3466']);
});

test('the builder takes no request/session/peer input — only {rows, isMember, aliasOrigin, coordinatorId}', () => {
  // A "request body"/"session text"/"in-memory peer list" is simply not a parameter: passing one under
  // any other key changes nothing.
  const rows = [memberRow('m-member', { url: 'https://100.64.0.10:3466' })];
  const set = poolMemberOrigins({
    rows,
    isMember: member(['m-member']),
    body: { url: 'https://evil.example.test' },
    sessionText: 'dial https://evil.example.test now',
    peerCandidates: ['https://evil.example.test'],
    manifest: { relayOrigins: ['https://evil.example.test'] },
  });
  assert.deepEqual([...set], ['100.64.0.10:3466']);
  assert.equal([...set].some((pair) => pair.includes('evil.example.test')), false);
});

test('a member row with a malformed url contributes nothing (the good fields still count)', () => {
  const rows = [
    memberRow('m-1', {
      url: 'not a url at all',
      urls: ['https://100.64.0.10:3466', 'ftp://192.0.2.5:21', ''],
      lanTls: { fingerprint: 'x', urls: ['::::'] },
      peer: { relayOrigins: ['https://192.0.2.7:443'] },
    }),
  ];
  assert.deepEqual([...poolMemberOrigins({ rows, isMember: member(['m-1']) })].sort(), ['100.64.0.10:3466', '192.0.2.7:443'].sort());
});

test('poolMemberOrigins: the coordinator alias is admitted only when the coordinator row is a current member', () => {
  const rows = [memberRow('coord-1', { url: 'https://100.64.0.10:3466' })];
  const withAlias = poolMemberOrigins({
    rows,
    isMember: member(['coord-1']),
    aliasOrigin: 'https://mac.r.example.test',
    coordinatorId: 'coord-1',
  });
  assert.deepEqual([...withAlias].sort(), ['100.64.0.10:3466', 'mac.r.example.test:443'].sort());

  // A non-member coordinator contributes no alias (and no row pair).
  const nonMember = poolMemberOrigins({
    rows,
    isMember: member([]),
    aliasOrigin: 'https://mac.r.example.test',
    coordinatorId: 'coord-1',
  });
  assert.deepEqual([...nonMember], []);

  // No coordinator id, or no alias origin: nothing extra is added.
  assert.deepEqual([...poolMemberOrigins({ rows, isMember: member(['coord-1']), aliasOrigin: '' })], ['100.64.0.10:3466']);
});

test('poolMemberOrigins: a non-function or throwing isMember admits nothing (fail closed)', () => {
  const rows = [memberRow('m-1', { url: 'https://100.64.0.10:3466' })];
  assert.deepEqual([...poolMemberOrigins({ rows })], []);
  assert.deepEqual([...poolMemberOrigins({ rows, isMember: () => { throw new Error('pool unreadable'); } })], []);
});
