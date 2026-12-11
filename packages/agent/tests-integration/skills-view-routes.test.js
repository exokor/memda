'use strict';
/**
 * Route tests for the native Skills surface.
 *
 * The Skills view (`public/js/memda/views/skills.js`) reads three things the
 * routes must actually serve:
 *
 *   GET   /api/memda/skills                                   — the catalog,
 *         with `used_by_jobs` (jobs whose `action_kind='skill'` and whose
 *         `action_ref` is the skill NAME) and the last 20 `executions`
 *         (id / started / finished / status / error_class).
 *   GET   /api/memda/skills/:id/executions/:eid/artifact       — the stored
 *         failure body, read from lib/run-artifacts.js; 404 once pruned, and
 *         404 when the execution id belongs to a different skill.
 *   PATCH /api/memda/skills/:id                                — `enabled`,
 *         and nothing else: a skill has no schedule.
 *   GET   /api/memda/skills/claude-code                        — Claude Code's
 *         own `~/.claude/skills` folders, READ-ONLY, names + descriptions only.
 *
 * Isolation: `$HOME` is a fresh temp dir created in `before()` BEFORE
 * `../brain` / `../api-memda` are required, so skill-loader's module-load-time
 * dir constants (`~/.memda/skills`, `~/.claude/skills`, ...) all resolve inside
 * it — this file never reads or writes the real home. `MEMDA_DATA_DIR` is
 * pointed at the same temp dir so run-artifacts land there too.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const Database = require('better-sqlite3');

let tmpDir;
let savedHome;
let brain;
let api;
let readDb;
let artifactsRoot;

const SKILL_NAME = 'route-fixture';
const BORROWED_SKILL_NAME = 'borrowed-fixture';
const SKILL_DESCRIPTION = 'A route-test fixture skill for the native Skills view';
// A fixed instant, so `started_at_ms`/`finished_at_ms` are asserted against a
// literal rather than against themselves.
const FAILED_AT_ISO = '2026-10-18T12:00:00.000Z';
const FAILED_AT_MS = Date.parse(FAILED_AT_ISO);

function callApi(method, apiPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    const req = Readable.from(payload ? [Buffer.from(payload)] : []);
    req.method = method;
    req.headers = { 'content-type': 'application/json' };
    req.socket = { remoteAddress: '127.0.0.1' };
    const chunks = [];
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(key, value) { this.headers[key.toLowerCase()] = value; },
      writeHead(status, headers) {
        this.statusCode = status;
        Object.assign(this.headers, headers || {});
      },
      write(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      },
      end(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = text ? JSON.parse(text) : null; } catch (error) { reject(error); return; }
        resolve({ status: this.statusCode, body: parsed });
      },
    };
    try {
      api.handleMemdaApi(req, res, new URL(apiPath, 'http://localhost'));
    } catch (error) {
      reject(error);
    }
  });
}

function writeSkillFolder(dir, frontmatter, body = 'Fixture instructions.') {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), ['---', frontmatter, '---', body].join('\n'));
}

async function loadCatalog() {
  const result = await callApi('GET', '/api/memda/skills');
  assert.equal(result.status, 200);
  return result.body.data;
}

function skillNamed(data, name) {
  return data.find((skill) => skill.name === name);
}

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-skills-view-routes-'));
  savedHome = process.env.HOME;
  // Set BEFORE the requires below: skill-loader resolves its dir constants
  // (including ~/.claude/skills and ~/.memda/skills) at module load.
  process.env.HOME = tmpDir;
  process.env.MEMDA_DATA_DIR = tmpDir;

  brain = require('../brain');
  api = require('../api-memda');
  artifactsRoot = require('../lib/run-artifacts');

  const dbPath = path.join(tmpDir, 'brain.db');
  brain.initDb(dbPath);
  readDb = new Database(dbPath, { readonly: true });
  api._setReadDb(readDb);
  api._setBrain(brain);

  writeSkillFolder(path.join(tmpDir, '.memda', 'skills', SKILL_NAME), [
    `name: ${SKILL_NAME}`,
    `description: ${SKILL_DESCRIPTION}`,
    'trigger:',
    '  type: manual',
  ].join('\n'));
  // A borrowed (Codex) skill folder: the sync never adopts or archives it, so it
  // stays a filesystem-only catalog entry — the view's "Not managed" row.
  writeSkillFolder(path.join(tmpDir, '.codex', 'skills', BORROWED_SKILL_NAME), [
    `name: ${BORROWED_SKILL_NAME}`,
    'description: A borrowed Codex fixture skill',
  ].join('\n'));
});

after(() => {
  try { api._setReadDb(null); } catch { /* expected: best-effort seam reset in teardown */ }
  try { if (readDb) readDb.close(); } catch { /* expected: the readonly handle may already be closed by a failed before() */ }
  try { brain.closeDb(); } catch { /* expected: brain may never have been initialized if before() threw */ }
  if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  delete process.env.MEMDA_DATA_DIR;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('GET /api/memda/skills — used_by_jobs and executions', () => {
  it('lists a skill with the jobs that run it and its last 20 executions', async () => {
    const data = await loadCatalog();
    const skill = skillNamed(data, SKILL_NAME);
    assert.ok(skill, `expected ${SKILL_NAME} in the catalog`);
    assert.equal(skill.ownership, 'owned');
    assert.deepEqual(skill.used_by_jobs, [], 'no job names this skill yet');
    assert.deepEqual(skill.executions, []);

    const job = brain.createJob({
      name: 'fixture job',
      action_kind: 'skill',
      action_ref: SKILL_NAME,
      trigger_kind: 'interval',
      trigger_spec: 'every 1h',
    });
    // A job that targets a DIFFERENT skill must not show up here.
    brain.createJob({
      name: 'other job',
      action_kind: 'skill',
      action_ref: 'some-other-skill',
      trigger_kind: 'interval',
      trigger_spec: 'every 1h',
    });

    const artifactPath = artifactsRoot.writeRunArtifact({
      kind: 'skill',
      id: 'route-artifact',
      error: 'skill timed out after 300000ms',
      output: 'partial output line',
    });
    const failed = brain.insertSkillExecution({
      skill_id: skill.id,
      status: 'failed',
      duration_ms: 300000,
      error_class: 'timeout',
      artifact_path: artifactPath,
    });
    // `created_at` defaults to second-granularity `datetime('now')`, so pin the
    // instants: the failed run is the NEWEST, then 25 successes a minute apart —
    // the 6 oldest fall outside the route's 20-row window.
    const stamp = brain.getDb().prepare('UPDATE skill_executions SET created_at = ? WHERE id = ?');
    stamp.run(FAILED_AT_ISO, failed.id);
    for (let i = 0; i < 25; i += 1) {
      const execution = brain.insertSkillExecution({ skill_id: skill.id, status: 'succeeded', duration_ms: 10 });
      stamp.run(new Date(FAILED_AT_MS - (i + 1) * 60_000).toISOString(), execution.id);
    }

    const withJobs = skillNamed(await loadCatalog(), SKILL_NAME);
    assert.deepEqual(withJobs.used_by_jobs, [{ id: job.id, name: 'fixture job' }]);
    assert.equal(withJobs.executions.length, 20, 'the route caps each skill at 20 executions');
    const failedRow = withJobs.executions.find((execution) => execution.id === failed.id);
    assert.ok(failedRow, 'the failed execution is the newest, so it is in the window');
    // The view renders one line per execution from exactly these six fields.
    assert.deepEqual(failedRow, {
      id: failed.id,
      status: 'failed',
      error_class: 'timeout',
      duration_ms: 300000,
      started_at_ms: FAILED_AT_MS,
      finished_at_ms: FAILED_AT_MS + 300000,
    });
    const succeeded = withJobs.executions.find((execution) => execution.status === 'succeeded');
    assert.equal(succeeded.error_class, null);
    assert.equal(succeeded.finished_at_ms, succeeded.started_at_ms + 10);
    // The oldest execution was dropped, not just reordered.
    const ids = new Set(withJobs.executions.map((execution) => execution.id));
    assert.equal(ids.has(brain.getDb()
      .prepare('SELECT id FROM skill_executions ORDER BY created_at ASC LIMIT 1')
      .get().id), false);
  });

  // The brain read worker forces `view: 'meta'` on listSkillExecutions
  // (workers/brain-read-worker.js BASIC_VIEW_CALLS), so the meta projection —
  // not `SELECT *` — is what the live view sees. It must carry error_class
  // (observed on dev: every failure rendered with no class before this pin).
  it('the meta projection the read worker uses carries error_class and artifact_path', async () => {
    const skill = brain.getSkillByName(SKILL_NAME);
    const rows = brain.listSkillExecutions({ skill_id: skill.id, view: 'meta', limit: 50 });
    const failed = rows.find((row) => row.status === 'failed');
    assert.equal(failed.error_class, 'timeout');
    assert.match(failed.artifact_path, /route-artifact\.log$/);

    // A default `created_at` is zoneless UTC (datetime('now')); it must read as UTC.
    const { executionSummary } = require('../http/skills-api');
    const zoneless = executionSummary({ id: 'x', status: 'failed', created_at: '2020-01-02 03:04:05', duration_ms: 5 });
    assert.equal(zoneless.started_at_ms, Date.UTC(2020, 0, 2, 3, 4, 5));
    assert.equal(zoneless.finished_at_ms, Date.UTC(2020, 0, 2, 3, 4, 5) + 5);

    const res = await callApi('GET', `/api/memda/skills/${skill.id}/executions?limit=5`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data[0].error_class, 'timeout', 'the newest execution is the failed one');
  });

  it('gives a filesystem-only (borrowed) entry no executions and no jobs', async () => {
    const data = await loadCatalog();
    const borrowed = data.find((skill) => skill.name === BORROWED_SKILL_NAME);
    assert.ok(borrowed, 'the borrowed folder is listed from disk alone');
    assert.equal(borrowed.id, `filesystem:codex-user:${BORROWED_SKILL_NAME}`);
    assert.equal(borrowed.ownership, 'borrowed');
    assert.equal(borrowed.enabled, 0, 'a borrowed entry is never enabled by the sync');
    assert.deepEqual(borrowed.executions, [], 'no DB row, so no execution history');
    assert.deepEqual(borrowed.used_by_jobs, []);
    // No row was created for it: a borrowed skill is not adopted.
    assert.equal(brain.getSkillByName(BORROWED_SKILL_NAME), null);
  });
});

