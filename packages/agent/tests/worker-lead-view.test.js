'use strict';

// `memda_worker_status` and
// `memda_worker_wait` answer with the LEAD VIEW by default -- the fields a lead decides on, no
// worker bookkeeping -- and with today's full payload when `verbose: true`.
//
// The payloads are the shared fixture's (packages/shared/fixtures/worker-status-payloads.json): the
// `variants` the CTM producer test pins against the live responses, plus the `lead_view` section's
// non-terminal bodies -- the ~9.8 kB status body (and the 2.2 kB whole-set wait with its watcher
// decisions) that has to come out under 1.5 kB. Nothing here talks to CTM: the client is a stub,
// and the one route the projection does not shrink is exercised directly.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { leadView, resolveWorkerWaitResult, projectWorkerWaitResult } = require('../llm/worker-mcp-routing');
const { WORKER_LEAD_VIEW_OUTPUT_SCHEMA, WORKER_WAIT_TOOL } = require('../mcp-worker-schemas');

const FIXTURE = require('@memda/shared/fixtures/worker-status-payloads.json');
const VARIANTS = FIXTURE.variants;
const REPORT_CAP = 64 * 1024;
const BUDGET_BYTES = 1500;

const bytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
/** A verbatim copy of one fixture payload -- the projection must never mutate its input. */
const copy = (value) => JSON.parse(JSON.stringify(value));

// The lead-view field list, pinned verbatim. Anything else in the view is a leak of
// worker bookkeeping into the lead's context, which is what the lead view exists to stop.
const LEAD_VIEW_KEYS = [
  'ctm_session_id', 'failure', 'generation', 'lead_next_step', 'report_path', 'report_truncated',
  'spend', 'status',
];
// ... plus the fields that ride only when the answer has something to say about them.
const OPTIONAL_KEYS = ['report_text', 'report_delivered', 'report_provisional', 'report_superseded', 'woke_on', 'workers', 'attention', 'denied_tool_calls', 'completeness'];

function assertLeadViewShape(view, { name }) {
  for (const key of Object.keys(view)) {
    assert.ok(LEAD_VIEW_KEYS.includes(key) || OPTIONAL_KEYS.includes(key), `${name}: unexpected lead-view key "${key}"`);
  }
  for (const key of LEAD_VIEW_KEYS) assert.ok(key in view, `${name}: lead-view key "${key}" is missing`);
  // The schema declares exactly those properties, so a schema-driven host and the projection agree.
  assert.deepEqual(
    Object.keys(WORKER_LEAD_VIEW_OUTPUT_SCHEMA.properties).sort(),
    [...LEAD_VIEW_KEYS, ...OPTIONAL_KEYS].sort(),
    `${name}: the declared lead-view schema drifted from the projection`,
  );
}

test('a non-terminal lead-view result serialises to under 1.5 kB (the fixture working payloads)', () => {
  const sizes = {};
  // The `working` status body is the observed ~9 kB case; the whole-set wait is the smaller of the
  // two (its rows are already narrowed) but carries the watcher's decisions.
  const cases = [['working', FIXTURE.lead_view.working, 8000], ['working_wait', FIXTURE.lead_view.working_wait, 2000]];
  for (const [name, payload, minRaw] of cases) {
    const raw = bytes(payload);
    sizes[name] = { raw, view: 0 };
    assert.ok(raw >= minRaw, `${name}: the fixture is the real bookkeeping-heavy body (${raw} bytes)`);
    const view = leadView(copy(payload));
    sizes[name].view = bytes(view);
    assertLeadViewShape(view, { name });
    assert.ok(bytes(view) <= BUDGET_BYTES, `${name}: lead view is ${bytes(view)} bytes, over the ${BUDGET_BYTES}-byte budget`);
  }
  assert.ok(sizes.working.view < sizes.working.raw / 10, `working: ${sizes.working.raw} -> ${sizes.working.view} bytes`);
  assert.ok(sizes.working_wait.view < sizes.working_wait.raw / 2, `working_wait: ${sizes.working_wait.raw} -> ${sizes.working_wait.view} bytes`);
});

