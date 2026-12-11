'use strict';

const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
// A SIBLING of this file in every layout (tools/ in the source checkout, tools/ in the OSS export),
// so the specifier is relative and the tree's own layout never has to be spelled here.
const { scrubGitEnv, validateStoredBrowserRelease, inspectReleaseSource } = require('./test-browser-release');

// The nightly's export parity phase is ADVISORY until the main branch is clean,
// then it moves into REQUIRED_PHASES. An advisory phase is still recorded in the
// receipt with its own verdict (PASS or FAIL) and its hashed log, but it never makes the receipt
// fail validation -- so the catalogue triage can proceed without turning every night red.
const REQUIRED_PHASES = Object.freeze(['node', 'rendering-non-soak']);
const ADVISORY_PHASES = Object.freeze(['parity', 'external-guard']);
// The verdicts an ADVISORY phase may carry. `parity` records a plain PASS/FAIL; the
// external-guard phase (tools/nightly-gate.sh) adds NOT RUN -- its private guard could not run at
// all (config unset, file absent, or it reported a check it did not run). A NOT RUN phase is proof it
// was considered, recorded in the receipt and in the night's log; it is never a validation error and
// never a failure row, so an exported tree with no such configuration stays a clean pass.
const ADVISORY_VERDICTS = Object.freeze(['PASS', 'FAIL', 'NOT RUN']);
const MAX_AGE_MS = 36 * 60 * 60 * 1000;
const TOOLCHAIN_FIELDS = Object.freeze(['nodeVersion', 'playwrightVersion', 'cliHash', 'configHash', 'packageJsonHash']);
const OID = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i;
const HASH = /^[a-f0-9]{64}$/;
const RUN_ID = /^[A-Za-z0-9_-]+$/;

