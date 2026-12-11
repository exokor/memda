'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  VerificationPlanReason,
  createVerificationPlan,
  planVerification,
  runVerificationPlan,
} = require('../coding/goal/verification-planner');
const {
  VerificationStatus,
  VerificationReason,
  createVerificationResult,
} = require('../coding/goal/goal-state');
const { runVerificationHooks } = require('../coding/project-verification');
const { collectFinalizationFacts } = require('../coding/finalization-service');
const { attestHostArtifactCheck, checkTextArtifact } = require('../coding/goal/artifact-manifest');

function trustedTextChecks(content, artifactPath, workspaceRevision) {
  const contentDigest = crypto.createHash('sha256').update(content).digest('hex');
  return checkTextArtifact({ content, assertions: [{ name: 'requested_plan_sections', requirementIds: ['req_plan'], passed: true }] })
    .map((check) => attestHostArtifactCheck({
      ...check, producer: 'goal_controller_artifact_check_v1', workspaceRevision,
      path: artifactPath, digest: contentDigest, byteLength: Buffer.byteLength(content),
      requirementIds: ['req_plan'], timestamp: '2026-08-13T20:00:00.000Z',
      resultRef: `artifact_check_${check.name}`,
      ...(check.name === 'file_exists' ? { exists: true } : {}),
      ...(check.name === 'markdown_render' ? { parsed: true, rendered: true } : {}),
      ...(check.name === 'no_placeholders' ? { placeholderCount: 0 } : {}),
    }));
}

function tempRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'memda-verification-plan-'));
}

function write(root, relative, value) {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value));
  return target;
}

function contract({ mode = 'mutation', explicit = [], requirements = null } = {}) {
  const rows = requirements || [{
    requirementId: 'req_fix',
    text: 'Fix the incident',
    source: 'user',
    sourceSpan: { start: 0, end: 16 },
    kind: 'behavior',
    proofPolicy: 'runtime_check',
    status: 'current',
    supersededBy: null,
  }];
  return {
    contractVersion: 1,
    objectiveText: 'Fix the incident',
    mode,
    requirements: rows,
    residualText: [],
    explicitVerificationCommands: explicit,
    createdFrom: { sessionId: 'session_1', runtimeTurnId: 'turn_1', inputId: 'input_1' },
  };
}

function revision(sequence = 9) {
  return sequence;
}

test('explicit user command wins exactly and resolves its cwd hint inside a nested repository', () => {
  const root = tempRepo();
  write(root, 'package.json', { scripts: { test: 'node root-test.js' }, workspaces: ['packages/ctm', 'packages/agent'] });
  write(root, '.memda/config.json', { verification: { commands: ['npm run policy'] } });
  write(root, 'packages/ctm/package.json', { scripts: { test: 'node --test' } });
  write(root, 'packages/ctm/server.js', '');
  write(root, 'packages/agent/package.json', { scripts: { test: 'node --test tests/targeted.test.js' } });
  write(root, 'packages/agent/index.js', '');

  const result = planVerification({
    cwd: root,
    contract: contract({ explicit: [{ command: 'npm test', cwdHint: 'packages/ctm', requirementId: 'req_fix' }] }),
    changedFiles: ['packages/ctm/server.js', 'packages/agent/index.js'],
    workspaceRevision: revision(),
  });

  assert.equal(result.reason, VerificationPlanReason.EXPLICIT_USER_COMMAND);
  assert.equal(result.required, true);
  assert.equal(result.checks.length, 1);
  assert.equal(result.checks[0].command, 'npm test');
  assert.equal(result.checks[0].projectRoot, fs.realpathSync(path.join(root, 'packages/ctm')));
  assert.deepEqual(result.checks[0].requirementIds, ['req_fix']);
});

test('changed-file and explicit cwd resolution cannot follow a symlink outside the repository', () => {
  const root = tempRepo();
  const outside = tempRepo();
  write(root, 'package.json', { scripts: { test: 'exit 0' } });
  write(outside, 'index.js', '');
  fs.symlinkSync(outside, path.join(root, 'escape'));
  assert.throws(() => planVerification({
    cwd: root,
    contract: contract(),
    changedFiles: ['escape/index.js'],
    workspaceRevision: 1,
  }), /escapes repository root/i);
  assert.throws(() => planVerification({
    cwd: root,
    contract: contract({ explicit: [{ command: 'npm test', cwdHint: 'escape', requirementId: 'req_fix' }] }),
    changedFiles: [],
    workspaceRevision: 1,
  }), /escapes repository root/i);
});

test('nonexistent changed files below external symlinks and symlinked manifests are rejected', () => {
  const root = tempRepo();
  const outside = tempRepo();
  write(root, 'package.json', { scripts: { test: 'exit 0' } });
  write(outside, 'package.json', { scripts: { test: 'exit 0' } });
  fs.symlinkSync(outside, path.join(root, 'linked-package'));
  assert.throws(() => planVerification({
    cwd: root,
    contract: contract(),
    changedFiles: ['linked-package/src/new-file.js'],
    workspaceRevision: 1,
  }), /escapes repository root/i);

  const packageRoot = path.join(root, 'packages', 'api');
  fs.mkdirSync(packageRoot, { recursive: true });
  fs.symlinkSync(path.join(outside, 'package.json'), path.join(packageRoot, 'package.json'));
  assert.throws(() => planVerification({
    cwd: root,
    contract: contract(),
    changedFiles: ['packages/api/src/new-file.js'],
    workspaceRevision: 1,
  }), /manifest.*escapes|escapes.*manifest/i);
});

