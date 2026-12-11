#!/usr/bin/env node
'use strict';

// OPTIONAL DIAGNOSTIC: one repeatable way to produce the evidence record a row of
// packages/ctm/lib/codex-harness-qualification.js's CODEX_QUALIFIED_VERSIONS carries.
// Before this script, measuring 0.163.0 took four ad-hoc commands (catalog probe ×2, rollout
// census, tag diff) that had to be retyped.
//
// Running this is NOT an admission step, and its exit status is NOT a release gate: CTM installs,
// switches to and runs a Codex version without a row here, and no registry release needs one. What
// it does is report, concretely, what the installed binary does — catalog echo, rollout record
// shapes, the production history scan — so a real incompatibility is found by running the code
// rather than by asking a list. Its exit codes still fail loudly on a concrete mismatch (a catalog
// echo that does not match, a record shape the scanner refuses) and it never reports a history it
// did not measure: an unmeasured history is exit 5, not a pass.
//
// READ-ONLY. It never writes inside the repository, never touches the user's HOME, ~/.codex
// or CODEX_HOME (both are pointed at a scratch dir under os.tmpdir() for the probe child,
// by design), never reads a provider transcript outside the directory it is handed, and
// never speaks to ports 3456/3457.
//
// usage:
//   node tools/qualify-codex.js <codex-binary> [--rollouts <dir>] [--ref-repo <path> --from <tag>] [--json]
//
// 1. version   : `<binary> --version`, parsed for /\d+\.\d+\.\d+/ (the same read CTM's launch
//                path does, lib/harness-model-profile.js _probeVersion)
// 2. catalog   : CTM's own routed Codex catalog (lib/codex-worker-model-catalog.js) written to
//                a scratch dir, then `<binary> debug models -c model_catalog_json=<scratch>`
//                with HOME/CODEX_HOME pointed at a scratch home; the printed entry for the
//                probe slug is checked with the SAME assertCatalogEcho the launch path uses
// 3. rollouts  : census of the newest 400 *.jsonl rollouts under --rollouts, keyed by
//                session_meta.payload.cli_version (record types, encrypted_content on
//                non-reasoning response items); the probe version's type set minus the latest
//                qualified version's set is `newRecordTypes`
// 4. history   : found by running the code. The rollout census above
//                counts record TYPES, so it reported "no new record types" for 0.163.0 while CTM's
//                history scanner refused 100% of real `thread_settings_applied` records because of
//                the KEYS inside a known type. This step runs the PRODUCTION read path -- the
//                native prefix reader plus summarizeCodexHistoryRecords -- over up to 200 real
//                rollouts written by the probed version, and fails on any schema-class refusal. A
//                version with no rollouts of its own is never passed vacuously (`history:
//                unmeasured`).
// 5. ref-repo  : `git diff --stat <from> rust-v<version> -- <the four contract surfaces>` when
//                both refs resolve in --ref-repo
//
// exit 0 ok · 2 the catalog probe failed (name the mismatch) ·
// 3 the rollouts show new record types (the scanner needs review) ·
// 4 the production history scan refused a schema-class record (the scanner needs review) ·
// 5 --rollouts was given but no rollout of the probed version was found (unmeasured) ·
// 6 scanned history has a non-schema incomplete result ·
// 1 usage or other error.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { execFile } = require('node:child_process');

// Literal relative specifiers on purpose: a computed (path.join'd) require is a dynamic site
// for tools/dynamic-require-lint.js and for tools/test-impact-graph.js's planner walk.
const { buildRoutedCodexModelCatalog, loadBaseInstructions } = require('../packages/ctm/lib/codex-worker-model-catalog');
const { resolveRoutedModelProfile } = require('../packages/ctm/lib/routed-model-profile');
const { workerCompactionArgs } = require('../packages/ctm/lib/worker-context-policy');
const { assertCatalogEcho, CATALOG_ECHO_KEYS } = require('../packages/ctm/lib/harness-model-profile');
const { CODEX_QUALIFIED_VERSIONS, LATEST_QUALIFIED_CODEX_VERSION } = require('../packages/ctm/lib/codex-harness-qualification');
const { compareSemver } = require('../packages/ctm/lib/semver-compare');
const { readNativeHistoryPrefix } = require('../packages/ctm/lib/codex-native-history-prefix');
const { summarizeCodexHistoryRecords } = require('../packages/ctm/lib/history-transition-read-op');

