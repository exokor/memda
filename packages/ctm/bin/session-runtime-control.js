#!/usr/bin/env node
'use strict';

// Artifact-lab runner for the immutable published control. The commands are deliberately
// supplied by the caller: this repository never starts a published install or a candidate on
// the user's primary ports. Each command must write one complete JSON measurement row to the
// path in CTM_SESSION_RUNTIME_CONTROL_OUTPUT.

const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { strFlag } = require('../lib/env-flags');
const {
  CONTROL,
  evaluateControlRun,
  validateControlIdentity,
} = require('../lib/published-composer-control');

const cacheRoot = strFlag('CTM_CONTROL_CACHE_DIR', '')
  || path.join(os.tmpdir(), 'ctm-session-runtime-control', `${CONTROL.package}-${CONTROL.version}`);
const publishedCommand = strFlag('CTM_CONTROL_PUBLISHED_COMMAND', '');
const candidateCommand = strFlag('CTM_CONTROL_CANDIDATE_COMMAND', '');
const configuredOutputRoot = strFlag('CTM_CONTROL_OUTPUT_DIR', '');

function notMeasured(reason) {
  console.log(`SESSION RUNTIME CONTROL: NOT-MEASURED\n- ${reason}`);
  process.exitCode = 3;
}

function run(command, env, label) {
  const result = childProcess.spawnSync(command, {
    shell: true,
    stdio: 'inherit',
    env: { ...process.env, ...env },
    timeout: 15 * 60 * 1000,
  });
  if (result.error) throw new Error(`${label} command failed to start: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${label} command exited ${result.status}`);
}

function npmArtifactIdentity() {
  fs.mkdirSync(cacheRoot, { recursive: true });
  const metadataPath = path.join(cacheRoot, 'artifact.json');
  if (fs.existsSync(metadataPath)) {
    const cached = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
    const cachedCheck = validateControlIdentity(cached);
    if (!cachedCheck.valid) throw new Error(`cached artifact identity mismatch: ${cachedCheck.reasons.join('; ')}`);
    return cached;
  }
  const spec = `${CONTROL.package}@${CONTROL.version}`;
  const view = childProcess.spawnSync('npm', ['view', spec, 'dist.integrity', 'gitHead', '--json'], {
    encoding: 'utf8', timeout: 60_000,
  });
  if (view.status !== 0) throw new Error(`could not resolve ${spec}: ${String(view.stderr || view.stdout).trim()}`);
  const metadata = JSON.parse(view.stdout);
  const identity = {
    package: CONTROL.package,
    version: CONTROL.version,
    gitHead: String(metadata.gitHead || metadata.githead || ''),
    integrity: String(metadata.integrity || metadata['dist.integrity'] || ''),
  };
  const check = validateControlIdentity(identity);
  if (!check.valid) throw new Error(check.reasons.join('; '));
  const packed = childProcess.spawnSync('npm', ['pack', spec, '--pack-destination', cacheRoot, '--json'], {
    encoding: 'utf8', timeout: 120_000,
  });
  if (packed.status !== 0) throw new Error(`could not cache ${spec}: ${String(packed.stderr || packed.stdout).trim()}`);
  const pack = JSON.parse(packed.stdout)[0] || {};
  const artifact = { ...identity, tarball: String(pack.filename || '') };
  fs.writeFileSync(metadataPath, JSON.stringify(artifact, null, 2) + '\n');
  return artifact;
}

function readJsonIfPresent(file) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

function readTrial(file, composerFile, switchFile, label, trialIndex) {
  const direct = readJsonIfPresent(file);
  const composer = readJsonIfPresent(composerFile);
  const warmSwitch = readJsonIfPresent(switchFile);
  const row = { ...(direct || composer || {}) };
  if (!row || !composer && !direct) throw new Error(`trial ${trialIndex} did not write ${file} or ${composerFile}`);
  if (!row.warmSwitch && warmSwitch?.warmSwitch) row.warmSwitch = warmSwitch.warmSwitch;
  if (!Number.isFinite(Number(row.hostLoad)) && Number.isFinite(Number(warmSwitch?.hostLoad))) {
    row.hostLoad = warmSwitch.hostLoad;
  }
  return { ...row, evidenceSources: { direct, composer, switch: warmSwitch }, label, trialIndex };
}

function main() {
  if (!publishedCommand || !candidateCommand) {
    return notMeasured('set CTM_CONTROL_PUBLISHED_COMMAND and CTM_CONTROL_CANDIDATE_COMMAND to isolated trial commands');
  }
  const outputRoot = configuredOutputRoot || fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-session-runtime-control-run-'));
  fs.mkdirSync(outputRoot, { recursive: true });
  const artifact = npmArtifactIdentity();
  const trials = [];
  for (let index = 0; index < 10; index += 1) {
    const label = index % 2 === 0 ? 'published' : 'candidate';
    const command = label === 'published' ? publishedCommand : candidateCommand;
    const output = path.join(outputRoot, `${String(index).padStart(2, '0')}-${label}.json`);
    const composerOutput = path.join(outputRoot, `${String(index).padStart(2, '0')}-${label}-composer.json`);
    const switchOutput = path.join(outputRoot, `${String(index).padStart(2, '0')}-${label}-switch.json`);
    run(command, {
      CTM_SESSION_RUNTIME_CONTROL_OUTPUT: output,
      CTM_COMPOSER_TRIAL_OUTPUT: composerOutput,
      CTM_SWITCH_TRIAL_OUTPUT: switchOutput,
      CTM_COMPOSER_CONTROL_LABEL: label,
      CTM_COMPOSER_CONTROL_TRIAL_INDEX: String(index),
      CTM_SWITCH_CONTROL_LABEL: label,
      CTM_SWITCH_CONTROL_TRIAL_INDEX: String(index),
      CTM_CONTROL_ARTIFACT_TARBALL: label === 'published' ? path.join(cacheRoot, artifact.tarball) : '',
    }, `${label} trial ${index}`);
    trials.push(readTrial(output, composerOutput, switchOutput, label, index));
  }
  const verdict = evaluateControlRun({ control: artifact, trials });
  fs.writeFileSync(path.join(outputRoot, 'control-run.json'), JSON.stringify({ control: artifact, trials, verdict }, null, 2) + '\n');
  console.log(`SESSION RUNTIME CONTROL: ${verdict.status}`);
  for (const reason of verdict.reasons) console.log(`- ${reason}`);
  process.exitCode = verdict.status === 'PASS' ? 0 : verdict.status === 'NOT-MEASURED' ? 3 : 1;
}

try { main(); }
catch (error) {
  console.error(`SESSION RUNTIME CONTROL: FAIL\n- ${error.message}`);
  process.exitCode = 1;
}
