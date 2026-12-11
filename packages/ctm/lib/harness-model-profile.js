'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { canonicalJson, modelDeploymentHash, validateModelDeployment } = require('@memda/shared/coding-model-deployment');
const { loadBaseInstructions } = require('./codex-worker-model-catalog');
// The ONE profile projection, shared
// with the worker catalog writer. The deployment validate + context check that used to be inline
// here now live in resolveRoutedModelProfile, so a lead and a worker fail closed identically.
const { resolveRoutedModelProfile } = require('./routed-model-profile');
// (egress, -C): this builder constructs a FIXED env, so it must merge the proxy block
// itself. `activeEgressEnv()` returns {} with no active proxy, so the spawned env is byte-identical.
const { activeEgressEnv } = require('@memda/shared/network/egress-proxy');
// The receipt id is one qualified-table constant, never a local literal.
const { CODEX_COMPACTION_SCHEMA_RECEIPT } = require('./codex-harness-qualification');

const ADAPTER_VERSION = 'ctm-model-profile-v1';
const MAX_ARTIFACT_BYTES = 1024 * 1024;

// The callback form on purpose: `packages/ctm/lib/hermetic-agent-child-process-preload.js`
// re-wraps `child_process.execFile` for the test suite, and the wrapper drops
// `util.promisify.custom` -- so `promisify(execFile)` resolves to bare stdout there instead of
// `{ stdout, stderr }`. This returns the same shape as the custom promisify in every environment.
function execFileAsync(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      if (error) reject(error); else resolve({ stdout, stderr });
    });
  });
}

// The catalog contract is MEASURED per launch, never asserted from a version. These are
// the six keys CTM writes and therefore requires the installed Codex to echo back; every other key
// a Codex build prints for the entry is additive-optional and ignored.
const CATALOG_ECHO_KEYS = Object.freeze([
  'context_window', 'max_context_window', 'supported_reasoning_levels', 'default_reasoning_level',
  'visibility', 'comp_hash',
]);
const PROBE_TIMEOUT_MS = 10_000;
// The probe spawns the installed binary once per (binary, catalog) pair. The cache is process
// local and bounded, and the in-flight map makes concurrent callers share one spawn.
const PROBE_CACHE_MAX = 64;
const probeCache = new Map();
const probeInFlight = new Map();

function probeUnavailable(reason) {
  return Object.assign(new Error(`codex debug models ${reason}`), { code: 'harness_catalog_probe_unavailable' });
}

function probeMismatch(key, wrote, read) {
  return Object.assign(
    new Error(`catalog probe mismatch ${key}: wrote ${JSON.stringify(wrote)} read ${JSON.stringify(read)}`),
    { code: 'harness_catalog_probe_failed' });
}

function _checkAbort(signal) {
  if (signal?.aborted) throw Object.assign(new Error('profile preparation cancelled'), { code: 'ABORT_ERR' });
}

