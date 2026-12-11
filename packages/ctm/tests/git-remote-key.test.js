'use strict';

// Acceptance test — the pure half of the remote picker: the git-remote key and the same-repo match.
//
// normalizeGitRemote is a NORMALIZATION TABLE: every spelling of ONE repo must collapse to ONE key
// (https / http / ssh:// / scp / userinfo / port / `.git` / trailing slash / host case / GitHub
// Enterprise host), distinct owners and repos must NOT collide, and anything that is not a remote
// must normalize to '' rather than to a key that could accidentally match.
//
// matchBoxProject is the match itself: the hub asks "does the box have a checkout of this same repo?" and
// the answer is a box PATH (to prefill the picker) or null (browse + hint). The box half,
// the `?machine=` proxy, is tests-integration/remote-machine-proxy.test.js.
//
// Everything here is pure: no db, no server, no git process. normalizeGitRemote/matchBoxProject are
// imported from their single definition (packages/shared/git-remote-key.js and lib/remote-machine-proxy.js)
// — the module under test is re-exported by the proxy so both halves cannot drift.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { normalizeGitRemote } = require('@memda/shared/git-remote-key');
const { matchBoxProject, _recencyScore } = require('../lib/remote-machine-proxy');

// One repo, every way a user can spell its origin remote. `Owner/Repo` keeps its case in the path
// half (a self-hosted Gitea is not guaranteed case-insensitive); only the HOST is lowercased.
const ONE_REPO_VARIANTS = [
  'https://github.com/Owner/Repo.git',
  'https://github.com/Owner/Repo',
  'http://github.com/Owner/Repo.git',
  'https://github.com/Owner/Repo.git/',
  'https://github.com/Owner/Repo/',
  'https://github.com:443/Owner/Repo.git',
  'https://user@github.com/Owner/Repo.git',
  'https://user:pass@github.com/Owner/Repo.git',
  'HTTPS://GitHub.com/Owner/Repo.git',
  'https://GITHUB.COM/Owner/Repo.git',
  'ssh://git@github.com:22/Owner/Repo.git',
  'ssh://git@github.com/Owner/Repo.git',
  'git@github.com:Owner/Repo.git',
  'git@github.com:Owner/Repo',
  'git@GitHub.com:Owner/Repo.git',
];

describe('normalizeGitRemote — one repo, one key', () => {
  test('every spelling of one repo collapses to github.com/Owner/Repo', () => {
    for (const variant of ONE_REPO_VARIANTS) {
      assert.equal(normalizeGitRemote(variant), 'github.com/Owner/Repo', `variant: ${variant}`);
    }
  });

  test('exactly one distinct key across the whole variant set', () => {
    const keys = new Set(ONE_REPO_VARIANTS.map(normalizeGitRemote));
    assert.equal(keys.size, 1);
  });

  test('distinct owners and distinct repos are distinct keys', () => {
    const keys = [
      normalizeGitRemote('https://github.com/Owner/Repo.git'),
      normalizeGitRemote('https://github.com/Other/Repo.git'),
      normalizeGitRemote('https://github.com/Owner/Other.git'),
      normalizeGitRemote('https://gitlab.com/Owner/Repo.git'),
    ];
    assert.equal(new Set(keys).size, 4, JSON.stringify(keys));
  });

  test('GitHub Enterprise host keeps its host and its deeper path', () => {
    assert.equal(normalizeGitRemote('https://ghe.corp.example/Owner/Repo.git'), 'ghe.corp.example/Owner/Repo');
    assert.equal(normalizeGitRemote('git@ghe.corp.example:Owner/Repo.git'), 'ghe.corp.example/Owner/Repo');
    assert.equal(normalizeGitRemote('ssh://git@ghe.corp.example:2222/team/sub/Repo.git'), 'ghe.corp.example/team/sub/Repo');
    // …and the public github.com spelling of the same owner/repo is NOT the enterprise key.
    assert.notEqual(
      normalizeGitRemote('https://ghe.corp.example/Owner/Repo.git'),
      normalizeGitRemote('https://github.com/Owner/Repo.git'),
    );
  });

  test('path case is preserved, host case is not', () => {
    assert.equal(normalizeGitRemote('https://GitHub.com/Owner/Repo.git'), 'github.com/Owner/Repo');
    assert.notEqual(
      normalizeGitRemote('https://github.com/Owner/Repo.git'),
      normalizeGitRemote('https://github.com/owner/repo.git'),
    );
  });

  test('garbage normalizes to the empty key, never to something matchable', () => {
    for (const junk of ['', '   ', null, undefined, 0, 'nonsense', 'just some text', '/local/path',
      'https://github.com', 'git@github.com:', 'C:\\src\\repo', './relative', 'file:///tmp/x',
      'https://github.com/', '://github.com/x/y', {}, []]) {
      assert.equal(normalizeGitRemote(junk), '', `input: ${JSON.stringify(junk)}`);
    }
  });

  test('never throws on hostile input', () => {
    assert.doesNotThrow(() => normalizeGitRemote('x'.repeat(10000)));
    assert.doesNotThrow(() => normalizeGitRemote(Object.create(null)));
  });
});

