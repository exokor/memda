'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const cp = require('node:child_process');

const MODULE_PATH = require.resolve('../coding/host-capabilities.js');

// Fresh module instance per test: host-capabilities.js is a singleton
// registry (module-scope Maps), and several tests here deliberately
// re-register 'browser.headless'/'net.egress' etc. with test doubles so the
// REAL probes (which would spawn Chrome / hit the network) never run.
// Clearing the require cache keeps each test's registry mutations from
// leaking into the next test.
function freshHostCapabilities() {
  delete require.cache[MODULE_PATH];
  // eslint-disable-next-line global-require, import/no-dynamic-require
  return require(MODULE_PATH);
}

function allFieldsPresent(verdict) {
  return (
    typeof verdict.id === 'string'
    && ['available', 'degraded', 'unavailable'].includes(verdict.state)
    && typeof verdict.reason === 'string'
    && typeof verdict.detail === 'string'
    && typeof verdict.remedy === 'string'
    && Array.isArray(verdict.evidence)
    && typeof verdict.probedAt === 'number'
    && Array.isArray(verdict.limitations)
  );
}

// ── getCapability never throws, including when the probe throws ──

test('getCapability returns a fully-populated verdict for a normal probe', async () => {
  const hc = freshHostCapabilities();
  hc.registerCapability({
    id: 'test.ok',
    tools: ['some_tool'],
    evidenceClasses: ['verification'],
    probe: async () => ({
      state: 'available',
      reason: '',
      detail: 'it works',
      remedy: '',
      evidence: ['checked'],
      limitations: [],
    }),
  });
  const verdict = await hc.getCapability('test.ok');
  assert.equal(verdict.id, 'test.ok');
  assert.equal(verdict.state, 'available');
  assert.ok(allFieldsPresent(verdict), `missing fields: ${JSON.stringify(verdict)}`);
});

test('getCapability never throws when the probe throws synchronously', async () => {
  const hc = freshHostCapabilities();
  hc.registerCapability({
    id: 'test.throws-sync',
    tools: [],
    evidenceClasses: [],
    probe: () => {
      throw new Error('boom-sync');
    },
  });
  const verdict = await hc.getCapability('test.throws-sync');
  assert.ok(allFieldsPresent(verdict), `missing fields: ${JSON.stringify(verdict)}`);
  assert.equal(verdict.state, 'unavailable');
  assert.equal(verdict.reason, 'probe_error');
  assert.match(verdict.detail, /boom-sync/);
});

test('getCapability never throws when the probe rejects asynchronously', async () => {
  const hc = freshHostCapabilities();
  hc.registerCapability({
    id: 'test.throws-async',
    tools: [],
    evidenceClasses: [],
    probe: async () => {
      throw new Error('boom-async');
    },
  });
  await assert.doesNotReject(async () => {
    const verdict = await hc.getCapability('test.throws-async');
    assert.equal(verdict.state, 'unavailable');
    assert.equal(verdict.reason, 'probe_error');
    assert.match(verdict.detail, /boom-async/);
  });
});

test('getCapability never throws for an unregistered id', async () => {
  const hc = freshHostCapabilities();
  const verdict = await hc.getCapability('test.never-registered');
  assert.ok(allFieldsPresent(verdict));
  assert.equal(verdict.state, 'unavailable');
});

// ── Memoization proven by a probe call counter, not timing ──

test('two calls within TTL run the probe once; force and invalidate re-run it', async () => {
  const hc = freshHostCapabilities();
  let calls = 0;
  hc.registerCapability({
    id: 'test.counted',
    tools: [],
    evidenceClasses: [],
    ttlMs: 600_000,
    probe: async () => {
      calls += 1;
      return { state: 'available', reason: '', detail: '', remedy: '', evidence: [], limitations: [] };
    },
  });

  await hc.getCapability('test.counted');
  await hc.getCapability('test.counted');
  assert.equal(calls, 1, 'second call within TTL must not re-probe');

  await hc.getCapability('test.counted', { force: true });
  assert.equal(calls, 2, '{force:true} must re-probe');

  await hc.getCapability('test.counted');
  assert.equal(calls, 2, 'call after a forced probe is memoized again');

  hc.invalidate('test.counted');
  await hc.getCapability('test.counted');
  assert.equal(calls, 3, 'invalidate(id) must cause the next call to re-probe');

  await hc.getCapability('test.counted');
  assert.equal(calls, 3, 'still memoized after the invalidate-triggered probe');

  hc.invalidate();
  await hc.getCapability('test.counted');
  assert.equal(calls, 4, 'invalidate() with no id must clear everything and re-probe');
});

