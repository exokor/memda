'use strict';

const core = require('./browser-release-core');
const { defaultDurationStorePath, readBrowserDurationHistory, recordBrowserDurations } = require('./browser-duration-history');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { ChildProcessRegistry, spawnDetachedWithSignalForwarding, PARENT_PROCESS_REGISTRY_ENV } = require('./test-process-launcher');
const { DESCRIPTOR_ENV, decodeDescriptor, isDescendantOf, validateDescriptor } = require('./test-slot-delegation');
const { resolveExclusiveToken, isAdmissionError, ADMISSION_EXIT_CODE, formatAdmissionFailure } = require('./test-slot-broker');
const { registryOwnerState } = require('./test-process-registry');
const { assertSourceLinkBoundary } = require('./source-link-boundary');
const { projectDirs } = require('./lib-repo-layout.js');
// Owner-only modes come from the packages/shared/platform seam, never a raw mode literal
// (platform-seam-lint pattern 6). OWNER_FILE_MODE is the seam's owner-only FILE mode;
// ensurePrivateRootSync is its dir primitive (mkdir -p + owner-only on POSIX, an ACL on win32).
const { OWNER_FILE_MODE, ensurePrivateRootSync } = require('../packages/shared/platform/secure-fs.js');

const ATTEMPT_STATUSES = new Set(['passed', 'failed', 'skipped', 'timedOut', 'interrupted']);
const FAILURE_STATUSES = new Set(['failed', 'timedOut', 'interrupted']);
// The one completion-sidecar FULL-run status that means the release's own per-bin Playwright global
// timeout fired INSIDE the child: the child then ended its run normally (begin/end/exit all seen), so
// whatever cases it did NOT reach are simply absent (unrun) rather than a truncated/aborted run.
const GLOBAL_TIMEOUT_STATUS = 'timedout';
const CONTEXT_FIELDS = ['runId', 'binId', 'sourceTree', 'inventoryDigest', 'testRoot', 'outputFile'];

function sort(values) { return [...values].sort(); }
function isObject(value) { return Boolean(value) && typeof value === 'object' && !Array.isArray(value); }
function sameSet(left, right) {
  return left.length === right.length && new Set(left).size === left.length && left.every((value) => right.includes(value));
}
function safeText(value) { return typeof value === 'string' && value.trim() && !/[\u0000-\u001f\u007f]/.test(value); }