test('the lead view keeps the facts a lead acts on and drops the bookkeeping', () => {
  const payload = copy(FIXTURE.lead_view.working);
  const view = leadView(payload);
  assert.equal(view.status, 'working');
  assert.equal(view.ctm_session_id, '');
  assert.equal(view.generation, 1);
  assert.equal(view.report_truncated, false);
  assert.equal(view.report_path, payload.report_path);
  assert.equal(view.spend.usd, 0.041);
  assert.equal(view.failure, null);
  assert.equal(view.lead_next_step, null);
  assert.equal('report_text' in view, false, 'a worker with no report yet hands over no text');
  assert.equal('report_delivered' in view, false);
  for (const dropped of ['request_budget', 'lease', 'event_receipts', 'progress', 'advisories', 'tool_counts', 'watcher_decisions', 'context_tokens', 'final_result', 'retention', 'report_source', 'report_present', 'harness', 'report_citation_rows']) {
    assert.equal(dropped in view, false, `"${dropped}" is not the lead's business`);
  }
});

test('a whole-set wait narrows its worker rows to id/status/terminal and keeps woke_on', () => {
  const payload = copy(VARIANTS.wait_no_id_timeout);
  const view = leadView(payload);
  assertLeadViewShape(view, { name: 'wait_no_id_timeout' });
  assert.equal(view.woke_on, 'timeout');
  assert.equal(view.status, '', 'no worker woke, so no worker status is claimed');
  assert.deepEqual(view.workers, [{ ctm_session_id: 'w-1', status: 'working', terminal: false }]);
  assert.ok(bytes(view) <= BUDGET_BYTES);
});

test('report_text is handed over and final_result never rides beside it', () => {
  const payload = copy(VARIANTS.status_by_id);
  payload.final_result = payload.report_text;
  const view = leadView(payload);
  assertLeadViewShape(view, { name: 'status_by_id' });
  assert.equal(view.report_text, payload.report_text);
  assert.equal('final_result' in view, false, 'final_result repeats the report, so the view never carries both');
  assert.equal('report_delivered' in view, false);
});

test('with no report file the provider result arrives ONCE, as report_text', () => {
  // An exited worker whose report never landed: CTM's report_text is empty and the provider's
  // final_result is all there is -- it becomes the report_text (so CTM's delivery stamp and this
  // fallback agree on "once per generation").
  const first = copy(VARIANTS.codex_exited);
  first.report_text = '';
  first.report_source = 'final_result';
  first.final_result = 'Finished: src/only.js:1 and lib/other.mjs:22 are the evidence.';
  const view = leadView(first);
  assertLeadViewShape(view, { name: 'codex_exited (final_result)' });
  assert.equal(view.report_text, first.final_result);
  assert.equal('final_result' in view, false);

  // The second read of the same generation: CTM says the report was already handed over.
  const second = copy(first);
  second.report_previously_delivered = true;
  const again = leadView(second);
  assert.equal('report_text' in again, false, 'the report is not re-delivered');
  assert.equal(again.report_delivered, true);
  assert.equal(again.report_path, first.report_path);
});

// CTM's dedup (packages/ctm/lib/session-create/wait-payload.js
// applyTerminalReportDedup) withholds the text on every read after the first and says so with
// `report_already_returned: true` + `report_sha256` -- it never sets `report_previously_delivered`.
// A lead view that only understood the first name fell back to `final_result` (the worker's last
// message, usually the report itself) and handed the text over again: 532 triples, ~24.9 M chars.
test('report_already_returned is delivery too -- no report_text, and final_result never stands in', () => {
  const payload = copy(VARIANTS.codex_exited);
  payload.report_previously_delivered = false; // the newer stamp, not the old one, is the fact
  payload.report_already_returned = true;
  payload.final_result = 'X';
  const view = leadView(payload);
  assert.equal('report_text' in view, false, 'the report is not re-delivered');
  assert.equal(view.report_text, undefined);
  assert.equal(view.report_already_returned, true);
  assert.equal(view.report_delivered, true);
  assert.equal(view.report_path, payload.report_path, 'the lead is pointed at the report it already has');
});