test('concurrent in-flight calls within TTL dedupe to a single probe run', async () => {
  const hc = freshHostCapabilities();
  let calls = 0;
  hc.registerCapability({
    id: 'test.concurrent',
    tools: [],
    evidenceClasses: [],
    probe: async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { state: 'available', reason: '', detail: '', remedy: '', evidence: [], limitations: [] };
    },
  });
  const [a, b, c] = await Promise.all([
    hc.getCapability('test.concurrent'),
    hc.getCapability('test.concurrent'),
    hc.getCapability('test.concurrent'),
  ]);
  assert.equal(calls, 1);
  assert.equal(a.probedAt, b.probedAt);
  assert.equal(b.probedAt, c.probedAt);
});

// ── availableEvidenceClasses excludes/includes correctly ──

test('excludes verification-via-browser when browser.headless is unavailable, includes it via run_shell', async () => {
  const hc = freshHostCapabilities();
  // Overwrite the real 'browser.headless' spec with a test double BEFORE
  // ever calling getCapability on it, so the real Chrome-spawning probe
  // registered at module load is discarded, never invoked.
  hc.registerCapability({
    id: 'browser.headless',
    tools: ['browser_screenshot', 'browser_smoke_test'],
    evidenceClasses: ['verification'],
    probe: async () => ({
      state: 'unavailable',
      reason: 'binary_missing',
      detail: 'no chrome on this fake host',
      remedy: '',
      evidence: [],
      limitations: [],
    }),
  });

  const classes = await hc.availableEvidenceClasses(['run_shell', 'browser_screenshot'], { allowProbe: true });
  assert.ok(classes.has('verification'), 'run_shell alone must still supply verification');

  // Isolate the browser-only contribution: with only browser_screenshot in
  // play, verification must NOT be contributed because browser.headless is
  // unavailable and no other tool covers 'verification'.
  const browserOnly = await hc.availableEvidenceClasses(['browser_screenshot'], { allowProbe: true });
  assert.ok(!browserOnly.has('verification'), 'browser.headless unavailable must exclude verification');
});

test('includes verification-via-browser when browser.headless is available', async () => {
  const hc = freshHostCapabilities();
  hc.registerCapability({
    id: 'browser.headless',
    tools: ['browser_screenshot', 'browser_smoke_test'],
    evidenceClasses: ['verification'],
    probe: async () => ({
      state: 'available',
      reason: '',
      detail: 'fake chrome works',
      remedy: '',
      evidence: [],
      limitations: [],
    }),
  });
  const classes = await hc.availableEvidenceClasses(['browser_screenshot'], { allowProbe: true });
  assert.ok(classes.has('verification'));
});

test('tools with no registered capability contribute their classes unconditionally', async () => {
  const hc = freshHostCapabilities();
  const classes = await hc.availableEvidenceClasses(['read_file', 'grep'], { allowProbe: true });
  assert.ok(classes.has('coverage'));
});

// ── Importing + knownCapabilities() spawns no child process ──