// -----------------------------------------------------------------------------
// Memory-pressure admission.
// The kernel's own pressure level is the admission input of every
// browser bin and is recorded on the bin; it never changes a verdict.
// 1 NORMAL, 2 WARN, 4 CRITICAL (the DISPATCH_MEMORYPRESSURE_* values).
// `readMemoryPressureLevel` is wired in by the CLI entry only; the exported
// `runBrowserRelease` default is unknown (null), so no in-process caller waits.
// Linux: the kernel signal is
// PSI /proc/pressure/memory. `full avg10` at or above systemd-oomd's default
// DefaultMemoryPressureLimit (60%, oomd.conf(5)) is CRITICAL; anything below is
// NORMAL. No published source gives a PSI WARN cutoff, so Linux never reports 2.
// -----------------------------------------------------------------------------
const PRESSURE_SAMPLE_MS = 5000;
const PRESSURE_ADMIT_WAIT_MS = 20 * 60 * 1000;
const PRESSURE_SAMPLES_CAP = 720;
const PRESSURE_LEVELS = Object.freeze([1, 2, 4]);
const PSI_MEMORY_PATH = '/proc/pressure/memory';
const PSI_CRITICAL_FULL_AVG10 = 60;
function parsePsiMemory(text) {
  const match = /^full avg10=(\d+(?:\.\d+)?) /m.exec(String(text));
  if (!match) return null;
  return Number(match[1]) >= PSI_CRITICAL_FULL_AVG10 ? 4 : 1;
}
// One line per process, not one per 5 s sample: an unreadable signal is a host fact.
let unreadablePressureReported = false;
function reportUnreadablePressureOnce(platform, reason) {
  if (unreadablePressureReported) return;
  unreadablePressureReported = true;
  process.stderr.write(`[browser-release] memory pressure unreadable on ${platform}: ${reason} -- admission disabled\n`);
}
function readMemoryPressureLevel({ execFileSync: run = execFileSync, readFileSync: read = fs.readFileSync,
  platform = process.platform, report = reportUnreadablePressureOnce } = {}) {
  let level = null;
  let reason = 'unrecognized value';
  try {
    if (platform === 'darwin') {
      // stdio piped: execFileSync otherwise forwards the child's stderr to ours.
      const text = String(run('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'pipe'] })).trim();
      if (/^\d+$/.test(text) && PRESSURE_LEVELS.includes(Number(text))) level = Number(text);
    } else if (platform === 'linux') {
      level = parsePsiMemory(read(PSI_MEMORY_PATH, 'utf8'));
      if (level === null) reason = `${PSI_MEMORY_PATH} has no "full avg10" field`;
    } else {
      reason = 'no kernel memory-pressure source on this platform';
    }
  } catch (error) { /* expected: an unreadable kernel signal is unknown, never a verdict */ reason = error.message; }
  if (level === null) report(platform, reason);
  return level;
}
function validPressureLevel(value) { return value === null || PRESSURE_LEVELS.includes(value); }
function validBinPressure(pressure) {
  if (pressure === undefined) return true;
  if (!isObject(pressure) || Object.keys(pressure).length !== 5) return false;
  for (const key of ['atStart', 'admitWaitMs', 'admittedUnderPressure', 'samples', 'critical']) if (!Object.hasOwn(pressure, key)) return false;
  return validPressureLevel(pressure.atStart) && typeof pressure.admittedUnderPressure === 'boolean' && typeof pressure.critical === 'boolean'
    && Number.isFinite(pressure.admitWaitMs) && pressure.admitWaitMs >= 0
    && Array.isArray(pressure.samples) && pressure.samples.length <= PRESSURE_SAMPLES_CAP
    && pressure.samples.every((row) => Array.isArray(row) && row.length === 2 && Number.isFinite(row[0]) && row[0] >= 0 && validPressureLevel(row[1]));
}
function pressureSummary(bins) {
  const rows = Array.isArray(bins) ? bins : [];
  const admitted = rows.filter((row) => row?.pressure?.admittedUnderPressure === true).length;
  const critical = rows.filter((row) => row?.pressure?.critical === true).length;
  return `admitted-under-pressure=${admitted} bins-with-critical=${critical}`;
}

function parseCliArguments(args) {
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) throw new Error('browser release arguments must be strings');
  if (!args.length) return {};
  const keys={'--artifact-root':'artifactRoot','--source-link-record':'sourceLinkRecord','--source-link-record-sha':'sourceLinkRecordSha','--memory-pressure-admission':'memoryPressureAdmission'},out={};
  if(args.length%2)throw new Error('browser release arguments require explicit values');
  for(let i=0;i<args.length;i+=2){if(!Object.hasOwn(keys,args[i]))throw new Error('unknown browser release argument');const key=keys[args[i]];if(Object.hasOwn(out,key))throw new Error('duplicate browser release argument');out[key]=args[i+1];}
  for(const key of ['artifactRoot','sourceLinkRecord'])if(Object.hasOwn(out,key)&&(!out[key]||!path.isAbsolute(out[key])))throw new Error('browser release artifact root or source record must be an absolute path');
  if(Boolean(out.sourceLinkRecord)!==Boolean(out.sourceLinkRecordSha)||Object.hasOwn(out,'sourceLinkRecordSha')&&!/^[a-f0-9]{64}$/.test(out.sourceLinkRecordSha))throw new Error('source link record requires a path and SHA256 argument');
  if(Object.hasOwn(out,'memoryPressureAdmission')&&out.memoryPressureAdmission!=='kernel')throw new Error('browser release memory-pressure admission must be "kernel"');
  return out;
}

function validExpectedContext(context, errors) {
  const errorCount = errors.length;
  if (!isObject(context)) {
    errors.push('expected release context is malformed');
    return false;
  }
  for (const field of CONTEXT_FIELDS) {
    if (!safeText(context[field])) errors.push(`expected context ${field} is malformed`);
  }
  if (typeof context.sourceTree !== 'string' || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(context.sourceTree)) errors.push('expected context sourceTree is malformed');
  if (typeof context.inventoryDigest !== 'string' || !/^[a-f0-9]{64}$/i.test(context.inventoryDigest)) errors.push('expected context inventoryDigest is malformed');
  for (const field of ['testRoot', 'outputFile']) {
    if (typeof context[field] !== 'string' || !path.isAbsolute(context[field])) errors.push(`expected context ${field} must be absolute`);
  }
  return errors.length === errorCount;
}

function validateReleaseBin({ report, inventory, completion, processResult, expectedContext } = {}) {
  const receipt = core.validateBrowserExecution(report, inventory, { testRoot: expectedContext?.testRoot });
  const errors = [...receipt.errors];
  const expectedIds = sort((inventory?.cases || []).map((row) => row?.id));
  const expectedSet = new Set(expectedIds);
  let trustedAttempts = false;
  let attempts = [];
  const expectedContextValid = validExpectedContext(expectedContext, errors);
  if (!expectedIds.length || expectedSet.size !== expectedIds.length) errors.push('expected inventory IDs are malformed');

  if (!isObject(completion)) {
    errors.push('release completion sidecar is malformed');
  } else {
    const identity = completion.identity;
    const context = completion.context;
    const matchingIdentity = completion.schema === 1
      && isObject(identity)
      && isObject(context)
      && CONTEXT_FIELDS.every((field) => {
        const actual = field === 'testRoot' || field === 'outputFile' ? context[field] : identity[field];
        return actual === expectedContext?.[field];
      })
      && completion.root === expectedContext?.testRoot;
    if (!matchingIdentity) errors.push('release completion identity or context does not match expected bin');
    if (completion.beginSeen !== true || completion.endSeen !== true || completion.exitSeen !== true) errors.push('release completion lifecycle is incomplete');
    if (completion.fullResultStatus !== 'passed') errors.push('release completion full result is not passed');
    const exactExpectedCaseIds = Array.isArray(completion.expectedCaseIds) && sameSet(completion.expectedCaseIds, expectedIds);
    if (!exactExpectedCaseIds) {
      errors.push('release completion expected case IDs do not exactly match inventory');
    }
    if (!Array.isArray(completion.globalErrors) || completion.globalErrors.length) errors.push('release completion contains global errors');
    if (!Array.isArray(completion.evidenceErrors) || completion.evidenceErrors.length) errors.push('release completion contains evidence errors');
    if (completion.writeError !== undefined && completion.writeError !== null) errors.push('release completion contains write error');
    if (!Array.isArray(completion.attempts)) {
      errors.push('release completion attempts are malformed');
    } else {
      const seen = new Set();
      for (const attempt of completion.attempts) {
        if (!isObject(attempt) || typeof attempt.id !== 'string' || !expectedSet.has(attempt.id)
          || !ATTEMPT_STATUSES.has(attempt.status) || !Number.isInteger(attempt.retry) || attempt.retry < 0) {
          errors.push('release completion contains malformed or unknown attempt');
          continue;
        }
        const key = `${attempt.id}\t${attempt.retry}`;
        if (seen.has(key)) {
          errors.push(`release completion contains duplicate attempt: ${attempt.id} retry ${attempt.retry}`);
        }
        seen.add(key);
      }
      if (!completion.attempts.length) errors.push('release completion has no observed attempts');
      if (matchingIdentity && expectedContextValid && exactExpectedCaseIds) {
        attempts = completion.attempts.filter((attempt) => isObject(attempt)
          && typeof attempt.id === 'string' && expectedSet.has(attempt.id)
          && ATTEMPT_STATUSES.has(attempt.status) && Number.isInteger(attempt.retry) && attempt.retry >= 0);
      }
      trustedAttempts = matchingIdentity && expectedContextValid && exactExpectedCaseIds;
    }
  }

  if (!isObject(processResult) || processResult.error !== null || processResult.signal !== null || processResult.code !== 0) {
    errors.push('child process did not close cleanly');
  }

  const categories = {
    passed: new Set(receipt.passed),
    failed: new Set(receipt.failed),
    unrun: new Set(receipt.unrun),
    unverified: new Set(receipt.unverified),
  };
  if (trustedAttempts) {
    const attemptsById = new Map();
    for (const attempt of attempts) {
      if (!attemptsById.has(attempt.id)) attemptsById.set(attempt.id, []);
      attemptsById.get(attempt.id).push(attempt);
    }
    for (const id of expectedIds) {
      const observed = attemptsById.get(id);
      if (!observed?.length) {
        errors.push(`release completion is missing observed attempt: ${id}`);
        continue;
      }
      const classifyUnverified = () => {
        if (categories.failed.has(id)) return;
        categories.passed.delete(id); categories.unrun.delete(id); categories.unverified.add(id);
      };
      if (observed.some((attempt) => FAILURE_STATUSES.has(attempt.status))) {
        categories.passed.delete(id); categories.unrun.delete(id); categories.unverified.delete(id); categories.failed.add(id);
        continue;
      }
      if (observed.length !== 1) {
        errors.push(`release completion has extra attempts: ${id}`);
        classifyUnverified();
        continue;
      }
      const attempt = observed[0];
      if (attempt.status !== 'passed' || attempt.retry !== 0) {
        if (attempt.retry !== 0) errors.push(`release completion retry is blocking: ${id}`);
        classifyUnverified();
      } else if (categories.unrun.has(id)) {
        classifyUnverified();
      }
    }
  }
  if (errors.length) {
    for (const id of categories.passed) categories.unverified.add(id);
    categories.passed.clear();
  }
  const terminal = new Set();
  for (const [name, values] of Object.entries(categories)) {
    for (const id of values) {
      if (!expectedSet.has(id) || terminal.has(id)) errors.push(`release receipt terminal classification is invalid: ${name} ${id}`);
      terminal.add(id);
    }
  }
  for (const id of expectedIds) if (!terminal.has(id)) categories.unrun.add(id);
  const finalErrors = sort([...new Set(errors)]);
  return {
    ok: !finalErrors.length && !categories.failed.size && !categories.unrun.size && !categories.unverified.size,
    passed: sort(categories.passed),
    failed: sort(categories.failed),
    unrun: sort(categories.unrun),
    unverified: sort(categories.unverified),
    errors: finalErrors,
  };
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
function scrubGitEnv(env = process.env) {
  const clean = { ...env };
  for (const key of Object.keys(clean)) if (key === 'GIT_DIR' || key === 'GIT_WORK_TREE' || key === 'GIT_INDEX_FILE'
    || key === 'GIT_COMMON_DIR' || key === 'GIT_OBJECT_DIRECTORY' || key === 'GIT_ALTERNATE_OBJECT_DIRECTORIES'
    || key === 'GIT_PREFIX' || key.startsWith('GIT_CONFIG_') || key.startsWith('AGENTSGIT_')) delete clean[key];
  return clean;
}
function git(root, args, env) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

// -----------------------------------------------------------------------------
// Git-mode source inspection: authenticated HEAD/tree/bytes for a release source.
// Moved here from the retired pre-push controller, whose only remaining
// caller was the pre-push gate itself. tools/release-artifact-production.js
// re-exports `inspect`.
// -----------------------------------------------------------------------------
const MODULE_PATHS=Object.freeze(['node_modules','packages/ctm/node_modules','packages/agent/node_modules','packages/shared/node_modules']);
function digest(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
function cleanEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  return env;
}
function rawGit(root, args, missing = false) {
  // `ls-tree -r -z` of the whole repo passed Node's 1 MiB default in 0.10.2 (ENOBUFS).
  const result = spawnSync('git', ['-C', root, ...args], { env: cleanEnv(), encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (result.error || result.status !== 0) { if (missing) return null; throw new Error(`git ${args[0]} failed: ${result.error?.message || result.stderr}`); }
  return result.stdout.trim();
}
function generatedLinks(root,target,{linkRecord,linkRecordSha}={}) {
  if(!linkRecord&&!linkRecordSha)return new Set();
  if(!linkRecord||!/^[a-f0-9]{64}$/.test(linkRecordSha||''))throw new Error('dependency link record requires path and SHA256');
  const stat=fs.lstatSync(linkRecord),parent=fs.lstatSync(path.dirname(linkRecord));
  if(!stat.isFile()||stat.isSymbolicLink()||(stat.mode&0o777)!==0o600||!parent.isDirectory()||parent.isSymbolicLink()||(parent.mode&0o777)!==0o700
      ||fs.realpathSync(linkRecord)!==linkRecord||(typeof process.getuid==='function'&&(stat.uid!==process.getuid()||parent.uid!==process.getuid())))throw new Error('dependency link record is not private/canonical/owned');
  if(digest(linkRecord)!==linkRecordSha)throw new Error('dependency link record content drift');
  const record=JSON.parse(fs.readFileSync(linkRecord,'utf8'));
  if(record.schema!==1||record.targetOid!==target||record.targetRoot!==fs.realpathSync(root)||!Array.isArray(record.links)||record.links.length>4
      ||registryOwnerState(record.controller)!=='LIVE'||!isDescendantOf(process.pid,record.controller.ownerPid))throw new Error('dependency link record target/controller mismatch');
  const permitted=new Set();
  for(const link of record.links){
    if(!link||!MODULE_PATHS.includes(link.path)||!MODULE_PATHS.includes(link.originPath)||permitted.has(link.path)||typeof link.originRoot!=='string'||!path.isAbsolute(link.originRoot)
        ||fs.realpathSync(link.originRoot)!==link.originRoot||typeof link.target!=='string'||!path.isAbsolute(link.target)||fs.realpathSync(link.target)!==link.target)throw new Error('invalid exact generated dependency link');
    if(rawGit(root,['ls-tree',target,'--',link.path]))throw new Error('generated dependency link masks tracked source');
    const common=repo=>fs.realpathSync(rawGit(repo,['rev-parse','--path-format=absolute','--git-common-dir']));
    if(common(root)!==common(link.originRoot)||path.join(link.originRoot,link.originPath)!==link.target||!fs.lstatSync(link.target).isDirectory()
        ||!rawGit(link.originRoot,['-c','core.excludesFile=/dev/null','check-ignore','--no-index',link.originPath],true))throw new Error('dependency link origin installation is not ignored in the same repository');
    const destination=path.join(root,link.path);
    if(!fs.lstatSync(destination).isSymbolicLink()||fs.readlinkSync(destination)!==link.target||fs.realpathSync(destination)!==link.target)throw new Error('generated dependency link type/target drift');
    permitted.add(link.path);
  }
  return permitted;
}
function inspect(root, target, options = {}) {
  const head = rawGit(root, ['rev-parse', 'HEAD']);
  const tree = rawGit(root, ['rev-parse', 'HEAD^{tree}']);
  const links=generatedLinks(root,target,options);
  const status=rawGit(root,['status','--porcelain','-z','--untracked-files=all']).split('\0').filter(Boolean);
  if(head!==target||status.some(entry=>entry.slice(0,3)!=='?? '||!links.has(entry.slice(3))))throw new Error('release source identity/cleanliness drift');
  const entries = rawGit(root, ['ls-tree', '-r', '-z', target]).split('\0').filter(Boolean);
  // HEAD/tree alone cannot detect edits hidden by assume-unchanged/skip-worktree.
  const bytes = entries.map(entry => {
    const separator=entry.indexOf('\t');const metadata=entry.slice(0,separator),file=entry.slice(separator+1); const [mode,type,expected]=metadata.split(' ');
    const full=path.join(root,file),stat=fs.lstatSync(full);
    if(type!=='blob'||!['100644','100755','120000'].includes(mode))throw new Error(`unsupported release source Git entry: ${file} (${mode} ${type})`);
    if((mode==='120000')!==stat.isSymbolicLink() || (mode!=='120000'&&(!stat.isFile()||(!!(stat.mode&0o111))!==(mode==='100755'))))throw new Error(`release source entry mode/type differs from target: ${file}`);
    if(mode==='120000')assertSourceLinkBoundary(root,file);
    const content=stat.isSymbolicLink()?Buffer.from(fs.readlinkSync(full)):fs.readFileSync(full);
    const actual=crypto.createHash(target.length===64?'sha256':'sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
    if(actual!==expected)throw new Error(`release source tracked bytes differ from target: ${file}`);
    return [file,expected];
  });
  return JSON.stringify({ head, tree, bytes });
}
// The Playwright manifest this release run binds its CLI to. The render specs `require('@playwright/test')`,
// so THAT package is the runtime a collection verdict describes; its own `cli.js` is the CLI the specs
// expect. Resolving the bare `playwright` package first picked the root devDependency's copy instead, and
// when the two installs disagreed by a version the CLI rejected every spec at collection time
// ("two different versions of @playwright/test"; 299 errors, 0 suites). `playwright` remains the fallback
// for a tree that installs only it. Literal specifiers only: a computed require.resolve site is an
// undeclared dynamic site (tools/dynamic-require-lint.js).
function resolvePlaywrightMetadataPath(projectRoot) {
  const options = { paths: [projectRoot] };
  try {
    return require.resolve('@playwright/test/package.json', options);
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
  }
  return require.resolve('playwright/package.json', options);
}
function inspectReleaseSource({ repoRoot = process.cwd(), projectRoot, env = process.env, sourceLinkRecord, sourceLinkRecordSha } = {}) {
  const requested = fs.realpathSync(repoRoot);
  const gitEnv = scrubGitEnv(env);
  const root = fs.realpathSync(git(requested, ['rev-parse', '--show-toplevel'], gitEnv));
  const headOid = git(root, ['rev-parse', 'HEAD'], gitEnv);
  if(sourceLinkRecord||sourceLinkRecordSha)inspect(root,headOid,{linkRecord:sourceLinkRecord,linkRecordSha:sourceLinkRecordSha});
  else if (git(root, ['status', '--porcelain=v1'], gitEnv)) throw new Error('browser release requires a clean source worktree');
  const sourceTree = git(root, ['rev-parse', 'HEAD^{tree}'], gitEnv);
  // The CTM package directory comes from the layout table (./lib-repo-layout.js): the oss export
  // carries it at `packages/ctm`, so a bare directory-name segment is true in one tree only.
  const ctmDir = projectDirs(root).ctm;
  if (!ctmDir) throw new Error(`browser release: no CTM package directory under ${root} (tools/lib-repo-layout.js)`);
  const actualProject = fs.realpathSync(projectRoot || path.join(root, ctmDir));
  if (!isInside(root, actualProject)) throw new Error('browser release project must be inside its repository');
  const testRoot = fs.realpathSync(path.join(actualProject, 'tests', 'rendering'));
  const config = path.join(testRoot, 'playwright.config.js');
  const metadataPath = resolvePlaywrightMetadataPath(actualProject);
  const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
  const binary = typeof metadata.bin === 'string' ? metadata.bin : metadata.bin?.playwright;
  if (typeof binary !== 'string') throw new Error('installed Playwright has no declared CLI');
  const packageDir = path.dirname(metadataPath);
  const cli = path.resolve(packageDir, binary);
  if (!cli.startsWith(`${packageDir}${path.sep}`) || !fs.statSync(cli).isFile()) throw new Error('installed Playwright CLI is invalid');
  return { repoRoot: root, projectRoot: actualProject, testRoot, headOid, sourceTree, cli, config,
    cliHash: sha256File(cli), configHash: sha256File(config), packageJsonHash: sha256File(metadataPath), playwrightVersion: metadata.version, node: process.execPath, nodeVersion: process.version,
    ...(sourceLinkRecord?{sourceLinkRecord,sourceLinkRecordSha}:{}) };
}
function sameIdentity(left, right) {
  return left && right && left.repoRoot === right.repoRoot && left.projectRoot === right.projectRoot
    && left.testRoot === right.testRoot && left.headOid === right.headOid && left.sourceTree === right.sourceTree
    && left.cli === right.cli && left.cliHash === right.cliHash && left.configHash === right.configHash
    && left.packageJsonHash === right.packageJsonHash && left.playwrightVersion === right.playwrightVersion && left.node === right.node && left.nodeVersion === right.nodeVersion
    && left.sourceLinkRecord === right.sourceLinkRecord && left.sourceLinkRecordSha === right.sourceLinkRecordSha;
}
// ---------------------------------------------------------------------------
// A cooperative yield must be resumable, not a dead end.
//
// The release manifest IS the checkpoint: the existing release manifest and
// 36-bin plan are reused, with no parallel bookkeeping format.
// Re-invoking the CLI with the SAME --artifact-root resumes THAT pinned run:
// every bin recorded `completed: true` is carried over verbatim and every other
// bin re-runs. The bound inputs are read straight out of the manifest:
//
//   * the pinned run .......... manifest.runId (option at test-browser-release.js:608, minted at :612)
//   * source + toolchain ...... manifest.source (:570 `initial`, written at :612; compared by
//                               sameIdentity at :354 -- headOid, sourceTree, testRoot, projectRoot,
//                               cli/cliHash/configHash/packageJsonHash, playwrightVersion, node, nodeVersion)
//   * the pack weights ........ manifest.binWeights (:647)
//   * the planned inventory ... manifest.inventoryDigest / inventoryCount / binsPlanned (:648)
//   * the bin plan ............ manifest.bins[].{files,caseIds,weightMs} (:649-657)
//
// A checkpoint whose source, run id, weights, inventory or bin membership does
// not match the current inputs is DISCARDED (set aside on disk, never mixed).
const CHECKPOINT_VERSION = 1;
const INTERRUPT_SIGNALS = Object.freeze(['SIGINT', 'SIGTERM', 'SIGHUP']);

function lexicalCompare(left, right) { return left < right ? -1 : left > right ? 1 : 0; }
function sameBinWeights(left, right) {
  const normalize = (value) => value === null || value === undefined ? null
    : { medianCaseMs: value.medianCaseMs, files: Object.fromEntries(Object.entries(value.files || {}).sort(([a], [b]) => lexicalCompare(a, b))) };
  return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right));
}
function samePlannedBins(checkpointBins, bins) {
  if (!Array.isArray(checkpointBins) || checkpointBins.length !== bins.length) return false;
  return bins.every((bin, index) => {
    const record = checkpointBins[index];
    return isObject(record) && record.binId === `bin-${index}`
      && Array.isArray(record.files) && sameSet(record.files, bin.files)
      && Array.isArray(record.caseIds) && sameSet(record.caseIds, bin.caseIds)
      && record.weightMs === (bin.weightMs ?? 0);
  });
}
// The ONE resume decision. Pure over the stored manifest and the freshly-inspected
// inputs, so a fixture drives it with no broker and no browser. `ok:false` carries the reason the
// checkpoint is discarded, never a partial mix.
function planCheckpointResume(checkpoint, { initial, runId } = {}) {
  if (!isObject(checkpoint) || checkpoint.schema !== 1 || checkpoint.checkpointVersion !== CHECKPOINT_VERSION) return { ok: false, reason: 'not a resumable release manifest' };
  if (!safeText(checkpoint.runId)) return { ok: false, reason: 'checkpoint has no pinned run id' };
  if (runId !== undefined && runId !== null && runId !== checkpoint.runId) return { ok: false, reason: 'checkpoint belongs to a different run id' };
  if (!validTimestamp(checkpoint.startedAtMs)) return { ok: false, reason: 'checkpoint has no run window' };
  if (!isObject(checkpoint.source) || !sameIdentity(checkpoint.source, initial)) return { ok: false, reason: 'checkpoint source identity, toolchain or test root differs' };
  if (!isObject(checkpoint.artifacts) || !isObject(checkpoint.artifactHashes) || typeof checkpoint.artifacts.inventory !== 'string') return { ok: false, reason: 'checkpoint discovery artifacts are missing' };
  let inventoryReport;
  try {
    const resolvedRoot = fs.realpathSync(checkpoint.artifactRoot);
    const resolvedInventory = fs.realpathSync(checkpoint.artifacts.inventory);
    if (!path.isAbsolute(checkpoint.artifacts.inventory) || !isInside(resolvedRoot, resolvedInventory)) return { ok: false, reason: 'checkpoint inventory artifact is outside its root' };
    if (crypto.createHash('sha256').update(fs.readFileSync(resolvedInventory)).digest('hex') !== checkpoint.artifactHashes.inventory) return { ok: false, reason: 'checkpoint inventory artifact hash drifted' };
    inventoryReport = JSON.parse(fs.readFileSync(resolvedInventory, 'utf8'));
  } catch { return { ok: false, reason: 'checkpoint inventory artifact is unreadable' }; }
  let inventory;
  try { inventory = core.parseBrowserInventory(inventoryReport, { testRoot: initial.testRoot }); }
  catch { return { ok: false, reason: 'checkpoint inventory is invalid' }; }
  const digest = core.inventoryDigest(inventory);
  if (digest !== checkpoint.inventoryDigest || inventory.cases.length !== checkpoint.inventoryCount) return { ok: false, reason: 'checkpoint inventory does not match its recorded digest' };
  const weights = checkpoint.binWeights === null || checkpoint.binWeights === undefined ? null : checkpoint.binWeights;
  let bins;
  try { bins = core.buildWholeFileBins(inventory, { weights }); }
  catch { return { ok: false, reason: 'checkpoint bin weights cannot rebuild its plan' }; }
  if (!Number.isInteger(checkpoint.binsPlanned) || checkpoint.binsPlanned !== bins.length || !samePlannedBins(checkpoint.bins, bins)) return { ok: false, reason: 'checkpoint bin plan does not match this inventory' };
  if (!core.verifyWholeFileBins(inventory, bins).ok) return { ok: false, reason: 'checkpoint bin plan is not a valid partition' };
  return { ok: true, checkpoint, inventory, digest, weights, bins };
}
// tools/with-test-slots.js#runBackgroundCheckIn stops its own child with SIGTERM on a
// cooperative yield. A BACKGROUND holder (CTM_TEST_SLOT_BACKGROUND=1) SIGTERMed on that
// signal IS that yield; any other signal, or a foreground run, is an operator interruption.
function interruptionKind(signal, env) {
  return signal === 'SIGTERM' && env?.CTM_TEST_SLOT_BACKGROUND === '1' ? 'cooperative-yield' : 'operator-interruption';
}
// The four outcomes the nightly must be able to tell apart -- cooperative yield, source
// change, operator interruption and test failure -- plus the two states of a run that is simply not
// finished (or never started) yet. A genuine red stays a red: only a COMPLETE run can be a
// test-failure, and an incomplete run is never laundered into one.
function releaseOutcome({ manifest, interruption, sourceChanged }) {
  if (interruption) return interruption.kind;
  if (sourceChanged) return 'source-change';
  const result = manifest.result || {};
  if (!manifest.complete) return (manifest.errors || []).length ? 'release-error' : 'incomplete';
  return (result.failed || []).length || (result.unverified || []).length ? 'test-failure' : 'complete-pass';
}

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }
function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function validOid(value) { return typeof value === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(value); }
function cleanProcess(result) { return isObject(result) && result.error === null && result.signal === null && result.code === 0; }
// A bin is ACCOUNTED FOR once its own execution child reached its END -- not once it exited 0. The
// execution child is the real Playwright CLI, which exits 1 when any case fails, so a bin holding a genuine
// red closes non-zero even though it ran to completion; gating `completed` on `code === 0` therefore left
// every red-containing run unable to converge (the bin re-ran from scratch on every attempt). The
// discriminator is the completion sidecar's own lifecycle -- begin/end/exit all seen, for THIS
// run/bin/source/inventory, with every case of the bin observed terminal -- never the exit code. A non-zero
// exit that is a non-test abort (a signal, a spawn error, a truncated sidecar, a case the child never ran)
// still leaves the bin unaccounted-for, so it is re-run rather than counted as accounted-for. This decides
// only WHEN a bin is accounted for; it never changes what the bin scored.
function releaseBinReachedEnd(completion, expectedContext, expectedIds) {
  if (!isObject(completion)) return false;
  const identity = completion.identity;
  const context = completion.context;
  if (completion.schema !== 1 || !isObject(identity) || !isObject(context)) return false;
  const matchesContext = CONTEXT_FIELDS.every((field) => {
    const actual = field === 'testRoot' || field === 'outputFile' ? context[field] : identity[field];
    return actual === expectedContext?.[field];
  }) && completion.root === expectedContext?.testRoot;
  if (!matchesContext) return false;
  if (completion.beginSeen !== true || completion.endSeen !== true || completion.exitSeen !== true) return false;
  if (!Array.isArray(expectedIds) || !expectedIds.length || !Array.isArray(completion.expectedCaseIds)
    || !sameSet(completion.expectedCaseIds, expectedIds) || !Array.isArray(completion.attempts)) return false;
  const observed = new Set();
  for (const attempt of completion.attempts) {
    if (isObject(attempt) && typeof attempt.id === 'string' && ATTEMPT_STATUSES.has(attempt.status)) observed.add(attempt.id);
  }
  // TERMINAL, fork 1: the child ran every case of the bin, so the bin is done -- its exit code is
  // deliberately not consulted (a genuine red closes non-zero yet the bin has ended).
  if (expectedIds.every((id) => observed.has(id))) return true;
  // TERMINAL, fork 2: the child's own Playwright run ended in the GLOBAL TIMEOUT the release
  // itself configured for this bin. The child reached its end and closed normally -- begin/end/exit all
  // seen above -- and Playwright's global timeout stopped it mid-run, so the cases it did not reach are
  // simply unobserved. Those unreached cases are FULLY accounted for downstream: the caller's
  // `validateReleaseBin` classifies every expected id it did not see as `unrun`, so the run keeps
  // `ok: false` and the missing cases surface. Refusing to bank such a bin buys nothing but a release
  // that restarts at the same bin on every attempt (the same bin times out, under the same load, in the
  // same place), so it never converges. Requiring `observed.size > 0` keeps an empty/first-run sidecar
  // out. Every OTHER status -- a cooperative yield ('' with endSeen/exitSeen false, already refused
  // above), 'interrupted', 'failed' -- still refuses when the cases are incomplete, because only
  // Playwright's own global timeout is terminal.
  return completion.fullResultStatus === GLOBAL_TIMEOUT_STATUS && observed.size > 0;
}
function validTimestamp(value) { return Number.isSafeInteger(value) && value >= 0; }
function validTimeWindow(value) {
  return isObject(value) && validTimestamp(value.startedAtMs) && validTimestamp(value.finishedAtMs)
    && value.startedAtMs <= value.finishedAtMs;
}
function timeWindowContains(outer, inner) {
  return validTimeWindow(outer) && validTimeWindow(inner)
    && outer.startedAtMs <= inner.startedAtMs && inner.finishedAtMs <= outer.finishedAtMs;
}

// The stored plan is only as trustworthy as the weights it was
// packed with, so verification rebuilds the bins from the stored inventory WITH
// the recorded weights and refuses any bin record whose membership, weight or
// global timeout differs from that rebuild. A manifest with no weights (every
// manifest written before duration weights existed, and every run without history) keeps the case-count plan.
function validStoredBinWeights(value) {
  if (!isObject(value) || !isObject(value.files) || !safeText(value.source)) return false;
  if (!Number.isFinite(value.medianCaseMs) || value.medianCaseMs <= 0) return false;
  return Object.entries(value.files).every(([file, ms]) => Boolean(file) && Number.isFinite(ms) && ms > 0);
}
function verifyStoredBinPlan(inventory, manifest) {
  const errors = [];
  const declared = manifest?.binWeights ?? null;
  const weights = declared !== null && validStoredBinWeights(declared) ? declared : null;
  if (declared !== null && weights === null) errors.push('stored bin weights are invalid');
  let bins = [];
  try { bins = core.buildWholeFileBins(inventory, { weights }); } catch (error) {
    // REPORT: an unrebuildable plan is a failed verification, never a thrown one.
    errors.push(`stored bin inventory is invalid: ${error.message}`);
    return { bins, errors: sort([...new Set(errors)]) };
  }
  if (manifest?.inventoryDigest !== core.inventoryDigest(inventory) || manifest?.inventoryCount !== inventory.cases.length
    || manifest?.binsPlanned !== bins.length || !Array.isArray(manifest?.bins) || !core.verifyWholeFileBins(inventory, manifest.bins).ok) errors.push('stored bin inventory is invalid');
  for (let index = 0; index < bins.length; index += 1) {
    const record = manifest?.bins?.[index];
    if (!isObject(record)) continue;
    const expectedWeightMs = bins[index].weightMs ?? 0;
    if (weights !== null && (!Number.isFinite(record.weightMs) || !Number.isFinite(record.globalTimeoutMs))) { errors.push('stored bin weight or global timeout is missing'); continue; }
    if (record.weightMs !== undefined || record.globalTimeoutMs !== undefined) {
      if (record.weightMs !== expectedWeightMs || record.globalTimeoutMs !== core.binGlobalTimeoutMs(expectedWeightMs)) errors.push('stored bin weight or global timeout is invalid');
    }
  }
  return { bins, errors: sort([...new Set(errors)]) };
}

// Rechecks stored operator evidence with the same inventory/bin/receipt validators
// used while producing it. This verifies stored bytes and bindings, not provenance.
function validateStoredBrowserRelease(options = {}) {
  const { manifestPath, expectedHeadOid, expectedSourceTree, expectedManifestSha256, expectedRunWindow } = options;
  const errors = [];
  const strictWindow = Object.hasOwn(options, 'expectedRunWindow');
  if (!validOid(expectedHeadOid) || !validOid(expectedSourceTree)) return { ok: false, errors: ['expected source identities are malformed'] };
  if (strictWindow && !validTimeWindow(expectedRunWindow)) return { ok: false, errors: ['expected run window is malformed'] };
  let manifest;
  try {
    const bytes = fs.readFileSync(manifestPath);
    if (expectedManifestSha256 !== undefined && (!/^[a-f0-9]{64}$/i.test(expectedManifestSha256) || crypto.createHash('sha256').update(bytes).digest('hex') !== expectedManifestSha256)) throw new Error('hash');
    manifest = JSON.parse(bytes.toString('utf8'));
  } catch { return { ok: false, errors: ['stored manifest is unreadable'] }; }
  if (!isObject(manifest)) return { ok: false, errors: ['stored manifest is malformed'] };
  if (manifest.schema !== 1 || !safeText(manifest.runId) || !isObject(manifest.source)
    || manifest.source.headOid !== expectedHeadOid || manifest.source.sourceTree !== expectedSourceTree
    || !safeText(manifest.source.testRoot) || !path.isAbsolute(manifest.source.testRoot)
    || !safeText(manifest.source.projectRoot) || !path.isAbsolute(manifest.source.projectRoot)) return { ok: false, errors: ['stored manifest identity is invalid'] };
  if (strictWindow && (!validTimeWindow(manifest) || !timeWindowContains(expectedRunWindow, manifest))) errors.push('stored manifest time window is invalid');
  if (!Array.isArray(manifest.errors) || manifest.errors.length) errors.push('stored manifest errors are invalid');
  let artifactRoot;
  try {
    artifactRoot = fs.realpathSync(manifest.artifactRoot);
    if (!path.isAbsolute(manifest.artifactRoot) || !isInside(artifactRoot, fs.realpathSync(manifestPath))) errors.push('stored manifest is outside artifact root');
  } catch { errors.push('stored artifact root is unavailable'); }
  const readArtifact = (artifacts, hashes, name) => {
    try {
      if (!isObject(artifacts) || !isObject(hashes) || typeof artifacts[name] !== 'string' || typeof hashes[name] !== 'string' || !/^[a-f0-9]{64}$/i.test(hashes[name])) throw new Error('metadata');
      const resolved = fs.realpathSync(artifacts[name]);
      if (!artifactRoot || !isInside(artifactRoot, resolved)) throw new Error('escape');
      const bytes = fs.readFileSync(resolved);
      if (crypto.createHash('sha256').update(bytes).digest('hex') !== hashes[name]) throw new Error('hash');
      return JSON.parse(bytes.toString('utf8'));
    } catch { errors.push(`stored artifact ${name} is invalid`); return null; }
  };
  const verifyArtifacts = (artifacts, hashes) => {
    if (!isObject(artifacts) || !isObject(hashes) || !Object.keys(artifacts).length) { errors.push('stored artifact metadata is invalid'); return; }
    for (const [name, file] of Object.entries(artifacts)) {
      try {
        if (typeof file !== 'string' || typeof hashes[name] !== 'string' || !/^[a-f0-9]{64}$/i.test(hashes[name])) throw new Error('metadata');
        const resolved = fs.realpathSync(file);
        if (!artifactRoot || !isInside(artifactRoot, resolved) || crypto.createHash('sha256').update(fs.readFileSync(resolved)).digest('hex') !== hashes[name]) throw new Error('bytes');
      } catch { errors.push(`stored artifact ${name} is invalid`); }
    }
  };
  const requireKeys = (object, keys, label) => {
    if (!isObject(object) || !keys.every((key) => Object.hasOwn(object, key))) errors.push(`stored ${label} metadata is invalid`);
  };
  requireKeys(manifest.artifacts, ['inventory', 'inventoryStdout', 'inventoryStderr'], 'top artifact');
  verifyArtifacts(manifest.artifacts, manifest.artifactHashes);
  const inventoryReport = readArtifact(manifest.artifacts, manifest.artifactHashes, 'inventory');
  let inventory;
  try { inventory = core.parseBrowserInventory(inventoryReport, { testRoot: manifest.source?.testRoot }); } catch { errors.push('stored inventory is invalid'); }
  if (!inventory) return { ok: false, errors: sort([...new Set(errors)]) };
  const digest = core.inventoryDigest(inventory);
  const plan = verifyStoredBinPlan(inventory, manifest);
  errors.push(...plan.errors);
  const bins = plan.bins;
  const stages = Array.isArray(manifest.stages) ? manifest.stages : [];
  if (!Array.isArray(manifest.stages)) errors.push('stored stages are invalid');
  const requireStage = (phase, outputFile, processResult) => {
    const matches = stages.filter((stage) => stage?.phase === phase && stage?.outputFile === outputFile);
    if (matches.length !== 1 || !cleanProcess(matches[0]?.processResult)
      || matches[0]?.runtimeBindings?.CTM_RENDER_SERVER_ROOT !== manifest.source.projectRoot
      || (processResult && JSON.stringify(matches[0].processResult) !== JSON.stringify(processResult))) errors.push(`stored stage ${phase} is invalid`);
  };
  requireStage('browser-release-discovery', manifest.artifacts?.inventory);
  const allPassed = [];
  for (let index = 0; index < bins.length; index += 1) {
    const bin = bins[index]; const record = manifest.bins?.[index];
    if (!isObject(record) || !Array.isArray(record.files) || !Array.isArray(record.caseIds)
      || record.binId !== `bin-${index}` || !sameSet(record.files, bin.files) || !sameSet(record.caseIds, bin.caseIds)) { errors.push('stored bin metadata is invalid'); continue; }
    if (!validBinPressure(record.pressure)) errors.push('stored bin pressure is invalid');
    verifyArtifacts(record.artifacts, record.artifactHashes);
    const binInventory = expectedBinInventory(inventory, bin);
    requireKeys(record.artifacts, ['rediscovery', 'json', 'sidecar', 'browser-release-rediscoveryStdout', 'browser-release-rediscoveryStderr', 'browser-release-executionStdout', 'browser-release-executionStderr'], 'bin artifact');
    const rediscovery = readArtifact(record.artifacts, record.artifactHashes, 'rediscovery');
    const report = readArtifact(record.artifacts, record.artifactHashes, 'json');
    const completion = readArtifact(record.artifacts, record.artifactHashes, 'sidecar');
    try { if (core.inventoryDigest(core.parseBrowserInventory(rediscovery, { testRoot: inventory.testRoot })) !== core.inventoryDigest(binInventory)) errors.push('stored bin rediscovery differs'); } catch { errors.push('stored bin rediscovery is invalid'); }
    const context = { runId: manifest.runId, binId: record.binId, sourceTree: expectedSourceTree, inventoryDigest: digest, testRoot: inventory.testRoot, outputFile: record.artifacts?.sidecar };
    const receipt = validateReleaseBin({ report, inventory: binInventory, completion, processResult: record.processResult, expectedContext: context });
    requireStage('browser-release-rediscovery', record.artifacts?.rediscovery);
    requireStage('browser-release-execution', record.artifacts?.json, record.processResult);
    const saved = record.receipt;
    if (!receipt.ok || !isObject(saved) || !['passed', 'failed', 'unrun', 'unverified', 'errors'].every((key) => Array.isArray(saved[key])) || saved.ok !== receipt.ok
      || !sameSet(saved.passed, receipt.passed) || !sameSet(saved.failed, receipt.failed)
      || !sameSet(saved.unrun, receipt.unrun) || !sameSet(saved.unverified, receipt.unverified)
      || !sameSet(saved.errors, receipt.errors) || !cleanProcess(record.processResult)) errors.push('stored bin receipt is invalid');
    allPassed.push(...receipt.passed);
  }
  if (stages.length !== 1 + (2 * bins.length)) errors.push('stored stage count is invalid');
  for (const stage of stages) {
    if (!cleanProcess(stage?.processResult)) errors.push('stored stage process is invalid');
    if (strictWindow && (!validTimeWindow(stage) || !timeWindowContains(manifest, stage) || !timeWindowContains(expectedRunWindow, stage))) errors.push('stored stage time window is invalid');
  }
  const expectedIds = sort(inventory.cases.map((row) => row.id));
  if (!isObject(manifest.result) || !['passed', 'failed', 'unrun', 'unverified'].every((key) => Array.isArray(manifest.result[key]))
    || !sameSet(allPassed, expectedIds) || !sameSet(manifest.result.passed, expectedIds)
    || manifest.result.failed.length || manifest.result.unrun.length || manifest.result.unverified.length) errors.push('stored terminal union is invalid');
  return { ok: !errors.length, errors: sort([...new Set(errors)]) };
}
function canonicalExistingParent(candidate) {
  let current = path.resolve(candidate);
  while (!fs.existsSync(current)) current = path.dirname(current);
  return fs.realpathSync(current);
}
function privateFile(dir, name) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, '', { mode: OWNER_FILE_MODE, flag: 'wx' });
  return file;
}
function safeReceipt(inventory, message) {
  return { ok: false, passed: [], failed: [], unrun: sort((inventory?.cases || []).map((row) => row.id)), unverified: [], errors: [message] };
}
function expectedBinInventory(inventory, bin) {
  const ids = new Set(bin.caseIds);
  return { testRoot: inventory.testRoot, cases: inventory.cases.filter((row) => ids.has(row.id)) };
}
function releaseArgs(identity, files, { list = false, reporter } = {}) {
  const fileArgs = files.map((file) => core.escapePlaywrightFileRegex(path.join(identity.testRoot, file)));
  const args = ['--require', path.join(identity.projectRoot, 'tests', 'rendering', 'helpers', 'release-run-preload.js'), identity.cli,
    'test', '--project=full', '--config', identity.config, '--retries=0', '--reporter', reporter || 'json', ...fileArgs];
  if (list) args.push('--list', '--pass-with-no-tests');
  return args;
}
function requireReservation(env, repoRoot, validate = validateDescriptor) {
  const descriptor = decodeDescriptor(env[DESCRIPTOR_ENV]);
  if (!descriptor) throw new Error('browser release requires an inherited slot reservation');
  if (descriptor.exclusive?.name !== resolveExclusiveToken('browser', repoRoot)) throw new Error('browser release requires an inherited browser-exclusive reservation');
  return validate(descriptor);
}

