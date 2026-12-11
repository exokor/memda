'use strict';
const S = require('../state');
const psha256 = require('../parts/01-sha256');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const CAPABILITIES_PATH = '/api/agent-bundles/capabilities';



S.test('a 404 on /capabilities is a legacy box — no projects/ layer, and the answer is cached', async () => {
  // The hub's own two shapes: the same items, one with the repo layer and one without. A `projects/`
  // entry in the manifest can therefore only be absent because the push chose not to ask for one.
  const base = [
    { path: 'claude/.claude/skills/command-form/SKILL.md' },
    { path: 'plugins/plug/index.js' },
  ];
  const withoutProjects = psha256.fakeBundle(base);
  const withProjects = psha256.fakeBundle([...base, { path: 'projects/ws/sample-repo/.claude/skills/t/SKILL.md' }]);
  assert.notEqual(withoutProjects.treeHash, withProjects.treeHash);
  const build = psha256.selectingBuild(withoutProjects, withProjects);
  const fetchImpl = psha256.fakeFetch(psha256.respondWithoutCapabilities(), { capabilities: { status: 404, body: { error: 'not found' } } });

  const first = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl, peerHeaders: S.HEADERS, targetPlatform: 'linux', build,
  });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(fetchImpl.capabilityRequests().length, 1, 'the probe is the FIRST request of the push');
  assert.equal(fetchImpl.requests[0].method, 'GET');
  assert.equal(fetchImpl.requests[0].path, CAPABILITIES_PATH);
  assert.equal(fetchImpl.requests[0].headers.Authorization, 'Bearer super-secret-token', 'the probe is peer-authenticated');
  assert.deepEqual(build.calls.map((call) => call.includeProjects), [false], 'a legacy box is never built a projects/ layer');
  // The same probe answers the plugin question,
  // and the build receives it. A 404 says nothing about `ctmPlugin`, so it is false: the hub ships its
  // own plugin-tree skills, which is what a box predating the ctm-plugin release needs.
  assert.deepEqual(build.calls.map((call) => call.boxHasCtmPlugin), [false], 'a 404 box is never assumed to have the ctm plugin');

  const manifest = psha256.manifestBodyOf(fetchImpl.requests[fetchImpl.requests.length - 1]);
  assert.equal(manifest.treeHash, withoutProjects.treeHash, 'the legacy tree, not the one with a repo layer');
  assert.equal(manifest.entries.some((entry) => entry.path.startsWith('projects/')), false);
  for (const entry of manifest.entries) {
    assert.ok(psha256.passesLegacyPrefixCheck(entry.path), `${entry.path} is inside the legacy three prefixes`);
  }

  // A SECOND push to the same box in the same process asks nothing: the 404 was a definitive answer.
  // (The tree is already delivered, so this push stops after the have-tree/missing pair — but it still
  // reaches the capability probe, which is exactly the request count being asserted here.)
  const secondFetch = psha256.fakeFetch(psha256.respondWithoutCapabilities());
  const second = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl: secondFetch, peerHeaders: S.HEADERS, targetPlatform: 'linux', build,
  });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(secondFetch.capabilityRequests().length, 0, 'a cached 404 is not re-asked');
  assert.deepEqual(build.calls.map((call) => call.includeProjects), [false, false]);
  assert.deepEqual(build.calls.map((call) => call.boxHasCtmPlugin), [false, false], 'the cached 404 answer is false too');
});

