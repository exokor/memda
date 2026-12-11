'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
  ArtifactClass,
  buildArtifactManifestFromClassification,
  checkTextArtifact,
  createArtifactManifest,
  decideVerificationApplicability,
  validateArtifactManifestFiles,
  createApplicabilityTelemetry,
  attestHostArtifactCheck,
} = require('../coding/goal/artifact-manifest');
const { projectVerificationOutcome } = require('../coding/goal/verification-outcome');
const { deriveRunOutcome } = require('../coding-orchestrator');
const {
  ARTIFACT_CHECK_MAX_BYTES,
  produceArtifactChecks,
  readBoundedArtifact,
} = require('../coding/goal/artifact-check-producer');
const { parseObjectiveContract } = require('../coding/goal/objective-contract');

function digest(value = '') {
  return crypto.createHash('sha256').update(value).digest('hex');
}
function checkedText(content = '# Plan\n\nReady.', artifactPath = 'promotion-plan.md', workspaceRevision = 1) {
  const digestValue = digest(content);
  return checkTextArtifact({ content, assertions: [{ name: 'requested_plan_sections', requirementIds: ['req_plan'], passed: true }] }).map((check) => attestHostArtifactCheck({
    ...check,
    producer: 'goal_controller_artifact_check_v1', workspaceRevision, path: artifactPath,
    digest: digestValue, byteLength: Buffer.byteLength(content), requirementIds: ['req_plan'],
    timestamp: '2026-08-13T20:00:00.000Z', resultRef: `artifact_check_${check.name}`,
    ...(check.name === 'file_exists' ? { exists: true } : {}),
    ...(check.name === 'markdown_render' ? { parsed: true, rendered: true } : {}),
    ...(check.name === 'no_placeholders' ? { placeholderCount: 0 } : {}),
  }));
}

test('artifact manifest normalizes authoritative deliverables separately from scratch, cache, and git backstops', () => {
  const manifest = createArtifactManifest({
    cwd: '/workspace',
    artifacts: [
      { path: './src/app.js', source: 'write_tool' },
      { path: 'promotion-plan.md', source: 'write_tool', checks: checkedText() },
      { ref: 'gdoc:document/tab', class: 'remote_document', source: 'tool_managed', checks: [{ name: 'revision_readback', status: 'passed', revision: 'rev-1' }] },
      { path: '.tmp-work/notes.txt', source: 'write_tool' },
      { path: '.ruff_cache/state', source: 'write_tool' },
    ],
    changedFiles: ['src/app.js', 'unreported.js'],
  });

  assert.deepEqual(manifest.artifacts.map((artifact) => [artifact.path || artifact.ref, artifact.class, artifact.intentional, artifact.authority]), [
    ['.ruff_cache/state', ArtifactClass.CACHE, false, 'authoritative'],
    ['.tmp-work/notes.txt', ArtifactClass.SCRATCH, false, 'authoritative'],
    ['promotion-plan.md', ArtifactClass.PLAN, true, 'authoritative'],
    ['gdoc:document/tab', ArtifactClass.REMOTE_DOCUMENT, true, 'authoritative'],
    ['src/app.js', ArtifactClass.SOURCE_CODE, true, 'authoritative'],
    ['unreported.js', ArtifactClass.SOURCE_CODE, null, 'safety_backstop'],
  ]);
  assert.deepEqual(manifest.intentionalArtifacts.map((artifact) => artifact.path || artifact.ref), [
    'promotion-plan.md', 'gdoc:document/tab', 'src/app.js',
  ]);
  assert.deepEqual(manifest.excludedArtifacts.map((artifact) => artifact.path), ['.ruff_cache/state', '.tmp-work/notes.txt']);
  assert.deepEqual(manifest.undeclaredChanges.map((artifact) => artifact.path), ['unreported.js']);
  assert.ok(Object.isFrozen(manifest));
});

test('path and reference inference covers every verification artifact class', () => {
  const manifest = createArtifactManifest({
    cwd: '/workspace',
    artifacts: [
      { path: 'src/app.js' },
      { path: 'tests/app.test.js' },
      { path: 'package.json' },
      { path: 'db/migrations/001.sql' },
      { path: 'release-plan.md' },
      { path: 'architecture-design.md' },
      { path: 'README.md' },
      { ref: 'gdoc:document/tab' },
      { ref: 'https://example.test/source' },
      { path: '.tmp-run/data.txt' },
      { path: 'browser-profile/temp/state.json' },
      { path: '.ruff_cache/state' },
    ],
  });
  assert.deepEqual(new Set(manifest.artifacts.map((artifact) => artifact.class)), new Set([
    'source_code', 'test', 'executable_config', 'migration', 'plan', 'design',
    'markdown_documentation', 'remote_document', 'external_read', 'scratch', 'cache',
  ]));
});