describe('GET /api/memda/skills/:id/executions/:eid/artifact', () => {
  it('returns the stored failure text for the skill that owns the execution', async () => {
    const skill = skillNamed(await loadCatalog(), SKILL_NAME);
    const artifactPath = artifactsRoot.writeRunArtifact({
      kind: 'skill',
      id: 'route-artifact-200',
      error: 'boom: ECONNREFUSED',
    });
    const execution = brain.insertSkillExecution({
      skill_id: skill.id,
      status: 'failed',
      error_class: 'internal',
      artifact_path: artifactPath,
    });

    const result = await callApi('GET', `/api/memda/skills/${skill.id}/executions/${execution.id}/artifact`);
    assert.equal(result.status, 200);
    assert.match(result.body.text, /boom: ECONNREFUSED/);
  });

  it('404s when the execution carries no artifact path', async () => {
    const skill = skillNamed(await loadCatalog(), SKILL_NAME);
    const execution = brain.insertSkillExecution({ skill_id: skill.id, status: 'failed' });
    const result = await callApi('GET', `/api/memda/skills/${skill.id}/executions/${execution.id}/artifact`);
    assert.equal(result.status, 404);
    assert.equal(result.body.error, 'not_found');
  });

  it('404s when the artifact file has been pruned, not 500', async () => {
    const skill = skillNamed(await loadCatalog(), SKILL_NAME);
    const artifactPath = artifactsRoot.writeRunArtifact({
      kind: 'skill', id: 'route-artifact-pruned', error: 'gone',
    });
    const execution = brain.insertSkillExecution({
      skill_id: skill.id, status: 'failed', artifact_path: artifactPath,
    });
    fs.rmSync(artifactPath);

    const result = await callApi('GET', `/api/memda/skills/${skill.id}/executions/${execution.id}/artifact`);
    assert.equal(result.status, 404);
    assert.match(result.body.message, /no artifact for execution/);
  });

  it('404s when the execution id belongs to a different skill', async () => {
    const skill = skillNamed(await loadCatalog(), SKILL_NAME);
    const other = brain.insertSkill({
      name: 'other-skill', description: SKILL_DESCRIPTION, prompt_template: 'x',
    });
    const artifactPath = artifactsRoot.writeRunArtifact({
      kind: 'skill', id: 'route-artifact-crossover', error: 'cross',
    });
    const execution = brain.insertSkillExecution({
      skill_id: other.id, status: 'failed', artifact_path: artifactPath,
    });

    const result = await callApi('GET', `/api/memda/skills/${skill.id}/executions/${execution.id}/artifact`);
    assert.equal(result.status, 404, 'an execution id is not a capability');
  });

  it('404s (never 500) when the stored path escapes the artifacts root', async () => {
    const skill = skillNamed(await loadCatalog(), SKILL_NAME);
    const outside = path.join(os.tmpdir(), `outside-${process.pid}.log`);
    fs.writeFileSync(outside, 'should never be served');
    const execution = brain.insertSkillExecution({
      skill_id: skill.id, status: 'failed', artifact_path: outside,
    });
    try {
      const result = await callApi('GET', `/api/memda/skills/${skill.id}/executions/${execution.id}/artifact`);
      assert.equal(result.status, 404);
      assert.equal(result.body.error, 'not_found');
      assert.ok(!String(result.body.text || '').includes('should never be served'));
    } finally {
      fs.rmSync(outside, { force: true });
    }
  });

  it('404s for an unknown execution id', async () => {
    const skill = skillNamed(await loadCatalog(), SKILL_NAME);
    const result = await callApi('GET', `/api/memda/skills/${skill.id}/executions/does-not-exist/artifact`);
    assert.equal(result.status, 404);
    assert.equal(result.body.error, 'not_found');
    assert.equal(artifactsRoot.runArtifactsRoot(), path.join(tmpDir, 'run-artifacts'));
  });
});