S.test('a 200 listing projects/ unlocks the repo layer, and only the box’s own list is honoured', async () => {
  const base = [{ path: 'claude/.claude/skills/alpha/SKILL.md' }];
  const withoutProjects = psha256.fakeBundle(base);
  const withProjects = psha256.fakeBundle([...base, { path: 'projects/ws/sample-repo/.claude/skills/t/SKILL.md' }]);
  const build = psha256.selectingBuild(withoutProjects, withProjects);
  const fetchImpl = psha256.fakeFetch(psha256.respondWithoutCapabilities(), {
    capabilities: { status: 200, body: { prefixes: ['claude/.claude/skills/', 'plugins/', 'codex/', 'projects/'] } },
  });
  const result = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl, peerHeaders: S.HEADERS, targetPlatform: 'linux', build,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(build.calls.map((call) => call.includeProjects), [true], 'the box advertised projects/');
  // This 200 has no `ctmPlugin` field, so the box is treated exactly like a pre-plugin
  // release — false, and the hub ships its own plugin-tree skills rather than dropping them (the drop
  // is for a box that says true). See the ctmPlugin probe test below for the `ctmPlugin:true` case.
  assert.deepEqual(build.calls.map((call) => call.boxHasCtmPlugin), [false], 'a 200 with no ctmPlugin field means false');
  const manifest = psha256.manifestBodyOf(fetchImpl.requests[fetchImpl.requests.length - 1]);
  assert.equal(manifest.treeHash, withProjects.treeHash, 'the tree WITH the repo layer is the one that crossed');
  assert.ok(
    manifest.entries.some((entry) => entry.path === 'projects/ws/sample-repo/.claude/skills/t/SKILL.md'),
    'the repo entry really crossed',
  );

  // A 200 that does NOT list projects/ is the box saying "this release cannot take one": legacy shape.
  S.push._resetPushCacheForTests();
  const narrowFetch = psha256.fakeFetch(psha256.respondWithoutCapabilities(), {
    capabilities: { status: 200, body: { prefixes: ['claude/.claude/skills/', 'codex/'] } },
  });
  const narrow = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl: narrowFetch, peerHeaders: S.HEADERS, targetPlatform: 'linux', build,
  });
  assert.equal(narrow.ok, true, JSON.stringify(narrow));
  assert.deepEqual(build.calls.map((call) => call.includeProjects), [true, false]);
  assert.deepEqual(build.calls.map((call) => call.boxHasCtmPlugin), [false, false]);

  // A 200 with a body that is not `{prefixes:[...]}` is not a capability answer: legacy, and NOT cached.
  S.push._resetPushCacheForTests();
  const junkFetch = psha256.fakeFetch(psha256.respondWithoutCapabilities(), { capabilities: { status: 200, body: { nonsense: true } } });
  await S.push.pushBundleToBox(S.MACHINE, { fetchImpl: junkFetch, peerHeaders: S.HEADERS, targetPlatform: 'linux', build });
  assert.deepEqual(build.calls.map((call) => call.includeProjects), [true, false, false]);
  const after = psha256.fakeFetch(psha256.respondWithoutCapabilities(), {
    capabilities: { status: 200, body: { prefixes: ['projects/'] } },
  });
  await S.push.pushBundleToBox(S.MACHINE, { fetchImpl: after, peerHeaders: S.HEADERS, targetPlatform: 'linux', build });
  assert.equal(after.capabilityRequests().length, 1, 'an unreadable 200 body pinned nothing');
  assert.deepEqual(build.calls.map((call) => call.includeProjects), [true, false, false, true]);
  assert.deepEqual(build.calls.map((call) => call.boxHasCtmPlugin), [false, false, false, false]);
});

