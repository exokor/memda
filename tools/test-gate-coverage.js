'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { loadExecutionPlan, requiredPlanFiles } = require('./test-plan-consumer');
const { validateTestResult, validateCachedResultEvidence } = require('./test-result-schema');
const { VERDICTS } = require('./task-verdict');

const HANDLE_STATE = new WeakMap();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TREE_RE = /^[a-f0-9]{40}$/;
const DIGEST_RE = /^[a-f0-9]{64}$/;
const REQUEST_KEYS = ['version', 'invocationId', 'phase', 'repoRoot', 'tree', 'planPath', 'planDigest'];
const STARTED_KEYS = ['version', 'invocationId', 'producerPid', 'projectRoot', 'requestedFiles'];
const COMPLETION_KEYS = ['version', 'invocationId', 'producerPid', 'state', 'receiptPath', 'receiptDigest'];

function isGateEvidenceError(error) {
  return error instanceof Error
    && error.code === 'TEST_GATE_EVIDENCE_INVALID'
    && error.exitCode === 3;
}

function evidenceError(boundary) {
  const error = new Error(`gate invocation evidence ${boundary} is invalid`);
  error.code = 'TEST_GATE_EVIDENCE_INVALID';
  error.exitCode = 3;
  return error;
}

function fail(boundary) {
  throw evidenceError(boundary);
}

function boundary(boundaryName, operation) {
  try {
    return operation();
  } catch (error) {
    if (isGateEvidenceError(error)) throw error;
    throw evidenceError(boundaryName);
  }
}

function hasExactKeys(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  return actual.length === keys.length && actual.every((key, index) => key === [...keys].sort()[index]);
}

function uidIsCurrent(stat) {
  return typeof process.getuid !== 'function' || stat.uid === process.getuid();
}

function modeIsPrivate(stat, mode) {
  return (stat.mode & 0o777) === mode;
}