test('named HTML plan and design deliverables classify as intentional non-code artifacts', () => {
  const manifest = createArtifactManifest({ cwd: '/workspace', artifacts: [
    { path: 'feature-design.html', intentional: true },
    { path: 'release-plan.html', intentional: true },
  ] });
  assert.deepEqual(manifest.artifacts.map((artifact) => [artifact.path, artifact.class]), [
    ['release-plan.html', 'plan'], ['feature-design.html', 'design'],
  ]);
});

test('applicability ignores scratch/cache, exempts checked non-code deliverables, and fails closed for code', () => {
  const checkedPlan = createArtifactManifest({
    cwd: '/workspace',
    workspaceRevision: 1,
    artifacts: [
      { path: 'promotion-plan.md', source: 'write_tool', checks: checkedText() },
      { path: '.tmp-work/notes.txt', source: 'write_tool' },
      { path: '.ruff_cache/state', source: 'write_tool' },
    ],
  });
  assert.deepEqual(decideVerificationApplicability({ artifactManifest: checkedPlan }), {
    required: false,
    reason: 'not_required',
    artifactClasses: ['plan'],
    requiredClasses: [],
    excludedScratchCount: 2,
    artifactChecksPassed: true,
    requiredChecks: [],
    detail: 'Plan checked. No code test was required.',
  });

  const code = createArtifactManifest({ cwd: '/workspace', artifacts: [{ path: 'src/app.js', source: 'write_tool' }] });
  assert.equal(decideVerificationApplicability({ artifactManifest: code }).required, true);
  assert.deepEqual(decideVerificationApplicability({ artifactManifest: code }).requiredClasses, ['source_code']);
});

test('legacy run classification without trusted revision-bound checks remains conservative', () => {
  const manifest = buildArtifactManifestFromClassification({
    cwd: '/workspace',
    classification: {
      deliverableFiles: ['promotion-plan.md'],
      scratchFiles: ['.tmp-work/notes.txt'],
      unknownFiles: ['.ruff_cache/state'],
    },
    changedFiles: ['promotion-plan.md', '.tmp-work/notes.txt', '.ruff_cache/state'],
    artifactChecks: {
      'promotion-plan.md': checkedText('# Promotion plan\n\nReady.'),
    },
  });
  assert.equal(manifest.artifacts.find((artifact) => artifact.path === 'promotion-plan.md').checks[0].status, 'passed');
  assert.equal(manifest.artifacts.find((artifact) => artifact.path === '.ruff_cache/state').class, ArtifactClass.CACHE);
  assert.equal(decideVerificationApplicability({ artifactManifest: manifest }).required, true);
});

test('text artifact checks require readable balanced markdown without placeholders', () => {
  assert.deepEqual(checkTextArtifact({ content: '# Plan\n\n```text\nready\n```', assertions: [{ name: 'requested_plan_sections', requirementIds: ['req_plan'], passed: true }] }), [
    { name: 'file_exists', status: 'passed' },
    { name: 'markdown_render', status: 'passed' },
    { name: 'no_placeholders', status: 'passed' },
    {
      name: 'task_specific_assertions', status: 'passed',
      assertions: [{ name: 'requested_plan_sections', requirementIds: ['req_plan'], passed: true }],
    },
  ]);
  assert.deepEqual(checkTextArtifact({ content: '# Plan\n\nTODO\n```text', assertions: [] }).map((check) => check.status), [
    'passed', 'failed', 'failed', 'failed',
  ]);
  assert.equal(checkTextArtifact({ content: null })[0].status, 'failed');
  assert.equal(checkTextArtifact({ content: '# Plan', assertions: [{ passed: true }] })[3].status, 'failed');
  assert.equal(checkTextArtifact({ content: '# Plan', assertions: [{ name: 'sections', passed: true }] })[3].status, 'failed');
});

test('scratch-looking paths cannot downgrade intentional executable artifacts', () => {
  const manifest = createArtifactManifest({ cwd: '/workspace', artifacts: [
    { path: '.tmp-build/app.js', class: 'source_code', intentional: true },
  ] });
  assert.equal(decideVerificationApplicability({ artifactManifest: manifest }).required, true);
  assert.throws(() => createArtifactManifest({ cwd: '/workspace', artifacts: [
    { path: 'src/app.js', class: 'scratch', intentional: true },
  ] }), /contradict|scratch.*intent/i);
});

test('physical artifact validation rejects external and dangling symlinks before checks', (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-physical-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-outside-'));
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(outside, 'plan.md'), '# Plan');
  fs.symlinkSync(path.join(outside, 'plan.md'), path.join(root, 'external.md'));
  fs.symlinkSync(path.join(outside, 'missing.md'), path.join(root, 'dangling.md'));
  for (const file of ['external.md', 'dangling.md']) {
    const manifest = createArtifactManifest({ cwd: root, artifacts: [{ path: file, class: 'markdown_documentation', checks: checkedText() }] });
    assert.throws(() => validateArtifactManifestFiles(manifest, { cwd: root }), /escape|regular|resolve/i);
  }
});

