'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  parseObjectiveContract,
  createObjectiveContractForRequest,
  stableRequirementId,
  objectivePolicyForRequest,
  ObjectiveMode,
  RequirementKind,
  ProofPolicy,
} = require('../coding/goal/objective-contract');
const { normalizeTargetPaths, resolveRequirementTargets } = require('../coding/goal/requirement-targets');

function sourceSpan(text, fragment) {
  const start = text.indexOf(fragment);
  assert.notEqual(start, -1);
  return { start, end: start + fragment.length };
}

test('ObjectiveContract preserves exact user text and deterministically normalizes requirements', () => {
  const objectiveText = 'Keep  exact spacing.\nRun npm test in packages/api and fix all failures.';
  const verificationText = 'Run npm test in packages/api';
  const constraintText = 'fix all failures';
  const raw = {
    contractVersion: 2,
    objectiveText,
    mode: 'mutation',
    requirements: [
      {
        text: verificationText,
        source: 'user',
        sourceSpan: sourceSpan(objectiveText, verificationText),
        kind: 'verification',
        proofPolicy: 'runtime_check',
      },
      {
        text: constraintText,
        source: 'user',
        sourceSpan: sourceSpan(objectiveText, constraintText),
        kind: 'constraint',
        proofPolicy: 'artifact',
      },
    ],
    residualText: ['Keep  exact spacing.'],
    createdFrom: {
      sessionId: 'session-1',
      runtimeTurnId: 'turn-1',
      inputId: 'input-1',
    },
  };

  const first = parseObjectiveContract(raw);
  const second = parseObjectiveContract(JSON.parse(JSON.stringify(raw)));

  assert.equal(first.objectiveText, objectiveText);
  assert.equal(first.requirements[1].text, constraintText);
  assert.deepEqual(
    first.requirements.map((requirement) => requirement.requirementId),
    second.requirements.map((requirement) => requirement.requirementId)
  );
  assert.equal(
    first.requirements[0].requirementId,
    stableRequirementId({
      objectiveHash: first.objectiveHash,
      source: 'user',
      sourceSpan: sourceSpan(objectiveText, verificationText),
      text: verificationText,
    })
  );
  assert.deepEqual(first.residualText, ['Keep  exact spacing.']);
  assert.ok(Object.isFrozen(first));
  assert.ok(Object.isFrozen(first.requirements));
  assert.ok(Object.isFrozen(first.requirements[0]));
  assert.throws(() => {
    first.requirements[0].text = 'weakened constraint';
  }, TypeError);
  assert.equal(first.requirements[0].text, verificationText);
});

test('R9b literal selected change intent marks artifact provenance without guessing other selectors', () => {
  const make = (request) => createObjectiveContractForRequest({ objectiveText: 'Update app.js', sessionId: 's', runtimeTurnId: 't', request });
  const baseline = make({});
  for (const request of [
    { codingIntent: { expectsChange: true } },
    { codingIntent: { expects_change: true } },
    { intent: { expectsChange: true } },
    { intent: { expects_change: true } },
    { codingIntent: { expectsChange: true }, intent: { readOnly: true } },
    { mode: 'build', codingIntent: { expectsChange: true } },
  ]) {
    const contract = make(request);
    assert.equal(contract.requirements[0].proofPolicy, 'artifact');
    assert.equal(contract.requirements[0].proofPolicyOrigin, 'explicit_request');
    assert.equal(contract.requirements[0].requirementId, baseline.requirements[0].requirementId);
    assert.equal(contract.objectiveHash, baseline.objectiveHash);
    assert.equal(contract.contractVersion, baseline.contractVersion);
    assert.deepEqual(contract.requirements[0].sourceSpan, baseline.requirements[0].sourceSpan);
  }
  for (const request of [
    {}, { mode: 'build' }, { mode: 'unknown' },
    { codingIntent: { readOnly: false } },
    { codingIntent: { expectsChange: 'true' } },
    { codingIntent: { expects_change: 1 } },
    { codingIntent: { kind: 'mutation' } },
    { codingIntent: {}, intent: { expectsChange: true } },
    { expectsChange: true },
  ]) {
    const contract = make(request);
    assert.equal(contract.requirements[0].proofPolicy, 'artifact');
    assert.equal(contract.requirements[0].proofPolicyOrigin, 'legacy_default');
  }
  for (const [request, policy] of [
    [{ codingIntent: { expectsChange: true, readOnly: true } }, 'read_evidence'],
    [{ codingIntent: { expectsChange: true, expects_change: false } }, 'read_evidence'],
    [{ mode: 'review', codingIntent: { expectsChange: true } }, 'read_evidence'],
    [{ codingIntent: { kind: 'deploy', expectsChange: true } }, 'external_action'],
    [{ codingIntent: { kind: 'mixed', expectsChange: true } }, 'runtime_check'],
  ]) {
    const requirement = make(request).requirements[0];
    assert.equal(requirement.proofPolicy, policy);
    assert.equal(Object.hasOwn(requirement, 'proofPolicyOrigin'), false, 'non-artifact producer policies retain their existing selection');
  }
});

