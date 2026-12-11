'use strict';
// The usage page reads the usage-ledger read model (schema_version 3) and nothing
// else. One payload in, three tabs and a paged calls list out; a schema-1/2 payload says so.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const view = require('../public/js/session-usage-view.js');

const PUBLIC = path.join(__dirname, '..', 'public');
const fmt = require('../public/js/usage-format.js');

// --- fixture ---------------------------------------------------------------------------
// Two provider sessions: the CTM session's own Claude root, plus a delegated Codex worker.
// Three prompts; one subagent with an EMPTY prompt_id that inherits its spawn prompt; a
// nested subagent under it; one lower-bound output row; one unpriced row; one unlinked row.
function fixture(over = {}) {
  const self = 'claude-root';
  const codex = 'codex-root';
  return Object.assign({
    schema_version: 3,
    session_id: 'ctm-1',
    scope: {
      provider_sessions: [
        { session_id: self, provider: 'claude', ctm_session_id: 'ctm-1', role: 'self' },
        { session_id: codex, provider: 'codex', ctm_session_id: 'ctm-2', role: 'delegated' },
      ],
      delegated_ctm_sessions: ['ctm-2'],
    },
    coverage: { files_total: 3, files_current: 2, files_error: 1, bytes_total: 10, bytes_read: 10, skipped_lines: 4,
      backfill: { status: 'running', filesDone: 1, filesTotal: 4 } },
    rollup: [
      { session_id: self, prompt_id: 'p-new', agent_id: '', model: 'claude-sonnet-5', calls: 2, input: 100, output: 20, output_lower_bound: 0,
        cache_read: 5, cache_write_5m: 2, cache_write_1h: 1, reasoning: 0, cost_micros: 1500000, unpriced_calls: 0, first_ts: 3000, last_ts: 3100 },
      { session_id: self, prompt_id: 'p-new', agent_id: '', model: 'claude-opus-5', calls: 1, input: 50, output: 10, output_lower_bound: 1,
        cache_read: 1, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0, cost_micros: 250000, unpriced_calls: 0, first_ts: 3000, last_ts: 3000 },
      { session_id: self, prompt_id: 'p-old', agent_id: '', model: 'claude-sonnet-5', calls: 1, input: 10, output: 4, output_lower_bound: 0,
        cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0, cost_micros: 100000, unpriced_calls: 0, first_ts: 1000, last_ts: 1000 },
      { session_id: self, prompt_id: '', agent_id: 'sub-1', model: 'claude-sonnet-5', calls: 3, input: 30, output: 6, output_lower_bound: 0,
        cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0, cost_micros: 60000, unpriced_calls: 0, first_ts: 2000, last_ts: 2000 },
      { session_id: self, prompt_id: '', agent_id: 'sub-2', model: 'claude-sonnet-5', calls: 1, input: 5, output: 1, output_lower_bound: 0,
        cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0, cost_micros: 10000, unpriced_calls: 0, first_ts: 1500, last_ts: 1500 },
      { session_id: self, prompt_id: '', agent_id: '', model: null, calls: 1, input: 8, output: 2, output_lower_bound: 0,
        cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0, cost_micros: null, unpriced_calls: 1, first_ts: 500, last_ts: 500 },
      { session_id: codex, prompt_id: 'p-new', agent_id: '', model: 'gpt-6.1', calls: 2, input: 40, output: 8, output_lower_bound: 0,
        cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0, cost_micros: 400000, unpriced_calls: 0, first_ts: 3000, last_ts: 3000 },
    ],
    rollup_truncated: false,
    prompts: [
      { session_id: self, prompt_id: 'p-new', ts: 3000, preview: 'Newest prompt' },
      { session_id: self, prompt_id: 'p-mid', ts: 2000, preview: 'Spawned parent prompt' },
      { session_id: self, prompt_id: 'p-old', ts: 1000, preview: null },
    ],
    agents: [
      { session_id: self, agent_id: 'sub-1', parent_agent_id: '', parent_tool_use_id: 'tool-1', agent_type: 'Explore', description: 'Scans files', spawn_prompt_id: 'p-mid' },
      { session_id: self, agent_id: 'sub-2', parent_agent_id: 'sub-1', parent_tool_use_id: 'tool-2', agent_type: 'general-purpose', description: 'Nested child', spawn_prompt_id: 'p-mid' },
    ],
    reported: [{ session_id: self, total_cost_usd: 1.9, model_usage: {} }],
    price_version: 'v1',
  }, over);
}
const norm = (over) => view.normalizeUsagePayload(fixture(over));
const rowsOf = (html) => [...html.matchAll(/<tr(?: [^>]*)?>[\s\S]*?<\/tr>/g)].map((m) => m[0]);
const bodyRows = (html) => rowsOf(html.slice(html.indexOf('<tbody>')));
const cell = (row, label) => (row.match(new RegExp('<td[^>]*data-label="' + label + '"[^>]*>([\\s\\S]*?)</td>')) || [])[1] || '';
const textOf = (html) => html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const promptNames = (html) => bodyRows(html).filter((r) => /data-prompt=/.test(r)).map((r) => textOf((r.match(/class="prompt"[^>]*>([\s\S]*?)<\/button>/) || [])[1] || ''));
// Flatten the rendered agents tree to {agent, session, depth} in document order.
const treeShape = (n) => [...view.render(n, 'agents', null, {}).matchAll(/<div class="agent-node" data-agent="([^"]*)" data-session="([^"]*)" data-depth="(\d+)"/g)]
  .map((m) => ({ agent: m[1], session: m[2], depth: Number(m[3]) }));

test('prompt rows are newest first and the unlinked bucket is last', () => {
  const html = view.render(norm(), 'prompts', null, {});
  assert.deepEqual(promptNames(html), ['Newest prompt', '(no text)', 'Spawned parent prompt', '(no text)', 'Not linked to a prompt']);
  assert.equal(html.split('Not linked to a prompt').length - 1, 1);
});

test('a subagent row with an empty prompt_id counts under its spawn prompt', () => {
  const n = norm();
  const spawned = n.prompts.find((p) => p.promptId === 'p-mid');
  assert.equal(spawned.calls, 4, 'sub-1 and sub-2 roll up to p-mid');
  assert.equal(spawned.costMicros, 70000);
  const newest = n.prompts.find((p) => p.promptId === 'p-new');
  assert.equal(newest.calls, 3, 'provider-session identity keeps the Codex prompt separate');
  assert.equal(n.prompts.find((p) => p.promptId === 'p-new' && p.sessionId === 'codex-root').calls, 2);
  assert.equal(n.prompts.find((p) => p.promptId === 'p-old').calls, 1);
  assert.equal(n.unlinked.calls, 1, 'only the truly unlinked row lands in the bucket');
});

test('expanding a prompt row lists its per-agent x model lines from the rollup with no fetch', () => {
  const html = view.render(norm(), 'prompts', null, { expanded: { [JSON.stringify(['claude-root', 'p-new'])]: true } });
  const detail = html.slice(html.indexOf('prompt-detail-row'));
  assert.equal((detail.match(/<tr><td data-label="Agent">/g) || []).length, 2);
  assert.match(detail, /data-label="Agent">main agent<\/td>/);
  assert.match(detail, /data-label="Model">claude-sonnet-5<\/td>/);
  assert.doesNotMatch(detail, /data-label="Model">gpt-6\.1<\/td>/);
  assert.match(html, /aria-expanded="true"/);
  assert.equal((html.match(/prompt-detail-row/g) || []).length, 1, 'only the expanded prompt opens');
});

test('the agents tab nests by parent_agent_id and shows a delegated provider session as a root', () => {
  const html = view.render(norm(), 'agents', null, {});
  const roots = [...html.matchAll(/<div class="agent-node" data-agent="([^"]*)" data-session="([^"]*)" data-depth="(\d+)"/g)]
    .map((m) => ({ agent: m[1], session: m[2], depth: Number(m[3]) }));
  assert.deepEqual(roots.map((r) => r.agent + '@' + r.session), ['@claude-root', 'sub-1@claude-root', 'sub-2@claude-root', '@codex-root']);
  assert.deepEqual(roots.map((r) => r.depth), [0, 1, 2, 0], 'sub-2 nests under sub-1; every provider session is a root');
  assert.match(html, /claude main agent/);
  assert.match(html, /codex delegated/);
  assert.match(html, /Scans files/);
  assert.match(html, /Spawned by prompt Spawned parent prompt/);
});

test('an agent with rollup usage but no usage_agents row still appears under its session', () => {
  const n = norm({
    rollup: [
      ...fixture().rollup,
      // A Codex child thread (or a Claude subagent) with usage but NO usage_agents meta row.
      { session_id: 'codex-root', prompt_id: 'p-new', agent_id: 'codex-child', model: 'gpt-6.1', calls: 4, input: 20, output: 9,
        output_lower_bound: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0, cost_micros: 88000, unpriced_calls: 0, first_ts: 2500, last_ts: 2500 },
      { session_id: 'claude-root', prompt_id: '', agent_id: 'orphan-sub', model: 'claude-sonnet-5', calls: 2, input: 6, output: 3,
        output_lower_bound: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0, cost_micros: 3000, unpriced_calls: 0, first_ts: 2400, last_ts: 2400 },
    ],
  });
  const tree = treeShape(n);
  assert.deepEqual(tree.map((t) => t.agent + '@' + t.session),
    ['@claude-root', 'sub-1@claude-root', 'sub-2@claude-root', 'orphan-sub@claude-root', '@codex-root', 'codex-child@codex-root'],
    'rollup-only agents nest under their own session main agent');
  assert.deepEqual(tree.map((t) => t.depth), [0, 1, 2, 1, 0, 1]);
  const html = view.render(n, 'agents', null, {});
  assert.match(html, /data-agent="codex-child"[\s\S]*?4 calls/, 'the rollup-only agent shows its calls');
  assert.match(html, /data-agent="orphan-sub"[\s\S]*?2 calls/);
  // The total is preserved: every rollup call is reachable in the tree.
  const codexNode = n.agentsTree.find((r) => r.sessionId === 'codex-root');
  assert.equal(codexNode.children.map((c) => c.agentId).includes('codex-child'), true);
});

test('every agent node chip prints its role: session / delegated / subagent', () => {
  const html = view.render(norm(), 'agents', null, {});
  const nodes = [...html.matchAll(/data-agent="([^"]*)" data-session="([^"]*)"[^>]*>[\s\S]*?<span class="chip" data-role="([^"]*)"/g)]
    .map((m) => ({ agent: m[1], session: m[2], role: m[3] }));
  const roleOf = (session, agent) => (nodes.find((n) => n.session === session && n.agent === agent) || {}).role;
  assert.equal(roleOf('claude-root', ''), 'session', 'the Claude main agent is a session');
  assert.equal(roleOf('claude-root', 'sub-1'), 'subagent', 'a subagent prints subagent, not session');
  assert.equal(roleOf('claude-root', 'sub-2'), 'subagent');
  assert.equal(roleOf('codex-root', ''), 'delegated', 'a delegated provider session prints delegated');
  assert.equal(nodes.filter((n) => n.role === 'subagent').length, 2);
});

