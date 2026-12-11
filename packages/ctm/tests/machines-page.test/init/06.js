'use strict';
// @test-inputs: ../../../public/js/app/machines-page.js ../../../public/js/machine-pool-shared.js ../../../public/js/core/session-commands.js ../../../public/index.html ../../../public/js/ws/live-dispatch.js ../../../public/js/prompt-diff.js ../../../public/m/machines.js ../../../public/js/app/models-tab.js ../../../public/css/app.css ../../../public/m/app.js ../../../public/**/*.js ../../../public/**/*.html ../../../public/**/*.css ../../../public/js/index/
const S = require('../state');
const assert = require('assert');
const path = require('path');
const test = require('node:test');

test('a block whose routes are all reachable says so, names no route row, and offers no control', () => {
  const client = S.loadMachinesPage({ machines: [] });
  const html = client.context.machinesPageReviewModelsHtml(S.modelled({ delegate: [S.delegatePick({ reach: 'reachable' })] }));
  assert.ok(html.includes('Every route on this machine can be reached.'));
  assert.ok(!html.includes('data-route='), 'nothing unreachable, nothing to list');
  assert.ok(!html.includes('data-role="models-pick"') && !html.includes('data-role="models-remove"'),
    'nothing unreachable → nothing to tick, nothing to remove — no control at all');
  assert.ok(!html.includes('Remove'), 'and not even the word: the row line is the whole block');
  assert.strictEqual(client.context.machinesPageReviewModelsHtml(S.member('plain')), '',
    'no models block, no Models section');
});

// ── "Remove from <machine>" — the desktop half. The phone
// twin of every assertion here is in tests/phone-machines.test.js (PHONE = DESKTOP PARITY: identical
// strings, identical states).
test('the tick sits on the unreachable rows only — never on a /delegate row', () => {
  const client = S.loadMachinesPage({ machines: [] });
  const html = client.context.machinesPageReviewModelsHtml(S.modelled({
    unreachable: [S.unreachableRoute()],
    delegate: [S.delegatePick()],
  }));
  const rows = html.match(/<li class="mpc-review-item"[^>]*>[\s\S]*?<\/li>/g) || [];
  const routeRow = rows.filter((row) => row.includes('data-route='));
  const agentRow = rows.filter((row) => row.includes('data-agent='));
  assert.strictEqual(routeRow.length, 1, 'one row for the route the box cannot reach');
  assert.strictEqual(agentRow.length, 1, 'and one for the /delegate default that names it');
  assert.ok(routeRow[0].includes('data-role="models-pick"'), 'the unreachable row carries the tick');
  assert.ok(routeRow[0].includes('value="corporate-modal"'), 'its value is the route id the box knows');
  assert.ok(routeRow[0].includes('aria-label="Remove corporate-modal from Box box-1"'),
    'and it names the route it would delete');
  assert.ok(!agentRow[0].includes('models-pick'), 'the /delegate row names no route of its own — no control');
  assert.ok(html.indexOf('data-role="models-remove"') > html.indexOf('</ul>'), 'the button is BELOW the list');
  assert.ok(html.includes('data-role="models-remove"') && html.includes(' disabled>'),
    'and starts disabled: nothing is ticked yet');
});

test('the button is armed by a tick and disarmed again when the tick comes off', async () => {
  const client = S.loadMachinesPage({ machines: [S.modelled({ unreachable: [S.unreachableRoute()] })] });
  client.dom.panel.style.display = 'flex';
  await client.context.showMachinesPanel();
  assert.ok(client.context.machinesPageOpenReview('box-1'), 'the dialog mounted');
  const button = S.makeNode('button');
  const boxes = [];
  const overlay = client.context._machinesPageDialog.overlay;
  overlay.querySelector = (selector) => (String(selector) === '[data-role="models-remove"]' ? button : null);
  overlay.querySelectorAll = (selector) => (String(selector) === '[data-role="models-pick"]' ? boxes : []);
  assert.strictEqual(client.context.machinesPageReviewModelsPicked(), 0);
  assert.strictEqual(button.disabled, true, 'nothing ticked → nothing to remove');
  boxes.push({ checked: true, value: 'corporate-modal' });
  assert.strictEqual(client.context.machinesPageReviewModelsPicked(), 1);
  assert.strictEqual(button.disabled, false, 'one tick → armed');
  boxes[0].checked = false;
  assert.strictEqual(client.context.machinesPageReviewModelsPicked(), 0);
  assert.strictEqual(button.disabled, true, 'and back off with the tick');
  client.context.closeMachinesPageDialog();
});