test('R9b optional provenance survives round trip and freeze while invalid present values reject', () => {
  const original = createObjectiveContractForRequest({ objectiveText: 'Update app.js', sessionId: 's', runtimeTurnId: 't' });
  const historical = JSON.parse(JSON.stringify(original));
  delete historical.requirements[0].proofPolicyOrigin;
  const absent = parseObjectiveContract(historical);
  assert.equal(Object.hasOwn(absent.requirements[0], 'proofPolicyOrigin'), false);
  for (const proofPolicyOrigin of ['explicit_request', 'legacy_default']) {
    const raw = { ...historical, requirements: [{ ...historical.requirements[0], proofPolicyOrigin }] };
    const parsed = parseObjectiveContract(raw);
    assert.equal(parsed.requirements[0].proofPolicyOrigin, proofPolicyOrigin);
    assert.deepEqual(parseObjectiveContract(JSON.parse(JSON.stringify(parsed))), parsed);
    assert.equal(Object.isFrozen(parsed.requirements[0]), true);
    assert.throws(() => { parsed.requirements[0].proofPolicyOrigin = 'legacy_default'; }, TypeError);
  }
  for (const proofPolicyOrigin of [undefined, null, '', 'unknown', 'EXPLICIT_REQUEST', false, 0, {}, []]) {
    assert.throws(() => parseObjectiveContract({ ...historical, requirements: [{ ...historical.requirements[0], proofPolicyOrigin }] }), /ProofPolicyOrigin/);
  }
});

test('requirement target resolver resolves the default Fix sum.js request conservatively', () => {
  const objectiveText = 'Fix sum.js to add numbers and run npm test.';
  const contract = createObjectiveContractForRequest({
    objectiveText,
    sessionId: 's',
    runtimeTurnId: 't',
  });
  assert.equal(Object.hasOwn(contract.requirements[0], 'targetPaths'), false, 'legacy request contracts keep their original shape');
  assert.deepEqual(resolveRequirementTargets(contract.requirements[0]), {
    resolved: true,
    paths: ['sum.js'],
    allowedOperations: ['create', 'modify'],
  });
});

test('target path normalization is bounded, portable, duplicate-safe, and immutable', () => {
  const paths = normalizeTargetPaths([String.raw`./src\sum.js`, 'README.md']);
  assert.deepEqual(paths, ['src/sum.js', 'README.md']);
  assert.equal(Object.isFrozen(paths), true);
  for (const invalid of [
    [],
    Array.from({ length: 17 }, (_, index) => `file-${index}.js`),
    [''],
    [1],
    ['../sum.js'],
    ['src/../sum.js'],
    ['/repo/sum.js'],
    ['C:\\repo\\sum.js'],
    ['\\\\server\\share\\sum.js'],
    ['a//sum.js'],
    ['a/./sum.js'],
    ['a.js:stream'],
    ['sum.js\u0000bad'],
    [`sum${String.fromCharCode(0xfffd)}.js`],
    ['a.js', './a.js'],
    ['src\\sum.js', 'src/sum.js'],
    ['x'.repeat(513)],
  ]) {
    assert.throws(() => normalizeTargetPaths(invalid), /target|path/i);
  }
});