test('the models tab sums every rollup row per model', () => {
  const n = norm();
  const sonnet = n.models.find((m) => m.model === 'claude-sonnet-5');
  assert.equal(sonnet.calls, 7);
  assert.equal(sonnet.input, 145);
  assert.equal(sonnet.output, 31);
  assert.equal(sonnet.cacheRead, 5);
  assert.equal(sonnet.cacheWrite, 3);
  assert.equal(sonnet.cacheWrite5m, 2, '5m cache writes are summed per model, not NaN');
  assert.equal(sonnet.cacheWrite1h, 1, '1h cache writes are summed per model, not NaN');
  assert.equal(n.models[0].model, 'claude-sonnet-5');
  assert.equal(n.models[0].cacheWrite5m, 2);
  assert.equal(n.models[0].cacheWrite1h, 1);
  assert.equal(sonnet.costMicros, 1670000);
  // every model row's 5m/1h parts are real numbers and their sum matches cacheWrite.
  for (const m of n.models) {
    assert.ok(Number.isFinite(m.cacheWrite5m), m.model + ' cacheWrite5m is a number');
    assert.ok(Number.isFinite(m.cacheWrite1h), m.model + ' cacheWrite1h is a number');
    assert.equal(m.cacheWrite, m.cacheWrite5m + m.cacheWrite1h, m.model + ' cacheWrite = 5m + 1h');
  }
  const unknown = n.models.find((m) => m.model === null);
  assert.equal(unknown.calls, 1);
  assert.equal(unknown.unpricedCalls, 1);
  const html = view.render(n, 'models', null, {});
  assert.match(html, /unknown model/);
  assert.match(html, /data-label="Unpriced">1</);
});

test('an output lower bound renders as a lower-bound mark on the row and in the metric', () => {
  const html = view.render(norm(), 'prompts', null, {});
  const newest = bodyRows(html).find((r) => /Newest prompt/.test(r));
  assert.equal(textOf(cell(newest, 'Output')), '≥ 30');
  assert.match(html, /New output<\/span> <b>≥ 51<\/b>/);
});

test('an unpriced row shows its priced part plus an unpriced note, never $0', () => {
  const html = view.render(norm(), 'prompts', null, {});
  const unlinked = bodyRows(html).find((r) => /Not linked to a prompt/.test(r));
  assert.match(cell(unlinked, 'Cost'), /title="no priced call">—</);
  assert.match(textOf(cell(unlinked, 'Cost')), /1 unpriced/);
  assert.doesNotMatch(textOf(cell(unlinked, 'Cost')), /\$0\.00/);
  const models = view.render(norm(), 'models', null, {});
  const unknownRow = bodyRows(models).find((r) => /unknown model/.test(r));
  assert.match(textOf(cell(unknownRow, 'Cost')), /1 unpriced/);
  assert.doesNotMatch(textOf(cell(unknownRow, 'Cost')), /\$0\.00/);
});

test('the reported line names Claude Code and discloses an incomplete known subtotal', () => {
  const html = view.render(norm(), 'prompts', null, {});
  const line = textOf((html.match(/<p class="note" data-reported>([\s\S]*?)<\/p>/) || [])[1]);
  assert.equal(line, 'Claude Code reports $1.90; ledger known subtotal $1.92 · 1 unpriced calls (gap unavailable)');
  assert.doesNotMatch(view.render(norm({ reported: [] }), 'prompts', null, {}), /data-reported/);
});

test('the coverage chip names the files read and warns when any is missing or failed', () => {
  const healthy = view.render(norm({ coverage: { files_total: 2, files_current: 2, files_error: 0, skipped_lines: 0 } }), 'prompts', null, {});
  assert.match(healthy, /data-chip="coverage"[^>]*>2 of 2 files</);
  assert.doesNotMatch(healthy, /class="chip warn" data-chip="coverage"/);
  const warn = view.render(norm(), 'prompts', null, {});
  assert.match(warn, /class="chip warn" data-chip="coverage"/);
  assert.match(warn, /data-chip="coverage"[^>]*title="[^"]*1 file\(s\) could not be read; 4 line\(s\) skipped[^"]*"[^>]*>2 of 3 files</);
  assert.match(warn, /data-chip="backfill">Backfill running — 1 of 4 files</);
  const partial = view.render(norm({ coverage: { files_total: 4, files_current: 1, files_error: 0, skipped_lines: 5, backfill: { status: 'done' } } }), 'prompts', null, {});
  assert.match(partial, /class="chip warn" data-chip="coverage"/);
  assert.doesNotMatch(partial, /data-chip="backfill"/, 'a done backfill shows no chip');
});

test('a truncated rollup says so', () => {
  assert.match(view.render(norm({ rollup_truncated: true }), 'prompts', null, {}), /data-truncated>The ledger rollup is truncated/);
  assert.doesNotMatch(view.render(norm(), 'prompts', null, {}), /data-truncated/);
});

test('every server string is escaped, including a hostile prompt preview', () => {
  const hostile = '<img src=x onerror="window.__xss=1">';
  const html = view.render(norm({ prompts: [{ session_id: 'claude-root', prompt_id: 'p-new', ts: 3000, preview: hostile }] }), 'prompts', null, {});
  assert.ok(!html.includes('<img src=x'), 'the preview must not become an element');
  assert.match(html, /&lt;img src=x onerror=&quot;window\.__xss=1&quot;&gt;/);
});

test('a non-3 payload renders the restart notice and nothing else', () => {
  for (const payload of [{ schema_version: 2, rollup: { byTurn: [] } }, { schema_version: 1 }, {}]) {
    const html = view.render(view.normalizeUsagePayload(payload), 'prompts', null, {});
    assert.equal(textOf(html), 'This server answers an older usage format — restart CTM.');
    assert.doesNotMatch(html, /data-tab=/);
  }
});

test('exact micro-dollars convert without a float round-trip', () => {
  assert.equal(view.microsToDecimal(0), '0');
  assert.equal(view.microsToDecimal(1500000), '1.5');
  assert.equal(view.microsToDecimal(22200216), '22.200216');
  assert.equal(view.microsToDecimal(1), '0.000001');
  assert.equal(view.microsToDecimal(-250000), '-0.25');
  assert.equal(textOf(fmt.moneyHtml(view.microsToDecimal(22200216))), '$22.20');
});