test('the withheld text\'s digest rides the view when CTM sent one', () => {
  const payload = copy(VARIANTS.codex_exited);
  payload.report_already_returned = true;
  payload.report_sha256 = 'a'.repeat(64);
  payload.final_result = 'X';
  const view = leadView(payload);
  assert.equal('report_text' in view, false);
  assert.equal(view.report_already_returned, true);
  assert.equal(view.report_sha256, 'a'.repeat(64));
});

test('an undelivered worker with only final_result still arrives ONCE, as report_text', () => {
  // The behaviour is unchanged for a failed/exited worker whose report never landed and which no
  // earlier read delivered: the provider result is all there is, so it is the report_text.
  const payload = copy(VARIANTS.failed);
  payload.report_already_returned = false;
  payload.report_previously_delivered = false;
  payload.final_result = 'X';
  const view = leadView(payload);
  assert.equal(view.report_text, 'X');
  assert.equal('report_already_returned' in view, false, 'nothing was withheld, so nothing is claimed');
  assert.equal(view.report_delivered, undefined);
});

test('two terminal waits on one generation -- the text once, then report_delivered', () => {
  const delivered = copy(VARIANTS.wait_by_id);
  delivered.report_previously_delivered = false;
  const first = leadView(delivered);
  assert.equal(first.report_text, undefined, 'the wait_by_id fixture carries no text of its own');
  assert.equal('report_delivered' in first, false);

  const withText = copy(delivered);
  withText.report_text = '# Report\n\nDone.';
  assert.equal(leadView(withText).report_text, '# Report\n\nDone.');

  const already = copy(delivered);
  already.report_previously_delivered = true;
  const second = leadView(already);
  assert.equal('report_text' in second, false);
  assert.equal(second.report_delivered, true);

  // The whole-set wait hoists the woken worker's facts, so the same rule holds for the shape the
  // 18 kB re-delivery was observed on.
  const set = copy(VARIANTS.wait_no_id);
  set.worker.report_text = '# Report\n\nDone.';
  const setView = leadView(set);
  assertLeadViewShape(setView, { name: 'wait_no_id' });
  assert.equal(setView.status, 'report_ready');
  assert.equal(setView.ctm_session_id, 'w-1', 'hoisted from the nested worker');
  assert.equal(setView.report_text, '# Report\n\nDone.');
  assert.deepEqual(setView.workers, [{ ctm_session_id: 'w-1', status: 'report_ready', terminal: true }]);
  assert.equal('worker' in setView, false, 'the nested worker payload itself is never carried');
  const setAgain = copy(set);
  setAgain.worker.report_previously_delivered = true;
  assert.equal('report_text' in leadView(setAgain), false);
  assert.equal(leadView(setAgain).report_delivered, true);
});

test('a CTM refusal body and the route-hold wait pass through untouched — they describe no worker', () => {
  const conflict = { error: 'wait_args_conflict', detail: 'ctm_session_id and route are mutually exclusive' };
  assert.deepEqual(leadView(conflict), conflict);
  const scope = { error: 'wait_scope_unresolved' };
  assert.deepEqual(leadView(scope), scope);
  const route = copy(VARIANTS.wait_by_route);
  assert.deepEqual(leadView(route), route, 'the route and its admission snapshot are the answer');
});

test('the projection is pure: the input payload is never mutated', () => {
  const payload = copy(FIXTURE.lead_view.working);
  const before = JSON.stringify(payload);
  leadView(payload);
  assert.equal(JSON.stringify(payload), before);
  assert.deepEqual(leadView(null), null);
  assert.equal(leadView('nope'), 'nope');
});