// Only the CLI entry owns the operator's on-host duration store. Every
// other caller — a fixture, an integration test, any in-process harness — reads and
// records NOTHING unless it names a store, because a default here would make a
// fixture run read the operator's real history and append its own fixture totals to
// it. `null` therefore means "no history": today's case-count packing, no recording.
// A store that is named must be an absolute path, refused before any child is
// spawned rather than silently disabling the weights for the night.
function resolveDurationStore(options, env, { cli = false } = {}) {
  const requested = options.durationStore ?? env.CTM_BROWSER_DURATION_STORE ?? (cli ? defaultDurationStorePath() : null);
  if (requested === null || requested === undefined) return null;
  if (typeof requested !== 'string' || !path.isAbsolute(requested)) throw new Error('browser release duration store must be an absolute path');
  return requested;
}

// An artifact root that already holds a resumable manifest is a pinned run being
// re-entered (a cooperative yield released the lease; the re-entry is normal background admission
// with the SAME --artifact-root). Any OTHER pre-existing directory is still refused, and a manifest
// whose bound inputs do not match is set aside -- never mixed into this run. Returns the resume plan
// (or null) plus notes recording any discarded checkpoint.
function resolveReleaseCheckpoint(options, artifactRoot, initial) {
  const checkpointNotes = [];
  if (!options.artifactRoot) return { resume: null, checkpointNotes };
  if (!fs.existsSync(artifactRoot)) { ensurePrivateRootSync(artifactRoot); return { resume: null, checkpointNotes }; }
  const candidate = readJson(path.join(artifactRoot, 'manifest.json'));
  if (!isObject(candidate)) throw new Error('browser release artifact root must not already exist');
  const decision = planCheckpointResume(candidate, { initial, runId: options.runId });
  if (decision.ok) return { resume: decision, checkpointNotes };
  // Move the stale checkpoint aside rather than deleting it: the fresh run re-creates every
  // fixed-name artifact below, and nothing from the mismatched run is mixed into it.
  const asideDir = path.join(artifactRoot, `superseded-${Date.now()}`);
  ensurePrivateRootSync(asideDir);
  for (const name of ['manifest.json', 'inventory.json', 'inventory.stdout', 'inventory.stderr']) {
    const from = path.join(artifactRoot, name);
    if (fs.existsSync(from)) fs.renameSync(from, path.join(asideDir, name));
  }
  checkpointNotes.push(`checkpoint discarded: ${decision.reason}; set aside as ${path.basename(asideDir)}/`);
  return { resume: null, checkpointNotes };
}
// Carry the pinned run's own plan, weights, discovery artifacts and stages forward
// verbatim. Only the discovery stage and the stages of bins this attempt CARRIES OVER survive: a
// re-run bin appends fresh stages of its own, so the final count stays 1 + 2*bins.length.
function applyResumeCarryForward(manifest, resume) {
  manifest.artifacts = resume.checkpoint.artifacts;
  manifest.artifactHashes = resume.checkpoint.artifactHashes;
  const carriedArtifacts = new Set();
  for (const item of resume.checkpoint.bins || []) if (item?.completed === true) for (const key of ['rediscovery', 'json']) if (item.artifacts?.[key]) carriedArtifacts.add(item.artifacts[key]);
  manifest.stages = (Array.isArray(resume.checkpoint.stages) ? resume.checkpoint.stages : [])
    .filter((stage) => stage?.phase === 'browser-release-discovery' || carriedArtifacts.has(stage?.outputFile));
  manifest.binWeights = resume.checkpoint.binWeights ?? null;
  manifest.inventoryDigest = resume.digest;
  manifest.inventoryCount = resume.inventory.cases.length;
  manifest.binsPlanned = resume.bins.length;
}
// The run's verdict is provisional until EVERY planned bin is accounted for, and the
// four outcomes -- cooperative yield, source change, operator interruption and test failure -- are
// recorded distinctly instead of collapsing into the one misleading string.
function finalizeReleaseManifest(manifest, { inventory, interruption, sourceChanged, checkpointNotes, initial }) {
  const expected = new Set((inventory?.cases || []).map((row) => row.id));
  const categories = { passed: new Set(), failed: new Set(), unrun: new Set(), unverified: new Set() };
  for (const record of manifest.bins) {
    const receipt = record.receipt || safeReceipt(expectedBinInventory(inventory || { testRoot: initial.testRoot, cases: [] }, { caseIds: record.caseIds || [] }), 'bin was not run');
    for (const category of Object.keys(categories)) for (const id of receipt[category] || []) {
      if (!expected.has(id) || [...Object.values(categories)].some((set) => set.has(id))) manifest.errors.push(`invalid terminal union: ${id}`);
      else categories[category].add(id);
    }
  }
  for (const id of expected) if (![...Object.values(categories)].some((set) => set.has(id))) categories.unrun.add(id);
  for (const [name, artifact] of Object.entries(manifest.artifacts || {})) { try { manifest.artifactHashes ||= {}; manifest.artifactHashes[name] = sha256File(artifact); } catch (error) { manifest.errors.push(`artifact hash failed for ${name}: ${error.message}`); } }
  for (const record of manifest.bins) for (const [name, artifact] of Object.entries(record.artifacts || {})) {
    try { record.artifactHashes ||= {}; record.artifactHashes[name] = sha256File(artifact); } catch (error) { manifest.errors.push(`artifact hash failed for ${name}: ${error.message}`); }
  }
  manifest.result = Object.fromEntries(Object.entries(categories).map(([name, values]) => [name, sort(values)]));
  manifest.complete = manifest.bins.length === (manifest.binsPlanned ?? manifest.bins.length)
    && manifest.bins.every((record) => record.completed === true);
  manifest.interruption = interruption;
  manifest.sourceChanged = sourceChanged;
  if (checkpointNotes.length) manifest.checkpointDiscarded = checkpointNotes;
  manifest.outcome = releaseOutcome({ manifest, interruption, sourceChanged });
}