test('the confirm is exact, a cancel is not a request, and only the ticked ids travel', async () => {
  const machines = [S.modelled({
    unreachable: [
      S.unreachableRoute(),
      S.unreachableRoute({ id: 'ollama-local', type: 'ollama', origin: 'http://127.0.0.1:11434' }),
    ],
  })];
  const client = S.loadMachinesPage({ machines });
  client.dom.panel.style.display = 'flex';
  await client.context.showMachinesPanel();
  assert.ok(client.context.machinesPageOpenReview('box-1'));
  const noteNode = S.makeNode('div');
  const boxes = [{ checked: true, value: 'corporate-modal' }, { checked: false, value: 'ollama-local' }];
  const overlay = client.context._machinesPageDialog.overlay;
  overlay.querySelector = (selector) => (String(selector) === '[data-role="review-note"]' ? noteNode : null);
  overlay.querySelectorAll = (selector) => (String(selector) === '[data-role="models-pick"]' ? boxes : []);

  const posts = [];
  let listReads = 0;
  client.context.fetch = (url, init) => {
    const path = String(url).split('?')[0];
    const json = (payload) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
    if (path === '/api/machines') { listReads += 1; return json({ machines }); }
    if (path === '/api/machines/box-1/models/remove') {
      posts.push({ method: init && init.method, body: init && init.body });
      return json({ ok: true, removed: ['corporate-modal'], missing: ['ollama-local'] });
    }
    return json({ ok: true });
  };

  const seen = [];
  client.context.confirm = (message) => { seen.push(String(message)); return false; };
  assert.strictEqual(await client.context.machinesPageReviewRemoveModels('box-1', S.makeNode('button')), false);
  assert.deepStrictEqual(seen,
    ['Deletes these routes and their keys from Box box-1. This hub keeps its own copies.'],
    'the confirm says exactly what happens, and what does not');
  assert.strictEqual(posts.length, 0, 'a cancelled confirm is not a request');
  assert.strictEqual(listReads, 0, 'and not a re-read either');
  assert.strictEqual(noteNode.textContent, '', 'the dialog stays silent — the user already said no');

  client.context.confirm = () => true;
  assert.strictEqual(await client.context.machinesPageReviewRemoveModels('box-1', S.makeNode('button')), true);
  assert.strictEqual(posts.length, 1, 'exactly one POST');
  assert.strictEqual(posts[0].method, 'POST');
  assert.deepStrictEqual(JSON.parse(posts[0].body), { routeIds: ['corporate-modal'] },
    'only the ticked id — the unticked route is not swept up');
  assert.ok(client.callsTo('/api/machines').length + listReads >= 1, 'the list is re-read');
  assert.strictEqual(noteNode.textContent, 'Removed 1 from Box box-1 · 1 already gone',
    'the note counts what went and what was already gone');
  assert.strictEqual(noteNode.classList.contains('bad'), false);
  client.context.closeMachinesPageDialog();
});

test('a refusal is named in plain words (its code kept as data), and nothing in the list moves', async () => {
  const machines = [S.modelled({ unreachable: [S.unreachableRoute()] })];
  const client = S.loadMachinesPage({ machines });
  client.dom.panel.style.display = 'flex';
  await client.context.showMachinesPanel();
  assert.ok(client.context.machinesPageOpenReview('box-1'));
  const noteNode = S.makeNode('div');
  const overlay = client.context._machinesPageDialog.overlay;
  overlay.querySelector = (selector) => (String(selector) === '[data-role="review-note"]' ? noteNode : null);
  overlay.querySelectorAll = (selector) => (String(selector) === '[data-role="models-pick"]'
    ? [{ checked: true, value: 'corporate-modal' }] : []);
  client.context.confirm = () => true;
  let listReads = 0;
  client.context.fetch = (url) => {
    const path = String(url).split('?')[0];
    if (path === '/api/machines') { listReads += 1; return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ machines }) }); }
    return Promise.resolve({
      ok: false,
      status: 403,
      json: () => Promise.resolve({ ok: false, code: 'step_up_required' }),
    });
  };
  assert.strictEqual(await client.context.machinesPageReviewRemoveModels('box-1', S.makeNode('button')), false);
  // A refusal is still named — in the map's own sentence, with the server's code kept on the
  // note's `data-code` instead of in the words the reader has to parse. The passkey step-up ceremony is
  // gone, so `step_up_required` is no longer special-cased: it falls through to the plain line.
  assert.strictEqual(noteNode.textContent, "Couldn't finish that — try again", 'the refusal, in plain words');
  assert.doesNotMatch(noteNode.textContent, /passkey/i);
  assert.strictEqual(noteNode.getAttribute('data-code'), 'step_up_required', 'carrying the server\'s own code');
  assert.strictEqual(noteNode.classList.contains('bad'), true, 'and it reads as a refusal');
  assert.strictEqual(listReads, 0, 'a refusal is not a re-read');
  client.context.closeMachinesPageDialog();
});

test('a hostile route id is escaped in the tick, its label and the button', () => {
  const client = S.loadMachinesPage({ machines: [] });
  const nasty = '"><script>alert(1)</script>';
  const html = client.context.machinesPageReviewModelsHtml(S.modelled({ unreachable: [S.unreachableRoute({ id: nasty })] }));
  assert.doesNotMatch(html, /<script>/);
  assert.ok(html.includes('value="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"'), 'the checkbox value');
  assert.ok(html.includes('aria-label="Remove &quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt; from Box box-1"'),
    'the aria-label');
  assert.ok(html.includes('&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;</span>'), 'the row name');
});