test('verbose: true returns today\'s payload unchanged, for both tools', async () => {
  const payloads = [copy(VARIANTS.status_by_id), copy(VARIANTS.wait_by_id), copy(VARIANTS.wait_no_id), copy(FIXTURE.lead_view.working)];
  for (const payload of payloads) {
    for (const tool of ['memda_worker_status', 'memda_worker_wait']) {
      const client = {
        async workerStatus() { return copy(payload); },
        async waitForWorkers() { return copy(payload); },
      };
      const args = { ctm_session_id: 'w-1', parent_agent_session_id: 'lead-1', verbose: true };
      const resolved = await resolveWorkerWaitResult(client, tool, args, REPORT_CAP);
      const result = projectWorkerWaitResult(resolved, args);
      assert.deepEqual(result, payload, `${tool}: verbose:true is byte-for-byte today's payload`);
      assert.equal(result, resolved, 'and it is the same object, not a copy');
    }
  }
});

test('the default answer is the lead view, and the id the caller asked about is filled in', async () => {
  const payload = copy(VARIANTS.status_by_id);
  const client = { async workerStatus() { return copy(payload); } };
  const resolved = await resolveWorkerWaitResult(client, 'memda_worker_status', { ctm_session_id: 'w-1' }, REPORT_CAP);
  const result = projectWorkerWaitResult(resolved, { ctm_session_id: 'w-1' });
  assertLeadViewShape(result, { name: 'status default' });
  assert.equal(result.ctm_session_id, 'w-1', 'CTM\'s status body names no worker; the caller already knew which one');
  assert.deepEqual({ ...result, ctm_session_id: '' }, leadView(copy(payload)));

  // verbose absent is the same as false.
  const same = projectWorkerWaitResult(resolved, { ctm_session_id: 'w-1', verbose: false });
  assert.deepEqual(same, result);
  // Nothing is projected away from a refusal body.
  const refused = await resolveWorkerWaitResult({}, 'memda_worker_wait', { route: 'A', ctm_session_id: 'x' }, REPORT_CAP);
  assert.deepEqual(projectWorkerWaitResult(refused, { route: 'A', ctm_session_id: 'x' }), { error: 'wait_args_conflict', detail: 'ctm_session_id and route are mutually exclusive' });
});

test('the hook is handed the FULL payload — resolveWorkerWaitResult projects nothing', async () => {
  // The dispatch (mcp-server/parts/02-build-degraded.js) records this result for
  // lib/helper-rules/lead-call-hook.js and only then wraps it, so every field the hook reads
  // (report_source / report_present / report_citation_rows / harness / report_provisional /
  // tool_counts / touched_paths / watcher_decisions) is still on the object it gets. The seam is
  // real: `source` below is the exact object the hook would receive for this call.
  let source = null;
  const payload = copy(VARIANTS.status_by_id);
  payload.tool_counts = { Read: 23, Grep: 18, Bash: 8, Write: 1 };
  payload.touched_paths = ['/repo/src/alpha.js'];
  payload.report_provisional = false;
  const client = { async workerStatus() { source = copy(payload); return source; } };
  const result = await resolveWorkerWaitResult(client, 'memda_worker_status', { ctm_session_id: 'w-1' }, REPORT_CAP);
  assert.equal(result, source, 'the resolve step returns the CTM payload itself');
  for (const key of ['report_source', 'report_present', 'report_citation_rows', 'report_chars', 'harness', 'report_provisional', 'tool_counts', 'touched_paths', 'last_message_path', 'retention', 'request_budget', 'lease', 'spend', 'final_result']) {
    assert.ok(key in result, `the hook still sees "${key}"`);
  }
  // ...and the caller's own answer is the small projection of the same object.
  const view = projectWorkerWaitResult(result, { ctm_session_id: 'w-1' });
  assertLeadViewShape(view, { name: 'status default' });
  assert.equal('tool_counts' in view, false);
  assert.equal(view.spend.usd, payload.spend.usd);
});

