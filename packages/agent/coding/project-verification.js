'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { createVerificationResult } = require('./goal/goal-state');

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_OUTPUT_BYTES = 256 * 1024;

function adaptProjectVerificationResult(raw, {
  verificationApplicability = null,
  workspaceRevision = 0,
} = {}) {
  try {
    return createVerificationResult(raw);
  } catch {
    const required = verificationApplicability?.required !== false;
    return createVerificationResult({
      required,
      status: 'not_run',
      reason: required ? 'no_safe_verifier' : 'not_required',
      planId: null,
      workspaceRevision: Number.isSafeInteger(workspaceRevision) ? workspaceRevision : null,
      checks: [],
    });
  }
}

function detectVerificationHooks(cwd = process.cwd(), config = {}) {
  const requestedRoot = path.resolve(cwd || process.cwd());
  let root;
  try { root = fs.realpathSync(requestedRoot); } catch { throw new TypeError('verification root must exist'); }
  if (!fs.statSync(root).isDirectory()) throw new TypeError('verification root must be a directory');
  if (config.verify === false || config.verification === false) return [];
  const explicit = normalizeCommands(
    config.verifyHooks || config.verify_hooks || config.verifyCommands || config.verify_commands ||
    (config.verification && config.verification.commands),
  );
  if (explicit.length) return explicit.map((command, index) => ({ name: `configured-${index + 1}`, command, source: 'config' }));

  for (const relative of ['.memda/hooks/verify', '.memda/hooks/verify.sh']) {
    const absolute = path.join(root, relative);
    const sourcePath = containedRegularFile(root, absolute, `verification hook ${relative}`);
    if (sourcePath) {
      return [{ name: path.basename(relative), command: shellQuote(sourcePath), source: relative, sourcePath }];
    }
  }

  for (const relative of ['.memda/config.json']) {
    const sourcePath = containedRegularFile(root, path.join(root, relative), `verification config ${relative}`);
    if (!sourcePath) continue;
    const projectConfig = readJson(sourcePath);
    const configured = normalizeCommands(projectConfig?.verification?.commands || projectConfig?.verify);
    if (configured.length) {
      return configured.map((command, index) => ({
        name: `project-${index + 1}`, command, source: 'project-config', sourcePath,
      }));
    }
  }

  const packagePath = containedRegularFile(root, path.join(root, 'package.json'), 'package manifest');
  const packageJson = packagePath ? readJson(packagePath) : null;
  const scripts = packageJson?.scripts || {};
  if (usefulScript(scripts.verify)) {
    return [{ name: 'verify', command: 'npm run --silent verify', source: 'package.json', sourcePath: packagePath }];
  }
  return ['test', 'lint'].filter((name) => usefulScript(scripts[name])).map((name) => ({
    name,
    command: `npm run --silent ${name}`,
    source: 'package.json',
    sourcePath: packagePath,
  }));
}