test('applicability telemetry is active and names policy and required classes', () => {
  const applicability = decideVerificationApplicability({ artifactManifest: createArtifactManifest({ cwd: '/workspace', artifacts: [{ path: 'app.js' }] }) });
  assert.deepEqual(createApplicabilityTelemetry(applicability), {
    shadow: false, policy: 'artifact_manifest_v1', required: true,
    requiredChecks: ['project_verifier'], artifactClasses: ['source_code'],
    excludedScratchCount: 0,
  });
});

test('outcome projection never calls an unavailable verifier a verification failure', () => {
  assert.deepEqual(projectVerificationOutcome({
    verification: { required: true, status: 'not_run', reason: 'no_safe_verifier', checks: [] },
  }), {
    outcome: 'delivered_unverified',
    reason: 'no_verifier',
    pass: true,
    notApplicable: false,
    unverified: true,
    detail: 'Not verified — no verification command was found for the changed files.',
    failedCheck: null,
  });

  assert.deepEqual(projectVerificationOutcome({
    verification: { required: false, status: 'not_run', reason: 'not_required', checks: [] },
    applicability: { detail: 'Plan checked. No code test was required.' },
  }), {
    outcome: 'delivered_unverified',
    reason: 'not_required',
    pass: true,
    notApplicable: true,
    detail: 'Plan checked. No code test was required.',
    failedCheck: null,
  });
});

// Guard test: "no verifier located for this project" must
// project as a non-failure (pass:true, unverified:true), never as
// pass:false/blocked. Proven RED against the pre-fix module — the test
// fails until the fix is in place.
test('no_safe_verifier projects delivered_unverified/no_verifier, not a failure', () => {
  const projected = projectVerificationOutcome({
    verification: { required: true, status: 'not_run', reason: 'no_safe_verifier', checks: [] },
  });
  assert.equal(projected.outcome, 'delivered_unverified');
  assert.equal(projected.reason, 'no_verifier');
  assert.equal(projected.pass, true);
  assert.equal(projected.unverified, true);
  assert.equal(projected.notApplicable, false);
});

test('only a persisted named executed failure projects failed/verification_failed with exact facts', () => {
  const failedCheck = {
    checkId: 'check_1',
    requirementIds: ['req_test'],
    command: 'npm test',
    projectRoot: '/workspace',
    exitCode: 1,
    status: 'failed',
    outputDigest: digest('assertion failed'),
    timestamp: '2026-08-13T20:00:00.000Z',
    resultRef: 'verification_result_1',
  };
  const projected = projectVerificationOutcome({
    verification: { required: true, status: 'failed', reason: 'command_failed', planId: 'plan_1', workspaceRevision: 8, checks: [failedCheck] },
  });
  assert.equal(projected.outcome, 'failed');
  assert.equal(projected.reason, 'verification_failed');
  assert.equal(projected.pass, false);
  assert.deepEqual(projected.failedCheck, failedCheck);
  assert.match(projected.detail, /npm test.*exited 1/i);

  const unavailable = projectVerificationOutcome({
    verification: { required: true, status: 'failed', reason: 'command_failed', checks: [] },
  });
  assert.equal(unavailable.outcome, 'blocked');
  assert.equal(unavailable.reason, 'verification_evidence_unusable');
  const nameless = projectVerificationOutcome({
    verification: { required: true, status: 'failed', reason: 'command_failed', planId: 'plan_1', workspaceRevision: 8, checks: [{ ...failedCheck, checkId: undefined }] },
  });
  assert.equal(nameless.reason, 'verification_evidence_unusable');
});

test('runtime classification preserves intentional remote references and their checks', () => {
  const manifest = buildArtifactManifestFromClassification({
    cwd: '/workspace', classification: {}, changedFiles: [], remoteArtifacts: [{
      ref: 'gdoc:document/tab', class: 'remote_document', intentional: true,
      checks: [{ name: 'revision_readback', status: 'passed', revision: 'rev-7' }],
    }],
  });
  assert.deepEqual(manifest.artifacts[0], {
    ref: 'gdoc:document/tab', class: 'remote_document', intentional: true,
    authority: 'authoritative', source: 'tool_produced',
    checks: [{ name: 'revision_readback', status: 'passed', revision: 'rev-7' }],
  });
});

test('runtime observation ingestion accepts manifest-shaped remote artifacts without legacy provenance fields', () => {
  const { collectDeclaredArtifactObservations } = require('../coding-orchestrator')._test;
  const artifact = {
    ref: 'gdoc:document/tab', class: 'remote_document', intentional: true,
    checks: [{ name: 'revision_readback', status: 'passed', revision: 'rev-9' }],
  };
  assert.deepEqual(collectDeclaredArtifactObservations({ id: 'call-1' }, { artifacts: [artifact] }), [{
    ...artifact, intent: 'deliverable', source: 'tool_managed', operation: 'modify', toolCallId: 'call-1',
  }]);
});

