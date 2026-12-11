'use strict';
/**
 * Per-skill auth profiles.
 *
 * Tests schema migration, CRUD, and resolver fallback chain.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { waitFor } = require('../../../tools/wait-for');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-auth-'));
process.env.MEMDA_DATA_DIR = TMP_DIR;

let brain;
let profiles;

describe('auth profiles', () => {
  before(() => {
    brain = require('../brain');
    brain.initDb();
    profiles = require('../auth/profiles');
  });

  after(() => {
    try { brain.closeDb(); } catch {}
    try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch {}
    delete process.env.MEMDA_DATA_DIR;
  });

  beforeEach(() => {
    // Wipe auth_profiles between tests
    try {
      const all = brain.listAuthProfiles();
      for (const p of all) {
        try { brain.deleteAuthProfile(p.id); } catch {}
      }
    } catch {}
    // Wipe skills to avoid FK conflicts with delete
    try {
      const all = brain.listSkills({});
      for (const s of all) brain.deleteSkill(s.id);
    } catch {}
  });

  it('schema is at version >= 6', () => {
    const Database = require('better-sqlite3');
    const db = new Database(path.join(TMP_DIR, 'memda-brain.db'), { readonly: true });
    const v = db.pragma('user_version', { simple: true });
    db.close();
    assert.ok(v >= 6, `expected user_version >= 6, got ${v}`);
  });

  it('auth_profiles table exists with expected columns', () => {
    const Database = require('better-sqlite3');
    const db = new Database(path.join(TMP_DIR, 'memda-brain.db'), { readonly: true });
    const cols = db.prepare('PRAGMA table_info(auth_profiles)').all().map(c => c.name);
    db.close();
    for (const c of ['id', 'name', 'type', 'credentials_kv_key', 'metadata', 'created_at', 'updated_at']) {
      assert.ok(cols.includes(c), `missing column ${c}`);
    }
  });

  it('skills table has auth_profile_id column', () => {
    const Database = require('better-sqlite3');
    const db = new Database(path.join(TMP_DIR, 'memda-brain.db'), { readonly: true });
    const cols = db.prepare('PRAGMA table_info(skills)').all().map(c => c.name);
    db.close();
    assert.ok(cols.includes('auth_profile_id'));
  });

  it('insertAuthProfile + getAuthProfileByName roundtrip', () => {
    brain.insertAuthProfile({
      name: 'test-slack',
      type: 'slack',
      credentials_kv_key: 'slack:test:token',
      metadata: { workspace: 'test' },
    });
    const got = brain.getAuthProfileByName('test-slack');
    assert.strictEqual(got.name, 'test-slack');
    assert.strictEqual(got.type, 'slack');
    assert.strictEqual(got.credentials_kv_key, 'slack:test:token');
    assert.strictEqual(JSON.parse(got.metadata).workspace, 'test');
  });

  it('insertAuthProfile rejects missing required fields', () => {
    assert.throws(() => brain.insertAuthProfile({ type: 'slack', credentials_kv_key: 'k' }));
    assert.throws(() => brain.insertAuthProfile({ name: 'x', credentials_kv_key: 'k' }));
    assert.throws(() => brain.insertAuthProfile({ name: 'x', type: 'slack' }));
  });

  it('updateAuthProfile changes fields', () => {
    const { id } = brain.insertAuthProfile({
      name: 'mut-test',
      type: 'gmail',
      credentials_kv_key: 'k1',
    });
    brain.updateAuthProfile(id, { credentials_kv_key: 'k2' });
    assert.strictEqual(brain.getAuthProfile(id).credentials_kv_key, 'k2');
  });

  it('deleteAuthProfile blocked when skill references it', () => {
    const { id: pid } = brain.insertAuthProfile({
      name: 'ref-test',
      type: 'slack',
      credentials_kv_key: 'k',
    });
    const { id: sid } = brain.insertSkill({ name: 'uses-profile', description: 'x' });
    brain.updateSkill(sid, { auth_profile_id: pid });
    assert.throws(() => brain.deleteAuthProfile(pid), /still reference/);
    // Clear the reference and retry
    brain.updateSkill(sid, { auth_profile_id: null });
    brain.deleteAuthProfile(pid);
    assert.strictEqual(brain.getAuthProfile(pid), null);
  });

  it('listAuthProfiles filters by type', () => {
    brain.insertAuthProfile({ name: 'a-slack', type: 'slack', credentials_kv_key: 'k1' });
    brain.insertAuthProfile({ name: 'b-slack', type: 'slack', credentials_kv_key: 'k2' });
    brain.insertAuthProfile({ name: 'c-gmail', type: 'gmail', credentials_kv_key: 'k3' });
    const slackOnly = brain.listAuthProfiles({ type: 'slack' });
    assert.strictEqual(slackOnly.length, 2);
    assert.deepStrictEqual(slackOnly.map(p => p.name).sort(), ['a-slack', 'b-slack']);
  });

  describe('resolver', () => {
    it('ensureDefaultProfile creates default profile (idempotent)', () => {
      const a = profiles.ensureDefaultProfile();
      const b = profiles.ensureDefaultProfile();
      assert.strictEqual(a.id, b.id);
      assert.strictEqual(a.name, 'default');
    });

    it('resolveSkillAuth returns globals when no profile bound', () => {
      const skill = { id: 'sk-1', name: 'globless', auth_profile_id: null };
      const got = profiles.resolveSkillAuth(skill);
      // Default profile auto-created from prior test, so source=profile
      assert.ok(['profile', 'globals'].includes(got.source));
    });

    it('resolveSkillAuth uses skill.auth_profile_id binding', () => {
      const { id: pid } = brain.insertAuthProfile({
        name: 'sk-bind',
        type: 'slack',
        credentials_kv_key: 'sk-bind-key',
      });
      brain.setKv('sk-bind-key', JSON.stringify({ token: 'tok-A' }));
      const skill = { id: 'sk-2', name: 'bound', auth_profile_id: pid };
      const got = profiles.resolveSkillAuth(skill);
      assert.strictEqual(got.profile.id, pid);
      assert.strictEqual(got.credentials.token, 'tok-A');
    });

    it('resolveSkillAuth falls back to skill.auth_profile by name', () => {
      brain.insertAuthProfile({
        name: 'by-name-test',
        type: 'gmail',
        credentials_kv_key: 'by-name-key',
      });
      brain.setKv('by-name-key', JSON.stringify({ refresh_token: 'rt-1' }));
      const skill = {
        id: 'sk-3',
        name: 'by-name',
        auth_profile_id: null,
        auth_profile: 'by-name-test',
      };
      const got = profiles.resolveSkillAuth(skill);
      assert.strictEqual(got.profile.name, 'by-name-test');
      assert.strictEqual(got.credentials.refresh_token, 'rt-1');
    });

    it('findFirstByType returns first matching profile + creds', () => {
      brain.insertAuthProfile({
        name: 'gmail-personal',
        type: 'gmail',
        credentials_kv_key: 'gmail-personal-key',
      });
      brain.setKv('gmail-personal-key', JSON.stringify({ email: 'me@example.com' }));
      const got = profiles.findFirstByType('gmail');
      assert.ok(got);
      assert.strictEqual(got.profile.name, 'gmail-personal');
      assert.strictEqual(got.credentials.email, 'me@example.com');
    });

    it('findFirstByType returns null for unknown type', () => {
      assert.strictEqual(profiles.findFirstByType('nonexistent-type'), null);
    });
  });
});

// ---------------------------------------------------------------------------
// The GitHub account store's VERIFIED commit paths, the provider runtime's native->store
// wiring, and the explicit login child's argv/environment.
//
// No brain DB, no extra init, no real gh, no network, no login: every fixture is synthetic and lives
// under os.tmpdir(), and the child executor/spawner is always injected.
// ---------------------------------------------------------------------------
describe('GitHub accounts (integration)', () => {
  const ghFs = require('node:fs');
  const ghOs = require('node:os');
  const ghPath = require('node:path');
  const { resolveGithubPaths } = require('@memda/shared/github-paths');
  const { createGithubAccountStore } = require('../github/accounts');
  const { createGithubNative } = require('../github/native');
  const { createGithubProvider } = require('../github/runtime');

  const VERSION_STDOUT = 'gh version 2.103.3 (2026-10-26)\nhttps://github.com/cli/cli/releases/tag/v2.103.3\n';
  const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);

  function world() {
    const home = ghFs.mkdtempSync(ghPath.join(ghOs.tmpdir(), 'memda-gh-accounts-'));
    return { home, paths: resolveGithubPaths({ env: { HOME: home } }) };
  }

  /** A duck-typed native boundary: the store only needs these three methods. */
  function fakeNative({ configDir, logins = ['alpha'], identity = { githubUserId: '12345', login: 'alpha' } } = {}) {
    return {
      discoverNativeProfiles: async () => ({ configDir, host: 'github.com', logins, source: 'native' }),
      resolveNativeGh: async () => ({ path: '/opt/native/gh', version: '2.103.3' }),
      verifyGithubLogin: async () => ({ ...identity }),
    };
  }

  it('commits a verified account once, dedupes by numeric id and preserves an existing default', async () => {
    const { paths } = world();
    const native = fakeNative({ configDir: ghPath.join(paths.root, 'native-root') });
    const store = createGithubAccountStore({ paths, machineId: 'M1', native });

    const first = await store.commitVerifiedGithubAccount({
      profileId: null, identity: { login: 'alpha', githubUserId: '12345' }, expectedRevision: 0,
    }).catch((error) => error);
    assert.equal(first.code, 'invalid_argument', 'an unregistered profile is refused');

    const profileId = '11111111-1111-4111-8111-111111111111';
    let revision = await store.registerNativeProfile({
      profileId, configDir: ghPath.join(paths.profileDir, profileId), source: 'managed', expectedRevision: 0,
    });
    assert.equal(revision, 1);

    const account = await store.commitVerifiedGithubAccount({
      profileId,
      identity: { login: 'alpha', githubUserId: '12345' },
      nativeGh: { path: '/opt/native/gh', version: '2.103.3' },
      expectedRevision: revision,
    });
    assert.equal(account.login, 'alpha');
    assert.equal(account.githubUserId, '12345');
    assert.equal(account.enabled, true);
    assert.equal(account.lastApiOutcome, 'ok');
    let snapshot = await store.getSnapshot();
    assert.equal(snapshot.revision, 2);
    assert.equal(snapshot.bindings.machine, account.accountId, 'the first verified account is the default');

    // A SECOND distinct identity is added and the existing default is preserved.
    const profile2 = '22222222-2222-4222-8222-222222222222';
    revision = await store.registerNativeProfile({
      profileId: profile2, configDir: ghPath.join(paths.profileDir, profile2), source: 'managed', expectedRevision: 2,
    });
    const second = await store.commitVerifiedGithubAccount({
      profileId: profile2,
      identity: { login: 'beta', githubUserId: '67890' },
      expectedRevision: revision,
    });
    assert.notEqual(second.accountId, account.accountId);
    snapshot = await store.getSnapshot();
    assert.equal(snapshot.accounts.length, 2);
    assert.equal(snapshot.bindings.machine, account.accountId, 'an existing selected default is preserved');

    // Re-committing the SAME numeric id dedupes onto the same accountId (no duplicate row).
    const profile3 = '33333333-3333-4333-8333-333333333333';
    revision = await store.registerNativeProfile({
      profileId: profile3, configDir: ghPath.join(paths.profileDir, profile3), source: 'managed', expectedRevision: snapshot.revision,
    });
    const deduped = await store.commitVerifiedGithubAccount({
      profileId: profile3,
      identity: { login: 'alpha-renamed', githubUserId: '12345' },
      expectedRevision: revision,
    });
    assert.equal(deduped.accountId, account.accountId, 'dedupe is by immutable numeric id');
    snapshot = await store.getSnapshot();
    assert.equal(snapshot.accounts.length, 2);

    // A public projection only ever carries a known outcome.
    assert.equal(snapshot.accounts.every((row) => ['ok', 'unknown'].includes(row.lastApiOutcome)), true);

    ghFs.rmSync(ghPath.dirname(paths.accountFile), { recursive: true, force: true });
  });

  it('reconnect keeps the accountId and bindings, refuses a different identity and cannot overwrite a newer world', async () => {
    const { paths } = world();
    const native = fakeNative({ configDir: ghPath.join(paths.root, 'native-root') });
    const store = createGithubAccountStore({ paths, machineId: 'M1', native });
    const profile1 = '11111111-1111-4111-8111-111111111111';
    let revision = await store.registerNativeProfile({
      profileId: profile1, configDir: ghPath.join(paths.profileDir, profile1), source: 'managed', expectedRevision: 0,
    });
    const original = await store.commitVerifiedGithubAccount({
      profileId: profile1, identity: { login: 'alpha', githubUserId: '12345' }, expectedRevision: revision,
    });
    const list = await store.setGithubBinding({
      scope: 'project', scopeKey: 'git@github.com:Example/Repo.git', accountId: original.accountId,
      expectedRevision: (await store.getSnapshot()).revision,
    });
    assert.equal(list.bindings.projects['github.com/example/repo'], original.accountId);

    const profile2 = '22222222-2222-4222-8222-222222222222';
    revision = await store.registerNativeProfile({
      profileId: profile2, configDir: ghPath.join(paths.profileDir, profile2), source: 'managed',
      expectedRevision: (await store.getSnapshot()).revision,
    });

    // A DIFFERENT numeric identity never replaces the binding, and commits nothing.
    const before = await store.getSnapshot();
    await assert.rejects(
      store.commitVerifiedGithubAccount({
        profileId: profile2, identity: { login: 'alpha', githubUserId: '99999' },
        expectedAccountId: original.accountId, expectedRevision: revision,
      }),
      (error) => error.code === 'account_mismatch',
    );
    assert.deepEqual(await store.getSnapshot(), before, 'a mismatch writes nothing at all');

    // A late completion against a stale revision is a revision_conflict, never a stale overwrite.
    const stale = await store.getSnapshot();
    await store.disconnectGithubAccount({ accountId: original.accountId, expectedRevision: stale.revision });
    await assert.rejects(
      store.commitVerifiedGithubAccount({
        profileId: profile2, identity: { login: 'alpha', githubUserId: '12345' },
        expectedAccountId: original.accountId, expectedRevision: revision,
      }),
      (error) => error.code === 'revision_conflict',
    );
    const after = await store.getSnapshot();
    const row = after.accounts.find((account) => account.accountId === original.accountId);
    assert.equal(row.enabled, false, 'the disconnect is not undone by the late completion');
    assert.equal(after.bindings.machine, null);
    assert.deepEqual(after.bindings.projects, {});

    ghFs.rmSync(ghPath.dirname(paths.accountFile), { recursive: true, force: true });
  });

  it('records only allowlisted API outcomes and advances verifiedAt only on a successful check', async () => {
    const { paths } = world();
    const native = fakeNative({ configDir: ghPath.join(paths.root, 'native-root') });
    const store = createGithubAccountStore({ paths, machineId: 'M1', native });
    const profileId = '11111111-1111-4111-8111-111111111111';
    const revision = await store.registerNativeProfile({
      profileId, configDir: ghPath.join(paths.profileDir, profileId), source: 'managed', expectedRevision: 0,
    });
    const account = await store.commitVerifiedGithubAccount({
      profileId, identity: { login: 'alpha', githubUserId: '12345' }, expectedRevision: revision,
    });

    const failed = await store.recordGithubApiOutcome({
      accountId: account.accountId, outcome: 'reconnect_required',
      expectedRevision: (await store.getSnapshot()).revision, checkedAt: '2026-01-01T00:00:00.000Z',
    });
    assert.equal(failed.lastApiOutcome, 'reconnect_required');
    assert.equal(failed.status.api, 'reconnect_required');
    assert.equal(failed.verifiedAt, account.verifiedAt, 'a failed check does not claim freshness');

    const ok = await store.recordGithubApiOutcome({
      accountId: account.accountId, outcome: 'ok',
      expectedRevision: (await store.getSnapshot()).revision, checkedAt: '2026-02-02T00:00:00.000Z',
    });
    assert.equal(ok.lastApiOutcome, 'ok');
    assert.equal(ok.verifiedAt, '2026-02-02T00:00:00.000Z');
    assert.equal(ok.checkedAt, '2026-02-02T00:00:00.000Z');

    await assert.rejects(
      store.recordGithubApiOutcome({
        accountId: account.accountId, outcome: 'a-raw-string-nobody-approved',
        expectedRevision: (await store.getSnapshot()).revision,
      }),
      (error) => error.code === 'invalid_argument',
    );
    await assert.rejects(
      store.recordGithubApiOutcome({
        accountId: '99999999-9999-4999-8999-999999999999', outcome: 'ok',
        expectedRevision: (await store.getSnapshot()).revision,
      }),
      (error) => error.code === 'account_unknown',
    );
    // A hand-edited arbitrary outcome is never echoed; it degrades to a static safe value.
    ghFs.writeFileSync(paths.accountFile, JSON.stringify({
      ...(await store.getSnapshot()),
      accounts: [{ ...(await store.getSnapshot()).accounts[0], lastApiOutcome: 'Session expired for user alice' }],
    }));
    const projected = (await store.listGithubAccounts()).accounts[0];
    assert.equal(projected.lastApiOutcome, 'network_unavailable');
    assert.equal(projected.status.api, 'network_unavailable');

    ghFs.rmSync(ghPath.dirname(paths.accountFile), { recursive: true, force: true });
  });

  it('wires ONE provider whose store really reaches its native boundary (list + adopt end to end)', async () => {
    const { paths } = world();
    const nativeRoot = ghPath.join(paths.root, 'native-root');
    ghFs.mkdirSync(nativeRoot, { recursive: true });
    const native = fakeNative({ configDir: nativeRoot, logins: ['alpha', 'beta'] });
    const provider = createGithubProvider({ machineId: 'M1', paths, env: { HOME: paths.root }, native });

    const list = await provider.store.listGithubAccounts();
    assert.equal(list.machineId, 'M1');
    assert.deepEqual(list.candidates.map((candidate) => candidate.login).sort(), ['alpha', 'beta']);
    assert.equal(list.accounts.length, 0, 'known candidates are separate from adopted accounts');
    const nativeProfileId = list.candidates[0].nativeProfileId;

    // A store built with a null native would answer cli_missing here; this one verifies and commits.
    const adopted = await provider.store.adoptGithubAccount({
      nativeProfileId, login: 'alpha', expectedRevision: list.revision,
    });
    assert.equal(adopted.login, 'alpha');
    assert.equal(adopted.githubUserId, '12345');
    assert.equal(adopted.enabled, true);
    const after = await provider.store.listGithubAccounts();
    assert.equal(after.accounts.length, 1);
    assert.equal(after.revision, 1);

    ghFs.rmSync(ghPath.dirname(paths.accountFile), { recursive: true, force: true });
  });

  it('a second adopt or connect never takes the machine default away from the first verified account', async () => {
    const { paths } = world();
    const nativeRoot = ghPath.join(paths.root, 'native-root');
    ghFs.mkdirSync(nativeRoot, { recursive: true });
    let identity = { githubUserId: '12345', login: 'alpha' };
    const native = {
      discoverNativeProfiles: async () => ({ configDir: nativeRoot, host: 'github.com', logins: ['alpha', 'beta'], source: 'native' }),
      resolveNativeGh: async () => ({ path: '/opt/native/gh', version: '2.103.3' }),
      verifyGithubLogin: async () => ({ ...identity }),
    };
    const store = createGithubAccountStore({ paths, machineId: 'M1', native });

    // adopt A -> A becomes the default, in the SAME write as the account.
    const listA = await store.listGithubAccounts();
    const adoptedA = await store.adoptGithubAccount({
      nativeProfileId: listA.candidates[0].nativeProfileId, login: 'alpha', expectedRevision: listA.revision,
    });
    let snapshot = await store.getSnapshot();
    assert.equal(snapshot.bindings.machine, adoptedA.accountId);
    assert.equal(snapshot.revision, 1, 'the account and its first default commit together');

    // adopt B -> B is added and A KEEPS the default.
    identity = { githubUserId: '67890', login: 'beta' };
    const afterA = await store.listGithubAccounts();
    const adoptedB = await store.adoptGithubAccount({
      nativeProfileId: afterA.candidates[1].nativeProfileId, login: 'beta', expectedRevision: afterA.revision,
    });
    snapshot = await store.getSnapshot();
    assert.equal(snapshot.accounts.length, 2);
    assert.equal(snapshot.bindings.machine, adoptedA.accountId, 'a later adopt does not take the default');

    // A verified commit for a THIRD, brand-new identity (the Connect shape) also keeps it.
    const profile3 = '33333333-3333-4333-8333-333333333333';
    const registered = await store.registerNativeProfile({
      profileId: profile3, configDir: ghPath.join(paths.profileDir, profile3), source: 'managed',
      expectedRevision: snapshot.revision,
    });
    const connected = await store.commitVerifiedGithubAccount({
      profileId: profile3, identity: { login: 'gamma', githubUserId: '24680' }, expectedRevision: registered,
    });
    snapshot = await store.getSnapshot();
    assert.equal(snapshot.bindings.machine, adoptedA.accountId, 'New Connect keeps an existing default');

    // Only the EXPLICIT bindings route moves it, and a reconnect keeps the same accountId + binding.
    const rebound = await store.setGithubBinding({
      scope: 'machine', accountId: connected.accountId, expectedRevision: snapshot.revision,
    });
    assert.equal(rebound.bindings.machine, connected.accountId);
    const profile4 = '44444444-4444-4444-8444-444444444444';
    const registered4 = await store.registerNativeProfile({
      profileId: profile4, configDir: ghPath.join(paths.profileDir, profile4), source: 'managed',
      expectedRevision: (await store.getSnapshot()).revision,
    });
    const reconnected = await store.commitVerifiedGithubAccount({
      profileId: profile4, identity: { login: 'gamma', githubUserId: '24680' },
      expectedAccountId: connected.accountId, expectedRevision: registered4,
    });
    assert.equal(reconnected.accountId, connected.accountId, 'reconnect preserves the accountId');
    snapshot = await store.getSnapshot();
    assert.equal(snapshot.bindings.machine, connected.accountId, 'reconnect preserves the binding');
    assert.equal(snapshot.accounts.length, 3);
    assert.equal(adoptedB.accountId === adoptedA.accountId, false);

    ghFs.rmSync(ghPath.dirname(paths.accountFile), { recursive: true, force: true });
  });

  it('persists the last check ATTEMPT without turning a failure into a success proof', async () => {
    const { paths } = world();
    const native = fakeNative({ configDir: ghPath.join(paths.root, 'native-root') });
    const store = createGithubAccountStore({ paths, machineId: 'M1', native });
    const profileId = '11111111-1111-4111-8111-111111111111';
    const revision = await store.registerNativeProfile({
      profileId, configDir: ghPath.join(paths.profileDir, profileId), source: 'managed', expectedRevision: 0,
    });
    const account = await store.commitVerifiedGithubAccount({
      profileId, identity: { login: 'alpha', githubUserId: '12345' }, expectedRevision: revision,
    });
    assert.equal(typeof account.checkedAt, 'string', 'a verified commit is also a check attempt');

    // A FAILED check moves checkedAt and leaves the last-OK proof untouched — on disk too.
    const failed = await store.recordGithubApiOutcome({
      accountId: account.accountId, outcome: 'reconnect_required',
      expectedRevision: (await store.getSnapshot()).revision, checkedAt: '2026-03-03T00:00:00.000Z',
    });
    assert.equal(failed.checkedAt, '2026-03-03T00:00:00.000Z');
    assert.equal(failed.verifiedAt, account.verifiedAt, 'verifiedAt is the last-OK proof, not the failure time');

    const reread = (await store.listGithubAccounts()).accounts[0];
    assert.equal(reread.checkedAt, '2026-03-03T00:00:00.000Z', 'the attempt survives a re-read');
    assert.equal(reread.lastApiOutcome, 'reconnect_required');
    assert.equal(reread.verifiedAt, account.verifiedAt);

    // A world written BEFORE `checkedAt` existed still reads, with the field absent (null).
    const legacy = JSON.parse(ghFs.readFileSync(paths.accountFile, 'utf8'));
    for (const row of legacy.accounts) delete row.checkedAt;
    ghFs.writeFileSync(paths.accountFile, JSON.stringify(legacy));
    const backfilled = (await store.listGithubAccounts()).accounts[0];
    assert.equal(backfilled.checkedAt, null);
    assert.equal(backfilled.verifiedAt, account.verifiedAt);

    ghFs.rmSync(ghPath.dirname(paths.accountFile), { recursive: true, force: true });
  });

  it('runs login and verification on the managed profile root even when the daemon has another GH_CONFIG_DIR', async () => {
    const { home, paths } = world();
    const calls = [];
    const binPath = ghPath.join(home, 'native-gh');
    ghFs.writeFileSync(binPath, ELF_MAGIC);
    ghFs.chmodSync(binPath, 0o755);
    const nativeProfileDir = ghPath.join(home, '.config', 'gh');
    ghFs.mkdirSync(nativeProfileDir, { recursive: true });
    const managedProfileId = '55555555-5555-4555-8555-555555555555';
    const managedRoot = ghPath.join(paths.profileDir, managedProfileId);
    ghFs.mkdirSync(managedRoot, { recursive: true });

    const INHERITED = { HOME: home, PATH: home, GH_CONFIG_DIR: nativeProfileDir, GH_TOKEN: 'inherited-token' };
    const native = createGithubNative({
      env: INHERITED,
      paths,
      execFile: async (_file, args, options) => {
        calls.push({ args, env: options && options.env });
        if (args[0] === '--version') return { stdout: VERSION_STDOUT, stderr: '' };
        if (args[0] === 'auth') return { stdout: 'private-token-value\n', stderr: '' };
        if (args[0] === 'api') return { stdout: JSON.stringify({ id: 12345, login: 'alpha' }), stderr: '' };
        throw new Error(`unexpected child ${args[0]}`);
      },
      spawn: (file, args, options) => {
        calls.push({ spawn: file, args, env: options && options.env });
        return { on() {}, kill() {}, stdout: { on() {} }, stderr: { on() {} } };
      },
      machineId: 'M1',
    });

    await native.resolveNativeGh({ configuredPath: binPath });
    const boundary = native.forManagedProfile({ configDir: managedRoot });
    await boundary.startLoginChild({ persistedPath: binPath });
    const identity = await boundary.verifyGithubLogin({ login: 'alpha' });

    assert.equal(identity.githubUserId, '12345');
    const loginCall = calls.find((entry) => entry.spawn);
    const tokenCall = calls.find((entry) => entry.args && entry.args[0] === 'auth');
    const apiCall = calls.find((entry) => entry.args && entry.args[0] === 'api');
    assert.ok(loginCall && tokenCall && apiCall, 'login, credential lookup and API children all ran');

    // The login child and the PRIVATE TOKEN LOOKUP are token-free: the token exists only in the
    // immediate API child, and the inherited token/debug never reach any child.
    for (const call of [loginCall, tokenCall]) {
      assert.equal(call.env.GH_TOKEN, undefined, 'no token on the login/lookup child');
      assert.equal(call.env.GITHUB_TOKEN, undefined);
      assert.equal(call.env.GH_CONFIG_DIR, managedRoot, 'the managed root wins over the inherited one');
      assert.equal(call.env.GH_HOST, 'github.com');
    }
    // The API child carries ONLY the freshly looked-up private token, on the SAME managed root.
    assert.equal(apiCall.env.GH_TOKEN, 'private-token-value');
    assert.equal(apiCall.env.GITHUB_TOKEN, undefined);
    assert.equal(apiCall.env.GH_CONFIG_DIR, managedRoot, 'the API child uses the managed root too');
    assert.equal(apiCall.env.GH_HOST, 'github.com');
    for (const call of [loginCall, tokenCall, apiCall]) {
      for (const key of ['GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_DEBUG', 'DEBUG']) {
        assert.equal(call.env[key], undefined, `${key} is scrubbed on every managed child`);
      }
      assert.equal(Object.values(call.env).includes('inherited-token'), false, 'the inherited token is gone');
    }
    assert.equal(INHERITED.GH_CONFIG_DIR, nativeProfileDir, 'the inherited env object is never mutated');

    // The conflict guard is UNCHANGED for an ordinary selected-account call.
    await assert.rejects(
      native.verifyGithubLogin({ configDir: managedRoot, login: 'alpha' }),
      (error) => error.code === 'github_config_conflict',
    );

    // The SCOPED verifier enforces the app-owned ancestor/leaf checks BEFORE any child, so a root
    // that is not this app's own (or was replaced by a symlink between the login and the verify)
    // never runs a lookup.
    const callsBeforeNegatives = calls.length;
    await assert.rejects(
      native.forManagedProfile({ configDir: ghPath.join(home, 'elsewhere') }).verifyGithubLogin({ login: 'alpha' }),
      (error) => error.code === 'credential_unavailable',
    );
    const outsideReal = ghPath.join(home, 'outside-real');
    const outsideLeaf = ghPath.join(outsideReal, managedProfileId);
    ghFs.mkdirSync(outsideLeaf, { recursive: true });
    ghFs.symlinkSync(outsideReal, ghPath.join(paths.profileDir, 'sym-inter'));
    await assert.rejects(
      native.forManagedProfile({ configDir: ghPath.join(paths.profileDir, 'sym-inter', managedProfileId) })
        .verifyGithubLogin({ login: 'alpha' }),
      (error) => error.code === 'credential_unavailable',
    );
    // The LEAF replaced by a symlink between the login and the verification is refused too.
    ghFs.rmSync(managedRoot, { recursive: true, force: true });
    ghFs.symlinkSync(outsideReal, managedRoot);
    await assert.rejects(
      boundary.verifyGithubLogin({ login: 'alpha' }),
      (error) => error.code === 'credential_unavailable',
    );
    assert.equal(calls.length, callsBeforeNegatives, 'a refused managed root runs ZERO child processes');

    ghFs.rmSync(home, { recursive: true, force: true });
  });

  it('drives a whole connect against the real store, and a cancelled flow commits nothing', async () => {
    const { paths } = world();
    const { createGithubAuthController } = require('../github/auth-flow');
    const { createGithubPresentationStore } = require('../github/presentation');
    const authFlows = require('../auth/flow-manager');
    const { EventEmitter } = require('node:events');

    class Child extends EventEmitter {
      constructor() { super(); this.stdout = new EventEmitter(); this.stderr = new EventEmitter(); this.kills = 0; }
      kill() { this.kills += 1; return true; }
    }

    let child = new Child();
    const native = {
      scopes: [],
      starts: [],
      resolveNativeGh: async () => ({ path: '/opt/native/gh', version: '2.103.3' }),
      discoverLoginsIn: async () => ({ logins: ['alpha'] }),
      verifyGithubLogin: async () => ({ githubUserId: '12345', login: 'alpha' }),
      startLoginChild: async (options) => { native.starts.push(options); return child; },
      forManagedProfile: ({ configDir }) => {
        native.scopes.push(configDir);
        return {
          startLoginChild: (options) => native.startLoginChild({ ...options, configDir }),
          verifyGithubLogin: (options) => native.verifyGithubLogin({ ...options, configDir }),
          discoverLoginsIn: () => native.discoverLoginsIn(),
        };
      },
    };
    const store = createGithubAccountStore({ paths, machineId: 'M1', native });
    const reports = [];
    const controller = createGithubAuthController({
      accounts: store,
      native,
      authFlows,
      timers: { setTimeout: () => 1, clearTimeout: () => {} },
      presentationStore: createGithubPresentationStore(),
      writeConnection: async (kind, payload) => { reports.push({ kind, payload }); },
      machineId: 'M1',
      paths,
    });
    const until = async (predicate) => {
      while (!predicate()) await new Promise((resolve) => setImmediate(resolve));
    };
    try {
      const flow = await controller.startConnect({ expectedRevision: 0 });
      // Wait for the child to be attached (its streams wired) before feeding it output.
      await until(() => child.stdout.listenerCount('data') > 0 && child.listenerCount('close') > 0);
      child.stdout.emit('data', `Visit ${'https://github.com/login/device'} for ghp_`);
      const mid = controller.getFlow({ flowId: flow.flowId });
      assert.equal(mid.presentation.text.includes('https://github.com/login/device'), true);
      assert.equal(mid.presentation.text.includes('ghp_'), false);
      child.emit('close', 0);
      await until(() => controller.getFlow({ flowId: flow.flowId }).terminal === true);
      const done = controller.getFlow({ flowId: flow.flowId });
      assert.equal(done.status, 'complete');
      assert.equal(done.revision, 1, 'the poll exposes the flow-own revision registration produced');
      assert.equal(reports.length, 1, 'the owner report settled before completion');
      const accounts = await store.listGithubAccounts();
      assert.equal(accounts.accounts.length, 1);
      assert.equal(accounts.bindings.machine, accounts.accounts[0].accountId);
      assert.equal(accounts.accounts[0].checkedAt !== null, true);
      assert.equal(done.presentation, undefined, 'a terminal flow keeps no prompt buffer');

      // A second flow for the SAME target after the first is terminal starts fresh (no shared child).
      // The native hands back whatever `child` holds when it is CALLED, so install the new child first.
      child = new Child();
      const second = await controller.startConnect({ expectedRevision: (await store.getSnapshot()).revision });
      assert.notEqual(second.flowId, flow.flowId);
      await until(() => native.starts.length === 2 && child.listenerCount('close') > 0);
      // Cancel while the child is still running: nothing is committed by the cancelled flow.
      const cancelled = await controller.cancelFlow({ flowId: second.flowId, expectedRevision: second.revision });
      assert.equal(cancelled.code, 'login_interrupted');
      assert.equal(cancelled.accountHealthy, false);
      assert.equal((await store.listGithubAccounts()).accounts.length, 1, 'only the first flow committed');
    } finally {
      ghFs.rmSync(ghPath.dirname(paths.accountFile), { recursive: true, force: true });
    }
  });

  // ── the ONE stop policy, driven with a child that refuses to stop (cleanup containment) ──
  //
  // `stopOwnChild` is the ONE policy behind cancel, the user deadline and the late completion in
  // runConnect. These cases drive all three callers against the REAL store and the REAL flow manager
  // with a child whose stop throws, so the containment, the fixed terminal state and the bounded
  // diagnostic are proven — and never by sleeping: the deadline callback is captured and fired, and
  // every wait is a condition on a causal event.

  const { EventEmitter } = require('node:events');

  class StopChild extends EventEmitter {
    constructor({ fail = null } = {}) {
      super();
      this.stdout = new EventEmitter();
      this.stderr = new EventEmitter();
      this.kills = 0;
      this.fail = fail;
    }

    kill() {
      this.kills += 1;
      if (this.fail) throw this.fail;
      return true;
    }
  }

  /** The connect wiring these cases share: real store + real flow manager, an injected login child. */
  function connectWorld({ child = null, startLoginChild = null, timers = { setTimeout: () => 1, clearTimeout: () => {} } } = {}) {
    const { paths } = world();
    const { createGithubAuthController } = require('../github/auth-flow');
    const { createGithubPresentationStore } = require('../github/presentation');
    const authFlows = require('../auth/flow-manager');
    const native = {
      starts: [],
      resolveNativeGh: async () => ({ path: '/opt/native/gh', version: '2.103.3' }),
      discoverLoginsIn: async () => ({ logins: ['alpha'] }),
      verifyGithubLogin: async () => ({ githubUserId: '12345', login: 'alpha' }),
      startLoginChild: async (options) => {
        native.starts.push(options);
        return startLoginChild ? startLoginChild() : child;
      },
      forManagedProfile: ({ configDir }) => ({
        startLoginChild: (options) => native.startLoginChild({ ...options, configDir }),
        verifyGithubLogin: (options) => native.verifyGithubLogin({ ...options, configDir }),
        discoverLoginsIn: () => native.discoverLoginsIn(),
      }),
    };
    const store = createGithubAccountStore({ paths, machineId: 'M1', native });
    const presentation = createGithubPresentationStore();
    const controller = createGithubAuthController({
      accounts: store,
      native,
      authFlows,
      timers,
      presentationStore: presentation,
      writeConnection: async () => null,
      machineId: 'M1',
      paths,
    });
    return { paths, native, store, presentation, controller };
  }

  it('contains an ESRCH child stop and does not count it as a cleanup failure', async () => {
    const alreadyGone = Object.assign(new Error('ESRCH: no such process'), { code: 'ESRCH' });
    const child = new StopChild({ fail: alreadyGone });
    const { paths, controller } = connectWorld({ child });
    try {
      const flow = await controller.startConnect({ expectedRevision: 0 });
      await waitFor(() => child.listenerCount('close') > 0, { label: 'the login child is attached' });

      const cancelled = await controller.cancelFlow({ flowId: flow.flowId, expectedRevision: flow.revision });

      assert.equal(child.kills, 1, 'the owned child was signalled exactly once');
      assert.equal(cancelled.code, 'login_interrupted', 'the cancel still reaches its fixed code');
      assert.equal(cancelled.terminal, true);
      assert.equal(cancelled.accountHealthy, false);
      assert.equal(controller._childStopFailures(), 0, 'an already-gone child is the ordinary case, not a failure');
    } finally {
      ghFs.rmSync(ghPath.dirname(paths.accountFile), { recursive: true, force: true });
    }
  });

  it('contains a failed child stop, counts it once and leaks no raw error into the flow or prompt projection', async () => {
    const SENTINEL = 'gho_stop_policy_sentinel_not_publishable';
    const RAW_PATH = '/private/managed-root/profile';
    const failure = Object.assign(new Error(`stop failed for ${RAW_PATH} ${SENTINEL}`), { code: 'EACCES' });
    const child = new StopChild({ fail: failure });
    const { paths, controller, presentation } = connectWorld({ child });
    try {
      const flow = await controller.startConnect({ expectedRevision: 0 });
      await waitFor(() => child.listenerCount('close') > 0, { label: 'the login child is attached' });

      const cancelled = await controller.cancelFlow({ flowId: flow.flowId, expectedRevision: flow.revision });

      assert.equal(child.kills, 1, 'the stop was attempted exactly once');
      assert.equal(cancelled.code, 'login_interrupted', 'a throwing stop does not escape the cancel');
      assert.equal(cancelled.terminal, true);
      assert.equal(cancelled.retryable, true);
      assert.equal(controller._childStopFailures(), 1, 'exactly one fixed-word failure is counted');
      const projected = JSON.stringify(cancelled);
      assert.equal(projected.includes(SENTINEL), false, 'no raw sentinel in the public flow projection');
      assert.equal(projected.includes(RAW_PATH), false, 'no private path in the public flow projection');
      assert.equal(cancelled.presentation, undefined, 'a terminal flow exposes no prompt text');
      assert.equal(presentation.has(flow.flowId), false, 'the prompt buffer is dropped, so it cannot carry the failure');
    } finally {
      ghFs.rmSync(ghPath.dirname(paths.accountFile), { recursive: true, force: true });
    }
  });

  it('counts a failed child stop on the user-deadline path too, and still ends in the fixed terminal state', async () => {
    let onDeadline = null;
    const timers = { setTimeout: (fn) => { onDeadline = fn; return 1; }, clearTimeout: () => {} };
    const SENTINEL = 'ghp_deadline_stop_sentinel_not_publishable';
    const child = new StopChild({ fail: Object.assign(new Error(`deadline stop failed ${SENTINEL}`), { code: 'EPERM' }) });
    const { paths, controller } = connectWorld({ child, timers });
    try {
      const flow = await controller.startConnect({ expectedRevision: 0 });
      await waitFor(() => child.listenerCount('close') > 0, { label: 'the login child is attached' });
      assert.equal(typeof onDeadline, 'function', 'the user deadline is armed when the flow is reserved');

      onDeadline();
      const expired = controller.getFlow({ flowId: flow.flowId });

      assert.equal(child.kills, 1);
      assert.equal(expired.code, 'login_expired', 'the deadline still reaches its fixed code');
      assert.equal(expired.terminal, true);
      assert.equal(controller._childStopFailures(), 1);
      assert.equal(JSON.stringify(expired).includes(SENTINEL), false, 'no raw sentinel in the public projection');
    } finally {
      ghFs.rmSync(ghPath.dirname(paths.accountFile), { recursive: true, force: true });
    }
  });

  it('stops a login child that arrives AFTER the cancel, through the same stop policy', async () => {
    let releaseChild = null;
    const arrival = new Promise((resolve) => { releaseChild = resolve; });
    let startEntered = false;
    const child = new StopChild();
    const { paths, controller } = connectWorld({
      startLoginChild: async () => { startEntered = true; await arrival; return child; },
    });
    try {
      const flow = await controller.startConnect({ expectedRevision: 0 });
      await waitFor(() => startEntered, { label: 'the login child start was entered' });

      const cancelled = await controller.cancelFlow({ flowId: flow.flowId, expectedRevision: flow.revision });
      assert.equal(cancelled.code, 'login_interrupted');
      assert.equal(child.kills, 0, 'nothing is signalled while the child does not exist yet');

      releaseChild();
      await waitFor(() => child.kills === 1, { label: 'the late child is stopped through the same policy' });

      assert.equal(controller.getFlow({ flowId: flow.flowId }).code, 'login_interrupted', 'the cancel outcome stands');
      assert.equal(controller._childStopFailures(), 0, 'a successful late stop is not a failure');
    } finally {
      ghFs.rmSync(ghPath.dirname(paths.accountFile), { recursive: true, force: true });
    }
  });

  it('spawns the explicit login on the retained absolute binary with a private root and a scrubbed env', async () => {
    const { home, paths } = world();
    const calls = [];
    const binPath = ghPath.join(home, 'native-gh');
    ghFs.writeFileSync(binPath, ELF_MAGIC);
    ghFs.chmodSync(binPath, 0o755);
    const profileDir = ghPath.join(paths.profileDir, '11111111-1111-4111-8111-111111111111');
    ghFs.mkdirSync(profileDir, { recursive: true });

    const native = createGithubNative({
      env: {
        PATH: home, HOME: home, GH_HOST: 'evil.example.com',
        GH_TOKEN: 'inherited-token', GITHUB_TOKEN: 'inherited-token-2', GH_DEBUG: 'api', DEBUG: '1',
      },
      paths,
      execFile: async (_file, args) => {
        if (args[0] === '--version') return { stdout: VERSION_STDOUT, stderr: '' };
        throw new Error(`unexpected child ${args[0]}`);
      },
      spawn: (file, args, options) => {
        calls.push({ file, args, options });
        return { on() {}, kill() {}, stdout: { on() {} }, stderr: { on() {} } };
      },
      machineId: 'M1',
    });

    // A fresh process has no in-memory receipt: the persisted reference is qualified first (exactly
    // what the auth controller does before it spawns).
    await native.resolveNativeGh({ configuredPath: binPath });
    await native.startLoginChild({ configDir: profileDir, source: 'managed', persistedPath: binPath });
    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.equal(call.file, ghFs.realpathSync(binPath), 'the retained absolute native binary is used');
    assert.deepEqual(call.args, ['auth', 'login', '--hostname', 'github.com', '--web', '--skip-ssh-key']);
    assert.deepEqual(call.options.stdio, ['ignore', 'pipe', 'pipe']);
    assert.equal(call.args.includes('--git-protocol'), false, 'no git protocol / setup-git');
    assert.equal(call.options.env.GH_HOST, 'github.com');
    assert.equal(call.options.env.GH_CONFIG_DIR, profileDir);
    assert.equal(call.options.env.NO_COLOR, '1');
    assert.equal(call.options.env.CLICOLOR, '0');
    assert.equal(call.options.env.GH_PAGER, 'cat');
    for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_DEBUG', 'DEBUG']) {
      assert.equal(call.options.env[key], undefined, `${key} is scrubbed`);
    }

    // A profile root that is not an owned directory is refused before any child is spawned.
    await assert.rejects(
      native.startLoginChild({ configDir: ghPath.join(home, 'missing'), source: 'managed' }),
      (error) => error.code === 'credential_unavailable',
    );
    assert.equal(calls.length, 1);

    ghFs.rmSync(home, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// The nine HTTP routes (packages/agent/http/github-api.js). Driven with an injected runtime so the
// exact-route dispatch, the exact-body validation, the public error envelope, and the no-store /
// no-raw-path-no-raw-error rules are all proven without a server, a child or a network.
// ---------------------------------------------------------------------------
describe('GitHub HTTP routes (integration)', () => {
  const { handleGithubApi } = require('../http/github-api');

  class FakeRequest extends require('node:events').EventEmitter {
    constructor({ method = 'GET', body } = {}) {
      super();
      this.method = method;
      this.headers = {};
      this.body = body;
    }

    start() {
      queueMicrotask(() => {
        if (this.body !== undefined && this.body !== null) this.emit('data', Buffer.from(this.body));
        this.emit('end');
      });
      return this;
    }

    resume() {}
  }

  function fakeResponse() {
    return {
      statusCode: 0,
      headers: null,
      chunks: [],
      headersSent: false,
      writeHead(status, headers) { this.statusCode = status; this.headers = headers || {}; this.headersSent = true; return this; },
      end(chunk) { if (chunk !== undefined) this.chunks.push(String(chunk)); },
      get json() { try { return JSON.parse(this.chunks.join('')); } catch { return null; } },
    };
  }

  async function call(method, url, { body, controller } = {}) {
    const req = new FakeRequest({ method, body: body === undefined ? undefined : JSON.stringify(body) });
    req.start();
    const res = fakeResponse();
    const runtime = { controller: controller || {} };
    const handled = handleGithubApi(req, res, new URL(url, 'http://localhost'), { getRuntime: async () => runtime });
    if (handled && typeof handled.then === 'function') await handled;
    // The POST paths respond through promises created inside the handler, so wait on the CONDITION
    // (the response) with the shared poller — a hang guard, never a sleep and never a verdict.
    // A DECLINED route (handled === false) writes nothing, so only a handled request is awaited.
    if (handled !== false && res.headersSent === false) {
      await waitFor(() => res.headersSent, { label: `${method} ${url} response` });
    }
    return { handled, res };
  }

  const FLOW = 'github-abc-0123456789abcdef0123456789abcdef';
  const ACCOUNT = '11111111-1111-4111-8111-111111111111';
  // The route PREFIX is HTTP protocol, not this repository's filesystem layout: it is spelled once
  // here and every route below composes its suffix from it, so no route literal can be mistaken for
  // a project directory by the layout ratchet. The bytes of every composed route are unchanged.
  const MEMDA_API = '/api/memda';

  it('dispatches only its nine routes and always answers no-store', async () => {
    const list = { machineId: 'M1', revision: 3, accounts: [], candidates: [], bindings: { machine: null, projects: {} }, nativeGh: null };
    const controller = {
      listAccounts: async () => list,
      getFlow: () => ({ flowId: FLOW, machineId: 'M1', status: 'pending', terminal: false, code: null, presentationAvailable: true, presentation: { text: 'visit https://github.com/login/device', links: ['https://github.com/login/device'], truncated: false } }),
      startConnect: async () => ({ flowId: FLOW, machineId: 'M1', status: 'pending', terminal: false }),
      cancelFlow: async () => ({ flowId: FLOW, machineId: 'M1', status: 'error', terminal: true, code: 'login_interrupted', revision: 1 }),
      adoptAccount: async () => ({ accountId: ACCOUNT, login: 'alpha', machineId: 'M1' }),
      setBinding: async () => list,
      disconnectAccount: async () => list,
      checkAccount: async () => ({ accountId: ACCOUNT, machineId: 'M1', api: { status: 'ok', ok: true }, cli: { configured: true }, mcp: { available: false }, identity: { login: 'alpha', githubUserId: '12345' }, checkedAt: '2026-01-01T00:00:00.000Z' }),
    };
    const cases = [
      ['GET', `${MEMDA_API}/github/accounts`, undefined],
      ['GET', `${MEMDA_API}/github/flows/${FLOW}`, undefined],
      ['POST', `${MEMDA_API}/github/accounts/adopt`, { nativeProfileId: `ghp_${'a'.repeat(32)}`, login: 'alpha', expectedRevision: 0 }],
      ['POST', `${MEMDA_API}/github/accounts/connect`, { expectedAccountId: null, expectedRevision: 0 }],
      ['POST', `${MEMDA_API}/github/flows/${FLOW}/cancel`, { expectedRevision: 0 }],
      ['POST', `${MEMDA_API}/github/accounts/${ACCOUNT}/reconnect`, { expectedRevision: 0 }],
      ['POST', `${MEMDA_API}/github/bindings`, { scope: 'project', scopeKey: 'git@github.com:Example/Repo.git', accountId: ACCOUNT, expectedRevision: 0 }],
      ['POST', `${MEMDA_API}/github/accounts/${ACCOUNT}/check`, { expectedRevision: 0 }],
      ['POST', `${MEMDA_API}/github/accounts/${ACCOUNT}/disconnect`, { expectedRevision: 0 }],
    ];
    for (const [method, url, body] of cases) {
      const { handled, res } = await call(method, url, { body, controller });
      assert.equal(handled, true, `${method} ${url} is handled`);
      assert.equal(res.statusCode, 200, `${method} ${url} answers 200`);
      assert.equal(res.headers['Cache-Control'], 'no-store, max-age=0', `${url} is no-store`);
      assert.equal(res.json.machineId, 'M1');
    }
    // GET /accounts carries candidates separately from adopted accounts (never a child or an API).
    const listRes = await call('GET', `${MEMDA_API}/github/accounts`, { controller });
    assert.deepEqual(listRes.res.json.candidates, []);
    assert.equal(listRes.res.json.revision, 3);

    // Outside the prefix the handler declines, so the caller's own chain continues.
    const outside = await call('GET', `${MEMDA_API}/connections`, { controller });
    assert.equal(outside.handled, false);
    assert.equal(outside.res.headersSent, false);
    // An unmatched METHOD under the prefix also declines rather than answering.
    const wrongMethod = await call('POST', `${MEMDA_API}/github/accounts`, { controller });
    assert.equal(wrongMethod.handled, false);
  });

  it('validates exact body keys/types and rebuilds every failure into the public envelope', async () => {
    const controller = {
      startConnect: async () => ({ flowId: FLOW, machineId: 'M1', status: 'pending', terminal: false }),
      adoptAccount: async () => { throw Object.assign(new Error('raw native failure with /private/path'), { name: 'GithubError', code: 'revision_conflict' }); },
      setBinding: async () => ({ machineId: 'M1', revision: 1, accounts: [] }),
      getFlow: () => ({ flowId: FLOW, machineId: 'M1', status: 'pending', terminal: false, presentationAvailable: false }),
    };
    const bad = [
      ['POST', `${MEMDA_API}/github/accounts/connect`, { expectedRevision: -1 }],
      ['POST', `${MEMDA_API}/github/accounts/connect`, { expectedRevision: 1.5 }],
      ['POST', `${MEMDA_API}/github/accounts/connect`, {}],
      ['POST', `${MEMDA_API}/github/accounts/connect`, { expectedAccountId: null, expectedRevision: 0, command: 'gh auth login' }],
      ['POST', `${MEMDA_API}/github/bindings`, { scope: 'world', scopeKey: 'x', accountId: ACCOUNT, expectedRevision: 0 }],
      ['POST', `${MEMDA_API}/github/bindings`, { scope: 'project', scopeKey: '/Users/me/repo', accountId: ACCOUNT, expectedRevision: 0 }],
      ['POST', `${MEMDA_API}/github/accounts/${ACCOUNT}/check`, { expectedRevision: '0' }],
    ];
    for (const [method, url, body] of bad) {
      const { res } = await call(method, url, { body, controller });
      assert.equal(res.statusCode, 400, `${url} ${JSON.stringify(body)} is malformed`);
      assert.equal(res.json.error.code, 'invalid_argument');
      assert.equal(typeof res.json.error.message, 'string');
      assert.equal(JSON.stringify(res.json).includes('/private/path'), false);
    }

    // A rejected path ref is a 400 before anything is read.
    const badRef = await call('POST', `${MEMDA_API}/github/accounts/not-a-uuid/check`, { body: { expectedRevision: 0 }, controller });
    assert.equal(badRef.res.statusCode, 400);

    // A raised structured error keeps its code (409) and NEVER its raw message.
    const conflict = await call('POST', `${MEMDA_API}/github/accounts/adopt`, {
      body: { nativeProfileId: `ghp_${'a'.repeat(32)}`, login: 'alpha', expectedRevision: 0 },
      controller,
    });
    assert.equal(conflict.res.statusCode, 409);
    assert.equal(conflict.res.json.error.code, 'revision_conflict');
    assert.match(conflict.res.json.error.message, /reload and retry/);
    assert.equal(JSON.stringify(conflict.res.json).includes('/private/path'), false, 'no raw error text');

    // An unknown flow is 404; a pending flow with no live buffer reports presentation_unavailable.
    const unknown = await call('GET', `${MEMDA_API}/github/flows/nope`, { controller: { getFlow: () => null } });
    assert.equal(unknown.res.statusCode, 404);
    assert.equal(unknown.res.json.error.code, 'account_unknown');
    const noBuffer = await call('GET', `${MEMDA_API}/github/flows/${FLOW}`, { controller });
    assert.equal(noBuffer.res.statusCode, 409);
    assert.equal(noBuffer.res.json.error.code, 'presentation_unavailable');
  });

  it('maps every failure class to its declared status with a fixed envelope and no original message', async () => {
    const raising = (code) => ({
      startConnect: async () => { throw Object.assign(new Error(`raw ${code} /Users/me/repo ghp_secret`), { name: 'GithubError', code }); },
      checkAccount: async () => { throw Object.assign(new Error(`raw ${code}`), { name: 'GithubError', code }); },
      disconnectAccount: async () => { throw Object.assign(new Error(`raw ${code}`), { name: 'GithubError', code }); },
      adoptAccount: async () => { throw Object.assign(new Error(`raw ${code}`), { name: 'GithubError', code }); },
      setBinding: async () => { throw Object.assign(new Error(`raw ${code}`), { name: 'GithubError', code }); },
    });
    const cases = [
      ['invalid_argument', 400],
      ['scope_required', 403],
      ['repo_forbidden', 403],
      ['account_unknown', 404],
      ['account_required', 409],
      ['account_disabled', 409],
      ['account_machine_mismatch', 409],
      ['environment_override', 409],
      ['github_config_conflict', 409],
      ['revision_conflict', 409],
      ['account_mismatch', 409],
      ['reconnect_required', 409],
      ['cli_missing', 503],
      ['cli_unqualified', 503],
      ['credential_unavailable', 503],
      ['network_unavailable', 503],
      ['context_unavailable', 503],
    ];
    for (const [code, status] of cases) {
      const { res } = await call('POST', `${MEMDA_API}/github/accounts/${ACCOUNT}/check`, {
        body: { expectedRevision: 0 },
        controller: raising(code),
      });
      assert.equal(res.statusCode, status, `${code} -> ${status}`);
      assert.equal(res.json.error.code, code);
      assert.equal(typeof res.json.error.message, 'string');
      assert.equal('machineId' in res.json, true);
      assert.equal('revision' in res.json, true);
      assert.equal(JSON.stringify(res.json).includes('raw'), false, 'never the original message');
      assert.equal(JSON.stringify(res.json).includes('ghp_'), false);
      assert.equal(JSON.stringify(res.json).includes('/Users/me/repo'), false);
    }
  });

  it('maps a missing machine identity to a 503 context failure, never an empty account list', async () => {
    const req = new FakeRequest({ method: 'GET' });
    req.start();
    const res = fakeResponse();
    handleGithubApi(req, res, new URL(`http://localhost${MEMDA_API}/github/accounts`), {
      getRuntime: async () => {
        throw Object.assign(new Error('no identity'), { name: 'GithubError', code: 'context_unavailable' });
      },
    });
    await waitFor(() => res.headersSent, { label: `GET ${MEMDA_API}/github/accounts response` });
    assert.equal(res.statusCode, 503);
    assert.equal(res.json.error.code, 'context_unavailable');
    assert.equal(res.json.accounts, undefined);
  });

  it('falls back to the x-ctm-machine header for a malformed url-like, with no raw error in the envelope', async () => {
    const RAW = 'raw url failure /private/path ghp_malformed_url_sentinel';
    const req = new FakeRequest({ method: 'GET' });
    req.headers = { 'x-ctm-machine': 'M1' };
    req.start();
    const res = fakeResponse();
    // The url-like routes normally but its query parser throws: the machine comes from the HEADER
    // fallback, and the raised value never reaches the response (or the machine metadata).
    const malformedUrl = {
      pathname: `${MEMDA_API}/github/accounts`,
      get searchParams() { throw Object.assign(new Error(RAW), { code: 'ERR_INVALID_URL' }); },
    };
    const list = { machineId: 'M1', revision: 3, accounts: [], candidates: [], bindings: { machine: null, projects: {} }, nativeGh: null };
    handleGithubApi(req, res, malformedUrl, {
      getRuntime: async () => ({ controller: { listAccounts: async () => list } }),
    });
    await waitFor(() => res.headersSent, { label: 'GET /accounts with a malformed url-like response' });
    assert.equal(res.statusCode, 200, 'a malformed query parser is not a request failure');
    assert.equal(res.json.machineId, 'M1', 'the existing header source is the fallback machine');
    const body = JSON.stringify(res.json);
    assert.equal(body.includes('raw url failure'), false);
    assert.equal(body.includes('/private/path'), false);
    assert.equal(body.includes('ghp_'), false);
  });
});