test('both read tools declare the `verbose` input', () => {
  assert.equal(WORKER_WAIT_TOOL.inputSchema.properties.verbose.type, 'boolean');
  assert.equal(WORKER_WAIT_TOOL.inputSchema.properties.verbose.default, false);
  // memda_worker_status declares the same object in packages/agent/mcp-contract/init/02.js; that file
  // requires the whole contract module, which this bare-run file deliberately does not load --
  // tests-integration/mcp-contract.test.js covers the served tool list.
  assert.equal(WORKER_WAIT_TOOL.inputSchema.properties.verbose.description, require('../mcp-worker-schemas').VERBOSE_INPUT.description);
});

// CTM marks a
// report file that the worker's finalization answer supersedes (`report_superseded: 'finalization'`
// -- a finalizing request has tools off, so the file can never be updated after it). It rides the
// lead view so the lead knows the file it can still open is not the worker's last word.
// WORKER_LEAD_VIEW_OUTPUT_SCHEMA declares the key and OPTIONAL_KEYS lists it, so the shared
// assertLeadViewShape (exhaustive, schema-driven) covers this case too.
test('report_superseded rides the lead view when CTM sent it, and is absent otherwise', () => {
  const withFact = leadView({ ctm_session_id: 'w1', status: 'report_ready', generation: 3, report_path: '/r/w1.md', report_text: 'suite EXIT=1', report_superseded: 'finalization' });
  assert.equal(withFact.report_superseded, 'finalization', 'the superseded fact rides through');
  assert.equal(withFact.status, 'report_ready');
  assert.equal(withFact.report_text, 'suite EXIT=1', 'the final answer is still the text');
  assertLeadViewShape(withFact, { name: 'report_superseded' });
  assert.equal(WORKER_LEAD_VIEW_OUTPUT_SCHEMA.properties.report_superseded.enum[0], 'finalization');

  const without = leadView({ ctm_session_id: 'w1', status: 'report_ready', generation: 3, report_path: '/r/w1.md', report_text: 'the file' });
  assert.equal('report_superseded' in without, false, 'omitted when CTM sent none');
  assertLeadViewShape(without, { name: 'no-superseded' });

  // The flag is not the text: it rides even when the report text was already returned.
  const returned = leadView({ ctm_session_id: 'w1', status: 'report_ready', generation: 3, report_already_returned: true, report_superseded: 'finalization' });
  assert.equal(returned.report_superseded, 'finalization');
  assert.equal(returned.report_already_returned, true);
  assert.equal('report_text' in returned, false, 'the already-returned text is not re-sent');

  // A non-string or empty value is not a fact.
  assert.equal('report_superseded' in leadView({ ctm_session_id: 'w1', status: 'report_ready', report_superseded: '' }), false);
  assert.equal('report_superseded' in leadView({ ctm_session_id: 'w1', status: 'report_ready', report_superseded: null }), false);
});

// `completeness` -- the sites CTM's related-sites check found on the worker's final diff
// that the worker's ledger left with no disposition. CTM writes the FULL block ({ v, generation, at,
// state, reason?, candidates, addressed, unaddressed[{site,relation,via}], related_rows, ledger }),
// which CTM renders; the LEAD VIEW carries a projection of it -- { state, reason?, candidates,
// addressed, unaddressed_count, unaddressed: [site string] } with at most three sites, each ≤ 100
// chars. CTM omits the key with the related-sites flag off and while a terminal worker's block is
// unwritten, and the projection is absent in exactly those cases too.
// A FULL CTM block, the shape CTM's own host test pins (delegate-worker-status-truth.test).
const fullBlock = (over = {}) => ({
  v: 1, generation: 3, at: 1764600000000, state: 'ok', candidates: 12, addressed: 7,
  unaddressed: [
    { site: 'pkg/b_reverse.py:7', relation: 'same_name_def', via: 'get_items' },
    { site: 'pkg/c_reverse.py:11', relation: 'shared_token', via: 'parse_rows' },
    { site: 'pkg/d_reverse.py:13', relation: 'same_name_def', via: 'get_items' },
    { site: 'pkg/e_reverse.py:17', relation: 'caller_ref', via: 'run' },
  ],
  related_rows: 30, ledger: 'ok', ...over,
});