async function runVerificationHooks({ cwd = process.cwd(), config = {}, hooks = null, timeoutMs = DEFAULT_TIMEOUT_MS, workspaceRevision = 0 } = {}) {
  const root = fs.realpathSync(path.resolve(cwd || process.cwd()));
  const selected = Array.isArray(hooks) ? hooks : detectVerificationHooks(root, config);
  const planId = `verification_plan_${crypto.createHash('sha256').update(JSON.stringify({ root, selected, workspaceRevision })).digest('hex').slice(0, 24)}`;
  if (!selected.length) return {
    configured: false,
    pass: null,
    required: true,
    planId,
    workspaceRevision,
    status: 'not_run',
    reason: 'no_safe_verifier',
    hooks: [],
    checks: [],
    detail: 'not verified — no test hook configured',
  };
  const results = [];
  for (let index = 0; index < selected.length; index += 1) {
    const hook = selected[index];
    const command = typeof hook === 'string' ? hook : hook.command;
    const name = typeof hook === 'string' ? hook : (hook.name || hook.command);
    const result = await runCommand(command, { cwd: root, timeoutMs });
    const status = result.pass ? 'passed' : (
      Number.isSafeInteger(result.exitCode) && result.exitCode !== 0
        && result.signal == null && !result.timedOut && !result.truncated
        ? 'failed'
        : 'not_run'
    );
    const outputDigest = crypto.createHash('sha256')
      .update(JSON.stringify({ stderr: String(result.stderr || ''), stdout: String(result.stdout || '') }))
      .digest('hex');
    const timestamp = new Date().toISOString();
    const checkId = `check_${index + 1}`;
    const requirementIds = ['project_verification'];
    const facts = { checkId, requirementIds, name, command, projectRoot: root, status, outputDigest, timestamp, ...result };
    const resultRef = `verification_result_${crypto.createHash('sha256').update(JSON.stringify(facts)).digest('hex').slice(0, 24)}`;
    results.push({ checkId, requirementIds, name, command, source: hook.source || '', projectRoot: root, status, outputDigest, timestamp, resultRef, ...result });
    if (!result.pass) break;
  }
  const interrupted = results.find((result) => result.status === 'not_run');
  const failed = results.find((result) => result.status === 'failed');
  return {
    configured: true,
    pass: interrupted ? null : !failed,
    required: true,
    planId,
    workspaceRevision,
    status: interrupted ? 'not_run' : (failed ? 'failed' : 'passed'),
    reason: interrupted ? 'interrupted' : (failed ? 'command_failed' : 'passed'),
    hooks: results,
    checks: results,
    detail: interrupted
      ? `${interrupted.name} did not complete safely`
      : (failed ? `${failed.name} failed (exit ${failed.exitCode == null ? 'unknown' : failed.exitCode})` : `${results.length} verification hook${results.length === 1 ? '' : 's'} passed`),
  };
}

async function runStrictProjectVerification({
  cwd = process.cwd(),
  config = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
  workspaceRevision = 0,
  verificationApplicability = null,
} = {}) {
  const explicitlyConfigured = normalizeCommands(
    config.verifyHooks || config.verify_hooks || config.verifyCommands || config.verify_commands
      || (config.verification && config.verification.commands),
  ).length > 0;
  if (verificationApplicability?.required === false && !explicitlyConfigured) {
    return adaptProjectVerificationResult(null, { verificationApplicability, workspaceRevision });
  }
  const raw = await runVerificationHooks({ cwd, config, timeoutMs, workspaceRevision });
  return adaptProjectVerificationResult(raw, { verificationApplicability, workspaceRevision });
}

function runCommand(command, { cwd, timeoutMs }) {
  return new Promise((resolve) => {
    execFile('/bin/sh', ['-lc', String(command)], {
      cwd,
      timeout: Math.max(1, Number(timeoutMs) || DEFAULT_TIMEOUT_MS),
      maxBuffer: MAX_OUTPUT_BYTES,
      encoding: 'utf8',
    }, (error, stdout = '', stderr = '') => {
      const truncated = error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      resolve({
        pass: !error && !truncated,
        exitCode: Number.isFinite(error?.code) ? error.code : (error ? null : 0),
        signal: error?.signal || null,
        timedOut: Boolean(error?.killed && error?.signal),
        truncated,
        stdout: String(stdout).slice(-MAX_OUTPUT_BYTES),
        stderr: String(stderr).slice(-MAX_OUTPUT_BYTES),
      });
    });
  });
}

function normalizeCommands(value) {
  if (typeof value === 'string') return value.trim() ? [value.trim()] : [];
  if (!Array.isArray(value)) return [];
  return value.map((entry) => typeof entry === 'string' ? entry : entry?.command).map((entry) => String(entry || '').trim()).filter(Boolean);
}

function usefulScript(value) {
  const script = String(value || '').trim();
  return Boolean(script) && !/no test specified/i.test(script);
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function containedRegularFile(root, file, description) {
  try { fs.lstatSync(file); } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  let physical;
  try { physical = fs.realpathSync(file); } catch {
    throw new TypeError(`${description} could not resolve to a regular file`);
  }
  const relative = path.relative(root, physical);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new TypeError(`${description} escapes verification root`);
  }
  if (!fs.statSync(physical).isFile()) throw new TypeError(`${description} must be a regular file`);
  return physical;
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'"'"'`)}'`;
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  MAX_OUTPUT_BYTES,
  adaptProjectVerificationResult,
  detectVerificationHooks,
  runCommand,
  runVerificationHooks,
  runStrictProjectVerification,
};