// ── "Use on <box>" — the From-this-hub subsection.
// The routes THIS hub holds and the machine lacks, one row each, each row with its own button; never
// a tick and never a bulk action (nothing here can copy more than one route). The phone twin of every
// assertion is in tests/phone-machines.test.js; the parity test below loads both shipped files.

S.hubRoute = (extra) => Object.assign({
  id: 'local-qwen',
  type: 'openai',
  name: 'Qwen Flash',
  origin: 'http://127.0.0.1:11434',
}, extra || {});

// The open dialog's own state, set the way the read sets it — the presenter is then read exactly as
// the user sees it, with no transport involved.
S.storeFromHub = (client, store) => {
  client.context._machinesPageReview = { instanceId: 'box-1', skipped: {}, fromHub: store };
};

// tests/machines-page.test/init/01.js — append: memoryhelper
test('machineMemoryPct validates the sample basis and recovers the last finite nonnegative history value', function () {
  var c = S.loadMachinesPage();
  var pct = c.context.machineMemoryPct;
  assert.equal(typeof pct, 'function');
  assert.equal(pct({ memUsedBytes: 37, memTotalBytes: 48 }), (37 / 48) * 100);
  assert.equal(pct({ memUsedBytes: 0, memTotalBytes: 8 }), 0);
  assert.equal(pct(null, [30, NaN, null]), 30);
  assert.equal(pct(null, [-1]), null);
  assert.equal(pct(null, [NaN, null]), null);
  assert.equal(pct(null, [Infinity, 12]), 12);
  assert.equal(pct(null), null);
  assert.equal(pct({ memUsedBytes: 4, memTotalBytes: 8 }, [30]), 50, 'a valid sample wins over history');
  [null, {}, { memUsedBytes: null, memTotalBytes: 8 }, { memUsedBytes: '', memTotalBytes: 8 },
    { memUsedBytes: NaN, memTotalBytes: 8 }, { memUsedBytes: -1, memTotalBytes: 8 },
    { memUsedBytes: 4, memTotalBytes: null }, { memUsedBytes: 4, memTotalBytes: 0 },
    { memUsedBytes: 4, memTotalBytes: -8 }, { memUsedBytes: 4, memTotalBytes: Infinity }].forEach(function (sample) {
    assert.equal(pct(sample, [12, 34]), 34, 'invalid basis falls back to finite history');
  });
});

// tests/machines-page.test/init/01.js — append: screenshot
test('sparklineSvg shows a visible No samples state when empty and a 0.01px dot for a singleton', function () {
  var c = S.loadMachinesPage();
  var sparkSvg = c.context.sparklineSvg;
  assert.equal(typeof sparkSvg, 'function');
  [null, [], [null, null], ['x', NaN]].forEach(function (values) {
    var svg = sparkSvg(values);
    assert.match(svg, /^<svg class="machine-spark" width="120" height="28" viewBox="0 0 120 28" role="img" aria-label="No samples"/);
    assert.equal((svg.match(/<text/g) || []).length, 1);
    assert.equal((svg.match(/<path/g) || []).length, 0);
    assert.match(svg, />No samples</);
  });
  var gaps = sparkSvg([0, 10, null, 20, 30]);
  assert.equal((gaps.match(/<path/g) || []).length, 1);
  assert.match(gaps, /aria-hidden="true"/);
  assert.match(gaps, /<path d="M2\.00 26\.00 L31\.00 18\.00 M89\.00 10\.00 L118\.00 2\.00"\/>/);
  var flat = sparkSvg([5, 5, 5]);
  assert.match(flat, /<path d="M2\.00 14\.00 L60\.00 14\.00 L118\.00 14\.00"\/>/);
  var single = sparkSvg([7]);
  assert.match(single, /<path d="M60\.00 14\.00 L60\.01 14\.00"\/>/);
  assert.doesNotMatch(single, /L118\.00/);
});

