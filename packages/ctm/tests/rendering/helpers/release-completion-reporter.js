'use strict';

const fs = require('node:fs');
const path = require('node:path');

const REQUIRED_CONTEXT_FIELDS = [
  'runId',
  'binId',
  'testRoot',
  'sourceTree',
  'inventoryDigest',
  'outputFile',
];
const TEST_RESULT_STATUSES = new Set(['passed', 'failed', 'timedOut', 'skipped', 'interrupted']);
const FULL_RESULT_STATUSES = new Set(['passed', 'failed', 'timedout', 'interrupted']);

function safeText(value) {
  return typeof value === 'string' && value.trim() && !/[\u0000-\u001f\u007f]/.test(value);
}

function parseReporterContext(value) {
  let context = value;
  if (typeof context === 'string') {
    try {
      context = JSON.parse(context);
    } catch (error) {
      throw new Error(`release reporter context must be valid JSON: ${error.message}`);
    }
  }
  if (!context || typeof context !== 'object' || Array.isArray(context)) {
    throw new Error('release reporter context must be an object');
  }
  for (const field of REQUIRED_CONTEXT_FIELDS) {
    if (!safeText(context[field])) {
      throw new Error(`release reporter context missing required ${field}`);
    }
  }
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(context.sourceTree)) {
    throw new Error('release reporter context sourceTree must be a 40- or 64-character hexadecimal commit');
  }
  if (!/^[a-f0-9]{64}$/i.test(context.inventoryDigest)) {
    throw new Error('release reporter context inventoryDigest must be a 64-character hexadecimal digest');
  }
  for (const field of ['testRoot', 'outputFile']) {
    if (!path.isAbsolute(context[field])) throw new Error(`release reporter context ${field} must be absolute`);
  }
  return {
    runId: context.runId,
    binId: context.binId,
    testRoot: path.resolve(context.testRoot),
    sourceTree: context.sourceTree,
    inventoryDigest: context.inventoryDigest,
    outputFile: path.resolve(context.outputFile),
  };
}

function contextFrom(options) {
  const supplied = options?.context || (options && REQUIRED_CONTEXT_FIELDS.some((field) => field in options) ? options : null);
  return parseReporterContext(supplied || process.env.CTM_BROWSER_RELEASE_REPORTER_CONTEXT);
}

function errorText(error) {
  return error?.message || String(error);
}

class ReleaseCompletionReporter {
  constructor(options = {}, dependencies = {}) {
    this.context = contextFrom(options);
    if (Object.hasOwn(dependencies, 'persist') && typeof dependencies.persist !== 'function') {
      throw new TypeError('release reporter persist dependency must be a function');
    }
    this.persist = typeof dependencies.persist === 'function' ? dependencies.persist : this._persistToFile.bind(this);
    this.initialClaimed = false;
    this.writeError = null;
    this.expectedCaseIds = [];
    this.attempts = [];
    this.globalErrors = [];
    this.evidenceErrors = [];
    this.beginSeen = false;
    this.endSeen = false;
    this.exitSeen = false;
    this.root = '';
    this.fullResultStatus = '';
    this.attemptKeys = new Set();

    if (typeof dependencies.persist !== 'function') this._claimOutput();
    this._persist();
  }

  _snapshot() {
    return {
      schema: 1,
      identity: {
        runId: this.context.runId,
        binId: this.context.binId,
        sourceTree: this.context.sourceTree,
        inventoryDigest: this.context.inventoryDigest,
      },
      context: {
        testRoot: this.context.testRoot,
        outputFile: this.context.outputFile,
      },
      expectedCaseIds: [...this.expectedCaseIds],
      attempts: this.attempts.map((attempt) => ({ ...attempt })),
      globalErrors: [...this.globalErrors],
      evidenceErrors: [...this.evidenceErrors],
      beginSeen: this.beginSeen,
      endSeen: this.endSeen,
      exitSeen: this.exitSeen,
      root: this.root,
      fullResultStatus: this.fullResultStatus,
      ...(this.writeError ? { writeError: this.writeError } : {}),
    };
  }