test('importing the module and calling knownCapabilities() spawns no child process', () => {
  const originalExecFileSync = cp.execFileSync;
  const originalExecFile = cp.execFile;
  const originalSpawn = cp.spawn;
  const originalExec = cp.exec;
  let spawnCount = 0;
  const spy = (...args) => {
    spawnCount += 1;
    throw new Error(`unexpected child_process call during import/knownCapabilities(): ${JSON.stringify(args[0] || args)}`);
  };
  cp.execFileSync = spy;
  cp.execFile = spy;
  cp.spawn = spy;
  cp.exec = spy;
  try {
    const hc = freshHostCapabilities();
    const known = hc.knownCapabilities();
    assert.equal(spawnCount, 0, 'registering built-in specs and listing them must not spawn a process');
    assert.ok(Array.isArray(known));
    const ids = known.map((k) => k.id).sort();
    // Assert the non-LSP built-ins exactly, and the LSP family by shape. The
    // lsp.<serverId> set is derived from tools/lsp-servers.js and grows
    // whenever a language server is added — pinning it as a literal list makes
    // this test fail for an unrelated, correct change.
    assert.deepEqual(ids.filter((id) => !id.startsWith('lsp.')), [
      'browser.headless',
      'github.cli',
      'net.egress',
      'pdf.builder',
      'pdf.poppler',
    ]);
    const lspIds = ids.filter((id) => id.startsWith('lsp.'));
    assert.ok(lspIds.length > 0, 'every configured language server registers a capability');
    const { SERVERS } = require('../tools/lsp-servers');
    assert.equal(lspIds.length, Object.keys(SERVERS).length, 'one capability per configured language server');
    for (const entry of known) {
      assert.equal(entry.verdict, null, `${entry.id} must not have been probed yet`);
    }
  } finally {
    cp.execFileSync = originalExecFileSync;
    cp.execFile = originalExecFile;
    cp.spawn = originalSpawn;
    cp.exec = originalExec;
  }
});

test('capabilityGaps() before any probe runs is empty and synchronous', () => {
  const hc = freshHostCapabilities();
  assert.deepEqual(hc.capabilityGaps(), []);
});

// ── Flag no-op path ──

test('flag no-op: MEMDA_CAPABILITY_TRUTH=0 makes every capability report available', async () => {
  const originalValue = process.env.MEMDA_CAPABILITY_TRUTH;
  process.env.MEMDA_CAPABILITY_TRUTH = '0';
  try {
    const hc = freshHostCapabilities();
    let probed = false;
    hc.registerCapability({
      id: 'test.flagged-off',
      tools: ['some_tool'],
      evidenceClasses: ['verification'],
      probe: async () => {
        probed = true;
        return { state: 'unavailable', reason: 'binary_missing', detail: '', remedy: '', evidence: [], limitations: [] };
      },
    });
    const verdict = await hc.getCapability('test.flagged-off');
    assert.equal(verdict.state, 'available');
    assert.equal(verdict.reason, '');
    assert.deepEqual(verdict.evidence, ['capability truth disabled']);
    assert.equal(probed, false, 'disabled flag must short-circuit before running the probe');
    assert.deepEqual(hc.capabilityGaps(), []);

    const classes = await hc.availableEvidenceClasses(['some_tool'], { allowProbe: true });
    assert.ok(classes.has('verification'), 'disabled flag treats every tool as fully available');
  } finally {
    if (originalValue === undefined) delete process.env.MEMDA_CAPABILITY_TRUTH;
    else process.env.MEMDA_CAPABILITY_TRUTH = originalValue;
  }
});

test('flag no-op: default (unset) MEMDA_CAPABILITY_TRUTH enables real probing', async () => {
  const originalValue = process.env.MEMDA_CAPABILITY_TRUTH;
  delete process.env.MEMDA_CAPABILITY_TRUTH;
  try {
    const hc = freshHostCapabilities();
    let probed = false;
    hc.registerCapability({
      id: 'test.flagged-on',
      tools: [],
      evidenceClasses: [],
      probe: async () => {
        probed = true;
        return { state: 'available', reason: '', detail: '', remedy: '', evidence: [], limitations: [] };
      },
    });
    await hc.getCapability('test.flagged-on');
    assert.equal(probed, true);
  } finally {
    if (originalValue === undefined) delete process.env.MEMDA_CAPABILITY_TRUTH;
    else process.env.MEMDA_CAPABILITY_TRUTH = originalValue;
  }
});

