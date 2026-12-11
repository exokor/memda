'use strict';

// The codex version-qualification script plus the codex-lead-routed switch/history handoff:
// tools/qualify-codex.js is the ONE repeatable act that MEASURES a Codex CLI version. It is
// optional diagnostic
// evidence -- no CTM path requires a CODEX_QUALIFIED_VERSIONS row to install, switch to or run a
// version -- but its refusal/success contracts are still pinned here with a FAKE binary and a FAKE
// rollouts directory, because a concrete mismatch must keep failing loudly. The real
// /opt/homebrew/bin/codex and ~/.codex/sessions are never touched. The
// script itself is executed as a CHILD PROCESS (process.execPath,
// never a bare `node --test`) because the exit code is the contract: 0 ok, 2 the catalog probe
// failed, 3 new rollout record types, 4 the production history scan refused a schema-class record,
// 5 --rollouts was given but no rollout of the probed version exists, 1 usage error.
//
// Every fixture lives in a mkdtemp'd directory under os.tmpdir() and is removed in the
// test's own finally. The fake binary is a /bin/sh script: `--version` prints `codex-cli
// 0.199.0`; `debug models` prints a warning line and then echoes the catalog JSON CTM handed it
// on `-c model_catalog_json=`, with `context_window` forced to 1 when FAKE_BAD=1.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const { CATALOG_ECHO_KEYS } = require('../lib/harness-model-profile');
const { LATEST_QUALIFIED_CODEX_VERSION } = require('../lib/codex-harness-qualification');

// The script lives at the repository root's bin/, one level above this project.
const SCRIPT = path.resolve(__dirname, '..', '..', '..', 'tools', 'qualify-codex.js');
const FAKE_VERSION = '0.199.0';

// `debug models` prints a warning before the JSON, exactly as the real CLI does:
// the parser must take the first line starting with `{`, never line 0.
const FAKE_CODEX = `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "--version" ]; then
    echo "codex-cli ${FAKE_VERSION}"
    exit 0
  fi
done
catalog=""
for arg in "$@"; do
  case "$arg" in
    model_catalog_json=*) catalog="\${arg#model_catalog_json=}" ;;
  esac
done
catalog="\${catalog%\\"}"
catalog="\${catalog#\\"}"
if [ -z "$catalog" ] || [ ! -f "$catalog" ]; then
  echo "fixture: no catalog was given" >&2
  exit 64
fi
echo "warning: experimental feature"
if [ "\${FAKE_BAD:-0}" = "1" ]; then
  sed 's/"context_window": *[0-9]*/"context_window": 1/' "$catalog"
else
  cat "$catalog"
fi
`;

function scratchDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFakeCodex(dir) {
  const file = path.join(dir, 'fake-codex');
  fs.writeFileSync(file, FAKE_CODEX, { mode: 0o755 });
  return file;
}

function runQualify(args, { env = {} } = {}) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [SCRIPT, ...args], {
      encoding: 'utf8',
      env: { ...process.env, ...env },
      maxBuffer: 16 * 1024 * 1024,
      timeout: 120_000,
    }, (error, stdout, stderr) => {
      // A non-zero exit is the contract under test; anything else (spawn failure) is a test error.
      if (error && typeof error.code !== 'number') { reject(error); return; }
      resolve({ code: error ? error.code : 0, stdout, stderr });
    });
  });
}

function runGit(repo, args) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', repo, ...args], { encoding: 'utf8', env: sanitizedGitEnv() }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve(String(stdout || '').trim());
    });
  });
}

function recordFrom(stdout) {
  const line = stdout.split('\n').find((candidate) => candidate.startsWith('{'));
  assert.ok(line, 'the script prints a JSON evidence record');
  return JSON.parse(line);
}

function evidenceFrom(stdout) {
  const line = stdout.split('\n').find((candidate) => candidate.startsWith('evidence: '));
  assert.ok(line, 'the script prints a one-line evidence summary');
  return line.slice('evidence: '.length);
}