test('trusted producer verifies remote documents from authoritative provider readback instead of artifact claims', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-remote-readback-'));
  test.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const objectiveText = 'Update gdoc:document/tab with exact phrase "Approved by Platform".';
  const contract = parseObjectiveContract({
    contractVersion: 1, objectiveText, mode: 'mutation',
    requirements: [{ requirementId: 'req_remote', text: objectiveText, source: 'user',
      sourceSpan: { start: 0, end: objectiveText.length }, kind: 'deliverable', proofPolicy: 'artifact' }],
    residualText: [], explicitVerificationCommands: [],
    createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' },
  });
  const forged = { name: 'revision_readback', status: 'passed', revision: 'claimed-revision' };
  const calls = [];
  const manifest = await produceArtifactChecks({
    cwd: root, contract, workspaceRevision: 11,
    artifactManifest: createArtifactManifest({ cwd: root, workspaceRevision: 11, artifacts: [{
      ref: 'gdoc:document/tab', class: 'remote_document', intentional: true, checks: [forged],
    }] }),
    readRemoteArtifact: async (request) => {
      calls.push(request);
      return { ref: request.ref, content: 'Approved by Platform', revision: 'provider-revision-8',
        source: 'google_docs', authorizationProvenance: 'provider-native-owner-auth' };
    },
    now: () => '2026-08-13T20:00:00.000Z',
  });

  assert.deepEqual(calls, [{ ref: 'gdoc:document/tab', class: 'remote_document', maxBytes: ARTIFACT_CHECK_MAX_BYTES }]);
  const readback = manifest.artifacts[0].checks.find((check) => check.name === 'revision_readback');
  assert.equal(readback.status, 'passed');
  assert.equal(readback.ref, 'gdoc:document/tab');
  assert.equal(readback.revision, 'provider-revision-8');
  assert.equal(readback.digest, digest('Approved by Platform'));
  assert.notEqual(readback.revision, forged.revision);
  assert.equal(manifest.artifacts[0].checks.find((check) => check.name === 'task_specific_assertions').status, 'passed');
  assert.equal(decideVerificationApplicability({ artifactManifest: manifest }).reason, 'not_required');
});

