#!/usr/bin/env node
'use strict';

// Hermetic, artifact-backed composer control. This runner deliberately owns
// acquisition, verification, alternating order, and browser invocation; a
// caller cannot accidentally compare two candidate result files and call it a
// published control. The legacy --published/--current pair remains only as a
// read-only evaluator for already-captured evidence.

const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  CONTROL,
  evaluateControlRun,
  validateControlIdentity,
  validatePublishedMetadata,
} = require('../lib/published-composer-control');
const { validateArtifactLayout } = require('./published-composer-control-artifact');

const CTM_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(CTM_ROOT, '../..');
const TRIAL_SPEC = path.join(CTM_ROOT, 'tests', 'rendering', 'scenarios', 'composer-control-trial.spec.js');
const PLAYWRIGHT_CONFIG = path.join(CTM_ROOT, 'tests', 'rendering', 'playwright.config.js');

function arg(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : '';
}

function has(name) {
  return process.argv.includes(name);
}

function readJson(file, label) {
  if (!file) throw new Error(`${label} result path is required`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function run(file, args, options = {}) {
  const result = childProcess.spawnSync(file, args, {
    cwd: options.cwd || CTM_ROOT,
    env: options.env || process.env,
    encoding: 'utf8',
    timeout: options.timeout || 15 * 60 * 1000,
  });
  if (result.error) throw new Error(`${file} failed to start: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`${file} ${args.join(' ')} exited ${result.status}: ${String(result.stderr || result.stdout || '').trim()}`);
  }
  return result.stdout;
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

function requireExternalPath(label, value) {
  const resolved = path.resolve(value);
  const relative = path.relative(REPO_ROOT, resolved);
  if (relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) {
    throw new Error(`${label} must be outside the repository`);
  }
  return resolved;
}

function makeTrialPlan(publishedRoot) {
  return Array.from({ length: 10 }, (_, trialIndex) => ({
    trialIndex,
    label: trialIndex % 2 === 0 ? 'published' : 'candidate',
    serverRoot: trialIndex % 2 === 0 ? publishedRoot : CTM_ROOT,
  }));
}

function unpackPublishedArtifact(destination) {
  const spec = `${CONTROL.package}@${CONTROL.version}`;
  const metadata = JSON.parse(run('npm', ['view', spec, '--json'], { timeout: 60_000 }));
  const verified = validatePublishedMetadata(metadata);
  if (!verified.valid) throw new Error(verified.reasons.join('; '));

  const downloadDir = path.join(destination, 'download');
  fs.mkdirSync(downloadDir, { recursive: true });
  const packed = JSON.parse(run('npm', ['pack', spec, '--json', '--pack-destination', downloadDir], { timeout: 120_000 }));
  const pack = packed[0] || {};
  if (String(pack.integrity || '') !== CONTROL.integrity) {
    throw new Error('downloaded npm tarball integrity does not match immutable control');
  }
  const tarball = path.join(downloadDir, String(pack.filename || ''));
  if (!fs.statSync(tarball, { throwIfNoEntry: false })?.isFile()) throw new Error('npm pack did not produce a tarball');

  const extracted = path.join(destination, 'extracted');
  fs.mkdirSync(extracted, { recursive: true });
  run('tar', ['-xzf', tarball, '-C', extracted], { timeout: 120_000 });
  // create-memda ships the runnable installation under package/template; the
  // package root is the installer CLI itself.
  const root = path.join(extracted, 'package', 'template');
  const layout = validateArtifactLayout(root);
  if (!layout.valid) throw new Error(layout.reasons.join('; '));
  return { control: verified.identity, root, tarball };
}

function copyArtifactToLab(source, destination) {
  const layout = validateArtifactLayout(source);
  if (!layout.valid) throw new Error(layout.reasons.join('; '));
  fs.cpSync(source, destination, { recursive: true, errorOnExist: true });
  const nodeModules = path.join(destination, 'node_modules');
  if (fs.existsSync(nodeModules)) throw new Error('published artifact lab unexpectedly contains node_modules');
  // Do not install mutable dependencies into the immutable artifact. The test
  // lab uses this checkout's already pinned dependency tree, exactly once.
  fs.symlinkSync(path.join(CTM_ROOT, 'node_modules'), nodeModules, 'junction');
  return destination;
}

function legacyCompare() {
  const published = readJson(arg('--published'), '--published');
  const current = readJson(arg('--current'), '--current');
  const artifactCheck = validateControlIdentity(published.control);
  if (!artifactCheck.valid) {
    console.log('COMPOSER NON-INFERIORITY: FAIL');
    for (const reason of artifactCheck.reasons) console.log(`- ${reason}`);
    return 1;
  }
  const trials = makeTrialPlan('published').map((plan) => ({
    ...(plan.label === 'published' ? published.trials?.[plan.trialIndex / 2] : current.trials?.[(plan.trialIndex - 1) / 2]),
    label: plan.label,
    trialIndex: plan.trialIndex,
  }));
  const verdict = evaluateControlRun({ control: published.control, trials });
  console.log(`COMPOSER NON-INFERIORITY: ${verdict.status}`);
  for (const reason of verdict.reasons) console.log(`- ${reason}`);
  return verdict.status === 'PASS' ? 0 : verdict.status === 'NOT-MEASURED' ? 3 : 1;
}

function runTrial(plan, outputRoot) {
  const output = path.join(outputRoot, `${String(plan.trialIndex).padStart(2, '0')}-${plan.label}.json`);
  const env = {
    ...process.env,
    CTM_RENDER_SERVER_ROOT: plan.serverRoot,
    CTM_RENDER_RUN_ID: `composer-control-${process.pid}-${plan.trialIndex}`,
    CTM_COMPOSER_TRIAL_OUTPUT: output,
    CTM_COMPOSER_CONTROL_LABEL: plan.label,
    CTM_COMPOSER_CONTROL_TRIAL_INDEX: String(plan.trialIndex),
    CTM_RENDER_TRACE: 'off',
  };
  run('npx', [
    '--no-install', 'playwright', 'test', '--project=full', '--config', PLAYWRIGHT_CONFIG,
    TRIAL_SPEC, '--retries=0',
  ], { env, cwd: CTM_ROOT });
  const row = readJson(output, `trial ${plan.trialIndex}`);
  return { ...row, label: plan.label, trialIndex: plan.trialIndex };
}

function main() {
  if (arg('--published') || arg('--current')) return legacyCompare();

  if (arg('--artifact-root') && !has('--dry-run')) {
    throw new Error('--artifact-root is planning-only; measured runs must fetch and verify the immutable npm artifact');
  }
  const explicitRoot = arg('--artifact-root')
    ? requireExternalPath('--artifact-root', arg('--artifact-root'))
    : '';
  const keep = has('--retain-artifacts') || Boolean(arg('--output-dir'));
  const outputRoot = arg('--output-dir')
    ? requireExternalPath('--output-dir', arg('--output-dir'))
    : fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-published-composer-'));
  fs.mkdirSync(outputRoot, { recursive: true });
  try {
    const artifact = explicitRoot
      ? { control: CONTROL, root: path.resolve(explicitRoot) }
      : unpackPublishedArtifact(outputRoot);
    const labRoot = has('--dry-run')
      ? artifact.root
      : copyArtifactToLab(artifact.root, path.join(outputRoot, 'artifact-lab'));
    const plan = makeTrialPlan(labRoot);
    if (has('--dry-run')) {
      process.stdout.write(JSON.stringify({ control: artifact.control, trials: plan }, null, 2) + '\n');
      return 0;
    }
    const trials = plan.map((trial) => runTrial(trial, outputRoot));
    const verdict = evaluateControlRun({ control: artifact.control, trials });
    writeJson(path.join(outputRoot, 'control-run.json'), { control: artifact.control, trials, verdict });
    console.log(`COMPOSER NON-INFERIORITY: ${verdict.status}`);
    for (const reason of verdict.reasons) console.log(`- ${reason}`);
    return verdict.status === 'PASS' ? 0 : verdict.status === 'NOT-MEASURED' ? 3 : 1;
  } finally {
    if (!keep) fs.rmSync(outputRoot, { recursive: true, force: true });
  }
}

try { process.exitCode = main(); }
catch (error) {
  console.error(`composer comparison failed: ${error.message}`);
  process.exitCode = 2;
}