test('the lead view projects completeness (state, counts, ≤3 site strings) and is absent when CTM sent none', () => {
  const view = leadView({ ctm_session_id: 'w1', status: 'report_ready', generation: 3, report_path: '/r/w1.md', completeness: fullBlock() });
  assertLeadViewShape(view, { name: 'completeness' });
  assert.deepEqual(view.completeness, {
    state: 'ok', candidates: 12, addressed: 7, unaddressed_count: 4,
    unaddressed: ['pkg/b_reverse.py:7', 'pkg/c_reverse.py:11', 'pkg/d_reverse.py:13'],
  }, 'the projection: the verdict, the counts, and at most three site strings in engine order');
  // No relation/via, no v/generation/at/related_rows/ledger: the block's evidence and bookkeeping
  // stay CTM's (the full block is served elsewhere).
  for (const dropped of ['v', 'generation', 'at', 'related_rows', 'ledger']) {
    assert.equal(dropped in view.completeness, false, `${dropped} is not the lead's to read`);
  }
  assert.equal(JSON.stringify(view.completeness).includes('same_name_def'), false, 'no relation in the projection');
  assert.equal(JSON.stringify(view.completeness).includes('get_items'), false, 'no via in the projection');
  assert.equal('report_text' in view, false, 'the projection does not disturb the report rules');
  assert.equal(view.report_path, '/r/w1.md');

  // A skipped or refused block rides too -- "we did not check, and why" is a fact the lead acts on.
  const skipped = leadView({ ctm_session_id: 'w1', status: 'report_ready', completeness: fullBlock({ state: 'skipped', reason: 'flag_off', candidates: 0, addressed: 0, unaddressed: [], related_rows: 0, ledger: 'no_report' }) });
  assertLeadViewShape(skipped, { name: 'completeness-skipped' });
  assert.deepEqual(skipped.completeness, { state: 'skipped', reason: 'flag_off', candidates: 0, addressed: 0, unaddressed_count: 0, unaddressed: [] });
  const refused = leadView({ ctm_session_id: 'w1', status: 'report_ready', completeness: fullBlock({ state: 'error', reason: 'git_failed', candidates: 0, addressed: 0, unaddressed: [] }) });
  assertLeadViewShape(refused, { name: 'completeness-error' });
  assert.equal(refused.completeness.reason, 'git_failed');
  // The status reader's own placeholder while the async check has not written the block yet.
  const pending = leadView({ ctm_session_id: 'w1', status: 'report_ready', completeness: { state: 'pending' } });
  assertLeadViewShape(pending, { name: 'completeness-pending' });
  assert.deepEqual(pending.completeness, { state: 'pending', candidates: 0, addressed: 0, unaddressed_count: 0, unaddressed: [] });

  // The key is absent when CTM sent none (a running worker; the flag off; a review-profile worker).
  for (const payload of [
    { ctm_session_id: 'w1', status: 'working', generation: 1 },
    { ctm_session_id: 'w1', status: 'report_ready', generation: 1, completeness: undefined },
    { ctm_session_id: 'w1', status: 'report_ready', generation: 1, completeness: null },
  ]) {
    assert.equal('completeness' in leadView(payload), false, `no block: ${JSON.stringify(payload)}`);
  }
  // A non-object is not a block, and neither is an object naming no state, whatever a hand-rolled
  // host sends -- the projection never invents a verdict.
  for (const weird of ['ok', 3, true, [], {}, { state: '' }, { state: 7 }]) {
    assert.equal('completeness' in leadView({ ctm_session_id: 'w1', status: 'report_ready', completeness: weird }), false, `${JSON.stringify(weird)} is not a block`);
  }
  // Malformed counts/rows never throw and never leak a non-string site into the projection.
  const malformed = leadView({
    ctm_session_id: 'w1', status: 'report_ready',
    completeness: { state: 'ok', reason: 7, candidates: -1, addressed: 'x', unaddressed: [{ site: 7 }, null, { site: 'p.py:1' }, 'plain.py:2'] },
  });
  assertLeadViewShape(malformed, { name: 'completeness-malformed' });
  assert.deepEqual(malformed.completeness, { state: 'ok', candidates: 0, addressed: 0, unaddressed_count: 4, unaddressed: ['p.py:1', 'plain.py:2'] });
  // A count CTM states itself is CTM's number, even when it exceeds the rows that ride (or exist).
  const stated = leadView({ ctm_session_id: 'w1', status: 'report_ready', completeness: { state: 'ok', unaddressed_count: 9, unaddressed: [{ site: 'a.py:1' }] } });
  assert.equal(stated.completeness.unaddressed_count, 9);
  assert.deepEqual(stated.completeness.unaddressed, ['a.py:1']);
  // The projection stays pure for this key too.
  const input = { ctm_session_id: 'w1', status: 'report_ready', completeness: fullBlock() };
  const before = JSON.stringify(input);
  leadView(input);
  assert.equal(JSON.stringify(input), before);
});