test('trusted producer fails closed when remote readback is unavailable or lacks authorization provenance', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-remote-unavailable-'));
  test.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const objectiveText = 'Read the requested external artifact.';
  const contract = parseObjectiveContract({ contractVersion: 1, objectiveText, mode: 'mutation',
    requirements: [{ requirementId: 'req_remote', text: objectiveText, source: 'user',
      sourceSpan: { start: 0, end: objectiveText.length }, kind: 'deliverable', proofPolicy: 'artifact' }],
    residualText: [], explicitVerificationCommands: [],
    createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' } });
  const remoteDocument = createArtifactManifest({ cwd: root, workspaceRevision: 12, artifacts: [{
    ref: 'gdoc:document/tab', class: 'remote_document', intentional: true,
    checks: [{ name: 'revision_readback', status: 'passed', revision: 'claimed' }],
  }] });
  const unavailable = await produceArtifactChecks({ cwd: root, contract, workspaceRevision: 12,
    artifactManifest: remoteDocument });
  assert.equal(unavailable.artifacts[0].checks.find((check) => check.name === 'revision_readback').status, 'failed');
  assert.equal(decideVerificationApplicability({ artifactManifest: unavailable }).reason, 'artifact_checks_required');

  const external = await produceArtifactChecks({ cwd: root, contract, workspaceRevision: 13,
    artifactManifest: createArtifactManifest({ cwd: root, workspaceRevision: 13, artifacts: [{
      ref: 'https://example.test/source', class: 'external_read', intentional: true,
      checks: [{ name: 'source_digest', status: 'passed', digest: digest('claimed') }],
    }] }),
    readRemoteArtifact: async ({ ref }) => ({ ref, content: 'authoritative source' }),
  });
  const check = external.artifacts[0].checks.find((candidate) => candidate.name === 'external_readback');
  assert.equal(check.status, 'failed');
  assert.equal(check.reason, 'authorization_provenance_missing');
  assert.equal(decideVerificationApplicability({ artifactManifest: external }).reason, 'artifact_checks_required');
});

test('remote document readback remains verification-required when targeted text assertions fail', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-remote-assertion-'));
  test.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const objectiveText = 'Update gdoc:document/tab with exact phrase "Approved by Platform".';
  const contract = parseObjectiveContract({ contractVersion: 1, objectiveText, mode: 'mutation',
    requirements: [{ requirementId: 'req_remote', text: objectiveText, source: 'user',
      sourceSpan: { start: 0, end: objectiveText.length }, kind: 'deliverable', proofPolicy: 'artifact' }],
    residualText: [], explicitVerificationCommands: [],
    createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' } });
  const manifest = await produceArtifactChecks({ cwd: root, contract, workspaceRevision: 14,
    artifactManifest: createArtifactManifest({ cwd: root, workspaceRevision: 14, artifacts: [{
      ref: 'gdoc:document/tab', class: 'remote_document', intentional: true,
    }] }),
    readRemoteArtifact: async ({ ref }) => ({ ref, content: 'Draft only', revision: 'provider-revision-9',
      source: 'google_docs', authorizationProvenance: 'provider-native-owner-auth' }),
  });

  assert.equal(manifest.artifacts[0].checks.find((check) => check.name === 'task_specific_assertions').status, 'failed');
  assert.equal(decideVerificationApplicability({ artifactManifest: manifest }).reason, 'artifact_checks_required');
  assert.ok(decideVerificationApplicability({ artifactManifest: manifest }).requiredChecks.includes('task_specific_assertions'));
});

test('classification reconstruction preserves explicit scratch-looking source intent and checks', () => {
  const manifest = buildArtifactManifestFromClassification({
    cwd: '/workspace',
    classification: { deliverableFiles: ['.memda-tmp/requested.js'], scratchFiles: [] },
    changedFiles: ['.memda-tmp/requested.js'],
    artifactObservations: [{
      path: '.memda-tmp/requested.js', class: 'source_code', intentional: true,
      intent: 'deliverable', source: 'write_tool', operation: 'modify', checks: [],
    }],
  });
  assert.equal(manifest.artifacts[0].class, ArtifactClass.SOURCE_CODE);
  assert.equal(manifest.artifacts[0].intentional, true);
  assert.equal(decideVerificationApplicability({ artifactManifest: manifest }).reason, 'code_verification_required');
});

test('deleted executable artifacts remain verification-required without requiring file existence', (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-deleted-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [artifactPath, artifactClass] of [
    ['src/deleted.js', 'source_code'], ['config/deleted.json', 'executable_config'], ['migrations/001.sql', 'migration'],
  ]) {
    const manifest = createArtifactManifest({ cwd: root, artifacts: [
      { path: artifactPath, class: artifactClass, intentional: true, operation: 'delete' },
    ] });
    assert.doesNotThrow(() => validateArtifactManifestFiles(manifest, { cwd: root }));
    assert.equal(decideVerificationApplicability({ artifactManifest: manifest }).required, true);
  }
  const docs = createArtifactManifest({ cwd: root, artifacts: [
    { path: 'deleted-plan.md', class: 'plan', intentional: true, operation: 'delete', checks: checkedText() },
  ] });
  assert.throws(() => validateArtifactManifestFiles(docs, { cwd: root }), /regular|resolve/i);
});

test('telemetry names missing artifact-specific checks and truthfully marks shadow evaluation', () => {
  const applicability = decideVerificationApplicability({ artifactManifest: createArtifactManifest({
    cwd: '/workspace', artifacts: [{ path: 'plan.md', class: 'plan', intentional: true, checks: [] }],
  }) });
  assert.deepEqual(applicability.requiredChecks, [
    'file_exists', 'markdown_render', 'no_placeholders', 'task_specific_assertions',
  ]);
  assert.deepEqual(createApplicabilityTelemetry(applicability, { shadow: true }).requiredChecks, applicability.requiredChecks);
  assert.equal(createApplicabilityTelemetry(applicability, { shadow: true }).shadow, true);
});

test('trusted producer evaluates explicit required Markdown sections against readback', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-producer-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'promotion-plan.md'), '# Promotion plan\n\nShip safely.\n');
  const objectiveText = 'Create promotion-plan.md with Rollback, Monitoring, and Owner sections.';
  const contract = parseObjectiveContract({
    contractVersion: 1, objectiveText, mode: 'mutation',
    requirements: [{ requirementId: 'req_plan', text: objectiveText, source: 'user', sourceSpan: { start: 0, end: objectiveText.length }, kind: 'deliverable', proofPolicy: 'artifact' }],
    residualText: [], explicitVerificationCommands: [],
    createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' },
  });
  const manifest = await produceArtifactChecks({
    cwd: root, contract, workspaceRevision: 7,
    artifactManifest: createArtifactManifest({ cwd: root, workspaceRevision: 7, artifacts: [{ path: 'promotion-plan.md', class: 'plan', intentional: true }] }),
    now: () => '2026-08-13T20:00:00.000Z',
  });
  let taskCheck = manifest.artifacts[0].checks.find((check) => check.name === 'task_specific_assertions');
  assert.equal(taskCheck.producer, 'goal_controller_artifact_check_v1');
  assert.equal(taskCheck.workspaceRevision, 7);
  assert.equal(taskCheck.path, 'promotion-plan.md');
  assert.match(taskCheck.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(taskCheck.requirementIds, ['req_plan']);
  assert.equal(taskCheck.status, 'failed');
  assert.equal(decideVerificationApplicability({ artifactManifest: manifest }).reason, 'artifact_checks_required');

  fs.writeFileSync(path.join(root, 'promotion-plan.md'), '# Promotion plan\n\n## Rollback\nUndo.\n\n## Monitoring\nWatch.\n\n## Owner\nPlatform.\n');
  const complete = await produceArtifactChecks({
    cwd: root, contract, workspaceRevision: 8,
    artifactManifest: createArtifactManifest({ cwd: root, workspaceRevision: 8, artifacts: [{ path: 'promotion-plan.md', class: 'plan', intentional: true }] }),
  });
  taskCheck = complete.artifacts[0].checks.find((check) => check.name === 'task_specific_assertions');
  assert.equal(taskCheck.status, 'passed');
  assert.deepEqual(taskCheck.assertions.map((assertion) => assertion.name), [
    'required_heading:rollback', 'required_heading:monitoring', 'required_heading:owner',
  ]);
  assert.equal(decideVerificationApplicability({ artifactManifest: complete }).reason, 'not_required');

  fs.writeFileSync(path.join(root, 'promotion-plan.md'), '');
  const blank = await produceArtifactChecks({
    cwd: root, contract, workspaceRevision: 9,
    artifactManifest: createArtifactManifest({ cwd: root, workspaceRevision: 9, artifacts: [{ path: 'promotion-plan.md', class: 'plan', intentional: true }] }),
  });
  assert.equal(decideVerificationApplicability({ artifactManifest: blank }).reason, 'artifact_checks_required');
});