S.test('a network error is legacy for THIS push only — the next push asks again', async () => {
  const bundle = psha256.fakeBundle([{ path: 'claude/.claude/skills/alpha/SKILL.md' }]);
  const build = psha256.recordingBuild(bundle);

  let attempts = 0;
  const flakyFetch = psha256.fakeFetch(psha256.respondWithoutCapabilities(), {
    capabilities: () => {
      attempts += 1;
      throw new Error('ECONNRESET');
    },
  });
  const first = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl: flakyFetch, peerHeaders: S.HEADERS, targetPlatform: 'linux', build,
  });
  assert.equal(first.ok, true, 'an unreachable capability probe never fails a push');
  assert.deepEqual(build.calls.map((call) => call.includeProjects), [false]);
  assert.equal(attempts, 1);

  const recovered = psha256.fakeFetch(psha256.respondWithoutCapabilities(), {
    capabilities: { status: 200, body: { prefixes: ['projects/'] } },
  });
  const second = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl: recovered, peerHeaders: S.HEADERS, targetPlatform: 'linux', build,
  });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(attempts, 1, 'the flaky box was not asked again by this push');
  assert.equal(recovered.capabilityRequests().length, 1, 'a network fault is NOT cached — the next push re-asks');
  assert.deepEqual(build.calls.map((call) => call.includeProjects), [false, true], 'the recovered box gets the repo layer');
  assert.deepEqual(build.calls.map((call) => call.boxHasCtmPlugin), [false, false], 'a fault is false, like every unanswerable probe');

  // A non-404, non-2xx answer (here a 403 from a box mid-pairing) is the same: legacy, uncached.
  S.push._resetPushCacheForTests();
  const refused = psha256.fakeFetch(psha256.respondWithoutCapabilities(), {
    capabilities: { status: 403, body: { code: 'agent_bundle_peer_unidentified' } },
  });
  const third = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl: refused, peerHeaders: S.HEADERS, targetPlatform: 'linux', build,
  });
  assert.equal(third.ok, true, 'a refused probe is not a push failure');
  assert.deepEqual(build.calls.map((call) => call.includeProjects), [false, true, false]);
  assert.deepEqual(build.calls.map((call) => call.boxHasCtmPlugin), [false, false, false], 'a non-2xx is never a plugin answer');
  const retry = psha256.fakeFetch(psha256.respondWithoutCapabilities(), {
    capabilities: { status: 200, body: { prefixes: ['projects/'] } },
  });
  await S.push.pushBundleToBox(S.MACHINE, { fetchImpl: retry, peerHeaders: S.HEADERS, targetPlatform: 'linux', build });
  assert.equal(retry.capabilityRequests().length, 1, 'a 403 is a moment, not a property of the box');
});

// ---- the ctm-plugin capability probe ------------------------------
// The probe answers TWO questions now: which prefixes the box takes, and whether its own launches carry
// the ctm plugin. The TTL is what makes the answer self-healing — a box restarted onto the plugin
// release is noticed without a hub restart, and nothing is pinned forever.

S.test('boxBundleCapabilities carries ctmPlugin, caches a definitive answer, and expires at CAPABILITY_TTL_MS', async () => {
  const machine = { instanceId: 'box-skew', url: S.MACHINE.url };
  let status = 200;
  let body = { prefixes: ['claude/.claude/skills/', 'codex/'], ctmPlugin: true };
  let asked = 0;
  const fetchImpl = async () => {
    asked += 1;
    return { status, json: async () => body };
  };
  // The TTL is measured against an injected clock, so no test sleeps.
  let clock = 1_000_000;
  const now = () => clock;
  const options = { fetchImpl, now };

  // 200 with `ctmPlugin:true` -> true.
  const first = await S.push.boxBundleCapabilities(machine, options);
  assert.deepEqual(first, { prefixes: ['claude/.claude/skills/', 'codex/'], ctmPlugin: true });
  assert.equal(asked, 1);

  // A cached answer costs no request — still inside the TTL...
  clock += S.push.CAPABILITY_TTL_MS - 1;
  assert.deepEqual(await S.push.boxBundleCapabilities(machine, options), { prefixes: ['claude/.claude/skills/', 'codex/'], ctmPlugin: true });
  assert.equal(asked, 1, 'inside the TTL the cached answer is used');

  // ... and the box has in the meantime been restarted onto the plugin-less release: past the TTL the
  // probe is re-sent and the new (definitive) answer replaces the old one.
  clock += 1;
  status = 200;
  body = { prefixes: ['claude/.claude/skills/', 'codex/'], ctmPlugin: false };
  const refreshed = await S.push.boxBundleCapabilities(machine, options);
  assert.equal(asked, 2, 'past CAPABILITY_TTL_MS the answer is re-fetched once');
  assert.deepEqual(refreshed, { prefixes: ['claude/.claude/skills/', 'codex/'], ctmPlugin: false });
  // The refreshed answer is itself cached (still no third request inside the next TTL window).
  assert.deepEqual(await S.push.boxBundleCapabilities(machine, options), refreshed);
  assert.equal(asked, 2);

  // 200 without the field -> false.
  S.push._resetPushCacheForTests();
  body = { prefixes: ['claude/.claude/skills/', 'codex/'] };
  assert.deepEqual(await S.push.boxBundleCapabilities(machine, options), { prefixes: ['claude/.claude/skills/', 'codex/'], ctmPlugin: false });

  // 404 -> the legacy prefixes with false, cached.
  S.push._resetPushCacheForTests();
  status = 404;
  const legacy = await S.push.boxBundleCapabilities(machine, options);
  assert.deepEqual(legacy, { prefixes: S.push.LEGACY_BOX_PREFIXES, ctmPlugin: false });
  const cacheHits = asked;
  assert.deepEqual(await S.push.boxBundleCapabilities(machine, options), legacy);
  assert.equal(asked, cacheHits, 'a 404 is cached');

  // A network fault -> the legacy prefixes with false, NOT cached.
  S.push._resetPushCacheForTests();
  let attempts = 0;
  const flaky = {
    instanceId: 'box-flaky',
    url: S.MACHINE.url,
  };
  const flakyFetch = async () => {
    attempts += 1;
    throw new Error('ECONNRESET');
  };
  assert.deepEqual(await S.push.boxBundleCapabilities(flaky, { fetchImpl: flakyFetch, now }), { prefixes: S.push.LEGACY_BOX_PREFIXES, ctmPlugin: false });
  assert.deepEqual(await S.push.boxBundleCapabilities(flaky, { fetchImpl: flakyFetch, now }), { prefixes: S.push.LEGACY_BOX_PREFIXES, ctmPlugin: false });
  assert.equal(attempts, 2, 'a network fault is not cached — the next probe asks again');

  // An unreadable 200 body is the same: legacy, false, uncached.
  S.push._resetPushCacheForTests();
  const junk = async () => ({ status: 200, json: async () => { throw new Error('not json'); } });
  assert.deepEqual(await S.push.boxBundleCapabilities(flaky, { fetchImpl: junk, now }), { prefixes: S.push.LEGACY_BOX_PREFIXES, ctmPlugin: false });
  assert.deepEqual(await S.push.boxBundleCapabilities(flaky, { fetchImpl: junk, now }), { prefixes: S.push.LEGACY_BOX_PREFIXES, ctmPlugin: false });
});

