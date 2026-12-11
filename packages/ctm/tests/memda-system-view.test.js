'use strict';

// public/js/memda/views/system.js —
// the native System view — driven through the real DOM shim and a fake ctx.api that
// records every call. No fetch, no globals: the view takes its transport from ctx and
// its DOM from createElement/textContent.
//
// Cases: the Daemon block (pid / uptime / version / responder / code identity); the
// Scheduler jobs table with its columns and its empty state; the four Maintenance
// buttons, each opening an INLINE CONFIRM and POSTing only after it, with the result
// rendered verbatim as preformatted TEXT; rebuild-source-index defaulting to a dry run
// with an explicit opt-out; the MCP tool-usage table over `?days=30` and its caption;
// hostile server strings staying inert text; the ctx.isCurrent()/unmount() stale-write
// guard; and the absence of the deleted legacy surfaces.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const shim = require('./helpers/mr-dom-shim.js');
shim.installDocument();

const MemdaSystemView = require('../public/js/memda/views/system.js');

function flush(times) {
  const rounds = times || 3;
  let chain = Promise.resolve();
  for (let i = 0; i < rounds; i += 1) chain = chain.then(() => new Promise((resolve) => setImmediate(resolve)));
  return chain;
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
    put(apiPath, body, opts) { return answer('PUT', apiPath, body, opts); },
    patch(apiPath, body, opts) { return answer('PATCH', apiPath, body, opts); },
    del(apiPath, opts) { return answer('DELETE', apiPath, undefined, opts); },
  };
}

// A transport whose answers the test settles by hand, for the stale-write cases.
function deferredApi() {
  const calls = [];
  const pending = [];
  const answer = (method, apiPath, body, opts) => {
    calls.push({ method, path: apiPath, body, opts });
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    pending.push({ method, path: apiPath, resolve, reject, promise });
    return promise;
  };
  return {
    calls,
    pending,
    get(apiPath, opts) { return answer('GET', apiPath, undefined, opts); },
    post(apiPath, body, opts) { return answer('POST', apiPath, body, opts); },
    put(apiPath, body, opts) { return answer('PUT', apiPath, body, opts); },
    patch(apiPath, body, opts) { return answer('PATCH', apiPath, body, opts); },
    del(apiPath, opts) { return answer('DELETE', apiPath, undefined, opts); },
  };
}