test('request artifactTargets seed only the current artifact requirement and remain immutable', () => {
  const objectiveText = 'Fix the requested file.';
  const baseline = createObjectiveContractForRequest({ objectiveText, sessionId: 's', runtimeTurnId: 't' });
  const seeded = createObjectiveContractForRequest({
    objectiveText,
    sessionId: 's',
    runtimeTurnId: 't',
    request: { codingIntent: { expectsChange: true, artifactTargets: ['./sum.js', 'src/helper.js'] } },
  });
  const requirement = seeded.requirements[0];
  assert.deepEqual(requirement.targetPaths, ['sum.js', 'src/helper.js']);
  assert.equal(Object.isFrozen(requirement.targetPaths), true);
  assert.equal(requirement.requirementId, baseline.requirements[0].requirementId);
  assert.deepEqual(requirement.sourceSpan, baseline.requirements[0].sourceSpan);
  assert.equal(requirement.proofPolicy, 'artifact');
  assert.equal(requirement.proofPolicyOrigin, 'explicit_request');
  assert.equal(Object.isFrozen(seeded), true);
  assert.throws(() => { requirement.targetPaths.push('other.js'); }, TypeError);
  assert.deepEqual(parseObjectiveContract(JSON.parse(JSON.stringify(seeded))), seeded);
  assert.deepEqual(resolveRequirementTargets(requirement), {
    resolved: true,
    paths: ['sum.js', 'src/helper.js'],
    allowedOperations: ['create', 'modify'],
  });
  const explicitOnly = createObjectiveContractForRequest({
    objectiveText: 'Improve the requested deliverable.', sessionId: 's', runtimeTurnId: 't',
    request: { codingIntent: { artifactTargets: ['sum.js'] } },
  });
  assert.deepEqual(resolveRequirementTargets(explicitOnly.requirements[0]), {
    resolved: true, paths: ['sum.js'], allowedOperations: ['create', 'modify', 'delete'],
  });

  const readOnly = createObjectiveContractForRequest({
    objectiveText: 'Read README.md.', sessionId: 's', runtimeTurnId: 't',
    request: { codingIntent: { readOnly: true, artifactTargets: ['README.md'] } },
  });
  assert.equal(Object.hasOwn(readOnly.requirements[0], 'targetPaths'), false);
  assert.deepEqual(resolveRequirementTargets(readOnly.requirements[0]), {
    resolved: true, paths: ['README.md'], allowedOperations: ['read'],
  });
  const external = createObjectiveContractForRequest({
    objectiveText: 'Deploy app.js.', sessionId: 's', runtimeTurnId: 't',
    request: { codingIntent: { kind: 'deploy', artifactTargets: ['app.js'] } },
  });
  assert.equal(Object.hasOwn(external.requirements[0], 'targetPaths'), false);
  assert.equal(resolveRequirementTargets(external.requirements[0]).resolved, false);
  assert.throws(() => createObjectiveContractForRequest({
    objectiveText, sessionId: 's', runtimeTurnId: 't',
    request: { codingIntent: { readOnly: true, artifactTargets: ['../outside.js'] } },
  }), /target|path/i, 'structured targets are validated before policy selection');
});

test('optional requirement targetPaths normalize during parse without changing requirement identity', () => {
  const objectiveText = 'Fix sum.js.';
  const requirement = {
    requirementId: 'req_fix_sum', text: objectiveText, source: 'user',
    sourceSpan: { start: 0, end: objectiveText.length }, kind: 'deliverable', proofPolicy: 'artifact',
  };
  const base = {
    contractVersion: 1, objectiveText, mode: 'mutation', requirements: [requirement],
    residualText: [], explicitVerificationCommands: [],
    createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 't' },
  };
  const oldContract = parseObjectiveContract(base);
  const targeted = parseObjectiveContract({
    ...base,
    requirements: [{ ...requirement, targetPaths: [String.raw`./src\sum.js`] }],
  });
  assert.equal(Object.hasOwn(oldContract.requirements[0], 'targetPaths'), false);
  assert.deepEqual(targeted.requirements[0].targetPaths, ['src/sum.js']);
  assert.equal(targeted.requirements[0].requirementId, oldContract.requirements[0].requirementId);
  assert.deepEqual(targeted.requirements[0].sourceSpan, oldContract.requirements[0].sourceSpan);
  assert.equal(targeted.requirements[0].proofPolicy, oldContract.requirements[0].proofPolicy);
  assert.deepEqual(parseObjectiveContract(JSON.parse(JSON.stringify(targeted))), targeted);
  for (const targetPaths of [null, [], ['../sum.js'], ['sum.js', './sum.js']]) {
    assert.throws(() => parseObjectiveContract({
      ...base, requirements: [{ ...requirement, targetPaths }],
    }), /target|path/i);
  }
});