// ── capabilityForTool ──

test('capabilityForTool resolves the registered capability id for a covered tool, null otherwise', async () => {
  const hc = freshHostCapabilities();
  assert.equal(await hc.capabilityForTool('browser_screenshot'), 'browser.headless');
  assert.equal(await hc.capabilityForTool('pdf_render_pages'), 'pdf.poppler');
  assert.equal(await hc.capabilityForTool('read_file'), null);
});

// ── No capability reports a hardcoded 'not_probed' verdict ──

test('after probing every registered capability on this host, none reports reason \'not_probed\'; capabilityGaps() carries no such entry', async () => {
  const hc = freshHostCapabilities();
  // github.cli's real probe resolves THIS machine's metadata root, which a test must never
  // read. Replacing the spec with an inert double BEFORE any probe keeps this test about the
  // contract it states ("an earned verdict, never the old hardcoded not_probed").
  hc.registerCapability({
    id: 'github.cli',
    tools: [], evidenceClasses: [],
    probe: async () => ({ state: 'available', reason: '', detail: 'stubbed', remedy: '', evidence: [], limitations: [] }),
  });
  const known = hc.knownCapabilities();
  const verdicts = [];
  for (const entry of known) {
    // eslint-disable-next-line no-await-in-loop -- probes are cheap/cached and independent; sequential keeps failures attributable
    const verdict = await hc.getCapability(entry.id);
    verdicts.push(verdict);
    assert.notEqual(
      verdict.reason,
      'not_probed',
      `${entry.id} must report a real, earned verdict, not the old hardcoded 'not_probed' claim: ${JSON.stringify(verdict)}`,
    );
  }
  for (const gap of hc.capabilityGaps()) {
    assert.notEqual(gap.reason, 'not_probed', `capabilityGaps() must never carry a permanently-degraded 'not_probed' entry: ${JSON.stringify(gap)}`);
  }
  // Not asserted empty: a genuinely-missing tool on THIS host (e.g. no
  // poppler installed) is a legitimate 'unavailable' verdict, not a bug.
  // The contract this test protects is "earned verdict", not "always green".
});

// ── availableEvidenceClasses(list) == computeAvailableToolClasses(list) when every capability is available ──

test('availableEvidenceClasses matches computeAvailableToolClasses for all seven lists when every capability is available', async () => {
  const hc = freshHostCapabilities();
  // eslint-disable-next-line global-require
  const { computeAvailableToolClasses } = require('../coding/completion-audit.js');

  // Inject/stub every registered capability's verdict to 'available' so
  // this test depends on nothing about the real host's state.
  for (const spec of hc.knownCapabilities()) {
    hc.registerCapability({
      id: spec.id,
      tools: spec.tools,
      evidenceClasses: spec.evidenceClasses,
      probe: async () => ({
        state: 'available', reason: '', detail: 'stubbed available', remedy: '', evidence: [], limitations: [],
      }),
    });
  }

  const lists = [
    ['check_url'],
    ['browser_screenshot'],
    ['run_shell'],
    ['write_file'],
    ['write_file', 'run_shell'],
    ['glob', 'read_file'],
    [],
  ];
  for (const list of lists) {
    // eslint-disable-next-line no-await-in-loop
    const actual = [...(await hc.availableEvidenceClasses(list))].sort();
    const expected = [...computeAvailableToolClasses(list)].sort();
    assert.deepEqual(actual, expected, `list ${JSON.stringify(list)}: availableEvidenceClasses=${JSON.stringify(actual)} != computeAvailableToolClasses=${JSON.stringify(expected)}`);
  }
});

// ── _probeBrowserHeadless (and _probeBrowserCdp) await inspectChromeCapability() whether it returns a plain object or a Promise ──

const LOCAL_TOOLS_PATH = require.resolve('../tools/local-tools.js');