test('the calls list pages with next, appends without duplicates, and drops a late page', async () => {
  const requested = [];
  const pages = {
    null: { calls: [call('c1', 5000), call('c2', 4000)], next: { before_ts: 4000, before_key: 'c2' } },
    'c2': { calls: [call('c2', 4000), call('c3', 3000)], next: null },
  };
  const el = harnessEl();
  const callsNext = () => el.innerHTML.match(/data-load-more/);
  const controller = view.createController({
    el, onData() {}, storage: null,
    fetcher: async (url) => {
      requested.push(url);
      if (url.includes('/usage/calls')) {
        const cursor = /before_key=([^&]*)/.exec(url);
        return { ok: true, status: 200, json: async () => pages[cursor ? decodeURIComponent(cursor[1]) : null] };
      }
      return { ok: true, status: 200, json: async () => fixture() };
    },
  });
  await controller.load('ctm-1');
  assert.equal(requested.some((url) => url.includes('/usage/calls')), false, 'collapsed calls do not fetch');
  await controller.loadCalls(null);
  await tick(); // calls are fetched only on demand
  assert.ok(requested.some((u) => u === '/api/sessions/ctm-1/usage/calls?limit=100'), 'the first page has no cursor');
  assert.deepEqual([...el.innerHTML.matchAll(/data-call="([^"]+)"/g)].map((m) => m[1]), ['c1', 'c2']);
  assert.ok(callsNext());
  el.click('[data-load-more]');
  await tick();
  assert.ok(requested.some((u) => u === '/api/sessions/ctm-1/usage/calls?limit=100&before_ts=4000&before_key=c2'), 'the cursor comes from next');
  assert.deepEqual([...el.innerHTML.matchAll(/data-call="([^"]+)"/g)].map((m) => m[1]), ['c1', 'c2', 'c3'], 'c2 is not duplicated');
  assert.ok(!callsNext(), 'no next page, no Load more');

  // A page that lands after the session moved on is discarded.
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let callsReads = 0;
  const late = harnessEl();
  const lateController = view.createController({
    el: late, onData() {}, storage: null,
    fetcher: async (url) => {
      if (url.includes('/usage/calls')) {
        callsReads += 1;
        if (callsReads > 1) { await gate; return { ok: true, status: 200, json: async () => ({ calls: [call('late-1', 100)], next: null }) }; }
        return { ok: true, status: 200, json: async () => ({ calls: [call('first-1', 900)], next: { before_ts: 900, before_key: 'first-1' } }) };
      }
      return { ok: true, status: 200, json: async () => fixture() };
    },
  });
  await lateController.load('ctm-1');
  await lateController.loadCalls(null);
  const pendingPage = lateController.loadCalls({ before_ts: 900, before_key: 'first-1' });
  await lateController.load('ctm-2');
  release();
  await pendingPage;
  assert.ok(!late.innerHTML.includes('late-1'), 'a late page for the previous session never paints');
  assert.ok(late.innerHTML.includes('data-tab='), 'the new session still rendered its own page');
});

test('a 503 usage_ledger_unavailable renders Retry and Retry refetches', async () => {
  let reads = 0;
  const el = harnessEl();
  const controller = view.createController({
    el, onData() {}, storage: null,
    fetcher: async (url) => {
      if (url.includes('/usage?')) {
        reads += 1;
        if (reads === 1) return { ok: false, status: 503, json: async () => ({ code: 'usage_ledger_unavailable', reason: 'ledger is being built' }) };
        return { ok: true, status: 200, json: async () => fixture() };
      }
      return { ok: true, status: 200, json: async () => ({ calls: [], next: null }) };
    },
  });
  await controller.load('ctm-1');
  assert.match(textOf(el.innerHTML), /^Usage ledger not ready yet \(ledger is being built\)/);
  assert.match(el.innerHTML, /data-retry/);
  el.click('[data-retry]');
  await tick();
  assert.equal(reads, 2, 'Retry refetched the same session');
  assert.match(el.innerHTML, /data-tab="tasks"/);
  assert.doesNotMatch(el.innerHTML, /data-retry/);
});

test('any other failure renders the HTTP status with Retry', async () => {
  const el = harnessEl();
  const controller = view.createController({ el, onData() {}, storage: null,
    fetcher: async () => ({ ok: false, status: 500, json: async () => ({ error: 'boom' }) }) });
  await controller.load('ctm-1');
  assert.equal(textOf(el.innerHTML), 'Could not load usage: HTTP 500Retry');
});

test('a 503 owner-unavailable names the code', async () => {
  const el = harnessEl();
  const controller = view.createController({ el, onData() {}, storage: null,
    fetcher: async () => ({ ok: false, status: 503, json: async () => ({ code: 'usage_owner_unavailable', error: 'usage owner unavailable', error_code: null }) }) });
  await controller.load('ctm-1');
  assert.equal(textOf(el.innerHTML), 'Could not load usage: HTTP 503 — usage_owner_unavailableRetry');
});

test('a 503 owner-unavailable names the error_code too', async () => {
  const el = harnessEl();
  const controller = view.createController({ el, onData() {}, storage: null,
    fetcher: async () => ({ ok: false, status: 503, json: async () => ({ code: 'usage_owner_unavailable', error_code: 'CTM_READ_POOL_REQUEST_EXPIRED' }) }) });
  await controller.load('ctm-1');
  assert.equal(textOf(el.innerHTML), 'Could not load usage: HTTP 503 — usage_owner_unavailable (CTM_READ_POOL_REQUEST_EXPIRED)Retry');
});

test('a 503 code is escaped, never injected as markup', async () => {
  const el = harnessEl();
  const controller = view.createController({ el, onData() {}, storage: null,
    fetcher: async () => ({ ok: false, status: 503, json: async () => ({ code: '<script>x</script>', error_code: null }) }) });
  await controller.load('ctm-1');
  assert.ok(el.innerHTML.includes('&lt;script&gt;'), 'the code is HTML-escaped');
  assert.doesNotMatch(el.innerHTML, /<script>/, 'no live script element is emitted');
});

test('a 500 with no JSON body renders the bare status', async () => {
  const el = harnessEl();
  const controller = view.createController({ el, onData() {}, storage: null,
    fetcher: async () => ({ ok: false, status: 500, json: async () => { throw new Error('no body'); } }) });
  await controller.load('ctm-1');
  assert.equal(textOf(el.innerHTML), 'Could not load usage: HTTP 500Retry');
});

test('source lint: the page carries no schema-1/2 endpoint helper and no retired plumbing', () => {
  const js = fs.readFileSync(path.join(PUBLIC, 'js', 'session-usage-view.js'), 'utf8');
  for (const needle of ["schema:'2'", 'schema_version: 2', '/turns/', '/tasks/', 'legacy-overrides', '/api/usage/attempts']) {
    assert.ok(!js.includes(needle), 'removed endpoint helper: ' + needle);
  }
  assert.ok(!js.includes('console.log'));
  const html = fs.readFileSync(path.join(PUBLIC, 'usage.html'), 'utf8');
  assert.doesNotMatch(html, /class="advanced"/);
  for (const id of ['owner', 'scope', 'price-view', 'agent-run']) assert.ok(!html.includes('id="' + id + '"'), 'removed control: ' + id);
  for (const id of ['session', 'refresh', 'usage-reporting-host']) assert.match(html, new RegExp('id="' + id + '"'));
  assert.match(html, /max-width:\s*640px/);
  assert.match(html, /js\/usage-reporting-view\.js/);
});

// --- tiny DOM-ish harness: querySelectorAll over the rendered string --------------------
function harnessEl() {
  const el = {
    innerHTML: '', textContent: '', ownerDocument: null,
    setAttribute() {}, getAttribute() { return null; }, contains() { return false; },
    querySelector() { return null; },
    click(selector, value) { this._bind(selector).filter((entry) => entry.type === 'click' && (value == null || Object.values(entry.node.dataset).includes(value))).forEach((entry) => entry.fn()); return this; },
    toggle(selector, open) { this._bind(selector).filter((entry) => entry.type === 'toggle').forEach((entry) => { entry.node.open = open; entry.fn(); }); return this; },
    querySelectorAll(selector) {
      // `[data-x]` is an attribute selector; the rendered markup carries `data-x="…"`.
      const name = selector.replace(/^\[|\]$/g, '');
      const re = new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '="([^"]*)"', 'g');
      return [...this.innerHTML.matchAll(re)].map((m) => ({ dataset: { [datasetKey(name)]: m[1] } }));
    },
    _bind(selector) { return this._handlers[selector] || []; },
  };
  // The controller binds by walking its own querySelectorAll results; the harness instead
  // records the handler for each selector it is asked about, keyed by `[data-<name>]`.
  el._handlers = {};
  const realQsa = el.querySelectorAll;
  el.querySelectorAll = function(selector) {
    return realQsa.call(this, selector).map((node) => Object.assign(node, {
      addEventListener(type, fn) { (el._handlers[selector] = el._handlers[selector] || []).push({ fn, node, type }); },
    }));
  };
  let html = '';
  Object.defineProperty(el, 'innerHTML', { get() { return html; }, set(value) { html = value; el._handlers = {}; } });
  return el;
}
function datasetKey(attr) {
  return attr.replace(/^data-/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
function call(key, ts) {
  return { call_key: key, provider: 'claude', session_id: 'claude-root', agent_id: '', prompt_id: 'p-new', ts, model: 'claude-sonnet-5',
    input: 10, output: 5, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0, output_final: 1, basis: 'api', cost_micros: 100, price_version: 'v1' };
}

function projectionFixture(over = {}) {
  const metrics = { calls: 0, input: 0, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, cost_micros: 0, unpriced_calls: 0 };
  const turns = [
    { turn_key: 'turn-a', canonical_turn_id: 'ca', provider_session_id: 'claude-root', prompt_id: 'same', ts: 1000, kind: 'human',
      preview: '<pasted_content id="ab12">\nFirst prompt\n</pasted_content id="ab12">', totals: { ...metrics }, models: [], identity_basis: 'canonical',
      source_refs: [{ session_id: 'claude-root', prompt_id: 'same' }], attribution_status: 'linked', totals_partial: false },
    { turn_key: 'turn-b', canonical_turn_id: 'cb', provider_session_id: 'codex-root', prompt_id: 'same', ts: 2000, kind: 'human',
      preview: 'Second prompt', totals: { ...metrics, calls: 2, input: 3, cache_write_5m: 4, cache_write_1h: 5 },
      models: [{ model: 'exact-model-v1', calls: 1 }, { model: 'exact-model-v1', calls: 1 }], identity_basis: 'source_event_digest',
      source_refs: [{ session_id: 'codex-root', prompt_id: 'same' }], attribution_status: 'linked', totals_partial: false },
  ];
  // HAND-TOTALLED: the rendered prompt rows (turn-a 0 + turn-b 2) plus the unlinked bucket (1) ARE
  // the session total, so a conservation assertion is a statement about these facts.
  return fixture({ totals: { ...metrics, calls: 3, input: 3, cache_write_5m: 4, cache_write_1h: 5, last_ts: 10000 },
  task_projection: { revision: 'revision-1', fingerprint: 'fp', complete: true, canonical_available: true, truncated: false, pending_count: 0, ambiguous_count: 0,
    attribution: { session_calls: 3, linked_calls: 2, unlinked_calls: 1, omitted_calls: 0, complete: true, reasons: [],
      pending_calls: 0, pending_turns: 0, known_cost_micros: 0, unpriced_calls: 0,
      metrics: { calls: { session: 3, linked: 2, unlinked: 1, omitted: 0 } }, mismatched_metrics: [], unavailable_metrics: [] },
    turns, tasks: turns.map((turn) => ({ task_key: 'task-' + turn.turn_key, head_turn_key: turn.turn_key, turn_keys: [turn.turn_key],
      prompt_count: 1, nudge_count: 0, ts: turn.ts, preview: turn.preview, totals: turn.totals, models: turn.models,
      attribution_status: turn.attribution_status, totals_partial: turn.totals_partial })),
    unlinked: [{ reason: 'delegation_edge_missing', totals: { ...metrics, calls: 1 }, models: [] }] },
  task_grouping: { mode: 'heuristics', status: 'unconfigured', configured: false, route: null }, ...over });
}
function scheduler() {
  let nextId = 0;
  const jobs = new Map();
  return { jobs, setTimeout(fn, delay) { assert.equal(delay, 5000); const id = ++nextId; jobs.set(id, fn); return id; },
    clearTimeout(id) { jobs.delete(id); }, fire() { const callbacks = [...jobs.values()]; jobs.clear(); callbacks.forEach((fn) => fn()); } };
}
function reply(body, status = 200) { return { ok: status >= 200 && status < 300, status, json: async () => body }; }
function deferred() { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; }

test('Tasks default: direct singleton human prompts, zero-call turn, exact full totals and model badges', () => {
  const n = view.normalizeUsagePayload(projectionFixture());
  const html = view.render(n);
  assert.match(html, /data-tab="tasks" aria-selected="true"/);
  assert.doesNotMatch(html, /data-task-toggle=/, 'singletons do not repeat a group heading');
  assert.match(html, /data-prompt="turn-a"/);
  assert.match(html, />First prompt<\/span>/, 'strip known transport wrapper for label only');
  assert.equal(n.totals.calls, 3, 'summary uses the session totals, which the hand-totalled fixture reconciles');
  assert.match(html, /Last observed context<\/div><div class="value">Unknown/);
  assert.match(html, /Input without read hit/);
  assert.match(html, /data-label="Input without read hit">12</);
  const second = bodyRows(html).find((row) => row.includes('data-prompt="turn-b"'));
  assert.equal((second.match(/class="model-chip"/g) || []).length, 1);
  assert.match(second, /exact-model-v1 <b>2<\/b>/);
  // The unlinked bucket is rendered with the VIEW's label for the reason code, never the raw
  // diagnostic code.
  assert.match(html, /Worker launch not recorded in the lead transcript/);
  const prompts = view.render(n, 'prompts');
  assert.match(prompts, /data-prompt="turn-a"/);
  assert.doesNotMatch(prompts, /Spawned parent prompt/);
});

test('multi-prompt tasks expand member prompts with their timestamps; unavailable projection is pending', () => {
  const payload = projectionFixture(), projection = payload.task_projection;
  projection.tasks = [{ task_key: 'combined', turn_keys: ['turn-a', 'turn-b'], prompt_count: 2, preview: 'Combined task', ts: 1000, totals: {}, models: [] }];
  const n = view.normalizeUsagePayload(payload);
  const closed = view.render(n, 'tasks', null, {});
  assert.match(closed, /data-task-toggle="combined" aria-expanded="false"/);
  assert.doesNotMatch(closed, /data-prompt="turn-a"/);
  const open = view.render(n, 'tasks', null, { tasksExpanded: { combined: true } });
  assert.match(open, /data-prompt="turn-a"/);
  assert.match(open, /data-prompt="turn-b"/);
  assert.equal((open.match(/datetime=/g) || []).length >= 3, true);
  assert.match(view.render(view.normalizeUsagePayload(fixture())), /Canonical human turns are pending/);
});

// --- Truthful attribution UX -----------------------------------------------------
// Every fixture below is hand-totalled: session totals are the sum of the rendered prompt rows plus
// the unlinked buckets, so conservation is a statement about the facts, not a tolerated mismatch.
const ZERO = { calls: 0, input: 0, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, cost_micros: 0, unpriced_calls: 0 };
const promptKeys = (html) => [...html.matchAll(/<tr(?: [^>]*)?data-prompt="([^"]+)"/g)].map((m) => m[1]);
const rowFor = (html, key) => bodyRows(html).find((row) => row.includes('data-prompt="' + key + '"'));
const noteOf = (html, attr) => textOf((html.match(new RegExp(attr + '>([\\s\\S]*?)</p>')) || [])[1]);

test('the accounting summary reconciles the displayed rows with the session total', () => {
  const n = view.normalizeUsagePayload(projectionFixture());
  const html = view.render(n);
  assert.equal(noteOf(html, 'data-accounting-totals'), 'Accounting: 2 calls attributed · 1 call not yet linked.');
  // The label is the VIEW's own wording for the code -- never the raw code.
  assert.equal(noteOf(html, 'data-accounting-reasons'), 'Missing links: Worker launch not recorded in the lead transcript (1 call).');
  assert.match(html, /Source freshness above is a different question from attribution completeness/);
  // The raw diagnostic codes stay available, in the details.
  assert.match(noteOf(html, 'data-accounting-codes'), /Diagnostic codes: delegation_edge_missing/);
  // Conservation over the facts the page was actually given.
  assert.equal(n.attribution.sessionCalls, n.attribution.linkedCalls + n.attribution.unlinkedCalls + n.attribution.omittedCalls);
  // Tasks and Prompts both carry the summary.
  assert.match(view.render(n, 'tasks', null, {}), /data-accounting-totals/);
  assert.match(view.render(n, 'prompts', null, {}), /data-accounting-totals/);
});

test('a pending row never claims a measured zero while a linked zero keeps $0.00', () => {
  const payload = projectionFixture();
  const pendingTurn = { turn_key: 'turn-pending', canonical_turn_id: 'cp', provider_session_id: 'claude-root', prompt_id: null, ts: 3000, kind: 'human',
    preview: 'Awaiting a source link', totals: { ...ZERO }, models: [], identity_basis: 'canonical', source_refs: [],
    attribution_status: 'pending', totals_partial: false };
  payload.task_projection.turns.push(pendingTurn);
  payload.task_projection.tasks.push({ task_key: 'task-turn-pending', head_turn_key: 'turn-pending', turn_keys: ['turn-pending'], prompt_count: 1,
    nudge_count: 0, ts: 3000, preview: pendingTurn.preview, totals: pendingTurn.totals, models: [],
    attribution_status: 'pending', totals_partial: false });
  const html = view.render(view.normalizeUsagePayload(payload), 'tasks', null, {});
  const pending = rowFor(html, 'turn-pending');
  assert.match(pending, /Attribution pending/);
  // correction: a source_ref proves IDENTITY, not metric completeness. A pending row with no
  // measured call shows the pending/unavailable state for calls, input, output AND cost -- its blank
  // is never normalized into an observed zero.
  for (const label of ['Calls', 'Input without read hit', 'Output']) {
    assert.equal(textOf(cell(pending, label)), '—', `${label} must be unavailable, not a measured zero`);
    assert.match(cell(pending, label), /attribution pending; no measured value recorded/);
  }
  assert.doesNotMatch(textOf(cell(pending, 'Cost')), /\$0\.00/, 'an unlinked blank row is not free use');
  assert.match(textOf(cell(pending, 'Cost')), /attribution pending/);
  // A LINKED zero-call prompt is different: it is a measured zero and says so.
  const linkedZero = rowFor(html, 'turn-a');
  assert.match(linkedZero, /data-prompt="turn-a"/);
  assert.equal(textOf(cell(linkedZero, 'Calls')), '0', 'a linked row with finite measured zeros keeps its zero');
  assert.match(textOf(cell(linkedZero, 'Cost')), /\$0\.00/);
});

test('an unpriced nonzero row shows Unknown beside its known values, never $0.00', () => {
  const payload = projectionFixture({ pricing_status: { version: 'v7', repricing: false, repriced_total: 12, available: true } });
  payload.task_projection.turns[1].totals = { ...ZERO, calls: 2, input: 3, cost_micros: null, unpriced_calls: 2 };
  payload.task_projection.tasks[1].totals = payload.task_projection.turns[1].totals;
  payload.totals = { ...payload.totals, cost_micros: null, unpriced_calls: 2 };
  payload.task_projection.attribution = { ...payload.task_projection.attribution, known_cost_micros: null, unpriced_calls: 2 };
  const html = view.render(view.normalizeUsagePayload(payload));
  const row = rowFor(html, 'turn-b');
  assert.equal(textOf(cell(row, 'Calls')), '2', 'the measured call count stays visible');
  assert.match(textOf(cell(row, 'Cost')), /—/);
  assert.match(textOf(cell(row, 'Cost')), /2 unpriced/);
  assert.doesNotMatch(textOf(cell(row, 'Cost')), /\$0\.00/);
  const note = noteOf(html, 'data-pricing="partial"');
  assert.match(note, /2 calls have no pricing evidence \(price version v7\)/);
  assert.match(note, /A missing catalog rate is one possible cause; an unrecognized model id or usage shape is another/);
  // correction: never assert a catalog/rate miss -- unpriced calls also come from identity
  // conflicts or invalid usage shapes, so the label names the calls and leaves the cause unknown.
  assert.match(note, /Models with unpriced calls: unknown model/);
  assert.doesNotMatch(note, /without a recorded rate/);
});

test('pricing availability is reported separately from discovery and attribution', () => {
  const updating = view.render(view.normalizeUsagePayload(projectionFixture({ pricing_status: { version: 'v7', repricing: true, repriced_total: 3, available: true } })));
  assert.match(updating, /data-pricing="updating"/);
  assert.match(textOf(updating), /Prices are updating/);
  const cold = view.render(view.normalizeUsagePayload(projectionFixture({ pricing_status: { version: null, repricing: false, repriced_total: null, available: false } })));
  assert.match(cold, /data-pricing="unavailable"/);
  assert.match(textOf(cold), /Pricing evidence is unavailable/);
  const settled = view.render(view.normalizeUsagePayload(projectionFixture({ pricing_status: { version: 'v7', repricing: false, repriced_total: 9, available: true } })));
  assert.match(settled, /data-pricing="settled"/);
  assert.match(textOf(settled), /Every recorded call carries pricing evidence \(price version v7\)/);
  // A payload that reports no pricing state at all never invents one.
  assert.doesNotMatch(view.render(view.normalizeUsagePayload(projectionFixture())), /data-pricing=/);
});

test('a multi-member task shows its bounded known subtotal and never a false free aggregate', () => {
  const payload = projectionFixture();
  payload.task_projection.turns.forEach((turn) => { turn.totals_partial = true; });
  payload.task_projection.tasks = [{ task_key: 'combined', head_turn_key: 'turn-a', turn_keys: ['turn-a', 'turn-b'], prompt_count: 2, nudge_count: 1,
    preview: 'Combined', ts: 1000, totals: { ...ZERO, calls: 2, input: 3, cost_micros: 1500000 }, models: [],
    totals_partial: true, attribution_status: 'pending' }];
  const n = view.normalizeUsagePayload(payload);
  const html = view.render(n, 'tasks', null, {});
  const row = bodyRows(html).find((item) => item.includes('data-task="combined"'));
  assert.match(textOf(cell(row, 'Calls')), /^≥ 2$/, 'a partial aggregate is a bounded subtotal');
  assert.match(row, /Attribution pending/, 'one pending member makes the aggregate pending');
  assert.match(textOf(cell(row, 'Cost')), /\$1\.50/, 'the known subtotal is never dropped');
  const open = view.render(n, 'tasks', null, { tasksExpanded: { combined: true } });
  assert.equal((open.match(/class="task-member"/g) || []).length, 2, 'both members are expanded under the group');
  assert.deepEqual(promptKeys(open), ['turn-b', 'turn-a'], 'members render latest-first');
});

test('a truncated rollup tells the user how many calls the view does not include', () => {
  const payload = projectionFixture();
  payload.task_projection.truncated = true;
  payload.task_projection.complete = false;
  payload.task_projection.attribution = { session_calls: 9, linked_calls: 2, unlinked_calls: 1, omitted_calls: 6, complete: false,
    reasons: ['rollup_truncated', 'call_shortfall'], pending_calls: 0, pending_turns: 0, known_cost_micros: 0, unpriced_calls: 0,
    metrics: { calls: { session: 9, linked: 2, unlinked: 1, omitted: 6 } }, mismatched_metrics: ['input'], unavailable_metrics: [] };
  const html = view.render(view.normalizeUsagePayload(payload));
  assert.match(noteOf(html, 'data-accounting-totals'), /6 calls not included by this view/);
  assert.match(noteOf(html, 'data-accounting-codes'), /rollup_truncated, call_shortfall/);
  assert.match(html, /Task projection incomplete/);
});

test('Tasks and Prompts default to latest-started first and a same-time tie keeps source order', () => {
  const payload = projectionFixture();
  payload.task_projection.turns.push({ turn_key: 'turn-tie', canonical_turn_id: 'ct', provider_session_id: 'claude-root', prompt_id: 'same',
    ts: 2000, kind: 'human', preview: 'Tied start', totals: { ...ZERO }, models: [], identity_basis: 'canonical',
    source_refs: [{ session_id: 'claude-root', prompt_id: 'same' }], attribution_status: 'linked', totals_partial: false });
  payload.task_projection.tasks.push({ task_key: 'task-turn-tie', head_turn_key: 'turn-tie', turn_keys: ['turn-tie'], prompt_count: 1, nudge_count: 0,
    ts: 2000, preview: 'Tied start', totals: { ...ZERO }, models: [], attribution_status: 'linked', totals_partial: false });
  const n = view.normalizeUsagePayload(payload);
  // Source order is turn-a (1000), turn-b (2000), turn-tie (2000): the two later rows keep that order.
  assert.deepEqual(promptKeys(view.render(n, 'tasks', null, {})), ['turn-b', 'turn-tie', 'turn-a']);
  assert.deepEqual(promptKeys(view.render(n, 'prompts', null, {})), ['turn-b', 'turn-tie', 'turn-a']);
  // A custom sort still wins, in both directions.
  assert.deepEqual(promptKeys(view.render(n, 'prompts', { key: 'started', dir: 'asc' }, {})), ['turn-a', 'turn-b', 'turn-tie']);
  // The merge control still reasons about the CHRONOLOGICAL first human turn, not the displayed one.
  const tasks = view.render(n, 'tasks', null, {});
  assert.match(rowFor(tasks, 'turn-a'), /data-turn-action="merge_prev"[^>]*disabled/);
  assert.doesNotMatch(rowFor(tasks, 'turn-b'), /data-turn-action="merge_prev"[^>]*disabled/);
});

test('a pending row with no measured call is unavailable for every metric; an absent field is never a zero', () => {
  const payload = projectionFixture();
  // (1) A pending row whose payload carries finite zeros. Its blank is NOT evidence: identity is
  // unproven, so calls/input/output/cost must all report pending rather than an observed 0.
  const pendingZero = { turn_key: 'turn-pending-zero', canonical_turn_id: 'cpz', ts: 5000, kind: 'human', preview: 'Pending, no measured call',
    totals: { ...ZERO }, models: [], identity_basis: 'canonical', source_refs: [], attribution_status: 'pending', totals_partial: false };
  // (2) A LINKED row whose payload carries NO metric fields at all: the source ref proves identity, the
  // metrics were simply never reported. Missing fields never become measured zeros.
  const noFields = { turn_key: 'turn-nofields', canonical_turn_id: 'cnf', ts: 6000, kind: 'human', preview: 'Linked, no metrics',
    totals: {}, models: [], identity_basis: 'canonical', source_refs: [{ session_id: 'claude-root', prompt_id: 'same' }],
    attribution_status: 'linked', totals_partial: false };
  payload.task_projection.turns.push(pendingZero, noFields);
  payload.task_projection.tasks.push(
    { task_key: 'task-turn-pending-zero', turn_keys: ['turn-pending-zero'], prompt_count: 1, nudge_count: 0, ts: 5000, preview: pendingZero.preview,
      totals: { ...ZERO }, models: [], attribution_status: 'pending', totals_partial: false },
    { task_key: 'task-turn-nofields', turn_keys: ['turn-nofields'], prompt_count: 1, nudge_count: 0, ts: 6000, preview: noFields.preview,
      totals: {}, models: [], attribution_status: 'linked', totals_partial: false });
  const html = view.render(view.normalizeUsagePayload(payload), 'tasks', null, {});
  const pending = rowFor(html, 'turn-pending-zero');
  assert.match(pending, /Attribution pending/);
  for (const label of ['Calls', 'Input without read hit', 'Output']) {
    assert.equal(textOf(cell(pending, label)), '—', `${label} must be unavailable, not a measured zero`);
    assert.match(cell(pending, label), /attribution pending; no measured value recorded/);
  }
  assert.match(textOf(cell(pending, 'Cost')), /attribution pending/);
  assert.doesNotMatch(pending, /\$0\.00/);
  const unreported = rowFor(html, 'turn-nofields');
  for (const label of ['Calls', 'Input without read hit', 'Output', 'Cost']) {
    assert.equal(textOf(cell(unreported, label)), '—', `${label} was never reported by the ledger`);
    assert.match(cell(unreported, label), /the ledger did not report this metric/);
  }
  assert.doesNotMatch(unreported, /\$0\.00/);
  // ...while a LINKED row with complete finite metric evidence keeps its genuine zero.
  const linkedZero = rowFor(html, 'turn-a');
  assert.equal(textOf(cell(linkedZero, 'Calls')), '0');
  assert.equal(textOf(cell(linkedZero, 'Input without read hit')), '0');
  assert.equal(textOf(cell(linkedZero, 'Cost')), '$0.00');
});

test('a partial group qualifies every affected metric and preserves the known contributions', () => {
  const payload = projectionFixture();
  // turn-b is partial: its cache_write_5m bucket was never reported (so its input is a lower bound),
  // its output is itself a known lower bound, and its own start is later than the group's start.
  const partial = { ...ZERO, calls: 2, input: 3, output: 5, output_lower_bound: 1, cost_micros: 1500000 };
  payload.task_projection.turns[1] = { ...payload.task_projection.turns[1], totals: partial, missing_metrics: ['cache_write_5m'], totals_partial: true, ts: 4000 };
  payload.task_projection.tasks = [{ task_key: 'combined', head_turn_key: 'turn-a', turn_keys: ['turn-a', 'turn-b'], prompt_count: 2, nudge_count: 0,
    preview: 'Combined', ts: 1000, totals: partial, models: [], missing_metrics: ['cache_write_5m'], totals_partial: true, attribution_status: 'linked' }];
  const n = view.normalizeUsagePayload(payload);
  const html = view.render(n, 'tasks', null, {});
  const row = bodyRows(html).find((item) => item.includes('data-task="combined"'));
  assert.equal(textOf(cell(row, 'Calls')), '≥ 2', 'a bounded call subtotal is qualified');
  assert.equal(textOf(cell(row, 'Input without read hit')), '≥ 3', 'the known input survives the missing cache-write bucket');
  assert.equal(textOf(cell(row, 'Output')), '≥ 5', 'an already-lower-bound output is prefixed exactly once');
  assert.doesNotMatch(textOf(cell(row, 'Output')), /≥\s*≥/);
  assert.equal(textOf(cell(row, 'Cost')), '≥ $1.50', 'the known subtotal is never dropped');
  // The member rows carry the same qualified presentation (singleton and expanded alike).
  const open = view.render(n, 'tasks', null, { tasksExpanded: { combined: true } });
  const member = rowFor(open, 'turn-b');
  assert.equal(textOf(cell(member, 'Calls')), '≥ 2');
  assert.equal(textOf(cell(member, 'Input without read hit')), '≥ 3');
  assert.equal(textOf(cell(member, 'Output')), '≥ 5');
  assert.equal(textOf(cell(member, 'Cost')), '≥ $1.50');
});

test('a group with no measured usage stays pending instead of presenting a free aggregate', () => {
  const payload = projectionFixture();
  const first = { turn_key: 'turn-p1', canonical_turn_id: 'cp1', ts: 5000, kind: 'human', preview: 'Pending one', totals: { ...ZERO },
    models: [], identity_basis: 'canonical', source_refs: [], attribution_status: 'pending', totals_partial: false };
  const second = { ...first, turn_key: 'turn-p2', canonical_turn_id: 'cp2', ts: 6000, preview: 'Pending two' };
  payload.task_projection.turns.push(first, second);
  payload.task_projection.tasks = [{ task_key: 'all-pending', head_turn_key: 'turn-p1', turn_keys: ['turn-p1', 'turn-p2'], prompt_count: 2, nudge_count: 0,
    preview: 'All pending', ts: 5000, totals: { ...ZERO }, models: [], attribution_status: 'pending', totals_partial: false }];
  const html = view.render(view.normalizeUsagePayload(payload), 'tasks', null, {});
  const row = bodyRows(html).find((item) => item.includes('data-task="all-pending"'));
  assert.match(row, /Attribution pending/);
  for (const label of ['Calls', 'Input without read hit', 'Output', 'Cost']) {
    assert.match(cell(row, label), /value-none/, `${label} must not be rendered as a measured zero`);
  }
  assert.doesNotMatch(row, /\$0\.00/);
});

test('an unlinked bucket keeps its measured values, missing metrics and mobile labels', () => {
  const payload = projectionFixture();
  payload.task_projection.unlinked = [
    { reason: 'non_prompt_turn', totals: { ...ZERO, calls: 2, input: 20, output: 4, cost_micros: null, unpriced_calls: 2 },
      models: [{ model: 'm-priced-unknown', calls: 2 }] },
    { reason: 'turn_not_in_projection', totals: { ...ZERO, calls: 1, input: 7, cache_write_5m: 3, cost_micros: 500000 },
      models: [], missing_metrics: ['cache_write_1h'], totals_partial: true },
  ];
  payload.task_projection.attribution = { ...payload.task_projection.attribution, projected_partial: { linked: [], unlinked: ['cache_write_1h'] } };
  const html = view.render(view.normalizeUsagePayload(payload), 'tasks', null, {});
  const rows = bodyRows(html).filter((row) => /class="unlinked"/.test(row));
  assert.equal(rows.length, 2, 'both buckets stay visible');
  for (const label of ['Attribution', 'Calls', 'Input without read hit', 'Output', 'Cost', 'Models']) {
    assert.match(rows[0], new RegExp('data-label="' + label + '"'));
  }
  assert.equal(textOf(cell(rows[0], 'Calls')), '2');
  assert.match(textOf(cell(rows[0], 'Cost')), /2 unpriced/);
  assert.doesNotMatch(textOf(cell(rows[0], 'Cost')), /\$0\.00/);
  assert.match(cell(rows[0], 'Models'), /m-priced-unknown/);
  assert.match(html, /\/clear or \/compact boundary turn/);
  // The second bucket is an explicit bounded subtotal: its known input contribution survives the
  // missing cache-write bucket, and the row is qualified rather than hidden.
  assert.equal(textOf(cell(rows[1], 'Calls')), '≥ 1');
  assert.equal(textOf(cell(rows[1], 'Input without read hit')), '≥ 10');
  assert.equal(textOf(cell(rows[1], 'Cost')), '≥ $0.50');
  assert.match(html, /Turn outside this view window/);
  assert.match(noteOf(html, 'data-accounting-partial'), /Bounded subtotals: cache_write_1h/);
});

test('a task keeps its own start: a group is never rewritten to its latest member', () => {
  const payload = projectionFixture();
  const ref = (promptId) => [{ session_id: 'claude-root', prompt_id: promptId }];
  payload.task_projection.turns = [
    { turn_key: 'turn-early', canonical_turn_id: 'ce', ts: 1000, kind: 'human', preview: 'Early', totals: { ...ZERO }, models: [],
      identity_basis: 'canonical', source_refs: ref('pe'), attribution_status: 'linked', totals_partial: false },
    { turn_key: 'turn-late', canonical_turn_id: 'cl', ts: 900000, kind: 'human', preview: 'Late', totals: { ...ZERO, calls: 1 }, models: [],
      identity_basis: 'canonical', source_refs: ref('pl'), attribution_status: 'linked', totals_partial: false },
    { turn_key: 'turn-newer', canonical_turn_id: 'cn', ts: 5000, kind: 'human', preview: 'Newer task', totals: { ...ZERO }, models: [],
      identity_basis: 'canonical', source_refs: ref('pn'), attribution_status: 'linked', totals_partial: false },
    { turn_key: 'turn-newer-2', canonical_turn_id: 'cn2', ts: 6000, kind: 'human', preview: 'Newer task, second prompt', totals: { ...ZERO }, models: [],
      identity_basis: 'canonical', source_refs: ref('pn2'), attribution_status: 'linked', totals_partial: false },
  ];
  payload.task_projection.tasks = [
    { task_key: 'task-early', head_turn_key: 'turn-early', turn_keys: ['turn-early', 'turn-late'], prompt_count: 2, nudge_count: 0, ts: 1000,
      preview: 'Early', totals: { ...ZERO, calls: 1 }, models: [], attribution_status: 'linked', totals_partial: false },
    { task_key: 'task-newer', head_turn_key: 'turn-newer', turn_keys: ['turn-newer', 'turn-newer-2'], prompt_count: 2, nudge_count: 0, ts: 5000,
      preview: 'Newer task', totals: { ...ZERO }, models: [], attribution_status: 'linked', totals_partial: false },
  ];
  const html = view.render(view.normalizeUsagePayload(payload), 'tasks', null, {});
  const early = bodyRows(html).find((row) => row.includes('data-task="task-early"'));
  const iso = (ms) => new RegExp(new Date(ms).toISOString().replace(/\./g, '\\.'));
  assert.match(cell(early, 'Started'), iso(1000), 'the group shows the start it actually recorded');
  assert.doesNotMatch(cell(early, 'Started'), iso(900000), 'the latest member start is never displayed as the task start');
  // Latest-STARTED first: task-newer (5000) precedes task-early (1000) even though task-early holds the
  // most recently active member (900000).
  assert.deepEqual([...html.matchAll(/data-task="([^"]+)"/g)].map((m) => m[1]), ['task-newer', 'task-early']);
});

test('a partly measured bucket keeps its known part in prompt, group and unlinked rows', () => {
  const payload = projectionFixture();
  // Server evidence: `output` was measured by one contributor (100) and never reported by another, so
  // the row sum is a LOWER BOUND; calls/input/cost are fully measured. `cache_write_5m` was never
  // measured at all, which must not hide the ordinary input that WAS.
  const partialTotals = { ...ZERO, calls: 2, input: 3, output: 100, cost_micros: 1500000 };
  payload.task_projection.turns[0] = { ...payload.task_projection.turns[0],
    measured_metrics: ['calls', 'input', 'output', 'cache_write_5m', 'cache_write_1h', 'cost_micros'], missing_metrics: [] };
  payload.task_projection.turns[1] = { ...payload.task_projection.turns[1], totals: partialTotals,
    measured_metrics: ['calls', 'input', 'output', 'cost_micros'], missing_metrics: ['output', 'cache_write_5m'] };
  payload.task_projection.tasks = [{ task_key: 'combined', head_turn_key: 'turn-a', turn_keys: ['turn-a', 'turn-b'], prompt_count: 2, nudge_count: 0,
    preview: 'Combined', ts: 1000, totals: partialTotals, models: [] }];
  payload.task_projection.unlinked = [
    { reason: 'non_prompt_turn', totals: { ...ZERO, calls: 1, input: 7, cost_micros: 500000 }, models: [],
      measured_metrics: ['calls', 'input', 'cost_micros'], missing_metrics: ['output'] },
    { reason: 'turn_not_in_projection', totals: { ...ZERO, calls: 1, output: 0 }, models: [],
      measured_metrics: ['calls', 'output'], missing_metrics: ['output'] },
  ];
  const n = view.normalizeUsagePayload(payload);

  // (a) A prompt row: the measured part is a lower bound, the exact buckets stay exact.
  const promptRow = rowFor(view.render(n, 'prompts', null, {}), 'turn-b');
  assert.equal(textOf(cell(promptRow, 'Calls')), '2', 'a fully measured bucket stays exact');
  assert.equal(textOf(cell(promptRow, 'Input without read hit')), '≥ 3', 'one unmeasured cache bucket never hides known input');
  assert.equal(textOf(cell(promptRow, 'Output')), '≥ 100', 'the measured output is retained as a lower bound');
  assert.equal(textOf(cell(promptRow, 'Cost')), '$1.50', 'cost is decided on its own evidence');

  // (b) The group aggregate propagates BOTH sides of the evidence, and its members keep it too.
  const html = view.render(n, 'tasks', null, { tasksExpanded: { combined: true } });
  const group = bodyRows(html).find((row) => row.includes('data-task="combined"'));
  assert.equal(textOf(cell(group, 'Calls')), '2');
  assert.equal(textOf(cell(group, 'Input without read hit')), '≥ 3');
  assert.equal(textOf(cell(group, 'Output')), '≥ 100');
  assert.equal(textOf(cell(group, 'Cost')), '$1.50');
  assert.equal(textOf(cell(rowFor(html, 'turn-b'), 'Output')), '≥ 100', 'members carry the same evidence');

  // (c) Unlinked buckets: an unmeasured output stays unavailable; a GENUINELY measured zero with an
  // unknown contributor is a qualified ≥ 0 (explicit evidence, never a certified zero).
  const rows = bodyRows(html).filter((row) => /class="unlinked"/.test(row));
  assert.equal(rows.length, 2);
  assert.equal(textOf(cell(rows[0], 'Calls')), '1');
  assert.equal(textOf(cell(rows[0], 'Input without read hit')), '≥ 7', 'no cache-write measurement makes the known input a lower bound');
  assert.equal(textOf(cell(rows[0], 'Output')), '—', 'no measured output at all stays unavailable');
  assert.match(cell(rows[0], 'Output'), /did not report this metric/);
  assert.equal(textOf(cell(rows[0], 'Cost')), '$0.50');
  assert.equal(textOf(cell(rows[1], 'Output')), '≥ 0', 'a measured zero with an unknown contributor is a lower bound');
  assert.equal(textOf(cell(rows[1], 'Cost')), '—', 'no cost evidence at all stays unknown');
});

test('a cost with no measured evidence is unknown, never a fabricated subtotal', () => {
  const payload = projectionFixture();
  const turn = payload.task_projection.turns[1];
  // The exact regression: two calls, one of them unpriced, and a null cost. The nominally PRICED call
  // has no observed cost either, so no numeric subtotal may be manufactured.
  turn.totals = { ...ZERO, calls: 2, input: 3, cost_micros: null, unpriced_calls: 1 };
  turn.measured_metrics = ['calls', 'input'];
  turn.missing_metrics = ['cost_micros'];
  const html = view.render(view.normalizeUsagePayload(payload), 'tasks', null, {});
  const row = rowFor(html, 'turn-b');
  assert.equal(textOf(cell(row, 'Calls')), '2', 'the measured call count stays visible');
  const cost = textOf(cell(row, 'Cost'));
  assert.match(cost, /—/);
  assert.match(cost, /1 unpriced/);
  assert.doesNotMatch(cost, /\$0\.00/);
  assert.doesNotMatch(cost, /≥/, 'a dash is never prefixed with ≥');

  // A genuinely measured cost of 0 from a priced free call IS a known zero.
  turn.totals = { ...ZERO, calls: 1, cost_micros: 0, unpriced_calls: 0 };
  turn.measured_metrics = ['calls', 'cost_micros'];
  turn.missing_metrics = [];
  assert.equal(textOf(cell(rowFor(view.render(view.normalizeUsagePayload(payload), 'tasks', null, {}), 'turn-b'), 'Cost')), '$0.00');

  // A partially measured cost keeps its known part as an explicit lower bound; 800 micro-dollars is
  // below the 2-digit display precision, so the exact amount stays in the formatter's title/aria-label.
  turn.totals = { ...ZERO, calls: 3, cost_micros: 800, unpriced_calls: 2 };
  turn.measured_metrics = ['calls', 'cost_micros'];
  turn.missing_metrics = ['cost_micros'];
  const mixedHtml = view.render(view.normalizeUsagePayload(payload), 'tasks', null, {});
  const mixedCost = cell(rowFor(mixedHtml, 'turn-b'), 'Cost');
  assert.equal(textOf(mixedCost), '≥ <$0.01 2 unpriced');
  assert.match(mixedCost, /aria-label="Exact amount \$0\.0008 USD"/);
});

test('the accounting summary keeps nullable sides unknown instead of zero', () => {
  const payload = projectionFixture();
  payload.task_projection.attribution = { session_calls: 3, linked_calls: null, unlinked_calls: null, omitted_calls: null,
    complete: false, reasons: ['metrics_unavailable'], pending_calls: null, pending_turns: null,
    known_cost_micros: null, unpriced_calls: null,
    metrics: { calls: { session: 3, linked: null, unlinked: null, omitted: null } }, mismatched_metrics: [], unavailable_metrics: ['output'],
    projected_partial: { linked: ['output'], unlinked: [] }, projected_known: { linked: { output: 100 }, unlinked: {} } };
  const html = view.render(view.normalizeUsagePayload(payload));
  assert.equal(noteOf(html, 'data-accounting-totals'),
    'Accounting: attributed calls unknown · unlinked calls unknown · the attribution arithmetic is incomplete.');
  assert.doesNotMatch(noteOf(html, 'data-accounting-totals'), /\b0 calls?\b/);
  // The known part of a partial side is retained as explicitly partial, never a bare zero.
  assert.match(noteOf(html, 'data-accounting-partial'), /Bounded subtotals: output ≥ 100/);
  const known = noteOf(html, 'data-accounting-known');
  assert.match(known, /Session calls 3/);
  assert.match(known, /linked unknown/);
  assert.match(known, /unlinked unknown/);
  assert.match(known, /omitted unknown/);
  assert.match(known, /known cost unknown/);
  assert.match(known, /unknown unpriced calls/);
  assert.doesNotMatch(known, /linked 0|unlinked 0|omitted 0|\b0 unpriced/);
  const bucket = payload.task_projection.unlinked[0];
  bucket.totals.calls = null;
  bucket.missing_metrics = ['calls'];
  const unknownReason = noteOf(view.render(view.normalizeUsagePayload(payload)), 'data-accounting-reasons');
  assert.match(unknownReason, /\(calls unknown\)/);
  assert.doesNotMatch(unknownReason, /\b0 calls?\b/);
  bucket.totals.calls = 2;
  bucket.measured_metrics = ['calls'];
  const partialReason = noteOf(view.render(view.normalizeUsagePayload(payload)), 'data-accounting-reasons');
  assert.match(partialReason, /\(≥ 2 calls\)/);
  // Source freshness stays an independent statement.
  assert.match(html, /Source freshness above is a different question from attribution completeness/);
});

test('context unknown differs from zero, source coverage is explicit, setup is actionable', () => {
  const payload = projectionFixture({ coverage: { files_total: 0, files_current: 0, expected_source_count: 2, discovered_source_count: 0,
    missing_source_count: 1, stale_source_count: 0, unknown_source_count: 1, last_observed_at: '2026-10-15T00:00:00Z' },
  last_context: { tokens_ctx: 0, tokens_window: null, tokens_exact: false, provider: 'codex', provider_session_id: 'codex-root' },
  prompts_truncated: true });
  const html = view.render(view.normalizeUsagePayload(payload));
  assert.match(html, /Last observed context<\/div><div class="value">0/);
  assert.match(html, /Estimated snapshot; window unknown/);
  assert.match(html, /Observed through/);
  assert.match(html, /2 expected · 0 discovered · 1 missing · 0 stale · 1 unknown/);
  assert.match(html, /Truncated: prompts/);
  assert.match(html, /class="chip warn" data-chip="coverage"/);
  assert.doesNotMatch(html, /Every file.*read/);
  assert.match(html, /No Jev route is available\./);
  assert.match(html, /Add a TypeSafe or OpenRouter key, or a Portkey integration whose catalogue lists a Jev model \(for example OpenRouter\); then refresh status\./);
  assert.match(html, /href="\/#models"/);
  assert.match(html, /disabled aria-describedby="jev-disabled-reason"/);
  assert.match(html, /There is no previous human turn/);
  assert.match(html, /Response reuse and eligible cache misses: unknown/);
  // The details line names the chosen route, its provider row and its resolved model, and
  // never a gateway host or base_url (none exists in the payload).
  payload.task_grouping = { status: 'ready', configured: true, route: 'portkey', provider_id: 'portkey-int-x-openrouter', model_id: '~typesafe/jev-latest', policy: 'auto' };
  const routed = view.render(view.normalizeUsagePayload(payload));
  assert.match(routed, /route: Portkey · portkey-int-x-openrouter · ~typesafe\/jev-latest; policy: auto/);
  assert.match(routed, /Jev grouping is ready\./);
  assert.doesNotMatch(routed, /exampleco|gw\.example|base_url/);
  payload.task_grouping = { status: 'pending', configured: true, pending: true };
  assert.match(view.render(view.normalizeUsagePayload(payload)), /Jev is routed; grouping is pending/);
});

test('full prompt fetch uses qualified source identity, escapes text and caches by revision', async () => {
  const el = harnessEl(), requests = [], clock = scheduler();
  let payload = projectionFixture();
  const controller = view.createController({ el, scheduler: clock, fetcher: async (url) => {
    requests.push(url);
    if (url.includes('/usage/prompt?')) return reply({ text: '<script>bad</script>\noriginal second line', identity_basis: 'canonical', text_truncated: false });
    if (url.includes('/usage/calls')) return reply({ calls: [] });
    return reply(payload);
  } });
  await controller.load('ctm-1');
  assert.equal(requests.some((url) => url.includes('/usage/prompt?')), false);
  await controller.loadPrompt('turn-b');
  assert.ok(requests.includes('/api/sessions/ctm-1/usage/prompt?provider_session_id=codex-root&prompt_id=same'));
  el.click('[data-prompt-toggle]', 'turn-b');
  assert.match(el.innerHTML, /&lt;script&gt;bad&lt;\/script&gt;\noriginal second line/);
  assert.doesNotMatch(el.innerHTML, /<script>bad/);
  await controller.loadPrompt('turn-b');
  assert.equal(requests.filter((url) => url.includes('/usage/prompt?')).length, 1);
  payload = projectionFixture(); payload.task_projection.revision = 'revision-2';
  await controller.load('ctm-1'); await tick();
  assert.equal(requests.filter((url) => url.includes('/usage/prompt?')).length, 2);
  controller.dispose(); assert.equal(clock.jobs.size, 0);
});

test('task mutation uses revision and 409 reloads server state without optimistic membership', async () => {
  const el = harnessEl(), requests = [], clock = scheduler();
  let reads = 0;
  const controller = view.createController({ el, scheduler: clock, fetcher: async (url, options) => {
    requests.push({ url, options });
    if (options && options.method === 'POST') return reply({ code: 'usage_revision_conflict' }, 409);
    if (url.includes('/usage/calls')) return reply({ calls: [] });
    reads++; return reply(projectionFixture());
  } });
  await controller.load('ctm-1');
  await controller.mutate('turn-b', 'merge_prev');
  const post = requests.find((item) => item.options && item.options.method === 'POST');
  assert.equal(post.url, '/api/sessions/ctm-1/usage/tasks');
  assert.deepEqual(JSON.parse(post.options.body), { turn_key: 'turn-b', action: 'merge_prev', grouping: 'heuristics', expected_revision: 'revision-1' });
  assert.equal(reads, 2);
  assert.match(el.innerHTML, /Tasks changed elsewhere/);
  assert.doesNotMatch(el.innerHTML, /data-task-toggle=/);
  controller.dispose();
});

test('refresh is singleflight, visibility-aware and preserves expanded state and last good data', async () => {
  const el = harnessEl(), clock = scheduler(), waiting = deferred(), listeners = new Map();
  const visibility = { hidden: false, addEventListener(key, fn) { listeners.set(key, fn); }, removeEventListener(key) { listeners.delete(key); } };
  const payload = projectionFixture(); payload.task_projection.tasks = [{ task_key: 'combined', turn_keys: ['turn-a', 'turn-b'], preview: 'Combined', totals: {} }];
  let reads = 0;
  const controller = view.createController({ el, scheduler: clock, visibility, fetcher: async (url) => {
    if (url.includes('/usage/calls')) return reply({ calls: [] });
    reads++; if (reads === 2) return waiting.promise;
    return reply(payload);
  } });
  await controller.load('ctm-1');
  el.click('[data-task-toggle]', 'combined');
  const a = controller.load('ctm-1'), b = controller.load('ctm-1');
  assert.equal(a, b);
  await tick(); assert.equal(reads, 2);
  waiting.resolve(reply({}, 500)); await a;
  assert.match(el.innerHTML, /Showing last good data/);
  assert.match(el.innerHTML, /data-task-toggle="combined" aria-expanded="true"/);
  visibility.hidden = true; listeners.get('visibilitychange')(); assert.equal(clock.jobs.size, 0);
  visibility.hidden = false; listeners.get('visibilitychange')(); await tick();
  assert.equal(reads, 3);
  controller.dispose(); assert.equal(listeners.size, 0); assert.equal(clock.jobs.size, 0);
});

test('session changes abort requests and reject stale JSON even when fetch ignores abort', async () => {
  const el = harnessEl(), clock = scheduler(), decode = deferred(), decoding = deferred();
  let oldSignal;
  const controller = view.createController({ el, scheduler: clock, fetcher: async (url, options) => {
    if (url.includes('/usage/calls')) return reply({ calls: [] });
    if (url.includes('/old/')) { oldSignal = options.signal; return { ok: true, status: 200, json: () => { decoding.resolve(); return decode.promise; } }; }
    return reply(projectionFixture({ session_id: 'new' }));
  } });
  const old = controller.load('old'); await decoding.promise;
  await controller.load('new'); assert.equal(oldSignal.aborted, true);
  decode.resolve(projectionFixture({ session_id: 'old' })); await old;
  assert.equal(controller.current.sessionId, 'new');
  controller.dispose();
});

test('corrected call rows replace by call_key and stale pagination reloads the current cursor', async () => {
  const el = harnessEl(), clock = scheduler(); let callReads = 0;
  const controller = view.createController({ el, scheduler: clock, fetcher: async (url) => {
    if (!url.includes('/usage/calls')) return reply(projectionFixture());
    callReads++;
    if (url.includes('before_key')) return reply({}, 409);
    return reply({ calls: [{ ...call('corrected', 5000), output: callReads }], next: { before_key: 'corrected', before_ts: 5000 } });
  } });
  await controller.load('ctm-1');
  el.toggle('[data-calls-detail]', true); await tick();
  await controller.loadCalls(null);
  const row = bodyRows(el.innerHTML).find((item) => item.includes('data-call="corrected"'));
  assert.equal(textOf(cell(row, 'Output')), '2');
  assert.equal((el.innerHTML.match(/data-call="corrected"/g) || []).length, 1);
  await controller.loadCalls({ before_key: 'corrected', before_ts: 5000 }); await tick();
  assert.match(el.innerHTML, /Reloaded the current call list/);
  assert.equal(callReads, 4);
  controller.dispose();
});

test('grouping status uses cheap probe and mode persists per session', async () => {
  const el = harnessEl(), clock = scheduler(), requests = [];
  const controller = view.createController({ el, scheduler: clock, fetcher: async (url) => {
    requests.push(url);
    if (url === '/api/usage/task-grouping/status') return reply({ configured: true, status: 'pending', pending: true });
    if (url.includes('/usage/calls')) return reply({ calls: [] });
    return reply(projectionFixture());
  } });
  await controller.load('a'); await controller.refreshStatus();
  assert.match(el.innerHTML, /Jev is routed; grouping is pending/);
  await controller.setGrouping('jev'); await controller.load('b'); await controller.load('a');
  assert.equal(requests.filter((url) => url === '/api/usage/task-grouping/status').length, 1);
  assert.equal(requests.at(-2).includes('grouping=jev') || requests.at(-1).includes('grouping=jev'), true);
  controller.dispose();
});

test('source fallback tasks remain visible while canonical attribution is pending', () => {
  const payload = projectionFixture();
  payload.task_projection.canonical_available = false;
  payload.task_projection.complete = false;
  payload.task_projection.turns.forEach((turn) => { turn.identity_basis = 'source_pending'; });
  const html = view.render(view.normalizeUsagePayload(payload));
  assert.match(html, /Canonical attribution is pending; showing source prompt tasks/);
  assert.match(html, /Canonical attribution pending/);
  assert.match(html, /data-prompt="turn-a"/);
  assert.match(html, /data-prompt="turn-b"/);
  // The source-admitted row keeps its MEASURED counts while canonical attribution is pending.
  assert.equal(textOf(cell(rowFor(html, 'turn-b'), 'Calls')), '2');
  assert.doesNotMatch(html, /task grouping is unavailable/);
});

test('calls fetch on details open, refresh only while open, and preserve pagination progress', async () => {
  const el = harnessEl(), clock = scheduler(), requests = [];
  const controller = view.createController({ el, scheduler: clock, fetcher: async (url) => {
    requests.push(url);
    if (!url.includes('/usage/calls')) return reply(projectionFixture());
    return reply({ calls: [call(url.includes('before_key') ? 'older' : 'newest', 5000)],
      next: url.includes('before_key') ? null : { before_key: 'newest', before_ts: 5000 } });
  } });
  await controller.load('ctm-1');
  await controller.load('ctm-1');
  assert.equal(requests.filter((url) => url.includes('/usage/calls')).length, 0);
  el.toggle('[data-calls-detail]', true); await tick();
  assert.equal(requests.filter((url) => url.includes('/usage/calls')).length, 1);
  await controller.loadCalls({ before_key: 'newest', before_ts: 5000 });
  assert.doesNotMatch(el.innerHTML, /data-load-more=/);
  await controller.load('ctm-1'); await tick();
  assert.equal(requests.filter((url) => url.includes('/usage/calls')).length, 3);
  assert.doesNotMatch(el.innerHTML, /data-load-more=/, 'overview refresh does not reset completed pagination');
  el.toggle('[data-calls-detail]', false);
  await controller.load('ctm-1'); await tick();
  assert.equal(requests.filter((url) => url.includes('/usage/calls')).length, 3);
  controller.dispose();
});

test('two-node agent parent cycle is visible once with unresolved hierarchy', () => {
  const n = norm({ agents: [
    { session_id: 'claude-root', agent_id: 'cycle-a', parent_agent_id: 'cycle-b' },
    { session_id: 'claude-root', agent_id: 'cycle-b', parent_agent_id: 'cycle-a' },
  ], rollup: [
    { session_id: 'claude-root', agent_id: 'cycle-a', calls: 3 },
    { session_id: 'claude-root', agent_id: 'cycle-b', calls: 5 },
  ] });
  const html = view.render(n, 'agents');
  assert.equal((html.match(/data-agent="cycle-a"/g) || []).length, 1);
  assert.equal((html.match(/data-agent="cycle-b"/g) || []).length, 1);
  assert.match(html, /Unresolved agent hierarchy/);
  assert.match(html, /3 calls/); assert.match(html, /5 calls/);
});

test('coverage incomplete and missing mappings warn even when discovered files are current', () => {
  const payload = projectionFixture({ coverage: { files_total: 1, files_current: 1, complete: false, discovery: { running: true, paused: false, backlog: 7, last_catalog_sweep_at: 1000, last_page_at: 2000, source_errors_count: 1, error_codes: ['SOURCE_UNAVAILABLE'] } },
    scope: { missing_mappings: [{ ctm_session_id: 'missing-provider' }] } });
  const html = view.render(view.normalizeUsagePayload(payload));
  assert.match(html, /class="chip warn" data-chip="coverage"/);
  assert.match(html, /1 missing provider mappings/);
  assert.match(html, /Source backlog: 7; catalog sweep: <time/);
  assert.match(html, /last source page: <time/);
  assert.match(html, /discovery running/);
  assert.match(html, /Source errors: 1; SOURCE_UNAVAILABLE/);
});

test('boot tolerates browser policy denying the sessionStorage getter', async () => {
  const previousWindow = global.window, previousFetch = global.fetch;
  const el = harnessEl(); let cleanup;
  const browser = { location: { search: '' }, fetch: async () => reply({}, 503),
    addEventListener(name, fn) { if (name === 'pagehide') cleanup = fn; } };
  Object.defineProperty(browser, 'sessionStorage', { get() { throw new Error('storage denied'); } });
  global.window = browser; global.fetch = browser.fetch;
  try {
    const controller = await view.boot({ getElementById(id) { return id === 'usage' ? el : null; } });
    assert.ok(controller); assert.equal(typeof cleanup, 'function'); cleanup();
  } finally {
    if (previousWindow === undefined) delete global.window; else global.window = previousWindow;
    global.fetch = previousFetch;
  }
});


test('call pagination pins revision and overview refresh discards older pages on revision change', async () => {
  const el = harnessEl(), clock = scheduler(), requests = [];
  let revision = 17;
  const payload = projectionFixture(); payload.task_projection.tasks = [{ task_key: 'combined', turn_keys: ['turn-a', 'turn-b'], preview: 'Combined', totals: {} }];
  const controller = view.createController({ el, scheduler: clock, fetcher: async (url) => {
    requests.push(url);
    if (!url.includes('/usage/calls')) return reply(payload);
    const older = url.includes('before_key');
    return reply({ revision, calls: [call(older ? 'old-page' : 'newest-' + revision, 5000)],
      next: older ? null : { before_key: 'cursor', before_ts: 5000 } });
  } });
  await controller.load('ctm-1'); el.click('[data-task-toggle]', 'combined');
  el.toggle('[data-calls-detail]', true); await tick();
  await controller.loadCalls({ before_key: 'cursor', before_ts: 5000 });
  assert.ok(requests.some((url) => url.endsWith('before_key=cursor&expected_revision=17')));
  assert.match(el.innerHTML, /data-call="old-page"/);
  revision = 18; await controller.load('ctm-1'); await tick();
  assert.match(el.innerHTML, /Reset the call cursor to the latest revision/);
  assert.doesNotMatch(el.innerHTML, /data-call="old-page"|data-call="newest-17"/);
  assert.match(el.innerHTML, /data-call="newest-18"/);
  assert.match(el.innerHTML, /data-task-toggle="combined" aria-expanded="true"/);
  await controller.loadCalls({ before_key: 'cursor', before_ts: 5000 });
  assert.ok(requests.at(-1).endsWith('before_key=cursor&expected_revision=18'));
  controller.dispose();
});

test('revision-pinned pagination 409 reloads the current first page without stale records', async () => {
  const el = harnessEl(), clock = scheduler(), requests = [];
  let revision = 17;
  const controller = view.createController({ el, scheduler: clock, fetcher: async (url) => {
    requests.push(url);
    if (!url.includes('/usage/calls')) return reply(projectionFixture());
    if (url.includes('before_key')) { revision = 18; return reply({}, 409); }
    return reply({ revision, calls: [call('revision-' + revision, 5000)], next: { before_key: 'cursor', before_ts: 5000 } });
  } });
  await controller.load('ctm-1'); el.toggle('[data-calls-detail]', true); await tick();
  await controller.loadCalls({ before_key: 'cursor', before_ts: 5000 }); await tick();
  assert.ok(requests.some((url) => url.endsWith('expected_revision=17')));
  assert.doesNotMatch(el.innerHTML, /data-call="revision-17"/);
  assert.match(el.innerHTML, /data-call="revision-18"/);
  assert.match(el.innerHTML, /Reloaded the current call list/);
  controller.dispose();
});

test('call pagination pins core scope and resets old pages on scope change at the same revision', async () => {
  const el = harnessEl(), clock = scheduler(), requests = [];
  let scope = 'a'.repeat(64);
  const controller = view.createController({ el, scheduler: clock, fetcher: async (url) => {
    requests.push(url);
    if (!url.includes('/usage/calls')) return reply(projectionFixture());
    const older = url.includes('before_key');
    return reply({ revision: 17, scope_fingerprint: scope, calls: [call(older ? 'scope-old-page' : 'scope-' + scope[0], 5000)],
      next: older ? null : { before_key: 'cursor', before_ts: 5000 } });
  } });
  await controller.load('ctm-1'); el.toggle('[data-calls-detail]', true); await tick();
  await controller.loadCalls({ before_key: 'cursor', before_ts: 5000 });
  assert.ok(requests.some((url) => url.includes('expected_revision=17&expected_scope=' + 'a'.repeat(64))));
  assert.match(el.innerHTML, /data-call="scope-old-page"/);
  scope = 'b'.repeat(64); await controller.load('ctm-1'); await tick();
  assert.doesNotMatch(el.innerHTML, /data-call="scope-old-page"|data-call="scope-a"/);
  assert.match(el.innerHTML, /data-call="scope-b"/);
  assert.match(el.innerHTML, /Reset the call cursor to the latest revision/);
  await controller.loadCalls({ before_key: 'cursor', before_ts: 5000 });
  assert.ok(requests.at(-1).includes('expected_revision=17&expected_scope=' + 'b'.repeat(64)));
  controller.dispose();
});


test('default refresh scheduler calls native timers with their host receiver', async () => {
  const previousSet = globalThis.setTimeout, previousClear = globalThis.clearTimeout;
  const jobs = new Map(); let next = 0, controller;
  globalThis.setTimeout = function(callback, delay) {
    assert.equal(this, globalThis, 'native timer receiver must be its host');
    assert.equal(delay, 5000);
    const handle = ++next; jobs.set(handle, callback); return handle;
  };
  globalThis.clearTimeout = function(handle) {
    assert.equal(this, globalThis, 'native clear receiver must be its host');
    jobs.delete(handle);
  };
  try {
    controller = view.createController({ el: harnessEl(), fetcher: async () => reply(projectionFixture()) });
    await controller.load('ctm-one');
    assert.equal(jobs.size, 1);
    controller.dispose();
    assert.equal(jobs.size, 0);
  } finally {
    if (controller) controller.dispose();
    globalThis.setTimeout = previousSet; globalThis.clearTimeout = previousClear;
  }
});


test('CLI comparison never turns all-unpriced calls into a zero estimate or a priced gap', () => {
  const payload = fixture({ rollup: [{ session_id: 'claude-root', calls: 2000, cost_micros: null, unpriced_calls: 2000 }],
    reported: [{ session_id: 'claude-root', total_cost_usd: 500 }], coverage: { complete: true } });
  const n = view.normalizeUsagePayload(payload), html = view.render(n);
  assert.equal(n.reported.ledgerUsd, null); assert.equal(n.reported.gapUsd, null);
  const line = textOf((html.match(/data-reported>([\s\S]*?)<\/p>/) || [])[1]);
  assert.equal(line, 'Claude Code reports $500.00; ledger known subtotal unknown · 2,000 unpriced calls (gap unavailable)');
  assert.doesNotMatch(line, /\$0\.00/);
});

test('CLI comparison uses matched priced subtotal and gates gap on complete comparable uncapped scope', () => {
  const base = fixture({ rollup: [
    { session_id: 'claude-root', calls: 2, cost_micros: 1250000, unpriced_calls: 1 },
    { session_id: 'codex-root', calls: 1, cost_micros: 99000000, unpriced_calls: 0 },
  ], reported: [{ session_id: 'claude-root', total_cost_usd: 2 }], coverage: { complete: true } });
  let n = view.normalizeUsagePayload(base);
  assert.equal(n.reported.ledgerUsd, '1.25'); assert.equal(n.reported.unpricedCalls, 1); assert.equal(n.reported.gapUsd, null);
  base.rollup[0].unpriced_calls = 0;
  n = view.normalizeUsagePayload(base); assert.equal(n.reported.gapUsd, '0.75');
  assert.match(textOf(view.render(n)), /ledger estimate \$1\.25 \(gap \$0\.75\)/);
  for (const over of [{ rollup_truncated: true }, { prompts_truncated: true }, { coverage: { complete: false } },
    { totals: { calls: 4000 } }, { scope: { missing_mappings: [{}] } }]) {
    const capped = view.normalizeUsagePayload({ ...base, ...over });
    assert.equal(capped.reported.gapUsd, null);
    assert.match(textOf(view.render(capped)), /gap unavailable/);
  }
});

test('truncated pasted-content and standalone command wrappers are cleaned only in escaped labels', () => {
  const payload = projectionFixture();
  // A preview is a truncated prefix: the real Claude opener (4-hex id) survives, its closer was cut off.
  payload.task_projection.turns[0].preview = '<pasted_content id="ab12">\nLong pasted prefix without a closing wrapper <script>bad';
  const n = view.normalizeUsagePayload(payload);
  const text = '<pasted_content>Full original\n<script>bad</script></pasted_content>';
  const html = view.render(n, 'prompts', null, { expanded: { 'turn-a': true }, promptDetails: { 'turn-a': { text } } });
  // Latest-first presentation is intended, so the row must be selected by its STABLE data-prompt key
  // rather than by DOM position (turn-b renders before turn-a).
  const previewOf = (markup, key) => ((rowFor(markup, key) || '').match(/class="prompt-preview">([\s\S]*?)<\/span>/) || [])[1] || '';
  const preview = previewOf(html, 'turn-a');
  assert.match(preview, /^Long pasted prefix/); assert.doesNotMatch(preview, /pasted_content/);
  assert.match(preview, /&lt;script&gt;bad/); assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;pasted_content&gt;Full original\n&lt;script&gt;bad&lt;\/script&gt;&lt;\/pasted_content&gt;/);
  payload.task_projection.turns[0].preview = '<command-name>/compact</command-name>';
  assert.match(previewOf(view.render(view.normalizeUsagePayload(payload), 'prompts'), 'turn-a'), /^\/compact$/);
});

// Every attribution reason the task projection can emit has a human label in the view. A code
// without one renders as "Unknown attribution"; this names the missing code instead.
test('every unlinked attribution reason task-read can emit has a view label', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'usage-ledger', 'task-read.js'), 'utf8');
  const start = source.indexOf('const unresolvedReason');
  const end = source.indexOf('const bucket = unlinkedBucketFor');
  assert.ok(start > 0 && end > start, 'attribution section markers moved; update this test');
  const codes = new Set([...source.slice(start, end).matchAll(/'((?:native|delegation|prompt|non_prompt|turn_not)_[a-z_]+)'/g)].map((m) => m[1]));
  assert.ok(codes.has('delegation_edge_missing') && codes.has('non_prompt_turn'), 'scan found the known codes');
  const missing = [...codes].filter((code) => view.reasonLabel(code) === 'Unknown attribution');
  assert.deepEqual(missing, []);
});

// A native subagent whose spawn ROW is gone is a different fact from one whose spawn row
// is ambiguous, and the page says so in its own words. A code the view does not know renders as
// "Unknown attribution" -- the regression the label-coverage test above exists to catch.
test('a missing subagent spawn record renders with its own label', () => {
  const payload = projectionFixture();
  payload.task_projection.unlinked[0].reason = 'native_spawn_missing';
  const n = view.normalizeUsagePayload(payload);
  const html = view.render(n);
  assert.equal(view.reasonLabel('native_spawn_missing'), 'Subagent spawn record missing');
  assert.match(html, /Subagent spawn record missing/);
  assert.doesNotMatch(html, /Unknown attribution/);
  assert.equal(noteOf(html, 'data-accounting-reasons'), 'Missing links: Subagent spawn record missing (1 call).');
  // The raw diagnostic code stays available in the details, exactly as for every other reason.
  assert.match(noteOf(html, 'data-accounting-codes'), /Diagnostic codes: native_spawn_missing/);
  // Conservation is unchanged by the relabel: the same one call is still not linked.
  assert.equal(n.attribution.sessionCalls, n.attribution.linkedCalls + n.attribution.unlinkedCalls + n.attribution.omittedCalls);
});