test('trusted producer rejects a document symlink outside the workspace before readback', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-producer-root-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-producer-outside-'));
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(outside, 'plan.md'), '# Secret plan');
  fs.symlinkSync(path.join(outside, 'plan.md'), path.join(root, 'plan.md'));
  const objectiveText = 'Create plan.md.';
  const contract = parseObjectiveContract({
    contractVersion: 1, objectiveText, mode: 'mutation',
    requirements: [{ requirementId: 'req_plan', text: objectiveText, source: 'user', sourceSpan: { start: 0, end: objectiveText.length }, kind: 'deliverable', proofPolicy: 'artifact' }],
    residualText: [], explicitVerificationCommands: [],
    createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' },
  });
  const artifactManifest = createArtifactManifest({ cwd: root, workspaceRevision: 2, artifacts: [{ path: 'plan.md', class: 'plan', intentional: true }] });
  await assert.rejects(() => produceArtifactChecks({ cwd: root, contract, workspaceRevision: 2, artifactManifest }), /escape|regular|resolve/i);
});

test('trusted producer evaluates explicit exact phrases and bullet items without guessing', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-producer-exact-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const objectiveText = 'Create plan.md with exact phrase "Ready to ship" and exact items "Owner: Platform", "Rollback: Revert".';
  const contract = parseObjectiveContract({
    contractVersion: 1, objectiveText, mode: 'mutation',
    requirements: [{ requirementId: 'req_plan', text: objectiveText, source: 'user', sourceSpan: { start: 0, end: objectiveText.length }, kind: 'deliverable', proofPolicy: 'artifact' }],
    residualText: [], explicitVerificationCommands: [],
    createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' },
  });
  fs.writeFileSync(path.join(root, 'plan.md'), '# Plan\n\nReady to ship\n\n- Owner: Platform\n');
  const partial = await produceArtifactChecks({ cwd: root, contract, workspaceRevision: 3,
    artifactManifest: createArtifactManifest({ cwd: root, workspaceRevision: 3, artifacts: [{ path: 'plan.md', class: 'plan', intentional: true }] }) });
  assert.equal(decideVerificationApplicability({ artifactManifest: partial }).reason, 'artifact_checks_required');

  fs.writeFileSync(path.join(root, 'plan.md'), '# Plan\n\nReady to ship\n\n- Owner: Platform\n- Rollback: Revert\n');
  const complete = await produceArtifactChecks({ cwd: root, contract, workspaceRevision: 4,
    artifactManifest: createArtifactManifest({ cwd: root, workspaceRevision: 4, artifacts: [{ path: 'plan.md', class: 'plan', intentional: true }] }) });
  const assertions = complete.artifacts[0].checks.find((check) => check.name === 'task_specific_assertions').assertions;
  assert.deepEqual(assertions.map((assertion) => assertion.name), [
    'required_phrase:ready to ship', 'required_item:owner: platform', 'required_item:rollback: revert',
  ]);
  assert.equal(decideVerificationApplicability({ artifactManifest: complete }).reason, 'not_required');
});

test('trusted producer fails closed when the requirement has no deterministic content assertion', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-producer-ambiguous-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'plan.md'), '# Plan\n\nLooks comprehensive.\n');
  const objectiveText = 'Create plan.md with a comprehensive rollout plan.';
  const contract = parseObjectiveContract({
    contractVersion: 1, objectiveText, mode: 'mutation',
    requirements: [{ requirementId: 'req_plan', text: objectiveText, source: 'user', sourceSpan: { start: 0, end: objectiveText.length }, kind: 'deliverable', proofPolicy: 'artifact' }],
    residualText: [], explicitVerificationCommands: [], createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' },
  });
  const manifest = await produceArtifactChecks({ cwd: root, contract, workspaceRevision: 5,
    artifactManifest: createArtifactManifest({ cwd: root, workspaceRevision: 5, artifacts: [{ path: 'plan.md', class: 'plan', intentional: true }] }) });
  const check = manifest.artifacts[0].checks.find((candidate) => candidate.name === 'task_specific_assertions');
  assert.equal(check.status, 'failed');
  assert.deepEqual(check.assertions, [{ name: 'external_validator_required:req_plan', requirementIds: ['req_plan'], passed: false }]);
  assert.equal(decideVerificationApplicability({ artifactManifest: manifest }).reason, 'artifact_checks_required');
});