// Resolve the ONE browser the pinned Playwright will launch and preflight it ONCE, before any
// bin runs. The browser identity comes from the installed playwright-core's own browsers.json and the
// cache Playwright itself resolves (browsers.js / registry/index.js), so a relocated HOME or an empty
// cache is named at its real path. An unreadable pin -- a hermetic test world whose cache is empty by
// construction, or a cache the preflight cannot name -- is reported as `checked:false` and NEVER blocks
// the run: a preflight that cannot decide must not turn into a false INCONCLUSIVE. A missing browser on
// a real host is `ok:false`, and runBrowserRelease then terminates with the ONE coded diagnostic instead
// of launching the bins.
function browserPreflight({ initial, env = process.env, fs: fsImpl = fs, platform = process.platform } = {}) {
  let coreDir;
  try { coreDir = path.dirname(require.resolve('playwright-core/package.json', { paths: [initial.projectRoot] })); }
  catch { return { ok: true, checked: false, reason: 'the pinned playwright-core package could not be located' }; }
  let descriptors;
  try { descriptors = JSON.parse(fsImpl.readFileSync(path.join(coreDir, 'browsers.json'), 'utf8')).browsers; }
  catch { return { ok: true, checked: false, reason: 'the pinned playwright-core browsers.json could not be read' }; }
  // A hermetic test world (tools/lib-test-env.js#buildHermeticTestEnv) points HOME/XDG_CACHE_HOME at
  // empty per-run directories on purpose, so the Playwright cache it resolves is ALWAYS empty -- that
  // is the world's own design, not a host that lacks a browser. The preflight is a HOST check, so in a
  // hermetic world it reports nothing (`checked:false`) instead of a false INCONCLUSIVE. The nightly
  // (tools/nightly-gate.sh) does not run the release under this builder, so the real run is still checked.
  if (env.CTM_TEST_HERMETIC === '1') return { ok: true, checked: false, reason: 'the run is a hermetic test world whose browser cache is an empty per-run directory by design' };
  const registryDirectory = core.playwrightRegistryDirectory({ env, platform });
  const browser = core.selectRequiredBrowser(descriptors, registryDirectory);
  if (!browser) return { ok: true, checked: false, reason: 'the pinned Playwright names no required browser' };
  return { ...core.browserPreflightVerdict(browser, { fs: fsImpl, platform }), checked: true };
}