async function withStubbedInspectChromeCapability(stubFn, fn) {
  // eslint-disable-next-line global-require, import/no-dynamic-require
  const localTools = require(LOCAL_TOOLS_PATH);
  const original = localTools.inspectChromeCapability;
  localTools.inspectChromeCapability = stubFn;
  try {
    await fn();
  } finally {
    localTools.inspectChromeCapability = original;
  }
}

test('browser.headless resolves \'available\' when inspectChromeCapability() returns a plain (non-Promise) object', async () => {
  const hc = freshHostCapabilities();
  await withStubbedInspectChromeCapability(
    () => ({ executable: '/fake/chrome-sync', detected: ['/fake/chrome-sync'], source: 'auto' }),
    async () => {
      const verdict = await hc.getCapability('browser.headless', { force: true });
      assert.equal(verdict.state, 'available');
      assert.match(verdict.detail, /fake\/chrome-sync/);
    },
  );
});

test('browser.headless resolves \'available\' when inspectChromeCapability() returns a Promise', async () => {
  const hc = freshHostCapabilities();
  await withStubbedInspectChromeCapability(
    () => Promise.resolve({ executable: '/fake/chrome-async', detected: ['/fake/chrome-async'], source: 'auto' }),
    async () => {
      const verdict = await hc.getCapability('browser.headless', { force: true });
      assert.equal(verdict.state, 'available');
      assert.match(verdict.detail, /fake\/chrome-async/);
    },
  );
});

test('browser.headless correctly reports binary_missing (not a false-positive available) when the Promise resolves to no executable', async () => {
  const hc = freshHostCapabilities();
  await withStubbedInspectChromeCapability(
    () => Promise.resolve({ executable: null, detected: [], failure_class: 'browser_not_installed' }),
    async () => {
      const verdict = await hc.getCapability('browser.headless', { force: true });
      assert.equal(verdict.state, 'unavailable');
      assert.equal(verdict.reason, 'binary_missing');
    },
  );
});

// ── Regression guard: a capability whose evidenceClasses is [] must not swallow a tool's shared-mapping class ──

test('regression: check_url keeps \'verification\' via the shared mapping even though net.egress.evidenceClasses is []', async () => {
  const hc = freshHostCapabilities();
  hc.registerCapability({
    id: 'net.egress',
    tools: ['web_fetch', 'web_search', 'check_url'],
    evidenceClasses: [],
    probe: async () => ({
      state: 'available', reason: '', detail: '', remedy: '', evidence: [], limitations: [],
    }),
  });
  const classes = await hc.availableEvidenceClasses(['check_url'], { allowProbe: true });
  assert.ok(classes.has('verification'), 'check_url must still contribute verification when its gating capability is available');
});

// ── sanity: module path used by tests matches the real coding/ file ──

test('sanity: host-capabilities.js lives at packages/agent/coding/host-capabilities.js', () => {
  assert.equal(path.basename(MODULE_PATH), 'host-capabilities.js');
  assert.match(MODULE_PATH, /packages[\\/]agent[\\/]coding[\\/]host-capabilities\.js$/);
});

// ── Hot-path guard: the run loop must never pay for a probe ──
//
// Regression. computeAvailableToolClassesWithCapabilities() was wired into
// runAgentLoopInternal, and availableEvidenceClasses() probed every gated
// capability it touched. Against the full coding catalog that cost ~2s per
// call, launching Chrome AND issuing a live outbound HTTP request to
// gstatic.com, on the critical path of EVERY coding turn. That is
// the eager-probe anti-goal this contract explicitly forbids.
test('hot path: availableEvidenceClasses never spawns a probe by default', async () => {
  const hc = freshHostCapabilities();
  let probes = 0;
  hc.registerCapability({
    id: 'browser.headless',
    tools: ['browser_screenshot', 'browser_smoke_test'],
    evidenceClasses: ['verification'],
    probe: async () => {
      probes += 1;
      return { state: 'unavailable', reason: 'binary_missing', detail: '', remedy: '', evidence: [], limitations: [] };
    },
  });
  const classes = await hc.availableEvidenceClasses(['browser_screenshot', 'run_shell']);
  assert.equal(probes, 0, 'the default path must not probe');
  assert.ok(classes.has('verification'), 'an UNPROBED capability reads as available — absent knowledge must not suppress');

  // Once something has actually established the gap, the same call reflects it.
  await hc.getCapability('browser.headless');
  assert.equal(probes, 1);
  const after = await hc.availableEvidenceClasses(['browser_screenshot']);
  assert.equal(probes, 1, 'still no probe from the evidence-class path');
  assert.ok(!after.has('verification'), 'a KNOWN-unavailable capability contributes nothing');
});

