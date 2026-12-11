// @test-inputs: ../../../**/*.js
// Physical reader of the component root JS envelope: `const root = path.join(S.__dirname, '..')`
// feeds productionJsFilesMatching, which reads the text of every `.js` under packages/ctm/
// except the names the walker skips (node_modules, tests, tests-integration, tests-e2e, docs,
// test-results, playwright-report and dot names), plus the three exact pin reads below. Same
// normalized envelope as the logical entry; deliberately conservative because the canonical
// @test-inputs parser has no exclusion syntax.
'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');



S.describe('harness deployment profile', () => {
  // The probe cache is process-local by design; every case starts from an empty cache so one
  // fixture can never be answered by another case's spawn (the profile's own cache-key contract).
  S.beforeEach(() => require('../../../lib/harness-model-profile')._resetCatalogProbeCache());

  // Fixtures stay version-agnostic: the deployment the Codex profile is prepared from.
  function codexDeployment(overrides = {}) {
    return {
      version: 1, providerId: 'route-a', routeId: 'route-a', wireModelId: 'shared-model',
      identityId: 'vendor/shared-model', factsRevision: 'f'.repeat(64), protocol: 'openai-responses',
      contextTokens: 1048576, inputTokens: null, maxOutputTokens: 65536,
      limitsSource: 'vendor', sourceKey: 'model-facts-provider-api',
      observedAt: '2026-10-13T00:00:00.000Z', inputModalities: ['text'], toolCalling: null,
      reasoningLevels: ['low', 'medium'], ...overrides,
    };
  }

  function codexOptions(artifactRoot, overrides = {}) {
    return { deployment: codexDeployment(), harness: 'codex-cli', cliVersion: S.LATEST_QUALIFIED_CODEX_VERSION,
      adapterVersion: 'ctm-model-profile-v1', artifactRoot, signal: new AbortController().signal, ...overrides };
  }

  // A real file at `binaryPath`, so the probe cache key exercises realpath/stat rather than the
  // empty-path fallback.
  async function fakeBinaryPath(artifactRoot, name = 'codex-bin') {
    const binaryPath = path.join(artifactRoot, name);
    await fsp.writeFile(binaryPath, '#!/bin/sh\n');
    return binaryPath;
  }

  // A runnable stand-in for the installed Codex, for the cases that must exercise the REAL probe.
  async function fakeScript(dir, name, body) {
    const scriptPath = path.join(dir, name);
    await fsp.writeFile(scriptPath, `#!/bin/sh\n${body}\n`, 'utf8');
    await fsp.chmod(scriptPath, 0o755);
    return scriptPath;
  }

  // The installed Codex prints a warning line before the JSON, and CTM must run it in a
  // scratch HOME/CODEX_HOME. This stand-in does both -- and records the HOME it was given on
  // stderr, which is how the test can see the probe's environment (the probe surfaces stdout only).
  const FAKE_CODEX_BINARY = [
    'if [ "$1" = "--version" ]; then',
    '  echo "codex-cli 0.199.0"',
    '  exit 0',
    'fi',
    'catalog=""',
    'for arg in "$@"; do',
    '  case "$arg" in',
    '    model_catalog_json=*) catalog="${arg#model_catalog_json=}" ;;',
    '  esac',
    'done',
    'catalog="${catalog#\\"}"',
    'catalog="${catalog%\\"}"',
    'exec 2>"$(dirname "$0")/probe-stderr.txt"',
    'echo "HOME=$HOME" >&2',
    'echo "failed to clean up stale arg0 temp dirs"',
    'exec cat "$catalog"',
  ].join('\n');

  // The entry CTM actually wrote, as the installed Codex reads it back.
  async function readWrittenEntry(catalogPath, wireModelId) {
    const written = JSON.parse(await fsp.readFile(catalogPath, 'utf8'));
    return written.models.find((model) => model.slug === wireModelId);
  }

  // `extra` are the additive-optional keys a Codex build prints; `mutate` perturbs exactly one
  // required key.
  function echoProbe({ extra = {}, mutate = null } = {}) {
    return async ({ catalogPath, wireModelId }) => {
      const entry = { ...await readWrittenEntry(catalogPath, wireModelId), ...extra };
      return { entry: mutate ? mutate(entry) : entry };
    };
  }

  function extraKeys(count) {
    const extra = {};
    for (let index = 0; index < count; index += 1) extra[`codex_optional_${index}`] = index;
    return extra;
  }

  S.it('writes a stable secret-free content-addressed Codex catalog and refuses unknown context', async (t) => {
    const { prepareHarnessModelProfile } = require('../../../lib/harness-model-profile');
    const artifactRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-model-profile-'));
    t.after(() => fsp.rm(artifactRoot, { recursive: true, force: true }));
    const deployment = codexDeployment();
    const options = { ...codexOptions(artifactRoot), deployment, probeCatalog: echoProbe() };
    const first = await prepareHarnessModelProfile(options);
    const second = await prepareHarnessModelProfile(options);
    assert.equal(first.catalogPath, second.catalogPath);
    assert.equal(first.fingerprint, second.fingerprint);
    const refreshed = await prepareHarnessModelProfile({ ...options, deployment: { ...deployment, observedAt: '2026-10-14T00:00:00.000Z' } });
    assert.equal(refreshed.catalogPath, first.catalogPath, 'timestamp-only refresh retains the immutable catalog');
    assert.equal(refreshed.fingerprint, first.fingerprint, 'timestamp-only refresh retains profile identity');
    assert.equal(refreshed.deployment.observedAt, '2026-10-14T00:00:00.000Z', 'the refreshed observation time remains provenance');
    const contextChanged = await prepareHarnessModelProfile({
      ...options,
      deployment: { ...deployment, contextTokens: deployment.contextTokens + 1024, factsRevision: 'e'.repeat(64) },
    });
    assert.notEqual(contextChanged.fingerprint, first.fingerprint, 'a context change creates a new profile identity');
    assert.notEqual(contextChanged.catalogPath, first.catalogPath, 'a context change creates a new catalog');
    assert.equal(first.harness, 'codex-cli');
    assert.equal(first.cliVersion, S.LATEST_QUALIFIED_CODEX_VERSION);
    assert.equal(first.adapterVersion, 'ctm-model-profile-v1');
    assert.equal(first.deployment.factsRevision, deployment.factsRevision);
    assert.equal(first.effectiveContext, 996147);
    assert.equal(first.autoCompactThreshold, 943718);
    assert.equal(first.compactionHash, null);
    assert.equal(first.compactionHashStatus, 'known-absent-with-native-schema-receipt');
    assert.equal(first.compactionHashSchemaReceipt, S.CODEX_COMPACTION_SCHEMA_RECEIPT);
    // The receipt names the MEASUREMENT (the probe echoed this catalog), not a version list.
    assert.equal(first.evidenceReceipt, `codex-cli:${S.LATEST_QUALIFIED_CODEX_VERSION}:catalog-probe-echo`);
    const artifact = await fsp.readFile(first.catalogPath, 'utf8');
    assert.equal(first.catalogSha256, require('node:crypto').createHash('sha256').update(artifact).digest('hex'));
    assert.equal(first.catalogProbe.entryKeys, Object.keys(JSON.parse(artifact).models[0]).length);
    assert.equal(Object.hasOwn(JSON.parse(artifact).models[0], 'comp_hash'), false,
      'the profile records known absence only because this immutable artifact omits comp_hash under the pinned nullable schema');
    assert.ok(Buffer.byteLength(artifact) <= 1024 * 1024);
    assert.doesNotMatch(artifact, /(?:sk-[A-Za-z0-9]{16,}|Bearer [A-Za-z0-9._-]{16,}|api[_-]?key\s*[:=])/i);
    assert.equal(JSON.parse(artifact).models[0].context_window, 1048576);
    assert.equal(JSON.parse(artifact).models[0].apply_patch_tool_type, 'freeform', 'Codex harness tool registration remains available with unknown provider toolCalling');
    assert.equal(deployment.toolCalling, null, 'tool registration does not fabricate provider capability facts');
    await assert.rejects(() => prepareHarnessModelProfile({
      ...options,
      deployment: { ...deployment, protocol: 'anthropic-messages', factsRevision: 'e'.repeat(64) },
    }), (error) => error && error.code === 'harness_transport_unsupported');
    await assert.rejects(() => prepareHarnessModelProfile({ ...options, deployment: { ...deployment, contextTokens: null } }), /context is unknown/);
  });

  // The installed Codex prints 38 keys for CTM's entry, only six of them CTM's.
  // The profile resolves and records what was measured -- the binary, the version, the entry shape.
  S.it('a 38-key catalog echo from the installed Codex resolves and records the probe receipt', async (t) => {
    const { prepareHarnessModelProfile } = require('../../../lib/harness-model-profile');
    const artifactRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-model-profile-a-'));
    t.after(() => fsp.rm(artifactRoot, { recursive: true, force: true }));
    const binaryPath = await fakeBinaryPath(artifactRoot);
    let seen = null;
    const probeCatalog = async (input) => {
      seen = input;
      const written = await readWrittenEntry(input.catalogPath, input.wireModelId);
      const entry = { ...written, ...extraKeys(38 - Object.keys(written).length) };
      assert.equal(Object.keys(entry).length, 38, 'the fixture entry is the measured 38-key shape');
      return { entry };
    };
    const profile = await prepareHarnessModelProfile({ ...codexOptions(artifactRoot, { binaryPath }), probeCatalog });
    assert.equal(profile.catalogProbe.binaryPath, binaryPath);
    assert.equal(profile.catalogProbe.cliVersion, S.LATEST_QUALIFIED_CODEX_VERSION);
    assert.equal(profile.catalogProbe.entryKeys, 38, 'the profile records how many keys the binary printed');
    assert.deepEqual(profile.catalogProbe.checkedKeys,
      ['context_window', 'max_context_window', 'supported_reasoning_levels', 'default_reasoning_level', 'visibility', 'comp_hash']);
    assert.equal(profile.catalogProbe.checkedKeys.length, 6);
    assert.match(profile.catalogProbe.at, /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
    assert.equal(profile.evidenceReceipt, `codex-cli:${S.LATEST_QUALIFIED_CODEX_VERSION}:catalog-probe-echo`);
    assert.equal(seen.wireModelId, 'shared-model', 'the probe is asked for the deployment wire model');
    assert.equal(seen.binaryPath, binaryPath);
    assert.equal(seen.timeoutMs, 10000, 'the probe deadline is bounded when the caller names none');
    assert.equal(seen.catalogPath, profile.catalogPath, 'the probe reads the artifact CTM just wrote');
  });

  // Every required key is load-bearing, and the FIRST differing one is named with
  // both values; additive-optional keys are ignored.
  S.it('each required key fails closed naming itself, and ten extra keys still resolve', async (t) => {
    const { prepareHarnessModelProfile } = require('../../../lib/harness-model-profile');
    const artifactRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-model-profile-b-'));
    t.after(() => fsp.rm(artifactRoot, { recursive: true, force: true }));
    const binaryPath = await fakeBinaryPath(artifactRoot);
    const cases = [
      ['context_window', (entry) => ({ ...entry, context_window: entry.context_window + 1 })],
      ['max_context_window', (entry) => ({ ...entry, max_context_window: entry.max_context_window - 1 })],
      ['supported_reasoning_levels', (entry) => ({ ...entry, supported_reasoning_levels: [...entry.supported_reasoning_levels].reverse() })],
      ['default_reasoning_level', (entry) => ({ ...entry, default_reasoning_level: 'xhigh' })],
      ['visibility', (entry) => ({ ...entry, visibility: 'hidden' })],
      ['comp_hash', (entry) => ({ ...entry, comp_hash: 'a1b2c3d4' })],
    ];
    for (const [key, mutate] of cases) {
      // One catalog identity per perturbation: the probe cache is keyed by the catalog bytes, so
      // without this the first case's entry would answer every later case.
      require('../../../lib/harness-model-profile')._resetCatalogProbeCache();
      await assert.rejects(
        () => prepareHarnessModelProfile({ ...codexOptions(artifactRoot, { binaryPath }), probeCatalog: echoProbe({ mutate }) }),
        (error) => {
          assert.equal(error.code, 'harness_catalog_probe_failed', `${key}: the profile fails closed`);
          assert.match(error.message, new RegExp(`^catalog probe mismatch ${key}: wrote .* read `), `${key}: the first differing key is named`);
          return true;
        });
    }
    require('../../../lib/harness-model-profile')._resetCatalogProbeCache();
    const tolerated = await prepareHarnessModelProfile({
      ...codexOptions(artifactRoot, { binaryPath }), probeCatalog: echoProbe({ extra: extraKeys(10) }),
    });
    const writtenKeys = Object.keys((await readWrittenEntry(tolerated.catalogPath, 'shared-model'))).length;
    assert.equal(tolerated.catalogProbe.entryKeys, writtenKeys + 10, 'additive-optional keys neither resolve nor disqualify on their own');
  });

  // A probe that cannot run (or prints nothing usable) is its own refusal code, never a
  // partially trusted profile and never a silent fallback to another binary.
  S.it('an unusable probe fails closed as harness_catalog_probe_unavailable', async (t) => {
    const { prepareHarnessModelProfile, _probeCatalog } = require('../../../lib/harness-model-profile');
    const artifactRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-model-profile-c-'));
    t.after(() => fsp.rm(artifactRoot, { recursive: true, force: true }));
    const binaryPath = await fakeBinaryPath(artifactRoot);
    const cases = [
      ['a spawn error', async () => { throw Object.assign(new Error('spawn /nope/codex ENOENT'), { code: 'ENOENT' }); }, /spawn \/nope\/codex ENOENT/],
      ['an already-coded probe failure', async () => { throw Object.assign(new Error('codex debug models failed to run: EACCES'), { code: 'harness_catalog_probe_unavailable' }); }, /EACCES/],
      ['a probe that returns nothing', async () => undefined, /listed no entry for shared-model/],
      ['a probe that lists no matching entry', async () => ({ entry: null }), /listed no entry for shared-model/],
    ];
    for (const [label, probeCatalog, message] of cases) {
      await assert.rejects(() => prepareHarnessModelProfile({
        ...codexOptions(artifactRoot, { binaryPath, probeTimeoutMs: 1234 }), probeCatalog,
      }), (error) => {
        assert.equal(error.code, 'harness_catalog_probe_unavailable', `${label}: fails closed`);
        assert.match(error.message, message, label);
        return true;
      });
    }
    // The real probe's own failure modes, against binaries that really run badly.
    const unusable = [
      // The scripts that answer get a load-tolerant timeout (a loaded gate host has taken >300 ms to
      // fork `sh`); only the binary that never answers is measured against a short one.
      // The never-answering script uses `exec` so `/bin/sh` REPLACES itself with `sleep`: without it,
      // the interpreter forks `sleep` as a grandchild, the probe's SIGTERM on timeout reaps only the
      // interpreter, and the orphaned `sleep` keeps the test's process group alive after the runner
      // exits -- which the deflake snapshot check reads as a live descendant and refuses (Live).
      ['an empty binary path', '', 'codex debug models binary path unknown', 10_000],
      ['stdout with no JSON object', await fakeScript(artifactRoot, 'codex-nonsense', 'echo "failed to clean up stale arg0 temp dirs"\necho not-json'), 'codex debug models printed no JSON catalog', 10_000],
      ['a catalog listing another slug', await fakeScript(artifactRoot, 'codex-other', 'echo \'{"models":[{"slug":"other-model"}]}\''), 'codex debug models listed no entry for shared-model', 10_000],
      ['a binary that never answers', await fakeScript(artifactRoot, 'codex-slow', 'exec sleep 30'), 'codex debug models timed out after 300ms', 300],
    ];
    for (const [label, probeBinary, message, timeoutMs] of unusable) {
      await assert.rejects(() => _probeCatalog({
        binaryPath: probeBinary, catalogPath: path.join(artifactRoot, 'missing.json'), artifactRoot,
        wireModelId: 'shared-model', signal: new AbortController().signal, timeoutMs,
      }), (error) => {
        assert.equal(error.code, 'harness_catalog_probe_unavailable', `${label}: fails closed`);
        assert.equal(error.message, message, label);
        return true;
      });
    }
    // The profile never skips the measurement because the session's executable is unknown.
    await assert.rejects(() => prepareHarnessModelProfile(codexOptions(artifactRoot, { binaryPath: '' })),
      (error) => error.code === 'harness_catalog_probe_unavailable');
  });

  // The probe is keyed by the binary AND the catalog bytes, so an unchanged deployment
  // never re-spawns while a changed catalog does.
  S.it('an identical (binary, catalog) pair probes once; a different catalog probes again', async (t) => {
    const { prepareHarnessModelProfile } = require('../../../lib/harness-model-profile');
    const artifactRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-model-profile-d-'));
    t.after(() => fsp.rm(artifactRoot, { recursive: true, force: true }));
    const binaryPath = await fakeBinaryPath(artifactRoot);
    let calls = 0;
    const probeCatalog = async (input) => { calls += 1; return { entry: await readWrittenEntry(input.catalogPath, input.wireModelId) }; };
    const options = () => ({ ...codexOptions(artifactRoot, { binaryPath }), probeCatalog });
    const first = await prepareHarnessModelProfile(options());
    const second = await prepareHarnessModelProfile(options());
    assert.equal(calls, 1, 'the same binary + catalog sha is one spawn');
    assert.equal(first.fingerprint, second.fingerprint);
    assert.equal(first.catalogProbe.entryKeys, second.catalogProbe.entryKeys);
    const changed = await prepareHarnessModelProfile({
      ...options(), deployment: codexDeployment({ contextTokens: 1048576 + 1024, factsRevision: 'e'.repeat(64) }),
    });
    assert.equal(calls, 2, 'a different catalog sha is a new spawn');
    assert.notEqual(changed.fingerprint, first.fingerprint);
  });

  // The cache plus the in-flight map must collapse a burst of
  // concurrent preparers of the SAME profile onto one spawn, and every caller must agree.
  S.it('fifty concurrent preparers of one profile spawn the probe exactly once', async (t) => {
    const { prepareHarnessModelProfile } = require('../../../lib/harness-model-profile');
    const artifactRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-model-profile-t3-'));
    t.after(() => fsp.rm(artifactRoot, { recursive: true, force: true }));
    const binaryPath = await fakeBinaryPath(artifactRoot);
    let calls = 0;
    let releaseProbe;
    let sawProbe;
    // Two gates, no sleeps: the burst is synchronized by arrival count, and the single spawn is HELD
    // open -- while it is pending there is no cache entry, so any caller that did not join the
    // in-flight promise would have to spawn again, which is exactly what `calls` counts.
    const held = new Promise((resolve) => { releaseProbe = resolve; });
    const firstProbe = new Promise((resolve) => { sawProbe = resolve; });
    const probeCatalog = async (input) => {
      calls += 1;
      sawProbe();
      await held;
      return { entry: await readWrittenEntry(input.catalogPath, input.wireModelId) };
    };
    // All fifty callers are inside the profile path before any of them proceeds (the fiftieth arrival
    // opens the gate), so the burst really is concurrent rather than accidentally serialized.
    let inside = 0;
    let openGate;
    const gate = new Promise((resolve) => { openGate = resolve; });
    const probeVersion = async () => {
      inside += 1;
      if (inside === 50) openGate();
      await gate;
      return '0.199.0';
    };
    const options = { ...codexOptions(artifactRoot, { binaryPath }), cliVersion: '', probeVersion, probeCatalog };
    const pending = Array.from({ length: 50 }, () => prepareHarnessModelProfile(options));
    const all = Promise.all(pending);
    await firstProbe;
    // A causal barrier, not a delay: drain the loop so the other forty-nine reach the in-flight
    // lookup (still pending) before the snapshot is taken.
    for (let turn = 0; turn < 16; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(inside, 50, 'all fifty callers overlapped');
    assert.equal(calls, 1, '50 concurrent preparers share one probe');
    releaseProbe();
    const profiles = await all;
    assert.equal(calls, 1, 'and no caller spawns a second probe after the first resolves');
    assert.equal(new Set(profiles.map((profile) => profile.fingerprint)).size, 1, 'every caller sees the same profile identity');
    assert.equal(new Set(profiles.map((profile) => profile.catalogPath)).size, 1);
    assert.ok(profiles.every((profile) => profile.catalogProbe.entryKeys > 0 && profile.evidenceReceipt.endsWith(':catalog-probe-echo')));
  });

  // The catalog contract is measured, so the qualified table no longer decides
  // it -- a version the table has never seen resolves when the installed Codex really echoes the
  // catalog, and the probe (not a version literal) is what refuses an unusable binary.
  S.it('measures the catalog instead of gating on the table: a below-floor version resolves on a real echo', async (t) => {
    const { prepareHarnessModelProfile } = require('../../../lib/harness-model-profile');
    const artifactRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-model-profile-versions-'));
    t.after(() => fsp.rm(artifactRoot, { recursive: true, force: true }));
    const binaryPath = await fakeBinaryPath(artifactRoot);
    for (const cliVersion of [S.CODEX_QUALIFIED_FLOOR, S.LATEST_QUALIFIED_CODEX_VERSION, '0.161.0', '0.199.0']) {
      const profile = await prepareHarnessModelProfile({ ...codexOptions(artifactRoot, { binaryPath }), cliVersion, probeCatalog: echoProbe() });
      assert.equal(profile.cliVersion, cliVersion, `${cliVersion} resolves to a profile when the catalog is echoed`);
      assert.equal(profile.evidenceReceipt, `codex-cli:${cliVersion}:catalog-probe-echo`);
      assert.equal(profile.compactionHashSchemaReceipt, S.CODEX_COMPACTION_SCHEMA_RECEIPT);
    }
    // cliVersion is still REQUIRED provenance: the measured profile always names the binary it probed.
    await assert.rejects(() => prepareHarnessModelProfile({
      ...codexOptions(artifactRoot, { binaryPath }), cliVersion: '', probeVersion: async () => '',
    }), (error) => error.code === 'harness_version_unknown');
  });

  // The REAL probe end to end: a fake Codex prints the warning line before the catalog it was
  // handed, and records the HOME it ran under. Proves the parser skips line 0 and that the probe
  // never runs with the server's own HOME/CODEX_HOME.
  S.it('runs the real probe against a fake codex binary: skips the warning line and uses a scratch HOME', async (t) => {
    const { prepareHarnessModelProfile } = require('../../../lib/harness-model-profile');
    const artifactRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-model-profile-real-'));
    const binaryDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-fake-codex-'));
    t.after(() => Promise.all([
      fsp.rm(artifactRoot, { recursive: true, force: true }),
      fsp.rm(binaryDir, { recursive: true, force: true }),
    ]));
    const binaryPath = await fakeScript(binaryDir, 'codex', FAKE_CODEX_BINARY);
    const profile = await prepareHarnessModelProfile({ ...codexOptions(artifactRoot, { binaryPath }), cliVersion: '0.199.0' });
    assert.equal(profile.evidenceReceipt, 'codex-cli:0.199.0:catalog-probe-echo');
    assert.equal(profile.catalogProbe.binaryPath, binaryPath);
    assert.equal(profile.catalogProbe.cliVersion, '0.199.0');
    const written = await readWrittenEntry(profile.catalogPath, 'shared-model');
    assert.equal(profile.catalogProbe.entryKeys, Object.keys(written).length,
      'the warning line did not stop the parser from reading the JSON behind it');
    assert.equal(profile.catalogProbe.checkedKeys.length, 6);
    const scratchHome = path.join(artifactRoot, 'probe-home');
    assert.equal((await fsp.stat(scratchHome)).isDirectory(), true, 'the probe home exists under the artifact root');
    const seenHome = (await fsp.readFile(path.join(binaryDir, 'probe-stderr.txt'), 'utf8')).trim();
    assert.equal(seenHome, `HOME=${scratchHome}`, 'the binary ran with the scratch HOME, not the server suite HOME');
    assert.notEqual(seenHome, `HOME=${process.env.HOME}`);
    assert.notEqual(scratchHome, process.env.CODEX_HOME, 'the probe never inherits the server CODEX_HOME');
  });

  S.it('projects explicit context for a custom Claude model without borrowing Codex thresholds', async () => {
    const { prepareHarnessModelProfile } = require('../../../lib/harness-model-profile');
    const deployment = {
      version: 1, providerId: 'route-z', routeId: 'route-z', wireModelId: 'deepseek-v4p1-flash',
      identityId: 'deepseek-v4p1-flash', factsRevision: '9'.repeat(64), protocol: 'anthropic-messages',
      contextTokens: 200000, inputTokens: null, maxOutputTokens: null, limitsSource: 'endpoint',
      sourceKey: 'deployment-endpoint', observedAt: '2026-10-13T00:00:00.000Z',
      inputModalities: ['text'], toolCalling: null, reasoningLevels: [],
    };
    const profile = await prepareHarnessModelProfile({
      deployment, harness: 'claude-code', cliVersion: '2.0.0', adapterVersion: 'ctm-model-profile-v1',
      artifactRoot: os.tmpdir(), signal: new AbortController().signal,
    });
    assert.equal(profile.effectiveContext, 200000);
    assert.equal(profile.autoCompactThreshold, null);
    assert.deepEqual(profile.contextEnv, { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '200000' });
  });
});

S.describe('native agent model launch args', () => {
  S.it('maps native coding CLIs to the provider they actually bill through', () => {
    assert.equal(S.nativeProviderForAgent('codex'), 'openai');
    assert.equal(S.nativeProviderForAgent('claude'), 'anthropic');
    assert.equal(S.nativeProviderForAgent('gemini'), 'google');
    assert.equal(S.nativeProviderForAgent('opencode'), '');
    assert.equal(S.nativeProviderForAgent('memda'), '');
  });

  S.it('injects the OpenAI CTM default into Codex before resume args', () => {
    const selected = S.selectNativeAgentLaunchModel({
      agentType: 'codex',
      defaultSelection: { model_id: 'gpt-5.3-codex', model_provider: 'openai' },
    });
    assert.deepEqual(selected, {
      model_id: 'gpt-5.3-codex',
      model_provider: 'openai',
      source: 'default',
    });

    const injected = S.injectNativeAgentModelArgs({
      agentType: 'codex',
      args: ['resume', 'thread-1'],
      modelId: selected.model_id,
    });
    assert.equal(injected.injected, true);
    assert.deepEqual(injected.args, ['-m', 'gpt-5.3-codex', 'resume', 'thread-1']);
    assert.deepEqual(S.extractResumeTarget('codex', injected.args), {
      index: 2,
      valueIndex: 3,
      sessionId: 'thread-1',
    });
  });

  S.it('does not inject an OpenAI default into Claude', () => {
    assert.equal(S.selectNativeAgentLaunchModel({
      agentType: 'claude',
      defaultSelection: { model_id: 'gpt-5.3-codex', model_provider: 'openai' },
    }), null);
  });

  S.it('refuses stale cross-provider default model/provider pairs', () => {
    assert.equal(S.selectNativeAgentLaunchModel({
      agentType: 'claude',
      defaultSelection: { model_id: 'gpt-5.3-codex', model_provider: 'anthropic' },
    }), null);
    assert.equal(S.selectNativeAgentLaunchModel({
      agentType: 'codex',
      defaultSelection: { model_id: 'claude-opus-4-7', model_provider: 'openai' },
    }), null);
  });

  S.it('injects Anthropic defaults into Claude resume commands', () => {
    const selected = S.selectNativeAgentLaunchModel({
      agentType: 'claude-code',
      defaultSelection: { model_id: 'claude-opus-4-7', model_provider: 'anthropic' },
    });
    const injected = S.injectNativeAgentModelArgs({
      agentType: 'claude',
      args: ['--resume', 'claude-thread'],
      modelId: selected.model_id,
    });
    assert.deepEqual(injected.args, ['--model', 'claude-opus-4-7', '--resume', 'claude-thread']);
    assert.deepEqual(S.extractResumeTarget('claude', injected.args), {
      index: 2,
      valueIndex: 3,
      sessionId: 'claude-thread',
    });
  });

  S.it('injects Google defaults into Gemini resume commands', () => {
    const selected = S.selectNativeAgentLaunchModel({
      agentType: 'gemini',
      defaultSelection: { model_id: 'gemini-2.5-pro', model_provider: 'google' },
    });
    const injected = S.injectNativeAgentModelArgs({
      agentType: 'gemini',
      args: ['--session', 'gemini-thread'],
      modelId: selected.model_id,
    });
    assert.deepEqual(injected.args, ['--model', 'gemini-2.5-pro', '--session', 'gemini-thread']);
    assert.deepEqual(S.extractResumeTarget('gemini', injected.args), {
      index: 2,
      valueIndex: 3,
      sessionId: 'gemini-thread',
    });
  });

  S.it('OpenCode follows the Claude/Codex rule: no pick -> no --model (CTM invents no default)', () => {
    assert.equal(S.selectNativeAgentLaunchModel({
      agentType: 'opencode',
      defaultSelection: { model_id: 'gpt-5.3-codex', model_provider: 'openai' },
      env: { CTM_OPENCODE_DEFAULT_MODEL: 'openrouter/z-ai/glm-5.2', OPENCODE_DEFAULT_MODEL: 'zai/glm-5.2' },
    }), null, 'neither a Memda default nor a retired env override picks an OpenCode model');
  });

  S.it('an explicit OpenCode pick is a provider/model launch arg', () => {
    const selected = S.selectNativeAgentLaunchModel({ agentType: 'opencode', explicitModelId: 'zai-coding-plan/glm-5.3' });
    assert.deepEqual(selected, { model_id: 'zai-coding-plan/glm-5.3', model_provider: 'zai-coding-plan', source: 'explicit' });
    const injected = S.injectNativeAgentModelArgs({ agentType: 'opencode', args: [], modelId: selected.model_id });
    assert.equal(injected.injected, true);
    assert.deepEqual(injected.args, ['--model', 'zai-coding-plan/glm-5.3']);
  });

  S.it('preserves explicit model args and Codex config model overrides', () => {
    assert.equal(S.hasExplicitNativeModelArg(['--model', 'gpt-5.5']), true);
    assert.equal(S.hasExplicitNativeModelArg(['-m', 'gpt-5.5']), true);
    assert.equal(S.hasExplicitNativeModelArg(['--model=gpt-5.5']), true);
    assert.equal(S.hasExplicitNativeModelArg(['-c', 'model="gpt-5.5"']), true);
    assert.equal(S.hasExplicitNativeModelArg(['--config', 'mcp_servers.foo.enabled=false']), false);

    const injected = S.injectNativeAgentModelArgs({
      agentType: 'codex',
      args: ['--model', 'gpt-5.5', 'resume', 'thread-1'],
      modelId: 'gpt-5.3-codex',
    });
    assert.equal(injected.injected, false);
    assert.equal(injected.reason, 'explicit-model-arg');
    assert.deepEqual(injected.args, ['--model', 'gpt-5.5', 'resume', 'thread-1']);

    const openCodeInjected = S.injectNativeAgentModelArgs({
      agentType: 'opencode',
      args: ['-m', 'zai/glm-5.2'],
      modelId: 'openrouter/z-ai/glm-5.2',
    });
    assert.equal(openCodeInjected.injected, false);
    assert.equal(openCodeInjected.reason, 'explicit-model-arg');
    assert.deepEqual(openCodeInjected.args, ['-m', 'zai/glm-5.2']);
  });

  S.it('uses explicit compatible model selections even when the global default is for another provider', () => {
    const selected = S.selectNativeAgentLaunchModel({
      agentType: 'codex',
      explicitModelId: 'gpt-5.3-codex',
      explicitModelProvider: '',
      defaultSelection: { model_id: 'claude-opus-4-7', model_provider: 'anthropic' },
    });
    assert.deepEqual(selected, {
      model_id: 'gpt-5.3-codex',
      model_provider: 'openai',
      source: 'explicit',
    });
  });

  S.it('rejects explicit model/provider combinations that do not match the native CLI', () => {
    assert.equal(S.selectNativeAgentLaunchModel({
      agentType: 'codex',
      explicitModelId: 'claude-opus-4-7',
      explicitModelProvider: 'anthropic',
      defaultSelection: { model_id: 'gpt-5.3-codex', model_provider: 'openai' },
    }), null);
  });
});

// ---------------------------------------------------------------------------------------------
// One-shot launch model override of the lead-model switch.
// Added here, not as a new file: tests/ is at its file-count ceiling.
// ---------------------------------------------------------------------------------------------
S.describe('lead-model switch: one-shot launch model override', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  // Every Claude LEAD spawn carries `--add-dir <dataDir>/worker-reports` (a worker / Codex never
  // does). Shared, lazily-resolved helper so the expected dir follows the harness's pinned CTM_DATA_DIR.
  const { leadReportsAddDir } = require('../parts/01-run-lead');
  const { applyLaunchModelOverride, applyLaunchEffortOverride } = require('../../../lib/launch-model-override');
  const providerProcess = require('../../../lib/session-create/provider-process');
  const root = path.join(S.__dirname, '..');
  // Ported from the unplaced split-vs-edit hunk (added to the monolith at the
  // same spot): the split entry carries these three, so the fragment spells its own part-relative
  // requires and reads the component root through S.__dirname.
  const SERVER_ENTRY = path.join(root, 'server.js');
  const { readLogicalSource } = require('../../helpers/source-slice');
  // The census reads the pre-split program server.js stands for, never its emitted
  // fragments too, or every server/parts/* site would be attributed twice.
  const CTM_DIR = require('../../../../../tools/lib-repo-layout').projectDirs().ctm;
  const LOGICAL_ENTRIES = new Map([[SERVER_ENTRY, `${CTM_DIR}/server.js`], [path.join(root, 'db.js'), `${CTM_DIR}/db.js`],
    [path.join(root, 'lib', 'session-create', 'provider-process.js'), path.join(root, 'lib', 'session-create', 'provider-process.js')],
    [path.join(root, 'lib', 'session-create', 'delegate-worker.js'), path.join(root, 'lib', 'session-create', 'delegate-worker.js')]]);
  const SPLIT_EMITTED = new Set([...LOGICAL_ENTRIES.keys()].flatMap((entry) => require('../../../lib/split-logical-source').splitSourceFiles(entry)).map((abs) => path.resolve(abs)));

  // Walks the production tree (`packages/ctm/`) for `.js` files, skipping the test trees,
  // the documentation and tooling output, and returns the sorted repo-relative paths whose text
  // matches `regex`. Shared by the source-pin tests below so both walk exactly the same files.
  const productionJsFilesMatching = (regex) => {
    const users = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === 'tests' || entry.name === 'tests-integration' || entry.name === 'tests-e2e' || entry.name === 'docs' || entry.name === 'test-results' || entry.name === 'playwright-report' || entry.name.startsWith('.')) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.js') && !SPLIT_EMITTED.has(path.resolve(full)) && regex.test(LOGICAL_ENTRIES.has(path.resolve(full)) ? readLogicalSource(LOGICAL_ENTRIES.get(path.resolve(full))) : fs.readFileSync(full, 'utf8'))) users.push(path.relative(root, full));
      }
    };
    walk(root);
    return users.sort();
  };

  S.it('Claude: appends --model once, never mutates the input argv, and replaces any existing model flag', () => {
    const base = ['--resume', 'abc', '--settings', '{}'];
    const out = applyLaunchModelOverride({ agentType: 'claude', args: base, model: 'claude-sonnet-5-2' });
    assert.deepEqual(out, { args: ['--resume', 'abc', '--settings', '{}', '--model', 'claude-sonnet-5-2'], applied: true, reason: '' });
    assert.deepEqual(base, ['--resume', 'abc', '--settings', '{}'], 'the stored argv is untouched');
    assert.equal(out.args.filter((a) => a === '--model').length, 1);
    assert.deepEqual(
      applyLaunchModelOverride({ agentType: 'claude', args: ['--model', 'opus', '--resume', 'abc'], model: 'sonnet' }).args,
      ['--resume', 'abc', '--model', 'sonnet'],
    );
    assert.deepEqual(
      applyLaunchModelOverride({ agentType: 'claude', args: ['--model=opus', '--resume', 'abc'], model: 'sonnet' }).args,
      ['--resume', 'abc', '--model', 'sonnet'],
    );
  });

  S.it('Codex: -m is inserted as a GLOBAL flag before the resume subcommand, after the -c overrides', () => {
    const base = ['-c', 'mcp_servers.x.enabled=false', '--cd', '/work', 'resume', 'thread-1'];
    const out = applyLaunchModelOverride({ agentType: 'codex', args: base, model: 'gpt-5.6-terra' });
    assert.deepEqual(out.args, ['-c', 'mcp_servers.x.enabled=false', '--cd', '/work', '-m', 'gpt-5.6-terra', 'resume', 'thread-1']);
    assert.equal(out.applied, true);
    assert.deepEqual(base, ['-c', 'mcp_servers.x.enabled=false', '--cd', '/work', 'resume', 'thread-1']);
    assert.deepEqual(
      applyLaunchModelOverride({ agentType: 'codex', args: ['resume', 't'], model: 'gpt-5.6-terra' }).args,
      ['-m', 'gpt-5.6-terra', 'resume', 't'],
    );
    assert.deepEqual(
      applyLaunchModelOverride({ agentType: 'codex', args: ['-m', 'gpt-5.6-sol', 'resume', 't'], model: 'gpt-5.6-terra' }).args,
      ['-m', 'gpt-5.6-terra', 'resume', 't'],
      'an existing -m is replaced, not duplicated',
    );
  });

  S.it('refuses to apply when it cannot do so correctly: no model, a flag-shaped model, no resume subcommand, another agent', () => {
    const args = ['resume', 't'];
    assert.deepEqual(applyLaunchModelOverride({ agentType: 'codex', args, model: undefined }), { args, applied: false, reason: 'none' });
    assert.deepEqual(applyLaunchModelOverride({ agentType: 'codex', args, model: '' }), { args, applied: false, reason: 'none' });
    assert.equal(applyLaunchModelOverride({ agentType: 'claude', args, model: '--dangerously-skip-permissions' }).reason, 'invalid_model');
    assert.equal(applyLaunchModelOverride({ agentType: 'claude', args, model: 'a b' }).reason, 'invalid_model');
    assert.equal(applyLaunchModelOverride({ agentType: 'claude', args, model: 42 }).reason, 'invalid_model');
    assert.equal(applyLaunchModelOverride({ agentType: 'codex', args: ['exec', 'x'], model: 'gpt-5.6-terra' }).reason, 'no_resume_subcommand');
    // OpenCode became a supported launch-override agent; its grammar is asserted in tests/opencode-launch-model.test.js. Gemini is still unsupported.
    assert.equal(applyLaunchModelOverride({ agentType: 'gemini', args, model: 'gemini-3-pro' }).reason, 'unsupported_agent');
    assert.equal(applyLaunchModelOverride({ agentType: 'gemini', args, model: 'gemini-3-pro' }).args, args);
  });

  // Drives the REAL createProviderSession up to the PTY spawn with injected deps; the fake spawn
  // throws, which the function treats as a failed spawn and returns from, so no further server
  // machinery is needed to observe exactly which argv the PTY would get.
  function spawnArgvFor({ msg, args, createAgentType, dbModule }) {
    const spawned = [];
    providerProcess.configure(() => ({
      sessionInputAuthority: {},
      sessionRegistry: new Map(),
      crypto: { randomUUID: () => 'epoch-1' },
      serverConfig: {},
      headlessWorker: { postMessage: () => {} },
      _useSessionHostProcessForPty: () => false,
      _perfTracker: { runSyncProbed: (_name, fn) => fn() },
      _spawnSessionPty: (spawn) => { spawned.push(spawn); throw new Error('spawn observed'); },
      recordSessionDiagnostic: () => {},
      normalizeAgentType: (v) => v,
      _wsSend: () => {},
      dbModule: dbModule || { getSessionLeadEffort: () => null },
    }));
    const state = {
      id: 'tab-1', cmd: createAgentType, args, cwd: '/work', createAgentType, msg,
      preparedLaunchPlan: { generation: 1, cwdIsDirectory: false }, cols: 80, rows: 24, env: {}, ws: null,
    };
    providerProcess.createProviderSession(state);
    return { spawned, state };
  }

  S.it('the override reaches exactly ONE spawn argv; the stored args, the state args and a second restore carry nothing', () => {
    const stored = ['resume', 'thread-1'];
    const first = spawnArgvFor({ msg: { _isRestore: true, _launchModelOverride: 'gpt-5.6-terra' }, args: stored, createAgentType: 'codex' });
    assert.equal(first.spawned.length, 1);
    assert.deepEqual(first.spawned[0].args, ['-m', 'gpt-5.6-terra', 'resume', 'thread-1']);
    assert.deepEqual(first.state.args, ['resume', 'thread-1'], 'the args that become session.args / startup_tasks are untouched');
    assert.deepEqual(stored, ['resume', 'thread-1']);

    // The second restore is a fresh msg built from the restore options: no override, plain argv.
    const second = spawnArgvFor({ msg: { _isRestore: true }, args: stored, createAgentType: 'codex' });
    assert.deepEqual(second.spawned[0].args, ['resume', 'thread-1']);

    const claude = spawnArgvFor({ msg: { _isRestore: true, _launchModelOverride: 'claude-sonnet-5-2' }, args: ['--resume', 'abc'], createAgentType: 'claude' });
    assert.deepEqual(claude.spawned[0].args, [...leadReportsAddDir(), '--resume', 'abc', '--model', 'claude-sonnet-5-2']);

    // Never on a non-restore launch, even if a stray field were present. (The report dir is not
    // restore-gated: every Claude LEAD launch carries it.)
    const fresh = spawnArgvFor({ msg: { _launchModelOverride: 'claude-sonnet-5-2' }, args: ['--session-id', 'x'], createAgentType: 'claude' });
    assert.deepEqual(fresh.spawned[0].args, [...leadReportsAddDir(), '--session-id', 'x']);
  });

  S.it('effort: Claude appends --effort once and replaces any existing --effort / --effort=; Codex puts -c model_reasoning_effort before resume', () => {
    const base = ['--resume', 'abc'];
    assert.deepEqual(applyLaunchEffortOverride(base, 'claude', 'high'), { args: ['--resume', 'abc', '--effort', 'high'], applied: true, reason: '' });
    assert.deepEqual(base, ['--resume', 'abc'], 'input untouched');
    assert.deepEqual(applyLaunchEffortOverride(['--effort', 'low', '--resume', 'abc'], 'claude', 'max').args, ['--resume', 'abc', '--effort', 'max']);
    assert.deepEqual(applyLaunchEffortOverride(['--effort=low', '--resume', 'abc'], 'claude', 'max').args, ['--resume', 'abc', '--effort', 'max']);
    const codex = ['-c', 'mcp_servers.x.enabled=false', 'resume', 't'];
    assert.deepEqual(applyLaunchEffortOverride(codex, 'codex', 'xhigh').args, ['-c', 'mcp_servers.x.enabled=false', '-c', 'model_reasoning_effort=xhigh', 'resume', 't']);
    assert.deepEqual(
      applyLaunchEffortOverride(['-c', 'model_reasoning_effort=low', '--config', 'model_reasoning_effort="high"', '--config=model_reasoning_effort=low', '-c', 'x=1', 'resume', 't'], 'codex', 'medium').args,
      ['-c', 'x=1', '-c', 'model_reasoning_effort=medium', 'resume', 't'],
    );
    // '' = explicit model default: strip only.
    assert.deepEqual(applyLaunchEffortOverride(['--effort', 'low', '--resume', 'a'], 'claude', ''), { args: ['--resume', 'a'], applied: true, reason: '' });
    assert.deepEqual(applyLaunchEffortOverride(['-c', 'model_reasoning_effort=low', 'resume', 't'], 'codex', '').args, ['resume', 't']);
  });

  S.it('effort: refuses a flag-shaped value, a missing resume subcommand, another agent; null/undefined leave argv alone', () => {
    const args = ['resume', 't'];
    for (const bad of ['--x', 'a b', 'HIGH', 'h', 'toolongeffortvalue', '1', 7, {}]) {
      assert.equal(applyLaunchEffortOverride(args, 'codex', bad).reason, 'invalid_effort', String(bad));
      assert.equal(applyLaunchEffortOverride(args, 'codex', bad).applied, false);
    }
    assert.deepEqual(applyLaunchEffortOverride(args, 'codex', null), { args, applied: false, reason: 'none' });
    assert.deepEqual(applyLaunchEffortOverride(args, 'claude', undefined), { args, applied: false, reason: 'none' });
    assert.equal(applyLaunchEffortOverride(['exec', 'x'], 'codex', 'high').reason, 'no_resume_subcommand');
    assert.equal(applyLaunchEffortOverride(args, 'opencode', 'high').reason, 'unsupported_agent');
  });

  S.it('a resume-less Codex launch of only global options takes -m at the end of the option block; a subcommand still refuses', () => {
    // The park relaunch of a never-prompted Codex lead: plain global options, no `resume` subcommand.
    const globals = ['-c', 'projects."/x".trust_level="trusted"', '-c', 'mcp_servers.a.enabled=false'];
    const out = applyLaunchModelOverride({ agentType: 'codex', args: globals, model: 'gpt-5.6-sol' });
    assert.deepEqual(out, { args: [...globals, '-m', 'gpt-5.6-sol'], applied: true, reason: '' });
    assert.deepEqual(globals, ['-c', 'projects."/x".trust_level="trusted"', '-c', 'mcp_servers.a.enabled=false'], 'input untouched');
    // An existing -m is replaced, not duplicated.
    assert.deepEqual(
      applyLaunchModelOverride({ agentType: 'codex', args: ['-c', 'a=b', '-m', 'old'], model: 'gpt-5.6-sol' }).args,
      ['-c', 'a=b', '-m', 'gpt-5.6-sol'],
    );
    // Bare CLI defaults: nothing but the flag.
    assert.deepEqual(applyLaunchModelOverride({ agentType: 'codex', args: [], model: 'gpt-5.6-sol' }), { args: ['-m', 'gpt-5.6-sol'], applied: true, reason: '' });
    // A flag-shaped global (no value consumed) still counts as part of the block.
    assert.deepEqual(
      applyLaunchModelOverride({ agentType: 'codex', args: ['--yolo'], model: 'gpt-5.6-sol' }).args,
      ['--yolo', '-m', 'gpt-5.6-sol'],
    );
    // A subcommand (`exec`) or a positional is NOT a plain interactive launch: refuse as today.
    assert.equal(applyLaunchModelOverride({ agentType: 'codex', args: ['exec', 'x'], model: 'gpt-5.6-terra' }).reason, 'no_resume_subcommand');
    assert.equal(applyLaunchModelOverride({ agentType: 'codex', args: ['-c', 'a=b', 'exec', 'x'], model: 'gpt-5.6-terra' }).reason, 'no_resume_subcommand');
    assert.equal(applyLaunchModelOverride({ agentType: 'codex', args: ['-c', 'a=b', 'exec', 'x'], model: 'gpt-5.6-terra' }).applied, false);
  });

  S.it('a resume-less Codex level lands as -c model_reasoning_effort at the end of the option block; "" still strips only; a subcommand refuses', () => {
    assert.deepEqual(applyLaunchEffortOverride(['-c', 'a=b'], 'codex', 'high'), { args: ['-c', 'a=b', '-c', 'model_reasoning_effort=high'], applied: true, reason: '' });
    // An existing effort config is replaced, not duplicated.
    assert.deepEqual(
      applyLaunchEffortOverride(['-c', 'model_reasoning_effort=low', '-c', 'a=b'], 'codex', 'high').args,
      ['-c', 'a=b', '-c', 'model_reasoning_effort=high'],
    );
    assert.deepEqual(applyLaunchEffortOverride([], 'codex', 'high'), { args: ['-c', 'model_reasoning_effort=high'], applied: true, reason: '' });
    // '' = explicit model default: strip only, unchanged from today.
    assert.deepEqual(applyLaunchEffortOverride(['-c', 'model_reasoning_effort=low'], 'codex', ''), { args: [], applied: true, reason: '' });
    // A subcommand keeps refusing.
    assert.equal(applyLaunchEffortOverride(['exec', 'x'], 'codex', 'high').reason, 'no_resume_subcommand');
    assert.equal(applyLaunchEffortOverride(['-c', 'a=b', 'exec', 'x'], 'codex', 'high').reason, 'no_resume_subcommand');
  });

  S.it('effort persistence: every restore of a session with a stored effort carries the flag; Default carries none; a worker never does', () => {
    const row = (effort) => ({ getSessionLeadEffort: () => (effort ? { effort } : null) });
    const claude = spawnArgvFor({ msg: { _isRestore: true }, args: ['--resume', 'abc'], createAgentType: 'claude', dbModule: row('high') });
    assert.deepEqual(claude.spawned[0].args, [...leadReportsAddDir(), '--resume', 'abc', '--effort', 'high']);
    assert.deepEqual(claude.state.args, ['--resume', 'abc'], 'never written to session.args / startup_tasks');
    const codex = spawnArgvFor({ msg: { _isRestore: true }, args: ['resume', 't'], createAgentType: 'codex', dbModule: row('low') });
    assert.deepEqual(codex.spawned[0].args, ['-c', 'model_reasoning_effort=low', 'resume', 't']);
    // A later plain restore of the same session still carries it (the row is the authority).
    const again = spawnArgvFor({ msg: { _isRestore: true }, args: ['--resume', 'abc'], createAgentType: 'claude', dbModule: row('high') });
    assert.deepEqual(again.spawned[0].args, [...leadReportsAddDir(), '--resume', 'abc', '--effort', 'high']);
    // No row: nothing added. Default request on the relaunch: '' strips even with a stale row.
    assert.deepEqual(spawnArgvFor({ msg: { _isRestore: true }, args: ['--resume', 'abc'], createAgentType: 'claude', dbModule: row(null) }).spawned[0].args, [...leadReportsAddDir(), '--resume', 'abc']);
    assert.deepEqual(spawnArgvFor({ msg: { _isRestore: true, _launchEffortOverride: '' }, args: ['--resume', 'abc'], createAgentType: 'claude', dbModule: row('high') }).spawned[0].args, [...leadReportsAddDir(), '--resume', 'abc']);
    // A request's own value wins over the row, with the model override alongside.
    assert.deepEqual(
      spawnArgvFor({ msg: { _isRestore: true, _launchEffortOverride: 'max', _launchModelOverride: 'sonnet' }, args: ['--resume', 'abc'], createAgentType: 'claude', dbModule: row('low') }).spawned[0].args,
      [...leadReportsAddDir(), '--resume', 'abc', '--model', 'sonnet', '--effort', 'max'],
    );
    // Workers have their own --effort path; a non-restore launch is untouched. (A worker never gets
    // the report dir either.)
    assert.deepEqual(spawnArgvFor({ msg: { _isRestore: true, agentRole: 'worker' }, args: ['--resume', 'abc', '--effort', 'low'], createAgentType: 'claude', dbModule: row('high') }).spawned[0].args, ['--resume', 'abc', '--effort', 'low']);
    assert.deepEqual(spawnArgvFor({ msg: {}, args: ['--session-id', 'x'], createAgentType: 'claude', dbModule: row('high') }).spawned[0].args, [...leadReportsAddDir(), '--session-id', 'x']);
    // A read failure is reported, never fatal: the launch proceeds on the model default.
    assert.deepEqual(spawnArgvFor({ msg: { _isRestore: true }, args: ['--resume', 'abc'], createAgentType: 'claude', dbModule: { getSessionLeadEffort: () => { throw new Error('db down'); } } }).spawned[0].args, [...leadReportsAddDir(), '--resume', 'abc']);
  });

  S.it('queue reader rejects forged, wrong-generation and expired receipts before reading the hidden override', async () => {
    const policy = require('../../../lib/queue-session-policy');
    const sessionId = 'native-model-args-queue-reader';
    let receipt, reads = 0;
    const msg = { get _launchModelOverride() { reads++; return 'claude-opus-5-5'; } };
    const state = { id: sessionId, msg, preparedLaunchPlan: { generation: 7 },
      createAgentType: 'claude', args: [], cmd: 'claude', cwd: '/fixture/queue-reader' };
    await policy.runAutomaticRoot({ sessionId, agent: 'claude' }, async () => {
      receipt = await policy.prepareAttempt({ sessionId, generation: 7, attempt: {} });
      await assert.rejects(policy.prepareLaunch({ ...receipt }, state, {}), { code: 'queue_origin_attempt_stale' });
      await assert.rejects(policy.prepareLaunch(receipt,
        { ...state, preparedLaunchPlan: { generation: 8 } }, {}), { code: 'queue_origin_attempt_stale' });
      await assert.rejects(policy.prepareLaunch(receipt,
        { ...state, id: sessionId + '-other' }, {}), { code: 'queue_origin_attempt_stale' });
      assert.equal(reads, 0, 'untrusted receipt tuples cannot read hidden controls');
      assert.deepEqual(state.args, [], 'refused tuples cannot alter launch argv');
      await policy.prepareLaunch(receipt, state, { isLaunchGenerationCurrent: () => true });
      assert.ok(reads > 0, 'the genuine current receipt reaches the audited reader');
      assert.deepEqual(state.args, ['--model', 'claude-opus-5-5']);
    });
    const readsBeforeExpired = reads;
    await assert.rejects(policy.prepareLaunch(receipt, state, {}), { code: 'queue_origin_attempt_stale' });
    assert.equal(reads, readsBeforeExpired, 'an expired private scope cannot read the override again');
  });

  S.it('source pins: launchModelOverride stays in trusted launch binding and never enters startup tasks or session.args', () => {
    const users = productionJsFilesMatching(/launchModelOverride|_launchModelOverride/);
    // resolve-launch-params is an additional reader: it binds the hidden source-recovery
    // environment capability to the exact restore model/thread before applying auth sanitation.
    // lib/ws/terminal-attach.js is the other, and reads the control NAMES only to REFUSE them at
    // the public WS create ingress (create_internal_control_refused): it never grants, applies or
    // transports execution authority, and mints no launch plan.
    assert.deepEqual(users.sort(), [
      'lib/create/resolve-launch-params.js',
      'lib/launch-model-override.js',
      'lib/lead-model-restore-reconciliation.js',
      'lib/lead-model-switch-runtime.js',
      'lib/lead-model-switch/parts/02-create-lead.js', // the split moved the token (and its deps.restore doc comment) into this part
      // the OpenCode launch controller only forwards the override to the shared restore lambda
      'lib/opencode-launch-model.js',
      // laneLaunchOverrides() shapes a lane's stored model_choice into the
      // deferred-restore opts (launchModelOverride/launchLeadRoute) that server.js threads onward;
      // it never spawns, writes argv, or touches startup tasks / session.args.
      'lib/program/lane-resume-core.js',
      // Private queue-owned validation checks the exact receipt/generation before reading
      // the override; prepareLaunch also pins argv. This is a launch-boundary reader.
      'lib/queue-session-policy.js',
      'lib/session-create/provider-process.js',
      // Two prepareProviderSession steps moved into this plain module (not in the
      // split plan); it only reads the override (source-recovery owner check, pin-backfill guard), never argv/args.
      'lib/session-create/provider-process/parts/01b-prepare-steps.js',
      'lib/ws/terminal-attach.js',
      'server.js',
    ]);
    const provider = require('../../helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(root, 'lib', 'session-create', 'provider-process.js')));
    assert.equal(provider.split('launchOverride.args').length - 1, 1, 'launchOverride.args feeds the PTY spawn and nothing else');
    const server = readLogicalSource(require('node:path').resolve(path.join(root, 'server.js')));
    assert.equal(server.split('_launchModelOverride').length - 1, 1, 'threaded through the deferred-restore handleCreate msg only');
    assert.match(server, /_launchModelOverride: typeof opts\.launchModelOverride === 'string'/);
    assert.match(server, /_launchEffortOverride: typeof opts\.launchEffortOverride === 'string'/);
  });

  // The writer set and the replay
  // set are closed. Each set is computed from the tree above; the literals below are the contract.
  // A new caller must be added here in the same commit (a stale pin fails closed).
  S.it('source pins: exactly these files may write or replay the Claude lead-model pin', () => {
    // (a) Anything that names the store's write/delete API. db.js owns the store; server.js is the
    // only wiring site that passes it to the model runtime (`persistLaunchModelPin`, server.js:5753).
    // A third, insert-only writer `insertSessionLeadModelIfAbsent` exists: it is a
    // db.js mutation action + export and one server.js dep, and the backfill module itself names
    // none of them (it calls the injected `insertPinIfAbsent`), so the file set below is unchanged.
    const writers = productionJsFilesMatching(/\b(setSessionLeadModel|deleteSessionLeadModel|insertSessionLeadModelIfAbsent)\b/);
    assert.deepEqual(writers, [
      'db.js',
      'server.js',
    ]);
    // (b) Anything that writes the table with SQL. The migration only CREATEs, so it is not here.
    const sqlWriters = productionJsFilesMatching(/(INSERT INTO|DELETE FROM|UPDATE)\s+session_lead_model\b/);
    assert.deepEqual(sqlWriters, [
      'lib/lead-model-transition-store.js',
      'lib/storage/session-lead-model-store.js',
    ]);
    // (c) Anything that replays the pin into a spawn argv: the definition, the restore path in
    // createProviderSession, and the INITIAL attach spawn. The split moved apiAttachSession (the only
    // initial-attach replay site) VERBATIM out of server.js into lib/api/session-attach.js, so the
    // closed set moves with it — the pin still fails closed on a new caller anywhere in production.
    const replayers = productionJsFilesMatching(/\bapplyLaunchModelPin\(/);
    assert.deepEqual(replayers, [
      'lib/api/session-attach.js',
      'lib/launch-model-override.js',
      'lib/session-create/provider-process.js',
    ]);
    // Negative proof: the predicate matches a synthetic caller, so seeding an extra caller anywhere
    // in production source joins the set above and fails the deepEqual (the pin fails closed).
    assert.equal(/\b(setSessionLeadModel|deleteSessionLeadModel|insertSessionLeadModelIfAbsent)\b/.test('db.setSessionLeadModel(x)'), true);
    assert.equal(/\b(setSessionLeadModel|deleteSessionLeadModel|insertSessionLeadModelIfAbsent)\b/.test('db.insertSessionLeadModelIfAbsent(x)'), true);
    assert.equal(/\b(setSessionLeadModel|deleteSessionLeadModel|insertSessionLeadModelIfAbsent)\b/.test('db.getSessionLeadModel(x)'), false);
    // server.js has exactly ONE call site: the initial attach spawn. The attached auto-restart is a
    // restore (`_isRestore: true`), so provider-process replays its pin and effort.
    // The initial attach spawn moved VERBATIM to lib/api/session-attach.js, where the call
    // reads as `_deps.applyLaunchModelPin(...)`; strip the seam prefix and count it there.
    const attachModule = fs.readFileSync(path.join(root, 'lib', 'api', 'session-attach.js'), 'utf8')
      .replace(/\b_deps\./g, '');
    assert.equal(attachModule.split('applyLaunchModelPin(').length - 1, 1, 'only the initial attach spawn replays the pin');
  });
});