test('trusted producer validates bounded parseable HTML and explicit headings', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-producer-html-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const objectiveText = 'Create feature-design.html with Rollback and Owner sections.';
  const contract = parseObjectiveContract({
    contractVersion: 1, objectiveText, mode: 'mutation',
    requirements: [{ requirementId: 'req_design', text: objectiveText, source: 'user', sourceSpan: { start: 0, end: objectiveText.length }, kind: 'deliverable', proofPolicy: 'artifact' }],
    residualText: [], explicitVerificationCommands: [], createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' },
  });
  fs.writeFileSync(path.join(root, 'feature-design.html'), '<!doctype html><html><body><h2>Rollback</h2></body></html>');
  let manifest = await produceArtifactChecks({ cwd: root, contract, workspaceRevision: 6,
    artifactManifest: createArtifactManifest({ cwd: root, workspaceRevision: 6, artifacts: [{ path: 'feature-design.html', intentional: true }] }) });
  assert.equal(manifest.artifacts[0].class, 'design');
  assert.equal(decideVerificationApplicability({ artifactManifest: manifest }).reason, 'artifact_checks_required');
  fs.writeFileSync(path.join(root, 'feature-design.html'), '<!doctype html><html><body><h2>Rollback</h2><h2>Owner</h2></body></html>');
  manifest = await produceArtifactChecks({ cwd: root, contract, workspaceRevision: 7,
    artifactManifest: createArtifactManifest({ cwd: root, workspaceRevision: 7, artifacts: [{ path: 'feature-design.html', intentional: true }] }) });
  assert.equal(manifest.artifacts[0].checks.find((check) => check.name === 'html_parse').status, 'passed');
  assert.equal(decideVerificationApplicability({ artifactManifest: manifest }).reason, 'not_required');

  fs.writeFileSync(path.join(root, 'feature-design.html'), '<!doctype html><html><body><h2>Rollback</h2><h2>Owner</h2><ul><li>One<li>Two</ul></body></html>');
  const browserValid = await produceArtifactChecks({ cwd: root, contract, workspaceRevision: 8,
    artifactManifest: createArtifactManifest({ cwd: root, workspaceRevision: 8, artifacts: [{ path: 'feature-design.html', intentional: true }] }) });
  assert.equal(browserValid.artifacts[0].checks.find((check) => check.name === 'html_parse').status, 'passed');
  fs.writeFileSync(path.join(root, 'feature-design.html'), '<!doctype html><html><body><h2>Rollback</h2><h2>Owner</h2><broken');
  const malformed = await produceArtifactChecks({ cwd: root, contract, workspaceRevision: 9,
    artifactManifest: createArtifactManifest({ cwd: root, workspaceRevision: 9, artifacts: [{ path: 'feature-design.html', intentional: true }] }) });
  assert.equal(malformed.artifacts[0].checks.find((check) => check.name === 'html_parse').status, 'failed');
  fs.writeFileSync(path.join(root, 'feature-design.html'), '<!doctype html><html><body><h2>Rollback</h2><h2>Owner</h2><');
  const trailingOpen = await produceArtifactChecks({ cwd: root, contract, workspaceRevision: 10,
    artifactManifest: createArtifactManifest({ cwd: root, workspaceRevision: 10, artifacts: [{ path: 'feature-design.html', intentional: true }] }) });
  assert.equal(trailingOpen.artifacts[0].checks.find((check) => check.name === 'html_parse').status, 'failed');
});

test('trusted producer fails closed with a typed check when a document exceeds its byte cap', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-producer-large-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'plan.md'), Buffer.alloc(ARTIFACT_CHECK_MAX_BYTES + 1, 0x61));
  const objectiveText = 'Create plan.md with Owner section.';
  const contract = parseObjectiveContract({ contractVersion: 1, objectiveText, mode: 'mutation',
    requirements: [{ requirementId: 'req_plan', text: objectiveText, source: 'user', sourceSpan: { start: 0, end: objectiveText.length }, kind: 'deliverable', proofPolicy: 'artifact' }],
    residualText: [], explicitVerificationCommands: [], createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' } });
  const manifest = await produceArtifactChecks({ cwd: root, contract, workspaceRevision: 8,
    artifactManifest: createArtifactManifest({ cwd: root, workspaceRevision: 8, artifacts: [{ path: 'plan.md', class: 'plan', intentional: true }] }) });
  const render = manifest.artifacts[0].checks.find((check) => check.name === 'markdown_render');
  const exists = manifest.artifacts[0].checks.find((check) => check.name === 'file_exists');
  assert.equal(exists.status, 'passed');
  assert.equal(exists.exists, true);
  assert.equal(exists.reason, undefined);
  assert.equal(render.status, 'failed');
  assert.equal(render.reason, 'artifact_too_large');
  assert.equal(decideVerificationApplicability({ artifactManifest: manifest }).reason, 'artifact_checks_required');
});