function makeCtx(api) {
  let current = true;
  return {
    api,
    signal: { aborted: false },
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
  const handle = MemdaSystemView.mount(container, ctx);
  return { container, ctx, handle };
}

function systemPayload(overrides) {
  return Object.assign({
    daemon: {
      pid: 4321,
      uptime: 90_061, // 1d 1h 1m
      version: '1.2.3',
      responder_mode: 'active',
      responder_source: 'kv',
      code: {
        boot_sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        head_sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        build_hash: 'build-1',
        disk_build_hash: 'build-2',
        stale: true,
      },
    },
    scheduler: [
      {
        name: 'brain-purge',
        pool: 'maintenance',
        last_run_at: 1_700_000_000_000,
        last_ok_at: 1_699_999_000_000,
        next_eligible_at: Date.now() + 60_000,
        consecutive_failures: 2,
        last_error: 'boom',
      },
      {
        name: 'never-run',
        pool: null,
        last_run_at: null,
        last_ok_at: null,
        next_eligible_at: null,
        consecutive_failures: 0,
        last_error: null,
      },
    ],
  }, overrides || {});
}

function usagePayload() {
  return {
    since_day: '2026-09-19',
    rows: [
      { tool: 'memda_context_hint', calls: 30, errors: 0, total_ms: 3000, avg_ms: 100 },
      { tool: 'ask_memda', calls: 10, errors: 5, total_ms: 62_500, avg_ms: 6250 },
    ],
  };
}

// The default handler answers the two reads the view performs on mount.
function defaultHandler(method, apiPath) {
  if (apiPath === '/system') return systemPayload();
  if (apiPath.indexOf('/mcp/usage') === 0) return usagePayload();
  return {};
}

function defRows(container) {
  return container.querySelectorAll('.md-system-def');
}

function defMap(container) {
  const out = {};
  for (const row of defRows(container)) {
    const cells = (row.children || []).filter((child) => child.tagName === 'span');
    if (cells.length === 2) out[cells[0].textContent] = cells[1].textContent;
  }
  return out;
}

function actionItem(container, id) {
  return container.querySelectorAll('.md-system-action').find(
    (item) => item.getAttribute('data-action') === id
  );
}

function cellTexts(row) {
  return (row.children || []).map((cell) => cell.textContent);
}

test('the Daemon block renders the fields from GET /system', async () => {
  const api = fakeApi(defaultHandler);
  const { container } = mount(api);
  await flush();

  assert.deepEqual(api.calls.map((call) => call.method + ' ' + call.path).sort(), [
    'GET /mcp/usage?days=30',
    'GET /system',
  ]);

  const daemon = defMap(container);
  assert.equal(daemon.PID, '4321');
  assert.equal(daemon.Uptime, '1d 1h 1m', 'uptime seconds read as 1d 1h 1m');
  assert.equal(daemon.Version, '1.2.3');
  assert.equal(daemon.Responder, 'active (kv)', 'the mode carries the rung that decided it');
  assert.equal(daemon['Boot SHA'], 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  assert.equal(daemon['Head SHA'], 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
  assert.equal(daemon['Build hash'], 'build-1');
  assert.equal(daemon['Disk build hash'], 'build-2');
  assert.equal(daemon['Code stale'], 'yes');
});

test('the Scheduler table renders one row per job with the expected columns', async () => {
  const api = fakeApi(defaultHandler);
  const { container } = mount(api);
  await flush();

  const table = container.querySelectorAll('.md-system-scheduler-table')[0];
  const headRow = table.children[0].children[0];
  assert.deepEqual(headRow.children.map((th) => th.textContent),
    ['Job', 'Pool', 'Last run', 'Last ok', 'Next eligible', 'Failures', 'Last error']);

  const rows = container.querySelectorAll('.md-system-scheduler-row');
  assert.equal(rows.length, 2);
  const first = cellTexts(rows[0]);
  assert.equal(first[0], 'brain-purge');
  assert.equal(first[1], 'maintenance');
  assert.match(first[2], /^.*\(.*ago\)$/, 'last run is a local instant with a relative suffix');
  assert.match(first[3], /^.*\(.*ago\)$/, 'last ok is a local instant with a relative suffix');
  assert.match(first[4], /\(in .*\)$/, 'next eligible is still ahead');
  assert.equal(first[5], '2');
  assert.equal(first[6], 'boom');

  const second = cellTexts(rows[1]);
  assert.equal(second[0], 'never-run');
  assert.equal(second[1], '—', 'a missing pool is a dash, never "null"');
  assert.equal(second[3], '—', 'an unset last-ok is a dash');
  assert.equal(second[5], '0');
  assert.equal(second[6], '—');

  // The in-memory caveat for the last-ok column is stated on the surface.
  const note = container.querySelectorAll('.md-system-note');
  assert.equal(note.length, 1);
  assert.match(note[0].textContent, /in-memory/);
});

test('the Scheduler section says so when no jobs are running', async () => {
  const api = fakeApi((method, apiPath) => (apiPath === '/system' ? systemPayload({ scheduler: [] }) : usagePayload()));
  const { container } = mount(api);
  await flush();

  assert.equal(container.querySelectorAll('.md-system-scheduler-row').length, 0);
  const states = container.querySelectorAll('.md-system-state');
  assert.ok(states.some((line) => /No scheduler jobs are running/.test(line.textContent)));
});

test('the four Maintenance actions are the four the route owns', async () => {
  const api = fakeApi(defaultHandler);
  const { container } = mount(api);
  await flush();

  const ids = container.querySelectorAll('.md-system-action').map((item) => item.getAttribute('data-action'));
  assert.deepEqual(ids, ['rebuild-source-index', 'repair-scan', 'dedup-scan', 'export-brain']);
});

test('each Maintenance action opens an inline confirm and POSTs only after confirming', async () => {
  const api = fakeApi((method, apiPath) => {
    if (method === 'POST') return { data: { ok: true, echoed: apiPath } };
    return defaultHandler(method, apiPath);
  });
  const { container } = mount(api);
  await flush();

  const item = actionItem(container, 'dedup-scan');
  const runButton = item.querySelector('.md-system-action-run');
  const confirm = item.querySelector('.md-system-action-confirm');
  const result = item.querySelector('.md-system-result');

  assert.equal(confirm.hidden, true, 'the confirm starts closed');
  assert.equal(result.hidden, true, 'no result before running');

  runButton.onclick();
  assert.equal(confirm.hidden, false, 'Run opens the inline confirm');
  assert.equal(api.calls.filter((call) => call.method === 'POST').length, 0, 'opening the confirm sends nothing');

  item.querySelector('.md-system-confirm-cancel').onclick();
  assert.equal(confirm.hidden, true, 'Cancel closes it without a request');
  assert.equal(api.calls.filter((call) => call.method === 'POST').length, 0);

  runButton.onclick();
  item.querySelector('.md-system-confirm-go').onclick();
  await flush();

  const posts = api.calls.filter((call) => call.method === 'POST');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].path, '/system/maintenance/dedup-scan');
  assert.deepEqual(posts[0].body, { confirm: true }, 'a read-only action sends only the confirm');
  assert.equal(result.hidden, false);
  assert.deepEqual(JSON.parse(result.textContent), { ok: true, echoed: '/system/maintenance/dedup-scan' });
  assert.equal(result.children.length, 0, 'the result is TEXT, not markup');

  // The other three go to their own route, each with confirm: true.
  for (const id of ['repair-scan', 'export-brain']) {
    const other = actionItem(container, id);
    other.querySelector('.md-system-action-run').onclick();
    other.querySelector('.md-system-confirm-go').onclick();
  }
  await flush();
  const paths = api.calls.filter((call) => call.method === 'POST').map((call) => call.path);
  assert.deepEqual(paths, [
    '/system/maintenance/dedup-scan',
    '/system/maintenance/repair-scan',
    '/system/maintenance/export-brain',
  ]);
});

test('rebuild-source-index defaults to a DRY RUN and the opt-out is explicit', async () => {
  const api = fakeApi((method, apiPath) => (method === 'POST' ? { data: { dry_run: true } } : defaultHandler(method, apiPath)));
  const { container } = mount(api);
  await flush();

  const item = actionItem(container, 'rebuild-source-index');
  item.querySelector('.md-system-action-run').onclick();

  const checkbox = item.querySelector('.md-system-confirm-dryrun-input');
  assert.equal(checkbox.checked, true, 'the flag is checked by default');
  const go = item.querySelector('.md-system-confirm-go');
  assert.equal(go.textContent, 'Run dry run');

  go.onclick();
  await flush();
  assert.deepEqual(
    api.calls.filter((call) => call.method === 'POST').map((call) => call.body),
    [{ confirm: true, dry_run: true }],
    'the default never writes'
  );

  // Unchecking it means "do it for real", and the button says so.
  checkbox.checked = false;
  checkbox.onchange();
  assert.equal(go.textContent, 'Run for real');
  go.onclick();
  await flush();
  const bodies = api.calls.filter((call) => call.method === 'POST').map((call) => call.body);
  assert.deepEqual(bodies[1], { confirm: true, dry_run: false });
});

test('a confirmed action that the route refuses reports the message next to the button', async () => {
  const api = fakeApi((method, apiPath) => {
    if (method === 'POST') throw new Error('confirmation_required: send { "confirm": true }');
    return defaultHandler(method, apiPath);
  });
  const { container } = mount(api);
  await flush();

  const item = actionItem(container, 'repair-scan');
  item.querySelector('.md-system-action-run').onclick();
  item.querySelector('.md-system-confirm-go').onclick();
  await flush();

  const result = item.querySelector('.md-system-result');
  assert.equal(result.hidden, false);
  assert.equal(result.textContent, 'Failed: confirmation_required: send { "confirm": true }');
  assert.equal(item.querySelector('.md-system-confirm-go').disabled, false, 'the button is usable again');
});

test('the MCP tool usage table reads ?days=30 and captions the window', async () => {
  const api = fakeApi(defaultHandler);
  const { container } = mount(api);
  await flush();

  assert.equal(container.querySelectorAll('.md-system-usage-caption')[0].textContent,
    'Since 2026-09-19 — the last 30 days.');

  const rows = container.querySelectorAll('.md-system-usage-row');
  assert.equal(rows.length, 2);
  assert.deepEqual(cellTexts(rows[0]), ['memda_context_hint', '30', '0', '3 s', '100 ms']);
  assert.deepEqual(cellTexts(rows[1]), ['ask_memda', '10', '5', '1m 3s', '6.3 s']);

  // Both time columns must be named as times.
  const usageTable = container.querySelectorAll('.md-system-usage-table')[0];
  assert.deepEqual(usageTable.children[0].children[0].children.map((th) => th.textContent),
    ['Tool', 'Calls', 'Errors', 'Total time', 'Average time']);
});

test('the usage table says so when the window is empty', async () => {
  const api = fakeApi((method, apiPath) => (apiPath.indexOf('/mcp/usage') === 0
    ? { since_day: '2026-09-19', rows: [] }
    : systemPayload()));
  const { container } = mount(api);
  await flush();

  assert.equal(container.querySelectorAll('.md-system-usage-row').length, 0);
  const states = container.querySelectorAll('.md-system-state');
  assert.ok(states.some((line) => line.textContent === 'No MCP tool calls in this window.'));
});

test('hostile server strings stay inert text, in every section', async () => {
  const hostile = '<img src=x onerror="alert(1)">';
  const api = fakeApi((method, apiPath) => {
    if (apiPath === '/system') {
      return systemPayload({
        scheduler: [{
          name: hostile,
          pool: hostile,
          last_run_at: null,
          last_ok_at: null,
          next_eligible_at: null,
          consecutive_failures: 1,
          last_error: hostile,
        }],
      });
    }
    if (apiPath.indexOf('/mcp/usage') === 0) {
      return { since_day: hostile, rows: [{ tool: hostile, calls: 1, errors: 0, total_ms: 1, avg_ms: 1 }] };
    }
    return { data: { error: hostile } };
  });
  const { container } = mount(api);
  await flush();

  const row = container.querySelectorAll('.md-system-scheduler-row')[0];
  assert.equal(cellTexts(row)[0], hostile, 'the raw string is the text');
  assert.equal((row.children[0].children || []).length, 0, 'and it became no element');
  assert.equal(cellTexts(row)[6], hostile);

  const usage = container.querySelectorAll('.md-system-usage-row')[0];
  assert.equal(cellTexts(usage)[0], hostile);
  assert.equal((usage.children[0].children || []).length, 0);
  assert.equal(container.querySelectorAll('.md-system-usage-caption')[0].textContent,
    'Since ' + hostile + ' — the last 30 days.');
});

test('Refresh re-reads both routes; unmount() drops the late answer', async () => {
  const api = deferredApi();
  const { container, ctx, handle } = mount(api);
  await flush(0);

  assert.deepEqual(api.calls.map((call) => call.path), ['/system', '/mcp/usage?days=30']);
  assert.ok(api.calls.every((call) => call.opts && call.opts.signal), 'every read carries ctx.signal');

  container.querySelector('.md-system-refresh').onclick();
  assert.equal(api.calls.length, 4, 'Refresh re-reads the daemon and the usage table');
  assert.deepEqual(api.calls.map((call) => call.path), ['/system', '/mcp/usage?days=30', '/system', '/mcp/usage?days=30']);

  // Settle only the FIRST system read; the refresh generation owns the DOM.
  api.pending[0].resolve(systemPayload());
  await flush();
  assert.equal(defRows(container).length, 0, 'a stale read never paints');

  api.pending[2].resolve(systemPayload());
  await flush();
  assert.equal(defRows(container).length, 9, 'the newest read paints');

  // After unmount, a response that lands is dropped too.
  ctx._setCurrent(false);
  handle.unmount();
  api.pending[3].resolve(usagePayload());
  await flush();
  assert.equal(container.querySelectorAll('.md-system-usage-row').length, 0, 'unmounted views write nothing');
});

test('the daemon block reports a failed read in place', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath === '/system') throw new Error('read pool unavailable');
    return usagePayload();
  });
  const { container } = mount(api);
  await flush();

  const states = container.querySelectorAll('.md-system-state').map((line) => line.textContent);
  assert.ok(states.some((line) => line === 'Could not read the daemon status: read pool unavailable'));
  // The usage section is independent: one failed read does not blank the other.
  assert.equal(container.querySelectorAll('.md-system-usage-row').length, 2);
});

test('the view is the shell view "system" and carries no legacy renderer', () => {
  assert.equal(MemdaSystemView.id, 'system');
  assert.equal(MemdaSystemView.title, 'System');
  assert.equal(typeof MemdaSystemView.mount, 'function');
  assert.equal(MemdaSystemView.renderStatus, undefined);
  assert.equal(MemdaSystemView.renderHealth, undefined);
  assert.equal(MemdaSystemView.renderEval, undefined);
  assert.equal(MemdaSystemView.renderSchedulerCard, undefined);
});