test('handcrafted plans cannot name a symlinked or nonexistent execution root', () => {
  const root = tempRepo();
  const outside = tempRepo();
  fs.symlinkSync(outside, path.join(root, 'escape'));
  const raw = {
    required: true,
    reason: VerificationPlanReason.SAFE_DEFAULT,
    repositoryRoot: root,
    workspaceRevision: 1,
    checks: [{
      checkId: 'check_1', requirementIds: ['req_fix'], projectRoot: path.join(root, 'escape'),
      command: 'npm test', source: 'package.json',
    }],
  };
  assert.throws(() => createVerificationPlan(raw), /escapes repository root/i);
  raw.checks[0].projectRoot = path.join(root, 'does-not-exist');
  assert.throws(() => createVerificationPlan(raw), /must exist|directory/i);
});

test('repository verification policy outranks nearest package scripts', () => {
  const root = tempRepo();
  write(root, 'package.json', { workspaces: ['packages/*'] });
  write(root, '.memda/config.json', { verification: { commands: ['node policy-check.js'] } });
  write(root, 'packages/api/package.json', { scripts: { verify: 'node package-check.js' } });
  write(root, 'packages/api/src/index.js', '');

  const result = planVerification({
    cwd: root,
    contract: contract(),
    changedFiles: ['packages/api/src/index.js'],
    workspaceRevision: revision(),
  });

  assert.equal(result.reason, VerificationPlanReason.REPOSITORY_POLICY);
  assert.deepEqual(result.checks.map((check) => [check.command, check.projectRoot]), [
    ['node policy-check.js', fs.realpathSync(root)],
  ]);
});

test('nearest owning packages are planned independently in a nested workspace', () => {
  const root = tempRepo();
  write(root, 'package.json', { workspaces: ['packages/*'] });
  write(root, 'packages/api/package.json', { scripts: { verify: 'node verify.js' } });
  write(root, 'packages/api/src/index.js', '');
  write(root, 'packages/web/package.json', { scripts: { test: 'node test.js', lint: 'node lint.js' } });
  write(root, 'packages/web/src/index.js', '');

  const result = planVerification({
    cwd: root,
    contract: contract(),
    changedFiles: ['packages/api/src/index.js', 'packages/web/src/index.js'],
    workspaceRevision: revision(),
  });

  assert.equal(result.reason, VerificationPlanReason.OWNING_PROJECT);
  assert.deepEqual(result.checks.map((check) => [path.relative(fs.realpathSync(root), check.projectRoot), check.command]), [
    ['packages/api', 'npm run --silent verify'],
    ['packages/web', 'npm run --silent test'],
    ['packages/web', 'npm run --silent lint'],
  ]);
});

test('a verifier in one changed package cannot hide another changed package with no safe verifier', () => {
  const root = tempRepo();
  write(root, 'package.json', { workspaces: ['packages/*'], scripts: { test: 'node unrelated-root-test.js' } });
  write(root, 'packages/api/package.json', { scripts: { test: 'node test.js' } });
  write(root, 'packages/api/src/index.js', '');
  write(root, 'packages/web/package.json', { scripts: {} });
  write(root, 'packages/web/src/index.js', '');
  const result = planVerification({
    cwd: root,
    contract: contract(),
    changedFiles: ['packages/api/src/index.js', 'packages/web/src/index.js'],
    workspaceRevision: revision(),
  });
  assert.equal(result.reason, VerificationPlanReason.NO_SAFE_VERIFIER);
  assert.deepEqual(result.checks, []);
});

test('root fallback covers affected packages only through explicit npm/yarn/pnpm workspace invocation', async (t) => {
  const cases = [
    { name: 'npm', root: { workspaces: ['packages/*'], scripts: { test: 'npm test --workspaces' } } },
    { name: 'yarn', root: { workspaces: { packages: ['packages/*'] }, scripts: { test: 'yarn workspaces foreach run test' } } },
    {
      name: 'pnpm',
      root: { scripts: { test: 'pnpm --recursive test' } },
      extra: (root) => write(root, 'pnpm-workspace.yaml', 'packages:\n  - packages/*\n'),
    },
  ];
  for (const item of cases) {
    await t.test(item.name, () => {
      const root = tempRepo();
      write(root, 'package.json', item.root);
      item.extra?.(root);
      write(root, 'packages/api/package.json', { name: '@repo/api', scripts: {} });
      write(root, 'packages/api/src/index.js', '');
      write(root, 'packages/web/package.json', { name: '@repo/web', scripts: {} });
      write(root, 'packages/web/src/index.js', '');
      const result = planVerification({
        cwd: root,
        contract: contract(),
        changedFiles: ['packages/api/src/index.js', 'packages/web/src/index.js'],
        workspaceRevision: 1,
      });
      assert.equal(result.reason, VerificationPlanReason.SAFE_DEFAULT);
      assert.equal(result.checks.length, 1);
      assert.equal(result.checks[0].projectRoot, fs.realpathSync(root));
    });
  }
});

test('broad workspace commands fail closed when disabled, narrowed, or excluded', async (t) => {
  const cases = [
    ['npm disabled equals', 'npm test --workspaces=false'],
    ['npm disabled before broad', 'npm test --no-workspaces --workspaces'],
    ['npm narrowed after broad', 'npm test --workspaces --include=@repo/api'],
    ['npm excluded before broad', 'npm test --exclude @repo/web --workspaces'],
    ['yarn narrowed equals', 'yarn workspaces foreach --from=@repo/api run test'],
    ['yarn exclusion', 'yarn workspaces foreach --exclude @repo/web run test'],
    ['pnpm narrowed equals', 'pnpm --recursive --filter=@repo/api test'],
    ['pnpm exclusion before broad', "pnpm --filter '!@repo/web' -r test"],
    ['unknown npm option is not assumed broad-safe', 'npm test --workspaces --changed=@repo/api'],
    ['unknown yarn option is not assumed broad-safe', 'yarn workspaces foreach --affected run test'],
    ['unknown pnpm option is not assumed broad-safe', 'pnpm --recursive --changed-since=main test'],
  ];
  for (const [name, script] of cases) {
    await t.test(name, () => {
      const root = tempRepo();
      write(root, 'package.json', { workspaces: ['packages/*'], scripts: { test: script } });
      write(root, 'packages/api/package.json', { name: '@repo/api', scripts: {} });
      write(root, 'packages/api/src/index.js', '');
      write(root, 'packages/web/package.json', { name: '@repo/web', scripts: {} });
      write(root, 'packages/web/src/index.js', '');
      const result = planVerification({
        cwd: root,
        contract: contract(),
        changedFiles: ['packages/api/src/index.js', 'packages/web/src/index.js'],
        workspaceRevision: 1,
      });
      assert.equal(result.reason, VerificationPlanReason.NO_SAFE_VERIFIER);
      assert.deepEqual(result.checks, []);
    });
  }
});

