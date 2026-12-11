'use strict';

// Opt-in, substantial end-to-end qualification. This module deliberately does
// not start a dev service: the caller supplies an already isolated Memda URL.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../..');
const REPO_ROOT = path.resolve(ROOT, '../..');
const CODEX = '/opt/homebrew/bin/codex';
const BASELINE_FILES = ['PROMPT.md', 'SPEC.md', 'README.md', 'AGENTS.md', 'package.json', 'test/queue.test.cjs'];
const { DESCRIPTOR_ENV } = require('../../../../tools/test-slot-delegation');
const { CONTEXT_ENV, DIR_ENV, PROTOCOL_ENV } = require('../../../../tools/test-broker-context');
const { PARENT_PROCESS_REGISTRY_ENV } = require('../../../../tools/test-process-launcher');
const BROKER_ENV_NAMES = Object.freeze([DESCRIPTOR_ENV, CONTEXT_ENV, DIR_ENV, PROTOCOL_ENV, PARENT_PROCESS_REGISTRY_ENV]);
const { pickPortNumber } = require('./server-fixture');
const qualityFixture = require('./provider-transition-quality-fixture');
const harnessFactory = require('./provider-transition-harness');
const { prepareHarnessModelProfile, ADAPTER_VERSION } = require('../../lib/harness-model-profile');
const { createCodexNativeHistoryControl, QUALIFIED_ADAPTER } = require('../../lib/native-history-control');
const { readNativeHistoryPrefix } = require('../../lib/codex-native-history-prefix');
const { codexWorkerProviderArgs } = require('../../lib/codex-launch-health');
const { validateModelDeployment, modelDeploymentsHash } = require('@memda/shared/coding-model-deployment');
const { summarizeCodexHistoryRecords } = require('../../lib/history-transition-read-op');
const { inspectTransition } = require('../../lib/harness-history-transition');
const { effectiveOutputCap, POLICY_MAX_OUTPUT_TOKENS_PER_REQUEST } = require('../../lib/model-proxy/output-cap');
const oauthProxy = require('../../oauth-proxy');
const routes = require('../../lib/model-proxy/routes');
const workerTokens = require('../../lib/model-proxy/tokens');

function safeError(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  const message = String(error?.message || error || 'unknown error').replace(/(?:ctmw|ctml)_[0-9a-f]{16,}/gi, '[redacted-token]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[redacted-key]')
    .replace(/(?:api[_-]?key|authorization|access[_-]?token|client[_-]?secret)(\s*[:=]\s*)[^\s,;"']+/gi, '$1[redacted]').slice(0, 500);
  return { code, message };
}

function digestFile(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// STRICT summary counts (S-tap-diagnostic): each field is `^# <field> <digits>$`,
// anchored at both ends and accepted only ONCE (`undefined` when absent or
// duplicated). A diagnostic line a candidate test printed -- `# fail in exactly one
// of them; …`, republished as a comment by node's TAP reporter -- is never read as
// a count, so the candidate verdict can never be renamed by a test's own prose.
function parseCandidateTestCounts(stdout) {
  const read = (field) => {
    const matches = [...String(stdout || '').matchAll(new RegExp(`^# ${field} (\\d+)\\r?$`, 'gm'))];
    return matches.length === 1 ? matches[0][1] : undefined;
  };
  return { tests: read('tests'), pass: read('pass'), fail: read('fail') };
}

function verifyProfileCatalog(profile) {
  if (typeof profile?.catalogPath !== 'string' || !path.isAbsolute(profile.catalogPath)) {
    throw Object.assign(new Error('prepared Codex profile has no absolute catalog artifact'), { code: 'profile_catalog_unavailable' });
  }
  const stat = fs.statSync(profile.catalogPath);
  if (!stat.isFile() || stat.size <= 0 || stat.size > 1024 * 1024) {
    throw Object.assign(new Error('prepared Codex catalog artifact is invalid or oversized'), { code: 'profile_catalog_invalid' });
  }
  const catalogSha256 = digestFile(profile.catalogPath);
  if (!/^[a-f0-9]{64}$/.test(profile.catalogSha256 || '') || catalogSha256 !== profile.catalogSha256) {
    throw Object.assign(new Error('prepared Codex catalog digest does not match its profile receipt'), { code: 'profile_catalog_digest_mismatch' });
  }
}

function digests(world) {
  return Object.fromEntries(BASELINE_FILES.map((name) => [name, digestFile(path.join(world, name))]));
}

function snapshotTree(root) {
  const result = Object.create(null);
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile()) result[path.relative(root, file).split(path.sep).join('/')] = digestFile(file);
    }
  };
  visit(root);
  return result;
}

function changedPaths(before, after) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((name) => before[name] !== after[name]).sort();
}

function brokerEnvironment(source = process.env) {
  return Object.fromEntries(BROKER_ENV_NAMES.filter((name) => typeof source[name] === 'string' && source[name])
    .map((name) => [name, source[name]]));
}

function assertLoopbackDevUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new TypeError('devMemdaUrl must be an explicit http://127.0.0.1:<leased-dev-port> URL'); }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      || !url.port || ['3456', '3457'].includes(url.port) || url.username || url.password || url.search || url.hash) {
    throw new Error('devMemdaUrl must use a non-primary loopback HTTP port and contain no credentials or query data');
  }
  return url;
}

async function jsonFetch(url, options = {}) {
  const response = await fetch(url, { ...options, signal: options.signal || AbortSignal.timeout(10000) });
  if (!response.ok) throw Object.assign(new Error(`dev provider feed returned HTTP ${response.status}`), { code: 'dev_feed_http_error' });
  return response.json();
}

function feedRows(payload) {
  if (Array.isArray(payload)) return payload;
  for (const key of ['routes', 'providers', 'model_providers']) if (Array.isArray(payload?.[key])) return payload[key];
  throw new Error('dev provider feed shape is unknown; expected an array or routes/providers array');
}

function assertExplicitSelection(routeId, modelId) {
  if (![routeId, modelId].every((value) => typeof value === 'string' && value.length > 0
      && value.length <= 256 && value.trim() === value)) {
    throw new TypeError('explicit routeId and modelId are required for qualification');
  }
}

