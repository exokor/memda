#!/usr/bin/env node
'use strict';

// A test that waits on a REAL `fs.watch` delivery
// must not report PASS or FAIL when the HOST is the thing that is broken.
//
// A degraded fseventsd makes `fs.watch` silently drop events, so an ordinary red test can
// really be a host fault that the verdict does not show.
//
// `requireHostFsEvents(t)` is the first statement of a test that needs delivery:
//
//   const { requireHostFsEvents } = require('../../../bin/host-precondition.js');
//   test('...', async (t) => {
//     if (!(await requireHostFsEvents(t))) return;
//     ...
//   });
//
//   ok | unsupported -> resolves true and the test runs (a non-darwin host is never
//                       "degraded"; the probe makes no filesystem call at all).
//   degraded         -> resolves FALSE and calls `t.skip(...)`. When
//                       `$CTM_HOST_PRECONDITION_DIR` is set (the gate sets it to
//                       `$GATE_TMP/host-preconditions`) one record per (file, test) is
//                       written there so `report_host_preconditions` can turn the run into
//                       rc 3 (INCONCLUSIVE) instead of PASS -- a skip alone would PASS the
//                       gate. The test body returns immediately on false.
//
// The probe never throws, so this helper never throws on a probe failure; only the optional
// record write is guarded, and a failure there is reported on stderr rather than silently
// swallowed (a record that never lands can only make the gate MORE conservative, never
// greener -- but it must be visible).

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { probeFsEvents } = require('./fsevents-probe.js');

const HOST_PRECONDITION_ENV = 'CTM_HOST_PRECONDITION_DIR';
const SKIP_REASON = 'the host fseventsd is unavailable';
// The repo root that owns this file (tools..). Test files live under it, so a `file` field
// is a repo-relative path a reader can open directly.
const REPO_ROOT = path.resolve(__dirname, '..');

// `file` is the test file path relative to the repo root; `t.filePath` is present on
// node:test's TestContext, and `process.argv[1]` is the fallback for an older runtime or a
// hand-rolled context.
function testFileOf(t) {
  const raw = (t && typeof t.filePath === 'string' && t.filePath) || process.argv[1] || '';
  if (!raw) return '';
  return path.relative(REPO_ROOT, path.resolve(raw)).split(path.sep).join('/');
}

function testNameOf(t) {
  return (t && (t.fullName || t.name)) || '';
}

// `-,-,- ms` -- the same encoding tools/fsevents-probe.js prints, so the skip line and the
// gate line name the same observation.
function attemptsSummary(probe) {
  const attempts = Array.isArray(probe && probe.attempts) ? probe.attempts : [];
  if (!attempts.length) return String((probe && probe.verdict) || 'unknown');
  const latencies = attempts.map((a) => (a && a.deliveredMs === null ? '-' : a && a.deliveredMs));
  return `${latencies.join(',')} ms`;
}

function recordPath(dir, file, test) {
  const digest = crypto.createHash('sha1').update(`${file}\0${test}`).digest('hex').slice(0, 16);
  return path.join(dir, `${digest}.json`);
}

function writeRecord(dir, file, test, probe) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const record = {
      file,
      test,
      precondition: 'fsevents',
      probe: { verdict: probe && probe.verdict, attempts: probe && probe.attempts },
      at: probe && typeof probe.at === 'number' ? probe.at : Date.now(),
    };
    fs.writeFileSync(recordPath(dir, file, test), `${JSON.stringify(record, null, 2)}\n`);
  } catch (error) {
    // REPORT, not swallow: the gate can only be more conservative without this record,
    // but a silent failure would hide that the host verdict was never recorded.
    process.stderr.write(`[host-precondition] could not write record to ${dir}: ${(error && error.message) || error}\n`);
  }
}

/**
 * Call first in a test that waits on a real fs.watch event.
 *
 * @param {object} t node:test TestContext (`skip` + `filePath`/`fullName`).
 * @param {{ probe?: Function, env?: object }} [options]
 * @returns {Promise<boolean>} false when the caller must `return` immediately.
 */
async function requireHostFsEvents(t, { probe = probeFsEvents, env = process.env } = {}) {
  const result = await probe();
  if (!result || result.verdict !== 'degraded') return true;
  const file = testFileOf(t);
  const test = testNameOf(t);
  const dir = env && env[HOST_PRECONDITION_ENV];
  if (dir) writeRecord(dir, file, test, result);
  const summary = attemptsSummary(result);
  if (t && typeof t.skip === 'function') {
    t.skip(`host-precondition: fsevents degraded (probe ${summary}); ${SKIP_REASON}`);
  }
  return false;
}

/**
 * Run a delivery wait that already passed the start-of-test probe, and re-probe the host
 * if it fails. The start probe is a snapshot: on a degraded fseventsd (which loses events
 * intermittently) it can pass and deliveries can then be lost mid-test, while the host
 * probe still reads healthy. A failed wait on a host that now probes `degraded` is the
 * instrument failing, not the code: skip + record (INCONCLUSIVE), exactly as at the start.
 * On a healthy re-probe the original error is rethrown unchanged.
 *
 *   if (!(await whileHostFsEvents(t, () => waitFor(...)))) return;
 *
 * @param {object} t node:test TestContext.
 * @param {Function} wait async delivery wait; its rejection is the candidate failure.
 * @param {{ probe?: Function, env?: object }} [options] forwarded to requireHostFsEvents.
 * @returns {Promise<boolean>} false when the host explains the miss and the caller must return.
 */
async function whileHostFsEvents(t, wait, options) {
  try {
    await wait();
    return true;
  } catch (error) {
    if (await requireHostFsEvents(t, options)) throw error;
    return false;
  }
}

module.exports = { requireHostFsEvents, whileHostFsEvents, HOST_PRECONDITION_ENV };