test('target resolver supports unambiguous local verbs and complete same-verb target lists', () => {
  const resolve = (objectiveText, request = {}) => resolveRequirementTargets(
    createObjectiveContractForRequest({ objectiveText, sessionId: 's', runtimeTurnId: 't', request }).requirements[0]
  );
  assert.deepEqual(resolve('Fix `src/sum.js` to add numbers.'), {
    resolved: true, paths: ['src/sum.js'], allowedOperations: ['create', 'modify'],
  });
  for (const fileName of ['src/read.js', 'src/write.js', 'src/from.js']) {
    assert.deepEqual(resolve(`Fix ${fileName}.`), {
      resolved: true, paths: [fileName], allowedOperations: ['create', 'modify'],
    });
  }
  assert.deepEqual(resolve('Create a.js, b.js, and c.js.'), {
    resolved: true, paths: ['a.js', 'b.js', 'c.js'], allowedOperations: ['create'],
  });
  assert.deepEqual(resolve('Write a.js and b.js.'), {
    resolved: true, paths: ['a.js', 'b.js'], allowedOperations: ['create', 'modify'],
  });
  assert.deepEqual(resolve('Delete old.js.'), {
    resolved: true, paths: ['old.js'], allowedOperations: ['delete'],
  });
  assert.deepEqual(resolve('Write src/new.js.'), {
    resolved: true, paths: ['src/new.js'], allowedOperations: ['create', 'modify'],
  });
  assert.deepEqual(resolve('Fix "src/my sum.js".'), {
    resolved: true, paths: ['src/my sum.js'], allowedOperations: ['create', 'modify'],
  });
  assert.deepEqual(resolve('Fix "src/my read.js".'), {
    resolved: true, paths: ['src/my read.js'], allowedOperations: ['create', 'modify'],
  });
  assert.deepEqual(resolve('Read "docs/README.md".', { codingIntent: { readOnly: true } }), {
    resolved: true, paths: ['docs/README.md'], allowedOperations: ['read'],
  });
});

test('target resolver leaves ambiguous, unsafe, opaque, and non-local requirements unresolved', () => {
  const resolve = (objectiveText, request = {}) => resolveRequirementTargets(
    createObjectiveContractForRequest({ objectiveText, sessionId: 's', runtimeTurnId: 't', request }).requirements[0]
  );
  const unresolved = { resolved: false, paths: [], reason: 'requirement_targets_unresolved' };
  for (const objectiveText of [
    'Improve the program.',
    'Use app.js.',
    'Fix sum.js based on helper.js.',
    'Fix sum.js using helper.js.',
    'See README.md and adjust the behavior.',
    'Fix a.js, then update b.js.',
    'Fix a.js b.js.',
    'Fix a.js instead of b.js.',
    'Fix a.js by replacing b.js.',
    'Fix files such as a.js and b.js.',
    'Do not modify app.js.',
    'Fix a.js and read README.md.',
    'Fix https://example.com/sum.js.',
    'Fix /repo/sum.js.',
    'Fix C:\\repo\\sum.js.',
    'Fix \\\\server\\share\\sum.js.',
    'Fix ../sum.js.',
    'Fix all files including a.js and b.js.',
    `Fix sum.js ${'x'.repeat(16_385)}`,
    `Fix ${Array.from({ length: 17 }, (_, index) => `file-${index}.js`).join(', ')}.`,
  ]) {
    assert.deepEqual(resolve(objectiveText), unresolved, objectiveText.slice(0, 80));
  }
  assert.deepEqual(resolve('Deploy app.js.', { codingIntent: { kind: 'deploy' } }), unresolved);
  assert.deepEqual(resolveRequirementTargets({
    source: 'user', proofPolicy: 'runtime_check', text: 'Run npm test on sum.js.', targetPaths: ['sum.js'],
  }), unresolved);
});

test('ObjectiveContract preserves exact verification commands and binds them to current requirements', () => {
  const objectiveText = 'Run npm test -- --runInBand in packages/api.';
  const requirementId = 'req_exact_full_suite';
  const contract = parseObjectiveContract({
    contractVersion: 1,
    objectiveText,
    mode: 'mutation',
    requirements: [{
      requirementId,
      text: 'Run npm test -- --runInBand in packages/api',
      source: 'user',
      sourceSpan: { start: 0, end: objectiveText.length - 1 },
      kind: 'verification',
      proofPolicy: 'runtime_check',
    }],
    residualText: [],
    explicitVerificationCommands: [{
      command: 'npm test -- --runInBand',
      cwdHint: 'packages/api',
      requirementId,
    }],
    createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' },
  });

  assert.deepEqual(contract.explicitVerificationCommands, [{
    command: 'npm test -- --runInBand',
    cwdHint: 'packages/api',
    requirementId,
  }]);
});

