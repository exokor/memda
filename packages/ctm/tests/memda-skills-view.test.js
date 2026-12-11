'use strict';

// public/js/memda/views/skills.js
// — the native Skills view — driven through the real DOM shim and a fake ctx.api
// that records every call. No fetch, no globals: the view takes its transport
// from ctx and its DOM from createElement/textContent.
//
// Cases: the two sections; a failed execution row shows its error_class; expand
// fetches /skills/:id/executions/:eid/artifact and renders the text as TEXT (an
// HTML-shaped artifact stays inert); a pruned artifact is a 404 and says so; the
// enabled toggle PATCHes and flips; archived rows are never listed; a
// filesystem-only entry is not toggleable; the ctx.isCurrent() stale-write guard;
// and no schedule/interval control exists anywhere in the view.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const shim = require('./helpers/mr-dom-shim.js');
const SHIM_GLOBALS = ['document', 'window', 'DOMPurify'];
let priorGlobals;
before(() => {
  priorGlobals = SHIM_GLOBALS.map((name) => ({
    name,
    had: Object.prototype.hasOwnProperty.call(globalThis, name),
    value: globalThis[name],
  }));
  shim.installDocument();
});
after(() => {
  for (const { name, had, value } of priorGlobals || []) {
    if (had) globalThis[name] = value;
    else delete globalThis[name];
  }
});

const MemdaSkillsView = require('../public/js/memda/views/skills.js');

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function skill(overrides) {
  return Object.assign({
    id: 'sk_1',
    name: 'morning-briefing',
    description: 'Summarize the overnight backlog',
    enabled: 1,
    ownership: 'owned',
    used_by_jobs: [],
    executions: [],
  }, overrides || {});
}

function execution(overrides) {
  return Object.assign({
    id: 'ex_1',
    status: 'succeeded',
    error_class: null,
    duration_ms: 1500,
    started_at_ms: Date.parse('2026-10-18T07:00:00.000Z'),
    finished_at_ms: Date.parse('2026-10-18T07:00:01.500Z'),
  }, overrides || {});
}

function fakeApi(handler) {
  const calls = [];
  const answer = (method, apiPath, body, opts) => {
    calls.push({ method, path: apiPath, body, opts });
    // A handler that throws is how a failing route is faked: the view must see a
    // rejected promise (the transport never throws synchronously).
    try { return Promise.resolve(handler ? handler(method, apiPath, body) : {}); } catch (error) { return Promise.reject(error); }
  };
  return {
    calls,
    get(apiPath, opts) { return answer('GET', apiPath, undefined, opts); },
    post(apiPath, body, opts) { return answer('POST', apiPath, body, opts); },
    patch(apiPath, body, opts) { return answer('PATCH', apiPath, body, opts); },
    del(apiPath, opts) { return answer('DELETE', apiPath, undefined, opts); },
  };
}

function makeCtx(api) {
  let current = true;
  return {
    api,
    signal: undefined,
    surface: 'desktop',
    params: {},
    isCurrent() { return current; },
    navigate() {},
    refreshBadges() {},
    _setCurrent(value) { current = value; },
  };
}

function mount(api) {
  const ctx = makeCtx(api);
  const container = document.createElement('div');
  const handle = MemdaSkillsView.mount(container, ctx);
  return { container, ctx, handle };
}

function skillRows(container) { return container.querySelectorAll('.md-skills-row'); }

function executionsOf(row) { return row.querySelectorAll('.md-skills-execution'); }

function descendants(node, out) {
  const list = out || [];
  for (const child of node.children || []) { list.push(child); descendants(child, list); }
  return list;
}

test('mount renders the Memda skills with description, used-by jobs and the executions table', async () => {
  const api = fakeApi((method, apiPath) => {
    if (method === 'GET' && apiPath === '/skills') {
      return {
        data: [
          skill({
            id: 'sk_1',
            name: 'morning-briefing',
            description: 'Summarize the overnight backlog',
            used_by_jobs: [{ id: 'job_a', name: 'Morning briefing' }],
            executions: [
              execution({ id: 'ex_ok', status: 'succeeded' }),
              execution({ id: 'ex_bad', status: 'failed', error_class: 'skill_timeout' }),
            ],
          }),
        ],
      };
    }
    if (method === 'GET' && apiPath === '/skills/claude-code') return { data: [] };
    return {};
  });
  const { container } = mount(api);
  await flush();

  const rows = skillRows(container);
  assert.equal(rows.length, 1, 'one Memda skill row');
  assert.equal(rows[0].querySelector('.md-skills-name').textContent, 'morning-briefing');
  assert.equal(rows[0].querySelector('.md-skills-description').textContent, 'Summarize the overnight backlog');
  assert.equal(rows[0].querySelector('.md-skills-used-by').textContent, 'Used by jobs: Morning briefing');

  // Executions are collapsed until the owner asks for them (history is
  // there, but the list stays readable).
  const executions = rows[0].querySelectorAll('.md-skills-executions')[0];
  assert.equal(executions.hidden, true, 'the executions table starts collapsed');
  const expand = rows[0].querySelectorAll('.md-skills-expand')[0];
  expand.onclick();
  const execRows = executionsOf(executions);
  assert.equal(execRows.length, 2, 'both executions are listed after expand');
  assert.equal(execRows[0].querySelector('.md-skills-execution-status').textContent, 'succeeded');
  // The duration figure names itself ("took 1.5 s", spaced unit).
  assert.equal(execRows[0].querySelector('.md-skills-execution-duration').textContent, 'took 1.5 s');
  // The failed row shows its error class, not just "failed".
  assert.equal(execRows[1].querySelector('.md-skills-execution-status').textContent, 'failed · skill_timeout');
});