test('bounded artifact reader detects a same-inode write race and discards the readback', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-producer-race-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'plan.md'), '# Plan\n');
  const result = await readBoundedArtifact(root, 'plan.md', {
    afterStat: async () => fs.appendFileSync(path.join(root, 'plan.md'), 'changed\n'),
  });
  assert.equal(result.content, null);
  assert.equal(result.failure, 'artifact_changed_during_read');
});

test('bounded reader opens the captured physical target across an intermediate symlink swap', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-producer-intermediate-'));
  const safe = fs.mkdtempSync(path.join(root, 'safe-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-producer-race-outside-'));
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(safe, 'plan.md'), '# Safe\n');
  fs.writeFileSync(path.join(outside, 'plan.md'), '# Outside\n');
  fs.symlinkSync(safe, path.join(root, 'current'));
  const result = await readBoundedArtifact(root, 'current/plan.md', {
    afterResolve: async () => {
      fs.unlinkSync(path.join(root, 'current'));
      fs.symlinkSync(outside, path.join(root, 'current'));
    },
  });
  assert.equal(fs.realpathSync(path.join(root, 'current')), fs.realpathSync(outside));
  assert.equal(result.failure, null);
  assert.equal(result.content, '# Safe\n');
});

test('four passed artifact check names without trusted durable bindings cannot exempt a document', (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-forged-checks-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'plan.md'), '# Plan');
  const manifest = createArtifactManifest({ cwd: root, workspaceRevision: 3, artifacts: [{
    path: 'plan.md', class: 'plan', intentional: true,
    checks: ['file_exists', 'markdown_render', 'no_placeholders', 'task_specific_assertions'].map((name) => ({ name, status: 'passed' })),
  }] });
  assert.equal(decideVerificationApplicability({ artifactManifest: manifest }).reason, 'artifact_checks_required');
});

test('provider-shaped producer metadata cannot impersonate a host artifact attestation', () => {
  const content = '# Plan\n\nReady.';
  const manifest = createArtifactManifest({
    cwd: '/workspace', workspaceRevision: 7, artifacts: [{
      path: 'promotion-plan.md', class: 'plan', intentional: true,
      checks: checkedText(content, 'promotion-plan.md', 7).map((check) => ({ ...check })),
    }],
  });
  assert.equal(decideVerificationApplicability({ artifactManifest: manifest }).reason, 'artifact_checks_required');
});

test('legacy deliverable intent cannot contradict scratch or cache class', () => {
  for (const artifactClass of ['scratch', 'cache']) {
    assert.throws(() => createArtifactManifest({ cwd: '/workspace', artifacts: [{
      path: artifactClass === 'scratch' ? '.tmp-x/a.js' : '.ruff_cache/a',
      class: artifactClass, intent: 'deliverable', source: 'write_tool', operation: 'modify',
    }] }), /contradict|intent/i);
  }
});

test('run outcome preserves typed verification-evidence-unusable and executed failure meanings', () => {
  // The old 'verification_unavailable' blocked-reason arm is
  // DELETED, not kept alongside its replacement — the change split "no verifier
  // exists" (delivered_unverified, never blocks) from "verification evidence
  // is unusable" (blocked, reason verification_evidence_unusable).
  assert.equal(deriveRunOutcome({
    streamStatus: 'stopped_early',
    verificationGate: { outcome: 'blocked', reason: 'verification_evidence_unusable' },
  }), 'blocked');
  assert.equal(deriveRunOutcome({
    streamStatus: 'stopped_early',
    verificationGate: { outcome: 'failed', reason: 'verification_failed' },
  }), 'failed');
  assert.equal(deriveRunOutcome({
    streamStatus: 'idle',
    verificationGate: { outcome: 'delivered_unverified', reason: 'not_required' },
  }), 'delivered_unverified');
  // no_verifier maps to delivered_unverified too (not just
  // not_required) — a run whose verification gate reports an absent
  // verifier is delivered but unverified, NEVER 'verified', even when the
  // completion-audit gate on its own would otherwise call it verified. This
  // is the case that actually distinguishes the fix: without the explicit
  // no_verifier arm, a clean completionAuditGate falls through to the
  // generic 'verified' return below — silently upgrading an unverified run.
  assert.equal(deriveRunOutcome({
    streamStatus: 'idle',
    verificationGate: { outcome: 'delivered_unverified', reason: 'no_verifier' },
    completionAuditGate: { pass: true, notApplicable: false, coverage: { missing: [], truncatedCount: 0 } },
  }), 'delivered_unverified');
});
