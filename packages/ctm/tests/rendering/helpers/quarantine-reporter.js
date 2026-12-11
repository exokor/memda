'use strict';

const fs = require('node:fs');
const path = require('node:path');

const PROJECT_ROOT = path.resolve(__dirname, '../../..');
const quarantineLib = require('../../../../../tools/quarantine-lib.js');

const FAILURE_STATUSES = new Set(['failed', 'timedOut']);
const RUN_FAILURE_STATUSES = new Set(['timedout', 'interrupted']);

function slash(value) {
  return String(value).split(path.sep).join('/');
}

function projectFile(projectRoot, file) {
  const absolute = path.isAbsolute(file) ? file : path.resolve(projectRoot, file);
  return slash(path.relative(projectRoot, absolute));
}

function titlePathFor(test) {
  if (typeof test?.titlePath === 'function') {
    const titlePath = test.titlePath();
    if (Array.isArray(titlePath)) return titlePath.map((part) => String(part)).filter(Boolean);
  }
  return test?.title ? [String(test.title)] : [];
}

function formatTestName(test) {
  return titlePathFor(test).join(' › ');
}

function finalStatus(result) {
  return String(result?.status || '');
}

/**
 * Playwright's built-in terminal reporter is automatically added when a custom reporter
 * returns false from printsToStdio(). This reporter only emits quarantine diagnostics.
 */
class QuarantineReporter {
  constructor(options = {}) {
    this.projectRoot = path.resolve(options.projectRoot || PROJECT_ROOT);
    this.quarantinePath = options.quarantinePath
      ? path.resolve(this.projectRoot, options.quarantinePath)
      : path.join(this.projectRoot, 'tests', 'quarantine.json');
    this.streaksPath = options.streaksPath
      ? path.resolve(this.projectRoot, options.streaksPath)
      : path.join(this.projectRoot, 'tests', '.quarantine-streaks.json');
    this.write = typeof options.write === 'function'
      ? options.write
      : (line) => process.stdout.write(line);
    this.writeStreaks = options.writeStreaks;
    this.summaryFile = options.summaryFile ? path.resolve(options.summaryFile) : null;
    this.tests = new Map();
    this.expectedCases = null;
    this.errors = [];
    this.quarantineError = null;
    this.quarantineIndex = new Map();
    this.streaks = {};
    this.expiredLines = [];

    try {
      const data = options.quarantineData ? quarantineLib.validateQuarantine(options.quarantineData) : quarantineLib.loadQuarantine(this.quarantinePath);
      this.quarantineIndex = quarantineLib.buildQuarantineIndex(data.entries);
      // An expired entry no longer quarantines; it is reported, never a run failure by itself.
      this.expiredLines = quarantineLib.expiredLines(data);
      this.streaks = options.streaks || quarantineLib.loadStreaks(this.streaksPath);
    } catch (error) {
      // A malformed ledger is a reporter error, not an excuse to turn a
      // failed run green. Keep the error visible and force the run to fail.
      this.quarantineError = error;
    }
  }

  printsToStdio() {
    return false;
  }

  _caseIdentity(test) {
    const project = typeof test?.parent?.project === 'function' ? test.parent.project()?.name : null;
    return {
      id: typeof test?.id === 'string' && project ? `${project}:${test.id}` : null,
      file: projectFile(this.projectRoot, test?.location?.file || test?.file || ''),
      name: formatTestName(test), project,
    };
  }

  onBegin(config, suite) {
    this.expectedCases = suite.allTests().map(test => this._caseIdentity(test));
  }

  onTestEnd(test, result) {
    // Playwright invokes this once per retry. The last callback is the final outcome.
    this.tests.set(test, { test, result });
  }

  onError(error) {
    this.errors.push(error);
  }

  _entryFor(test) {
    const file = projectFile(this.projectRoot, test?.location?.file || test?.file || '');
    const names = [formatTestName(test), String(test?.title || '')].filter(Boolean);
    for (const name of names) {
      const entry = quarantineLib.findQuarantineEntry(this.quarantineIndex, file, name);
      if (entry) return { entry, file, name };
    }
    return { entry: null, file, name: names[0] || '' };
  }

  _emit(line) {
    this.write(`${line}\n`);
  }

  _print(quarantined, removalPrompts) {
    for (const line of this.expiredLines) this._emit(line);
    if (quarantined.length) {
      this._emit(`[playwright] QUARANTINED (${quarantined.length}), not hidden:`);
      for (const row of quarantined) {
        this._emit(`  - ${row.file} :: ${row.name} (status=${row.status}, owner=${row.entry.owner}, evidence=${row.entry.evidence})`);
      }
    }
    for (const line of removalPrompts) this._emit(line);
    if (this.quarantineError) this._emit(`[playwright] quarantine reporter error: ${this.quarantineError.message}`);
    for (const error of this.errors) {
      this._emit(`[playwright] reporter/global error: ${error?.message || String(error)}`);
    }
  }