function isInside(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function canonicalDirectory(input, boundaryName, { requireAbsolute = true } = {}) {
  if (typeof input !== 'string' || input.length === 0 || (requireAbsolute && !path.isAbsolute(input))) fail(boundaryName);
  const resolved = path.resolve(input);
  const lstat = fs.lstatSync(resolved);
  if (lstat.isSymbolicLink() || !lstat.isDirectory()) fail(boundaryName);
  const real = fs.realpathSync(resolved);
  const stat = fs.statSync(real);
  if (!stat.isDirectory() || !uidIsCurrent(stat)) fail(boundaryName);
  return real;
}

function canonicalRepoRoot(input, boundaryName = 'repository root') {
  if (typeof input !== 'string' || input.length === 0 || !path.isAbsolute(input)) fail(boundaryName);
  const real = fs.realpathSync(input);
  const stat = fs.statSync(real);
  if (!stat.isDirectory() || !uidIsCurrent(stat)) fail(boundaryName);
  return real;
}

function canonicalProjectRoot(input, repoRoot) {
  const projectRoot = canonicalRepoRoot(input, 'project root');
  if (!isInside(repoRoot, projectRoot)) fail('project root');
  return projectRoot;
}

function validateTree(tree) {
  if (typeof tree !== 'string' || !TREE_RE.test(tree)) fail('tree identity');
  return tree;
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function currentPlanBinding(planPath) {
  if (planPath === undefined || planPath === null) return { planPath: null, planDigest: null };
  if (typeof planPath !== 'string' || planPath.trim().length === 0) fail('plan');
  const resolved = path.resolve(planPath);
  const real = fs.realpathSync(resolved);
  const stat = fs.statSync(real);
  if (!stat.isFile()) fail('plan');
  loadExecutionPlan(real);
  const bytes = fs.readFileSync(real);
  return { planPath: real, planDigest: sha256(bytes) };
}

function validatePlanBinding(request, supplied) {
  const current = currentPlanBinding(supplied);
  if (request.planPath !== current.planPath || request.planDigest !== current.planDigest) fail('plan binding');
  return current;
}

function validatePhase(phase) {
  if (typeof phase !== 'string' || !/^[a-z][a-z0-9-]*$/.test(phase)) fail('phase');
  return phase;
}

function validateCanonicalRepoFile(file) {
  if (typeof file !== 'string' || file.length === 0 || file.includes('\0') || file.includes('\\')) return false;
  if (path.posix.isAbsolute(file) || path.win32.isAbsolute(file)) return false;
  return file.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function recordPath(directory, name) {
  return path.join(directory, name);
}

function writeExclusiveJson(directory, name, value, boundaryName) {
  const target = recordPath(directory, name);
  let fd;
  let primaryError;
  try {
    fd = fs.openSync(target, 'wx', 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(value)}\n`);
  } catch (error) {
    primaryError = error;
  }
  if (fd !== undefined) {
    const ownedFd = fd;
    fd = undefined;
    try {
      fs.closeSync(ownedFd);
    } catch (error) {
      if (primaryError === undefined) primaryError = error;
    }
  }
  if (primaryError !== undefined) fail(boundaryName);
}

function readPrivateBytes(file, boundaryName) {
  let fd;
  let bytes;
  let primaryError;
  try {
    const before = fs.lstatSync(file);
    if (before.isSymbolicLink() || !before.isFile()) fail(boundaryName);
    const noFollow = fs.constants.O_NOFOLLOW || 0;
    fd = fs.openSync(file, fs.constants.O_RDONLY | noFollow);
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || !uidIsCurrent(opened) || !modeIsPrivate(opened, 0o600)
        || opened.dev !== before.dev || opened.ino !== before.ino) fail(boundaryName);
    bytes = fs.readFileSync(fd);
  } catch (error) {
    primaryError = error;
  }
  if (fd !== undefined) {
    const ownedFd = fd;
    fd = undefined;
    try {
      fs.closeSync(ownedFd);
    } catch (error) {
      if (primaryError === undefined) primaryError = error;
    }
  }
  if (primaryError !== undefined) {
    if (isGateEvidenceError(primaryError)) throw primaryError;
    fail(boundaryName);
  }
  return bytes;
}

function readPrivateJson(directory, name, boundaryName) {
  const bytes = readPrivateBytes(recordPath(directory, name), boundaryName);
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    fail(boundaryName);
  }
}

function validatePrivateInvocationDirectory(directory) {
  const canonical = canonicalDirectory(directory, 'invocation directory');
  const stat = fs.statSync(canonical);
  if (!modeIsPrivate(stat, 0o700)) fail('invocation directory');
  return canonical;
}

function validateParentDirectory(directory) {
  const parent = path.dirname(directory);
  const realParent = fs.realpathSync(parent);
  const stat = fs.statSync(realParent);
  if (!stat.isDirectory() || !uidIsCurrent(stat) || (stat.mode & 0o077) !== 0) fail('invocation parent');
  return realParent;
}

// Explicit externally owned evidence root. This is the
// ONE preparation seam for --evidence-root: a caller names an absolute directory
// and gets its canonical path back, or a generic evidence error (exit 3). A
// missing destination is created at 0700 (recursive creation); an EXISTING
// target is never chmod'ed, never re-owned and never removed -- it must already
// satisfy the same canonicalDirectory/UID/private-mode contract every invocation
// directory does. A file, a symlink leaf, a foreign owner or a non-private
// directory is refused before anything is written.
function prepareEvidenceRoot(directory) {
  return boundary('evidence root preparation', () => {
    if (typeof directory !== 'string' || directory.length === 0 || !path.isAbsolute(directory)) fail('evidence root');
    const resolved = path.resolve(directory);
    let existing;
    try {
      existing = fs.lstatSync(resolved);
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') fail('evidence root');
    }
    if (existing === undefined) {
      fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
    } else if (existing.isSymbolicLink() || !existing.isDirectory()) {
      fail('evidence root');
    }
    const canonical = canonicalDirectory(resolved, 'evidence root');
    if (!modeIsPrivate(fs.statSync(canonical), 0o700)) fail('evidence root');
    return canonical;
  });
}

function validateRequest(directory, expected = {}) {
  const request = readPrivateJson(directory, 'request.json', 'request record');
  if (!hasExactKeys(request, REQUEST_KEYS)
      || request.version !== 1
      || typeof request.invocationId !== 'string' || !UUID_RE.test(request.invocationId)
      || typeof request.phase !== 'string' || !/^[a-z][a-z0-9-]*$/.test(request.phase)
      || typeof request.repoRoot !== 'string' || typeof request.tree !== 'string' || !TREE_RE.test(request.tree)
      || !(request.planPath === null || (typeof request.planPath === 'string' && path.isAbsolute(request.planPath)))
      || !(request.planDigest === null || (typeof request.planDigest === 'string' && DIGEST_RE.test(request.planDigest)))
      || ((request.planPath === null) !== (request.planDigest === null))) fail('request record');
  if (canonicalRepoRoot(request.repoRoot) !== request.repoRoot) fail('request repository binding');
  if (expected.repoRoot !== undefined && request.repoRoot !== expected.repoRoot) fail('request repository binding');
  if (expected.tree !== undefined && request.tree !== expected.tree) fail('request tree binding');
  if (Object.hasOwn(expected, 'planPath')) validatePlanBinding(request, expected.planPath);
  return request;
}

function canonicalizeExistingAncestors(input, boundaryName) {
  let cursor = path.resolve(input);
  const missing = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(cursor), ...missing);
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') fail(boundaryName);
      const parent = path.dirname(cursor);
      if (parent === cursor) fail(boundaryName);
      missing.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}

function normalizeOneFile(input, repoRoot, projectRoot, boundaryName, requireExisting) {
  if (typeof input !== 'string' || input.length === 0 || input.includes('\0') || input.includes('\\')) fail(boundaryName);
  const isAbsolute = path.isAbsolute(input);
  if (!isAbsolute && (path.win32.isAbsolute(input)
      || input.split('/').some((segment) => segment === '' || segment === '.' || segment === '..'))) fail(boundaryName);
  const candidate = path.resolve(isAbsolute ? input : path.join(projectRoot, input));
  let canonical;
  if (requireExisting) {
    const lstat = fs.lstatSync(candidate);
    if (lstat.isSymbolicLink() || !lstat.isFile()) fail(boundaryName);
    canonical = fs.realpathSync(candidate);
  } else {
    try {
      const lstat = fs.lstatSync(candidate);
      if (lstat.isSymbolicLink()) fail(boundaryName);
      canonical = fs.realpathSync(candidate);
    } catch (error) {
      if (isGateEvidenceError(error)) throw error;
      canonical = canonicalizeExistingAncestors(candidate, boundaryName);
    }
  }
  if (!isInside(projectRoot, canonical) || !isInside(repoRoot, canonical)) fail(boundaryName);
  const relative = path.relative(repoRoot, canonical);
  const identity = relative.split(path.sep).join('/');
  if (!validateCanonicalRepoFile(identity)) fail(boundaryName);
  return identity;
}

function expandRequestedFiles(files, repoRoot, projectRoot, allowEmpty) {
  if (!Array.isArray(files)) fail('requested files');
  if (files.length === 0 && !allowEmpty) fail('requested files');
  const expanded = [];
  const seen = new Set();
  for (const entry of files) {
    let members;
    if (typeof entry === 'string') {
      members = [entry];
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)
        && Object.hasOwn(entry, 'bundle')) {
      const bundle = entry.bundle;
      if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)
          || Object.keys(bundle).length !== 2 || !Object.hasOwn(bundle, 'id') || !Object.hasOwn(bundle, 'files')
          || typeof bundle.id !== 'string' || bundle.id.length === 0
          || !Array.isArray(bundle.files) || bundle.files.length === 0) fail('bundle request');
      members = bundle.files;
    } else {
      fail('requested files');
    }
    for (const member of members) {
      const identity = normalizeOneFile(member, repoRoot, projectRoot, 'requested file', true);
      if (seen.has(identity)) fail('duplicate requested file');
      seen.add(identity);
      expanded.push(identity);
    }
  }
  return expanded.sort();
}

function validateStarted(directory, request, expectedProjectRoot, allowEmpty) {
  const started = readPrivateJson(directory, 'started.json', 'start record');
  if (!hasExactKeys(started, STARTED_KEYS)
      || started.version !== 1 || started.invocationId !== request.invocationId
      || !Number.isSafeInteger(started.producerPid) || started.producerPid <= 0
      || typeof started.projectRoot !== 'string' || !Array.isArray(started.requestedFiles)) fail('start record');
  const projectRoot = canonicalProjectRoot(started.projectRoot, request.repoRoot);
  if (projectRoot !== started.projectRoot) fail('start project binding');
  if (expectedProjectRoot !== undefined && projectRoot !== expectedProjectRoot) fail('start project binding');
  if ((!allowEmpty && started.requestedFiles.length === 0)
      || started.requestedFiles.some((file) => !validateCanonicalRepoFile(file))) fail('start requested files');
  const sorted = [...new Set(started.requestedFiles)].sort();
  if (sorted.length !== started.requestedFiles.length || sorted.some((file, index) => file !== started.requestedFiles[index])) fail('start requested files');
  for (const file of started.requestedFiles) {
    const absolute = path.resolve(request.repoRoot, ...file.split('/'));
    if (!isInside(projectRoot, absolute)) fail('start requested files');
  }
  return started;
}

function startGateInvocationInternal(directory, { repoRoot, projectRoot, tree, planPath, files }, allowEmpty) {
  const canonicalDirectoryPath = validatePrivateInvocationDirectory(directory);
  const canonicalRepo = canonicalRepoRoot(repoRoot);
  const expectedTree = validateTree(tree);
  const request = validateRequest(canonicalDirectoryPath, { repoRoot: canonicalRepo, tree: expectedTree, planPath });
  const canonicalProject = canonicalProjectRoot(projectRoot, canonicalRepo);
  const requestedFiles = expandRequestedFiles(files, canonicalRepo, canonicalProject, allowEmpty);
  const started = {
    version: 1,
    invocationId: request.invocationId,
    producerPid: process.pid,
    projectRoot: canonicalProject,
    requestedFiles,
  };
  writeExclusiveJson(canonicalDirectoryPath, 'started.json', started, 'start record');
  const handle = Object.freeze({});
  HANDLE_STATE.set(handle, {
    directory: canonicalDirectoryPath,
    request,
    started,
    allowEmpty,
    used: false,
  });
  return handle;
}

function publishCompletion(directory, completion) {
  const completedPath = recordPath(directory, 'completed.json');
  const tempPath = recordPath(directory, `completed.${crypto.randomUUID()}.tmp`);
  let fd;
  let primaryError;
  try {
    fd = fs.openSync(tempPath, 'wx', 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(completion)}\n`);
  } catch (error) {
    primaryError = error;
  }
  if (fd !== undefined) {
    const ownedFd = fd;
    fd = undefined;
    try {
      fs.closeSync(ownedFd);
    } catch (error) {
      if (primaryError === undefined) primaryError = error;
    }
  }
  if (primaryError !== undefined) fail('completion publication');
  try {
    fs.linkSync(tempPath, completedPath);
  } catch {
    fail('completion publication');
  }
  try {
    fs.unlinkSync(tempPath);
  } catch {
    fail('completion temporary publication residue');
  }
  return completion;
}

function validateReceipt(receiptPath, request, expectedTree, allowEmpty) {
  if (typeof receiptPath !== 'string' || !path.isAbsolute(receiptPath)) fail('receipt path');
  const resolved = path.resolve(receiptPath);
  const lstat = fs.lstatSync(resolved);
  if (lstat.isSymbolicLink() || !lstat.isFile()) fail('receipt file');
  const canonical = fs.realpathSync(resolved);
  const bytes = fs.readFileSync(canonical);
  let receipt;
  try { receipt = JSON.parse(bytes.toString('utf8')); } catch { fail('receipt JSON'); }
  if (!validateTestResult(receipt).ok || receipt.tree !== expectedTree || receipt.planPath !== request.planPath) fail('receipt schema or binding');
  // Completion seam: a cached-marked row must name evidence this
  // invocation really owns. Metadata-only acceptance is exactly the defect this
  // seam exists to refuse, so it is checked before any coverage claim.
  if (!validateCachedResultEvidence(receipt, { receiptPath: canonical }).ok) fail('receipt cached evidence');
  if (allowEmpty || !Array.isArray(receipt.tests) || receipt.tests.length === 0) fail('receipt rows');
  return { receipt, receiptPath: canonical, receiptDigest: sha256(bytes) };
}

function completeInternal(handle, receiptPath, state) {
  const handleState = handle && HANDLE_STATE.get(handle);
  if (!handleState || handleState.used) fail('local handle');
  const directory = validatePrivateInvocationDirectory(handleState.directory);
  const request = validateRequest(directory, {
    repoRoot: handleState.request.repoRoot,
    tree: handleState.request.tree,
    planPath: handleState.request.planPath,
  });
  if (request.invocationId !== handleState.request.invocationId
      || request.phase !== handleState.request.phase
      || request.planDigest !== handleState.request.planDigest
      || handleState.started.producerPid !== process.pid) fail('request claim');
  const started = validateStarted(directory, request, handleState.started.projectRoot, state === 'empty');
  if (started.producerPid !== handleState.started.producerPid
      || started.requestedFiles.length !== handleState.started.requestedFiles.length
      || started.requestedFiles.some((file, index) => file !== handleState.started.requestedFiles[index])) fail('start claim');

  let completion;
  if (state === 'completed') {
    if (started.requestedFiles.length === 0) fail('completed receipt rows');
    const evidence = validateReceipt(receiptPath, request, request.tree, false);
    completion = {
      version: 1,
      invocationId: request.invocationId,
      producerPid: handleState.started.producerPid,
      state: 'completed',
      receiptPath: evidence.receiptPath,
      receiptDigest: evidence.receiptDigest,
    };
  } else {
    if (started.requestedFiles.length !== 0 || receiptPath !== null) fail('empty completion');
    completion = {
      version: 1,
      invocationId: request.invocationId,
      producerPid: handleState.started.producerPid,
      state: 'empty',
      receiptPath: null,
      receiptDigest: null,
    };
  }
  publishCompletion(directory, completion);
  handleState.used = true;
  return completion;
}

function prepareGateInvocation(directory, { phase, repoRoot, tree, planPath = null } = {}) {
  return boundary('request preparation', () => {
    if (typeof directory !== 'string' || !path.isAbsolute(directory)) fail('invocation directory');
    const target = path.resolve(directory);
    validatePhase(phase);
    const canonicalRepo = canonicalRepoRoot(repoRoot);
    validateTree(tree);
    const plan = currentPlanBinding(planPath);
    const realParent = validateParentDirectory(target);
    const canonicalTarget = path.join(realParent, path.basename(target));
    fs.mkdirSync(canonicalTarget, { mode: 0o700 });
    const canonical = validatePrivateInvocationDirectory(canonicalTarget);
    const request = {
      version: 1,
      invocationId: crypto.randomUUID(),
      phase,
      repoRoot: canonicalRepo,
      tree,
      planPath: plan.planPath,
      planDigest: plan.planDigest,
    };
    writeExclusiveJson(canonical, 'request.json', request, 'request publication');
    return request;
  });
}

function startGateInvocation(directory, options = {}) {
  return boundary('invocation start', () => startGateInvocationInternal(directory, options, false));
}

function completeGateInvocation(handle, { receiptPath } = {}) {
  return boundary('invocation completion', () => completeInternal(handle, receiptPath, 'completed'));
}

function completeEmptyGateInvocation(directory, options = {}) {
  return boundary('empty invocation completion', () => {
    const handle = startGateInvocationInternal(directory, { ...options, files: [] }, true);
    return completeInternal(handle, null, 'empty');
  });
}

function validateCompletion(directory, request, started) {
  const completion = readPrivateJson(directory, 'completed.json', 'completion record');
  if (!hasExactKeys(completion, COMPLETION_KEYS)
      || completion.version !== 1 || completion.invocationId !== request.invocationId
      || completion.producerPid !== started.producerPid
      || !Number.isSafeInteger(completion.producerPid) || completion.producerPid <= 0
      || !['completed', 'empty'].includes(completion.state)) fail('completion record');
  if (completion.state === 'empty') {
    if (started.requestedFiles.length !== 0 || completion.receiptPath !== null || completion.receiptDigest !== null) fail('empty completion');
  } else if (started.requestedFiles.length === 0
      || typeof completion.receiptPath !== 'string' || !path.isAbsolute(completion.receiptPath)
      || typeof completion.receiptDigest !== 'string' || !DIGEST_RE.test(completion.receiptDigest)) {
    fail('completed receipt binding');
  }
  return completion;
}

function receiptForCompletion(completion, request) {
  const lstat = fs.lstatSync(completion.receiptPath);
  if (lstat.isSymbolicLink() || !lstat.isFile()) fail('receipt file');
  const canonical = fs.realpathSync(completion.receiptPath);
  if (canonical !== completion.receiptPath) fail('receipt path');
  const bytes = fs.readFileSync(canonical);
  if (sha256(bytes) !== completion.receiptDigest) fail('receipt digest');
  let receipt;
  try { receipt = JSON.parse(bytes.toString('utf8')); } catch { fail('receipt JSON'); }
  if (!validateTestResult(receipt).ok || receipt.tree !== request.tree || receipt.planPath !== request.planPath) fail('receipt schema or binding');
  // Final consumption seam: recheck the owned evidence AFTER the
  // receipt digest was verified, so evidence altered or deleted after completion
  // fails closed instead of reaching a coverage claim.
  if (!validateCachedResultEvidence(receipt, { receiptPath: canonical }).ok) fail('receipt cached evidence');
  return receipt;
}

function collectGateCoverageInternal({ invocationDirs, repoRoot, tree, planPath = null } = {}, requireComplete, boundaryName, internal = null) {
  return boundary(boundaryName, () => {
    if (!Array.isArray(invocationDirs)) fail('invocation directory list');
    if (internal !== null && (typeof internal !== 'object' || Array.isArray(internal))) fail('accounting sink');
    const canonicalRepo = canonicalRepoRoot(repoRoot);
    const expectedTree = validateTree(tree);
    const plan = currentPlanBinding(planPath);
    const loadedPlan = plan.planPath === null ? null : loadExecutionPlan(plan.planPath);
    const requiredFiles = requiredPlanFiles(loadedPlan);
    const canonicalDirs = [];
    const seenDirs = new Set();
    for (const input of invocationDirs) {
      const directory = validatePrivateInvocationDirectory(input);
      if (seenDirs.has(directory)) fail('duplicate invocation directory');
      seenDirs.add(directory);
      canonicalDirs.push(directory);
    }

    const coveredFiles = new Set();
    const byVerdict = internal === null ? null : emptyVerdictCounts();
    const cacheDecisions = {};
    // The per-file cache-miss reason for every gate, from the SAME validated
    // walk (one [file, reason, digest] triple per non-`hit` row). A plain copy of the
    // identity/reason/digest facts the walk already derives -- never a second validator.
    const cacheMissRows = internal === null ? null : [];
    for (const directory of canonicalDirs) {
      const request = validateRequest(directory, { repoRoot: canonicalRepo, tree: expectedTree, planPath: plan.planPath });
      if (request.planDigest !== plan.planDigest) fail('plan binding');
      const started = validateStarted(directory, request, undefined, true);
      const completion = validateCompletion(directory, request, started);
      if (completion.state === 'empty') continue;
      const receipt = receiptForCompletion(completion, request);
      const actualFiles = [];
      const rowSet = new Set();
      for (const row of receipt.tests) {
        const identity = normalizeOneFile(row.file, canonicalRepo, started.projectRoot, 'receipt test file', false);
        if (rowSet.has(identity)) fail('duplicate receipt row');
        rowSet.add(identity);
        actualFiles.push(identity);
        if (internal !== null) {
          if (!FILE_ACCOUNTING_VERDICTS.has(row.verdict)) fail('receipt row verdict');
          byVerdict[row.verdict] += 1;
          const reason = row.cacheDecision || 'unknown';
          cacheDecisions[reason] = (cacheDecisions[reason] || 0) + 1;
          if (reason !== 'hit') {
            cacheMissRows.push([
              identity,
              reason,
              typeof row.digest === 'string' && DIGEST_RE.test(row.digest) ? row.digest : null,
            ]);
          }
        }
      }
      if (rowSet.size !== started.requestedFiles.length
          || started.requestedFiles.some((file) => !rowSet.has(file))) fail('receipt/request mismatch');
      for (const file of actualFiles) {
        if (coveredFiles.has(file)) fail('duplicate current coverage');
        coveredFiles.add(file);
      }
    }

    const covered = [...coveredFiles];
    const missingFiles = requiredFiles.filter((file) => !coveredFiles.has(file));
    if (internal !== null) {
      const planBound = plan.planPath !== null;
      cacheMissRows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      internal.cacheMissRows = cacheMissRows;
      internal.accounting = {
        contract: FILE_ACCOUNTING_CONTRACT,
        unit: FILE_ACCOUNTING_UNIT,
        required: planBound ? requiredFiles.length : null,
        covered: covered.length,
        missing: planBound ? missingFiles.length : null,
        byVerdict,
        cacheDecisions,
        evidence: 'validated',
      };
    }
    if (requireComplete && missingFiles.length > 0) {
      const error = evidenceError('required coverage');
      error.coverage = { requiredFiles, coveredFiles: covered, missingFiles };
      throw error;
    }
    return { requiredFiles, coveredFiles: covered, missingFiles };
  });
}

function collectGateCoverage(options = {}) {
  const result = collectGateCoverageInternal(options, false, 'coverage collection');
  return { coveredFiles: result.coveredFiles };
}

function reconcileGateCoverage(options = {}) {
  return collectGateCoverageInternal(options, true, 'coverage reconciliation');
}

// Accounting uses the same validated receipt walk; coverage callers retain their
// existing return shapes and fail-closed errors.
const FILE_ACCOUNTING_CONTRACT = 2;
const FILE_ACCOUNTING_UNIT = 'logical-file';
const FILE_ACCOUNTING_VERDICTS = new Set(VERDICTS);
const FILE_ACCOUNTING_UNAVAILABLE = Object.freeze({
  contract: FILE_ACCOUNTING_CONTRACT,
  unit: FILE_ACCOUNTING_UNIT,
  required: null,
  covered: null,
  missing: null,
  byVerdict: null,
  cacheDecisions: null,
  evidence: 'unavailable',
});

function emptyVerdictCounts() {
  const counts = {};
  for (const verdict of VERDICTS) counts[verdict] = 0;
  return counts;
}

function collectGateFileAccounting(options = {}) {
  const sink = {};
  try {
    collectGateCoverageInternal(options, false, 'coverage accounting', sink);
  } catch (error) {
    if (!isGateEvidenceError(error)) throw error;
    return { ...FILE_ACCOUNTING_UNAVAILABLE };
  }
  return sink.accounting || { ...FILE_ACCOUNTING_UNAVAILABLE };
}

// Retain the per-file cache-miss reason for every gate, so the question "did
// their digests move, or was no pass ever recorded?" can be answered from records.
// The SAME validated receipt walk as `collectGateFileAccounting` -- one
// `[file, reason, digest]` triple per row whose `cacheDecision` is not `hit`,
// sorted by file. `reason` is the row's own decision (`'unknown'` when absent);
// `digest` is the row's 64-hex digest, else null. An unavailable walk yields no
// rows, never a throw (the caller keeps the error disposition).
function collectGateCacheMissRows(options = {}) {
  const sink = {};
  try {
    collectGateCoverageInternal(options, false, 'coverage cache misses', sink);
  } catch (error) {
    if (!isGateEvidenceError(error)) throw error;
    return { rows: [] };
  }
  return { rows: sink.cacheMissRows || [] };
}

// The projects the gate projects a per-project remaining-owner list for. `installer` and
// `relay-plugin` are this tree's own extra Node projects (the migrator's suite, and a self-hosted
// workspace package's suite); a tree that does not carry them simply never asks for them.
const PARENT_CLI_PROJECTS = new Set(['root', 'shared-storage', 'create-memda', 'ctm-relay', 'installer', 'relay-plugin', 'ctm', 'memda']);
const PARENT_CLI_ARGUMENT_ERROR = '[test-gate-coverage] invalid gate evidence arguments\n';
const PARENT_CLI_EVIDENCE_ERROR = '[test-gate-coverage] gate evidence is invalid\n';

function parseCoverageCliArgs(argv) {
  if (!Array.isArray(argv) || argv.length === 0 || typeof argv[0] !== 'string') fail('CLI arguments');
  const command = argv[0];
  const allowedByCommand = {
    prepare: new Set(['--directory', '--phase', '--repo-root', '--tree', '--plan']),
    'prepare-evidence-root': new Set(['--directory']),
    collect: new Set(['--repo-root', '--tree', '--plan', '--invocation']),
    project: new Set(['--project', '--repo-root', '--tree', '--plan', '--invocation']),
    check: new Set(['--output', '--repo-root', '--tree', '--plan', '--invocation']),
  };
  const allowed = allowedByCommand[command];
  if (!allowed) fail('CLI arguments');
  const options = { command, invocationDirs: [] };
  const seen = new Set();
  for (let index = 1; index < argv.length; index += 1) {
    const flag = argv[index];
    if (typeof flag !== 'string' || !allowed.has(flag)) fail('CLI arguments');
    if (flag !== '--invocation' && seen.has(flag)) fail('CLI arguments');
    seen.add(flag);
    const value = argv[index + 1];
    if (typeof value !== 'string' || value.trim().length === 0 || value.startsWith('--')) fail('CLI arguments');
    index += 1;
    switch (flag) {
      case '--directory': options.directory = value; break;
      case '--phase': options.phase = value; break;
      case '--repo-root': options.repoRoot = value; break;
      case '--tree': options.tree = value; break;
      case '--plan': options.planPath = value; break;
      case '--project': options.project = value; break;
      case '--output': options.output = value; break;
      case '--invocation': options.invocationDirs.push(value); break;
      default: fail('CLI arguments');
    }
  }

  if (command === 'prepare-evidence-root') {
    if (!options.directory || !path.isAbsolute(options.directory)) fail('CLI arguments');
  } else if (command === 'prepare') {
    if (!options.directory || !options.phase || !options.repoRoot || !options.tree
        || !path.isAbsolute(options.directory) || !path.isAbsolute(options.repoRoot)) fail('CLI arguments');
    validatePhase(options.phase);
    validateTree(options.tree);
  } else {
    if (!options.repoRoot || !options.tree || !path.isAbsolute(options.repoRoot)) fail('CLI arguments');
    validateTree(options.tree);
    if (command === 'project' && !PARENT_CLI_PROJECTS.has(options.project)) fail('CLI arguments');
    if (command === 'check' && (!options.output || !path.isAbsolute(options.output))) fail('CLI arguments');
    if (options.invocationDirs.some((directory) => !path.isAbsolute(directory))) fail('CLI arguments');
  }
  return options;
}

function writeCliText(stream, text) {
  try {
    stream.write(text);
    return true;
  } catch {
    return false;
  }
}

function canonicalReportDestination(output) {
  if (typeof output !== 'string' || output.length === 0 || !path.isAbsolute(output)) fail('coverage report path');
  const resolved = path.resolve(output);
  const name = path.basename(resolved);
  if (!name || name === '.' || name === '..') fail('coverage report path');
  const directory = validateParentDirectory(resolved);
  return { directory, name };
}

function runCoverageCheck(options, stderr) {
  let destination;
  try {
    destination = canonicalReportDestination(options.output);
  } catch {
    writeCliText(stderr, PARENT_CLI_ARGUMENT_ERROR);
    return 3;
  }

  const planProvided = options.planPath !== undefined;
  const report = {
    version: 1,
    coverageStatus: 'UNKNOWN',
    repoRoot: null,
    tree: null,
    planPath: null,
    planDigest: null,
    planProvided,
    invocationDirs: [...options.invocationDirs],
    requiredFiles: null,
    coveredFiles: null,
    missingFiles: null,
  };
  let resultCode = 3;
  try {
    const repoRoot = canonicalRepoRoot(options.repoRoot);
    const tree = validateTree(options.tree);
    report.repoRoot = repoRoot;
    report.tree = tree;
    const plan = currentPlanBinding(planProvided ? options.planPath : null);
    report.planPath = plan.planPath;
    report.planDigest = plan.planDigest;
    const reconciled = reconcileGateCoverage({
      invocationDirs: options.invocationDirs,
      repoRoot,
      tree,
      planPath: plan.planPath,
    });
    report.coverageStatus = 'COMPLETE';
    report.requiredFiles = reconciled.requiredFiles;
    report.coveredFiles = reconciled.coveredFiles;
    report.missingFiles = reconciled.missingFiles;
    resultCode = 0;
  } catch (error) {
    const coverage = error && error.coverage;
    if (coverage && Array.isArray(coverage.requiredFiles)
        && Array.isArray(coverage.coveredFiles) && Array.isArray(coverage.missingFiles)) {
      report.requiredFiles = coverage.requiredFiles;
      report.coveredFiles = coverage.coveredFiles;
      report.missingFiles = coverage.missingFiles;
    }
  }

  try {
    writeExclusiveJson(destination.directory, destination.name, report, 'coverage report publication');
  } catch {
    writeCliText(stderr, PARENT_CLI_EVIDENCE_ERROR);
    return 3;
  }
  if (resultCode !== 0) writeCliText(stderr, PARENT_CLI_EVIDENCE_ERROR);
  return resultCode;
}

function runCoverageCli(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  let options;
  try {
    options = parseCoverageCliArgs(argv);
  } catch {
    writeCliText(stderr, PARENT_CLI_ARGUMENT_ERROR);
    return 3;
  }

  if (options.command === 'check') return runCoverageCheck(options, stderr);
  try {
    if (options.command === 'prepare-evidence-root') {
      const canonical = prepareEvidenceRoot(options.directory);
      if (!writeCliText(stdout, `${canonical}\n`)) {
        writeCliText(stderr, PARENT_CLI_EVIDENCE_ERROR);
        return 3;
      }
      return 0;
    }
    if (options.command === 'prepare') {
      prepareGateInvocation(options.directory, {
        phase: options.phase,
        repoRoot: options.repoRoot,
        tree: options.tree,
        planPath: options.planPath === undefined ? null : options.planPath,
      });
      return 0;
    }

    const collection = collectGateCoverage({
      invocationDirs: options.invocationDirs,
      repoRoot: options.repoRoot,
      tree: options.tree,
      planPath: options.planPath === undefined ? null : options.planPath,
    });
    if (options.command === 'collect') {
      if (!writeCliText(stdout, `${JSON.stringify({ coveredFiles: collection.coveredFiles })}\n`)) {
        writeCliText(stderr, PARENT_CLI_EVIDENCE_ERROR);
        return 3;
      }
      return 0;
    }

    const plan = options.planPath === undefined ? null : loadExecutionPlan(options.planPath);
    const projectOf = new Map((plan?.dispositions || []).map((row) => [row.file, row.project]));
    const covered = new Set(collection.coveredFiles);
    const missing = requiredPlanFiles(plan)
      .filter((file) => projectOf.get(file) === options.project && !covered.has(file))
      .sort();
    const output = missing.map((file) => `${file}\0`).join('');
    if (!writeCliText(stdout, output)) {
      writeCliText(stderr, PARENT_CLI_EVIDENCE_ERROR);
      return 3;
    }
    return 0;
  } catch {
    writeCliText(stderr, PARENT_CLI_EVIDENCE_ERROR);
    return 3;
  }
}

module.exports = {
  prepareGateInvocation,
  prepareEvidenceRoot,
  startGateInvocation,
  completeGateInvocation,
  completeEmptyGateInvocation,
  collectGateCoverage,
  reconcileGateCoverage,
  collectGateFileAccounting,
  collectGateCacheMissRows,
  isGateEvidenceError,
  runCoverageCli,
};

if (require.main === module) process.exitCode = runCoverageCli(process.argv.slice(2));