// The slug the probe catalog deploys. It is not a model any launcher may resolve: it exists
// only inside the scratch catalog this script writes (step 2).
const PROBE_MODEL = 'qualify-probe';
// A routed Codex catalog's window and compaction threshold now come from a deployment profile, never a literal. This fixed
// probe row pins the SAME numbers the probe echoed before the profile seam -- context_window
// 272000 and auto_compact_token_limit 244800 -- so the probe's echoed/checked values (and
// tests-integration/qualify-codex.test.js's `wrote 272000 read 1`) stay true.
const PROBE_DEPLOYMENT = Object.freeze({
  version: 1, providerId: PROBE_MODEL, routeId: PROBE_MODEL, wireModelId: PROBE_MODEL,
  identityId: PROBE_MODEL, factsRevision: '0'.repeat(64), protocol: 'openai-chat',
  contextTokens: 272000, inputTokens: null, maxOutputTokens: null, limitsSource: 'deployment-override',
  sourceKey: 'qualify-probe-source', observedAt: '2026-01-01T00:00:00.000Z',
  inputModalities: ['text'], toolCalling: null, reasoningLevels: ['low', 'medium'],
});
const VERSION_TIMEOUT_MS = 5_000;
const PROBE_TIMEOUT_MS = 10_000;
// Same per-line bound the native-history prefix reader uses (lib/codex-native-history-prefix.js
// MAX_LINE): pinned Codex writes world_state records up to ~3.4 MB, so a smaller bound would
// skip every rollout. A line above it is SKIPPED here (a census, not a refusal).
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const ROLLOUT_FILE_LIMIT = 400;
// Step 4 scans at most this many rollouts OF THE PROBED VERSION. Each one is read through the
// production prefix reader (up to 64 MiB of records per file), so the cap is what keeps
// this diagnostic bounded; 200 matches the enforcement limit for the history scan.
const HISTORY_SCAN_FILE_LIMIT = 200;
// session_meta is the first line of a rollout and is measured at ~23 KiB on the 0.162.1/0.163.0
// rollouts in the Codex rollouts directory (the largest is the base instructions). 1 MiB leaves 45x
// headroom while still bounding what the version-selection read can pull off disk.
const FIRST_LINE_BYTES = 1024 * 1024;
// At most this many refusals are recorded per run; the histogram carries the full tally.
const MAX_SCHEMA_FAILURES = 20;
// The refusals that mean "a record's SCHEMA moved under the scanner". `unsupported_native_*`
// is a prefix class (events, items, record kinds); the rest are exact reasons the scanner returns
// for a record shape it does not know.
const SCHEMA_REFUSAL_REASONS = new Set([
  'native_world_state_schema_unknown', 'history_record_invalid',
  'history_thread_metadata_mismatch', 'native_history_base_schema_unknown',
]);
const SCHEMA_REFUSAL_PREFIX = 'unsupported_native_';
const PROBE_MAX_BUFFER = 4 * 1024 * 1024;
// The contract surfaces, grouped as the qualification record reports them: the catalog loader, the
// app-server protocol, and the two rollout-shape files the scanner classifies.
const REF_SURFACES = Object.freeze([
  Object.freeze({ label: 'models-manager', paths: Object.freeze(['codex-rs/models-manager']) }),
  Object.freeze({ label: 'app-server-protocol/v2', paths: Object.freeze(['codex-rs/app-server-protocol/src/protocol/v2']) }),
  Object.freeze({ label: 'models.rs+compact.rs', paths: Object.freeze(['codex-rs/protocol/src/models.rs', 'codex-rs/protocol/src/models/', 'codex-rs/core/src/compact.rs']) }),
]);
const EXIT = Object.freeze({
  ok: 0, usage: 1, catalogProbeFailed: 2, newRecordTypes: 3, historySchemaRefused: 4, historyUnmeasured: 5, historyIncomplete: 6,
});
// Reviewed names that the production scanner already validates: AdditionalTools has a strict
// envelope with intentionally opaque tool schemas; agent_message is validated as a portable
// message item; inter_agent metadata requires exactly { trigger_turn: boolean };
// configuration_update is the harness-authored reasoning-configuration control record whose exact
// shape lib/codex-configuration-history.js defines (Envelope { type: response_item,
// payload: { type: configuration_update, reasoning: { effort: string } }, metadata:
// { harness_authored_configuration: true } }), classified as its own `native-configuration-update`
// history kind. These names are source-backed by Codex rollout shapes (additional_tools/
// agent_message/inter_agent rust-v0.164.0, configuration_update rust-v0.165.0); they are evidence,
// not approval.
const REVIEWED_NEW_RECORD_TYPES = new Set([
  'additional_tools', 'agent_message', 'inter_agent_communication_metadata', 'configuration_update',
]);

