'use strict';

// Regression test for the refreshLifecycleStatuses two-phase refactor.
//
// The matching loop (O(prompts × execs × words) substring matching) used to run
// INSIDE a single d.transaction(), which pinned the SQLite write lock for tens of
// seconds on the db-owner worker and fail-fasted every main-thread write — most visibly
// the hotkey screenshot INSERT. The fix splits it into: Phase 1 MATCH (pure
// in-memory read/CPU, no lock) then Phase 2 APPLY (a short write-only txn for the
// status UPDATEs). This pins the behavior so the split didn't change WHAT gets
// promoted, only WHEN the lock is held: promotions still compute correctly and
// still persist to the DB.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tempDb = require('../tests/helpers/temp-db');

let tmp;
let previousHome;
let previousDataDir;
let previousMemdaSessionsDir;
let previousDisableDesktop;
let db;
let harvest;

function seedPrompt(title, content, status = 'draft') {
  const info = db.dbFor('prompts').prepare(
    "INSERT INTO prompts (title, content, lifecycle_status) VALUES (?, ?, ?)"
  ).run(title, content, status);
  return info.lastInsertRowid;
}

// Seed a harvested user message for a distinct session. UNIQUE(session_id,
// message_index) means distinct session ids are enough for distinct rows.
function seedExec(sessionIndex, text) {
  const sid = `00000000-0000-4000-8000-${String(sessionIndex).padStart(12, '0')}`;
  db.dbFor('prompt_executions').prepare(
    "INSERT INTO prompt_executions (session_id, message_text, message_index, role, executed_at) VALUES (?, ?, 0, 'user', ?)"
  ).run(sid, text, '2026-05-05T10:00:00Z');
}

function statusOf(id) {
  return db.dbFor('prompts').prepare('SELECT lifecycle_status FROM prompts WHERE id = ?').get(id).lifecycle_status;
}

before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lifecycle-promote-')));
  previousHome = process.env.HOME;
  previousDataDir = process.env.CTM_DATA_DIR;
  previousMemdaSessionsDir = process.env.MEMDA_SESSIONS_DIR;
  previousDisableDesktop = process.env.CTM_DISABLE_CLAUDE_DESKTOP_SESSIONS;
  process.env.HOME = tmp;
  process.env.CTM_DATA_DIR = tmp;
  process.env.MEMDA_SESSIONS_DIR = path.join(tmp, 'empty-memda-sessions');
  process.env.CTM_DISABLE_CLAUDE_DESKTOP_SESSIONS = '1';
  fs.mkdirSync(process.env.MEMDA_SESSIONS_DIR, { recursive: true });

  db = require('../db');
  // Guard against the known incident: never touch a non-isolated (synced) DB.
  tempDb.cloneDb(tmp, { name: "task-manager.db", dbModule: db });
  assert.ok(db.getDbPath().startsWith(tmp), `test DB must be isolated under tmp, got ${db.getDbPath()}`);
  harvest = require('../prompt-harvest');
});

after(() => {
  try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
  if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = previousDataDir;
  if (previousMemdaSessionsDir === undefined) delete process.env.MEMDA_SESSIONS_DIR; else process.env.MEMDA_SESSIONS_DIR = previousMemdaSessionsDir;
  if (previousDisableDesktop === undefined) delete process.env.CTM_DISABLE_CLAUDE_DESKTOP_SESSIONS; else process.env.CTM_DISABLE_CLAUDE_DESKTOP_SESSIONS = previousDisableDesktop;
});

