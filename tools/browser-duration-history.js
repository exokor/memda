'use strict';

// The release runner packs whole files by recorded duration instead of by case count, so a
// bin holding ~700 s of deliberate idle-soak tests can no longer be planned
// beside a bin holding seconds of work. This module owns the one on-host history
// those weights come from: per-file totals recorded ONLY from files whose every
// result in that run passed, plus the case-duration median used to weigh a file
// that has no history yet.
//
// The store is a private, atomically replaced JSON file outside the repository.
// Every reader is fail-closed: an unreadable, malformed or empty store is no
// history (`null`), never a fabricated weight and never a thrown verdict.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('./browser-release-core');

const STORE_SCHEMA = 1;
const FILE_SAMPLES = 5;
const CASE_SAMPLES = 500;
const PASSED_STATUS = 'passed';
const FAILURE_STATUSES = new Set(['failed', 'timedOut', 'interrupted']);

function defaultDurationStorePath() {
  return path.join(os.homedir(), '.cache', 'ctm-memda-test-results', 'browser-file-durations.json');
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function positiveDurations(values) {
  if (!Array.isArray(values) || !values.length) return null;
  const durations = values.filter((value) => Number.isFinite(value) && value > 0);
  return durations.length === values.length ? durations : null;
}

// Raw samples only; the projections below decide what a caller may trust.
function readDurationSamples(storePath) {
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(storePath, 'utf8')); } catch { /* expected: a missing or unreadable store is no history */ return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.schema !== STORE_SCHEMA) return null;
  if (!parsed.files || typeof parsed.files !== 'object' || Array.isArray(parsed.files)) return null;
  const files = {};
  for (const [file, values] of Object.entries(parsed.files)) {
    if (typeof file !== 'string' || !file) return null;
    const durations = positiveDurations(values);
    if (!durations) return null;
    files[file] = durations.slice(-FILE_SAMPLES);
  }
  const caseDurations = positiveDurations(parsed.caseDurations && parsed.caseDurations.slice(-CASE_SAMPLES));
  if (!caseDurations) return null;
  return { files, caseDurations };
}

// { files: {file: medianMs of its last <=5 totals}, medianCaseMs } | null.
// A file key is inventory-case form (relative to the run's test root), so a
// weight can only ever be claimed by the file it was measured on.
function readBrowserDurationHistory(storePath) {
  const samples = readDurationSamples(storePath);
  if (!samples) return null;
  const files = {};
  for (const [file, durations] of Object.entries(samples.files)) {
    const value = median(durations);
    if (Number.isFinite(value) && value > 0) files[file] = value;
  }
  const medianCaseMs = median(samples.caseDurations);
  if (!Number.isFinite(medianCaseMs) || medianCaseMs <= 0) return null;
  return { files, medianCaseMs };
}

// One entry per observed file: the summed durations of its PASSED results and
// whether any result in it failed, timed out or was interrupted. A file with a
// non-passing result is never recorded (its total is not a cost of work done).
function collectReportDurations(report, testRoot) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) return { ok: false, reason: 'execution report is not an object' };
  if (typeof testRoot !== 'string' || !testRoot) return { ok: false, reason: 'test root is required' };
  const rootDir = report.config && report.config.rootDir;
  const files = new Map();
  const caseDurations = [];
  let usable = true;
  const collectSpec = (spec) => {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) { usable = false; return; }
    let file;
    try { file = core.normalizePath(spec.file, rootDir, testRoot); } catch { usable = false; return; }
    const results = [];
    for (const item of Array.isArray(spec.tests) ? spec.tests : []) {
      if (!item || typeof item !== 'object' || !Array.isArray(item.results)) { usable = false; continue; }
      results.push(...item.results);
    }
    if (!results.length) return;
    const entry = files.get(file) || { passedMs: 0, durations: [], blocked: false };
    for (const result of results) {
      if (FAILURE_STATUSES.has(result && result.status)) { entry.blocked = true; continue; }
      // A result with no measured duration carries no cost evidence: it is not a
      // zero-cost sample, so it contributes no total and no case duration.
      if ((result && result.status) !== PASSED_STATUS || !Number.isFinite(result.duration) || result.duration <= 0) continue;
      entry.passedMs += result.duration;
      entry.durations.push(result.duration);
    }
    files.set(file, entry);
  };
  const visitSuites = (suites) => {
    if (!Array.isArray(suites)) { usable = false; return; }
    for (const suite of suites) {
      if (!suite || typeof suite !== 'object') { usable = false; continue; }
      if (Array.isArray(suite.specs)) for (const spec of suite.specs) collectSpec(spec);
      else if (suite.specs !== undefined) usable = false;
      visitSuites(suite.suites === undefined ? [] : suite.suites);
    }
  };
  visitSuites(report.suites === undefined ? [] : report.suites);
  if (!usable) return { ok: false, reason: 'execution report is malformed or from another test root' };
  // Only a file that passed entirely contributes evidence: its total feeds the
  // file weights, and its case durations feed the median for files with no history.
  const measured = {};
  for (const [file, entry] of files) {
    if (entry.blocked || entry.passedMs <= 0) continue;
    measured[file] = entry.passedMs;
    caseDurations.push(...entry.durations);
  }
  return { ok: true, files: measured, caseDurations };
}

function mergeSamples(previous, recorded) {
  const files = previous ? { ...previous.files } : {};
  for (const [file, total] of Object.entries(recorded.files)) files[file] = [...(files[file] || []), total].slice(-FILE_SAMPLES);
  const caseDurations = [...(previous ? previous.caseDurations : []), ...recorded.caseDurations].slice(-CASE_SAMPLES);
  return { files, caseDurations };
}

function writeSamples(storePath, samples) {
  const body = `${JSON.stringify({ schema: STORE_SCHEMA, files: samples.files, caseDurations: samples.caseDurations }, null, 2)}\n`;
  const temporary = `${storePath}.${crypto.randomUUID()}.tmp`;
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  try {
    fs.writeFileSync(temporary, body, { mode: 0o600 });
    fs.renameSync(temporary, storePath);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* expected: best-effort cleanup of a temp file whose write already failed */ }
    throw error;
  }
}

// Appends this run's per-file totals (restricted to files with no failed,
// timed-out or interrupted result) to the store, keeping the last FILE_SAMPLES
// totals per file and the last CASE_SAMPLES case durations. Returns
// { ok: true, recorded: [file...], store }, or { ok: false, reason } when the
// report cannot be attributed to this run's test root; a write failure throws.
function recordBrowserDurations(storePath, report, { testRoot } = {}) {
  const recorded = collectReportDurations(report, testRoot);
  if (!recorded.ok) return recorded;
  const store = String(storePath);
  if (!Object.keys(recorded.files).length) return { ok: true, recorded: [], store };
  writeSamples(store, mergeSamples(readDurationSamples(store), recorded));
  return { ok: true, recorded: Object.keys(recorded.files).sort(), store };
}

module.exports = {
  STORE_SCHEMA,
  FILE_SAMPLES,
  CASE_SAMPLES,
  defaultDurationStorePath,
  readBrowserDurationHistory,
  recordBrowserDurations,
};