describe('matchBoxProject — hub project key -> box path', () => {
  const BOX = [
    { id: '-boxes-a', path: '/boxes/a', gitRemoteKey: 'github.com/Org/Alpha' },
    { id: '-boxes-b', path: '/boxes/b', gitRemoteKey: 'github.com/Org/Beta' },
    { id: '-boxes-none', path: '/boxes/none', gitRemoteKey: '' },
  ];

  test('exact key match returns the box path', () => {
    assert.equal(matchBoxProject('github.com/Org/Alpha', BOX).path, '/boxes/a');
  });

  test('no match returns null (picker browses + hints)', () => {
    assert.equal(matchBoxProject('github.com/Org/Gamma', BOX), null);
  });

  test('an empty local key never matches — not even a keyless row', () => {
    assert.equal(matchBoxProject('', BOX), null);
    assert.equal(matchBoxProject('   ', BOX), null);
    assert.equal(matchBoxProject(null, BOX), null);
  });

  test('a prefix is not a match (Org/Alpha2 must not answer for Org/Alpha)', () => {
    const rows = [{ path: '/boxes/alpha2', gitRemoteKey: 'github.com/Org/Alpha2' }];
    assert.equal(matchBoxProject('github.com/Org/Alpha', rows), null);
  });

  test('two checkouts of one repo: the most recently used row wins', () => {
    const rows = [
      { path: '/boxes/old', gitRemoteKey: 'github.com/Org/Alpha', lastUsedAt: 1000 },
      { path: '/boxes/new', gitRemoteKey: 'github.com/Org/Alpha', lastUsedAt: 2000 },
    ];
    assert.equal(matchBoxProject('github.com/Org/Alpha', rows).path, '/boxes/new');
    // ISO timestamps work too (the same field, whatever type the row carries).
    const iso = [
      { path: '/boxes/old', gitRemoteKey: 'github.com/Org/Alpha', lastUsedAt: '2026-01-01T00:00:00Z' },
      { path: '/boxes/new', gitRemoteKey: 'github.com/Org/Alpha', lastUsedAt: '2026-10-01T00:00:00Z' },
    ];
    assert.equal(matchBoxProject('github.com/Org/Alpha', iso).path, '/boxes/new');
  });

  test('with no timestamp anywhere the result is deterministic (first row)', () => {
    const rows = [
      { path: '/boxes/one', gitRemoteKey: 'github.com/Org/Alpha' },
      { path: '/boxes/two', gitRemoteKey: 'github.com/Org/Alpha' },
    ];
    assert.equal(matchBoxProject('github.com/Org/Alpha', rows).path, '/boxes/one');
    assert.equal(matchBoxProject('github.com/Org/Alpha', rows).path, '/boxes/one');
  });

  test('malformed rows are skipped, not fatal', () => {
    const rows = [null, 'nope', { gitRemoteKey: 'github.com/Org/Alpha', path: '/boxes/ok' }, undefined, 42];
    assert.equal(matchBoxProject('github.com/Org/Alpha', rows).path, '/boxes/ok');
    assert.equal(matchBoxProject('github.com/Org/Alpha', null), null);
    assert.equal(matchBoxProject('github.com/Org/Alpha', 'nope'), null);
  });

  test('the returned project is the matched row itself', () => {
    const match = matchBoxProject('github.com/Org/Beta', BOX);
    assert.equal(match.project, BOX[1]);
  });

  test('_recencyScore prefers a timestamp field over array order', () => {
    assert.ok(_recencyScore({ mtimeMs: 2000 }, 99) > _recencyScore({ mtimeMs: 1000 }, 0));
    assert.equal(_recencyScore({}, 0), 0);
    assert.equal(_recencyScore({}, 3), -3);
  });
});

describe('end to end on the key, not the path', () => {
  test('two different clone paths of one repo produce the same key', () => {
    // The picker's whole point: /Users/example-me/ws/project and /home/example/ws/project are the SAME repo.
    const hubKey = normalizeGitRemote('git@github.com:Org/Alpha.git');
    const boxKey = normalizeGitRemote('https://github.com/Org/Alpha');
    assert.equal(hubKey, boxKey);
    assert.equal(matchBoxProject(hubKey, [{ path: '/home/example/ws/alpha', gitRemoteKey: boxKey }]).path, '/home/example/ws/alpha');
  });

  test('a locally-only checkout (no origin) cannot be routed to the box', () => {
    const hubKey = normalizeGitRemote('');       // the hub project has no origin
    const boxKey = normalizeGitRemote('https://github.com/Org/Alpha');
    assert.equal(matchBoxProject(hubKey, [{ path: '/boxes/a', gitRemoteKey: boxKey }]), null);
  });
});