describe('PATCH /api/memda/skills/:id — enabled, and nothing else', () => {
  it('flips enabled, returns the new state, and clears auto-disable state', async () => {
    const skill = skillNamed(await loadCatalog(), SKILL_NAME);
    brain.updateSkill(skill.id, { auto_disabled_at: '2026-10-01T00:00:00.000Z', auto_disabled_reason: 'auto_disabled' });

    const off = await callApi('PATCH', `/api/memda/skills/${skill.id}`, { enabled: 0 });
    assert.equal(off.status, 200);
    assert.deepEqual(off.body.data, { ok: true, id: skill.id, enabled: 0 });
    assert.equal(brain.getSkill(skill.id).enabled, 0);

    const on = await callApi('PATCH', `/api/memda/skills/${skill.id}`, { enabled: 1 });
    assert.equal(on.status, 200);
    assert.deepEqual(on.body.data, { ok: true, id: skill.id, enabled: 1 });
    const row = brain.getSkill(skill.id);
    assert.equal(row.enabled, 1);
    assert.equal(row.auto_disabled_at, null, 're-enabling clears the auto-disable latch');
    assert.equal(row.auto_disabled_reason, null);
  });

  it('never writes a schedule field — only `enabled` is accepted', async () => {
    const skill = skillNamed(await loadCatalog(), SKILL_NAME);
    const result = await callApi('PATCH', `/api/memda/skills/${skill.id}`, {
      enabled: 1, trigger_config: '{"interval_ms":5000}', trigger_type: 'interval',
    });
    assert.equal(result.status, 200);
    const row = brain.getSkill(skill.id);
    assert.equal(row.trigger_type, 'manual', 'trigger_type from the request body is ignored');
    assert.equal(row.trigger_config, null);
  });

  it('400s when enabled is missing or the body is not JSON', async () => {
    const skill = skillNamed(await loadCatalog(), SKILL_NAME);
    const missing = await callApi('PATCH', `/api/memda/skills/${skill.id}`, { description: 'nope' });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.error, 'enabled is required');

    const garbage = await callApi('PATCH', `/api/memda/skills/${skill.id}`, undefined);
    assert.equal(garbage.status, 400);
  });

  it('404s for an unknown skill id', async () => {
    const result = await callApi('PATCH', '/api/memda/skills/no-such-skill', { enabled: 0 });
    assert.equal(result.status, 404);
    assert.equal(result.body.error, 'Skill not found');
  });
});