// tests/machines-page.test/init/01.js — append: recovery
test('cards label the last known stats with their age and — placeholders only when data is genuinely missing', function () {
  var c = S.loadMachinesPage();
  // The card is the view model's markup — render the row through the page's own view.
  var render = function (row, history) { return S.rowCard(c, row, history); };
  assert.equal(typeof c.context.machineCardHtml, 'function');
  var old = S.NOW - 10 * 60 * 1000;
  var cached = S.member('m1', {
    health: 'unreachable',
    stats: { checkedAt: old, sample: { cpuPct: 81, memUsedBytes: 37, memTotalBytes: 48 } }
  });
  var html = render(cached, null);
  assert.match(html, /81%/);
  assert.match(html, /77%/);
  assert.equal((html.match(/>Loading…</g) || []).length, 2);
  // The old always-visible "last known stats" pill is one tooltip LINE inside the ⓘ now.
  assert.match(html, /class="machine-info-line">Stats last read 10m ago\.</,
    'the unreachable row states the age of its last known stats');
  assert.doesNotMatch(html, /last known stats/);
  assert.doesNotMatch(html, /data-el="B7"/, 'the always-visible pill is retired');
  assert.doesNotMatch(html, /stats stale/);
  var bare = S.member('m2', { health: 'reachable' });
  var bareHtml = render(bare, null);
  assert.equal((bareHtml.match(/mpc-spark-val">—/g) || []).length, 2);
  var reachable = S.member('m3', {
    health: 'reachable',
    stats: { checkedAt: old, sample: { cpuPct: 81, memUsedBytes: 37, memTotalBytes: 48 } }
  });
  var reachableHtml = render(reachable, null);
  assert.doesNotMatch(reachableHtml, /mpc-spark-val">—/);
  assert.match(reachableHtml, /class="machine-info-line">Stats last read 10m ago\.</);
  assert.doesNotMatch(reachableHtml, /last known stats/);
});


test('machine metric history: restarting members read retained hub history and failures retain it', async () => {
  const row = S.member('restart', { health: 'restarting', stats: { checkedAt: S.NOW,
    sample: { cpuPct: 81, memUsedBytes: 37, memTotalBytes: 48 } } });
  const c = S.loadMachinesPage({ machines: [row] });
  await c.context.showMachinesPanel();
  assert.equal(c.callsTo('/api/host/stats').filter(x => x.url.includes('machine=')).length, 1);
  const before = c.context._machinesPageState.histories.restart;
  assert.ok(before.samples.length > 0);
  const originalFetch = c.context.fetch;
  c.context.fetch = (url, init) => String(url).includes('machine=restart')
    ? Promise.resolve({ ok: false, status: 503, json: async () => ({ error: 'unavailable' }) })
    : originalFetch(url, init);
  await c.context.loadMachinesPanel();
  const delayed = c.context._machinesPageState.histories.restart;
  assert.deepEqual(delayed.samples, before.samples);
  assert.equal(delayed.history.state, 'cached');
  // The cached history is a tooltip LINE inside the ⓘ ("History delayed" the chip is retired).
  assert.match(c.context.machineCardHtml(row, delayed),
    /class="machine-info-line">Chart history cached through \d{4}-\d{2}-\d{2}T[\d:.]+Z\.</);
  row.health = 'reachable';
  c.context.fetch = originalFetch;
  await c.context.loadMachinesPanel();
  assert.equal(c.context._machinesPageState.histories.restart.history.state, 'live');
  assert.doesNotMatch(c.context.machineCardHtml(row, c.context._machinesPageState.histories.restart), /Chart history cached through/);
});

test('machine memory history keeps missing byte readings as gaps and preserves basis boundaries', () => {
  const c = S.loadMachinesPage();
  const invalid = [null, {}, { memUsedBytes: null, memTotalBytes: 48 },
    { memUsedBytes: '', memTotalBytes: 48 }, { memUsedBytes: -1, memTotalBytes: 48 },
    { memUsedBytes: NaN, memTotalBytes: 48 }, { memUsedBytes: 4, memTotalBytes: 0 }];
  const rows = invalid.concat([{ memUsedBytes: 0, memTotalBytes: 48 }, { memUsedBytes: 37, memTotalBytes: 48 }]);
  assert.deepEqual(Array.from(c.context.machineMemSeries(rows)), invalid.map(() => null).concat([0, 37 / 48 * 100]));
  assert.deepEqual(Array.from(c.context.machineMemSeries([
    { memBasis: 'legacy', memUsedBytes: 40, memTotalBytes: 48 },
    { memBasis: 'in-use-v2', memUsedBytes: 37, memTotalBytes: 48 },
  ])), [null, 37 / 48 * 100]);
  const html = c.context.machineCardHtml(S.member('missing', { stats: {
    checkedAt: S.NOW, sample: { memUsedBytes: null, memTotalBytes: 48 },
  } }), invalid);
  assert.match(html, /mpc-spark-val">—/);
  assert.equal((html.match(/>No samples</g) || []).length, 2);
});

test('history continuity: a failed refresh retains the previously loaded member samples', async () => {
  const c = S.loadMachinesPage({ machines: [S.member('m1')] });
  await c.context.showMachinesPanel();
  const before = c.context._machinesPageState.histories.m1;
  assert.ok(before.samples.length > 0);
  const fetch = c.context.fetch;
  c.context.fetch = (url, init) => String(url).includes('machine=m1')
    ? Promise.resolve({ ok: false, status: 503, json: async () => ({ error: 'unavailable' }) })
    : fetch(url, init);
  await c.context.loadMachinesPanel();
  assert.deepEqual(c.context._machinesPageState.histories.m1.samples, before.samples);
});

test('retained history has a moving 24-hour window and a newest-1440 bound', () => {
  const H = S.loadMachinesPage().context.machineHistoryResult;
  const now = S.NOW;
  const previous = { samples: [now - 86400001, now - 86400000, now - 60000, now, now + 1].map(at => ({ at, cpuPct: 20 })),
    history: { state: 'live', checkedAt: now - 5000 } };
  const result = H(previous, null, now);
  assert.deepEqual(Array.from(result.samples, row => row.at), [now - 86400000, now - 60000, now]);
  assert.equal(result.history.state, 'cached');
  assert.equal(result.latest.at, now);
  assert.equal(previous.samples.length, 5);
  const expired = H(result, null, now + 86400001);
  assert.equal(expired.samples.length, 0);
  assert.equal(expired.latest, null);
  assert.equal(expired.history.state, 'unavailable');
  const many = H(null, { samples: Array.from({ length: 1500 }, (_, i) => ({ at: now - i * 1000 })) }, now);
  assert.equal(many.samples.length, 1440);
  assert.equal(many.samples[0].at, now - 1439000);
  assert.equal(many.samples.at(-1).at, now);
  assert.throws(() => H(null, null, NaN), /clock/);
});

test('late and empty history responses cannot erase observations or regress the verified stamp', () => {
  const H = S.loadMachinesPage().context.machineHistoryResult;
  const now = S.NOW;
  const previous = { samples: [{ at: now, cpuPct: 40 }], history: { state: 'live', checkedAt: now } };
  const result = H(previous, { samples: [{ at: now, cpuPct: 10 }, { at: now - 60000, cpuPct: 20 }],
    history: { state: 'cached', checkedAt: now - 5000 } }, now);
  assert.deepEqual(Array.from(result.samples, row => row.cpuPct), [20, 40]);
  assert.equal(result.history.checkedAt, now);
  assert.equal(result.history.lastSampleAt, now);
  for (const state of ['empty', 'unavailable']) {
    const empty = H(result, { samples: [], history: { state, checkedAt: 0 } }, now);
    assert.equal(empty.samples.length, 2);
    assert.equal(empty.history.checkedAt, now);
    assert.equal(empty.history.state, 'cached');
  }
  const cold = H(null, { samples: [], history: { state: 'unavailable', checkedAt: 0 } }, now);
  assert.equal(cold.history.checkedAt, 0, 'server zero must not be relabelled as a new verification');
  assert.equal(cold.history.state, 'unavailable');
});

test('history status distinguishes loading, unavailable, confirmed empty and retained observations', () => {
  const c = S.loadMachinesPage().context;
  assert.match(c.machineHistorySparkline([], null), /aria-label="Loading…"/);
  assert.match(c.machineHistorySparkline([], { history: { state: 'unavailable' } }), /aria-label="Unavailable"/);
  assert.match(c.machineHistorySparkline([], { history: { state: 'empty' } }), /aria-label="No samples"/);
  assert.match(c.machineHistorySparkline([1, 2], {}), /<path/);
  // The note is the tooltip LINE itself now (plain text, no chip), so the caller places it.
  const note = c.machineHistoryNoteHtml({ history: { state: 'cached', lastSampleAt: S.NOW } });
  assert.equal(note, 'Chart history cached through ' + new Date(S.NOW).toISOString() + '.');
  assert.doesNotMatch(note, /</, 'plain text — never a chip');
  assert.doesNotMatch(note, /History delayed/);
  assert.doesNotMatch(c.machineHistoryNoteHtml({ history: { state: 'cached', lastSampleAt: 0 } }), /1970/);
  assert.equal(c.machineHistoryNoteHtml({ history: { state: 'live' } }), '');
});

test('desktop keeps its own loaded history when its stats request fails', async () => {
  const c = S.loadMachinesPage({ machines: [S.member('m-self')] });
  await c.context.showMachinesPanel();
  const before = c.context._machinesPageState.self;
  assert.ok(before.samples.length > 0);
  const originalFetch = c.context.fetch;
  c.context.fetch = (url, init) => String(url).includes('/api/host/stats') && !String(url).includes('machine=')
    ? Promise.resolve({ ok: false, status: 503, json: async () => ({ error: 'unavailable' }) }) : originalFetch(url, init);
  assert.equal(await c.context.loadMachinesPanel(), true);
  assert.deepEqual(c.context._machinesPageState.self.samples, before.samples);
  assert.equal(c.context._machinesPageState.self.history.state, 'cached');
});

test('an older desktop request cannot prune a newer observation using its start clock', async () => {
  let now = S.NOW;
  const c = S.loadMachinesPage({ machines: [S.member('clocked')], now: () => now });
  await c.context.showMachinesPanel();
  let respond;
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const originalFetch = c.context.fetch;
  c.context.fetch = (url, init) => String(url).includes('machine=clocked')
    ? new Promise(resolve => { respond = resolve; entered(); }) : originalFetch(url, init);
  const olderRead = c.context.machinesPageLoadHistories(now);
  await started;
  now += 120000;
  const newestAt = now - 30000;
  c.context._machinesPageState.histories.clocked = { samples: [{ at: newestAt, cpuPct: 80 }],
    history: { state: 'live', checkedAt: now } };
  respond({ ok: true, json: async () => ({ samples: [{ at: S.NOW, cpuPct: 20 }],
    history: { state: 'live', checkedAt: S.NOW } }) });
  await olderRead;
  const result = c.context._machinesPageState.histories.clocked;
  assert.ok(result.samples.some(sample => sample.at === newestAt));
  assert.equal(result.history.checkedAt, now);
});

// ── The pairing progress flow ────────────────────────────────────────────────
// The ONE progress flow — the SHIPPED `machinesPairRun` in public/js/machine-access-shared.js — driven
// through the SHIPPED desktop page. init/03.js drives this same harness for (markup) and the exit
// paths; the phone spec drives the phone's own sheet.
S.pairRes = (payload, status) => ({ ok: (status || 200) < 400, status: status || 200, json: () => Promise.resolve(payload) });
S.pairSnapshot = (statuses, extra) => Object.assign({ ok: true,
  steps: ['read', 'reach', 'join', 'save', 'announce'].map((id) => Object.assign({ id, status: statuses[id] || 'pending' },
    id === 'reach' ? { index: 1, total: 3, host: 'box.example.test:6481' } : {})) }, extra || {});

S.pairHarness = function pairHarness(options) {
  const clock = { value: S.NOW };
  const client = S.loadMachinesPage(Object.assign({}, options, { now: () => clock.value }));
  const baseFetch = client.context.fetch;
  const posts = [];
  const gets = [];
  // The two pair reads are the test's; every other path stays the page's own fixture — a success closes
  // the dialog and reloads through this same transport.
  client.context.fetch = (url, init) => {
    const path = String(url).split('?')[0];
    if (path !== '/api/machines/pair' && path !== '/api/machines/pair/attempt') return baseFetch(url, init);
    const entry = { path, method: (init && init.method) || 'GET', body: init && init.body, signal: init && init.signal,
      attemptId: decodeURIComponent((String(url).match(/[?&]id=([^&]*)/) || [])[1] || '') };
    const slot = { entry };
    (path === '/api/machines/pair' ? posts : gets).push(slot);
    return new Promise((resolve, reject) => { slot.resolve = resolve; slot.reject = reject; });
  };
  client.context.AbortController = AbortController;   // the browser global's stop aborts through
  client.context.openAddMachineDialog();
  const dialog = client.context._machinesPageDialog;
  dialog.urlInput.value = 'http://192.0.2.2:3556';
  dialog.codeInput.value = 'bcdf-ghjk';
  dialog.confirm.textContent = 'Add machine';         // the shared form's own label (a stub parses no HTML)
  dialog.cancel.textContent = 'Cancel';
  client.context.machinesPageAddDialogUpdate();
  // The DOM stub parses no innerHTML, so the rows are built from the shipped vocabulary — the ids the flow
  // looks up by `data-step`, under the labels machinesPairStepsHtml emits.
  const steps = client.context.MACHINES_PAIR_STEP_IDS.map((id) => {
    const li = S.makeNode('li');
    li.setAttribute('data-step', id);
    li.setAttribute('data-step-status', 'pending');
    li.textContent = client.context.machinesPairStepLabel(id, '');
    return li;
  });
  const nodes = {};
  dialog.progress.querySelectorAll = (selector) => (String(selector) === '[data-step]' ? steps.slice() : []);
  dialog.progress.querySelector = (selector) => (nodes[String(selector)] = nodes[String(selector)] || S.makeNode('span'));
  const at = (id) => steps.filter((li) => li.getAttribute('data-step') === id)[0];
  const api = {
    client, dialog, clock, posts, gets,
    // The poll's own interval, so an unrelated page timer can never be read as the poll.
    flowTimers: () => [...client.pending.values()].filter((timer) => timer.ms === 500),
    postsTo: () => posts.length,
    statusOf: (id) => at(id).getAttribute('data-step-status'),
    textOf: (id) => at(id).textContent,
    elapsed: () => nodes['[data-pair-elapsed]'].textContent,
    announced: () => nodes['[data-pair-status]'].textContent,
    click: () => { api.run = dialog.confirm.listeners.click[0](); return api.run; },
    // A real click runs EVERY listener: the page binds Cancel first (close the dialog), the flow second
    // (stop waiting), so both must be dispatched — that is the surface the operator actually gets.
    stop: () => { dialog.cancel.listeners.click.forEach((fn) => fn()); },
    tick: () => { const due = [...client.pending.values()]; client.pending.clear(); due.forEach((timer) => timer.fn()); },
  };
  return api;
};

test('(desktop): Confirm goes busy, the inputs lock, and the progress list opens on `read` active', async () => {
  const h = S.pairHarness();
  h.click();
  assert.strictEqual(h.dialog.confirm.disabled, true);
  assert.strictEqual(h.dialog.confirm.getAttribute('aria-busy'), 'true');
  assert.strictEqual(h.dialog.confirm.textContent, 'Adding…');
  assert.strictEqual(h.dialog.codeInput.readOnly, true, 'the address and code cannot change mid-flight');
  assert.strictEqual(h.dialog.urlInput.readOnly, true);
  assert.strictEqual(h.dialog.progress.hidden, false, 'the list is shown for the whole attempt');
  assert.strictEqual(h.dialog.progress.getAttribute('aria-busy'), 'true');
  assert.strictEqual(h.statusOf('read') + '/' + h.statusOf('join'), 'active/pending');
  assert.strictEqual(h.dialog.cancel.textContent, 'Stop waiting');
  assert.strictEqual(h.postsTo(), 1, 'and the POST is out');
  h.posts[0].resolve(S.pairRes({ ok: true }, 201));
  assert.strictEqual(await h.run, true);
});

test('twenty clicks in one tick are ONE run and ONE POST — the promise lives on the dialog', async () => {
  const h = S.pairHarness();
  const runs = [];
  for (let i = 0; i < 20; i += 1) runs.push(h.click());
  assert.strictEqual(new Set(runs).size, 1, 'every click got the SAME promise back');
  assert.strictEqual(h.dialog.pairRun, runs[0], 'stored on the dialog, so a later click cannot start a second');
  assert.strictEqual(h.postsTo(), 1, 'exactly one POST');
  h.tick();
  h.tick();
  assert.strictEqual(h.flowTimers().length, 1, 'and never more than one poll timer');
  h.posts[0].resolve(S.pairRes({ ok: true, machine: { instanceId: 'joined' } }, 201));
  assert.strictEqual(await runs[0], true);
  assert.strictEqual(h.dialog.pairRun, null, 'the guard is released once it settles');
  assert.strictEqual(h.flowTimers().length, 0, 'and the poll timer is gone');
});

// ── Machines page search button (public/js/app/machines-search.js) ───────────────────────────────
// The harness DOM is a string-writing stub, so the search tests give the panel a small query layer over fake cards/input.
const MS_SOURCE = require('fs').readFileSync(path.join(__dirname, '..', '..', '..', 'public', 'js', 'app', 'machines-search.js'), 'utf8');
function msHarness(names) {
  const client = S.loadMachinesPage({ machines: names.map((n) => S.member(n)) });
  require('vm').runInContext(MS_SOURCE, client.context, { filename: 'js/app/machines-search.js' });
  const panel = client.dom.panel;
  panel.style.display = 'flex';
  const mk = (extra) => Object.assign(S.makeNode('div'), extra);
  const cards = [mk({ id: 'self', textContent: 'This Mac online', attributes: { 'data-machine-id': 'self-id' } })]
    .concat(names.map((n, i) => mk({ textContent: n + (i === 0 ? ' unreachable' : ' online'), attributes: { 'data-machine-id': n } })));
  const section = mk({ textContent: 'Fleet settings box' });
  const body = mk({});
  body.insertBefore = (node, ref) => { const i = ref ? body.children.indexOf(ref) : -1; if (i < 0) return body.appendChild(node); body.children.splice(i, 0, node); node.parentNode = body; return node; };
  body.querySelector = (sel) => body.children.find((c) => String(sel).includes('mps-nomatch') && c.className.includes('mps-nomatch')) || null;
  const input = mk({ value: '', selectionStart: null, selectionEnd: null, selectionDirection: 'none', focused: 0 });
  input.focus = () => { input.focused += 1; client.context.document.activeElement = input; };
  input.setSelectionRange = (a, b, d) => { input.selectionStart = a; input.selectionEnd = b; input.selectionDirection = d; };
  const count = mk({});
  const open = () => String(panel.innerHTML).includes('data-machines-search="input"');
  panel.querySelectorAll = (sel) => (String(sel).includes('machine-page-card') ? cards : []);
  panel.querySelector = (sel) => {
    sel = String(sel);
    if (sel.includes('="input"')) return open() ? input : null;
    if (sel.includes('="count"')) return open() ? count : null;
    return sel.includes('machines-page-body') ? body : null;
  };
  return { client, panel, cards, section, body, input, count, ctx: client.context };
}
const msShown = (h) => h.cards.filter((c) => c.style.display !== 'none').length;

test('search: header has the button before "Join a pool"; click opens + focuses the input, second click clears and closes', async () => {
  const h = msHarness(['box-a', 'box-b', 'host-c-test']);
  await h.ctx.showMachinesPanel();
  const html = String(h.panel.innerHTML);
  assert.ok(html.indexOf('title="Search machines"') !== -1 && html.indexOf('title="Search machines"') < html.indexOf('Join a pool'));
  assert.ok(html.includes('aria-label="Search machines"') && !html.includes('type="search"'), 'closed: no input');
  h.ctx.machinesSearchToggle();
  assert.ok(String(h.panel.innerHTML).includes('type="search"') && String(h.panel.innerHTML).includes('placeholder="Filter machines…"'));
  assert.ok(h.input.focused >= 1, 'focused on open');
  h.input.value = 'box'; h.ctx.machinesSearchInput('box');
  h.ctx.machinesSearchToggle();
  assert.ok(!String(h.panel.innerHTML).includes('type="search"'), 'closed again');
  assert.strictEqual(msShown(h), 4, 'closing clears the query');
});

test('search: AND filter over id, name and status words; count; empty shows all; non-card sections untouched', async () => {
  const h = msHarness(['box-a', 'box-b', 'host-c-test']);
  await h.ctx.showMachinesPanel();
  h.ctx.machinesSearchToggle();
  h.ctx.machinesSearchInput('box');
  assert.deepStrictEqual(h.cards.map((c) => c.style.display !== 'none'), [false, true, true, false]);
  assert.strictEqual(h.count.textContent, '2 of 4');
  h.ctx.machinesSearchInput('  BOX   unreachable ');
  assert.strictEqual(msShown(h), 1);
  h.ctx.machinesSearchInput('unreachable');
  assert.strictEqual(msShown(h), 1, 'a status word filters');
  h.ctx.machinesSearchInput('online');
  assert.strictEqual(msShown(h), 3);
  h.ctx.machinesSearchInput('');
  assert.strictEqual(msShown(h), 4);
  assert.strictEqual(h.count.textContent, '');
  assert.notStrictEqual(h.section.style.display, 'none', 'only cards are ever hidden');
});

test('search: no match shows the note with the query escaped, and the note goes away again', async () => {
  const h = msHarness(['box-a', 'box-b']);
  await h.ctx.showMachinesPanel();
  h.ctx.machinesSearchToggle();
  h.ctx.machinesSearchInput('<img src=x onerror=1>');
  assert.strictEqual(msShown(h), 0);
  assert.strictEqual(h.body.children.length, 1);
  assert.strictEqual(h.body.children[0].innerHTML, 'No machines match “&lt;img src=x onerror=1&gt;”.');
  assert.ok(!String(h.panel.innerHTML).includes('<img'), 'the query is never written raw into the panel');
  h.ctx.machinesSearchInput('box-a'); // second refilter removes the stale note
  assert.strictEqual(h.body.children.length, 0, 'the stale note is removed');
  assert.strictEqual(msShown(h), 1);
});

test('search: a re-render keeps the input open, the value, the filter, focus and the caret', async () => {
  const h = msHarness(['box-a', 'box-b', 'host-c-test']);
  await h.ctx.showMachinesPanel();
  h.ctx.machinesSearchToggle();
  h.input.value = 'box'; h.input.selectionStart = 1; h.input.selectionEnd = 2;
  h.ctx.document.activeElement = h.input;
  h.ctx.machinesSearchInput('box');
  h.input.focused = 0; h.input.selectionStart = 1; h.input.selectionEnd = 2;
  h.ctx.renderMachinesPage();
  assert.ok(String(h.panel.innerHTML).includes('value="box"'), 'rendered with the current value');
  assert.strictEqual(msShown(h), 2);
  assert.ok(h.input.focused >= 1, 'focus restored');
  assert.deepStrictEqual([h.input.selectionStart, h.input.selectionEnd], [1, 2], 'caret/selection restored');
  // not focused → a poll must not steal focus
  h.ctx.document.activeElement = null; h.input.focused = 0;
  h.ctx.renderMachinesPage();
  assert.strictEqual(h.input.focused, 0);
});

test('search: Escape closes and clears; "/" opens only when the panel is visible and focus is not in a field', async () => {
  const h = msHarness(['box-a']);
  await h.ctx.showMachinesPanel();
  // other modules may share document's keydown list: fan the event out to every listener, as a browser does
  const keydown = (ev) => h.ctx.document.listeners.keydown.forEach((fn) => fn(ev));
  let prevented = 0;
  keydown({ key: '/', target: { tagName: 'INPUT' }, preventDefault() { prevented += 1; } });
  assert.ok(!String(h.panel.innerHTML).includes('type="search"'), 'in a field: ignored');
  h.panel.style.display = 'none';
  keydown({ key: '/', target: { tagName: 'DIV' }, preventDefault() { prevented += 1; } });
  assert.ok(!String(h.panel.innerHTML).includes('type="search"'), 'hidden panel: ignored');
  h.panel.style.display = 'flex';
  keydown({ key: '/', target: { tagName: 'DIV' }, preventDefault() { prevented += 1; } });
  assert.ok(String(h.panel.innerHTML).includes('type="search"'));
  assert.strictEqual(prevented, 1);
  h.input.value = 'x'; h.ctx.machinesSearchInput('x');
  assert.strictEqual(h.ctx.machinesSearchKey({ key: 'Escape', preventDefault() {} }), true);
  assert.ok(!String(h.panel.innerHTML).includes('type="search"'));
  assert.strictEqual(h.ctx.machinesSearchKey({ key: 'a' }), false);
});