// Inspection, child execution and initial descriptor-close seams let fixtures
// exercise owned files/processes. Fixture success is not release qualification.
async function runBrowserRelease(options = {}) {
  const closeSync = options.closeSync || fs.closeSync;
  const env = { ...process.env, ...(options.env || {}) };
  const inspectSource = options.inspectSource || inspectReleaseSource;
  const execute = options.execute || spawnDetachedWithSignalForwarding;
  const inspectOptions = { repoRoot: options.repoRoot || process.cwd(), projectRoot: options.projectRoot, env,sourceLinkRecord:options.sourceLinkRecord,sourceLinkRecordSha:options.sourceLinkRecordSha };
  const initial = inspectSource(inspectOptions);
  const now = Object.hasOwn(options, 'now') ? options.now : Date.now;
  if (typeof now !== 'function') throw new Error('browser release now option must be a function');
  // The library default performs NO admission: a caller that does not wire the kernel
  // reader records an unknown (`null`) reading and never waits. Only the CLI entry
  // below passes `readPressure: readMemoryPressureLevel`, so an in-process caller's
  // duration never depends on the host's live memory pressure.
  const readPressure = options.readPressure || (() => null);
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const pressureSampleMs = Object.hasOwn(options, 'pressureSampleMs') ? options.pressureSampleMs : PRESSURE_SAMPLE_MS;
  const pressureAdmitWaitMs = Object.hasOwn(options, 'pressureAdmitWaitMs') ? options.pressureAdmitWaitMs : PRESSURE_ADMIT_WAIT_MS;
  if (typeof readPressure !== 'function') throw new Error('browser release readPressure option must be a function');
  if (typeof sleep !== 'function') throw new Error('browser release sleep option must be a function');
  if (!Number.isSafeInteger(pressureSampleMs) || pressureSampleMs <= 0) throw new Error('browser release pressureSampleMs option must be a positive integer');
  if (!Number.isSafeInteger(pressureAdmitWaitMs) || pressureAdmitWaitMs < 0) throw new Error('browser release pressureAdmitWaitMs option must be a non-negative integer');
  // Recorded durations live outside the repository, one store per host.
  // A library caller gets no store unless it names one (`null` = no history, no
  // recording); the CLI entry injects the operator's default path.
  const durationStore = resolveDurationStore(options, env);
  let lastTimestamp;
  const mintTimestamp = (label) => {
    const value = now();
    if (!validTimestamp(value) || (lastTimestamp !== undefined && value < lastTimestamp)) throw new Error(`operator clock timestamp is invalid at ${label}`);
    lastTimestamp = value;
    return value;
  };
  // The run's first clock reading is still taken and validated BEFORE any side effect --
  // before a signal handler is registered and before an artifact directory is allocated -- so an
  // invalid initial clock rejects with nothing to clean up. A resumed attempt keeps the earlier of
  // the two readings, so the pinned run's window still encloses every stage it carries over.
  const freshRunStartMs = mintTimestamp('run start');
  const childEnv = scrubGitEnv(env);
  if (env.CTM_RENDER_SERVER_ROOT && fs.realpathSync(env.CTM_RENDER_SERVER_ROOT) !== initial.projectRoot) throw new Error('browser release does not support an alternate CTM_RENDER_SERVER_ROOT');
  const reservation = options.reservation || requireReservation(env, initial.repoRoot, options.validateReservation || validateDescriptor);
  // Preflight the ONE browser the bins will launch -- ONCE, before the artifact root exists and
  // before any bin runs. A missing browser is an environment fault, so terminate with the ONE coded
  // diagnostic (exit 3 = INCONCLUSIVE; no manifest is written, so the nightly's resume loop stops
  // rather than re-entering for hours against an environment that cannot succeed) instead of fanning
  // out across ~41 bins only to report ~800 per-case reds. `checked:false` never blocks the run.
  const preflightBrowser = options.preflightBrowser || browserPreflight;
  const browserVerdict = preflightBrowser({ initial, env });
  if (browserVerdict && browserVerdict.ok === false) throw core.browserPreflightError(browserVerdict);
  const requestedArtifactRoot = options.artifactRoot ? path.resolve(options.artifactRoot) : null;
  const artifactParent = requestedArtifactRoot ? path.dirname(requestedArtifactRoot) : (env.TMPDIR || env.TMP || env.TEMP || os.tmpdir());
  if (isInside(initial.repoRoot, canonicalExistingParent(artifactParent))) throw new Error('browser release artifacts must be outside the tested repository');
  const artifactRoot = requestedArtifactRoot || fs.mkdtempSync(path.join(artifactParent, 'ctm-browser-release-'));
  if (isInside(initial.repoRoot, artifactRoot) || isInside(initial.repoRoot, canonicalExistingParent(path.dirname(artifactRoot)))) throw new Error('browser release artifacts must be outside the tested repository');
  // Re-entry/resume decision for an existing artifact root (see resolveReleaseCheckpoint).
  const { resume, checkpointNotes } = resolveReleaseCheckpoint(options, artifactRoot, initial);
  const registry = options.registry || new ChildProcessRegistry({ registryPath: path.join(artifactRoot, 'children.json'), parentRegistries: reservation.processRegistries || [],controllerParent:childEnv[PARENT_PROCESS_REGISTRY_ENV] });
  const runId = resume ? resume.checkpoint.runId : (options.runId || crypto.randomUUID());
  let interrupted = false;
  let interruption = null;
  let sourceChanged = false;
  const markInterrupted = (signal) => { interrupted = true; if (!interruption) interruption = { kind: interruptionKind(signal, env), signal }; };
  const interruptHandlers = new Map();
  for (const signal of INTERRUPT_SIGNALS) { const handler = () => markInterrupted(signal); interruptHandlers.set(signal, handler); process.on(signal, handler); }
  const startedAtMs = resume ? Math.min(freshRunStartMs, resume.checkpoint.startedAtMs) : freshRunStartMs;
  if (resume) lastTimestamp = startedAtMs;
  const manifest = { schema: 1, checkpointVersion: CHECKPOINT_VERSION, runId, artifactRoot, source: initial, bins: [], errors: [], startedAtMs };
  manifest.attempt = resume ? (Number.isSafeInteger(resume.checkpoint.attempt) ? resume.checkpoint.attempt + 1 : 2) : 1;
  manifest.resumed = Boolean(resume);
  if (resume) applyResumeCarryForward(manifest, resume);
  const downgradePriorPasses = (reason) => { for (const item of manifest.bins) if (item.receipt?.passed?.length) { for (const id of item.receipt.passed.splice(0)) item.receipt.unverified.push(id); item.receipt.ok = false; item.receipt.errors.push(reason); } };
  let inventory;
  let digest;
  let binWeights;
  let bins;
  // The discovery phase is its own unit; a resumed attempt skips it and reuses the pinned
  // run's inventory artifact and stages, so the host budget is spent on bins, not on re-listing.
  const discoverInventory = async () => {
    const discoveryPath = privateFile(artifactRoot, 'inventory.json');
    const discoveryStdout = privateFile(artifactRoot, 'inventory.stdout'); const discoveryStderr = privateFile(artifactRoot, 'inventory.stderr');
    const discoveryOut = fs.openSync(discoveryStdout, 'a'); let discoveryErr;
    let discoveryResult;
    try {
      discoveryErr = fs.openSync(discoveryStderr, 'a');
      const args = releaseArgs(initial, [], { list: true });
      const runtime = { CTM_RENDER_SERVER_ROOT: initial.projectRoot, CTM_RENDER_PORT_FILE: path.join(artifactRoot, 'inventory.port'), CTM_RENDER_LOG_FILE: path.join(artifactRoot, 'inventory.log') };
      const startedAtMs = mintTimestamp('browser-release-discovery start');
      let finishedAtMs;
      try {
        discoveryResult = await execute(initial.node, args, { cwd: initial.projectRoot, env: { ...childEnv, ...runtime, CTM_BROWSER_RELEASE_CLI: initial.cli, CTM_RENDER_RUN_ID: `${runId}-inventory`, CTM_RENDER_OUTPUT_DIR: path.join(artifactRoot, 'inventory-output'), PLAYWRIGHT_JSON_OUTPUT_FILE: discoveryPath }, stdio: ['ignore', discoveryOut, discoveryErr], registry, registryEntry: { id: `${runId}-inventory`, executable: initial.cli, phase: 'browser-release-discovery' }, outputFile: discoveryPath });
      } finally {
        try { finishedAtMs = mintTimestamp('browser-release-discovery finish'); } catch (error) { manifest.errors.push(error.message); interrupted = true; }
        manifest.stages ||= []; manifest.stages.push({ phase: 'browser-release-discovery', argv: [initial.node, ...args], outputFile: discoveryPath, processResult: discoveryResult, runtimeBindings: runtime, startedAtMs, finishedAtMs });
      }
    } finally { try { closeSync(discoveryOut); } catch (error) { manifest.errors.push(`stdout close failed: ${error.message}`); } try { if (discoveryErr !== undefined) closeSync(discoveryErr); } catch (error) { manifest.errors.push(`stderr close failed: ${error.message}`); } }
    const discoveryReport = readJson(discoveryPath);
    if (discoveryResult?.error || discoveryResult?.signal || discoveryResult?.code !== 0 || !discoveryReport) throw new Error('browser release discovery did not close with JSON evidence');
    inventory = core.parseBrowserInventory(discoveryReport, { testRoot: initial.testRoot });
    manifest.artifacts = { inventory: discoveryPath, inventoryStdout: discoveryStdout, inventoryStderr: discoveryStderr };
    if (manifest.errors.length) throw new Error('initial discovery artifact descriptor close failed');
    if (!sameIdentity(initial, inspectSource(inspectOptions))) throw new Error('source identity changed after initial discovery');
    digest = core.inventoryDigest(inventory);
    // The plan is packed with this host's recorded weights when the caller named a
    // store that has any; the weights used are recorded so verification rebuilds
    // the same bins. A caller with no store gets today's packing.
    binWeights = durationStore === null ? null : readBrowserDurationHistory(durationStore);
    bins = core.buildWholeFileBins(inventory, { weights: binWeights });
    const binCheck = core.verifyWholeFileBins(inventory, bins);
    if (!binCheck.ok) throw new Error(`browser release bin inventory invalid: ${binCheck.errors.join('; ')}`);
    manifest.binWeights = binWeights ? { files: binWeights.files, medianCaseMs: binWeights.medianCaseMs, source: durationStore } : null;
    manifest.inventoryDigest = digest; manifest.inventoryCount = inventory.cases.length; manifest.binsPlanned = bins.length;
  };
  try {
    if (resume) {
      // The pinned run's discovery evidence (its inventory artifact and stages) is reused.
      ({ inventory, digest, weights: binWeights, bins } = resume);
    } else await discoverInventory();
    for (let index = 0; index < bins.length; index += 1) {
      const bin = bins[index]; const binInventory = expectedBinInventory(inventory, bin); const binId = `bin-${index}`;
      // A bin recorded complete by a previous attempt of THIS pinned run is carried
      // over verbatim -- a genuine red stays a red, and a partially-executed bin was never recorded
      // complete, so it re-runs. Everything else is (re)built fresh.
      if (resume) {
        const carried = resume.checkpoint.bins?.[index];
        if (isObject(carried) && carried.binId === binId && carried.completed === true) { manifest.bins.push(carried); continue; }
      }
      const record = { binId, files: bin.files, caseIds: bin.caseIds, artifacts: {} };
      // This bin's global timeout covers its own weight (its floor is today's
      // 1200 s default, so an unweighted bin is unchanged), and the execution child
      // is told the value the recorded bytes are checked against.
      record.weightMs = bin.weightMs ?? 0;
      record.globalTimeoutMs = core.binGlobalTimeoutMs(record.weightMs);
      manifest.bins.push(record);
      if (interrupted) { record.receipt = safeReceipt(binInventory, 'operator interrupted before bin execution'); continue; }
      // Memory-pressure admission: a bin waits (bounded) for the kernel to report NORMAL before its
      // rediscovery child is spawned; an unreadable signal (null) never blocks a bin.
      const atStart = readPressure();
      let admitLevel = atStart;
      let admitWaitMs = 0;
      if (admitLevel !== 1 && admitLevel !== null) {
        const admitStartedAt = now();
        while (admitLevel !== 1 && admitLevel !== null && now() - admitStartedAt < pressureAdmitWaitMs) {
          await sleep(pressureSampleMs);
          admitLevel = readPressure();
        }
        admitWaitMs = now() - admitStartedAt;
      }
      const samples = [];
      const pressure = { atStart, admitWaitMs, admittedUnderPressure: admitLevel !== 1 && admitLevel !== null, samples, critical: atStart === 4 };
      record.pressure = pressure;
      const current = inspectSource(inspectOptions);
      if (!sameIdentity(initial, current)) { sourceChanged = true; manifest.errors.push('source identity changed during browser release'); downgradePriorPasses('source identity changed during browser release'); record.receipt = safeReceipt(binInventory, 'source identity changed before bin execution'); interrupted = true; continue; }
      const base = `${String(index).padStart(4, '0')}-${crypto.randomUUID()}`;
      const rediscovery = privateFile(artifactRoot, `${base}.rediscovery.json`);
      const json = privateFile(artifactRoot, `${base}.json`);
      const sidecar = path.join(artifactRoot, `${base}.sidecar.json`);
      record.artifacts = { rediscovery, json, sidecar };
      const runChild = async (args, phase, target, extraEnv = {}) => {
        const stdout = privateFile(artifactRoot, `${base}.${phase}.stdout`); const stderr = privateFile(artifactRoot, `${base}.${phase}.stderr`); record.artifacts[`${phase}Stdout`] = stdout; record.artifacts[`${phase}Stderr`] = stderr;
        let outFd; let errFd;
        let result;
        const runtime = { CTM_RENDER_SERVER_ROOT: initial.projectRoot, CTM_RENDER_PORT_FILE: path.join(artifactRoot, `${base}.${phase}.port`), CTM_RENDER_LOG_FILE: path.join(artifactRoot, `${base}.${phase}.log`) };
        const startedAtMs = mintTimestamp(`${phase} start`);
        let finishedAtMs;
        try { outFd = fs.openSync(stdout, 'a'); errFd = fs.openSync(stderr, 'a'); result = await execute(initial.node, args, { cwd: initial.projectRoot, env: { ...childEnv, ...runtime, ...extraEnv, CTM_BROWSER_RELEASE_CLI: initial.cli, CTM_RENDER_RUN_ID: `${runId}-${binId}-${phase}`, CTM_RENDER_OUTPUT_DIR: path.join(artifactRoot, `${base}.${phase}.output`), PLAYWRIGHT_JSON_OUTPUT_FILE: target }, stdio: ['ignore', outFd, errFd], registry, registryEntry: { id: `${runId}-${binId}-${phase}`, executable: initial.cli, phase }, outputFile: target }); return result; }
        finally { try { finishedAtMs = mintTimestamp(`${phase} finish`); } catch (error) { manifest.errors.push(error.message); interrupted = true; } let closeError; try { if (outFd !== undefined) fs.closeSync(outFd); } catch (error) { closeError = error; } try { if (errFd !== undefined) fs.closeSync(errFd); } catch (error) { closeError ||= error; } if (closeError) { manifest.errors.push(`artifact descriptor close failed: ${closeError.message}`); interrupted = true; } manifest.stages ||= []; manifest.stages.push({ phase, argv: [initial.node, ...args], outputFile: target, processResult: result || null, stdout, stderr, runtimeBindings: runtime, startedAtMs, finishedAtMs }); }
      };
      // Pressure sampling window: from just before rediscovery until the bin's execution returns.
      const sampleStartedAt = now();
      const sampleTimer = setInterval(() => {
        if (samples.length >= PRESSURE_SAMPLES_CAP) return;
        samples.push([now() - sampleStartedAt, readPressure()]);
      }, pressureSampleMs);
      if (typeof sampleTimer.unref === 'function') sampleTimer.unref();
      try {
        const rediscoveryResult = await runChild(releaseArgs(initial, bin.files, { list: true }), 'browser-release-rediscovery', rediscovery);
        if (interrupted || rediscoveryResult?.signal) { record.receipt = safeReceipt(binInventory, 'operator interrupted during bin rediscovery'); interrupted = true; continue; }
        let rediscovered;
        try { rediscovered = core.parseBrowserInventory(readJson(rediscovery), { testRoot: initial.testRoot }); } catch (error) { record.receipt = safeReceipt(binInventory, `bin rediscovery failed: ${error.message}`); interrupted = true; continue; }
        if (rediscoveryResult?.error || rediscoveryResult?.signal || rediscoveryResult?.code !== 0 || core.inventoryDigest(rediscovered) !== core.inventoryDigest(binInventory)) { record.receipt = safeReceipt(binInventory, 'bin rediscovery does not exactly match expected inventory'); interrupted = true; continue; }
        if (!sameIdentity(initial, inspectSource(inspectOptions))) { sourceChanged = true; downgradePriorPasses('source identity changed during browser release'); record.receipt = safeReceipt(binInventory, 'source identity changed after bin rediscovery'); interrupted = true; continue; }
        const context = { runId, binId, sourceTree: initial.sourceTree, inventoryDigest: digest, testRoot: initial.testRoot, outputFile: sidecar };
        const reporter = `${path.join(initial.projectRoot, 'tests', 'rendering', 'helpers', 'release-completion-reporter.js')},json`;
        const processResult = await runChild(releaseArgs(initial, bin.files, { reporter }), 'browser-release-execution', json, { PLAYWRIGHT_JSON_OUTPUT_FILE: json, CTM_BROWSER_RELEASE_REPORTER_CONTEXT: JSON.stringify(context), CTM_RENDER_GLOBAL_TIMEOUT_MS: String(record.globalTimeoutMs) });
        record.processResult = processResult;
        const executionReport = readJson(json);
        record.receipt = validateReleaseBin({ report: executionReport, inventory: binInventory, completion: readJson(sidecar), processResult, expectedContext: context });
        // This bin's observed per-file durations feed the next run's packing.
        // Best-effort by construction: a store that cannot be written, or a report
        // that cannot be attributed to this test root, is reported and never
        // becomes part of this run's verdict. A caller that named no store records
        // nothing at all, so a fixture run cannot pollute the operator's history.
        if (durationStore !== null) {
          try {
            const outcome = recordBrowserDurations(durationStore, executionReport, { testRoot: initial.testRoot });
            if (!outcome.ok) process.stderr.write(`[browser-release] durations not recorded for ${binId}: ${outcome.reason}\n`);
          } catch (error) { process.stderr.write(`[browser-release] duration store not updated for ${binId}: ${error.message}\n`); }
        }
        const after = inspectSource(inspectOptions);
        const sourceDrift = !sameIdentity(initial, after);
        if (sourceDrift || interrupted || processResult?.signal) { for (const id of record.receipt.passed.splice(0)) record.receipt.unverified.push(id); if (sourceDrift) { sourceChanged = true; downgradePriorPasses('source identity changed during browser release'); } record.receipt.errors.push(sourceDrift ? 'source identity changed after bin execution' : (interruption ? `${interruption.kind} during bin execution` : 'operator interrupted during bin execution')); record.receipt.ok = false; manifest.errors.push(sourceDrift ? 'source identity changed during browser release' : (interruption ? `browser release ${interruption.kind}` : 'operator interrupted during browser release')); interrupted = true; }
        // A bin is COMPLETE once its own execution child REACHED ITS END -- its completion sidecar
        // shows begin/end/exit all seen for this run/bin/source/inventory with every case terminal -- and
        // nothing cut it (an interruption, a source drift). The exit CODE is deliberately not the gate: the
        // execution child is the real Playwright CLI, which exits non-zero when any case fails, so gating on
        // `code === 0` left a bin holding a genuine red unbanked and re-ran it from scratch on every attempt
        // (the second half of the convergence fix). What still refuses to bank a bin is a non-test abort -- a signal, a
        // spawn error, or a sidecar that never reached its end -- plus interruption and source drift.
        record.completed = !interrupted && !sourceDrift
          && processResult?.error === null && processResult?.signal === null
          && releaseBinReachedEnd(readJson(sidecar), context, bin.caseIds);
      } finally {
        clearInterval(sampleTimer);
        pressure.critical = atStart === 4 || samples.some((row) => row[1] === 4);
      }
    }
  } catch (error) {
    interrupted = true;
    manifest.errors.push(error.message);
    for (const record of manifest.bins) if (record.completed !== true && record.receipt?.passed?.length) {
      for (const id of record.receipt.passed.splice(0)) record.receipt.unverified.push(id);
      record.receipt.ok = false;
      record.receipt.errors.push('source inspection or operator execution failed');
    }
  }
  finally { for (const [signal, handler] of interruptHandlers) process.off(signal, handler); }
  finalizeReleaseManifest(manifest, { inventory, interruption, sourceChanged, checkpointNotes, initial });
  try { manifest.finishedAtMs = mintTimestamp('run finish'); } catch (error) { manifest.errors.push(error.message); }
  manifest.ok = !manifest.errors.length && !manifest.result.failed.length && !manifest.result.unrun.length && !manifest.result.unverified.length;
  const manifestPath = path.join(artifactRoot, 'manifest.json');
  try { fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: OWNER_FILE_MODE, flag: resume ? 'w' : 'wx' }); } catch (error) { manifest.errors.push(`manifest write failed: ${error.message}`); manifest.ok = false; }
  return { ...manifest.result, ok: manifest.ok, outcome: manifest.outcome, complete: manifest.complete, errors: sort(manifest.errors), artifactRoot, manifestPath, manifest };
}