describe('GET /api/memda/skills/claude-code — read-only', () => {
  it('lists ~/.claude/skills folders with names and descriptions only', async () => {
    const ccDir = path.join(tmpDir, '.claude', 'skills');
    writeSkillFolder(path.join(ccDir, 'alpha'), [
      'name: alpha-skill',
      'description: Alpha skill from Claude Code',
    ].join('\n'));
    // No frontmatter at all: the folder still lists, under its directory name,
    // with an empty description.
    writeSkillFolder(path.join(ccDir, 'beta'), 'name: beta-skill', 'body');
    fs.writeFileSync(path.join(ccDir, 'beta', 'SKILL.md'), 'not frontmatter at all');
    // A stray file in the skills folder is not a skill.
    fs.writeFileSync(path.join(ccDir, 'notes.txt'), 'ignore me');

    const result = await callApi('GET', '/api/memda/skills/claude-code');
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.data, [
      { name: 'alpha-skill', description: 'Alpha skill from Claude Code', dir: 'alpha' },
      { name: 'beta', description: '', dir: 'beta' },
    ]);
    // Read-only: nothing in the folder was written or removed.
    assert.deepEqual(fs.readdirSync(ccDir).sort(), ['alpha', 'beta', 'notes.txt']);
  });

  it('answers an empty list when Claude Code is not installed', async () => {
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-skills-cc-empty-'));
    const previous = process.env.HOME;
    process.env.HOME = emptyHome;
    try {
      const result = await callApi('GET', '/api/memda/skills/claude-code');
      assert.equal(result.status, 200);
      assert.deepEqual(result.body.data, []);
    } finally {
      process.env.HOME = previous;
      fs.rmSync(emptyHome, { recursive: true, force: true });
    }
  });
});