// ── the github.cli capability ──────────────────────────────────────────────────────────────

// A fake provider whose every PRIVATE door throws: a probe that reaches for a credential, the
// GitHub API or PATH discovery fails this test loudly instead of quietly doing real work.
function fakeGithubProvider({ snapshot, resolveNativeGh }) {
  const boom = (name) => async () => { throw new Error(`${name} must not be reached by the github.cli probe`); };
  return {
    machineId: 'M0FIXTURE',
    store: { getSnapshot: async () => snapshot },
    native: {
      resolveNativeGh,
      discoverNativeProfiles: boom('discoverNativeProfiles'),
      withGithubCredential: boom('withGithubCredential'),
      runGithubRead: boom('runGithubRead'),
      searchGithub: boom('searchGithub'),
      verifyGithubLogin: boom('verifyGithubLogin'),
    },
  };
}

test('github.cli qualifies the RETAINED path through the native boundary, once, with no credential or API call', async () => {
  const hc = freshHostCapabilities();
  const commands = [];
  const provider = fakeGithubProvider({
    snapshot: {
      ownerMachineId: 'M0FIXTURE',
      nativeGh: { path: '/private/fixture/gh', version: '2.103.3' },
      nativeProfiles: {},
      accounts: [],
    },
    resolveNativeGh: async ({ configuredPath }) => {
      commands.push(configuredPath);
      return { path: configuredPath, version: '2.103.3' };
    },
  });

  const verdict = await hc.getCapability('github.cli', { force: true, probeOptions: { getProvider: async () => provider } });
  assert.equal(verdict.state, 'available');
  assert.match(verdict.detail, /2\.103\.3/);
  assert.deepEqual(commands, ['/private/fixture/gh'], 'exactly one qualification of the RETAINED path');
  // The probe's own evidence says out loud what it did not do.
  assert.ok(verdict.evidence.some((line) => /no auth, credential or GitHub API call/.test(line)));
});

test('github.cli reports cli_missing when no native path is retained — an honest absence, not a PATH hunt', async () => {
  const hc = freshHostCapabilities();
  let resolved = 0;
  const provider = fakeGithubProvider({
    snapshot: { ownerMachineId: 'M0FIXTURE', nativeGh: null, nativeProfiles: {}, accounts: [] },
    resolveNativeGh: async () => { resolved += 1; return { path: '/should/not/happen', version: 'x' }; },
  });
  const verdict = await hc.getCapability('github.cli', { force: true, probeOptions: { getProvider: async () => provider } });
  assert.equal(verdict.state, 'unavailable');
  assert.equal(verdict.reason, 'cli_missing');
  assert.equal(resolved, 0, 'no binary may be qualified when the metadata records none');
  assert.match(verdict.remedy, /Install the GitHub CLI/);
});

test('github.cli reports the native boundary\'s own refusal code, and never a raw error', async () => {
  const hc = freshHostCapabilities();
  const unqualified = Object.assign(new Error('raw child output /private/SENTINEL'), { code: 'cli_unqualified' });
  const provider = fakeGithubProvider({
    snapshot: { ownerMachineId: 'M0FIXTURE', nativeGh: { path: '/private/fixture/gh', version: '2.103.3' } },
    resolveNativeGh: async () => { throw unqualified; },
  });
  const verdict = await hc.getCapability('github.cli', { force: true, probeOptions: { getProvider: async () => provider } });
  assert.equal(verdict.state, 'unavailable');
  assert.equal(verdict.reason, 'cli_unqualified');
  assert.doesNotMatch(JSON.stringify(verdict), /SENTINEL|raw child output/);
});

