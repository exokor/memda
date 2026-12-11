'use strict';

// Fatal crash evidence. An uncaught fatal error can die with no stack and no
// "[FATAL] Uncaught exception" line: when the exception never reaches CTM's own
// uncaughtException handler (or the handler itself throws), Node's default printer is
// the only witness and it has no frames to print. Node's diagnostic report runs on
// that exact fatal path (after the process handlers, before exit) and records the
// full JavaScript and native stack, so arming it at boot makes the next such crash
// name its call site.
//
// Privacy: environment variables (tokens) and the network section are excluded. Bounded: when the
// directory already holds REPORT_CAP reports, arming is skipped (and said so) rather than letting a
// crash loop fill the disk; this module never deletes anything.
//
// Reports land in `<data dir>/crash-reports` -- `~/.memda/data/crash-reports` on a primary (see
// defaultReportDir); a dev instance writes into its own scratch data dir, never the primary's home.

const fs = require('node:fs');
const path = require('node:path');

const REPORT_CAP = 20;
const REPORT_NAME = /^report\..*\.json$/;

function countReports(dir, fsImpl = fs) {
  try {
    return fsImpl.readdirSync(dir).filter((name) => REPORT_NAME.test(name)).length;
  } catch (error) {
    if (error && error.code === 'ENOENT') return 0;
    throw error;
  }
}

/**
 * Arm Node's diagnostic report for uncaught exceptions and fatal errors, written to `dir`.
 * Never throws: a failure to arm is returned (and logged) — crash evidence must never stop a boot.
 * @returns {{ armed: boolean, reason: string, dir: string, existing?: number }}
 */
function armFatalCrashReport({ dir, report = process.report, fsImpl = fs, cap = REPORT_CAP, log = console.error, stackTraceLimit = 64 } = {}) {
  const target = String(dir || '');
  try {
    if (!target) return { armed: false, reason: 'no_dir', dir: target };
    if (!report || typeof report !== 'object') return { armed: false, reason: 'unsupported', dir: target };
    fsImpl.mkdirSync(target, { recursive: true, mode: 0o700 });
    const existing = countReports(target, fsImpl);
    if (existing >= cap) {
      log(`[fatal-crash-report] not armed: ${existing} reports already in ${target} (cap ${cap}); read and remove them to re-arm`);
      return { armed: false, reason: 'cap', dir: target, existing };
    }
    report.directory = target;
    if ('excludeEnv' in report) report.excludeEnv = true;
    if ('excludeNetwork' in report) report.excludeNetwork = true;
    report.reportOnUncaughtException = true;
    report.reportOnFatalError = true;
    // the default 10-frame limit cut every stack-overflow report off above the recursion
    // (9 frames, all victims). A deeper limit costs only on errors raised from deep stacks.
    if (Number.isFinite(stackTraceLimit) && stackTraceLimit > (Number(Error.stackTraceLimit) || 0)) Error.stackTraceLimit = stackTraceLimit;
    return { armed: true, reason: 'armed', dir: target, existing };
  } catch (error) {
    try { log('[fatal-crash-report] arm failed:', error && error.message || error); } catch { /* expected: logging must never block a boot */ }
    return { armed: false, reason: 'error', dir: target };
  }
}

/** `<data dir>/crash-reports`: per instance, so a dev instance never writes into the primary's home. */
function defaultReportDir(dataDir) {
  return dataDir ? path.join(String(dataDir), 'crash-reports') : '';
}

module.exports = { armFatalCrashReport, defaultReportDir, REPORT_CAP };