test('generated requirement IDs are scoped to the exact objective hash', () => {
  const common = {
    source: 'user',
    sourceSpan: { start: 0, end: 11 },
    text: 'Inspect logs',
  };
  const first = stableRequirementId({ objectiveHash: 'a'.repeat(64), ...common });
  const same = stableRequirementId({ objectiveHash: 'a'.repeat(64), ...common });
  const changedObjective = stableRequirementId({ objectiveHash: 'b'.repeat(64), ...common });

  assert.equal(first, same);
  assert.notEqual(first, changedObjective);
});

test('unmapped imperative or quantified clauses are retained as residual text', () => {
  const objectiveText = 'Update app.js and fix every remaining warning.';
  const contract = parseObjectiveContract({
    contractVersion: 1,
    objectiveText,
    mode: 'mutation',
    requirements: [{
      requirementId: 'req_update',
      text: 'Update app.js',
      source: 'user',
      sourceSpan: { start: 0, end: 13 },
      kind: 'deliverable',
      proofPolicy: 'artifact',
    }],
    residualText: [],
    explicitVerificationCommands: [],
    createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' },
  });

  assert.deepEqual(contract.residualText, ['fix every remaining warning']);
});

test('unmapped negative user constraints are retained as residual text', () => {
  const objectiveText = 'Update app.js and do not modify config.';
  const contract = parseObjectiveContract({
    contractVersion: 1,
    objectiveText,
    mode: 'mutation',
    requirements: [{
      requirementId: 'req_update',
      text: 'Update app.js',
      source: 'user',
      sourceSpan: { start: 0, end: 13 },
      kind: 'deliverable',
      proofPolicy: 'artifact',
    }],
    residualText: [],
    explicitVerificationCommands: [],
    createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' },
  });

  assert.deepEqual(contract.residualText, ['do not modify config']);
});

test('coverage accounting fails closed for unknown unmapped clauses', () => {
  const objectiveText = 'Update app.js and document the public API.';
  const contract = parseObjectiveContract({
    contractVersion: 1,
    objectiveText,
    mode: 'mutation',
    requirements: [{
      requirementId: 'req_update',
      text: 'Update app.js',
      source: 'user',
      sourceSpan: { start: 0, end: 13 },
      kind: 'deliverable',
      proofPolicy: 'artifact',
    }],
    residualText: [],
    explicitVerificationCommands: [],
    createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' },
  });

  assert.deepEqual(contract.residualText, ['document the public API']);
});

test('superseded requirements must point to a distinct current user-steering replacement', () => {
  const objectiveText = 'Update legacy API.';
  const oldRequirement = {
    requirementId: 'req_old',
    text: 'Update legacy API',
    source: 'user',
    sourceSpan: { start: 0, end: 17 },
    kind: 'deliverable',
    proofPolicy: 'artifact',
    status: 'superseded',
    supersededBy: 'req_new',
  };
  const replacement = {
    requirementId: 'req_new',
    text: 'Document the public API',
    source: 'user_steering',
    sourceSpan: null,
    kind: 'deliverable',
    proofPolicy: 'artifact',
    status: 'current',
    supersededBy: null,
  };
  const parse = (requirements) => parseObjectiveContract({
    contractVersion: 2,
    objectiveText,
    mode: 'mutation',
    requirements,
    residualText: [],
    explicitVerificationCommands: [],
    createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' },
  });

  const valid = parse([oldRequirement, replacement]);
  assert.equal(valid.requirements[0].supersededBy, 'req_new');
  assert.throws(() => parse([{ ...oldRequirement, supersededBy: 'missing' }, replacement]), /unknown.*replacement|supersededBy/i);
  assert.throws(() => parse([{ ...oldRequirement, supersededBy: 'req_old' }, replacement]), /distinct|itself|supersededBy/i);
  assert.throws(() => parse([oldRequirement, { ...replacement, status: 'superseded', supersededBy: 'req_old' }]), /current replacement|supersededBy/i);
  assert.throws(() => parse([oldRequirement, { ...replacement, source: 'user' }]), /user_steering|supersededBy/i);
});