  onEnd(result = {}) {
    const observed = [...this.tests.values()];
    const outcomes = observed.map((row) => ({ ...row, status: finalStatus(row.result), ...this._entryFor(row.test) }));
    const failures = outcomes.filter((row) => FAILURE_STATUSES.has(row.status));
    const quarantined = failures.filter((row) => row.entry);
    const unquarantined = failures.filter((row) => !row.entry);
    const removalPrompts = [];
    const fatalRunStatus = RUN_FAILURE_STATUSES.has(String(result.status || ''));

    // Streaks are only useful when the reporter has usable ledger data and a run was
    // able to observe tests. Never let a partial/global failure earn pass credit.
    if (!this.quarantineError && !this.errors.length && !fatalRunStatus && observed.length) {
      try {
        let changed = false;
        for (const row of outcomes) {
          if (!row.entry || !['passed', ...FAILURE_STATUSES].includes(row.status)) continue;
          const key = quarantineLib.quarantineKey(row.entry.file, row.entry.test);
          const count = quarantineLib.recordOutcome(this.streaks, key, row.status === 'passed');
          changed = true;
          if (row.status === 'passed' && count >= quarantineLib.REMOVAL_STREAK_THRESHOLD) {
            removalPrompts.push(quarantineLib.removalPromptLine(row.entry, count));
          }
        }
        if (changed) {
          if (typeof this.writeStreaks === 'function') this.writeStreaks(this.streaks);
          else quarantineLib.writeStreaksAtomic(this.streaks, this.streaksPath);
        }
      } catch (error) {
        this.errors.push(error);
      }
    }

    this._print(quarantined, removalPrompts);

    let verdict;
    if (this.quarantineError) verdict = { status: 'failed' };
    else if (this.errors.length && String(result.status || '') === 'passed') verdict = { status: 'failed' };
    else if (
      // Only a normal failed run with at least one observed failure can be reclassified.
      // Global timeout/interruption, discovery/zero-test failures, reporter errors, and
      // even one unquarantined test must remain failures.
      String(result.status || '') !== 'failed'
      || fatalRunStatus
      || this.quarantineError
      || this.errors.length
      || !observed.length
      || !failures.length
      || unquarantined.length
    ) verdict = undefined;
    else verdict = { status: 'passed' };

    this._writeSummary(result, verdict, outcomes, unquarantined, quarantined);
    return verdict;
  }

  // Durable machine-readable run verdict for the selected-browser gate: it tells a
  // global-timeout run with no failed test apart from a run that really failed.
  // A write error is reported, never swallowed, and never changes the run status
  // (the consumer fails closed on a missing summary).
  _writeSummary(result, verdict, outcomes, unquarantined, quarantined) {
    if (!this.summaryFile) return;
    const counts = { passed: 0, failed: 0, timedOut: 0, interrupted: 0, skipped: 0 };
    for (const row of outcomes) if (Object.prototype.hasOwnProperty.call(counts, row.status)) counts[row.status] += 1;
    const runStatus = String(result.status || '');
    const reporterErrors = [
      ...(this.quarantineError ? [this.quarantineError.message || String(this.quarantineError)] : []),
      ...this.errors.map((error) => error?.message || String(error)),
    ];
    const failureRows = unquarantined.map(row => {
      const errors = row.result?.errors?.length ? row.result.errors : [row.result?.error];
      const error = errors.map(value => value?.message || value?.value).filter(value => typeof value === 'string' && value).join('\n');
      return { file: row.file, name: row.name, status: row.status, ...(error ? { error } : {}),
        ...(this.expectedCases ? { id: this._caseIdentity(row.test).id } : {}) };
    });
    const summary = {
      schema: 1,
      runStatus,
      finalStatus: verdict?.status || runStatus,
      observed: outcomes.length,
      counts,
      unquarantinedFailures: failureRows,
      quarantinedFailures: quarantined.length,
      reporterErrors,
      ...(this.expectedCases ? {
        expectedCases: this.expectedCases,
        observedCases: outcomes.map(row => ({ ...this._caseIdentity(row.test), status: row.status, expectedStatus: row.test?.expectedStatus, retry: row.result?.retry })),
      } : {}),
    };
    const temp = `${this.summaryFile}.tmp`;
    try {
      fs.writeFileSync(temp, `${JSON.stringify(summary, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(temp, this.summaryFile);
    } catch (error) {
      this._emit(`[playwright] run summary write failed: ${error?.message || String(error)}`);
    }
  }
}

module.exports = QuarantineReporter;
module.exports.QuarantineReporter = QuarantineReporter;
module.exports.formatTestName = formatTestName;
module.exports.projectFile = projectFile;