test('explicit workspace selectors cover only the exact complete affected set', async (t) => {
  const accepted = [
    ['npm selectors with equals and reordered owners', 'npm test --workspace=packages/web --workspace @repo/api'],
    ['pnpm selectors with equals and space forms', 'pnpm --filter=@repo/web --filter @repo/api test'],
  ];
  for (const [name, script] of accepted) {
    await t.test(name, () => {
      const root = tempRepo();
      write(root, 'package.json', { workspaces: ['packages/*'], scripts: { test: script } });
      write(root, 'packages/api/package.json', { name: '@repo/api', scripts: {} });
      write(root, 'packages/api/src/index.js', '');
      write(root, 'packages/web/package.json', { name: '@repo/web', scripts: {} });
      write(root, 'packages/web/src/index.js', '');
      const result = planVerification({
        cwd: root,
        contract: contract(),
        changedFiles: ['packages/api/src/index.js', 'packages/web/src/index.js'],
        workspaceRevision: 1,
      });
      assert.equal(result.reason, VerificationPlanReason.SAFE_DEFAULT);
      assert.equal(result.checks.length, 1);
    });
  }

  const rejected = [
    ['missing owner', 'npm test --workspace=@repo/api'],
    ['unaffected extra selector', 'npm test --workspace=@repo/api --workspace=@repo/web --workspace=@repo/other'],
    ['negative selector', 'pnpm --filter=@repo/api --filter=!@repo/web test'],
  ];
  for (const [name, script] of rejected) {
    await t.test(name, () => {
      const root = tempRepo();
      write(root, 'package.json', { workspaces: ['packages/*'], scripts: { test: script } });
      write(root, 'packages/api/package.json', { name: '@repo/api', scripts: {} });
      write(root, 'packages/api/src/index.js', '');
      write(root, 'packages/web/package.json', { name: '@repo/web', scripts: {} });
      write(root, 'packages/web/src/index.js', '');
      const result = planVerification({
        cwd: root,
        contract: contract(),
        changedFiles: ['packages/api/src/index.js', 'packages/web/src/index.js'],
        workspaceRevision: 1,
      });
      assert.equal(result.reason, VerificationPlanReason.NO_SAFE_VERIFIER);
    });
  }
});

test('workspace coverage grammar rejects shell expansion and control while preserving literal selectors', async (t) => {
  const rejected = [
    ['command substitution', 'npm test --workspaces $(printf -- --workspace=@repo/api)'],
    ['parameter expansion', 'npm test --workspaces ${WORKSPACE_FLAGS}'],
    ['dollar variable', 'npm test --workspaces $WORKSPACE_FLAGS'],
    ['backticks', 'npm test --workspaces `printf flags`'],
    ['process substitution', 'npm test --workspaces <(printf flags)'],
    ['subshell control', 'npm test --workspaces (printf flags)'],
    ['glob star', 'npm test --workspace @repo/*'],
    ['glob question', 'npm test --workspace @repo/ap?'],
    ['glob bracket', 'npm test --workspace @repo/[aw]eb'],
    ['brace expansion', 'npm test --workspace @repo/{api,web}'],
    ['tilde word', 'npm test --workspace ~/api'],
    ['double-quoted glob remains ambiguous', 'npm test --workspace "@repo/*"'],
    ['broad command cannot hide a trailing glob', 'npm test --workspaces "*.js"'],
    ['redirection', 'npm test --workspaces > result.log'],
    ['newline', 'npm test --workspaces\nprintf injected'],
  ];
  for (const [name, script] of rejected) {
    await t.test(name, () => {
      const root = tempRepo();
      write(root, 'package.json', { workspaces: ['packages/*'], scripts: { test: script } });
      write(root, 'packages/api/package.json', { name: '@repo/api', scripts: {} });
      write(root, 'packages/api/src/index.js', '');
      const result = planVerification({
        cwd: root, contract: contract(), changedFiles: ['packages/api/src/index.js'], workspaceRevision: 1,
      });
      assert.equal(result.reason, VerificationPlanReason.NO_SAFE_VERIFIER);
    });
  }

  await t.test('single-quoted and escaped dollars are literal selector characters', () => {
    const root = tempRepo();
    write(root, 'package.json', {
      workspaces: ['packages/*'],
      scripts: { test: "npm test --workspace '$repo/api' --workspace \\$repo/web" },
    });
    write(root, 'packages/api/package.json', { name: '$repo/api', scripts: {} });
    write(root, 'packages/api/src/index.js', '');
    write(root, 'packages/web/package.json', { name: '$repo/web', scripts: {} });
    write(root, 'packages/web/src/index.js', '');
    const result = planVerification({
      cwd: root,
      contract: contract(),
      changedFiles: ['packages/api/src/index.js', 'packages/web/src/index.js'],
      workspaceRevision: 1,
    });
    assert.equal(result.reason, VerificationPlanReason.SAFE_DEFAULT);
  });

  await t.test('single-quoted and escaped metacharacters are exact literal selectors', () => {
    const root = tempRepo();
    write(root, 'package.json', {
      workspaces: ['packages/*'],
      scripts: { test: "npm test --workspace '@repo/*' --workspace \\~literal" },
    });
    write(root, 'packages/api/package.json', { name: '@repo/*', scripts: {} });
    write(root, 'packages/api/src/index.js', '');
    write(root, 'packages/web/package.json', { name: '~literal', scripts: {} });
    write(root, 'packages/web/src/index.js', '');
    const result = planVerification({
      cwd: root,
      contract: contract(),
      changedFiles: ['packages/api/src/index.js', 'packages/web/src/index.js'],
      workspaceRevision: 1,
    });
    assert.equal(result.reason, VerificationPlanReason.SAFE_DEFAULT);
  });
});