  _recordEvidenceError(message) {
    this.evidenceErrors.push(message);
  }

  _rememberWriteError(error) {
    if (!this.writeError) this.writeError = errorText(error);
  }

  _claimOutput() {
    const descriptor = fs.openSync(this.context.outputFile, 'wx', 0o600);
    fs.closeSync(descriptor);
    this.initialClaimed = true;
  }

  _persistToFile(snapshot) {
    if (!this.initialClaimed) throw new Error('release reporter output was not exclusively claimed');
    const directory = path.dirname(this.context.outputFile);
    const temporary = path.join(directory, `.${path.basename(this.context.outputFile)}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`);
    try {
      fs.writeFileSync(temporary, `${JSON.stringify(snapshot)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, this.context.outputFile);
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch { /* expected: preserve the original write or rename error */ }
      throw error;
    }
  }

  _persist() {
    try {
      this.persist(this._snapshot());
    } catch (error) {
      this._rememberWriteError(error);
    }
  }

  _rejectBegin(message) {
    this._recordEvidenceError(message);
    this._persist();
    throw new Error(message);
  }

  onBegin(config, suite) {
    const root = config?.rootDir;
    if (!safeText(root) || !path.isAbsolute(root) || path.resolve(root) !== this.context.testRoot) {
      this._rejectBegin(`test root mismatch: expected ${this.context.testRoot}, received ${root || '(missing)'}`);
    }
    const seen = new Set();
    for (const testCase of suite.allTests()) {
      const project = typeof testCase?.parent?.project === 'function' ? testCase.parent.project() : null;
      if (project?.name !== 'full') {
        this._rejectBegin('expected test case from full project');
      }
      if (!safeText(testCase.id)) this._rejectBegin('expected case missing nonempty string TestCase.id');
      const id = `full:${testCase.id}`;
      if (seen.has(id)) this._recordEvidenceError(`duplicate expected case ID: ${id}`);
      else {
        seen.add(id);
        this.expectedCaseIds.push(id);
      }
    }
    this.root = this.context.testRoot;
    this.beginSeen = true;
    this._persist();
  }

  onTestEnd(testCase, result = {}) {
    const id = safeText(testCase?.id) ? `full:${testCase.id}` : '';
    if (!this.beginSeen) this._recordEvidenceError(`attempt before begin: ${id}`);
    if (!id || !this.expectedCaseIds.includes(id)) this._recordEvidenceError(`foreign attempt case ID: ${id || '(invalid)'}`);
    if (!result || typeof result !== 'object' || Array.isArray(result)) this._recordEvidenceError('invalid test result shape');
    else if (!TEST_RESULT_STATUSES.has(result.status)) this._recordEvidenceError(`invalid attempt status: ${String(result.status)}`);
    else if (!Number.isInteger(result.retry) || result.retry < 0) this._recordEvidenceError(`invalid attempt retry: ${String(result.retry)}`);
    else {
      const key = `${id}\t${result.retry}`;
      if (this.attemptKeys.has(key)) this._recordEvidenceError(`duplicate attempt: ${id} retry ${result.retry}`);
      this.attemptKeys.add(key);
      this.attempts.push({ id, status: result.status, retry: result.retry });
    }
    this._persist();
  }

  onError(error) {
    this.globalErrors.push(errorText(error));
    this._persist();
  }

  onEnd(result = {}) {
    if (!FULL_RESULT_STATUSES.has(result?.status)) this._recordEvidenceError(`invalid full result status: ${String(result?.status)}`);
    else this.fullResultStatus = result.status;
    this.endSeen = true;
    this._persist();
    return undefined;
  }

  onExit() {
    this.exitSeen = true;
    this._persist();
  }
}

module.exports = ReleaseCompletionReporter;
module.exports.ReleaseCompletionReporter = ReleaseCompletionReporter;
module.exports.parseReporterContext = parseReporterContext;
