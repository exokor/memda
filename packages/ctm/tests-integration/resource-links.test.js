'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dbModule = require('../db');
const resourceLinks = require('../lib/resource-links');
const { handlePromptApi } = require('../api-prompts');
const tempDb = require('../tests/helpers/temp-db');

function initTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resource-links-'));
  const db = tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: dbModule });
  return { db, dir };
}

function closeTempDb(dir) {
  try { dbModule.closeDb(); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

function callPromptApi(pathname) {
  return new Promise(resolve => {
    const res = {
      status: 0,
      headers: null,
      body: '',
      writeHead(status, headers) {
        this.status = status;
        this.headers = headers;
      },
      end(body) {
        this.body = body || '';
        resolve({ status: this.status, headers: this.headers, body: this.body ? JSON.parse(this.body) : null });
      },
    };
    handlePromptApi({ method: 'GET' }, res, new URL(`http://ctm.test${pathname}`));
  });
}

function seedSession() {
  // ctm_sessions/agent_sessions are CORE — route through dbFor() rather than the raw
  // base handle from initDb(), which under the domain split no longer carries them.
  dbModule.dbFor('ctm_sessions').prepare(`
    INSERT INTO ctm_sessions (id, provider, project_path, cwd, title, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('ctm-resource-1', 'codex', '/Users/example-tester/ws/project', '/Users/example-tester/ws/project', 'Fix resource map', '2026-05-16T10:00:00Z');
  dbModule.dbFor('agent_sessions').prepare(`
    INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, project_path, jsonl_path, first_message, model, git_branch, user_msg_count, modified_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'agent-resource-1',
    'ctm-resource-1',
    'codex',
    '/Users/example-tester/ws/project',
    '/Users/example-tester/.codex/sessions/rollout-agent-resource-1.jsonl',
    'Implement a context map',
    'gpt-5.5',
    'main',
    3,
    '2026-05-16T10:01:00Z',
  );
}

test('session resource map resolves CTM id to agent ids, prompt usage, messages, project, and model', () => {
  const { dir } = initTempDb();
  try {
    seedSession();
    const promptId = dbModule.createPrompt({
      title: 'Map session context',
      content: 'Find linked prompts and sessions.',
      context_type: 'meta',
      tags: ['context-map'],
      domain_tags: ['meta'],
    });
    dbModule.dbFor('prompt_usage').prepare('INSERT INTO prompt_usage (prompt_id, session_id, result, used_at) VALUES (?, ?, ?, ?)')
      .run(promptId, 'agent-resource-1', 'success', '2026-05-16T10:02:00Z');
    dbModule.dbFor('prompt_executions').prepare(`
      INSERT INTO prompt_executions (session_id, message_text, message_index, role, project_path, cwd, source, executed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run('agent-resource-1', 'User asked for a context map.', 1, 'user', '/Users/example-tester/ws/project', '/Users/example-tester/ws/project', 'harvested', '2026-05-16T10:03:00Z');

    const ctx = resourceLinks.getResourceContext(dbModule, { type: 'session', id: 'ctm-resource-1', limit: 20 });

    assert.equal(ctx.resource.id, 'ctm-resource-1');
    assert.ok(ctx.resource.meta.agentSessionIds.includes('agent-resource-1'));
    assert.ok(ctx.outgoing.some(link => link.relation === 'owns_agent_session'));
    assert.ok(ctx.outgoing.some(link => link.relation === 'used_prompt' && link.target.id === String(promptId)));
    assert.ok(ctx.outgoing.some(link => link.relation === 'contains_message'));
    assert.ok(ctx.outgoing.some(link => link.relation === 'in_project'));
    assert.ok(ctx.outgoing.some(link => link.relation === 'ran_model'));
    assert.ok(ctx.graph.nodes.some(node => node.key === `prompt:${promptId}`));
    assert.ok(ctx.graph.edges.some(edge => edge.relation === 'used_prompt'));
  } finally {
    closeTempDb(dir);
  }
});

test('session resource map accepts provider-native agent session ids', () => {
  const { dir } = initTempDb();
  try {
    seedSession();

    const ctx = resourceLinks.getResourceContext(dbModule, { type: 'session', id: 'agent-resource-1', limit: 10 });

    assert.equal(ctx.resource.id, 'ctm-resource-1');
    assert.equal(ctx.resource.requestedId, 'agent-resource-1');
  } finally {
    closeTempDb(dir);
  }
});

test('prompt resource map shows parent, children, tags, and usage backlinks', () => {
  const { dir } = initTempDb();
  try {
    seedSession();
    const promptId = dbModule.createPrompt({
      title: 'Reusable Fix Prompt',
      content: 'Fix the session bug.',
      context_type: 'coding',
      tags: ['session', 'debug'],
      domain_tags: ['coding'],
    });
    const childId = dbModule.createPrompt({
      title: 'Follow-up Prompt',
      content: 'Verify the session bug.',
      context_type: 'coding',
      tags: ['verify'],
      domain_tags: ['coding'],
    });
    dbModule.setPromptParent(childId, promptId);
    dbModule.dbFor('prompt_usage').prepare('INSERT INTO prompt_usage (prompt_id, session_id, result, used_at) VALUES (?, ?, ?, ?)')
      .run(promptId, 'agent-resource-1', 'success', '2026-05-16T10:04:00Z');

    const ctx = resourceLinks.getResourceContext(dbModule, { type: 'prompt', id: promptId, limit: 20 });
    const childCtx = resourceLinks.getResourceContext(dbModule, { type: 'prompt', id: childId, limit: 20 });

    assert.equal(ctx.resource.id, String(promptId));
    assert.ok(ctx.outgoing.some(link => link.relation === 'has_child_prompt' && link.target.id === String(childId)));
    assert.ok(childCtx.outgoing.some(link => link.relation === 'child_of' && link.target.id === String(promptId)));
    assert.ok(ctx.outgoing.some(link => link.relation === 'tagged_with' && link.target.label === 'session'));
    assert.ok(ctx.backlinks.some(link => link.relation === 'used_in_session' && link.target.id === 'ctm-resource-1'));
    assert.ok(ctx.graph.edges.some(edge => edge.relation === 'used_prompt'));
  } finally {
    closeTempDb(dir);
  }
});

test('resource views expose recent sessions, prompt reuse, and fidelity signals', () => {
  const { dir } = initTempDb();
  try {
    seedSession();
    const promptId = dbModule.createPrompt({
      title: 'Frequently Used Prompt',
      content: 'Use me often.',
      context_type: 'coding',
      tags: [],
      domain_tags: ['coding'],
    });
    dbModule.dbFor('prompt_usage').prepare('INSERT INTO prompt_usage (prompt_id, session_id, result, used_at) VALUES (?, ?, ?, ?)')
      .run(promptId, 'agent-resource-1', 'success', '2026-05-16T10:05:00Z');

    const views = resourceLinks.getResourceViews(dbModule, { limit: 10 }).views;

    assert.ok(views.find(view => view.id === 'recent-session-map').items.some(item => item.id === 'ctm-resource-1'));
    assert.ok(views.find(view => view.id === 'prompt-reuse').items.some(item => item.id === String(promptId)));
    assert.ok(views.find(view => view.id === 'session-fidelity'));
  } finally {
    closeTempDb(dir);
  }
});

test('resource link API route returns the projected graph', async () => {
  const { dir } = initTempDb();
  try {
    seedSession();

    const response = await callPromptApi('/api/resource-links?type=session&id=ctm-resource-1');

    assert.equal(response.status, 200);
    assert.equal(response.body.resource.id, 'ctm-resource-1');
    assert.ok(response.body.graph.nodes.some(node => node.type === 'agent_session'));
  } finally {
    closeTempDb(dir);
  }
});