class UsageError extends Error {}

function usage() {
  return [
    'usage: node tools/qualify-codex.js <codex-binary> [--rollouts <dir>] [--ref-repo <path> --from <tag>] [--json]',
    '  <codex-binary>   the installed Codex CLI to measure (e.g. /opt/homebrew/bin/codex)',
    '  --rollouts <dir> a Codex sessions directory to census (record types + the production history scan)',
    '  --ref-repo <dir> a checkout of openai/codex to diff the contract surfaces in (needs --from)',
    '  --from <tag>     the release tag to diff from (e.g. rust-v0.162.1)',
    '  --json           print the evidence record as one compact JSON line',
    '',
    '  Optional diagnostic evidence: nothing here admits or blocks a Codex version, and no new',
    '  table row is required to install or run one. A nonzero exit reports a concrete mismatch.',
    '',
  ].join('\n');
}

// The callback form on purpose: like lib/harness-model-profile.js, the test suite's hermetic
// preload re-wraps child_process.execFile and drops util.promisify.custom.
function execFileAsync(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
  });
}

function parseArgs(argv) {
  const parsed = { help: false, binary: null, rollouts: null, refRepo: null, from: null, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') { parsed.help = true; continue; }
    if (arg === '--json') { parsed.json = true; continue; }
    if (arg === '--rollouts' || arg === '--ref-repo' || arg === '--from') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value`);
      index += 1;
      if (arg === '--rollouts') parsed.rollouts = value;
      else if (arg === '--ref-repo') parsed.refRepo = value;
      else parsed.from = value;
      continue;
    }
    if (arg.startsWith('-')) throw new UsageError(`unknown option ${arg}`);
    if (parsed.binary) throw new UsageError(`unexpected argument ${arg}`);
    parsed.binary = arg;
  }
  if ((parsed.refRepo && !parsed.from) || (parsed.from && !parsed.refRepo)) {
    throw new UsageError('--ref-repo and --from must be given together');
  }
  if (!parsed.help && !parsed.binary) throw new UsageError('a codex binary path is required');
  return parsed;
}

// Step 1: the measured version. A binary that cannot be run, or that prints no version, is a
// usage error: there is nothing to measure (never substitute another binary).
async function readVersion(binary) {
  const { stdout, stderr } = await execFileAsync(binary, ['--version'], {
    encoding: 'utf8', timeout: VERSION_TIMEOUT_MS, windowsHide: true,
  });
  const version = String(stdout || stderr || '').match(/\d+\.\d+\.\d+/)?.[0];
  if (!version) throw new UsageError(`${binary} --version printed no version`);
  return version;
}

// Step 2: CTM's own catalog, read back by the installed Codex from a scratch
// HOME/CODEX_HOME, checked with the very assertion the launch path runs. Read-only for the
// user: nothing here opens ~/.codex or the server's HOME.
async function probeCatalog({ binary, scratchRoot }) {
  const result = { ok: false, entryKeys: [], checkedKeys: [...CATALOG_ECHO_KEYS], error: null };
  const baseInstructions = await loadBaseInstructions();
  // Resolve the probe's window/compaction from its deployment profile, the same seam
  // a real routed worker uses, so the probe exercises the production shape (not a literal).
  const profile = resolveRoutedModelProfile(PROBE_DEPLOYMENT, {
    routeId: PROBE_MODEL, providerId: PROBE_MODEL, wireModelId: PROBE_MODEL, harness: 'codex-cli',
    compactAt: workerCompactionArgs('codex').catalog.auto_compact_token_limit,
  });
  const catalog = buildRoutedCodexModelCatalog({ model: PROBE_MODEL, baseInstructions, profile });
  const catalogPath = path.join(scratchRoot, 'probe-catalog.json');
  const probeHome = path.join(scratchRoot, 'probe-home');
  await fs.promises.mkdir(probeHome, { recursive: true, mode: 0o700 });
  await fs.promises.writeFile(catalogPath, JSON.stringify(catalog), { mode: 0o600 });
  let stdout = '';
  try {
    const run = await execFileAsync(binary, ['debug', 'models', '-c', `model_catalog_json=${JSON.stringify(catalogPath)}`], {
      encoding: 'utf8',
      // HOME and CODEX_HOME are the only keys overridden: the rest of the environment is the
      // caller's, exactly as CTM launches Codex. Nothing in this script reads the user's HOME.
      env: { ...process.env, HOME: probeHome, CODEX_HOME: probeHome },
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: PROBE_MAX_BUFFER,
      windowsHide: true,
    });
    stdout = String(run.stdout || '');
  } catch (error) {
    result.error = `probe could not run: ${String(error?.message || error)}`;
    return result;
  }
  // Codex prints a warning line before the catalog: take the first
  // stdout line that starts with `{`, never line 0.
  const line = stdout.split(/\r?\n/).map((entry) => entry.trim()).find((entry) => entry.startsWith('{'));
  if (!line) {
    result.error = 'probe printed no JSON catalog';
    return result;
  }
  let parsed = null;
  try {
    parsed = JSON.parse(line);
  } catch (error) {
    result.error = `probe printed JSON that did not parse: ${String(error?.message || error)}`;
    return result;
  }
  const models = Array.isArray(parsed?.models) ? parsed.models : [];
  const entry = models.find((model) => model && model.slug === PROBE_MODEL);
  if (!entry) {
    result.error = `probe listed no entry for ${PROBE_MODEL}`;
    return result;
  }
  result.entryKeys = Object.keys(entry).sort();
  try {
    assertCatalogEcho(entry, catalog.models[0]);
    result.ok = true;
  } catch (error) {
    result.error = String(error?.message || error);
  }
  return result;
}

function listRolloutFiles(dir, limit) {
  const found = [];
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries = null;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (error) {
      throw new UsageError(`cannot read the rollouts directory ${current}: ${String(error?.message || error)}`);
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) { stack.push(full); continue; }
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      let stat = null;
      try {
        stat = fs.statSync(full);
      } catch {
        // expected: a rollout that vanished between readdir and stat is simply not in the census
        continue;
      }
      found.push({ file: full, mtimeMs: stat.mtimeMs });
    }
  }
  // Newest by mtime (the census window); the path breaks an mtime tie deterministically.
  found.sort((a, b) => b.mtimeMs - a.mtimeMs || a.file.localeCompare(b.file));
  return found.slice(0, limit);
}

function emptyVersionCensus() {
  return { files: 0, records: 0, skippedOversizedLines: 0, recordTypes: {}, responseItemTypes: {}, encryptedContentOnNonReasoning: 0 };
}

// One rollout file, streamed: a rollout can be >1 GiB, so nothing is read whole. The top-level
// record type and the response_item payload type are counted in SEPARATE buckets, so a
// payload type can never be confused with an envelope type.
async function censusRolloutFile(file) {
  let cliVersion = null;
  const topLevel = new Map();
  const payloadTypes = new Map();
  let oversized = 0;
  let encryptedOnNonReasoning = 0;
  let records = 0;
  const lines = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of lines) {
    if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) { oversized += 1; continue; }
    let record = null;
    try {
      record = JSON.parse(line);
    } catch {
      // expected: a rollout's last line can be a partial write while the session is live
      continue;
    }
    if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
    records += 1;
    const type = typeof record.type === 'string' ? record.type : '(none)';
    topLevel.set(type, (topLevel.get(type) || 0) + 1);
    const payload = record.payload && typeof record.payload === 'object' ? record.payload : {};
    // The version is the file's own claim, from its session_meta line (the census is keyed by
    // session_meta.payload.cli_version) -- never the probe binary's version.
    if (type === 'session_meta' && typeof payload.cli_version === 'string' && payload.cli_version) {
      cliVersion = payload.cli_version;
    }
    if (type !== 'response_item') continue;
    const payloadType = typeof payload.type === 'string' ? payload.type : '(none)';
    payloadTypes.set(payloadType, (payloadTypes.get(payloadType) || 0) + 1);
    // The 0.163.0 models.rs change added an OPTIONAL encrypted_content to non-reasoning items;
    // the census is what proves whether that binary actually writes it.
    if (payloadType !== 'reasoning' && payload.encrypted_content !== undefined && payload.encrypted_content !== null) {
      encryptedOnNonReasoning += 1;
    }
  }
  return { cliVersion, records, oversized, encryptedOnNonReasoning, topLevel, payloadTypes };
}

// Step 3: the rollout-shape census. A version whose type set carries a name the
// latest qualified version never wrote is `newRecordTypes` — the scanner
// (lib/history-transition-read-op.js) must be reviewed before that version can be added.
async function censusRollouts({ dir, version, baselineVersion }) {
  const files = listRolloutFiles(dir, ROLLOUT_FILE_LIMIT);
  const byVersion = new Map();
  for (const { file } of files) {
    const scanned = await censusRolloutFile(file);
    const key = scanned.cliVersion || '(no cli_version)';
    const bucket = byVersion.get(key) || emptyVersionCensus();
    bucket.files += 1;
    bucket.records += scanned.records;
    bucket.skippedOversizedLines += scanned.oversized;
    bucket.encryptedContentOnNonReasoning += scanned.encryptedOnNonReasoning;
    for (const [type, count] of scanned.topLevel) {
      if (type === 'response_item') continue;
      bucket.recordTypes[type] = (bucket.recordTypes[type] || 0) + count;
    }
    for (const [type, count] of scanned.payloadTypes) {
      bucket.responseItemTypes[type] = (bucket.responseItemTypes[type] || 0) + count;
    }
    byVersion.set(key, bucket);
  }
  const typeSet = (entry) => (entry
    ? [...new Set([...Object.keys(entry.recordTypes), ...Object.keys(entry.responseItemTypes)])].sort()
    : []);
  const current = byVersion.get(version) || null;
  const baseline = byVersion.get(baselineVersion) || null;
  const baselineTypes = new Set(typeSet(baseline));
  const currentTypes = typeSet(current);
  // LATEST_QUALIFIED_CODEX_VERSION is the right baseline for a NEW version, but re-running this
  // for a version already in the table (as the 0.163.0 qualification did) would compare it against itself.
  // So the record also carries the comparison against the newest qualified row BELOW the probe
  // version, which is the one a re-run actually reads. The exit gate stays on `newRecordTypes`.
  const previousVersion = Object.keys(CODEX_QUALIFIED_VERSIONS)
    .filter((candidate) => compareSemver(candidate, version) < 0)
    .sort((a, b) => compareSemver(b, a))[0] || null;
  const previousTypes = new Set(typeSet(previousVersion ? byVersion.get(previousVersion) : null));
  return {
    dir: path.resolve(dir),
    fileLimit: ROLLOUT_FILE_LIMIT,
    lineByteLimit: MAX_LINE_BYTES,
    filesScanned: files.length,
    currentVersion: version,
    currentVersionFiles: current ? current.files : 0,
    currentVersionTypes: currentTypes,
    currentVersionEncryptedContentOnNonReasoning: current ? current.encryptedContentOnNonReasoning : 0,
    baselineVersion,
    baselineIsCurrentVersion: baselineVersion === version,
    baselineVersionFiles: baseline ? baseline.files : 0,
    baselineVersionTypes: typeSet(baseline),
    // In this census window only: what the probe version wrote that the newest qualified row never did.
    newRecordTypes: currentTypes.filter((type) => !baselineTypes.has(type)),
    previousQualifiedVersion: previousVersion,
    previousQualifiedVersionFiles: previousVersion && byVersion.get(previousVersion) ? byVersion.get(previousVersion).files : 0,
    newRecordTypesVsPreviousQualified: previousVersion ? currentTypes.filter((type) => !previousTypes.has(type)) : null,
    versions: Object.fromEntries([...byVersion.entries()].sort((a, b) => b[1].files - a[1].files)),
  };
}

// The first line of a rollout is its session_meta record, and it is the only line step 4 needs to
// pick the rollouts of the probed version (a rollout can be >1 GiB, so nothing else is read here).
// A file whose first line is missing, oversized-past-the-buffer or not JSON is simply not a
// candidate -- the census above is where unreadable rollouts are reported.
function readFirstRecordSync(file) {
  const buffer = Buffer.allocUnsafe(FIRST_LINE_BYTES);
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, read).toString('utf8');
    const newline = text.indexOf('\n');
    const parsed = JSON.parse(newline === -1 ? text : text.slice(0, newline));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    // expected: a rollout that vanished, is empty, or whose first line is a partial write is not a
    // candidate for the history scan
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* expected: the fd is already gone if the file was unlinked */ }
    }
  }
}

// The newest HISTORY_SCAN_FILE_LIMIT rollouts of the probed version, taken from the same newest-400
// window the census walks (ROLLOUT_FILE_LIMIT), in the same order.
function selectRolloutsForVersion(files, version) {
  const selected = [];
  for (const { file } of files) {
    if (selected.length >= HISTORY_SCAN_FILE_LIMIT) break;
    const meta = readFirstRecordSync(file);
    if (!meta || meta.type !== 'session_meta') continue;
    const payload = meta.payload && typeof meta.payload === 'object' ? meta.payload : {};
    if (payload.cli_version !== version) continue;
    selected.push({ file, threadId: typeof payload.id === 'string' ? payload.id : '' });
  }
  return selected;
}

// The reasons that mean a record's SCHEMA moved under the scanner. Everything else
// (a rollout cut short, a >64 MiB prefix, an unowned rollout) is a measurement limit, not drift.
function isSchemaRefusal(reason) {
  return typeof reason === 'string'
    && (reason.startsWith(SCHEMA_REFUSAL_PREFIX) || SCHEMA_REFUSAL_REASONS.has(reason));
}

// One rollout through the PRODUCTION read path: the same prefix reader and the same scanner a real
// history hand-off runs. `storageRoots` must be the realpath of the sessions directory itself --
// resolveRoots (lib/codex-native-history-prefix.js) only accepts an explicit root that IS its own
// canonical path.
function scanRolloutHistory({ file, threadId, storageRoot }) {
  const prefix = readNativeHistoryPrefix(file, { expectedThreadId: threadId, storageRoots: [storageRoot] });
  if (!prefix.ok) return prefix.reason || 'unknown';
  const summary = summarizeCodexHistoryRecords(prefix.records, {
    threadId, generation: 'qualify', lineageThreadIds: prefix.lineageIds,
  });
  return summary.complete ? 'complete' : (summary.reason || 'unknown');
}

// Step 4. The census above keys by record TYPE, which is why 0.163.0 passed it
// while every real `thread_settings_applied` was refused for the keys INSIDE a known type. This
// step measures the refusal, not the type name, and refuses to pass vacuously: zero rollouts of
// the probed version is `historyUnmeasured`, never a silent ok.
function historyScanRollouts({ dir, version }) {
  const selected = selectRolloutsForVersion(listRolloutFiles(dir, ROLLOUT_FILE_LIMIT), version);
  let storageRoot;
  try {
    storageRoot = fs.realpathSync(dir);
  } catch (error) {
    throw new UsageError(`cannot resolve the rollouts directory ${dir}: ${String(error?.message || error)}`);
  }
  const histogram = {};
  const schemaFailures = [];
  for (const { file, threadId } of selected) {
    const reason = scanRolloutHistory({ file, threadId, storageRoot });
    histogram[reason] = (histogram[reason] || 0) + 1;
    if (isSchemaRefusal(reason) && schemaFailures.length < MAX_SCHEMA_FAILURES) {
      schemaFailures.push({ file: path.basename(file), reason });
    }
  }
  return { filesScanned: selected.length, histogram, schemaFailures };
}

function formatHistogram(histogram) {
  const entries = Object.entries(histogram).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return entries.length ? entries.map(([reason, count]) => `${reason}=${count}`).join(', ') : 'no rollouts scanned';
}

async function resolveRef(repo, ref) {
  try {
    const { stdout } = await execFileAsync('git', ['-C', repo, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
      encoding: 'utf8', timeout: 10_000,
    });
    return String(stdout || '').trim() || null;
  } catch {
    // expected: the tag is simply absent from this checkout -- the caller records why and skips
    return null;
  }
}

async function gitDiffStat(repo, from, to, paths) {
  const { stdout } = await execFileAsync('git', ['-C', repo, 'diff', '--stat', from, to, '--', ...paths], {
    encoding: 'utf8', timeout: 60_000, maxBuffer: 8 * 1024 * 1024,
  });
  return String(stdout || '');
}

// Step 5: the tag diff of the contract surfaces. A missing repo/tag SKIPS the diff
// (it never fails the run): a checkout without the tags still produces the catalog + rollout
// evidence. `stat` is the exact command of the header's step 5; `surfaces` is the same diff grouped
// by contract surface, so "models-manager empty" is readable straight out of the record.
async function diffContractSurfaces({ repo, version, from }) {
  const to = `rust-v${version}`;
  const record = {
    repo: path.resolve(repo), from, to, resolved: false, reason: null, fromSha: null, toSha: null, stat: null,
    surfaces: REF_SURFACES.map((surface) => ({ label: surface.label, paths: [...surface.paths], stat: '', empty: null })),
  };
  const fromSha = await resolveRef(repo, from);
  if (!fromSha) { record.reason = `${from} does not resolve in ${repo}`; return record; }
  const toSha = await resolveRef(repo, to);
  if (!toSha) { record.reason = `${to} does not resolve in ${repo}`; return record; }
  record.resolved = true;
  record.fromSha = fromSha;
  record.toSha = toSha;
  record.stat = (await gitDiffStat(repo, from, to, REF_SURFACES.flatMap((surface) => surface.paths))).trim();
  for (const surface of record.surfaces) {
    surface.stat = (await gitDiffStat(repo, from, to, surface.paths)).trim();
    surface.empty = surface.stat === '';
  }
  return record;
}

function surfaceSummary(diff) {
  if (!diff) return 'ref-repo: not requested';
  if (!diff.resolved) return `ref-repo skipped (${diff.reason})`;
  const changed = diff.surfaces.filter((surface) => !surface.empty).map((surface) => surface.label);
  const empty = diff.surfaces.filter((surface) => surface.empty).map((surface) => surface.label);
  const parts = [];
  if (changed.length) parts.push(`${changed.join(' + ')} changed`);
  if (empty.length) parts.push(`${empty.join(' + ')} empty`);
  return `ref-repo ${diff.from}..${diff.to}: ${parts.join(', ') || 'no change on the contract surfaces'}`;
}

function evidenceLine(record) {
  const probe = record.catalogProbe;
  const parts = [probe.ok
    ? `catalog probe ok (${probe.entryKeys.length} entry keys, ${probe.checkedKeys.length} checked)`
    : `catalog probe FAILED (${probe.error})`];
  if (record.rollouts) {
    const rollouts = record.rollouts;
    // A re-run for an already-qualified version compares it against itself; name the row BELOW it
    // too, which is the comparison that matters for such a version.
    const reRun = rollouts.baselineIsCurrentVersion && rollouts.previousQualifiedVersion;
    const previous = reRun
      ? ` (vs ${rollouts.previousQualifiedVersion}: ${rollouts.newRecordTypesVsPreviousQualified.length
        ? `NEW ${rollouts.newRecordTypesVsPreviousQualified.join(', ')}` : 'subset'})`
      : '';
    parts.push(`rollouts: ${rollouts.filesScanned} file(s), ${rollouts.currentVersionFiles} on ${record.version}, `
      + `${rollouts.currentVersionEncryptedContentOnNonReasoning} encrypted_content on non-reasoning items, `
      + (rollouts.newRecordTypes.length
        ? `NEW record types outside ${rollouts.baselineVersion}: ${rollouts.newRecordTypes.join(', ')}`
        : `record types subset of ${rollouts.baselineVersion}`)
      + previous);
  }
  // The production history scan is reported even when it measured nothing, so an
  // absent rollout dir can never read as "measured clean".
  if (record.historyScan) {
    const scan = record.historyScan;
    if (scan.filesScanned === 0) {
      parts.push(`history: unmeasured (0 rollouts of ${record.version})`);
    } else {
      parts.push(`history: ${scan.filesScanned} rollout(s) of ${record.version}, ${formatHistogram(scan.histogram)}`
        + (scan.schemaFailures.length ? `, ${scan.schemaFailures.length} schema refusal(s)` : ''));
    }
  }
  parts.push(surfaceSummary(record.refRepoDiff));
  return `codex ${record.version}; ${parts.join('; ')}`;
}

async function run(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(usage());
    return EXIT.ok;
  }
  const version = await readVersion(args.binary);
  const scratchRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'qualify-codex-'));
  let catalogProbe = null;
  try {
    catalogProbe = await probeCatalog({ binary: args.binary, scratchRoot });
  } finally {
    fs.rmSync(scratchRoot, { recursive: true, force: true });
  }
  const rollouts = args.rollouts
    ? await censusRollouts({ dir: args.rollouts, version, baselineVersion: LATEST_QUALIFIED_CODEX_VERSION })
    : null;
  const historyScan = args.rollouts ? historyScanRollouts({ dir: args.rollouts, version }) : null;
  const refRepoDiff = args.refRepo
    ? await diffContractSurfaces({ repo: args.refRepo, version, from: args.from })
    : null;
  const record = {
    version,
    binary: path.resolve(args.binary),
    catalogProbe,
    rollouts,
    historyScan,
    refRepoDiff,
    generatedAt: new Date().toISOString(),
  };
  process.stdout.write(`${JSON.stringify(record, null, args.json ? undefined : 2)}\n`);
  process.stdout.write(`evidence: ${evidenceLine(record)}\n`);
  if (!catalogProbe.ok) {
    process.stderr.write(`qualify-codex: catalog probe failed for ${version}: ${catalogProbe.error}\n`);
    return EXIT.catalogProbeFailed;
  }
  // Only a resolved census of the probe version's own rollouts can trip this gate.
  const unreviewed = rollouts
    ? rollouts.newRecordTypes.filter((type) => !REVIEWED_NEW_RECORD_TYPES.has(type))
    : [];
  if (rollouts && rollouts.currentVersionFiles > 0 && unreviewed.length > 0) {
    process.stderr.write(`qualify-codex: ${version} writes record types outside ${LATEST_QUALIFIED_CODEX_VERSION}: `
      + `${unreviewed.join(', ')} -- review lib/history-transition-read-op.js; no release row is required to run this version\n`);
    return EXIT.newRecordTypes;
  }
  // The production history scan refused a record shape it does not know.
  if (historyScan && historyScan.schemaFailures.length > 0) {
    process.stderr.write(`qualify-codex: ${version} writes records the history scanner refuses: `
      + `${formatHistogram(historyScan.histogram)} -- review lib/history-transition-read-op.js; no release row is required to run this version\n`);
    for (const failure of historyScan.schemaFailures) {
      process.stderr.write(`  ${failure.file}: ${failure.reason}\n`);
    }
    return EXIT.historySchemaRefused;
  }
  // Qualification never passes vacuously: no rollout of the probed version means unmeasured.
  if (historyScan && historyScan.filesScanned === 0) {
    process.stderr.write(`qualify-codex: history: unmeasured (0 rollouts of ${version})\n`);
    return EXIT.historyUnmeasured;
  }
  if (historyScan) {
    const incomplete = Object.fromEntries(Object.entries(historyScan.histogram)
      .filter(([reason, count]) => reason !== 'complete' && count > 0));
    if (Object.keys(incomplete).length > 0) {
      process.stderr.write(`qualify-codex: ${version} has incomplete history outcomes: ${formatHistogram(incomplete)}\n`);
      return EXIT.historyIncomplete;
    }
  }
  return EXIT.ok;
}

if (require.main === module) {
  run(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }, (error) => {
    if (error instanceof UsageError) {
      process.stderr.write(`qualify-codex: ${error.message}\n${usage()}`);
    } else {
      process.stderr.write(`qualify-codex: ${error?.stack || error}\n`);
    }
    process.exitCode = EXIT.usage;
  });
}

module.exports = {
  run, parseArgs, probeCatalog, censusRollouts, historyScanRollouts, isSchemaRefusal, evidenceLine,
  listRolloutFiles, EXIT, PROBE_MODEL,
};
