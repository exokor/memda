'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const Database = require('better-sqlite3');

process.env.MEMDA_RECOVERY_LOG = '0';

const brain = require('../brain');
const api = require('../api-memda');

let tempDir;
let readDb;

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
        try {
          resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null });
        } catch (error) {
          reject(error);
        }
      },
    };
    try {
      api.handleMemdaApi(req, res, new URL(apiPath, 'http://localhost'));
    } catch (error) {
      reject(error);
    }
  });
}

describe('skill ownership API', () => {
  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-skill-ownership-api-'));
    const dbPath = path.join(tempDir, 'brain.db');
    brain.initDb(dbPath);
    readDb = new Database(dbPath, { readonly: true });
    api._setReadDb(readDb);
    api._setBrain(brain);
  });

  after(() => {
    if (readDb) readDb.close();
    brain.closeDb();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('merges owned, borrowed, and archived entries without body fields', () => {
    const result = api.mergeSkillCatalogForApi({
      dbSkills: [
        {
          id: 'owned-id',
          name: 'owned',
          enabled: 1,
          import_source_tool: 'bundled',
          archived_at: null,
        },
        {
          id: 'archived-id',
          name: 'archived',
          enabled: 0,
          import_source_tool: 'user',
          archived_at: '2026-07-30T12:00:00.000Z',
          archive_reason: 'disk_gone',
          restore_enabled: 1,
        },
      ],
      entries: [
        {
          name: 'owned',
          description: 'Owned filesystem metadata',
          source: 'bundled',
          _ownership: { owned: true },
          instructions: 'must not leak',
        },
        {
          name: 'borrowed',
          description: 'Borrowed filesystem metadata',
          source: 'codex-user',
          filePath: '/codex/borrowed/SKILL.md',
          contentHash: 'borrowed-hash',
          execution: 'agent',
          trigger: { type: 'manual' },
          _ownership: { owned: false },
          instructions: 'must not leak',
        },
      ],
      decisions: {},
    });
    assert.deepEqual(
      Object.fromEntries(result.map(skill => [skill.name, skill.ownership])),
      { archived: 'archived', borrowed: 'borrowed', owned: 'owned' },
    );
    assert.ok(result.every(skill => !Object.hasOwn(skill, 'prompt_template')));
    assert.ok(result.every(skill => !Object.hasOwn(skill, 'instructions')));
  });

  it('restores the durable pre-archive enabled state', async () => {
    const enabled = brain.insertSkill({
      name: 'restore-enabled',
      enabled: 1,
      import_source_tool: 'user',
    });
    brain.updateSkill(enabled.id, {
      enabled: 0,
      archived_at: '2026-07-30T12:00:00.000Z',
      archive_reason: 'disk_gone',
      restore_enabled: 1,
    });
    const disabled = brain.insertSkill({
      name: 'restore-disabled',
      enabled: 0,
      import_source_tool: 'user',
    });
    brain.updateSkill(disabled.id, {
      archived_at: '2026-07-30T12:00:00.000Z',
      archive_reason: 'disk_gone',
      restore_enabled: 0,
    });

    assert.equal((await callApi('POST', `/api/memda/skills/${enabled.id}/restore`)).status, 200);
    assert.equal((await callApi('POST', `/api/memda/skills/${disabled.id}/restore`)).status, 200);

    const restoredEnabled = brain.getSkill(enabled.id);
    const restoredDisabled = brain.getSkill(disabled.id);
    assert.equal(restoredEnabled.enabled, 1);
    assert.equal(restoredDisabled.enabled, 0);
    for (const restored of [restoredEnabled, restoredDisabled]) {
      assert.equal(restored.archived_at, null);
      assert.equal(restored.archive_reason, null);
      assert.equal(restored.restore_enabled, null);
    }
  });

  it('archives without deleting and restores the previous enabled state', async () => {
    const inserted = brain.insertSkill({
      name: 'manual-archive-roundtrip',
      enabled: 1,
      import_source_tool: 'user',
    });

    const archivedResponse = await callApi(
      'POST',
      `/api/memda/skills/${inserted.id}/archive`,
      { reason: 'operator_cleanup' },
    );
    assert.equal(archivedResponse.status, 200);
    const archived = brain.getSkill(inserted.id);
    assert.equal(archived.enabled, 0);
    assert.equal(archived.archive_reason, 'operator_cleanup');
    assert.equal(archived.restore_enabled, 1);

    assert.equal(
      (await callApi('POST', `/api/memda/skills/${inserted.id}/restore`)).status,
      200,
    );
    const restored = brain.getSkill(inserted.id);
    assert.equal(restored.enabled, 1);
    assert.equal(restored.archived_at, null);
  });

  it('treats the legacy DELETE route as archive and preserves the row', async () => {
    const inserted = brain.insertSkill({
      name: 'legacy-delete-archives',
      enabled: 1,
      import_source_tool: 'user',
    });
    const response = await callApi('DELETE', `/api/memda/skills/${inserted.id}`);
    assert.equal(response.status, 200);
    assert.equal(response.body.data.archived, 'legacy-delete-archives');
    const preserved = brain.getSkill(inserted.id);
    assert.ok(preserved);
    assert.equal(preserved.archive_reason, 'legacy_delete_request');
  });

  it('returns archived actions in the ownership report', async () => {
    const archived = brain.insertSkill({
      name: 'ownership-report-archived',
      enabled: 0,
      import_source_tool: 'user',
      archived_at: '2026-07-30T13:00:00.000Z',
      archive_reason: 'disk_gone',
      restore_enabled: 1,
    });
    assert.ok(archived.id);

    const response = await callApi('GET', '/api/memda/skills/ownership-report');
    assert.equal(response.status, 200);
    assert.ok(
      response.body.archived.some(item => (
        item.name === 'ownership-report-archived'
        && item.reason === 'disk_gone'
      )),
    );
    assert.ok(Array.isArray(response.body.repair));
    assert.ok(Array.isArray(response.body.shadowed));
    assert.ok(Array.isArray(response.body.skipped));
  });

  it('keeps archived rows in GET skills and adds ownership to every item', async () => {
    const response = await callApi('GET', '/api/memda/skills');
    assert.equal(response.status, 200);
    assert.ok(response.body.data.length > 0);
    assert.ok(response.body.data.every(skill => (
      ['owned', 'borrowed', 'archived'].includes(skill.ownership)
    )));
    assert.equal(
      response.body.data.find(skill => skill.name === 'ownership-report-archived').ownership,
      'archived',
    );
    assert.ok(response.body.data.every(skill => typeof skill.activity === 'string'));
    assert.ok(response.body.data.every(skill => typeof skill.runnable?.ok === 'boolean'));
    assert.ok(response.body.data.every(skill => Number.isFinite(skill.stats_30d?.runs)));
    assert.ok(response.body.data.every(skill => typeof skill.staleness?.stale === 'boolean'));
    assert.equal(
      response.body.counts.owned
        + response.body.counts.borrowed
        + response.body.counts.archived,
      response.body.data.length,
    );
  });

  it('returns an HTTP error instead of hanging for a missing filesystem-only run', async () => {
    let timeout;
    const timeoutPromise = new Promise((_, reject) => {
      timeout = setTimeout(
        () => reject(new Error('filesystem-only skill run hung')),
        1000,
      );
    });
    const response = await Promise.race([
      callApi('POST', '/api/memda/skills/filesystem-only-missing/run', {}),
      timeoutPromise,
    ]).finally(() => clearTimeout(timeout));
    assert.ok(response.status >= 400 && response.status < 600);
  });

  it('runs a filesystem-only skill addressed by its projected API id', async () => {
    const skillDir = path.join(tempDir, 'filesystem-run-fixture');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'run.js'), 'process.stdout.write("fixture-ok")\n');
    const loader = require('../skills/skill-loader');
    const originalFindSkill = loader.findSkill;
    loader.findSkill = name => name === 'filesystem-run-fixture'
      ? {
          name,
          dir: skillDir,
          entry: 'run.js',
          execution: 'script',
          args: [],
          config: {},
        }
      : originalFindSkill(name);
    try {
      const response = await callApi(
        'POST',
        '/api/memda/skills/filesystem%3Acodex-user%3Afilesystem-run-fixture/run',
        {},
      );
      assert.equal(response.status, 200);
      assert.equal(response.body.data.result, 'fixture-ok');
    } finally {
      loader.findSkill = originalFindSkill;
    }
  });

  it('returns 403 when registry sync origin is not explicitly allowed', async () => {
    const previous = process.env.MEMDA_SKILL_REGISTRY_ALLOWLIST;
    delete process.env.MEMDA_SKILL_REGISTRY_ALLOWLIST;
    try {
      const response = await callApi('POST', '/api/memda/skills/registry/sync', {
        registryUrl: 'https://registry.invalid/index.json',
      });
      assert.equal(response.status, 403);
      assert.match(response.body.error, /allowlist/i);
    } finally {
      if (previous === undefined) delete process.env.MEMDA_SKILL_REGISTRY_ALLOWLIST;
      else process.env.MEMDA_SKILL_REGISTRY_ALLOWLIST = previous;
    }
  });
});