test('a failed execution fetches the artifact and renders it as inert text', async () => {
  const HTML_ISH = '<img src=x onerror="boom()"> & <b>not bold</b>';
  const api = fakeApi((method, apiPath) => {
    if (method === 'GET' && apiPath === '/skills') {
      return {
        data: [skill({
          executions: [execution({ id: 'ex_bad', status: 'failed', error_class: 'skill_timeout' })],
        })],
      };
    }
    if (method === 'GET' && apiPath === '/skills/claude-code') return { data: [] };
    if (method === 'GET' && apiPath === '/skills/sk_1/executions/ex_bad/artifact') return { text: HTML_ISH };
    return {};
  });
  const { container } = mount(api);
  await flush();

  const row = skillRows(container)[0];
  row.querySelectorAll('.md-skills-expand')[0].onclick();
  const execRow = executionsOf(row.querySelectorAll('.md-skills-executions')[0])[0];
  const showBtn = execRow.querySelectorAll('.md-skills-execution-error-btn')[0];
  assert.ok(showBtn, 'a failed execution offers its output');

  const artifact = execRow.querySelectorAll('.md-skills-execution-artifact')[0];
  assert.equal(artifact.hidden, true);
  showBtn.onclick();
  await flush();

  const artifactCall = api.calls.filter((c) => c.method === 'GET'
    && c.path === '/skills/sk_1/executions/ex_bad/artifact');
  assert.equal(artifactCall.length, 1, 'the artifact is fetched on demand, exactly once');
  assert.equal(artifact.hidden, false);
  // Escaped by construction: the artifact text is a text node, never markup.
  assert.equal(artifact.textContent, HTML_ISH);
  assert.deepEqual(artifact.children, [], 'no element was ever parsed out of the artifact text');
  assert.deepEqual(descendants(container).filter((n) => n.tagName === 'IMG'), [], 'no <img> was created');
  assert.equal(showBtn.textContent, 'Hide output');
});

test('a pruned artifact (404) says so instead of failing the row', async () => {
  const api = fakeApi((method, apiPath) => {
    if (method === 'GET' && apiPath === '/skills') {
      return { data: [skill({ executions: [execution({ id: 'ex_gone', status: 'failed', error_class: 'skill_error' })] })] };
    }
    if (method === 'GET' && apiPath === '/skills/claude-code') return { data: [] };
    if (apiPath === '/skills/sk_1/executions/ex_gone/artifact') {
      const error = new Error('no artifact for execution ex_gone');
      error.status = 404;
      throw error;
    }
    return {};
  });
  const { container } = mount(api);
  await flush();

  const row = skillRows(container)[0];
  row.querySelectorAll('.md-skills-expand')[0].onclick();
  const execRow = executionsOf(row.querySelectorAll('.md-skills-executions')[0])[0];
  execRow.querySelectorAll('.md-skills-execution-error-btn')[0].onclick();
  await flush();

  const artifact = execRow.querySelectorAll('.md-skills-execution-artifact')[0];
  assert.equal(artifact.hidden, false);
  assert.equal(artifact.textContent, 'No output stored (pruned)');
});

test('the enabled toggle PATCHes the skill and flips its label', async () => {
  const api = fakeApi((method, apiPath) => {
    if (method === 'GET' && apiPath === '/skills') return { data: [skill({ enabled: 1 })] };
    if (method === 'GET' && apiPath === '/skills/claude-code') return { data: [] };
    if (method === 'PATCH' && apiPath === '/skills/sk_1') return { data: { ok: true, id: 'sk_1', enabled: 0 } };
    return {};
  });
  const { container } = mount(api);
  await flush();

  const row = skillRows(container)[0];
  const toggle = row.querySelectorAll('.md-skills-toggle')[0];
  assert.equal(toggle.textContent, 'Enabled');
  toggle.onclick();
  await flush();

  const patch = api.calls.filter((c) => c.method === 'PATCH');
  assert.equal(patch.length, 1, 'exactly one PATCH');
  assert.equal(patch[0].path, '/skills/sk_1', 'the skill id is the path segment');
  assert.deepEqual(patch[0].body, { enabled: 0 }, 'only the enabled flag is sent — no schedule field exists');
  assert.equal(toggle.textContent, 'Paused');
  assert.equal(row.dataset.enabled, '0');
});