function hash(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function object(value) { return Boolean(value) && typeof value === 'object' && !Array.isArray(value); }
function privateMode(file, expected) { return (fs.statSync(file).mode & 0o777) === expected; }
function lstatRegular(file) { const stat = fs.lstatSync(file); return stat.isFile() && !stat.isSymbolicLink(); }
function lstatDirectory(file) { const stat = fs.lstatSync(file); return stat.isDirectory() && !stat.isSymbolicLink(); }
function safeRunId(runId) { return typeof runId === 'string' && runId.length <= 128 && RUN_ID.test(runId) && runId !== '.' && runId !== '..'; }
function safeText(value) { return typeof value === 'string' && value.trim() && !/[\u0000-\u001f\u007f]/.test(value); }
function validOid(value) { return typeof value === 'string' && OID.test(value); }
function validInteger(value) { return Number.isSafeInteger(value) && value >= 0; }

function ensureOwnedDirectory(directory, { privateDirectory = true } = {}) {
  try {
    if (!lstatDirectory(directory)) throw new Error(`nightly receipt directory is unsafe: ${directory}`);
    if (privateDirectory && !privateMode(directory, 0o700)) throw new Error(`nightly receipt directory is not private: ${directory}`);
    return;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  fs.mkdirSync(directory, { recursive: false, mode: 0o700 });
  if (!lstatDirectory(directory) || !privateMode(directory, 0o700)) throw new Error(`nightly receipt directory is not private: ${directory}`);
}
function ensureStorage(paths) {
  if (!object(paths) || typeof paths.home !== 'string' || !path.isAbsolute(paths.home) || fs.realpathSync(paths.home) !== paths.home || !lstatDirectory(paths.home)
    || typeof paths.repoKey !== 'string' || !HASH.test(paths.repoKey)) throw new Error('nightly receipt paths are invalid');
  const cache = path.join(paths.home, '.cache');
  const ownerRoot = path.join(cache, 'ctm-memda');
  const nightlyRoot = path.join(ownerRoot, 'nightly');
  const root = path.join(nightlyRoot, paths.repoKey);
  if (paths.root !== root || paths.receiptsDir !== path.join(root, 'receipts') || paths.lastRunPath !== path.join(root, 'last-run.json')) throw new Error('nightly receipt paths escape storage root');
  ensureOwnedDirectory(cache, { privateDirectory: false });
  for (const directory of [ownerRoot, nightlyRoot, root, paths.receiptsDir]) ensureOwnedDirectory(directory);
}
function gitCommonDirectory(repoRoot, env) {
  const output = execFileSync('git', ['-C', repoRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
    encoding: 'utf8', env: scrubGitEnv(env), stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  return fs.realpathSync(output);
}

function resolveNightlyPaths({ repoRoot, env = process.env } = {}) {
  if (typeof repoRoot !== 'string' || !path.isAbsolute(repoRoot)) throw new Error('nightly receipt repoRoot must be absolute');
  const homeInput = env && env.HOME;
  if (typeof homeInput !== 'string' || !path.isAbsolute(homeInput)) throw new Error('nightly receipt HOME must be absolute');
  const home = fs.realpathSync(homeInput);
  if (!lstatDirectory(home)) throw new Error('nightly receipt HOME must be a directory');
  const canonicalRepo = fs.realpathSync(repoRoot);
  const commonDir = gitCommonDirectory(canonicalRepo, env);
  const repoKey = hash(commonDir);
  const root = path.join(home, '.cache', 'ctm-memda', 'nightly', repoKey);
  const paths = { home, repoKey, root, receiptsDir: path.join(root, 'receipts'), lastRunPath: path.join(root, 'last-run.json') };
  ensureStorage(paths);
  return paths;
}

function assertReceiptWriteShape(runId, receipt) {
  if (!safeRunId(runId)) throw new Error('nightly receipt runId is invalid');
  if (!object(receipt) || receipt.schema !== 2 || receipt.runId !== runId) throw new Error('nightly receipt schema or runId is invalid');
}
function assertReceiptPath(paths, receiptPath) {
  if (typeof receiptPath !== 'string' || !path.isAbsolute(receiptPath) || path.dirname(receiptPath) !== paths.receiptsDir
    || path.basename(receiptPath) !== receiptPath.slice(paths.receiptsDir.length + 1) || !safeRunId(path.basename(receiptPath, '.json')) || path.extname(receiptPath) !== '.json') throw new Error('nightly receipt path is invalid');
  if (!lstatRegular(receiptPath) || !privateMode(receiptPath, 0o600)) throw new Error('nightly receipt file is unsafe');
}
function writeImmutableReceipt(paths, runId, receipt) {
  ensureStorage(paths); assertReceiptWriteShape(runId, receipt);
  const receiptPath = path.join(paths.receiptsDir, `${runId}.json`);
  const bytes = Buffer.from(JSON.stringify(receipt));
  let fd;
  try {
    fd = fs.openSync(receiptPath, 'wx', 0o600);
    fs.writeFileSync(fd, bytes); fs.fsyncSync(fd);
  } finally { if (fd !== undefined) fs.closeSync(fd); }
  assertReceiptPath(paths, receiptPath);
  const receiptSha256 = hash(bytes);
  return { receiptPath, receiptSha256 };
}
function publishLastPointer(paths, runId, receiptSha256) {
  ensureStorage(paths);
  if (!safeRunId(runId) || typeof receiptSha256 !== 'string' || !HASH.test(receiptSha256)) throw new Error('nightly receipt pointer input is invalid');
  const pointer = Buffer.from(JSON.stringify({ schema: 1, receipt: `${runId}.json`, receiptSha256 }));
  const temp = path.join(paths.root, `.last-run-${process.pid}-${crypto.randomBytes(12).toString('hex')}.tmp`);
  let temporaryAllocated = false;
  try {
    try { if (!lstatRegular(paths.lastRunPath)) throw new Error('nightly receipt pointer is unsafe'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const pointerFd = fs.openSync(temp, 'wx', 0o600); temporaryAllocated = true;
    try { fs.writeFileSync(pointerFd, pointer); fs.fsyncSync(pointerFd); } finally { fs.closeSync(pointerFd); }
    if (!lstatRegular(temp) || !privateMode(temp, 0o600)) throw new Error('nightly receipt pointer temporary is unsafe');
    fs.renameSync(temp, paths.lastRunPath);
  } catch (error) {
    if (temporaryAllocated) {
      try { if (lstatRegular(temp)) fs.unlinkSync(temp); }
      catch (cleanupError) { error.nightlyReceiptTempPath = temp; error.nightlyReceiptTempCleanupError = cleanupError.message; }
    }
    throw error;
  }
  if (!lstatRegular(paths.lastRunPath) || !privateMode(paths.lastRunPath, 0o600)) throw new Error('nightly receipt pointer is unsafe');
  return { lastRunPath: paths.lastRunPath };
}
function writeNightlyReceipt({ paths, runId, receipt } = {}) {
  const immutable = writeImmutableReceipt(paths, runId, receipt);
  return { ...immutable, ...publishLastPointer(paths, runId, immutable.receiptSha256) };
}

function invalid(errors, receiptPath, receipt) { return { ok: false, errors: [...new Set(errors)], receiptPath, ...(receipt ? { receipt } : {}) }; }
function expectedToolchain(value, errors) {
  if (!object(value)) { errors.push('expected toolchain is malformed'); return false; }
  for (const field of TOOLCHAIN_FIELDS) {
    const item = value[field];
    if (field.endsWith('Hash') ? typeof item !== 'string' || !HASH.test(item) : !safeText(item)) errors.push(`expected toolchain ${field} is malformed`);
  }
  return errors.length === 0;
}
function readReceipt(paths, requested, errors) {
  let receiptPath = requested;
  if (receiptPath === undefined) {
    try {
      if (!lstatRegular(paths.lastRunPath) || !privateMode(paths.lastRunPath, 0o600)) throw new Error('pointer');
      const pointer = JSON.parse(fs.readFileSync(paths.lastRunPath, 'utf8'));
      if (!object(pointer) || pointer.schema !== 1 || typeof pointer.receipt !== 'string' || !safeRunId(path.basename(pointer.receipt, '.json'))
        || pointer.receipt !== `${path.basename(pointer.receipt, '.json')}.json` || typeof pointer.receiptSha256 !== 'string' || !HASH.test(pointer.receiptSha256)) throw new Error('pointer');
      receiptPath = path.join(paths.receiptsDir, pointer.receipt);
      assertReceiptPath(paths, receiptPath);
      const bytes = fs.readFileSync(receiptPath);
      if (hash(bytes) !== pointer.receiptSha256) throw new Error('pointer');
      return { receiptPath, receipt: JSON.parse(bytes.toString('utf8')) };
    } catch { errors.push('nightly receipt pointer or bytes are invalid'); return { receiptPath }; }
  }
  try { assertReceiptPath(paths, receiptPath); return { receiptPath, receipt: JSON.parse(fs.readFileSync(receiptPath, 'utf8')) }; }
  catch { errors.push('nightly receipt is unreadable or unsafe'); return { receiptPath }; }
}
// The nightly scheduler needs the last receipt whatever its
// verdict -- PASS, FAIL, or INCONCLUSIVE -- while validateNightlyReceipt below
// deliberately accepts a clean full PASS only. Same hash-checked pointer read as
// readReceipt, with no verdict filtering and no phase/toolchain validation.
function readLastReceipt(paths, requested) {
  const errors = [];
  try { ensureStorage(paths); } catch { return { receipt: null, errors: ['nightly receipt storage is invalid'] }; }
  const found = readReceipt(paths, requested, errors);
  return { receipt: found.receipt || null, ...(found.receiptPath ? { receiptPath: found.receiptPath } : {}), errors };
}
function validatePhaseLogs(receipt, errors) {
  const phases = receipt.phases;
  // Every required phase must be present and PASS. Advisory phases are optional and may carry any
  // recorded verdict, so an advisory FAIL is evidence in the receipt, never a validation error.
  const allowed = REQUIRED_PHASES.length + ADVISORY_PHASES.length;
  if (!Array.isArray(phases) || phases.length < REQUIRED_PHASES.length || phases.length > allowed) { errors.push('receipt phases are invalid'); return null; }
  const found = new Map();
  for (const phase of phases) {
    if (!object(phase)) { errors.push('receipt phase is invalid'); continue; }
    const required = REQUIRED_PHASES.includes(phase.name);
    const advisory = ADVISORY_PHASES.includes(phase.name);
    const verdictOk = required ? phase.verdict === 'PASS' : advisory && ADVISORY_VERDICTS.includes(phase.verdict);
    // An advisory phase may also carry `findings` (a verified COUNT, never a matched value) and a
    // one-line `reason`; both are optional, but when present they must be the shape tools/nightly-gate.sh
    // writes, so a malformed or value-bearing entry is rejected rather than read as evidence.
    const extrasOk = (phase.findings === undefined || validInteger(phase.findings))
      && (phase.reason === undefined || (typeof phase.reason === 'string' && safeText(phase.reason)));
    if ((!required && !advisory) || found.has(phase.name) || !verdictOk || !extrasOk
      || !validInteger(phase.startedAtMs) || !validInteger(phase.finishedAtMs) || phase.startedAtMs > phase.finishedAtMs
      || typeof phase.logPath !== 'string' || !path.isAbsolute(phase.logPath) || typeof phase.logSha256 !== 'string' || !HASH.test(phase.logSha256)) { errors.push('receipt phase is invalid'); continue; }
    try { if (!lstatRegular(phase.logPath) || hash(fs.readFileSync(phase.logPath)) !== phase.logSha256) throw new Error('log'); } catch { errors.push(`receipt phase log is invalid: ${phase.name}`); }
    found.set(phase.name, phase);
  }
  for (const name of REQUIRED_PHASES) if (!found.has(name)) errors.push('receipt phases are incomplete');
  return found;
}
function validateNightlyReceipt({ paths, receiptPath, expectedHeadOid, expectedSourceTree, expectedToolchain: wantedToolchain, now = Date.now() } = {}) {
  const errors = [];
  try { ensureStorage(paths); } catch { return invalid(['nightly receipt storage is invalid'], receiptPath); }
  if (!validOid(expectedHeadOid) || !validOid(expectedSourceTree)) errors.push('expected source identities are malformed');
  expectedToolchain(wantedToolchain, errors);
  if (!validInteger(now)) errors.push('validation time is invalid');
  const found = readReceipt(paths, receiptPath, errors);
  const receipt = found.receipt;
  if (!object(receipt)) { errors.push('nightly receipt is malformed'); return invalid(errors, found.receiptPath); }
  if (receipt.schema !== 2 || !safeRunId(receipt.runId) || path.basename(found.receiptPath, '.json') !== receipt.runId) errors.push('receipt schema or runId is invalid');
  if (!validOid(receipt.headOid) || receipt.headOid !== expectedHeadOid || !validOid(receipt.sourceTree) || receipt.sourceTree !== expectedSourceTree) errors.push('receipt source identity is invalid');
  if (receipt.tier !== 'full' || receipt.verdict !== 'PASS' || !Array.isArray(receipt.failures) || receipt.failures.length) errors.push('receipt verdict is not a clean full pass');
  if (!validInteger(receipt.startedAtMs) || !validInteger(receipt.finishedAtMs) || receipt.startedAtMs > receipt.finishedAtMs || receipt.startedAtMs > now || receipt.finishedAtMs > now || now - receipt.startedAtMs > MAX_AGE_MS) errors.push('receipt run window is invalid');
  if (!object(receipt.toolchain)) errors.push('receipt toolchain is invalid');
  for (const field of TOOLCHAIN_FIELDS) if (receipt.toolchain?.[field] !== wantedToolchain?.[field]) errors.push(`receipt toolchain ${field} does not match`);
  const phases = validatePhaseLogs(receipt, errors);
  if (phases) for (const phase of phases.values()) if (!validInteger(receipt.startedAtMs) || !validInteger(receipt.finishedAtMs) || phase.startedAtMs < receipt.startedAtMs || phase.finishedAtMs > receipt.finishedAtMs || phase.startedAtMs > now || phase.finishedAtMs > now) errors.push(`receipt phase window is invalid: ${phase.name}`);
  const rendering = phases?.get('rendering-non-soak');
  const browser = receipt.browserRelease;
  if (!object(browser) || typeof browser.manifestPath !== 'string' || !path.isAbsolute(browser.manifestPath) || typeof browser.manifestSha256 !== 'string' || !HASH.test(browser.manifestSha256) || !rendering) {
    errors.push('receipt browser proof is invalid');
  } else {
    let manifest;
    try {
      const bytes = fs.readFileSync(browser.manifestPath);
      if (hash(bytes) !== browser.manifestSha256) throw new Error('hash');
      manifest = JSON.parse(bytes.toString('utf8'));
    } catch { errors.push('receipt browser manifest is unreadable'); }
    for (const field of TOOLCHAIN_FIELDS) if (manifest?.source?.[field] !== wantedToolchain?.[field]) errors.push(`receipt browser toolchain ${field} does not match`);
    const result = validateStoredBrowserRelease({ manifestPath: browser.manifestPath, expectedHeadOid, expectedSourceTree, expectedManifestSha256: browser.manifestSha256, expectedRunWindow: { startedAtMs: rendering.startedAtMs, finishedAtMs: rendering.finishedAtMs } });
    if (!result?.ok) errors.push('receipt browser proof is invalid');
  }
  return errors.length ? invalid(errors, found.receiptPath, receipt) : { ok: true, errors: [], receiptPath: found.receiptPath, receipt };
}

module.exports = { REQUIRED_PHASES, ADVISORY_PHASES, MAX_AGE_MS, TOOLCHAIN_FIELDS, resolveNightlyPaths, readLastReceipt, writeNightlyReceipt, validateNightlyReceipt };

function parseCliPairs(args, required, optional = []) {
  if (args.length % 2) throw new Error('usage');
  const accepted = new Set([...required, ...optional]);
  const values = {};
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]; const value = args[index + 1];
    if (!accepted.has(key) || Object.hasOwn(values, key) || typeof value !== 'string') throw new Error('usage');
    values[key] = value;
  }
  if (required.some(key => !Object.hasOwn(values, key))) throw new Error('usage');
  return values;
}
function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}
function readPrivateJson(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || !lstatRegular(file) || !privateMode(file, 0o600)) throw new Error('nightly receipt input file is unsafe');
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { throw new Error('nightly receipt input JSON is malformed'); }
}
function assertPrivateRunInput(runDir, file) {
  const canonicalRunDir = fs.realpathSync(runDir);
  const parent = fs.realpathSync(path.dirname(file));
  if (!inside(canonicalRunDir, path.resolve(file)) || !inside(canonicalRunDir, parent)
    || !lstatRegular(file) || !privateMode(file, 0o600)) throw new Error('nightly receipt input is outside the prepared run directory');
}
function sourceToolchain(source) {
  return source && { nodeVersion: source.nodeVersion, playwrightVersion: source.playwrightVersion,
    cliHash: source.cliHash, configHash: source.configHash, packageJsonHash: source.packageJsonHash };
}
function assertSource(source, pinnedHead, label) {
  if (!object(source) || !validOid(source.headOid) || !validOid(source.sourceTree) || source.headOid !== pinnedHead) throw new Error(`nightly receipt ${label} source identity is invalid`);
  const toolchain = sourceToolchain(source);
  const errors = []; expectedToolchain(toolchain, errors);
  if (errors.length) throw new Error(`nightly receipt ${label} source toolchain is invalid`);
  return toolchain;
}
function sameSource(before, after) {
  return before.headOid === after.headOid && before.sourceTree === after.sourceTree
    && TOOLCHAIN_FIELDS.every(field => sourceToolchain(before)[field] === sourceToolchain(after)[field]);
}
function assertReceiptMatchesSource(receipt, runId, source) {
  assertReceiptWriteShape(runId, receipt);
  const toolchain = sourceToolchain(source);
  if (receipt.headOid !== source.headOid || receipt.sourceTree !== source.sourceTree
    || TOOLCHAIN_FIELDS.some(field => receipt.toolchain?.[field] !== toolchain[field])) throw new Error('nightly receipt source or toolchain does not match preparation');
}
function finalizeCli(values) {
  const { '--repo-root': repoRoot, '--prepared': preparedPath, '--receipt': receiptPath, '--pinned-head': pinnedHead, '--run-id': runId, '--source-after': sourceAfterPath } = values;
  if (!path.isAbsolute(repoRoot) || !path.isAbsolute(preparedPath) || !path.isAbsolute(receiptPath) || (sourceAfterPath !== undefined && !path.isAbsolute(sourceAfterPath)) || !validOid(pinnedHead) || !safeRunId(runId)) throw new Error('usage');
  const paths = resolveNightlyPaths({ repoRoot });
  const prepared = readPrivateJson(preparedPath);
  if (!object(prepared) || !safeRunId(prepared.runId) || prepared.runId === runId || !runId.startsWith(`${prepared.runId}-`)
    || prepared.runDir !== path.join(paths.root, prepared.runId) || !lstatDirectory(prepared.runDir) || !privateMode(prepared.runDir, 0o700)) throw new Error('nightly receipt preparation is invalid');
  assertPrivateRunInput(prepared.runDir, preparedPath); assertPrivateRunInput(prepared.runDir, receiptPath);
  const beforeToolchain = assertSource(prepared.source, pinnedHead, 'prepared');
  const receipt = readPrivateJson(receiptPath);
  assertReceiptMatchesSource(receipt, runId, prepared.source);
  let sourceAfter;
  if (sourceAfterPath !== undefined) {
    assertPrivateRunInput(prepared.runDir, sourceAfterPath);
    sourceAfter = readPrivateJson(sourceAfterPath);
  }
  const fullPass = receipt.verdict === 'PASS' && receipt.tier === 'full';
  const diagnostic = receipt.verdict === 'FAIL' || receipt.verdict === 'INCONCLUSIVE'
    || (receipt.verdict === 'PASS' && receipt.tier === 'fast');
  if (!fullPass && !diagnostic) throw new Error('nightly receipt diagnostic verdict is invalid');
  if (!fullPass) return writeNightlyReceipt({ paths, runId, receipt });
  if (!sourceAfterPath) throw new Error('nightly receipt PASS requires source-after evidence');
  const afterToolchain = assertSource(sourceAfter, pinnedHead, 'source-after');
  if (!sameSource(prepared.source, sourceAfter) || TOOLCHAIN_FIELDS.some(field => beforeToolchain[field] !== afterToolchain[field])) throw new Error('nightly receipt source changed during qualification');
  const immutable = writeImmutableReceipt(paths, runId, receipt);
  const validated = validateNightlyReceipt({ paths, receiptPath: immutable.receiptPath, expectedHeadOid: pinnedHead,
    expectedSourceTree: prepared.source.sourceTree, expectedToolchain: beforeToolchain });
  if (!validated.ok) throw new Error(`nightly receipt candidate is not publishable: ${validated.errors.join('; ')}`);
  return { ...immutable, ...publishLastPointer(paths, runId, immutable.receiptSha256) };
}
function cli() {
  const args = process.argv.slice(2);
  const operation = args.shift();
  if (!['prepare', 'inspect', 'finalize'].includes(operation)) throw new Error('usage: nightly-receipt.js prepare|inspect|finalize ...');
  if (operation === 'finalize') return finalizeCli(parseCliPairs(args,
    ['--repo-root', '--prepared', '--receipt', '--pinned-head', '--run-id'], ['--source-after']));
  if (args.length !== 2 || args[0] !== '--repo-root' || !path.isAbsolute(args[1])) throw new Error('usage: nightly-receipt.js prepare|inspect --repo-root <absolute-path>');
  const repoRoot = args[1];
  const source = inspectReleaseSource({ repoRoot });
  if (operation === 'inspect') return source;
  const paths = resolveNightlyPaths({ repoRoot });
  const runId = `run-${crypto.randomBytes(16).toString('hex')}`;
  const runDir = path.join(paths.root, runId);
  fs.mkdirSync(runDir, { mode: 0o700 });
  if (!lstatDirectory(runDir) || !privateMode(runDir, 0o700)) throw new Error('nightly receipt run directory is not private');
  return { paths, runId, runDir, source };
}
if (require.main === module) {
  try { process.stdout.write(`${JSON.stringify(cli())}\n`); }
  catch (error) { process.stderr.write(`[nightly-receipt] ${error.message}\n`); process.exitCode = 1; }
}