test('an unresolved machine identity or a foreign-metadata snapshot is context_unavailable / account_machine_mismatch', async () => {
  const hc = freshHostCapabilities();
  const noIdentity = await hc.getCapability('github.cli', {
    force: true,
    probeOptions: { getProvider: async () => { throw Object.assign(new Error('no identity'), { code: 'context_unavailable' }); } },
  });
  assert.equal(noIdentity.state, 'unavailable');
  assert.equal(noIdentity.reason, 'context_unavailable');

  const foreign = await hc.getCapability('github.cli', {
    force: true,
    probeOptions: {
      getProvider: async () => fakeGithubProvider({
        snapshot: { ownerMachineId: 'M0OTHER', nativeGh: { path: '/private/fixture/gh', version: '2.103.3' } },
        resolveNativeGh: async () => ({ path: '/private/fixture/gh', version: '2.103.3' }),
      }),
    },
  });
  assert.equal(foreign.state, 'unavailable');
  assert.equal(foreign.reason, 'account_machine_mismatch');
});

test('every GitHub tool name maps to github.cli, so a failure refreshes the right capability', async () => {
  const hc = freshHostCapabilities();
  for (const name of ['memda_github_accounts', 'memda_github_read', 'memda_github_search', 'github_accounts', 'github_read', 'github_search']) {
    // eslint-disable-next-line no-await-in-loop -- pure registry lookups, sequential keeps failures attributable
    assert.equal(await hc.capabilityForTool(name), 'github.cli', name);
  }

  // And a force-refresh after a real failure re-runs the probe (a work counter, not elapsed time).
  let probes = 0;
  hc.registerCapability({
    id: 'github.cli',
    tools: ['github_read'],
    evidenceClasses: [],
    probe: async () => {
      probes += 1;
      return { state: 'available', reason: '', detail: '', remedy: '', evidence: [], limitations: [] };
    },
  });
  await hc.getCapability('github.cli');
  assert.equal(probes, 1);
  await hc.getCapability('github.cli', { force: true });
  assert.equal(probes, 2, 'a forced refresh (what _refreshHostCapabilityForTool does) re-probes');
});

test('hot path: computeAvailableToolClassesWithCapabilities over the real catalog spawns no probe', async () => {
  const hc = freshHostCapabilities();
  const before = hc.knownCapabilities().filter((c) => c.verdict).length;
  // eslint-disable-next-line global-require
  const { computeAvailableToolClassesWithCapabilities } = require('../coding/completion-audit');
  // eslint-disable-next-line global-require
  const { CODING_TOOLS } = require('../coding-orchestrator.js');
  // The stated property is "spawns no probe", so COUNT child-process calls (a work
  // counter, same shape as the case above) instead of budgeting the run-loop call's CPU time.
  const originalCp = { execFileSync: cp.execFileSync, execFile: cp.execFile, spawn: cp.spawn, exec: cp.exec };
  let spawnCount = 0;
  const spy = (...args) => {
    spawnCount += 1;
    throw new Error(`unexpected child_process call from the run-loop capability path: ${JSON.stringify(args[0] || args)}`);
  };
  cp.execFileSync = spy;
  cp.execFile = spy;
  cp.spawn = spy;
  cp.exec = spy;
  try {
    await computeAvailableToolClassesWithCapabilities(CODING_TOOLS.map((t) => t.name));
  } finally {
    cp.execFileSync = originalCp.execFileSync;
    cp.execFile = originalCp.execFile;
    cp.spawn = originalCp.spawn;
    cp.exec = originalCp.exec;
  }
  const after = hc.knownCapabilities().filter((c) => c.verdict).length;
  assert.equal(spawnCount, 0, 'the run-loop call must not spawn a probe process');
  assert.equal(after, before, 'no capability may become probed as a side effect of the run-loop call');
});