test('broad workspace commands cannot ignore quoted or escaped literal operands', async (t) => {
  const cases = [
    ['npm single quoted star', "npm test --workspaces '*'"],
    ['npm escaped star', 'npm test --workspaces \\*'],
    ['pnpm single quoted bracket', "pnpm -r test '[x]'"],
    ['pnpm escaped bracket', 'pnpm -r test \\[x\\]'],
    ['npm escaped tilde', 'npm test --workspaces \\~literal'],
  ];
  for (const [name, script] of cases) {
    await t.test(name, () => {
      const root = tempRepo();
      write(root, 'package.json', { workspaces: ['packages/*'], scripts: { test: script } });
      write(root, 'packages/api/package.json', { name: '@repo/api', scripts: {} });
      write(root, 'packages/api/src/index.js', '');
      const result = planVerification({
        cwd: root, contract: contract(), changedFiles: ['packages/api/src/index.js'], workspaceRevision: 1,
      });
      assert.equal(result.reason, VerificationPlanReason.NO_SAFE_VERIFIER);
    });
  }

  await t.test('literal selector metacharacter must exactly name the affected owner', () => {
    const root = tempRepo();
    write(root, 'package.json', {
      workspaces: ['packages/*'], scripts: { test: "npm test --workspace '*'" },
    });
    write(root, 'packages/api/package.json', { name: '*', scripts: {} });
    write(root, 'packages/api/src/index.js', '');
    const result = planVerification({
      cwd: root, contract: contract(), changedFiles: ['packages/api/src/index.js'], workspaceRevision: 1,
    });
    assert.equal(result.reason, VerificationPlanReason.SAFE_DEFAULT);
  });
});