test('a failed toggle reveals a row error instead of a silent no-op', async () => {
  const api = fakeApi((method, apiPath) => {
    if (method === 'GET' && apiPath === '/skills') return { data: [skill({ enabled: 1 })] };
    if (method === 'GET' && apiPath === '/skills/claude-code') return { data: [] };
    if (method === 'PATCH') throw new Error('boom');
    return {};
  });
  const { container } = mount(api);
  await flush();

  const row = skillRows(container)[0];
  row.querySelectorAll('.md-skills-toggle')[0].onclick();
  await flush();

  const note = row.querySelectorAll('.md-skills-row-error')[0];
  assert.ok(note, 'the row carries its own error line');
  assert.equal(note.hidden, false);
  assert.equal(row.querySelectorAll('.md-skills-toggle')[0].disabled, false, 'the control is usable again');
});

test('archived rows never reach the list, and a filesystem-only entry is not toggleable', async () => {
  const api = fakeApi((method, apiPath) => {
    if (method === 'GET' && apiPath === '/skills') {
      return {
        data: [
          skill({ id: 'sk_live', name: 'live-skill' }),
          skill({ id: 'sk_junk', name: 'borrowed_never_run' , ownership: 'archived', enabled: 0 }),
          skill({ id: 'filesystem:claude:cc-skill', name: 'cc-skill', ownership: 'owned' }),
        ],
      };
    }
    if (method === 'GET' && apiPath === '/skills/claude-code') return { data: [] };
    return {};
  });
  const { container } = mount(api);
  await flush();

  const names = skillRows(container).map((r) => r.querySelector('.md-skills-name').textContent);
  assert.deepEqual(names, ['live-skill', 'cc-skill'], 'the archived junk row is not listed');

  const fsToggle = skillRows(container)[1].querySelectorAll('.md-skills-toggle')[0];
  assert.equal(fsToggle.disabled, true, 'a filesystem-only entry has no row to PATCH');
  assert.equal(fsToggle.textContent, 'Not managed');
});

test('the Claude Code section is a read-only list from /skills/claude-code', async () => {
  const api = fakeApi((method, apiPath) => {
    if (method === 'GET' && apiPath === '/skills') return { data: [skill()] };
    if (method === 'GET' && apiPath === '/skills/claude-code') {
      return { data: [
        { name: 'delegate', description: 'Hand a task to a coding agent', dir: 'delegate' },
        { name: 'zz-last', description: '', dir: 'zz-last' },
      ] };
    }
    return {};
  });
  const { container } = mount(api);
  await flush();

  const ccRows = container.querySelectorAll('.md-skills-cc-row');
  assert.equal(ccRows.length, 2, 'both Claude Code skills are listed');
  assert.equal(ccRows[0].querySelector('.md-skills-cc-name').textContent, 'delegate');
  assert.equal(ccRows[0].querySelector('.md-skills-cc-description').textContent, 'Hand a task to a coding agent');
  // Read-only means read-only: no control of any kind is rendered in that section.
  for (const row of ccRows) {
    assert.equal(row.querySelectorAll('button').length, 0, 'no button in the Claude Code list');
  }
});

test('isCurrent() false drops every stale write', async () => {
  const api = fakeApi((method, apiPath) => {
    if (method === 'GET' && apiPath === '/skills') return { data: [skill()] };
    return {};
  });
  const ctx = makeCtx(api);
  const container = document.createElement('div');
  MemdaSkillsView.mount(container, ctx);
  ctx._setCurrent(false);
  await flush();
  assert.equal(container.querySelectorAll('.md-skills-row').length, 0, 'nothing renders after the view is stale');
});

test('the view ships no schedule/interval field and no legacy editor surface', () => {
  const source = fs.readFileSync(path.join(__dirname, '../public/js/memda/views/skills.js'), 'utf8');
  // The one thing a skill may not carry: a schedule. Schedules live in
  // `jobs`; the view has no field, no default and no request body for one.
  for (const forbidden of ['trigger_config', 'trigger_type', 'interval_ms', 'interval_seconds', 'intervalMs', 'cron', 'normalized_schedule']) {
    assert.equal(source.includes(forbidden), false, `skills.js must not carry "${forbidden}" (no schedules on skills)`);
  }
  for (const forbiddenFn of ['renderSkillsContent(', '_categorizeClaudeSkill(', 'MD.renderSkills(', 'MemdaSkillFacets.']) {
    assert.equal(source.includes(forbiddenFn), false, `skills.js must not call the deleted legacy UI: ${forbiddenFn}`);
  }
});