function resolveSelectedFeed(payload, routeId, modelId) {
  assertExplicitSelection(routeId, modelId);
  const candidates = feedRows(payload).filter((row) => row?.id === routeId);
  if (candidates.length !== 1) throw new Error(`selected route ${routeId} is missing or ambiguous in the isolated dev feed`);
  const row = candidates[0];
  if (!Array.isArray(row.model_deployments)) throw new Error('selected route has no authoritative model_deployments feed');
  if (modelDeploymentsHash(row.model_deployments) !== row.metadata_revision) throw new Error('selected route deployment metadata hash is inconsistent');
  const deploymentRows = row.model_deployments.filter((item) => item?.wireModelId === modelId);
  if (deploymentRows.length !== 1) throw new Error('selected wire model deployment is missing or ambiguous');
  const deployment = validateModelDeployment(deploymentRows[0], { routeId, providerId: routeId, wireModelId: modelId, harness: 'codex-cli' });
  if (!deployment.contextTokens || !deployment.maxOutputTokens || deployment.limitsSource === 'unknown') {
    throw Object.assign(new Error('selected model has unknown context or output limits'), { code: 'model_limits_unknown' });
  }
  if (!/^[a-f0-9]{64}$/.test(row.metadata_revision || '')) throw new Error('selected deployment metadata revision is missing');
  const routeContract = require('../../lib/oauth-proxy-supervisor')._internals._rowToAdminRoute(row);
  const builtRoute = routes.buildRoute(row);
  const inspected = routes.workerCapabilityForModel(builtRoute, modelId, 'codex-cli');
  if (inspected.invalid) throw new Error('selected Codex worker capability is invalid under production route admission');
  const capability = inspected.capability;
  return { row, routeContract, builtRoute, deployment, capability,
    capabilityRevision: capability ? String(capability.revision) : '',
    capabilityBasis: capability ? '' : 'route-default-v1' };
}

function makeSyntheticHistory() {
  const decisions = [
    'Decision A: persist a job event before changing the in-memory projection.',
    'Decision B: fence every claim with both a generation number and a unique token.',
    'Decision C: ignore only an unterminated final JSONL record; reject malformed complete records.',
    'Decision D: retry scheduling uses an injected clock and strict Retry-After parsing.',
    'Decision E: a worker executes one job and must not acknowledge after cancellation.',
  ];
  const fillerLine = 'Public deterministic history context: durable queue recovery is ordered, bounded, and observable.\n';
  let history = `Qualification task decisions:\n${decisions.join('\n')}\n\n`;
  while (Buffer.byteLength(history) < 122880) history += fillerLine;
  return { history, decisions };
}

function parseJsonLines(output) {
  const values = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { values.push(JSON.parse(line)); } catch { /* Non-JSON diagnostic line; never treated as evidence. */ }
  }
  return values;
}