describe('refreshLifecycleStatuses promotion (post-refactor)', () => {
  it('promotes by match count and PERSISTS the change to the DB', () => {
    // 3+ distinct sessions → frequent
    const frequentId = seedPrompt('deploy', 'deploy production database migration script carefully');
    // exactly 1 session → used
    const usedId = seedPrompt('refactor', 'refactor authentication middleware token validation');
    // no matching sessions → stays draft
    const draftId = seedPrompt('lonely', 'completely unrelated phrasing nobody ever typed anywhere');

    // 3 distinct sessions containing >=3 of the "deploy" prompt's long words
    seedExec(1, 'please deploy production database migration now');
    seedExec(2, 'deploy production database migration step two');
    seedExec(3, 'the deploy production migration database run');
    // 1 session matching the "refactor" prompt
    seedExec(4, 'refactor authentication middleware token please');

    const result = harvest.refreshLifecycleStatuses();

    // Persisted status (proves Phase 2 write transaction applied)
    assert.strictEqual(statusOf(frequentId), 'frequent', 'matched in 3+ sessions → frequent');
    assert.strictEqual(statusOf(usedId), 'used', 'matched in exactly 1 session → used');
    assert.strictEqual(statusOf(draftId), 'draft', 'no matches → unchanged draft');

    // Return value reflects the same changes
    const byId = new Map(result.updated.map((u) => [u.id, u]));
    assert.strictEqual(byId.get(frequentId)?.to, 'frequent');
    assert.strictEqual(byId.get(usedId)?.to, 'used');
    assert.ok(!byId.has(draftId), 'unchanged prompt is not reported as updated');
  });

  it('is idempotent — a second run promotes nothing new', () => {
    const second = harvest.refreshLifecycleStatuses();
    assert.strictEqual(second.updated.length, 0, 'no further promotions on a settled set');
  });

  it('never auto-demotes template/archived prompts', () => {
    const tplId = seedPrompt('tpl', 'deploy production database migration script carefully', 'template');
    const arcId = seedPrompt('arc', 'deploy production database migration script carefully', 'archived');
    // matching execs already exist from the first test; run refresh
    harvest.refreshLifecycleStatuses();
    assert.strictEqual(statusOf(tplId), 'template', 'template is manual — never auto-changed');
    assert.strictEqual(statusOf(arcId), 'archived', 'archived is manual — never auto-changed');
  });

  it('budgeted refresh advances a cursor and updates the watermark only after a full pass', () => {
    // prompts/prompt_usage are core-domain, prompt_executions is telemetry — a single
    // multi-statement exec() can only target one physical file, so split by domain
    // (invariant dbFor; no ATTACH, split into per-domain statements).
    db.dbFor('prompts').exec('DELETE FROM prompt_usage; DELETE FROM prompts;');
    db.dbFor('prompt_executions').exec('DELETE FROM prompt_executions;');
    db.setSetting('prompt_lifecycle_refresh_cursor', 0);
    db.dbFor('harvest_state').prepare("UPDATE harvest_state SET last_lifecycle_refresh_at = NULL WHERE id = 1").run();

    const firstId = seedPrompt('first-budgeted', 'first budgeted prompt alpha beta gamma delta');
    const secondId = seedPrompt('second-budgeted', 'second budgeted prompt alpha beta gamma delta');
    const thirdId = seedPrompt('third-budgeted', 'third budgeted prompt alpha beta gamma delta');
    seedExec(101, 'first budgeted prompt alpha beta gamma delta');

    const realNow = Date.now;
    const budgetedRun = () => {
      let calls = 0;
      Date.now = () => (calls++ === 0 ? 0 : 10);
      try {
        return harvest.refreshLifecycleStatuses({ budgetMs: 1 });
      } finally {
        Date.now = realNow;
      }
    };

    const first = budgetedRun();
    assert.strictEqual(first.partial, true);
    assert.strictEqual(first.processedPrompts, 1);
    assert.strictEqual(first.nextCursor, 1);
    assert.strictEqual(db.getSetting('prompt_lifecycle_refresh_cursor', null), 1);
    assert.strictEqual(statusOf(firstId), 'used');
    assert.strictEqual(statusOf(secondId), 'draft');
    assert.strictEqual(harvest.getHarvestState().last_lifecycle_refresh_at, null);

    const second = budgetedRun();
    assert.strictEqual(second.partial, true);
    assert.strictEqual(second.nextCursor, 2);
    assert.strictEqual(db.getSetting('prompt_lifecycle_refresh_cursor', null), 2);
    assert.strictEqual(statusOf(thirdId), 'draft');

    const third = harvest.refreshLifecycleStatuses({ budgetMs: 1000 });
    assert.strictEqual(third.partial, false);
    assert.strictEqual(third.nextCursor, 0);
    assert.strictEqual(db.getSetting('prompt_lifecycle_refresh_cursor', null), 0);
    assert.ok(harvest.getHarvestState().last_lifecycle_refresh_at, 'watermark advances after full lifecycle pass');
  });
});