test('the projected completeness key is ≤ 500 bytes at its worst case, and the whole view stays under budget', () => {
  // The realistic case first: CTM's full block with its five-row cap (14 rows would be the block's own
  // over_limit); the view keeps three sites.
  const rows = Array.from({ length: 5 }, (_unused, i) => ({ site: `pkg/b_reverse${i}.py:${i + 1}`, relation: 'same_name_def', via: 'get_items' }));
  const view = leadView({ ctm_session_id: 'w1', status: 'report_ready', generation: 3, report_path: '/r/w1.md', completeness: fullBlock({ unaddressed: rows }) });
  assertLeadViewShape(view, { name: 'completeness-realistic' });
  assert.deepEqual(view.completeness.unaddressed, ['pkg/b_reverse0.py:1', 'pkg/b_reverse1.py:2', 'pkg/b_reverse2.py:3'], 'the first three, in engine order');
  assert.equal(view.completeness.unaddressed_count, 5, 'the count is what CTM found, not how many ride here');
  assert.ok(bytes(view.completeness) <= 500, `completeness is ${bytes(view.completeness)} bytes for a realistic worst case`);
  assert.ok(bytes(view) <= BUDGET_BYTES, `the whole view is ${bytes(view)} bytes, over the ${BUDGET_BYTES}-byte budget`);

  // The worst case the projection must survive: three maximal site strings (the 120-char cap,
  // truncated to this view's 100) with every count at its largest integer. A CTM block may carry
  // more than three sites (its cap is five), so five maximal rows is the input.
  const maxSite = (i) => `pkg/${'d'.repeat(106)}/m${i}.py:${i}`;
  const maxRows = [1, 2, 3, 4, 5].map((i) => ({ site: maxSite(i), relation: 'same_name_def', via: 'v'.repeat(80) }));
  assert.ok(maxRows[0].site.length > 100, 'the CTM site is longer than this view keeps');
  const maxBlock = fullBlock({ unaddressed: maxRows, candidates: 99999, addressed: 99999 });
  const maxView = leadView({ ctm_session_id: 'w1', status: 'report_ready', generation: 3, report_path: '/r/w1.md', completeness: maxBlock });
  assertLeadViewShape(maxView, { name: 'completeness-max' });
  assert.equal(maxView.completeness.unaddressed.length, 3, 'at most three sites');
  for (const site of maxView.completeness.unaddressed) assert.equal(site.length, 100, 'each site is truncated to 100 chars');
  assert.equal(maxView.completeness.unaddressed_count, 5);
  assert.ok(bytes(maxView.completeness) <= 500, `completeness is ${bytes(maxView.completeness)} bytes at its worst case`);
  assert.ok(bytes(maxView) <= BUDGET_BYTES, `the whole worst-case view is ${bytes(maxView)} bytes, over the ${BUDGET_BYTES}-byte budget`);
});