test('repository-root manifests cannot resolve outside the physical repository', () => {
  const root = tempRepo();
  const outside = tempRepo();
  write(outside, 'package.json', { workspaces: ['packages/*'], scripts: { test: 'npm test --workspaces' } });
  fs.symlinkSync(path.join(outside, 'package.json'), path.join(root, 'package.json'));
  write(root, 'packages/api/package.json', { name: '@repo/api', scripts: {} });
  write(root, 'packages/api/src/index.js', '');
  assert.throws(() => planVerification({
    cwd: root,
    contract: contract(),
    changedFiles: ['packages/api/src/index.js'],
    workspaceRevision: 1,
  }), /manifest.*escapes|escapes.*manifest/i);

  const pnpmRoot = tempRepo();
  const pnpmOutside = tempRepo();
  write(pnpmRoot, 'package.json', { scripts: { test: 'pnpm --recursive test' } });
  const externalWorkspace = write(pnpmOutside, 'pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
  fs.symlinkSync(externalWorkspace, path.join(pnpmRoot, 'pnpm-workspace.yaml'));
  write(pnpmRoot, 'packages/api/package.json', { name: '@repo/api', scripts: {} });
  write(pnpmRoot, 'packages/api/src/index.js', '');
  assert.throws(() => planVerification({
    cwd: pnpmRoot,
    contract: contract(),
    changedFiles: ['packages/api/src/index.js'],
    workspaceRevision: 1,
  }), /workspace manifest.*escapes|escapes.*workspace manifest/i);
});

test('repository policy config and hook sources cannot resolve outside the physical repository', () => {
  const configRoot = tempRepo();
  const configOutside = tempRepo();
  write(configRoot, 'package.json', {});
  const externalConfig = write(configOutside, 'config.json', {
    verification: { commands: ['node external-policy.js'] },
  });
  fs.mkdirSync(path.join(configRoot, '.memda'), { recursive: true });
  fs.symlinkSync(externalConfig, path.join(configRoot, '.memda', 'config.json'));
  write(configRoot, 'index.js', '');
  assert.throws(() => planVerification({
    cwd: configRoot,
    contract: contract(),
    changedFiles: ['index.js'],
    workspaceRevision: 1,
  }), /config.*escapes|escapes.*config/i);

  const hookRoot = tempRepo();
  const hookOutside = tempRepo();
  write(hookRoot, 'package.json', {});
  const externalHook = write(hookOutside, 'verify', '#!/bin/sh\nexit 0\n');
  fs.mkdirSync(path.join(hookRoot, '.memda', 'hooks'), { recursive: true });
  fs.symlinkSync(externalHook, path.join(hookRoot, '.memda', 'hooks', 'verify'));
  write(hookRoot, 'index.js', '');
  assert.throws(() => planVerification({
    cwd: hookRoot,
    contract: contract(),
    changedFiles: ['index.js'],
    workspaceRevision: 1,
  }), /hook.*escapes|escapes.*hook/i);
});

test('regular contained repository policy sources retain physical provenance', () => {
  const configRoot = tempRepo();
  write(configRoot, 'package.json', {});
  const configFile = write(configRoot, '.memda/config.json', {
    verification: { commands: ['node policy-check.js'] },
  });
  write(configRoot, 'index.js', '');
  const configPlan = planVerification({
    cwd: configRoot,
    contract: contract(),
    changedFiles: ['index.js'],
    workspaceRevision: 1,
  });
  assert.equal(configPlan.reason, VerificationPlanReason.REPOSITORY_POLICY);
  assert.equal(configPlan.checks[0].source, 'project-config');
  assert.equal(configPlan.checks[0].sourcePath, fs.realpathSync(configFile));

  const hookRoot = tempRepo();
  write(hookRoot, 'package.json', {});
  const hookFile = write(hookRoot, '.memda/hooks/verify', '#!/bin/sh\nexit 0\n');
  write(hookRoot, 'index.js', '');
  const hookPlan = planVerification({
    cwd: hookRoot,
    contract: contract(),
    changedFiles: ['index.js'],
    workspaceRevision: 1,
  });
  assert.equal(hookPlan.reason, VerificationPlanReason.REPOSITORY_POLICY);
  assert.equal(hookPlan.checks[0].sourcePath, fs.realpathSync(hookFile));
  assert.match(hookPlan.checks[0].command, new RegExp(fs.realpathSync(hookFile).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('a root workspace command that selects only one package cannot cover multiple affected packages', () => {
  const root = tempRepo();
  write(root, 'package.json', {
    workspaces: ['packages/*'],
    scripts: { test: 'npm test --workspace @repo/api' },
  });
  write(root, 'packages/api/package.json', { name: '@repo/api', scripts: {} });
  write(root, 'packages/api/src/index.js', '');
  write(root, 'packages/web/package.json', { name: '@repo/web', scripts: {} });
  write(root, 'packages/web/src/index.js', '');
  const result = planVerification({
    cwd: root,
    contract: contract(),
    changedFiles: ['packages/api/src/index.js', 'packages/web/src/index.js'],
    workspaceRevision: 1,
  });
  assert.equal(result.reason, VerificationPlanReason.NO_SAFE_VERIFIER);
});

test('safe root default is used only after no owning package verifier applies', () => {
  const root = tempRepo();
  write(root, 'package.json', { scripts: { test: 'node test.js' } });
  write(root, 'src/index.js', '');
  const result = planVerification({
    cwd: root,
    contract: contract(),
    changedFiles: ['src/index.js'],
    workspaceRevision: revision(),
  });
  assert.equal(result.reason, VerificationPlanReason.SAFE_DEFAULT);
  assert.deepEqual(result.checks.map((check) => check.command), ['npm run --silent test']);
});

test('explicit verification opt-out cannot become a synthetic pass or detected fallback', async () => {
  const root = tempRepo();
  write(root, 'package.json', { scripts: { test: 'exit 0' } });
  write(root, 'index.js', '');
  const plan = planVerification({
    cwd: root,
    contract: contract(),
    changedFiles: ['index.js'],
    workspaceRevision: 1,
    config: { verify: false },
  });
  assert.equal(plan.reason, VerificationPlanReason.NO_SAFE_VERIFIER);
  const result = await runVerificationPlan({ plan, workspaceRevision: 1 });
  assert.equal(result.status, VerificationStatus.NOT_RUN);
  assert.equal(result.reason, VerificationReason.NO_SAFE_VERIFIER);
});

test('mutation with no safe verifier is required/not_run while read-only is distinct not-applicable', async () => {
  const root = tempRepo();
  write(root, 'README.md', 'notes');
  const requiredPlan = planVerification({
    cwd: root,
    contract: contract(),
    changedFiles: ['README.md'],
    workspaceRevision: revision(),
  });
  assert.equal(requiredPlan.required, true);
  assert.equal(requiredPlan.reason, VerificationPlanReason.NO_SAFE_VERIFIER);
  const requiredResult = await runVerificationPlan({ plan: requiredPlan, workspaceRevision: revision() });
  assert.equal(requiredResult.status, VerificationStatus.NOT_RUN);
  assert.equal(requiredResult.reason, VerificationReason.NO_SAFE_VERIFIER);

  const readPlan = planVerification({
    cwd: root,
    contract: contract({
      mode: 'read_only',
      requirements: [{
        requirementId: 'req_read', text: 'Read current state', source: 'user', sourceSpan: null,
        kind: 'behavior', proofPolicy: 'read_evidence', status: 'current', supersededBy: null,
      }],
    }),
    changedFiles: [],
    workspaceRevision: revision(),
  });
  assert.equal(readPlan.required, false);
  assert.equal(readPlan.reason, VerificationPlanReason.NOT_REQUIRED);
  const readResult = await runVerificationPlan({ plan: readPlan, workspaceRevision: revision() });
  assert.equal(readResult.status, VerificationStatus.NOT_RUN);
  assert.equal(readResult.reason, VerificationReason.NOT_REQUIRED);
});

test('intentional plan plus scratch and cache does not require an unrelated code verifier', () => {
  const root = tempRepo();
  write(root, 'promotion-trim-plan.md', '# Plan\n\nReady.');
  write(root, '.tmp-work/notes.txt', 'scratch');
  write(root, '.ruff_cache/state', 'cache');
  const result = planVerification({
    cwd: root,
    contract: contract(),
    changedFiles: ['promotion-trim-plan.md', '.tmp-work/notes.txt', '.ruff_cache/state'],
    artifactManifest: {
      workspaceRevision: 14,
      artifacts: [
        { path: 'promotion-trim-plan.md', class: 'plan', intentional: true, checks: trustedTextChecks('# Plan\n\nReady.', 'promotion-trim-plan.md', 14) },
        { path: '.tmp-work/notes.txt', class: 'scratch', intentional: false },
        { path: '.ruff_cache/state', class: 'cache', intentional: false },
      ],
    },
    workspaceRevision: 14,
  });

  assert.equal(result.required, false);
  assert.equal(result.reason, VerificationPlanReason.NOT_REQUIRED);
  assert.deepEqual(result.checks, []);
});

test('source code remains fail-closed when the same repository has no safe verifier', () => {
  const root = tempRepo();
  write(root, 'index.js', 'module.exports = {};');
  const result = planVerification({
    cwd: root,
    contract: contract(),
    changedFiles: ['index.js'],
    artifactManifest: {
      artifacts: [{ path: 'index.js', class: 'source_code', intentional: true }],
    },
    workspaceRevision: 15,
  });

  assert.equal(result.required, true);
  assert.equal(result.reason, VerificationPlanReason.NO_SAFE_VERIFIER);
});

test('mixed code and checked docs remains verification-required', () => {
  const root = tempRepo();
  write(root, 'app.js', 'module.exports = {};');
  write(root, 'plan.md', '# Plan\n\nReady.');
  const result = planVerification({ cwd: root, contract: contract(), changedFiles: ['app.js', 'plan.md'], workspaceRevision: 16,
    artifactManifest: { workspaceRevision: 16, artifacts: [
      { path: 'app.js', class: 'source_code', intentional: true },
      { path: 'plan.md', class: 'plan', intentional: true, checks: trustedTextChecks('# Plan\n\nReady.', 'plan.md', 16) },
    ] } });
  assert.equal(result.required, true);
  assert.equal(result.reason, VerificationPlanReason.NO_SAFE_VERIFIER);
});

test('incident full npm test cannot be satisfied by an earlier targeted command or wrong cwd', async () => {
  const root = tempRepo();
  write(root, 'packages/ctm/package.json', { scripts: { test: 'exit 0' } });
  write(root, 'packages/ctm/server.js', '');
  const plan = planVerification({
    cwd: root,
    contract: contract({ explicit: [{ command: 'npm test', cwdHint: 'packages/ctm', requirementId: 'req_fix' }] }),
    changedFiles: ['packages/ctm/server.js'],
    workspaceRevision: revision(),
  });
  const targeted = [{
    command: 'node --test packages/agent/tests/goal-completion-evaluator.test.js',
    cwd: root,
    exitCode: 0,
    status: 'passed',
  }];
  const result = await runVerificationPlan({
    plan,
    workspaceRevision: revision(),
    priorResults: targeted,
    execute: async ({ command, cwd }) => ({ command, cwd, exitCode: 0, stdout: 'full suite ok', stderr: '' }),
  });
  assert.equal(result.status, VerificationStatus.PASSED);
  assert.equal(result.checks.length, 1);
  assert.equal(result.checks[0].command, 'npm test');
  assert.equal(result.checks[0].projectRoot, fs.realpathSync(path.join(root, 'packages/ctm')));
  assert.notEqual(result.checks[0].resultRef, undefined);
});

test('executed checks bind exact facts and digest at the requested workspace revision', async () => {
  const root = tempRepo();
  write(root, 'package.json', { scripts: { test: 'exit 0' } });
  write(root, 'index.js', '');
  const plan = planVerification({ cwd: root, contract: contract(), changedFiles: ['index.js'], workspaceRevision: 12 });
  const result = await runVerificationPlan({
    plan,
    workspaceRevision: 12,
    now: () => '2026-08-11T18:00:00.000Z',
    execute: async ({ command, cwd }) => ({ command, cwd, exitCode: 0, signal: null, timedOut: false, truncated: false, stdout: 'ok\n', stderr: '' }),
  });
  const check = result.checks[0];
  assert.equal(result.status, VerificationStatus.PASSED);
  assert.equal(result.workspaceRevision, 12);
  assert.equal(check.command, plan.checks[0].command);
  assert.equal(check.projectRoot, fs.realpathSync(root));
  assert.equal(check.exitCode, 0);
  assert.equal(check.status, 'passed');
  assert.equal(check.outputDigest, crypto.createHash('sha256').update('{"stderr":"","stdout":"ok\\n"}').digest('hex'));
  assert.equal(check.timestamp, '2026-08-11T18:00:00.000Z');
  assert.equal(check.signal, null);
  assert.equal(check.timedOut, false);
  assert.equal(check.truncated, false);
  assert.deepEqual(check.requirementIds, ['req_fix']);
});

test('an executor reporting a different command or cwd fails closed as not_run', async () => {
  const root = tempRepo();
  write(root, 'package.json', { scripts: { test: 'exit 0' } });
  write(root, 'index.js', '');
  const plan = planVerification({ cwd: root, contract: contract(), changedFiles: ['index.js'], workspaceRevision: 12 });
  const result = await runVerificationPlan({
    plan,
    workspaceRevision: 12,
    execute: async () => ({ command: 'npm run targeted', cwd: path.join(root, 'elsewhere'), exitCode: 0, stdout: 'ok', stderr: '' }),
  });
  assert.equal(result.status, VerificationStatus.NOT_RUN);
  assert.equal(result.reason, VerificationReason.INTERRUPTED);
  assert.equal(result.checks[0].command, plan.checks[0].command);
  assert.equal(result.checks[0].projectRoot, plan.checks[0].projectRoot);
});

test('custom executors must report both exact command and physical cwd while the trusted default adapter binds them', async () => {
  const root = tempRepo();
  write(root, 'package.json', { scripts: { test: 'exit 0' } });
  write(root, 'index.js', '');
  const plan = planVerification({ cwd: root, contract: contract(), changedFiles: ['index.js'], workspaceRevision: 3 });
  for (const execution of [
    { exitCode: 0, stdout: 'missing both' },
    { command: plan.checks[0].command, exitCode: 0, stdout: 'missing cwd' },
    { cwd: plan.checks[0].projectRoot, exitCode: 0, stdout: 'missing command' },
  ]) {
    const result = await runVerificationPlan({
      plan, workspaceRevision: 3, execute: async () => execution,
    });
    assert.equal(result.status, VerificationStatus.NOT_RUN);
    assert.equal(result.checks[0].status, VerificationStatus.NOT_RUN);
  }

  const defaultResult = await runVerificationPlan({ plan, workspaceRevision: 3 });
  assert.equal(defaultResult.status, VerificationStatus.PASSED);
  assert.equal(defaultResult.checks[0].command, plan.checks[0].command);
  assert.equal(defaultResult.checks[0].projectRoot, fs.realpathSync(root));
});

for (const [name, execution] of [
  ['timeout', { exitCode: null, signal: 'SIGTERM', timedOut: true, truncated: false, stdout: '', stderr: 'timeout' }],
  ['signal', { exitCode: null, signal: 'SIGINT', timedOut: false, truncated: false, stdout: '', stderr: 'signal' }],
  ['truncation', { exitCode: 0, signal: null, timedOut: false, truncated: true, stdout: 'partial', stderr: '' }],
]) {
  test(`${name} execution fails closed instead of becoming a pass`, async () => {
    const root = tempRepo();
    write(root, 'package.json', { scripts: { test: 'exit 0' } });
    write(root, 'index.js', '');
    const plan = planVerification({ cwd: root, contract: contract(), changedFiles: ['index.js'], workspaceRevision: 4 });
    const result = await runVerificationPlan({
      plan,
      workspaceRevision: 4,
      execute: async ({ command, cwd }) => ({ command, cwd, ...execution }),
    });
    assert.notEqual(result.status, VerificationStatus.PASSED);
    assert.equal(result.reason, VerificationReason.INTERRUPTED);
    assert.equal(result.checks[0].status, 'not_run');
  });
}

test('nonzero and partial multi-check failures bind executed facts and fail closed', async () => {
  const root = tempRepo();
  write(root, 'package.json', { scripts: { test: 'exit 0', lint: 'exit 0' } });
  write(root, 'index.js', '');
  const plan = planVerification({ cwd: root, contract: contract(), changedFiles: ['index.js'], workspaceRevision: 2 });
  let count = 0;
  const result = await runVerificationPlan({
    plan,
    workspaceRevision: 2,
    execute: async ({ command, cwd }) => ({ command, cwd, exitCode: count++ === 0 ? 0 : 7, stdout: '', stderr: '' }),
  });
  assert.equal(result.status, VerificationStatus.FAILED);
  assert.equal(result.reason, VerificationReason.COMMAND_FAILED);
  assert.deepEqual(result.checks.map((check) => check.status), ['passed', 'failed']);
});

test('stale workspace revision refuses execution and returns stale not_run', async () => {
  const root = tempRepo();
  write(root, 'package.json', { scripts: { test: 'exit 0' } });
  write(root, 'index.js', '');
  const plan = planVerification({ cwd: root, contract: contract(), changedFiles: ['index.js'], workspaceRevision: 3 });
  let called = false;
  const result = await runVerificationPlan({
    plan,
    workspaceRevision: 4,
    execute: async () => { called = true; return { exitCode: 0 }; },
  });
  assert.equal(called, false);
  assert.equal(result.status, VerificationStatus.NOT_RUN);
  assert.equal(result.reason, VerificationReason.STALE_AFTER_CHANGE);
});

test('typed plan and result constructors reject contradictory or incomplete durable facts', () => {
  assert.throws(() => createVerificationPlan({ required: true, reason: 'safe_default', workspaceRevision: 1, checks: [] }), /checks/i);
  assert.throws(() => createVerificationResult({
    required: true,
    status: 'passed',
    reason: 'passed',
    planId: 'plan_legacy_shape',
    workspaceRevision: 1,
    checks: [{
      checkId: 'check_1',
      requirementIds: ['req_fix'], projectRoot: '/repo', command: 'npm test', exitCode: 0,
      resultRef: 'result_legacy_shape',
    }],
  }), /durable execution facts|outputDigest|status/i);
  assert.equal(require('../coding/goal/goal-state').createLegacyVerificationResult, undefined);
  assert.equal(require('../coding/goal/goal-state').isLegacyVerificationResult, undefined);

  assert.throws(() => createVerificationResult({
    required: true, status: 'failed', reason: 'command_failed', planId: 'plan_1', workspaceRevision: 1,
    checks: [{
      requirementIds: ['req_fix'], projectRoot: '/repo', command: 'npm test', exitCode: 1,
      resultRef: 'result_1', status: 'failed', outputDigest: '0'.repeat(64), timestamp: '2026-08-11T18:00:00.000Z',
      signal: null, timedOut: false, truncated: false,
    }],
  }), /checkId|named/i);

  assert.throws(() => createVerificationResult({
    required: true,
    status: 'passed',
    reason: 'passed',
    planId: 'plan_1',
    workspaceRevision: 1,
    checks: [{
      checkId: 'check_1',
      requirementIds: ['req_fix'], projectRoot: '/repo', command: 'npm test', exitCode: 0,
      resultRef: 'result_1', status: 'passed', outputDigest: 'bad', timestamp: 'not-a-date',
      signal: null, timedOut: false, truncated: false,
    }],
  }), /digest|timestamp/i);
  assert.throws(() => createVerificationResult({
    required: true,
    status: 'passed',
    reason: 'passed',
    planId: 'plan_1',
    workspaceRevision: 1,
    checks: [{
      checkId: 'check_1',
      requirementIds: ['req_fix'], projectRoot: '/repo', command: 'npm test', exitCode: 0,
      resultRef: 'result_1', status: 'passed', outputDigest: '0'.repeat(64), timestamp: '2026-08-11T18:00:00.000Z',
      signal: 'SIGTERM', timedOut: false, truncated: false,
    }],
  }), /passed.*signal|signal.*passed/i);
  assert.throws(() => createVerificationResult({
    required: true,
    status: 'not_run',
    reason: 'interrupted',
    planId: 'plan_1',
    workspaceRevision: 1,
    checks: [{
      requirementIds: ['req_fix'], projectRoot: '/repo', command: 'npm test', exitCode: 7,
      resultRef: 'result_1', status: 'not_run', outputDigest: '0'.repeat(64), timestamp: '2026-08-11T18:00:00.000Z',
      signal: null, timedOut: false, truncated: false,
    }],
  }), /not_run.*interruption/i);
});

test('legacy project verification no longer reports configured:false as pass:true', async () => {
  const result = await runVerificationHooks({ cwd: tempRepo() });
  assert.equal(result.configured, false);
  assert.notEqual(result.pass, true);
  assert.equal(result.status, VerificationStatus.NOT_RUN);
  assert.equal(result.reason, VerificationReason.NO_SAFE_VERIFIER);
});

test('finalization reports verification and review facts but no terminal success authority', async () => {
  const root = tempRepo();
  const report = await collectFinalizationFacts({
    cwd: root,
    changedFiles: ['index.js'],
    agentOwnedFiles: ['index.js'],
    config: {},
    verificationRunner: async () => ({
      required: true, configured: false, status: 'not_run', reason: 'no_safe_verifier', pass: null,
      planId: 'plan_1', workspaceRevision: 1, checks: [], detail: 'facts',
    }),
    commitPolicy: 'never',
  });
  assert.equal(Object.hasOwn(report, 'success'), false);
  assert.ok(report.verification);
  assert.ok(Array.isArray(report.gates));
  assert.ok(Array.isArray(report.blockers));
  assert.equal(Object.hasOwn(report.verification, 'terminal'), false);
});

test('finalization facts reject contradictory durable verification from an injected runner', async () => {
  await assert.rejects(() => collectFinalizationFacts({
    cwd: tempRepo(),
    changedFiles: ['index.js'],
    agentOwnedFiles: ['index.js'],
    verificationRunner: async () => ({
      required: true, status: 'passed', reason: 'passed',
      planId: 'plan_1', workspaceRevision: 1, checks: [],
    }),
    commitPolicy: 'never',
  }), /passed verification requires/i);
});

test('finalization facts reject legacy-incomplete checks on the durable runner boundary', async () => {
  await assert.rejects(() => collectFinalizationFacts({
    cwd: tempRepo(),
    changedFiles: ['index.js'],
    agentOwnedFiles: ['index.js'],
    verificationRunner: async () => ({
      required: true, status: 'passed', reason: 'passed',
      planId: 'plan_1', workspaceRevision: 1,
      checks: [{ requirementIds: ['req_fix'], projectRoot: '/repo', command: 'npm test', exitCode: 0, resultRef: 'old' }],
    }),
  }), /durable execution facts|outputDigest|status/i);
});

test('finalization facts accept only strict durable results and never execute or expose legacy verification', async () => {
  const base = {
    cwd: tempRepo(), changedFiles: ['index.js'], agentOwnedFiles: ['index.js'], commitPolicy: 'never',
  };
  await assert.rejects(() => collectFinalizationFacts({
    ...base,
    verificationRunner: async () => ({ status: 'not_run', configured: false, pass: null, hooks: [] }),
  }), /required|VerificationResult|durable/i);
  await assert.rejects(() => collectFinalizationFacts({
    ...base,
    verificationRunner: async () => ({ configured: false, pass: null, hooks: [] }),
  }), /required|durable|VerificationResult/i);
  await assert.rejects(() => collectFinalizationFacts(base), /durable.*runner|verificationRunner/i);

  const durable = createVerificationResult({
    required: true, status: 'passed', reason: 'passed', planId: 'plan_1', workspaceRevision: 1,
    checks: [{
      checkId: 'check_1',
      requirementIds: ['req_fix'], projectRoot: base.cwd, command: 'npm test', exitCode: 0,
      resultRef: 'result_1', status: 'passed', outputDigest: '0'.repeat(64),
      timestamp: '2026-08-11T18:00:00.000Z', signal: null, timedOut: false, truncated: false,
    }],
  });
  const report = await collectFinalizationFacts({ ...base, verificationRunner: async () => durable });
  assert.deepEqual(report.verification.evidence, durable);
  assert.equal(report.verification.pass, true);
});

test('result identity binds workspace revision, requirements, and every execution outcome fact', async () => {
  const root = tempRepo();
  write(root, 'package.json', { scripts: { test: 'exit 0' } });
  const rawCheck = {
    checkId: 'check_1',
    requirementIds: ['req_b', 'req_a'],
    projectRoot: fs.realpathSync(root),
    command: 'npm run --silent test',
    source: 'package.json',
  };
  const execute = async ({ command, cwd }) => ({
    command, cwd, exitCode: 0, signal: null, timedOut: false, truncated: false, stdout: 'ok', stderr: '',
  });
  const now = () => '2026-08-11T18:00:00.000Z';
  const first = await runVerificationPlan({
    plan: createVerificationPlan({
      required: true, reason: VerificationPlanReason.SAFE_DEFAULT, repositoryRoot: root,
      workspaceRevision: 1, checks: [rawCheck],
    }),
    workspaceRevision: 1, execute, now,
  });
  const newRevision = await runVerificationPlan({
    plan: createVerificationPlan({
      required: true, reason: VerificationPlanReason.SAFE_DEFAULT, repositoryRoot: root,
      workspaceRevision: 2, checks: [rawCheck],
    }),
    workspaceRevision: 2, execute, now,
  });
  const newRequirements = await runVerificationPlan({
    plan: createVerificationPlan({
      required: true, reason: VerificationPlanReason.SAFE_DEFAULT, repositoryRoot: root,
      workspaceRevision: 1, checks: [{ ...rawCheck, requirementIds: ['req_a'] }],
    }),
    workspaceRevision: 1, execute, now,
  });
  assert.notEqual(first.checks[0].resultRef, newRevision.checks[0].resultRef);
  assert.notEqual(first.checks[0].resultRef, newRequirements.checks[0].resultRef);
  assert.deepEqual(first.checks[0].requirementIds, ['req_a', 'req_b']);
});
