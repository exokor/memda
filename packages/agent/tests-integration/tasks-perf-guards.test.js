'use strict';

// Follow-up: the per-tick budget guards (`maxTasks`/`maxTickMs`/
// `continueDelayMs`, the phase-timing report, the maintenance gate and the
// stale-running/slack-auto-resume passes) were properties of loops/tasks.js'
// `runDueTasks` tick, which was deleted; the `jobs` engine
// (jobs/job-runner.js + jobs/job-dispatch-decision.js) owns dispatch now and is
// covered by tests/job-dispatch-decision.test.js and
// tests-integration/{job-runner,job-store}.test.js.
//
// loops/tasks.js itself was then deleted. Its `isCalendarAccessDeniedError`
// classifier went with the engine (the `jobs` runner has no calendar-sync special
// case), so that case is deleted here rather than stubbed.
//
// The last thing standing was deleted too: the `tasks` table and the brain-level
// due-scan over it (`brain.insertTask` / `brain.getDueTasks`, migration 97), so
// the due-scan case is deleted too. What is left is the bundled calendar skill's
// own access-denial classification, which never lived in loops/tasks.js.
//
// The file keeps its name because the lint baselines
// (lint/test-env-mutation-baseline.json, lint/test-hygiene-baseline.json) key on
// this path and those are ratchets this task may not edit.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

delete process.env.CTM_PROCESS_ROLE;

let tmpDir;
let brain;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-tasks-perf-'));
  process.env.MEMDA_DATA_DIR = tmpDir;
  delete require.cache[require.resolve('../brain')];
  brain = require('../brain');
  brain.closeDb(true);
  brain.initDb(path.join(tmpDir, 'brain.db'));
});

after(() => {
  try { brain.closeDb(true); } catch {}
  delete process.env.MEMDA_DATA_DIR;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

beforeEach(() => {
  const db = brain.getDb();
  db.prepare('DELETE FROM pending_questions').run();
});

test('google calendar sync treats macOS access denial as fail-fast', () => {
  const calendarSkill = require('../skills/_bundled/google-calendar/run');
  assert.equal(calendarSkill._isAccessDeniedError({
    stderr: Buffer.from('{"error":"access_denied","message":"Calendar access denied"}'),
  }), true);
  assert.equal(calendarSkill._isAccessDeniedError(new Error('network timeout')), false);
});