function rolloutLines(records) {
  return `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}

function responseItem(payload) {
  return { timestamp: '2026-10-19T00:00:01.000Z', type: 'response_item', payload };
}

// Two rollouts: one from the probe binary, one from the newest QUALIFIED version (read from the
// table, never a literal). The qualified file carries `custom_tool_call` WITHOUT
// encrypted_content and a `reasoning` item WITH it; the probe file carries the same
// custom_tool_call WITH encrypted_content -- so a non-reasoning count of 1 proves the counter
// reads the payload, and the type sets stay equal.
function writeRolloutDir(dir, { extraProbeRecord, extraProbeRecords = [] } = {}) {
  const qualifiedId = '11111111-1111-4111-8111-111111111111';
  const probeId = '22222222-2222-4222-8222-222222222222';
  const recordsFor = (threadId, version, encrypted, extra = []) => [
    historySessionMeta(threadId, version),
    responseItem({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fixture' }] }),
    responseItem({ type: 'reasoning', encrypted_content: 'AAAA' }),
    responseItem({ type: 'custom_tool_call', call_id: `${threadId}-call`, ...(encrypted ? { encrypted_content: 'CCCC' } : {}) }),
    responseItem({ type: 'custom_tool_call_output', call_id: `${threadId}-call` }),
    threadSettingsApplied(threadSettings()),
    ...extra,
  ].map((record, ordinal) => ({ ...record, ordinal }));
  fs.writeFileSync(path.join(dir, `rollout-2026-10-19T00-00-00-${qualifiedId}.jsonl`), rolloutLines(recordsFor(qualifiedId, LATEST_QUALIFIED_CODEX_VERSION, false)));
  fs.writeFileSync(path.join(dir, `rollout-2026-10-19T00-00-00-${probeId}.jsonl`), rolloutLines(recordsFor(probeId, FAKE_VERSION, true, [...(extraProbeRecord ? [extraProbeRecord] : []), ...extraProbeRecords])));
}

test('the fake binary qualifies -- exit 0, record fields present, evidence line last', async () => {
  const dir = scratchDir('qualify-codex-ok-');
  try {
    const binary = writeFakeCodex(dir);
    const { code, stdout } = await runQualify([binary, '--json']);
    assert.equal(code, 0);
    const record = recordFrom(stdout);
    assert.equal(record.version, FAKE_VERSION);
    assert.equal(record.binary, binary);
    assert.equal(record.catalogProbe.ok, true);
    assert.equal(record.catalogProbe.error, null);
    assert.deepEqual(record.catalogProbe.checkedKeys, [...CATALOG_ECHO_KEYS]);
    assert.equal(record.catalogProbe.checkedKeys.length, 6, 'the six keys are the checked set');
    // Five of the six are keys CTM WRITES, so the echo must carry them; comp_hash is the one the
    // assertion accepts as absent-or-null (the pinned nullable schema), so it is not required here.
    for (const key of CATALOG_ECHO_KEYS.filter((name) => name !== 'comp_hash')) {
      assert.ok(record.catalogProbe.entryKeys.includes(key), `the probed entry carries ${key}`);
    }
    assert.ok(record.catalogProbe.entryKeys.length > CATALOG_ECHO_KEYS.length,
      'the entry CTM wrote has more than the six checked keys');
    assert.equal(record.rollouts, null, 'no --rollouts means no census, never a fabricated one');
    assert.equal(record.refRepoDiff, null, 'no --ref-repo means no diff');
    assert.ok(!Number.isNaN(Date.parse(record.generatedAt)), 'generatedAt is a timestamp');
    assert.match(evidenceFrom(stdout), new RegExp(`^codex ${FAKE_VERSION}; catalog probe ok`));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the default output is the pretty record followed by the evidence line', async () => {
  const dir = scratchDir('qualify-codex-pretty-');
  try {
    const binary = writeFakeCodex(dir);
    const { code, stdout } = await runQualify([binary]);
    assert.equal(code, 0);
    assert.equal(stdout.split('\n')[0], '{', 'the pretty record starts on its own line');
    assert.match(evidenceFrom(stdout), /^codex /);
    assert.equal(JSON.parse(stdout.slice(0, stdout.lastIndexOf('}\n') + 2)).version, FAKE_VERSION);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a perturbed context_window exits 2 and names context_window', async () => {
  const dir = scratchDir('qualify-codex-bad-');
  try {
    const binary = writeFakeCodex(dir);
    const { code, stdout, stderr } = await runQualify([binary, '--json'], { env: { FAKE_BAD: '1' } });
    assert.equal(code, 2);
    const record = recordFrom(stdout);
    assert.equal(record.catalogProbe.ok, false);
    assert.match(record.catalogProbe.error, /context_window/);
    assert.match(record.catalogProbe.error, /wrote 272000 read 1/);
    assert.match(stderr, /context_window/, 'the refusal is printed, not just returned');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a census with no new record types exits 0', async () => {
  const dir = scratchDir('qualify-codex-census-ok-');
  try {
    const binary = writeFakeCodex(dir);
    const rollouts = path.join(dir, 'sessions');
    fs.mkdirSync(rollouts);
    writeRolloutDir(rollouts);
    const { code, stdout } = await runQualify([binary, '--rollouts', rollouts, '--json']);
    assert.equal(code, 0);
    const record = recordFrom(stdout);
    assert.equal(record.rollouts.filesScanned, 2);
    assert.equal(record.rollouts.currentVersion, FAKE_VERSION);
    assert.equal(record.rollouts.currentVersionFiles, 1);
    assert.equal(record.rollouts.baselineVersion, LATEST_QUALIFIED_CODEX_VERSION);
    assert.equal(record.rollouts.baselineVersionFiles, 1);
    assert.deepEqual(record.rollouts.newRecordTypes, []);
    assert.deepEqual(record.rollouts.currentVersionTypes, record.rollouts.baselineVersionTypes);
    // The probe version (0.199.0) is above every qualified row, so the latest-qualified baseline
    // is not itself, and the row BELOW it is the newest qualified version (read from the table).
    assert.equal(record.rollouts.baselineIsCurrentVersion, false);
    assert.equal(record.rollouts.previousQualifiedVersion, LATEST_QUALIFIED_CODEX_VERSION);
    assert.deepEqual(record.rollouts.newRecordTypesVsPreviousQualified, []);
    // encrypted_content is counted on non-reasoning response items only.
    assert.equal(record.rollouts.currentVersionEncryptedContentOnNonReasoning, 1);
    assert.equal(record.rollouts.versions[LATEST_QUALIFIED_CODEX_VERSION].encryptedContentOnNonReasoning, 0);
    assert.equal(record.rollouts.versions[FAKE_VERSION].recordTypes.session_meta, 1,
      'top-level record types and response_item payload types are counted in separate buckets');
    assert.deepEqual(Object.keys(record.rollouts.versions[FAKE_VERSION].responseItemTypes).sort(),
      ['custom_tool_call', 'custom_tool_call_output', 'message', 'reasoning']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a made-up record type in the probe rollouts exits 3 and lists it', async () => {
  const dir = scratchDir('qualify-codex-census-new-');
  try {
    const binary = writeFakeCodex(dir);
    const rollouts = path.join(dir, 'sessions');
    fs.mkdirSync(rollouts);
    writeRolloutDir(rollouts, { extraProbeRecord: responseItem({ type: 'zzz_new' }) });
    const { code, stdout, stderr } = await runQualify([binary, '--rollouts', rollouts, '--json']);
    assert.equal(code, 3);
    const record = recordFrom(stdout);
    assert.deepEqual(record.rollouts.newRecordTypes, ['zzz_new']);
    assert.deepEqual(record.rollouts.newRecordTypesVsPreviousQualified, ['zzz_new']);
    assert.match(stderr, /zzz_new/, 'the refusal names the record type that needs scanner review');
    assert.match(evidenceFrom(stdout), /NEW record types outside/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reviewed source-backed types remain visible and pass a complete scan', async () => {
  const dir = scratchDir('qualify-codex-reviewed-types-');
  try {
    const binary = writeFakeCodex(dir);
    const rollouts = path.join(dir, 'sessions');
    fs.mkdirSync(rollouts);
    writeRolloutDir(rollouts, {
      extraProbeRecords: [
        responseItem({ type: 'additional_tools', role: 'developer', tools: [{ name: 'fixture_only', parameters: { type: 'object' } }] }),
        responseItem({ type: 'agent_message', author: 'lead', recipient: 'peer', content: [{ type: 'input_text', text: 'fixture' }] }),
        { type: 'inter_agent_communication_metadata', payload: { trigger_turn: true } },
      ],
    });
    const { code, stdout, stderr } = await runQualify([binary, '--rollouts', rollouts, '--json']);
    assert.equal(code, 0);
    const record = recordFrom(stdout);
    assert.deepEqual(record.rollouts.newRecordTypes, [
      'additional_tools', 'agent_message', 'inter_agent_communication_metadata',
    ]);
    assert.deepEqual(record.historyScan.histogram, { complete: 1 });
    assert.deepEqual(record.historyScan.schemaFailures, []);
    assert.doesNotMatch(`${stdout}\n${stderr}`, /fixture_only|parameters|output_text/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a malformed reviewed additional_tools item reaches schema refusal exit 4', async () => {
  const dir = scratchDir('qualify-codex-reviewed-malformed-');
  try {
    const rollouts = historyRolloutDir(dir);
    const probeFile = path.join(rollouts, 'rollout-2026-10-19T00-00-00-22222222-2222-4222-8222-222222222222.jsonl');
    fs.appendFileSync(probeFile, `${JSON.stringify({ type: 'response_item', payload: { type: 'additional_tools', role: 'developer', tools: [], unexpected: 'fixture' }, ordinal: 3 })}\n`);
    const { code, stdout, stderr } = await runQualify([writeFakeCodex(dir), '--rollouts', rollouts, '--json']);
    assert.equal(code, 4);
    assert.deepEqual(recordFrom(stdout).rollouts.newRecordTypes, ['additional_tools']);
    assert.match(stderr, /unsupported_native_history_item/);
    assert.doesNotMatch(`${stdout}\n${stderr}`, /unexpected|fixture/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an unresolvable --ref-repo tag skips the diff and still exits 0', async () => {
  const dir = scratchDir('qualify-codex-refrepo-');
  try {
    const binary = writeFakeCodex(dir);
    const repo = path.join(dir, 'not-a-checkout');
    fs.mkdirSync(repo);
    const { code, stdout } = await runQualify([binary, '--ref-repo', repo, '--from', 'rust-v9.9.9', '--json']);
    assert.equal(code, 0);
    const record = recordFrom(stdout);
    assert.equal(record.refRepoDiff.resolved, false);
    assert.match(record.refRepoDiff.reason, /rust-v9\.9\.9 does not resolve/);
    assert.equal(record.refRepoDiff.stat, null);
    assert.match(evidenceFrom(stdout), /ref-repo skipped/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('models/item_metadata.rs is included in the tagged source diff', async () => {
  const dir = scratchDir('qualify-codex-refrepo-model-metadata-');
  try {
    const binary = writeFakeCodex(dir);
    const repo = path.join(dir, 'codex');
    fs.mkdirSync(repo);
    await runGit(repo, ['init', '-q']);
    await runGit(repo, ['config', 'user.email', 'fixture@example.test']);
    await runGit(repo, ['config', 'user.name', 'Fixture']);
    const file = path.join(repo, 'codex-rs/protocol/src/models/item_metadata.rs');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'pub struct ItemMetadata { old: bool }\n');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-q', '-m', 'base']);
    await runGit(repo, ['tag', 'rust-v0.163.0']);
    fs.writeFileSync(file, 'pub struct ItemMetadata { changed: bool }\n');
    await runGit(repo, ['commit', '-qam', 'change item metadata']);
    await runGit(repo, ['tag', `rust-v${FAKE_VERSION}`]);

    const { code, stdout } = await runQualify([binary, '--ref-repo', repo, '--from', 'rust-v0.163.0', '--json']);
    assert.equal(code, 0);
    const record = recordFrom(stdout);
    const surface = record.refRepoDiff.surfaces.find((entry) => entry.label === 'models.rs+compact.rs');
    assert.ok(surface, 'models source surface is present');
    assert.ok(surface.paths.includes('codex-rs/protocol/src/models/'));
    assert.match(surface.stat, /item_metadata\.rs/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// The codex-lead-routed switch/history handoff.
//
// The rollout census above counts record TYPES, so it reported "no new record types" for 0.163.0
// while CTM's history scanner refused 100% of real `thread_settings_applied` records because of
// the KEYS inside a known type. These fixtures are therefore REAL-shaped: named like Codex names
// its rollouts (`rollout-<ts>-<uuid>.jsonl`, the uuid repeated in session_meta.payload.id, which
// is what the prefix reader keys identity by) and carrying a struct-valid ThreadSettingsSnapshot
// whose only fault, when there is one, is the extra `zz_unknown` key.
// ---------------------------------------------------------------------------------------------

// Exactly the field set of Codex ThreadSettingsSnapshot
// (lib/history-transition-read-op.js THREAD_SETTINGS_REQUIRED/OPTIONAL), so that the ONLY refusal
// an extra key can cause is the unknown-key one.
function threadSettings(extra = {}) {
  return {
    model: 'gpt-5-codex',
    model_provider_id: 'openai',
    approval_policy: 'on-request',
    approvals_reviewer: 'user',
    permission_profile: { type: 'disabled' },
    cwd: '/tmp/fixture',
    collaboration_mode: { mode: 'default', settings: { model: 'gpt-5-codex', reasoning_effort: 'high' } },
    ...extra,
  };
}

function historySessionMeta(threadId, cliVersion) {
  return {
    timestamp: '2026-10-19T00:00:00.000Z', ordinal: 0, type: 'session_meta',
    payload: { id: threadId, session_id: threadId, cli_version: cliVersion },
  };
}

function threadSettingsApplied(settings) {
  return { timestamp: '2026-10-19T00:00:02.000Z', ordinal: 2, type: 'event_msg',
    payload: { type: 'thread_settings_applied', thread_settings: settings } };
}

function compactedReplacement(replacement) {
  return { timestamp: '2026-10-19T00:00:03.000Z', ordinal: 3, type: 'compacted',
    payload: { replacement_history: replacement } };
}

// One rollout file per (thread, version). The record types are IDENTICAL across the two versions,
// so the type census never trips exit 3 and the only thing under test is the history scan.
// Ordinals are 0..n-1 because the prefix reader refuses a rollout whose records carry ordinals
// only SOME of the time (lib/codex-native-history-prefix.js) -- that refusal is a different
// contract, asserted in the offthread unit tests, not here.
function writeHistoryRollout(dir, { threadId, cliVersion, settings, includeCompaction = false }) {
  const file = path.join(dir, `rollout-2026-10-19T00-00-00-${threadId}.jsonl`);
  const records = [
    historySessionMeta(threadId, cliVersion),
    responseItem({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fixture text' }] }),
    threadSettingsApplied(settings),
    ...(includeCompaction ? [compactedReplacement(['previous summary'])] : []),
  ].map((record, ordinal) => ({ ...record, ordinal }));
  fs.writeFileSync(file, rolloutLines(records));
  return file;
}

function historyRolloutDir(dir, { probeSettings, withQualified = true, includeCompaction = false } = {}) {
  const rollouts = path.join(dir, 'sessions');
  fs.mkdirSync(rollouts);
  if (withQualified) {
    writeHistoryRollout(rollouts, {
      threadId: '11111111-1111-4111-8111-111111111111',
      cliVersion: LATEST_QUALIFIED_CODEX_VERSION,
      settings: threadSettings(),
      includeCompaction,
    });
  }
  writeHistoryRollout(rollouts, {
    threadId: '22222222-2222-4222-8222-222222222222',
    cliVersion: FAKE_VERSION,
    settings: probeSettings || threadSettings(),
    includeCompaction,
  });
  return rollouts;
}

test('a well-formed rollout of the probed version passes the history scan -- exit 0', async () => {
  const dir = scratchDir('qualify-codex-history-ok-');
  try {
    const rollouts = historyRolloutDir(dir);
    const { code, stdout } = await runQualify([writeFakeCodex(dir), '--rollouts', rollouts, '--json']);
    assert.equal(code, 0);
    const record = recordFrom(stdout);
    // Only the probed version's rollout is scanned: the qualified-version file is another version.
    assert.equal(record.historyScan.filesScanned, 1);
    assert.deepEqual(record.historyScan.histogram, { complete: 1 });
    assert.deepEqual(record.historyScan.schemaFailures, []);
    assert.match(evidenceFrom(stdout), /history: 1 rollout\(s\) of 0\.199\.0, complete=1;/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an extra key inside thread_settings refuses the history scan -- exit 4', async () => {
  const dir = scratchDir('qualify-codex-history-drift-');
  try {
    // The extra key is INSIDE the known record type -- the exact drift the type census missed.
    const rollouts = historyRolloutDir(dir, { probeSettings: threadSettings({ zz_unknown: 'x' }) });
    const { code, stdout, stderr } = await runQualify([writeFakeCodex(dir), '--rollouts', rollouts, '--json']);
    assert.equal(code, 4);
    const record = recordFrom(stdout);
    assert.equal(record.historyScan.filesScanned, 1);
    assert.deepEqual(record.historyScan.histogram, { unsupported_native_history_event: 1 });
    assert.equal(record.historyScan.schemaFailures.length, 1);
    assert.deepEqual(record.historyScan.schemaFailures[0].reason, 'unsupported_native_history_event');
    assert.equal(record.historyScan.schemaFailures[0].file, 'rollout-2026-10-19T00-00-00-22222222-2222-4222-8222-222222222222.jsonl');
    assert.match(stderr, /unsupported_native_history_event/, 'the refusal names the schema-class reason');
    assert.match(stderr, /review lib\/history-transition-read-op\.js/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('no rollout of the probed version is never a pass -- exit 5, history: unmeasured', async () => {
  const dir = scratchDir('qualify-codex-history-unmeasured-');
  try {
    const rollouts = historyRolloutDir(dir, { withQualified: true });
    // Rewrite the probe rollout as another version's: the directory now holds no rollout of ours.
    writeHistoryRollout(rollouts, {
      threadId: '22222222-2222-4222-8222-222222222222',
      cliVersion: LATEST_QUALIFIED_CODEX_VERSION,
      settings: threadSettings(),
    });
    const { code, stdout, stderr } = await runQualify([writeFakeCodex(dir), '--rollouts', rollouts, '--json']);
    assert.equal(code, 5);
    const record = recordFrom(stdout);
    assert.equal(record.historyScan.filesScanned, 0);
    assert.deepEqual(record.historyScan.schemaFailures, []);
    assert.match(stdout, /history: unmeasured \(0 rollouts of 0\.199\.0\)/);
    assert.match(stderr, /history: unmeasured \(0 rollouts of 0\.199\.0\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an incomplete non-schema history exits 6 and reports aggregate reasons', async () => {
  const dir = scratchDir('qualify-codex-history-incomplete-');
  try {
    const rollouts = historyRolloutDir(dir, { includeCompaction: true });
    const threadId = '33333333-3333-4333-8333-333333333333';
    const records = [
      historySessionMeta(threadId, FAKE_VERSION),
      responseItem({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fixture text' }] }),
      compactedReplacement([{
        type: 'message', role: 'user', content: [{ type: 'input_text', text: 'malformed fixture' }],
        internal_chat_message_metadata_passthrough: { unexpected_key: 'x' },
      }]),
    ].map((record, ordinal) => ({ ...record, ordinal }));
    fs.writeFileSync(path.join(rollouts, `rollout-2026-10-19T00-00-00-${threadId}.jsonl`), rolloutLines(records));
    const { code, stdout, stderr } = await runQualify([writeFakeCodex(dir), '--rollouts', rollouts, '--json']);
    const record = recordFrom(stdout);
    assert.deepEqual(record.historyScan.histogram, { complete: 1, compaction_replacement_unknown: 1 },
      'the malformed compacted replacement is scanned as an incomplete history outcome');
    assert.deepEqual(record.historyScan.schemaFailures, []);
    assert.equal(code, 6);
    assert.match(stderr, /compaction_replacement_unknown=1/);
    assert.doesNotMatch(stdout, /fixture text/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('usage errors exit 1', async () => {
  const missingBinary = await runQualify([], {});
  assert.equal(missingBinary.code, 1);
  assert.match(missingBinary.stderr, /a codex binary path is required/);

  const dir = scratchDir('qualify-codex-usage-');
  try {
    const orphanFlag = await runQualify([writeFakeCodex(dir), '--ref-repo', dir]);
    assert.equal(orphanFlag.code, 1);
    assert.match(orphanFlag.stderr, /--ref-repo and --from must be given together/);

    const unknown = await runQualify(['--nope']);
    assert.equal(unknown.code, 1);
    assert.match(unknown.stderr, /unknown option --nope/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