S.test('a box that advertises ctmPlugin:true builds with boxHasCtmPlugin:true — the hub drops its own managed copies', async () => {
  const bundle = psha256.fakeBundle([{ path: 'claude/.claude/skills/alpha/SKILL.md' }]);
  const build = psha256.recordingBuild(bundle);
  const fetchImpl = psha256.fakeFetch(psha256.respondWithoutCapabilities(), {
    capabilities: { status: 200, body: { prefixes: ['claude/.claude/skills/', 'plugins/', 'codex/'], ctmPlugin: true } },
  });
  const result = await S.push.pushBundleToBox(S.MACHINE, {
    fetchImpl, peerHeaders: S.HEADERS, targetPlatform: 'linux', build,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(build.calls.map((call) => call.boxHasCtmPlugin), [true], 'the probe’s ctmPlugin reaches the build');

  // The same box answers again from the cache: still true, still one probe.
  S.push._resetPushCacheForTests();
  const secondFetch = psha256.fakeFetch(psha256.respondWithoutCapabilities(), {
    capabilities: { status: 200, body: { prefixes: ['claude/.claude/skills/', 'plugins/', 'codex/'], ctmPlugin: 'true' } },
  });
  await S.push.pushBundleToBox(S.MACHINE, { fetchImpl: secondFetch, peerHeaders: S.HEADERS, targetPlatform: 'linux', build });
  assert.deepEqual(
    build.calls.map((call) => call.boxHasCtmPlugin),
    [true, false],
    'ctmPlugin is true only for a literal `true` — a string is not the field',
  );
});

/**
 * The strongest form of "an old box still accepts the hub's push" — the manifest it receives is
 * the one the REAL `buildAgentBundle` produced for a fixture home, and every entry passes the prefix
 * check such a box runs (`store.js:150`, three prefixes, as deployed).
 */
S.test('the REAL builder gives a 404 box a manifest with no projects/ entry, and every entry passes its 3-prefix check', async () => {
  const realBuild = require('../../../lib/agent-bundle/build').buildAgentBundle;
  // Unit tier: no subprocess. The repo is a `.git` directory, and the builder's `git ls-files` seam
  // answers "nothing tracked" (real git runs in tests-integration/agent-bundle-commands-roundtrip.test.js).
  const noneTracked = (file, args, opts, callback) => callback(null, '');
  // The ctm plugin-tree seam is stubbed for the same reason — the real default BUILDS a tree
  // under the running install's data dir, a filesystem side effect a unit test must not have.
  const buildAgentBundle = (options) => realBuild({
    ...options,
    projectScan: { execFileImpl: noneTracked },
    ctmPluginTree: async () => ({ claudePluginDir: path.join(S.tmpRoot, 'no-ctm-plugin-tree'), skills: [] }),
  });

  const home = path.join(S.tmpRoot, 'legacy-home');
  fs.mkdirSync(path.join(home, '.claude', 'commands'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude', 'skills', 'alpha'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'commands', 'example-command.md'), '---\ndescription: example\n---\nbody\n');
  fs.writeFileSync(path.join(home, '.claude', 'skills', 'alpha', 'SKILL.md'), 'alpha\n');
  // One real repo under $HOME with an UNTRACKED command: the item the legacy box must never see.
  const repo = path.join(home, 'ws', 'sample-repo');
  fs.mkdirSync(path.join(repo, '.claude', 'commands'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.git'));
  fs.writeFileSync(path.join(repo, '.claude', 'commands', 'telemetry.md'), 'telemetry\n');

  const env = { CODEX_HOME: path.join(home, 'codex') };
  const options = {
    peerHeaders: S.HEADERS, targetPlatform: 'linux', env, homeDir: home, budgetMs: 5000,
  };
  const answer = (request) => {
    if (request.path === '/api/agent-bundles/missing') return { status: 200, body: { missing: [] } };
    if (request.path.startsWith('/api/agent-bundles/blobs')) return { status: 201, body: { stored: true } };
    return { status: 201, body: { materialized: true } };
  };
  const manifestOf = (fetchImpl) => psha256.manifestBodyOf(fetchImpl.requests[fetchImpl.requests.length - 1]);

  // The old box: no /capabilities route at all.
  const legacyFetch = psha256.fakeFetch(answer, { capabilities: { status: 404, body: {} } });
  const legacy = await S.push.pushBundleToBox({ instanceId: 'box-legacy', url: S.MACHINE.url }, {
    ...options, fetchImpl: legacyFetch, build: buildAgentBundle,
  });
  assert.equal(legacy.ok, true, JSON.stringify(legacy));
  const legacyManifest = manifestOf(legacyFetch);
  assert.equal(legacyManifest.entries.some((entry) => entry.path.startsWith('projects/')), false, 'no repo layer for an old box');
  for (const entry of legacyManifest.entries) {
    assert.ok(psha256.passesLegacyPrefixCheck(entry.path), `${entry.path} is inside the legacy three prefixes`);
  }
  // The personal command STILL ships, in skill form, under a legacy prefix.
  assert.ok(
    legacyManifest.entries.some((entry) => entry.path === 'claude/.claude/skills/example-command/SKILL.md'),
    'the personal command reaches even a legacy box',
  );

  // The same fixture home against a box that advertises the fourth prefix: the repo command appears.
  const modernFetch = psha256.fakeFetch(answer, {
    capabilities: { status: 200, body: { prefixes: ['claude/.claude/skills/', 'plugins/', 'codex/', 'projects/'] } },
  });
  const modern = await S.push.pushBundleToBox({ instanceId: 'box-modern', url: S.MACHINE.url }, {
    ...options, fetchImpl: modernFetch, build: buildAgentBundle,
  });
  assert.equal(modern.ok, true, JSON.stringify(modern));
  const modernManifest = manifestOf(modernFetch);
  assert.ok(
    modernManifest.entries.some((entry) => entry.path === 'projects/ws/sample-repo/.claude/skills/telemetry/SKILL.md'),
    'the repo command rides only the tree the box said it could take',
  );
  assert.notEqual(modernManifest.treeHash, legacyManifest.treeHash, 'two boxes, two trees');
});