test('ObjectiveContract rejects invalid enums, source spans, and command requirement references', () => {
  const base = {
    contractVersion: 1,
    objectiveText: 'Fix every failure.',
    mode: 'mutation',
    requirements: [{
      requirementId: 'req_fix',
      text: 'Fix every failure',
      source: 'user',
      sourceSpan: { start: 0, end: 17 },
      kind: 'coverage',
      proofPolicy: 'runtime_check',
    }],
    residualText: [],
    createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' },
  };

  assert.throws(() => parseObjectiveContract({ ...base, mode: 'guess' }), /unknown ObjectiveMode/i);
  assert.throws(() => parseObjectiveContract({
    ...base,
    requirements: [{ ...base.requirements[0], text: 'Fix one failure' }],
  }), /sourceSpan.*exact user text/i);
  assert.throws(() => parseObjectiveContract({
    ...base,
    explicitVerificationCommands: [{ command: 'npm test', cwdHint: null, requirementId: 'missing' }],
  }), /unknown requirement/i);
});

test('a plain question with no explicit intent and default/build mode is READ_ONLY', () => {
  const text = 'what restaurants should we go to near the office';
  const policy = objectivePolicyForRequest({ mode: 'build' }, text);
  assert.equal(policy.mode, ObjectiveMode.READ_ONLY);
  assert.equal(policy.requirementKind, RequirementKind.BEHAVIOR);
  assert.equal(policy.proofPolicy, ProofPolicy.READ_EVIDENCE);

  // mode '' behaves the same as the 'build' default.
  const policyNoMode = objectivePolicyForRequest({}, text);
  assert.equal(policyNoMode.mode, ObjectiveMode.READ_ONLY);
  assert.equal(policyNoMode.requirementKind, RequirementKind.BEHAVIOR);
  assert.equal(policyNoMode.proofPolicy, ProofPolicy.READ_EVIDENCE);
});

test('an explicit multi-step edit prompt with no intent kind stays MUTATION/DELIVERABLE/ARTIFACT', () => {
  const text = 'take the members in spreadsheet A (E3-E5) and add them to table B';
  const policy = objectivePolicyForRequest({ mode: 'build' }, text);
  assert.equal(policy.mode, ObjectiveMode.MUTATION);
  assert.equal(policy.requirementKind, RequirementKind.DELIVERABLE);
  assert.equal(policy.proofPolicy, ProofPolicy.ARTIFACT);
});

test('an explanation-only prompt is READ_ONLY', () => {
  const policy = objectivePolicyForRequest({ mode: 'build' }, 'explain how the scheduler works');
  assert.equal(policy.mode, ObjectiveMode.READ_ONLY);
  assert.equal(policy.requirementKind, RequirementKind.BEHAVIOR);
  assert.equal(policy.proofPolicy, ProofPolicy.READ_EVIDENCE);
});

test('external-action prompts keep EXTERNAL_ACTION proof regardless of the new default branch', () => {
  const policy = objectivePolicyForRequest({ mode: 'build' }, 'send the report to the team and post it in the channel');
  assert.equal(policy.mode, ObjectiveMode.MUTATION);
  assert.equal(policy.requirementKind, RequirementKind.DELIVERABLE);
  assert.equal(policy.proofPolicy, ProofPolicy.EXTERNAL_ACTION);
});

test('explicit codingIntent readOnly:false with kind "fix" and mode "review" is unaffected (read-only intent still wins)', () => {
  const policy = objectivePolicyForRequest({
    mode: 'review',
    codingIntent: { readOnly: false, kind: 'fix' },
  }, 'fix the off-by-one bug in the paginator');
  assert.equal(policy.mode, ObjectiveMode.READ_ONLY);
  assert.equal(policy.requirementKind, RequirementKind.BEHAVIOR);
  assert.equal(policy.proofPolicy, ProofPolicy.READ_EVIDENCE);
});

test('explicit codingIntent readOnly:false with kind "fix" and mode "build" falls through to MUTATION', () => {
  const policy = objectivePolicyForRequest({
    mode: 'build',
    codingIntent: { readOnly: false, kind: 'fix' },
  }, 'fix the off-by-one bug in the paginator');
  assert.equal(policy.mode, ObjectiveMode.MUTATION);
  assert.equal(policy.requirementKind, RequirementKind.DELIVERABLE);
  assert.equal(policy.proofPolicy, ProofPolicy.ARTIFACT);
});

test('explicit expects_change:true keeps MUTATION/ARTIFACT even for a prompt with no action verb', () => {
  for (const intent of [{ expects_change: true }, { expectsChange: true }]) {
    const policy = objectivePolicyForRequest({ intent }, 'Inspect parser');
    assert.equal(policy.mode, ObjectiveMode.MUTATION);
    assert.equal(policy.proofPolicy, ProofPolicy.ARTIFACT);
    assert.equal(policy.proofPolicyOrigin, 'explicit_request');
  }
});