async function _probeVersion(binary, signal) {
  _checkAbort(signal);
  const result = await execFileAsync(binary, ['--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true, signal });
  _checkAbort(signal);
  const output = String(result.stdout || result.stderr || '').trim();
  return output.match(/\d+\.\d+\.\d+/)?.[0] || '';
}

function _codexCatalog(deployment, baseInstructions) {
  const reasoning = deployment.reasoningLevels;
  return {
    models: [{
      slug: deployment.wireModelId,
      display_name: deployment.wireModelId,
      description: 'Provider model served by the exact CTM route deployment.',
      supported_reasoning_levels: reasoning.map((effort) => ({ effort, description: effort })),
      default_reasoning_level: reasoning.includes('medium') ? 'medium' : (reasoning[0] || 'low'),
      shell_type: 'unified_exec',
      visibility: 'list',
      supported_in_api: true,
      priority: 1,
      support_verbosity: false,
      supports_reasoning_summary_parameter: false,
      truncation_policy: { mode: 'tokens', limit: 10000 },
      experimental_supported_tools: [],
      // This is a Codex harness transport registration. It does not assert the
      // provider model's native tool-calling quality; the proxy/tool contract
      // owns whether calls are actually supported.
      apply_patch_tool_type: 'freeform',
      supports_search_tool: false,
      input_modalities: deployment.inputModalities,
      context_window: deployment.contextTokens,
      max_context_window: deployment.contextTokens,
      base_instructions: baseInstructions,
    }],
  };
}

async function buildCodexModelsResponse(deployments) {
  if (!Array.isArray(deployments) || deployments.length === 0) return { models: [] };
  const baseInstructions = await loadBaseInstructions();
  const models = deployments.map((deployment) => {
    const facts = validateModelDeployment(deployment, { harness: 'codex-cli' });
    return _codexCatalog(facts, baseInstructions).models[0];
  });
  return { models };
}

async function _writeImmutableCatalog(artifactRoot, content, fingerprint, signal) {
  const bytes = Buffer.byteLength(content);
  if (bytes > MAX_ARTIFACT_BYTES) throw Object.assign(new Error('model catalog exceeds 1 MiB'), { code: 'profile_artifact_too_large' });
  await fs.promises.mkdir(artifactRoot, { recursive: true, mode: 0o700 });
  const finalPath = path.join(artifactRoot, `codex-model-${fingerprint}.json`);
  const tempPath = path.join(artifactRoot, `.codex-model-${fingerprint}-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`);
  let handle;
  try {
    handle = await fs.promises.open(tempPath, 'wx', 0o600);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    try {
      await fs.promises.link(tempPath, finalPath);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existing = await fs.promises.readFile(finalPath);
      if (!existing.equals(Buffer.from(content))) throw Object.assign(new Error('content-addressed artifact collision'), { code: 'profile_artifact_collision' });
    }
    _checkAbort(signal);
    return { path: finalPath, bytes };
  } finally {
    if (handle) await handle.close();
    try { await fs.promises.unlink(tempPath); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

// The installed Codex must echo the six keys CTM wrote, in the order CTM wrote them. The
// FIRST differing key is named with both values (a refusal carries the measured diff, never
// just a version). Extra keys in `entry` are additive-optional and ignored.
function assertCatalogEcho(entry, written) {
  const read = entry && typeof entry === 'object' ? entry : {};
  if (read.context_window !== written.context_window) throw probeMismatch('context_window', written.context_window, read.context_window);
  if (read.max_context_window !== written.max_context_window) throw probeMismatch('max_context_window', written.max_context_window, read.max_context_window);
  const wroteEfforts = (written.supported_reasoning_levels || []).map((level) => level?.effort);
  const readEfforts = Array.isArray(read.supported_reasoning_levels) ? read.supported_reasoning_levels.map((level) => level?.effort) : null;
  if (!readEfforts || readEfforts.length !== wroteEfforts.length || readEfforts.some((effort, index) => effort !== wroteEfforts[index])) {
    throw probeMismatch('supported_reasoning_levels', wroteEfforts, readEfforts);
  }
  if (read.default_reasoning_level !== written.default_reasoning_level) throw probeMismatch('default_reasoning_level', written.default_reasoning_level, read.default_reasoning_level);
  if (read.visibility !== 'list') throw probeMismatch('visibility', 'list', read.visibility);
  // comp_hash may be absent or explicitly null (the pinned nullable schema); any VALUE is a mismatch.
  if (read.comp_hash !== undefined && read.comp_hash !== null) throw probeMismatch('comp_hash', null, read.comp_hash);
  return true;
}

// Run the documented oracle (`codex debug models`) over the artifact CTM just wrote, from a
// scratch HOME/CODEX_HOME under `artifactRoot` -- never the server's own HOME.
// Codex prints a warning line before the JSON, so the parser takes the first stdout line
// starting with `{`, never line 0. Every failure mode is `harness_catalog_probe_unavailable`.
async function _probeCatalog({ binaryPath, catalogPath, artifactRoot, wireModelId, signal, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  if (typeof binaryPath !== 'string' || !binaryPath) throw probeUnavailable('binary path unknown');
  _checkAbort(signal);
  const scratchHome = path.join(artifactRoot, 'probe-home');
  await fs.promises.mkdir(scratchHome, { recursive: true, mode: 0o700 });
  _checkAbort(signal);
  let stdout = '';
  try {
    const result = await execFileAsync(binaryPath, ['debug', 'models', '-c', `model_catalog_json=${JSON.stringify(catalogPath)}`], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: scratchHome, CODEX_HOME: scratchHome, ...activeEgressEnv() },
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      signal,
    });
    stdout = String(result.stdout || '');
  } catch (error) {
    if (error?.code === 'ABORT_ERR' || error?.name === 'AbortError') throw error;
    if (error?.killed || error?.signal) throw probeUnavailable(`timed out after ${timeoutMs}ms`);
    throw probeUnavailable(`failed to run: ${String(error?.message || error)}`);
  }
  const line = stdout.split(/\r?\n/).map((line_) => line_.trim()).find((line_) => line_.startsWith('{'));
  if (!line) throw probeUnavailable('printed no JSON catalog');
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch (error) {
    throw probeUnavailable(`printed JSON that did not parse: ${String(error?.message || error)}`);
  }
  const models = Array.isArray(parsed?.models) ? parsed.models : [];
  const entry = models.find((model) => model && model.slug === wireModelId);
  if (!entry) throw probeUnavailable(`listed no entry for ${wireModelId}`);
  return { entry };
}

// The cache key names exactly what the probe result depends on: the binary (path, size, mtime) and
// the catalog bytes it was given. An unusable binary path is not special-cased here -- the probe
// itself reports it.
async function _probeCacheKey(binaryPath, catalogSha256) {
  let resolved = String(binaryPath || '');
  let size = 0;
  let mtimeMs = 0;
  try {
    resolved = await fs.promises.realpath(binaryPath);
    const stat = await fs.promises.stat(binaryPath);
    size = stat.size;
    mtimeMs = stat.mtimeMs;
  } catch { /* expected: a missing/unusable binary path is reported by the probe, not by the cache key */ }
  return `${resolved}:${size}:${mtimeMs}:${catalogSha256}`;
}

// One probe per key, even under concurrency; the cache is FIFO and bounded. Only
// SUCCESSFUL probe results are cached, so a failure is never replayed as a pass.
async function _cachedProbe(key, run) {
  if (probeCache.has(key)) return probeCache.get(key);
  const pending = probeInFlight.get(key);
  if (pending) return pending;
  const promise = (async () => {
    const result = await run();
    probeCache.set(key, result);
    while (probeCache.size > PROBE_CACHE_MAX) probeCache.delete(probeCache.keys().next().value);
    return result;
  })().finally(() => { probeInFlight.delete(key); });
  probeInFlight.set(key, promise);
  return promise;
}

function _resetCatalogProbeCache() {
  probeCache.clear();
  probeInFlight.clear();
}

async function prepareHarnessModelProfile(input = {}) {
  const { harness, deployment, artifactRoot, signal } = input;
  if (!['codex-cli', 'claude-code'].includes(harness)) throw new TypeError('supported harness required');
  if (typeof artifactRoot !== 'string' || !path.isAbsolute(artifactRoot)) throw new TypeError('absolute artifactRoot required');
  if (!signal || typeof signal.aborted !== 'boolean') throw new TypeError('AbortSignal required');
  if (typeof input.adapterVersion !== 'string' || !input.adapterVersion.trim()) throw new TypeError('adapterVersion required');
  _checkAbort(signal);
  // The deployment validate + context check now live behind the shared profile
  // projection (routed-model-profile.js). The returned `facts` is the same frozen
  // validateModelDeployment object this function validated inline before, and the failure modes
  // are unchanged: an unknown context throws {code:'model_context_unknown'} with the same message,
  // and a malformed row lets validateModelDeployment's TypeError propagate.
  const { facts } = resolveRoutedModelProfile(deployment, {
    routeId: input.routeId, providerId: input.providerId, wireModelId: input.wireModelId, harness,
  });
  const cliVersion = String(input.cliVersion || (input.binaryPath ? await (input.probeVersion || _probeVersion)(input.binaryPath, signal) : ''));
  if (!cliVersion) throw Object.assign(new Error('resolved CLI version required'), { code: 'harness_version_unknown' });
  const adapterVersion = input.adapterVersion;
  const effectiveContext = harness === 'codex-cli' ? Math.floor(facts.contextTokens * 0.95) : facts.contextTokens;
  const autoCompactThreshold = harness === 'codex-cli' ? Math.floor(facts.contextTokens * 0.9) : null;
  let catalogPath = null;
  let artifactBytes = 0;
  let instructionsHash = null;
  if (harness === 'codex-cli') {
    if (!['openai-chat', 'openai-responses'].includes(facts.protocol)) {
      throw Object.assign(new Error(`unsupported Codex route protocol ${facts.protocol}`), { code: 'harness_transport_unsupported' });
    }
    // No version gate stands here. The catalog contract is MEASURED -- the
    // installed Codex must read back what CTM wrote (below) -- so a version CTM has never seen
    // keeps working, and a Codex that stops reading the catalog is refused with the differing key
    // named. cliVersion is still required (harness_version_unknown) and recorded as provenance.
    const baseInstructions = await loadBaseInstructions();
    _checkAbort(signal);
    instructionsHash = crypto.createHash('sha256').update(baseInstructions).digest('hex');
    const catalog = _codexCatalog(facts, baseInstructions);
    const content = `${JSON.stringify(catalog)}\n`;
    const catalogSha256 = crypto.createHash('sha256').update(content).digest('hex');
    const fingerprint = crypto.createHash('sha256').update(canonicalJson({ deploymentRevision: modelDeploymentHash(facts), harness, cliVersion, adapterVersion, effectiveContext, autoCompactThreshold, instructionsHash, catalogSha256, compactionHashSchemaReceipt: CODEX_COMPACTION_SCHEMA_RECEIPT })).digest('hex');
    const artifact = await _writeImmutableCatalog(artifactRoot, content, fingerprint, signal);
    catalogPath = artifact.path;
    artifactBytes = artifact.bytes;
    const probeFn = input.probeCatalog || _probeCatalog;
    let probed;
    try {
      probed = await _cachedProbe(await _probeCacheKey(input.binaryPath, catalogSha256), () => probeFn({
        binaryPath: input.binaryPath, catalogPath, artifactRoot,
        wireModelId: facts.wireModelId, signal, timeoutMs: input.probeTimeoutMs ?? PROBE_TIMEOUT_MS,
      }));
    } catch (error) {
      // A cancellation is not a probe result (the profile simply did not finish); everything else
      // fails closed as an unavailable probe, with whatever the probe said.
      if (error?.code === 'ABORT_ERR' || error?.name === 'AbortError') throw error;
      if (error?.code === 'harness_catalog_probe_unavailable') throw error;
      throw probeUnavailable(String(error?.message || error));
    }
    if (!probed || typeof probed.entry !== 'object' || probed.entry === null) {
      throw probeUnavailable(`listed no entry for ${facts.wireModelId}`);
    }
    assertCatalogEcho(probed.entry, catalog.models[0]);
    return { fingerprint, factsRevision: facts.factsRevision, harness, cliVersion, adapterVersion, deployment: facts,
      catalogPath, artifactBytes, effectiveContext, autoCompactThreshold, historyKinds: ['text'],
      compactionHash: null,
      compactionHashStatus: 'known-absent-with-native-schema-receipt',
      compactionHashSchemaReceipt: CODEX_COMPACTION_SCHEMA_RECEIPT,
      catalogSha256,
      // The profile records WHAT was measured, not that a version was on a list.
      catalogProbe: { binaryPath: String(input.binaryPath || ''), cliVersion, entryKeys: Object.keys(probed.entry).length,
        checkedKeys: [...CATALOG_ECHO_KEYS], at: new Date().toISOString() },
      nativeCompact: 'unsupported', evidenceReceipt: `codex-cli:${cliVersion}:catalog-probe-echo` };
  }
  if (facts.protocol === 'openai-responses') {
    throw Object.assign(new Error(`unsupported Claude route protocol ${facts.protocol}`), { code: 'harness_transport_unsupported' });
  }
  const fingerprint = crypto.createHash('sha256').update(canonicalJson({ deploymentRevision: modelDeploymentHash(facts), harness, cliVersion, adapterVersion, effectiveContext, autoCompactThreshold, instructionsHash })).digest('hex');
  return {
    fingerprint, factsRevision: facts.factsRevision, harness, cliVersion, adapterVersion, deployment: facts, catalogPath, artifactBytes,
    effectiveContext, autoCompactThreshold, historyKinds: ['text'], nativeCompact: 'unsupported',
    contextEnv: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(facts.contextTokens) },
    evidenceReceipt: `claude-code:${cliVersion}:documented-custom-model-context-projection`,
  };
}

module.exports = { prepareHarnessModelProfile, buildCodexModelsResponse, ADAPTER_VERSION, MAX_ARTIFACT_BYTES,
  CODEX_COMPACTION_SCHEMA_RECEIPT, _probeVersion, _probeCatalog, assertCatalogEcho, CATALOG_ECHO_KEYS,
  _resetCatalogProbeCache };