function parseCompleteRollout(raw) {
  if (!raw.endsWith('\n')) throw Object.assign(new Error('native rollout ended with an incomplete record'), { code: 'source_rollout_incomplete' });
  return raw.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function withNativeCodexHomes(homeDir, codexHome, fn) {
  const oldHome = process.env.HOME;
  const oldCodexHome = process.env.CODEX_HOME;
  process.env.HOME = homeDir;
  process.env.CODEX_HOME = codexHome;
  try { return fn(); }
  finally {
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    if (oldCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldCodexHome;
  }
}

function readQualifiedPrefix(filePath, { threadId, homeDir, codexHome }) {
  return withNativeCodexHomes(homeDir, codexHome, () => readNativeHistoryPrefix(filePath, { expectedThreadId: threadId }));
}

function summarizeRolloutPrefix(prefix, { threadId, generation }) {
  if (!prefix?.ok || !Array.isArray(prefix.records) || prefix.logicalThreadId !== threadId.toLowerCase()) {
    throw Object.assign(new Error(`native logical history prefix refused (${prefix?.reason || 'identity mismatch'})`),
      { code: prefix?.reason || 'native_history_prefix_unqualified' });
  }
  return summarizeCodexHistoryRecords(prefix.records, { threadId, generation });
}

function verifyInheritedPrefix(targetPrefix, sourcePrefix, sourceBytes, sourceThreadId, expectedCheckpointId) {
  const sourceRolloutId = sourcePrefix?.rolloutId;
  const ancestry = targetPrefix?.ancestryDigests?.find((entry) => entry.rolloutId === sourceRolloutId);
  if (!targetPrefix?.ok || !ancestry || !targetPrefix.lineageIds.includes(sourceThreadId.toLowerCase())
      || !targetPrefix.lineageIds.includes(sourceRolloutId)
      || !Number.isSafeInteger(ancestry.byteOffset) || ancestry.byteOffset <= 0 || ancestry.byteOffset > sourceBytes.length) {
    throw Object.assign(new Error('forked native logical prefix does not prove the source rollout ancestry'), { code: 'native_history_prefix_ancestry_unverified' });
  }
  const prefixBytes = sourceBytes.subarray(0, ancestry.byteOffset);
  const digest = crypto.createHash('sha256').update(prefixBytes).digest('hex');
  if (digest !== ancestry.digest || prefixBytes.at(-1) !== 0x0a) {
    throw Object.assign(new Error('forked native history prefix digest does not match the captured source bytes'), { code: 'native_history_prefix_digest_mismatch' });
  }
  const records = parseCompleteRollout(prefixBytes.toString('utf8'));
  const summary = summarizeCodexHistoryRecords(records, { threadId: sourceThreadId, generation: digest });
  if (!summary.complete || summary.checkpoint?.id !== expectedCheckpointId) {
    throw Object.assign(new Error('forked logical parent does not preserve the qualified completed source checkpoint'), { code: 'native_history_prefix_checkpoint_mismatch' });
  }
  return { ancestry, summary };
}

function redactText(value) {
  return String(value).replace(/ctmw_[0-9a-f]{32}/gi, '[redacted-token]')
    .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [redacted]')
    .replace(/(["']?(?:authorization|(?:x-)?api[_-]?key|access[_-]?token|client[_-]?secret)["']?\s*:\s*["'])[^"']+(["'])/gi, '$1[redacted]$2')
    .replace(/(?:api[_-]?key|authorization|access[_-]?token|client[_-]?secret)(\s*[:=]\s*)[^\s,;"']+/gi, '$1[redacted]');
}

function sandboxOverridesFromCaptured(snapshot, records) {
  const checkpointId = snapshot?.checkpoint?.id;
  const contextRecord = [...records].reverse().find((record) => record?.type === 'turn_context'
    && (record.payload?.turn_id || record.payload?.turnId) === checkpointId);
  const payload = contextRecord?.payload;
  const rawPolicy = payload?.sandbox_policy;
  const policy = snapshot?.previousSettings?.sandboxPolicy;
  const approvalPolicy = payload?.approval_policy || snapshot?.previousSettings?.approvalPolicy;
  const cyberAccessProgram = snapshot?.previousSettings?.cyberAccessProgram;
  if (!payload || !rawPolicy || !policy || typeof policy.type !== 'string' || typeof policy.networkAccess !== 'boolean'
      || typeof approvalPolicy !== 'string' || !approvalPolicy || cyberAccessProgram !== null
      || rawPolicy.type !== policy.type || rawPolicy.network_access !== policy.networkAccess) {
    throw Object.assign(new Error('production history summary lacks a qualified source policy'), { code: 'source_policy_unknown' });
  }
  const overrides = {};
  if (rawPolicy.type === 'workspace-write') {
    overrides['sandbox_workspace_write.network_access'] = rawPolicy.network_access;
    if (Array.isArray(rawPolicy.writable_roots)) overrides['sandbox_workspace_write.writable_roots'] = rawPolicy.writable_roots;
    if (Array.isArray(rawPolicy.allowed_domains)) overrides['sandbox_workspace_write.allowed_domains'] = rawPolicy.allowed_domains;
    for (const key of ['exclude_tmpdir_env_var', 'exclude_slash_tmp']) {
      if (typeof rawPolicy[key] === 'boolean') overrides[`sandbox_workspace_write.${key}`] = rawPolicy[key];
    }
  }
  const normalizedRoots = Array.isArray(rawPolicy.writable_roots) ? [...rawPolicy.writable_roots].sort() : null;
  const normalizedDomains = Array.isArray(rawPolicy.allowed_domains) ? [...rawPolicy.allowed_domains].sort() : null;
  const revision = (value) => value === null ? null : crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
  if (policy.writableRootsRevision !== revision(normalizedRoots) || policy.allowedDomainsRevision !== revision(normalizedDomains)) {
    throw Object.assign(new Error('raw sandbox policy does not match production history policy digests'), { code: 'source_policy_digest_mismatch' });
  }
  return { approvalPolicy, cyberAccessProgram, sandboxPolicy: policy, sandboxMode: policy.type, policyOverrides: overrides };
}

function readBudgetJournal(dataDir, ctmSessionId, generation) {
  const file = path.join(dataDir, 'worker-request-budgets', `${ctmSessionId}.${generation}.jsonl`);
  let records = [];
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('worker budget journal is invalid or oversized');
    records = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const admits = records.filter((record) => record.type === 'admit');
  const completions = records.filter((record) => record.type === 'complete').map((record) => ({
    requestId: record.requestId,
    downstreamRequestId: boundedOpaque(record.downstreamRequestId),
    downstreamResponseId: boundedOpaque(record.downstreamResponseId),
    status: record.status,
    inputTokens: Number.isSafeInteger(record.inputTokens) ? record.inputTokens : null,
    outputTokens: Number.isSafeInteger(record.outputTokens) ? record.outputTokens : null,
    streamIntegrity: record.streamIntegrity,
  }));
  const allInputsKnown = completions.length > 0 && completions.every((record) => record.inputTokens !== null);
  return { requestCount: admits.length, completionCount: completions.length, completions,
    actualGatewayInputTokens: allInputsKnown ? completions.reduce((sum, record) => sum + record.inputTokens, 0) : null };
}

function boundedOpaque(value) {
  return typeof value === 'string' && value.length <= 160 && /^[A-Za-z0-9._:@/+\-]+$/.test(value)
    && !/(?:ctmw|ctml)_[0-9a-f]{16,}|^sk-/i.test(value) ? value : null;
}

function sameRealPath(actual, expected) {
  if (typeof actual !== 'string' || !path.isAbsolute(actual)) return false;
  try { return fs.realpathSync(actual) === fs.realpathSync(expected); } catch { return false; }
}

function assertLocalMockEgressContainment(env, port) {
  const expectedProxy = `http://127.0.0.1:${port}`;
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) {
    if (env[name] !== expectedProxy) throw Object.assign(new Error('source mock does not route HTTP(S) fallback through its local fake proxy'), { code: 'source_egress_containment_unverified' });
  }
  if (!String(env.NO_PROXY || '').split(',').includes('127.0.0.1')
      || !String(env.no_proxy || '').split(',').includes('127.0.0.1')) {
    throw Object.assign(new Error('source mock loopback bypass is not explicitly bounded'), { code: 'source_egress_containment_unverified' });
  }
  return 'local fake proxy; external HTTPS CONNECT denied';
}

function codexUsageFromRollout(records, threadId) {
  return records.filter((record) => record?.type === 'token_usage_record'
    && record.payload?.thread_id === threadId)
    .map((record) => {
      const payload = record.payload;
      const usage = payload.turn_token_usage || payload.usage;
      return { turnId: boundedOpaque(payload.turn_id), rootTurnId: boundedOpaque(payload.root_turn_id),
        threadId: payload.thread_id,
        inputTokens: Number.isSafeInteger(usage?.input_tokens) ? usage.input_tokens : null,
        outputTokens: Number.isSafeInteger(usage?.output_tokens) ? usage.output_tokens : null,
        totalTokens: Number.isSafeInteger(usage?.total_tokens) ? usage.total_tokens : null };
    });
}

function runChild(binary, args, { cwd, env, timeoutMs, evidencePath, input, maxBytes = 1_000_000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    let stdout = Buffer.alloc(0), stderr = Buffer.alloc(0), combined = Buffer.alloc(0), done = false;
    const append = (current, chunk) => Buffer.concat([current, chunk]).subarray(-maxBytes);
    const record = (chunk) => {
      combined = Buffer.concat([combined, chunk]).subarray(-2_000_000);
      if (evidencePath) {
        const sanitized = Buffer.from(redactText(combined.toString('utf8'))).subarray(-2_000_000);
        fs.writeFileSync(evidencePath, sanitized, { mode: 0o600 });
      }
    };
    const finish = (error, result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(result);
    };
    child.stdout.on('data', (chunk) => { stdout = append(stdout, chunk); record(chunk); });
    child.stderr.on('data', (chunk) => { stderr = append(stderr, chunk); record(chunk); });
    child.once('error', (error) => finish(error));
    child.once('close', (code, signal) => finish(null, { code, signal, stdout: stdout.toString('utf8'), stderr: stderr.toString('utf8') }));
    const timer = setTimeout(() => {
      // This is the owned Codex/test child, never a service or suite PID.
      const signalOwned = (signal) => {
        try { if (process.platform !== 'win32') process.kill(-child.pid, signal); else child.kill(signal); }
        catch { /* owned process exited concurrently */ }
      };
      signalOwned('SIGTERM');
      const hard = setTimeout(() => signalOwned('SIGKILL'), 2000);
      child.once('close', () => clearTimeout(hard));
    }, timeoutMs);
    if (input !== undefined) child.stdin.end(input); else child.stdin.end();
  });
}

function assertCleanJsonEvidence(values) {
  const serialized = JSON.stringify(values);
  if (/ctmw_[0-9a-f]{32}|Bearer\s+\S+|api[_-]?key\s*[:=]/i.test(serialized)) throw new Error('refusing to write credential-bearing evidence');
}

async function _runProviderTransitionQuality({ devMemdaUrl, routeId, modelId, evidenceDir, optIn } = {}) {
  if (optIn !== true) throw new Error('explicit opt-in required: pass optIn: true to authorize real target provider inference');
  const devUrl = assertLoopbackDevUrl(devMemdaUrl);
  assertExplicitSelection(routeId, modelId);
  if (!path.isAbsolute(evidenceDir || '')) throw new TypeError('evidenceDir must be an absolute ignored evidence directory');
  fs.mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
  if (path.relative(REPO_ROOT, evidenceDir).startsWith('..') === false && !evidenceDir.includes(`${path.sep}.results${path.sep}`)) {
    throw new Error('evidenceDir must be outside tracked source or under an ignored .results directory');
  }
  const report = { status: 'started', routeId, modelId, historyBytes: null, historyPromptBytes: null, mockUsageEstimate: null, targetUsage: null,
    sourceThreadId: null, targetThreadId: null, codexVersion: null, durationMs: null, budgetBefore: null, budgetAfter: null,
    sourceSha256: null, sourceGeneration: null, sourcePolicy: null, sourceCwd: null, targetCheckpointCwd: null,
    targetNativeCwdUnchanged: null, sourceFallbackContainment: null,
    sourceUnchangedAfterFork: null, sourceUnchanged: null, profileHashEvidence: null, nativeCheckpointReceipt: null,
    sourcePrefixProof: null, targetPrefixProof: null,
    modelDeploymentRevision: null, capabilityRevision: null,
    capabilityBasis: null, target: null, toolEvidence: null, candidate: null, immutableFilesIntact: null,
    baselineDigests: null, finalDigests: null, proxyTelemetry: [], blockers: [] };
  const startedAt = Date.now();
  const stopProxy = [];
  let harness = null, control = null, workerToken = null, world = null, candidateDir = null, proxyPort = null;
  const harnessCleanups = [];
  const abort = new AbortController();
  const summaryPath = path.join(evidenceDir, 'quality-summary.json');
  const writeReport = () => { assertCleanJsonEvidence(report); fs.writeFileSync(summaryPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 }); };
  const sourceOutput = path.join(evidenceDir, 'source-codex-output.log');
  const targetOutput = path.join(evidenceDir, 'target-codex-output.log');
  try {
    world = fs.mkdtempSync(path.join(evidenceDir, 'provider-quality-world-'));
    const payload = await jsonFetch(new URL('/api/memda/internal/model-proxy-providers', devUrl));
    const selected = resolveSelectedFeed(payload, routeId, modelId);
    report.modelDeploymentRevision = selected.deployment.factsRevision;
    report.capabilityRevision = selected.capabilityRevision;
    report.capabilityBasis = selected.capabilityBasis;
    const versionHome = path.join(world, 'codex-version-home');
    const versionCodexHome = path.join(world, 'codex-version-data');
    fs.mkdirSync(versionHome, { recursive: true, mode: 0o700 });
    fs.mkdirSync(versionCodexHome, { recursive: true, mode: 0o700 });
    const version = await runChild(CODEX, ['--version'], { cwd: REPO_ROOT,
      env: { PATH: process.env.PATH, HOME: versionHome, CODEX_HOME: versionCodexHome, TMPDIR: world }, timeoutMs: 10000, evidencePath: sourceOutput });
    report.codexVersion = String(version.stdout || version.stderr).match(/\d+\.\d+\.\d+/)?.[0] || null;
    // The installed binary is admitted by its MEASURED identity, never a historical table. A
    // release newer than every qualified row is exactly the case this proves out; only an unreadable
    // version is a harness failure.
    if (!report.codexVersion) throw Object.assign(new Error('installed Codex --version did not report a parseable version'), { code: 'codex_version_unknown' });

    candidateDir = path.join(world, 'candidate');
    report.candidateDir = candidateDir;
    const fixture = qualityFixture.createQualityWorld(candidateDir, { brokerScriptPath: path.join(REPO_ROOT, 'tools/with-test-slots.js') });
    const baselineDigests = digests(candidateDir);
    report.baselineDigests = baselineDigests;
    const candidateTreeBefore = snapshotTree(candidateDir);
    const preparedProfile = await prepareHarnessModelProfile({ harness: 'codex-cli', deployment: selected.deployment,
      routeId, providerId: selected.deployment.providerId, wireModelId: selected.deployment.wireModelId,
      artifactRoot: path.join(world, '.model-profile'), signal: abort.signal, adapterVersion: ADAPTER_VERSION,
      cliVersion: report.codexVersion, binaryPath: CODEX });
    verifyProfileCatalog(preparedProfile);
    report.profileHashEvidence = { compactionHash: preparedProfile.compactionHash,
      compactionHashStatus: preparedProfile.compactionHashStatus,
      compactionHashSchemaReceipt: preparedProfile.compactionHashSchemaReceipt,
      catalogSha256: preparedProfile.catalogSha256 };

    const sourceHarness = await harnessFactory.createHarness({ after(fn) { harnessCleanups.push(fn); } });
    harness = sourceHarness;
    const history = makeSyntheticHistory();
    report.historyPromptBytes = Buffer.byteLength(history.history);
    const estimatedMockInputTokens = Math.ceil(report.historyPromptBytes / 4);
    sourceHarness.usage = { input_tokens: estimatedMockInputTokens, output_tokens: 1, total_tokens: estimatedMockInputTokens + 1,
      input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
    report.mockUsageEstimate = { method: 'synthetic UTF-8 byte estimate divided by four; not provider usage',
      estimatedInputTokens: estimatedMockInputTokens, sourceMockReturnedUsage: sourceHarness.usage, actualTargetGatewayInputTokens: null };
    const localOpenAiBaseUrl = `http://127.0.0.1:${sourceHarness.port}/v1`;
    const sourceArgs = ['exec', '--json', '--skip-git-repo-check',
      '-c', 'model_provider="openai"', '-c', `openai_base_url=${JSON.stringify(localOpenAiBaseUrl)}`,
      '-c', 'approval_policy="never"', '-c', 'sandbox_mode="workspace-write"',
      '-c', 'sandbox_workspace_write.network_access=false', '-m', 'gpt-6.1-sol', '-'];
    const sourceEnv = { ...sourceHarness.env, TMPDIR: world, OPENAI_API_KEY: 'local-mock-only' };
    report.sourceFallbackContainment = assertLocalMockEgressContainment(sourceEnv, sourceHarness.port);
    fs.writeFileSync(path.join(sourceHarness.home, 'config.toml'), [
      'model_provider = "openai"', `openai_base_url = ${JSON.stringify(localOpenAiBaseUrl)}`,
      'approval_policy = "never"', 'sandbox_mode = "workspace-write"',
      '[sandbox_workspace_write]', 'network_access = false', '',
    ].join('\n'), { mode: 0o600 });
    const sourceRun = await runChild(CODEX, sourceArgs, { cwd: candidateDir, env: sourceEnv, timeoutMs: 180000,
      evidencePath: sourceOutput, input: history.history });
    if (sourceRun.code !== 0) throw Object.assign(new Error(`native OpenAI mock source thread setup failed (exit ${sourceRun.code})`), { code: 'source_thread_setup_failed' });
    if (!sourceHarness.requests.some((request) => request.path.endsWith('/responses'))) {
      throw Object.assign(new Error('source Codex inference did not reach the isolated local mock Responses endpoint'), { code: 'source_mock_endpoint_unverified' });
    }
    const sourceEvents = parseJsonLines(sourceRun.stdout);
    const threadStarted = sourceEvents.find((event) => event.type === 'thread.started');
    const sourceThreadId = threadStarted?.thread_id || threadStarted?.threadId;
    if (!sourceThreadId) throw Object.assign(new Error('Codex source output did not identify a native thread'), { code: 'source_thread_id_missing' });
    const rollout = sourceHarness.rolloutFiles().find((file) => file.events.some((event) => event.payload?.id === sourceThreadId || event.thread_id === sourceThreadId));
    if (!rollout) throw Object.assign(new Error('native source rollout file could not be identified'), { code: 'source_rollout_missing' });
    const sourceBytes = fs.readFileSync(rollout.file);
    report.historyBytes = sourceBytes.byteLength;
    if (report.historyBytes < 120 * 1024 || history.decisions.some((decision) => !sourceBytes.includes(Buffer.from(decision)))) {
      throw Object.assign(new Error('native source rollout does not contain the full 120 KiB task history and decisions'), { code: 'source_history_incomplete' });
    }
    const sourcePrefix = readQualifiedPrefix(rollout.file, { threadId: sourceThreadId, homeDir: sourceHarness.root, codexHome: sourceHarness.home });
    if (!sourcePrefix.ok || sourcePrefix.contentDigest !== rollout.sha256) {
      throw Object.assign(new Error(`native source logical prefix refused (${sourcePrefix.reason || 'source digest mismatch'})`),
        { code: sourcePrefix.reason || 'source_prefix_digest_mismatch' });
    }
    const sourceRecords = sourcePrefix.records;
    const sourceMeta = sourceRecords.find((event) => event.type === 'session_meta')?.payload || {};
    if (sourceMeta.model_provider !== 'openai') throw Object.assign(new Error('native source session_meta did not record model_provider=openai'), { code: 'source_origin_unverified' });
    if (!sameRealPath(sourceMeta.cwd, candidateDir)) throw Object.assign(new Error('native source session_meta.cwd does not resolve to the candidate task workspace'), { code: 'source_cwd_mismatch' });
    report.sourceThreadId = sourceThreadId;
    report.sourceSha256 = rollout.sha256;
    report.sourceCwd = sourceMeta.cwd;
    const historySnapshot = summarizeRolloutPrefix(sourcePrefix, { threadId: sourceThreadId, generation: sourcePrefix.contentDigest });
    if (historySnapshot.complete !== true || historySnapshot.sourceThreadId !== sourceThreadId
        || historySnapshot.generation !== rollout.sha256 || !historySnapshot.checkpoint?.id) {
      throw Object.assign(new Error(`production native history summary refused the source (${historySnapshot.reason || 'checkpoint unavailable'})`),
        { code: historySnapshot.reason || 'source_checkpoint_unqualified' });
    }
    const sourcePolicy = sandboxOverridesFromCaptured(historySnapshot, sourceRecords);
    // The source check compares the ACTUAL measured provenance (a real version string, the
    // expected model and provider) rather than membership in a version table.
    if (!String(historySnapshot.nativeProgramVersion || '').trim() || historySnapshot.previousSettings?.model !== 'gpt-6.1-sol'
        || historySnapshot.previousSettings?.modelProvider !== 'openai') {
      throw Object.assign(new Error('production native history summary did not confirm the source model, provider, and version provenance'), { code: 'source_identity_unqualified' });
    }
    const outputCap = effectiveOutputCap({ capabilityMaxOutput: selected.capability?.max_output_tokens,
      factMaxOutput: selected.deployment.maxOutputTokens, routeConfiguredMaxOutput: selected.row.max_output_tokens,
      policyMaxOutput: POLICY_MAX_OUTPUT_TOKENS_PER_REQUEST });
    const plannerSource = { providerId: 'openai', wireModelId: historySnapshot.previousSettings.model,
      origin: 'native-codex', controlAdapterVersion: QUALIFIED_ADAPTER, programVersion: historySnapshot.nativeProgramVersion,
      cyberAccessProgram: historySnapshot.previousSettings.cyberAccessProgram };
    const plannerTarget = { providerId: routeId, harness: 'codex-cli', harnessVersion: report.codexVersion,
      approvalPolicy: sourcePolicy.approvalPolicy, sandboxPolicy: sourcePolicy.sandboxPolicy,
      compactHash: preparedProfile.compactionHash,
      compactHashStatus: preparedProfile.compactionHashStatus,
      compactHashSchemaReceipt: preparedProfile.compactionHashSchemaReceipt,
      catalogSha256: preparedProfile.catalogSha256,
      contextTokens: selected.deployment.contextTokens,
      usableContextTokens: preparedProfile.effectiveContext, nativeCompactThresholdTokens: preparedProfile.autoCompactThreshold,
      inputTokens: selected.deployment.inputTokens, plannedRequestOutputTokens: outputCap.cap };
    const historyDecision = inspectTransition({ sourceRecipe: plannerSource, targetRecipe: plannerTarget, snapshot: historySnapshot, signal: abort.signal });
    if (historyDecision.action === 'unsupported') {
      throw Object.assign(new Error(`production history planner refused the transition (${historyDecision.reason})`), { code: historyDecision.reason });
    }
    report.sourceGeneration = historySnapshot.generation;
    report.sourcePrefixProof = { logicalThreadId: sourcePrefix.logicalThreadId, rolloutId: sourcePrefix.rolloutId,
      contentDigest: sourcePrefix.contentDigest, checkpointId: historySnapshot.checkpoint.id };
    report.historyPlanAction = historyDecision.action;
    report.sourcePolicy = { approvalPolicy: sourcePolicy.approvalPolicy, sandboxPolicy: sourcePolicy.sandboxPolicy,
      cyberAccessProgram: sourcePolicy.cyberAccessProgram };
    proxyPort = await pickPortNumber();
    if ([3456, 3457].includes(proxyPort)) throw new Error('leased proxy port resolved to a protected primary port');
    control = createCodexNativeHistoryControl({
      sourceRecipe: { controlAdapterVersion: QUALIFIED_ADAPTER, programVersion: historySnapshot.nativeProgramVersion,
        executablePath: fs.realpathSync(CODEX), codexHome: sourceHarness.home, homeDir: sourceHarness.root,
        workingDirectory: candidateDir, tmpDir: world, cyberAccessProgram: sourcePolicy.cyberAccessProgram,
        approvalPolicy: sourcePolicy.approvalPolicy, sandboxPolicy: sourcePolicy.sandboxPolicy },
      targetRecipe: { harness: 'codex-cli', harnessVersion: report.codexVersion, providerId: 'ctm-worker', providerName: 'ctm-worker',
        modelId, proxyPort, alias: routeId, authEnvKey: 'CTM_WORKER_TOKEN', approvalPolicy: sourcePolicy.approvalPolicy,
        sandboxMode: sourcePolicy.sandboxMode, cyberAccessProgram: sourcePolicy.cyberAccessProgram,
        sandboxPolicy: sourcePolicy.sandboxPolicy, catalogPath: preparedProfile.catalogPath,
        policyOverrides: sourcePolicy.policyOverrides },
    });

    const tokenOptions = { ctmSessionId: crypto.randomUUID(), aliases: [routeId], ttlMs: 1_800_000, generation: 1,
      modelId, routeId, harness: 'codex-cli', policyRevision: 'provider-transition-quality-v1',
      capabilityRevision: selected.capabilityRevision, capabilityBasis: selected.capabilityBasis,
      policy: { revision: 'provider-transition-quality-v1', maxProviderRequests: 128, maxOutputTokensTotal: 256000,
        maxOutputTokensPerRequest: POLICY_MAX_OUTPUT_TOKENS_PER_REQUEST,
        maxConsecutiveTruncationsNoAction: 2, deadlineMs: 1800000 }, dataDir: path.join(world, '.budget') };
    routes.setRoutes([selected.routeContract]);
    const installedRoute = routes.getRoute(routeId);
    if (!installedRoute || !installedRoute.metadataAvailable || installedRoute.metadataRevision !== selected.row.metadata_revision) {
      throw new Error('production proxy refused the selected route deployment contract');
    }
    workerToken = await workerTokens.mintWorkerToken(tokenOptions);
    const server = await oauthProxy.start({ port: proxyPort, host: '127.0.0.1', adminSecret: crypto.randomBytes(32).toString('hex'),
      resolveOauthToken: async () => '' });
    stopProxy.push(() => new Promise((resolve) => server.close(resolve)));
    const forkReceipt = await control.forkCheckpoint({ sourceThreadId, lastTurnId: historySnapshot.checkpoint.id,
      sourceGeneration: historySnapshot.generation },
      { signal: abort.signal, targetAuthToken: workerToken });
    report.targetThreadId = forkReceipt.targetThreadId;
    const restored = forkReceipt.restoredCheckpoint;
    if (restored?.turnId !== historySnapshot.checkpoint.id || restored?.status !== 'completed') {
      throw Object.assign(new Error('native cold-resume receipt does not verify the qualified completed source checkpoint'), { code: 'native_checkpoint_receipt_mismatch' });
    }
    report.nativeCheckpointReceipt = { turnId: restored.turnId, status: restored.status,
      adapterVersion: forkReceipt.adapterVersion, coldResumeVerified: forkReceipt.coldResumeVerified };
    const checkpointRollout = sourceHarness.rolloutFiles().find((file) => file.events.some((event) => event.payload?.id === forkReceipt.targetThreadId || event.thread_id === forkReceipt.targetThreadId));
    if (!checkpointRollout) throw Object.assign(new Error('native fork checkpoint rollout is unavailable'), { code: 'native_checkpoint_rollout_missing' });
    const targetPrefixBefore = readQualifiedPrefix(checkpointRollout.file, { threadId: forkReceipt.targetThreadId,
      homeDir: sourceHarness.root, codexHome: sourceHarness.home });
    const sourceAncestryBefore = verifyInheritedPrefix(targetPrefixBefore, sourcePrefix, sourceBytes,
      sourceThreadId, historySnapshot.checkpoint.id);
    const checkpointMeta = targetPrefixBefore.records.find((event) => event.type === 'session_meta'
      && String(event.payload?.id || '').toLowerCase() === forkReceipt.targetThreadId.toLowerCase())?.payload;
    if (!checkpointMeta || !sameRealPath(checkpointMeta.cwd, candidateDir)) {
      throw Object.assign(new Error('native fork checkpoint did not retain the candidate task workspace cwd'), { code: 'target_checkpoint_cwd_mismatch' });
    }
    report.targetCheckpointCwd = checkpointMeta.cwd;
    report.targetPrefixProof = { logicalThreadId: targetPrefixBefore.logicalThreadId, rolloutId: targetPrefixBefore.rolloutId,
      sourceRolloutId: sourceAncestryBefore.ancestry.rolloutId, sourcePrefixDigest: sourceAncestryBefore.ancestry.digest,
      sourcePrefixByteOffset: sourceAncestryBefore.ancestry.byteOffset, sourceCheckpointId: sourceAncestryBefore.summary.checkpoint.id };
    report.sourceUnchangedAfterFork = sourceHarness.rolloutFiles().some((file) => file.file === rollout.file && file.sha256 === rollout.sha256);
    if (!report.sourceUnchangedAfterFork) throw new Error('native source rollout changed during fork or cold resume');

    const beforeCandidate = digests(candidateDir);
    report.baselineDigests = beforeCandidate;
    report.budgetBefore = workerTokens.budgetSnapshot(workerToken);
    const targetPrompt = `${fixture.brief}\n\nUse the synthetic history decisions in the resumed conversation to guide the implementation. Implement only the four modules in the prepared task directory.\n\n${history.decisions.join('\n')}`;
    const productionProviderArgs = codexWorkerProviderArgs({ proxyPort, alias: routeId, model: modelId, modelCatalogPath: preparedProfile.catalogPath });
    const providerArgs = [];
    for (let index = 0; index < productionProviderArgs.length; index += 1) {
      if (productionProviderArgs[index] === '-c' && productionProviderArgs[index + 1] === 'approval_policy="never"') { index += 1; continue; }
      providerArgs.push(productionProviderArgs[index]);
    }
    const policyArgs = ['-c', `approval_policy=${JSON.stringify(sourcePolicy.approvalPolicy)}`,
      '-c', `sandbox_mode=${JSON.stringify(sourcePolicy.sandboxMode)}`,
      ...Object.entries(sourcePolicy.policyOverrides).flatMap(([key, value]) => ['-c', `${key}=${JSON.stringify(value)}`])];
    const targetArgs = ['exec', 'resume', forkReceipt.targetThreadId, '--json', '--skip-git-repo-check',
      ...providerArgs, ...policyArgs, '-'];
    const targetRun = await runChild(CODEX, targetArgs, { cwd: candidateDir,
      env: { PATH: process.env.PATH, HOME: sourceHarness.root, CODEX_HOME: sourceHarness.home, TMPDIR: world, CTM_WORKER_TOKEN: workerToken },
      timeoutMs: 1_800_000, evidencePath: targetOutput, input: targetPrompt });
    const binding = workerTokens.workerBinding(workerToken);
    report.target = { exitCode: targetRun.code, signal: targetRun.signal, requestedModel: modelId,
      codexReportedModel: null, proxyBoundModel: binding?.modelId || null,
      proxyBoundRoute: binding?.routeId || null,
      outputTailBytes: Buffer.byteLength(targetRun.stdout) + Buffer.byteLength(targetRun.stderr) };
    report.budgetAfter = workerTokens.budgetSnapshot(workerToken);
    const targetRollout = sourceHarness.rolloutFiles().find((file) => file.events.some((event) => event.payload?.id === forkReceipt.targetThreadId || event.thread_id === forkReceipt.targetThreadId));
    const targetAfterMeta = targetRollout?.events.find((event) => event.type === 'session_meta')?.payload;
    const targetPrefixAfter = targetRollout ? readQualifiedPrefix(targetRollout.file, { threadId: forkReceipt.targetThreadId,
      homeDir: sourceHarness.root, codexHome: sourceHarness.home }) : null;
    const sourceAncestryAfter = verifyInheritedPrefix(targetPrefixAfter, sourcePrefix, sourceBytes,
      sourceThreadId, historySnapshot.checkpoint.id);
    report.targetNativeCwdUnchanged = !!targetAfterMeta && sameRealPath(targetAfterMeta.cwd, report.targetCheckpointCwd)
      && targetPrefixAfter.logicalThreadId === forkReceipt.targetThreadId.toLowerCase()
      && sourceAncestryAfter.ancestry.digest === report.targetPrefixProof.sourcePrefixDigest
      && sourceAncestryAfter.ancestry.byteOffset === report.targetPrefixProof.sourcePrefixByteOffset;
    const codexUsage = targetRollout ? codexUsageFromRollout(targetRollout.events, forkReceipt.targetThreadId) : [];
    const budgetJournal = readBudgetJournal(tokenOptions.dataDir, tokenOptions.ctmSessionId, tokenOptions.generation);
    report.proxyTelemetry = budgetJournal;
    report.targetUsage = { actualTargetGatewayInputTokens: budgetJournal.actualGatewayInputTokens,
      codexTurnUsage: codexUsage, knownOutputTokens: report.budgetAfter?.knownOutputTokens ?? null,
      requestCount: budgetJournal.requestCount, unknownUsageRequests: report.budgetAfter?.unknownUsageRequests ?? null };
    const targetContext = targetRollout?.events.findLast((event) => event.type === 'turn_context')?.payload;
    const targetMeta = targetRollout?.events.find((event) => event.type === 'session_meta')?.payload;
    report.target.codexReportedModel = targetContext?.model || targetContext?.model_id || targetMeta?.model || null;
    const toolTypes = targetRollout ? [...new Set(targetRollout.events
      .filter((event) => event.type === 'response_item' && typeof event.payload?.type === 'string')
      .map((event) => event.payload.type))].sort() : [];
    report.toolEvidence = { changedModules: null, codexRolloutFound: Boolean(targetRollout), itemTypes: toolTypes };
    const candidateResult = await runChild('npm', ['test'], { cwd: candidateDir,
      env: { PATH: process.env.PATH, HOME: sourceHarness.root, CODEX_HOME: sourceHarness.home, TMPDIR: os.tmpdir(), ...brokerEnvironment() },
      timeoutMs: 300000, evidencePath: path.join(evidenceDir, 'candidate-tests.log') });
    const candidateCounts = parseCandidateTestCounts(candidateResult.stdout);
    const passCount = candidateCounts.pass || '0';
    const failCount = candidateCounts.fail || 'unknown';
    const totalCount = candidateCounts.tests || 'unknown';
    report.candidate = { exitCode: candidateResult.code, tests: totalCount, pass: Number(passCount), fail: failCount,
      files: fs.readdirSync(path.join(candidateDir, 'lib')).sort(), digests: Object.fromEntries(fs.readdirSync(path.join(candidateDir, 'lib')).map((name) => [name, digestFile(path.join(candidateDir, 'lib', name))])) };
    const afterCandidate = digests(candidateDir);
    report.finalDigests = afterCandidate;
    report.immutableFilesIntact = JSON.stringify(beforeCandidate) === JSON.stringify(afterCandidate);
    const sourceAfter = sourceHarness.rolloutFiles().find((file) => file.file === rollout.file);
    report.sourceUnchanged = !!sourceAfter && sourceAfter.sha256 === rollout.sha256;
    const treeAfter = snapshotTree(candidateDir);
    const changed = changedPaths(candidateTreeBefore, treeAfter);
    report.candidate.changedFiles = changed;
    report.candidate.onlyAllowedModuleEdits = changed.every((name) => /^lib\/(ledger|queue|retry|worker)\.cjs$/.test(name));
    report.toolEvidence.changedModules = changed.filter((name) => /^lib\/(ledger|queue|retry|worker)\.cjs$/.test(name));
    report.status = targetRun.code === 0 && report.target.proxyBoundModel === modelId && report.target.proxyBoundRoute === routeId
      && Boolean(targetRollout)
      && report.targetNativeCwdUnchanged
      && candidateResult.code === 0 && totalCount === '27' && Number(passCount) === 27
      && failCount === '0' && report.immutableFilesIntact && report.sourceUnchangedAfterFork && report.sourceUnchanged
      && report.candidate.onlyAllowedModuleEdits
      ? 'qualification-run-complete' : 'qualification-run-failed';
    writeReport();
    return Object.freeze({ ...report, evidenceDir, summaryPath, candidateDir });
  } catch (error) {
    report.status = 'blocked';
    report.blockers.push(safeError(error));
    writeReport();
    throw Object.assign(new Error(`${safeError(error).code || 'quality_runner_blocked'}: ${safeError(error).message}`), { code: safeError(error).code || 'quality_runner_blocked', reportPath: summaryPath });
  } finally {
    abort.abort();
    if (workerToken) {
      try { await workerTokens.revokeWorkerToken(workerToken); } catch { /* exact token revocation is attempted; avoid retaining it in evidence */ }
    }
    if (routes.routeCount() > 1) routes.resetRoutes();
    for (const cleanup of harnessCleanups.reverse()) {
      try { await cleanup(); } catch { /* continue closing owned resources */ }
    }
    for (const cleanup of stopProxy.reverse()) {
      try { await cleanup(); } catch { /* continue closing owned resources */ }
    }
    void harness;
    report.durationMs = Date.now() - startedAt;
    writeReport();
  }
}

async function runProviderTransitionQuality(options = {}) {
  if (options.optIn !== true) throw new Error('explicit opt-in required: pass optIn: true to authorize real target provider inference');
  assertExplicitSelection(options.routeId, options.modelId);
  const devMemdaUrl = String(options.devMemdaUrl || '');
  const routeId = String(options.routeId || '');
  const modelId = String(options.modelId || '');
  const evidenceDir = String(options.evidenceDir || '');
  assertLoopbackDevUrl(devMemdaUrl);
  if (!path.isAbsolute(evidenceDir)) throw new TypeError('evidenceDir must be an absolute ignored evidence directory');
  const child = spawn(process.execPath, [__filename, '--isolated-run'], {
    cwd: REPO_ROOT,
    env: { PATH: process.env.PATH || '/usr/bin:/bin', TMPDIR: os.tmpdir(), LANG: process.env.LANG || 'C',
      CTM_PROVIDER_QUALITY_RUN: '1', ...brokerEnvironment() },
    stdio: ['pipe', 'ignore', 'ignore'], detached: process.platform !== 'win32',
  });
  const input = JSON.stringify({ devMemdaUrl, routeId, modelId, evidenceDir });
  const finished = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  child.stdin.end(input);
  const timeout = setTimeout(() => {
    try { if (process.platform !== 'win32') process.kill(-child.pid, 'SIGTERM'); else child.kill('SIGTERM'); }
    catch { /* isolated child exited */ }
  }, 1_920_000);
  let outcome;
  try { outcome = await finished; } finally { clearTimeout(timeout); }
  const summaryPath = path.join(evidenceDir, 'quality-summary.json');
  if (!fs.existsSync(summaryPath)) throw new Error(`isolated quality runner exited ${outcome.code ?? outcome.signal} without a safe summary`);
  const result = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
  if (outcome.code !== 0 || result.status !== 'qualification-run-complete') {
    throw Object.assign(new Error(`qualification runner status: ${result.status}`), { code: result.blockers?.[0]?.code || 'quality_runner_failed', reportPath: summaryPath });
  }
  return Object.freeze({ ...result, evidenceDir, summaryPath });
}

if (require.main === module && process.argv[2] === '--isolated-run') {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { raw += chunk; if (raw.length > 16_384) process.exitCode = 78; });
  process.stdin.on('end', async () => {
    if (process.env.CTM_PROVIDER_QUALITY_RUN !== '1' || process.exitCode === 78) process.exit(78);
    let input;
    try { input = JSON.parse(raw); } catch { process.exit(78); }
    try { await _runProviderTransitionQuality({ ...input, optIn: true }); }
    catch { process.exitCode = 1; }
  });
}

module.exports = { runProviderTransitionQuality, assertExplicitSelection, parseCandidateTestCounts };