// Kernel admission is an explicit opt-in of the one production caller: the nightly
// passes `--memory-pressure-admission kernel`. Without that argument no reader is
// wired in and the library default records an unknown (`null`) reading, so a caller
// that does not ask for admission can never wait on the host.
if (require.main === module) Promise.resolve().then(() => {
  // This release run spawns its browser bins DIRECTLY through test-process-launcher
  // (not through the broker), so the CLI lowers its own OS priority before the first bin starts --
  // every bin then inherits it, and CTM's main thread wins the CPU on a loaded box. Non-throwing,
  // never raises priority (tools/background-priority.js).
  require('./background-priority').lowerOwnPriority();
  const { memoryPressureAdmission, ...cliOptions } = parseCliArguments(process.argv.slice(2));
  const options = { ...cliOptions, durationStore: resolveDurationStore(cliOptions, process.env, { cli: true }) };
  return runBrowserRelease(memoryPressureAdmission === 'kernel' ? { ...options, readPressure: readMemoryPressureLevel } : options);
}).then((result) => {
  process.stdout.write(`[browser-release] artifacts: ${result.artifactRoot}\n`);
  process.stdout.write(`[browser-release] passed=${result.passed.length} failed=${result.failed.length} unverified=${result.unverified.length} unrun=${result.unrun.length}\n`);
  process.stdout.write(`[browser-release] pressure: ${pressureSummary(result.manifest?.bins)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}).catch((error) => {
  const admission = isAdmissionError(error);
  process.stderr.write(`${admission ? formatAdmissionFailure('browser-release', error) : `[browser-release] ${error.message}`}\n`);
  process.exitCode = admission ? ADMISSION_EXIT_CODE : 1;
});

module.exports = { parseCliArguments, validateReleaseBin, validateStoredBrowserRelease, verifyStoredBinPlan, validStoredBinWeights, resolveDurationStore, scrubGitEnv, inspect, inspectReleaseSource, runBrowserRelease, browserPreflight, readMemoryPressureLevel, parsePsiMemory, pressureSummary, planCheckpointResume, releaseOutcome, samePlannedBins, interruptionKind, CHECKPOINT_VERSION };
