'use strict';
// @test-inputs: ../../../public/m/machines.js ../../../public/js/app/models-tab.js
const S = require('../state');
const modelsTab = require('../parts/01-models-tab');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const vm = require('vm');



test('the subsection walks its four states — looking, none, refused, one row per route', () => {
  const client = S.loadMachinesPage({ machines: [] });
  const row = S.modelled({});
  // Nothing read for this machine yet: the open path fetches straight away, so this is the first paint.
  assert.ok(client.context.machinesPageReviewFromHubItemsHtml(row)
    .includes('Looking for routes this hub has that Box box-1 lacks…'), 'the loading line');
  // A read that came back with nothing to offer.
  S.storeFromHub(client, { instanceId: 'box-1', routes: [] });
  assert.strictEqual(client.context.machinesPageReviewFromHubItemsHtml(row),
    '<li class="mpc-review-empty">This hub has no other routes Box box-1 could use.</li>');
  // A read that was refused: the renderer words it, so even a raw code handed straight to
  // the renderer comes out as the map's sentence, with the code kept on `data-code`.
  S.storeFromHub(client, { instanceId: 'box-1', error: 'machine_unreachable' });
  assert.strictEqual(client.context.machinesPageReviewFromHubItemsHtml(row),
    '<li class="mpc-review-note" data-code="machine_unreachable">That machine can\'t be reached right now</li>');
  // A read that brought routes: one row each, with the route's own name, type and origin.
  S.storeFromHub(client, { instanceId: 'box-1', routes: [
    S.hubRoute(),
    S.hubRoute({ id: 'corporate-modal', type: 'modal', name: '', origin: 'https://buildhost.example' }),
  ] });
  const html = client.context.machinesPageReviewFromHubItemsHtml(row);
  const rows = html.match(/<li class="mpc-review-item"[^>]*>[\s\S]*?<\/li>/g) || [];
  assert.strictEqual(rows.length, 2, 'one row per route');
  assert.ok(rows[0].includes('data-hub-route="local-qwen"'), 'the row is keyed by the hub route id');
  assert.ok(rows[0].includes('<span class="mpc-review-name">Qwen Flash</span>'), 'the route name');
  assert.ok(rows[0].includes('<span class="mpc-review-meta">openai · http://127.0.0.1:11434</span>'), 'type · origin');
  assert.ok(rows[0].includes('data-role="models-copy"') && rows[0].includes('data-route-id="local-qwen"')
    && rows[0].includes('data-origin="http://127.0.0.1:11434"'), 'the button carries the id and the origin');
  assert.ok(rows[0].includes('>Use on Box box-1</button>'), 'and names the machine it would copy to');
  assert.ok(rows[1].includes('<span class="mpc-review-name">corporate-modal</span>'),
    'a route with no name falls back to its id');
  assert.strictEqual((html.match(/data-role="models-copy"/g) || []).length, 2, 'exactly one control per row');
  // There is NO control that copies more than one route.
  assert.ok(!html.includes('checkbox'), 'no tick');
  assert.ok(!html.includes('models-pick') && !html.includes('models-remove'), 'and no Remove control either');
  assert.ok(!/Use all|Copy all|Use every|Use both/i.test(html), 'no bulk action, in any wording');
  // The subsection itself, and where it sits: after the unreachable list and its Remove control.
  const section = client.context.machinesPageReviewFromHubHtml(row);
  assert.ok(section.includes('data-section="from-hub"') && section.includes('<h5>From this hub</h5>'));
  assert.ok(section.includes('data-role="from-hub"'), 'the list is addressable in place');
  assert.strictEqual(client.context.machinesPageReviewFromHubHtml(S.member('plain')), '', 'no block, no subsection');
  assert.strictEqual(client.context.machinesPageReviewFromHubItemsHtml(S.member('plain')), '');
  const full = client.context.machinesPageReviewModelsHtml(S.modelled({ unreachable: [S.unreachableRoute()] }));
  assert.ok(full.indexOf('data-role="models-remove"') < full.indexOf('data-section="from-hub"'),
    'From this hub comes after the unreachable list and its control');
  assert.ok(full.indexOf('data-section="from-hub"') < full.lastIndexOf('</section>'), 'inside the Models section');
});

test('a hostile route name or origin cannot break the row, its attributes or its button', () => {
  const client = S.loadMachinesPage({ machines: [] });
  S.storeFromHub(client, { instanceId: 'box-1', routes: [
    S.hubRoute({
      id: 'evil',
      type: '"><script>alert(1)</script>',
      name: '"><script>alert(2)</script>',
      origin: 'https://x.example/" onmouseover="alert(3)',
    }),
  ] });
  const html = client.context.machinesPageReviewFromHubItemsHtml(S.modelled({}));
  assert.doesNotMatch(html, /<script>/);
  assert.doesNotMatch(html, /onmouseover="alert\(3\)"/, 'the origin cannot open an attribute of its own');
  assert.ok(html.includes('data-hub-route="evil"'));
  assert.ok(html.includes('&quot;&gt;&lt;script&gt;alert(2)&lt;/script&gt;</span>'), 'the row name is escaped');
  assert.ok(html.includes('&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt; · https://x.example/'),
    'so is the type, in the meta it shares with the origin');
  assert.ok(html.includes('data-origin="https://x.example/&quot; onmouseover=&quot;alert(3)"'),
    'and the origin, in the attribute the POST is built from');
});

test('the open dialog reads the hub\'s copyable routes ONCE, and a repaint is not a re-read', async () => {
  const machines = [S.modelled({ unreachable: [S.unreachableRoute()] })];
  const client = S.loadMachinesPage({ machines });
  client.dom.panel.style.display = 'flex';
  await client.context.showMachinesPanel();
  let copyableReads = 0;
  client.context.fetch = (url) => {
    const path = String(url).split('?')[0];
    const json = (payload) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
    if (path === '/api/machines') return json({ machines });
    if (path.endsWith('/models/copyable')) { copyableReads += 1; return json({ ok: true, routes: [S.hubRoute()] }); }
    return json({ ok: true });
  };
  assert.ok(client.context.machinesPageOpenReview('box-1'));
  await S.flush();
  await S.flush();
  assert.strictEqual(copyableReads, 1, 'one read when the dialog opens');
  assert.ok(client.context.machinesPageReviewFromHubItemsHtml(machines[0]).includes('Use on Box box-1'),
    'the open dialog holds the routes the read brought');
  client.context.machinesPageReviewPaint();
  client.context.machinesPageReviewPaint();
  assert.strictEqual(copyableReads, 1, 'a repaint never re-reads');
  await client.context.machinesPageReviewRefresh();
  assert.strictEqual(copyableReads, 1, 'nor does a plain refresh — only a copy or a remove does');
  client.context.closeMachinesPageDialog();
});

test('a refused offer is named in the subsection and is never retried', async () => {
  const machines = [S.modelled({ unreachable: [S.unreachableRoute()] })];
  const client = S.loadMachinesPage({ machines });
  client.dom.panel.style.display = 'flex';
  await client.context.showMachinesPanel();
  let copyableReads = 0;
  client.context.fetch = (url) => {
    const path = String(url).split('?')[0];
    const json = (payload, status) => Promise.resolve({
      ok: (status || 200) < 400, status: status || 200, json: () => Promise.resolve(payload),
    });
    if (path === '/api/machines') return json({ machines });
    if (path.endsWith('/models/copyable')) {
      copyableReads += 1;
      return json({ ok: false, code: 'machine_unreachable' }, 503);
    }
    return json({ ok: true });
  };
  assert.ok(client.context.machinesPageOpenReview('box-1'));
  await S.flush();
  await S.flush();
  // The refusal is still named, in the map's sentence — the raw code rides `data-code`.
  assert.strictEqual(client.context.machinesPageReviewFromHubItemsHtml(machines[0]),
    '<li class="mpc-review-note" data-code="machine_unreachable">That machine can\'t be reached right now</li>',
    'the refusal, in plain words, with its code kept as data');
  assert.strictEqual(copyableReads, 1, 'no retry loop, no timer');
  client.context.closeMachinesPageDialog();
});

test('the confirm is exact, a cancel is not a request, and only that route travels', async () => {
  const machines = [S.modelled({ unreachable: [S.unreachableRoute()] })];
  const client = S.loadMachinesPage({ machines });
  client.dom.panel.style.display = 'flex';
  await client.context.showMachinesPanel();
  const noteNode = S.makeNode('div');
  const posts = [];
  let listReads = 0;
  let copyableReads = 0;
  client.context.fetch = (url, init) => {
    const path = String(url).split('?')[0];
    const json = (payload) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
    if (path === '/api/machines') { listReads += 1; return json({ machines }); }
    if (path.endsWith('/models/copyable')) { copyableReads += 1; return json({ ok: true, routes: [S.hubRoute()] }); }
    if (path === '/api/machines/box-1/models/copy') {
      posts.push({ method: init && init.method, body: init && init.body });
      return json({ ok: true, routeId: 'local-qwen' });
    }
    return json({ ok: true });
  };
  assert.ok(client.context.machinesPageOpenReview('box-1'));
  await S.flush();
  client.context._machinesPageDialog.overlay.querySelector = (selector) => (
    String(selector) === '[data-role="review-note"]' ? noteNode : null
  );
  const button = S.makeNode('button');
  button.setAttribute('data-route-id', 'local-qwen');
  button.setAttribute('data-origin', 'http://127.0.0.1:11434');

  const seen = [];
  client.context.confirm = (message) => { seen.push(String(message)); return false; };
  assert.strictEqual(await client.context.machinesPageReviewCopyModel('box-1', button), false);
  assert.deepStrictEqual(seen, ['Copies this route and its key to Box box-1. Only this route is copied.'],
    'the confirm says exactly what happens, and that nothing else travels');
  assert.strictEqual(posts.length, 0, 'a cancelled confirm is not a request');
  assert.strictEqual(listReads, 0, 'and not a re-read either');
  assert.strictEqual(copyableReads, 1, 'nor a re-fetch of the offer');
  assert.strictEqual(noteNode.textContent, '', 'the dialog stays silent — the user already said no');

  client.context.confirm = () => true;
  assert.strictEqual(await client.context.machinesPageReviewCopyModel('box-1', button), true);
  assert.strictEqual(posts.length, 1, 'exactly one POST');
  assert.strictEqual(posts[0].method, 'POST');
  assert.deepStrictEqual(JSON.parse(posts[0].body), { routeId: 'local-qwen', expectOrigin: 'http://127.0.0.1:11434' },
    'only the row\'s route and the origin the row was painted with');
  assert.strictEqual(noteNode.textContent, 'Copied Qwen Flash to Box box-1', 'the note names what travelled, where');
  assert.strictEqual(noteNode.classList.contains('bad'), false);
  assert.ok(listReads >= 1, 'the machine list is re-read');
  assert.strictEqual(copyableReads, 2, 'and the offer is re-read — the copied route has left it');
  client.context.closeMachinesPageDialog();
});

test('a refusal is surfaced in plain words (its code kept as data), and nothing in the list moves', async () => {
  const machines = [S.modelled({ unreachable: [S.unreachableRoute()] })];
  const client = S.loadMachinesPage({ machines });
  client.dom.panel.style.display = 'flex';
  await client.context.showMachinesPanel();
  const noteNode = S.makeNode('div');
  let listReads = 0;
  let copyableReads = 0;
  client.context.fetch = (url) => {
    const path = String(url).split('?')[0];
    const json = (payload, status) => Promise.resolve({
      ok: (status || 200) < 400, status: status || 200, json: () => Promise.resolve(payload),
    });
    if (path === '/api/machines') { listReads += 1; return json({ machines }); }
    if (path.endsWith('/models/copyable')) { copyableReads += 1; return json({ ok: true, routes: [S.hubRoute()] }); }
    return json({ ok: false, code: 'route_unreachable_on_machine' }, 409);
  };
  assert.ok(client.context.machinesPageOpenReview('box-1'));
  await S.flush();
  client.context._machinesPageDialog.overlay.querySelector = (selector) => (
    String(selector) === '[data-role="review-note"]' ? noteNode : null
  );
  const button = S.makeNode('button');
  button.setAttribute('data-route-id', 'local-qwen');
  button.setAttribute('data-origin', 'http://127.0.0.1:11434');
  client.context.confirm = () => true;

  assert.strictEqual(await client.context.machinesPageReviewCopyModel('box-1', button), false);
  assert.strictEqual(noteNode.textContent, "Couldn't finish that — try again", 'the refusal, in plain words');
  assert.strictEqual(noteNode.getAttribute('data-code'), 'route_unreachable_on_machine', 'with the 409 code kept as data');
  assert.strictEqual(noteNode.classList.contains('bad'), true, 'and it reads as a refusal');
  assert.strictEqual(listReads, 0, 'a refusal is not a re-read');
  assert.strictEqual(copyableReads, 1, 'nor a re-fetch of the offer');
  client.context.closeMachinesPageDialog();
});

test('a 403 step_up_required is shown the same way — in words, with the code as data', async () => {
  const machines = [S.modelled({ unreachable: [S.unreachableRoute()] })];
  const client = S.loadMachinesPage({ machines });
  client.dom.panel.style.display = 'flex';
  await client.context.showMachinesPanel();
  const noteNode = S.makeNode('div');
  client.context.fetch = (url) => {
    const path = String(url).split('?')[0];
    const json = (payload, status) => Promise.resolve({
      ok: (status || 200) < 400, status: status || 200, json: () => Promise.resolve(payload),
    });
    if (path === '/api/machines') return json({ machines });
    if (path.endsWith('/models/copyable')) return json({ ok: true, routes: [S.hubRoute()] });
    return json({ ok: false, code: 'step_up_required' }, 403);
  };
  assert.ok(client.context.machinesPageOpenReview('box-1'));
  await S.flush();
  client.context._machinesPageDialog.overlay.querySelector = (selector) => (
    String(selector) === '[data-role="review-note"]' ? noteNode : null
  );
  const button = S.makeNode('button');
  button.setAttribute('data-route-id', 'local-qwen');
  button.setAttribute('data-origin', 'http://127.0.0.1:11434');
  client.context.confirm = () => true;
  assert.strictEqual(await client.context.machinesPageReviewCopyModel('box-1', button), false);
  // The passkey step-up ceremony is gone: `step_up_required` is no longer special-cased, so
  // the refusal reads as the plain retry line — never a passkey prompt — with the code kept as data.
  assert.strictEqual(noteNode.textContent, "Couldn't finish that — try again");
  assert.doesNotMatch(noteNode.textContent, /passkey/i);
  assert.strictEqual(noteNode.getAttribute('data-code'), 'step_up_required');
  client.context.closeMachinesPageDialog();
});

test('a row with models but no skills block opens a Models-only dialog', async () => {
  const mine = S.modelled({ unreachable: [S.unreachableRoute()] });
  const client = S.loadMachinesPage({ machines: [mine] });
  client.dom.panel.style.display = 'flex';
  await client.context.showMachinesPanel();
  assert.ok(client.dom.panel.innerHTML.includes('mpc-models-review'), 'the row offers Review');
  assert.ok(client.context.machinesPageOpenReview('box-1'), 'and it opens on a row with no skills block');
  const html = String(client.context._machinesPageDialog.overlay.innerHTML);
  assert.ok(html.includes('Models on Box box-1'), 'the dialog is named for the block the row has');
  assert.ok(html.includes('data-section="models"'));
  assert.ok(!html.includes('data-section="held-back"'), 'the skills sections render nothing');
  assert.ok(!html.includes('data-section="on-box"'));
  assert.ok(!html.includes('data-section="plugins"'));
  assert.ok(html.includes("Models: 7 usable · 1 can't be reached from Box box-1"), 'the sub line is the Models line');
  client.context.closeMachinesPageDialog();
  // The gate is still a gate: a machine with neither block opens nothing.
  assert.strictEqual(client.context.machinesPageOpenReview('nope'), null);
});

test('a hostile origin, model or route string is escaped, never markup', () => {
  const client = S.loadMachinesPage({ machines: [] });
  // The row line carries the count and the label; the /delegate warning carries the model id.
  const row = client.context.machinesPageModelsRowHtml(S.modelled({
    unreachable: [S.unreachableRoute({ origin: '"><script>alert(1)</script>' })],
    delegate: [S.delegatePick({ model: '"><img src=x onerror=alert(1)>' })],
  }));
  assert.doesNotMatch(row, /<img src=x/);
  assert.ok(row.includes('&lt;img src=x onerror=alert(1)&gt;'), 'the warning escapes the model id');
  // The dialog is where the route id, type, origin and model are printed.
  const dialog = client.context.machinesPageReviewDialogHtml(S.modelled({
    unreachable: [S.unreachableRoute({ id: '<b>id</b>', origin: '<i>origin</i>' })],
    delegate: [S.delegatePick({ model: '"><script>alert(1)</script>' })],
  }));
  assert.doesNotMatch(dialog, /<b>id<\/b>/);
  assert.doesNotMatch(dialog, /<i>origin<\/i>/);
  assert.doesNotMatch(dialog, /<script>/);
  assert.ok(dialog.includes('&lt;b&gt;id&lt;/b&gt;') && dialog.includes('&lt;i&gt;origin&lt;/i&gt;'));
  assert.ok(dialog.includes('&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;'));
});

test('parity: the phone renders the desktop\'s Models strings for the same rows', () => {
  // Both surfaces are loaded here on purpose: parity is a claim about the two SHIPPED files, not
  // about either one alone. The phone module's own esc is replaced by an identity so the comparison
  // is over the strings, not over the two escapers' choice of entity (`'` vs `&#39;`).
  const phoneApi = require('../../../public/m/machines.js');
  const phone = phoneApi.create({
    esc: (value) => String(value == null ? '' : value),
    now: () => S.NOW,
    api: () => Promise.reject(new Error('no transport in this spec')),
    toast: () => {},
  });
  const client = S.loadMachinesPage({ machines: [] });
  const rows = [
    S.modelled({}),
    S.modelled({ unreachable: [S.unreachableRoute()] }),
    S.modelled({ usable: 0, unreachable: [S.unreachableRoute(), S.unreachableRoute({ id: 'ollama-local', type: 'ollama', origin: 'http://127.0.0.1:11434' })] }),
    S.modelled({ delegate: [S.delegatePick(), S.delegatePick({ agent: 'codex', model: 'gpt-5.6-sol', reach: 'no_server' })] }),
    S.modelled({ unreachable: [S.unreachableRoute()], delegate: [S.delegatePick()] }),
    S.member('plain'),
    S.member('plain', { models: null }),
  ];
  const warnings = (html) => (String(html).match(/\/delegate on [^<]*/g) || []);
  // Two surfaces, one markup: the class prefix is the only intended difference (`mpc-` desktop, `mp-`
  // phone), and the desktop's own controls carry their wiring inline (`onclick`/`onchange`) while the
  // phone delegates — that attribute is the wiring, not the markup, so it is stripped before the
  // compare. Rows, labels, values, roles, states and wording must match byte for byte.
  const normalized = (html) => String(html)
    .replace(/\s+on(?:click|change)="[^"]*"/g, '')
    .replace(/mpc-/g, 'mp-');
  rows.forEach((row, index) => {
    assert.strictEqual(phone.modelsLineText(row), client.context.machinesPageModelsLineText(row),
      'row ' + index + ': one Models line, two surfaces');
    assert.deepStrictEqual(warnings(phone.modelsRowHtml(row)), warnings(client.context.machinesPageModelsRowHtml(row)),
      'row ' + index + ': the same /delegate sentences, in the same order');
    assert.strictEqual(normalized(phone.reviewModelsHtml(row)), normalized(client.context.machinesPageReviewModelsHtml(row)),
      'row ' + index + ': the same Models section, class prefix aside');
    // The From-this-hub subsection is part of that same section on both surfaces — and with
    // nothing read yet it is the SAME loading line, not two implementations of it.
    assert.strictEqual(normalized(phone.fromHubItemsHtml(row)), normalized(client.context.machinesPageReviewFromHubItemsHtml(row)),
      'row ' + index + ': the same From-this-hub list');
  });
  assert.ok(client.context.machinesPageReviewFromHubItemsHtml(S.modelled({})).includes('Looking for routes'),
    'the fixture really is exercising the loading state');
});

test('parity: the From-this-hub rows are the same strings once the read lands on both surfaces', async () => {
  const routes = [
    S.hubRoute(),
    S.hubRoute({ id: 'corporate-modal', type: 'modal', name: '', origin: 'https://buildhost.example' }),
  ];
  const normalized = (html) => String(html)
    .replace(/\s+on(?:click|change)="[^"]*"/g, '')
    .replace(/mpc-/g, 'mp-');
  // Desktop: the open path fetches `models/copyable` itself, so the comparison is over what the page
  // really paints after a read — not over a fixture pushed into the state.
  const machines = [S.modelled({ unreachable: [S.unreachableRoute()] })];
  const client = S.loadMachinesPage({ machines });
  client.dom.panel.style.display = 'flex';
  await client.context.showMachinesPanel();
  client.context.fetch = (url) => {
    const path = String(url).split('?')[0];
    const json = (payload) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
    if (path === '/api/machines') return json({ machines });
    if (path.endsWith('/models/copyable')) return json({ ok: true, routes });
    return json({ ok: true });
  };
  assert.ok(client.context.machinesPageOpenReview('box-1'));
  await S.flush();
  await S.flush();

  // Phone: the same one read, through the sheet's own open path.
  const phoneApi = require('../../../public/m/machines.js');
  const phone = phoneApi.create({
    esc: (value) => String(value == null ? '' : value),
    now: () => S.NOW,
    api: (path) => Promise.resolve(String(path).endsWith('/models/copyable')
      ? { ok: true, routes }
      : { machines }),
    toast: () => {},
    confirm: () => true,
    // The minimal host the sheet mounts through (mountDialog); no querySelector, so the in-place
    // repaint is a no-op here — the strings under test are the presenter's, on both surfaces.
    document: {
      createElement: () => ({ className: '', innerHTML: '', parentNode: null }),
      body: { appendChild: () => {} },
    },
  });
  phone.state.machines = machines;
  phone.state.loaded = true;
  assert.ok(phone.openReviewSheet('box-1'));
  await S.flush();
  await S.flush();

  assert.strictEqual(normalized(phone.fromHubItemsHtml(machines[0])),
    normalized(client.context.machinesPageReviewFromHubItemsHtml(machines[0])),
    'the rows, labels, meta, roles, values and wording match byte for byte');
  const html = client.context.machinesPageReviewFromHubItemsHtml(machines[0]);
  assert.ok(html.includes('Use on Box box-1'), 'and this is the loaded state, not the loading line');
  client.context.closeMachinesPageDialog();
});

test('Show diff renders per-file lines from public/js/prompt-diff.js — never a second diff', () => {
  const client = S.loadMachinesPage({ machines: [] });
  vm.runInContext(S.PROMPT_DIFF_SOURCE, client.context, { filename: 'prompt-diff.js' });
  assert.strictEqual(typeof client.context.PromptDiff.diffLines, 'function');
  const html = client.context.machinesPageDiffHtml({
    box: { files: [
      { path: 'SKILL.md', text: 'keep\nbox-only\n', binary: false, size: 16 },
      { path: 'blob.bin', text: null, binary: true, size: 2048 },
    ] },
    hub: { files: [{ path: 'SKILL.md', text: 'keep\n', binary: false, size: 5 }, { path: 'gone.md', text: 'x', binary: false, size: 1 }] },
  });
  assert.ok(html.includes('mpc-diff-file') && html.includes('SKILL.md'), 'one block per file, named');
  assert.ok(html.includes('mpc-diff-add') && html.includes('+ box-only'), 'the added line is shown as added');
  assert.ok(html.includes('binary file, ' + client.context.machinesFormatBytes(2048)), 'a binary file says so, with its size');
  assert.ok(html.includes('only on this hub — importing replaces it (a backup is kept)'), 'a hub-only file is called out');
  assert.strictEqual(client.context.machinesPageDiffHtml({}), '<p class="mpc-review-empty">No files on either side.</p>');
  // The desktop page loads the ONE diff module; it never ships its own LCS.
  assert.match(S.INDEX_SOURCE, /<script src="\/js\/prompt-diff\.js/);
  assert.ok(!/function diffLines/.test(S.PAGE_SOURCE), 'machines-page.js does not define a diff algorithm');
});

// ── The sign-in affordance for a REMOTE box ──────────────────────────────────────────────────────
// The Machines page owns "Sign in" for a box whose agent is signed out, and hands the click to the
// AI Providers card helper with `machineId` — so the POST and the poll ride the hub's `?machine=`
// proxy and the block it fills is the card's own markup. `Show sign-in tab` is never offered: the
// tab lives on the box.
test('only a `signed_out` agent gets a Sign in button, and it is scoped to that machine', async () => {
  const client = S.loadMachinesPage({ machines: [
    S.member('box-1', { agents: { claude: 'signed_out', codex: 'signed_in', checkedAt: S.NOW } }),
    S.member('box-2', { agents: { claude: 'unknown', codex: 'signed_out', checkedAt: S.NOW } }),
  ] });
  client.dom.panel.style.display = 'flex';
  await client.context.showMachinesPanel();
  const html = String(client.dom.panel.innerHTML);

  assert.strictEqual((html.match(/data-machine-sign-in="/g) || []).length, 2, 'exactly two sign-in buttons');
  assert.match(html, /data-machine-sign-in="box-1" data-machine-agent="claude"/);
  assert.match(html, /data-machine-sign-in="box-2" data-machine-agent="codex"/);
  assert.strictEqual(html.includes('data-machine-sign-in="box-1" data-machine-agent="codex"'), false,
    'a signed-in agent gets no button');
  assert.strictEqual(html.includes('data-machine-sign-in="box-2" data-machine-agent="claude"'), false,
    '`unknown` is not `signed_out` (Unknown != Dead)');
  // Each button owns the block the card helper fills, keyed by machine+agent, in that order.
  assert.match(html, /data-machine-signin-for="box-1-claude"><button type="button"[^>]*data-machine-sign-in="box-1"[^>]*data-machine-agent="claude"[^>]*>Sign in<\/button><div class="mpc-signin-block" data-machine-sign-in-block="box-1-claude" data-machine-agent="claude">/);
  assert.match(html, /data-machine-sign-in-block="box-2-codex"/);
  // …and the page never offers the box's own tab (there is no local session to activate).
  assert.strictEqual(html.includes('data-show-sign-in-tab'), false, 'never offered for a remote tab');

  // The verdict presenter is the authority (the render above just consumes it).
  assert.deepStrictEqual([...client.context.machinesPageSignedOutAgents({ agents: { claude: 'signed_out', codex: 'signed_out' } })], ['claude', 'codex']);
  for (const agents of [{ claude: 'unknown', codex: 'unknown' }, { claude: 'signed_in', codex: 'signed_in' }, null, {}, 'nope']) {
    assert.deepStrictEqual([...client.context.machinesPageSignedOutAgents({ agents })], [], `no affordance for ${JSON.stringify(agents)}`);
  }

  // The click posts to the provider route scoped to THAT machine (the page's own transport path,
  // taken here because this vm has no models-tab module — the same route the card helper uses).
  assert.strictEqual(client.context.machinesPageSignIn('box-2', 'codex', S.makeNode('button')), true);
  await S.flush();
  const posts = client.calls.filter((call) => call.path === '/api/providers/codex/login' && call.method === 'POST');
  assert.strictEqual(posts.length, 1, 'one POST, on the provider route');
  assert.match(posts[0].url, /[?&]machine=box-2(&|$)/);
  assert.strictEqual(client.calls.filter((call) => call.path === '/api/providers/claude/login').length, 0);
  assert.deepStrictEqual(client.toasts, ['Sign-in started on the machine']);
  // An unknown agent is refused before any request.
  assert.strictEqual(client.context.machinesPageSignIn('box-2', 'gemini', S.makeNode('button')), false);
  await S.flush();
  assert.strictEqual(client.calls.filter((call) => call.path === '/api/providers/gemini/login').length, 0);
});

test('the PHONE renders the same sign-in markup for the same verdicts (parity, not a second feature)', () => {
  const phone = fs.readFileSync(path.join(S.ROOT, 'public', 'm', 'machines.js'), 'utf8');
  // The same three attribute names, on the same element, for the same three-state input.
  // (The phone escapes with its own `esc`; the ATTRIBUTE names are the parity contract.)
  assert.match(phone, /data-machine-sign-in="' \+ esc\(id\) \+ '"/);
  assert.match(phone, /data-machine-agent="' \+ esc\(agent\) \+ '"/);
  assert.match(phone, /data-machine-sign-in-block="' \+ esc\(/);
  assert.match(phone, /'signed_out'/);
  assert.doesNotMatch(phone, /data-show-sign-in-tab/);
  // Both surfaces scope the three provider routes to the machine the same way.
  for (const path of ['/api/providers/login-state?machine=', '/login?machine=', '/login/code?machine=']) {
    assert.ok(phone.includes(path), `the phone must reach ${path}`);
  }
  // The phone owns exactly ONE timer (fix C, its module header names it): the bounded sign-in
  // re-read behind the injectable seam. Never an interval, and never a second setTimeout call site.
  const signInAt = phone.indexOf(' sign-in:');
  assert.ok(signInAt > 0, 'the phone has a sign-in section');
  assert.doesNotMatch(phone, /setInterval/);
  assert.strictEqual((phone.match(/setTimeout\(/g) || []).length, 1, 'exactly one setTimeout call site — the seam');
  assert.match(phone, /SIGN_IN_POLL_MS = 2000/);
  assert.match(phone, /SIGN_IN_POLL_MAX_TICKS = 300/);
  // The refusal copy is the desktop's, verbatim (parity rule).
  assert.match(phone, /That code is from a different sign-in\. Use the link above and try again\./);
  assert.match(phone, /Could not send the code \(' \+ id \+ '\)\./);
});

// ── The block's own bindings, and its repaint gate ───────────────────────
// The Machines page's sign-in block is filled by the AI Providers card's helper, but the card's
// handlers live inside renderModelsCodingAgentRoutes and are scoped to the Coding Agents section — so
// the page binds its own handlers, and it needs its own repaint gate and draft carry (the exact
// typing-wipe defect, where a tick that only re-stamped `account.checkedAt` replaced the code box).
//
// Everything below runs the SHIPPED page source in a vm against a fake element tree: no browser, no
// server, no timers. The card's fingerprint is the real `_modelsProviderLoginRenderKey`, sliced out of
// models-tab.js the way tests-integration/provider-login-broker.test.js slices its helpers.

S.MODELS_TAB_CAPTURE_PROMISE = require('../../../bin/frontend-source').captureFrontendProgram(path.join(S.ROOT, 'public', 'js', 'app', 'models-tab.js'));
test.before(async () => {
  S.MODELS_TAB_CAPTURE = await S.MODELS_TAB_CAPTURE_PROMISE;
  S.MODELS_TAB_SOURCE = S.MODELS_TAB_CAPTURE.data.toString('utf8');
});

// The card helper's own markup, verbatim (the strings pins above): a 'paste' flow takes a code
// a 'browser' flow shows one plus Copy.
S.FAKE_PASTE_MARKUP = '<a data-open-sign-in-page href="https://claude.ai/authorize?x=1">Open sign-in page</a>'
  + '<input data-sign-in-code type="text" />'
  + '<button type="button" data-sign-in-code-submit>Submit code</button>'
  + '<span data-sign-in-hint>After you sign in, the page shows a code. Paste it here.</span>'
  + '<span data-sign-in-error></span>';
S.FAKE_BROWSER_MARKUP = '<code data-sign-in-user-code>ABCD-1234</code>'
  + '<button type="button" data-sign-in-copy-code>Copy code</button>'
  + '<span data-sign-in-hint>Enter this code on the sign-in page.</span>';

S.loginPayload = (flow, account) => ({
  ok: true,
  providers: {
    claude: {
      id: 'claude',
      status: flow ? flow.status : 'signed_out',
      credential: '',
      flow: flow || null,
      account: Object.assign({ signedIn: false, cliPath: '/usr/bin/claude' }, account || {}),
    },
  },
});

S.openPasteFlow = (extra) => Object.assign({
  id: 'claude-flow-1',
  sessionId: 'sess-1',
  status: 'awaiting_user',
  codeEntry: 'paste',
  verificationUrl: 'https://claude.ai/authorize?x=1',
  userCode: '',
}, extra || {});

test('a click on Submit inside a card posts the code for THAT machine and agent', () => {
  const dom = modelsTab.loadSignInDom({ blocks: [
    { machineId: 'box-1', agent: 'claude' },
    { machineId: 'box-2', agent: 'codex' },
  ] });
  const claude = dom.tree['box-1-claude'].block;
  const codex = dom.tree['box-2-codex'].block;

  const preventDefault = () => { dom.prevented += 1; };
  assert.strictEqual(dom.context.machinesPageSignInClick({ target: claude.querySelector('[data-sign-in-code-submit]'), preventDefault }), true);
  assert.strictEqual(dom.prevented, 1, 'the click is handled, so the browser default is stopped');
  assert.strictEqual(dom.submitCalls.length, 1);
  const [providerId, inputEl, errorEl, submitBtn, callOpts] = dom.submitCalls[0];
  assert.strictEqual(providerId, 'claude', 'the block names the agent, the card names the machine');
  assert.strictEqual(inputEl, claude.querySelector('[data-sign-in-code]'), 'the code box inside THIS block');
  assert.strictEqual(errorEl, claude.querySelector('[data-sign-in-error]'));
  assert.strictEqual(submitBtn, claude.querySelector('[data-sign-in-code-submit]'));
  assert.deepStrictEqual({ ...callOpts }, { machineId: 'box-1' }, 'scoped to the machine that owns the card');

  // Enter in the code box does the same thing, once.
  assert.strictEqual(dom.context.machinesPageSignInKeydown({ key: 'Enter', target: claude.querySelector('[data-sign-in-code]'), preventDefault: () => {} }), true);
  assert.strictEqual(dom.submitCalls.length, 2);
  assert.deepStrictEqual({ ...dom.submitCalls[1][4] }, { machineId: 'box-1' });
  // …and any other key is left alone.
  assert.strictEqual(dom.context.machinesPageSignInKeydown({ key: 'a', target: claude.querySelector('[data-sign-in-code]'), preventDefault: () => {} }), false);
  assert.strictEqual(dom.submitCalls.length, 2);

  // codex maps to its own provider id.
  assert.strictEqual(dom.context.machinesPageSignInClick({ target: codex.querySelector('[data-sign-in-code-submit]'), preventDefault: () => {} }), true);
  assert.strictEqual(dom.submitCalls[2][0], 'codex');
  assert.deepStrictEqual({ ...dom.submitCalls[2][4] }, { machineId: 'box-2' });

  // A click outside any block is not ours.
  assert.strictEqual(dom.context.machinesPageSignInClick({ target: dom.panel, preventDefault: () => {} }), false);
  assert.strictEqual(dom.submitCalls.length, 3);
});

test('Copy hands the printed one-time code to the card helper', () => {
  const dom = modelsTab.loadSignInDom({ blocks: [{ machineId: 'box-1', agent: 'codex', html: S.FAKE_BROWSER_MARKUP }] });
  const block = dom.tree['box-1-codex'].block;
  const copyBtn = block.querySelector('[data-sign-in-copy-code]');
  assert.ok(copyBtn, 'a browser-code flow shows Copy');

  assert.strictEqual(dom.context.machinesPageSignInClick({ target: copyBtn, preventDefault: () => {} }), true);
  assert.deepStrictEqual(dom.copyCalls, [['ABCD-1234', copyBtn]]);
  assert.strictEqual(dom.submitCalls.length, 0, 'Copy is not a submit');
});

test('the page binds its delegated listeners on the panel ONCE, before the first card paints', async () => {
  const client = S.loadMachinesPage({ machines: [S.member('box-1', { agents: { claude: 'signed_out', codex: 'signed_in', checkedAt: S.NOW } })] });
  client.dom.panel.style.display = 'flex';
  await client.context.showMachinesPanel();
  // The fleet bar's own dispatcher (view model) sits beside the sign-in pair, and
  // adds the Fleet settings section's own dispatcher: three click listeners,
  // and one keydown — never a second of either on a re-render.
  const clicks = (client.dom.panel.listeners.click || []).length;
  const keys = (client.dom.panel.listeners.keydown || []).length;
  assert.strictEqual(clicks, 3, 'the sign-in pair, the fleet bar dispatcher and the Fleet settings dispatcher');
  assert.strictEqual(keys, 1, 'exactly one keydown listener on the panel');
  // The panel's innerHTML is replaced on every render; the panel element is not, so the bindings
  // survive — and a second render must not add a fourth listener.
  await client.context.loadMachinesPanel();
  assert.strictEqual((client.dom.panel.listeners.click || []).length, clicks, 'still three — the dataset flag guards it');
  assert.strictEqual((client.dom.panel.listeners.keydown || []).length, keys, 'still one');
  assert.strictEqual(client.dom.panel.dataset.mpcSignInBound, '1');
  assert.strictEqual(client.dom.panel.dataset.machinesFleetBound, '1');
  assert.strictEqual(client.dom.panel.dataset.machinesFleetSettingsBound, '1');
});

test('a checkedAt-only tick does not touch the block, and the draft survives the one that does', () => {
  const dom = modelsTab.loadSignInDom({ blocks: [{ machineId: 'box-1', agent: 'claude' }] });
  const block = dom.tree['box-1-claude'].block;

  assert.strictEqual(dom.context.machinesPageRenderSignInBlock('box-1', 'claude', S.loginPayload(S.openPasteFlow(), { checkedAt: 1000 })), true);
  assert.strictEqual(block.writes, 1, 'the first payload paints');

  // Same payload, one probe later: only `account.checkedAt` moved — the card's own render key says so.
  assert.strictEqual(dom.context.machinesPageRenderSignInBlock('box-1', 'claude', S.loginPayload(S.openPasteFlow(), { checkedAt: 2000 })), false);
  assert.strictEqual(block.writes, 1, 'a repaint on every tick is exactly the defect');

  // The user types — value, caret, focus — and a refusal is already on screen.
  const input = block.querySelector('[data-sign-in-code]');
  input.value = 'WXYZ-9';
  input.selectionStart = 3;
  input.selectionEnd = 3;
  dom.doc.activeElement = input;
  block.querySelector('[data-sign-in-error]').textContent = 'kept';

  // A payload that really moves the block (the flow's URL arrived) repaints it…
  assert.strictEqual(dom.context.machinesPageRenderSignInBlock('box-1', 'claude', S.loginPayload(S.openPasteFlow({ verificationUrl: 'https://claude.ai/authorize?x=2' }), { checkedAt: 3000 })), true);
  assert.strictEqual(block.writes, 2);

  // …and the draft comes with it, onto the NEW elements.
  const nextInput = block.querySelector('[data-sign-in-code]');
  assert.notStrictEqual(nextInput, input, 'the write really did replace the code box');
  assert.strictEqual(nextInput.value, 'WXYZ-9', 'the typed code survives the repaint');
  assert.strictEqual(nextInput.selectionStart, 3, 'and the caret');
  assert.strictEqual(nextInput.selectionEnd, 3);
  assert.strictEqual(nextInput.focusCalls, 1, 'and the focus');
  assert.strictEqual(block.querySelector('[data-sign-in-error]').textContent, 'kept', 'and the refusal copy');
});

test('a finished flow refreshes the page surfaces exactly once, even if the payload repeats', () => {
  // The page-render fake (below) keeps the machine in state the way the real page does, so the
  // closed-flow branch's own repaint re-emits the row and the once-per-closed-flow memo is observable.
  const dom = modelsTab.loadPageRenderDom({ machines: [S.renderDomMachine('box-1')] });
  dom.context.renderMachinesPage();
  const completed = () => S.loginPayload(S.openPasteFlow({ status: 'completed', exitCode: 0 }), { checkedAt: 4000 });

  assert.strictEqual(dom.context.machinesPageRenderSignInBlock('box-1', 'claude', completed()), true);
  assert.strictEqual(dom.refreshCount(), 1, 'the Agents fact and the Sign in row move without the 60 s tick');
  assert.strictEqual(dom.button('box-1').disabled, false, 'the row is repainted plain right away');
  assert.strictEqual(dom.button('box-1').textContent, 'Sign in');

  // The same closed flow, delivered again with a field the fingerprint does see: still one refresh
  // (the memo travels with the block across the page repaint).
  assert.strictEqual(dom.context.machinesPageRenderSignInBlock('box-1', 'claude', S.loginPayload(S.openPasteFlow({ status: 'completed', exitCode: 1 }), { checkedAt: 4001 })), true);
  assert.strictEqual(dom.refreshCount(), 1, 'remembered on the node — never once per tick');

  // A DIFFERENT flow finishing is its own refresh.
  assert.strictEqual(dom.context.machinesPageRenderSignInBlock('box-1', 'claude', S.loginPayload(S.openPasteFlow({ id: 'claude-flow-2', status: 'failed', exitCode: 1 }), { checkedAt: 5000 })), true);
  assert.strictEqual(dom.refreshCount(), 2);
});

// ── A full page re-render must keep an open sign-in ──────────────────────────────────────────────
// The page's 60 s poll runs `loadMachinesPanel()`, which calls `renderMachinesPage()` twice, and that
// assigns `panel.innerHTML` from scratch. The page keeps no per-machine login state of its own, so
// before this fix an open sign-in lost its link/code box for up to 2 s, the typed code with it, and
// the row button went back to an enabled "Sign in" (a second click races the running flow). The page
// object below parses the SHIPPED markup, so the assertions are about what the page really writes.



S.renderDomMachine = (id) => ({
  instanceId: id,
  displayName: id,
  hostname: id,
  health: 'reachable',
  peerCredential: 'pool',
  agents: { claude: 'signed_out', codex: 'signed_in' },
  lastSeenAt: S.NOW,
});

test('a full page re-render keeps the open block, its draft, its renderKey and the row button', () => {
  const dom = modelsTab.loadPageRenderDom({ machines: [S.renderDomMachine('box-1')] });

  // The first page render: the block exists, empty, with an enabled Sign in row (nothing known yet).
  dom.context.renderMachinesPage();
  assert.ok(dom.block('box-1-claude'), 'the card renders the block');
  assert.strictEqual(dom.button('box-1').disabled, false);
  assert.strictEqual(dom.button('box-1').textContent, 'Sign in');

  // A tick paints an OPEN paste flow, and the user types into the code box.
  const payload = S.loginPayload(S.openPasteFlow(), { checkedAt: 1000 });
  assert.strictEqual(dom.context.machinesPageRenderSignInBlock('box-1', 'claude', payload), true);
  const before = dom.block('box-1-claude');
  assert.match(before.innerHTML, /data-open-sign-in-page/, 'the link is there');
  const input = before.querySelector('[data-sign-in-code]');
  input.value = 'abc';
  input.selectionStart = 3;
  input.selectionEnd = 3;
  dom.doc.activeElement = input;

  // THE DEFECT: the 60 s poll re-renders the whole panel.
  dom.context.renderMachinesPage();

  const after = dom.block('box-1-claude');
  assert.notStrictEqual(after, before, 'the panel markup really was replaced');
  assert.match(after.innerHTML, /data-open-sign-in-page/, 'the link survives the page render');
  assert.ok(after.querySelector('[data-sign-in-code]'), 'the code box survives the page render');
  assert.strictEqual(after.querySelector('[data-sign-in-code]').value, 'abc', 'the typed code survives');
  assert.strictEqual(after.querySelector('[data-sign-in-code]').selectionStart, 3, 'and its caret');
  assert.strictEqual(after.querySelector('[data-sign-in-code]').focusCalls, 1, 'and its focus');
  assert.strictEqual(dom.button('box-1').disabled, true, 'the row is not offering a second Sign in');
  assert.strictEqual(dom.button('box-1').textContent, 'Opening…', 'the POST label, not "Sign in"');

  // The carried renderKey makes the next identical tick a no-op: one write, from the page render.
  assert.strictEqual(after.writes, 1);
  assert.strictEqual(dom.context.machinesPageRenderSignInBlock('box-1', 'claude', payload), false);
  assert.strictEqual(after.writes, 1, 'no second write for an unchanged payload');

  // The flow finishes: the cache is dropped and the closed-flow branch ITSELF repaints the page (no
  // explicit render here), so the plain, enabled row is back now rather than at the 60 s tick.
  const writesBeforeClose = after.writes;
  assert.strictEqual(dom.context.machinesPageRenderSignInBlock('box-1', 'claude', S.loginPayload(S.openPasteFlow({ status: 'completed', exitCode: 0 }), { checkedAt: 2000 })), true);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(dom.cached(), 'box-1-claude'), false, 'the cache entry is gone');
  assert.ok(after.writes > writesBeforeClose, 'the closed flow repainted the page by itself');
  assert.strictEqual(dom.block('box-1-claude').innerHTML, '', 'the block is empty again');
  assert.strictEqual(dom.button('box-1').disabled, false);
  assert.strictEqual(dom.button('box-1').textContent, 'Sign in');
});

test('the page render carries nothing it was not given — a fresh page paints the plain row', () => {
  const dom = modelsTab.loadPageRenderDom({ machines: [S.renderDomMachine('box-2')] });
  dom.context.renderMachinesPage();
  dom.context.renderMachinesPage();
  assert.strictEqual(dom.block('box-2-claude').innerHTML, '', 'no cached payload, no block content');
  assert.strictEqual(dom.button('box-2').disabled, false);
  assert.strictEqual(dom.button('box-2').textContent, 'Sign in');
  assert.deepStrictEqual(Object.keys(dom.cached()), [], 'and nothing was cached on the way');
});

// ── The Power fact on the desktop cards ──────────────────────────────────────────────────────────
// The presenter is the
// shared machinePowerText; the card is the thin desktop wrapper. Clock injected (NOW), never read
// inside — exactly as machineLoadLine takes its `now`.
S.HOUR_MS = 60 * 60 * 1000;
S.DAY_MS = 24 * S.HOUR_MS;
S.power = (extra) => Object.assign({ onAC: true, lastSleepAt: null, lastWakeAt: null }, extra || {});

test('machinePowerText — absent, battery, AC count, the 24 h edge and an unknown source', () => {
  const c = S.loadMachinesPage({ now: () => S.NOW }).context;
  const agoText = (t) => c.machineAgoText(t, S.NOW);

  assert.strictEqual(c.machinePowerText(null, [], S.NOW), '', 'no sample → empty');
  assert.strictEqual(c.machinePowerText(S.sample(S.NOW), [], S.NOW), '', 'no power fact → empty');
  assert.strictEqual(c.machinePowerText(S.sample(S.NOW, { power: S.power({ onAC: false }) }), [], S.NOW),
    'On battery — lid close will sleep it');

  assert.strictEqual(c.machinePowerText(S.sample(S.NOW, { power: S.power({ onAC: true }) }), [], S.NOW),
    'AC · no sleep in 24 h');

  // 3 DISTINCT sleeps across history; the same lastSleepAt repeated in 20 rows counts ONCE.
  const t1 = S.NOW - 1000;
  const t2 = S.NOW - 5 * S.HOUR_MS;
  const t3 = S.NOW - 10 * S.HOUR_MS;
  const rows = [];
  for (let i = 0; i < 20; i += 1) rows.push(S.sample(S.NOW - i * 1000, { power: S.power({ lastSleepAt: t1 }) }));
  rows.push(S.sample(S.NOW - 6 * S.HOUR_MS, { power: S.power({ lastSleepAt: t2 }) }));
  rows.push(S.sample(S.NOW - 11 * S.HOUR_MS, { power: S.power({ lastSleepAt: t3 }) }));
  const s = S.sample(S.NOW, { power: S.power({ lastSleepAt: t1 }) });
  assert.strictEqual(c.machinePowerText(s, rows, S.NOW),
    'AC · slept 3× in 24 h (last ' + agoText(t1) + ')');

  // 24 h edge: a sleep at now - 24h - 1 has aged out; one at now - 24h + 1 is still counted.
  assert.strictEqual(c.machinePowerText(S.sample(S.NOW, { power: S.power({ lastSleepAt: S.NOW - S.DAY_MS - 1 }) }), [], S.NOW),
    'AC · no sleep in 24 h');
  assert.strictEqual(c.machinePowerText(S.sample(S.NOW, { power: S.power({ lastSleepAt: S.NOW - S.DAY_MS + 1 }) }), [], S.NOW),
    'AC · slept 1× in 24 h (last ' + agoText(S.NOW - S.DAY_MS + 1) + ')');

  // An unknown source (onAC null) drops the 'AC · ' prefix but keeps the count.
  assert.strictEqual(c.machinePowerText(S.sample(S.NOW, { power: S.power({ onAC: null }) }), [], S.NOW),
    'no sleep in 24 h');
});

test('the desktop member card and This Mac card carry the Power fact', () => {
  const client = S.loadMachinesPage({ now: () => S.NOW });
  const s = S.sample(S.NOW, { power: S.power({ onAC: true, lastSleepAt: S.NOW - 60000, lastWakeAt: S.NOW - 30000 }) });
  const rows = [S.sample(S.NOW - 10 * 60 * 1000, { power: S.power({ onAC: true, lastSleepAt: S.NOW - 5 * S.HOUR_MS, lastWakeAt: 0 }) })];
  const expected = client.context.machinePowerText(s, rows, S.NOW);
  assert.ok(expected.indexOf('slept 2× in 24 h') !== -1, expected);

  // Power moved out of the facts <dl> onto the glance row (row 2), judged against
  // the SAME retained history the old fact row used.
  const member = S.member('box-1', { stats: { sample: s, checkedAt: S.NOW } });
  const state = client.context._machinesPageState;
  state.machines = [member];
  state.histories = { 'box-1': rows };
  state.pool = { hasPool: false };
  const card = client.context.machinesPageViewModel().cards[1];
  const html = client.context.machineCardHtml(member, rows, card);
  const glance = /<div class="mpc-glance">([\s\S]*?)<\/div>/.exec(html);
  assert.ok(glance, 'the member card has a glance row');
  assert.ok(glance[1].indexOf(expected) !== -1, 'the member card carries the Power text: ' + expected);

  // This Mac renders the SAME presenter from its own sample + history.
  state.self = { latest: s, samples: rows, instanceId: 'self-1' };
  state.selfSettings = { displayName: 'This Mac', favorite: 0, hidden: 0 };
  state.selfInstanceId = 'self-1';
  const selfCard = client.context.machinesPageViewModel().cards[0];
  const selfHtml = client.context.machinesSelfCardHtml(selfCard);
  const selfGlance = /<div class="mpc-glance">([\s\S]*?)<\/div>/.exec(selfHtml);
  assert.ok(selfGlance, 'This Mac has a glance row');
  assert.ok(selfGlance[1].indexOf(expected) !== -1, 'This Mac carries the same Power text');
});

// ── The Memory and CTM facts on BOTH desktop cards ────────────────────────
// The formatters themselves
// are the SHARED ones (pinned in tests/machine-pool.test.js); what this pins is that both cards call
// them — with the tooltip — and that a fact the row cannot fill is not rendered at all.
test('the pool card and the self card carry the same Memory + CTM facts, tooltips and all', () => {
  const client = S.loadMachinesPage({ machines: [S.member('box-1')] });
  const GB = 1024 * 1024 * 1024;
  const s = S.sample(S.NOW, {
    memBasis: 'in-use-v2',
    memUsedBytes: 40 * GB,
    memTotalBytes: 64 * GB,
    memReclaimableBytes: 6 * GB,
    memPressure: 'warn',
    ctm: { rssBytes: 4.25 * GB, procCount: 12, cores: 3.125, coresBy: { agents: 1.94, tests: 0.8, dev: 0, server: 0.44 } },
  });
  const MEMORY_FACT = '<dt>Memory</dt><dd title="In use by apps and the kernel (macOS: active + wired + compressed; Linux: total − available). 6.0 GB reclaimable (inactive/cache) is not counted.">40 GB / 64 GB · pressure warn</dd>';
  const CTM_TITLE = 'agents 1.9 · tests 0.8 · dev 0.0 · server 0.4 cores; RSS sum over CTM + session process trees';

  const html = client.context.machineCardHtml(S.member('box-1', { stats: { sample: s, checkedAt: S.NOW } }), null);
  assert.ok(html.indexOf(MEMORY_FACT) !== -1, 'the pool card renders the shared Memory text + title');
  assert.ok(html.indexOf('<dt>CTM</dt><dd title="' + CTM_TITLE + '">3.1 cores · 4.3 GB</dd>') !== -1,
    'the pool card renders the shared CTM text + title');

  // This Mac renders the SAME two facts from its own sample (no duplicate formatting on either card).
  const state = client.context._machinesPageState;
  state.self = { latest: s, samples: [s], instanceId: 'self-1' };
  state.selfSettings = { displayName: 'This Mac', favorite: 0, hidden: 0 };
  state.selfInstanceId = 'self-1';
  const selfHtml = client.context.machinesSelfCardHtml();
  assert.strictEqual((selfHtml.match(/<dt>Memory<\/dt>/g) || []).length, 1, 'exactly ONE Memory fact per card');
  assert.ok(selfHtml.indexOf(MEMORY_FACT) !== -1, 'This Mac renders the same Memory text + title');
  assert.ok(selfHtml.indexOf('<dt>CTM</dt><dd title="' + CTM_TITLE + '">3.1 cores · 4.3 GB</dd>') !== -1,
    'This Mac renders the same CTM text + title');

  // On the card: a sample the host could not fill renders NO Memory/CTM row — never "0 B / 0 B".
  const bare = client.context.machineCardHtml(
    S.member('box-2', { stats: { sample: S.sample(S.NOW, { memUsedBytes: null, memTotalBytes: null, ctm: null }), checkedAt: S.NOW } }),
    null,
  );
  assert.doesNotMatch(bare, /<dt>Memory<\/dt>/);
  assert.doesNotMatch(bare, /<dt>CTM<\/dt>/);
});

// ── The fleet line ───────────────────────────────────────────────────────────────────────────────
// The card only SHOWS what the hub's
// reconciler last decided; there is no toggle. The rule is the shared
// presenter machineFleetLine (public/js/machine-pool-shared.js) — the phone card renders the same
// bytes, so the phone half of each of these rows is in tests/phone-machines.test.js.

S.FLEET_BUILD = { sha: 'abcdef1234567', version: '1.2.3', release: 'git' };
S.fleetRow = (fleet, extra) => Object.assign(S.member('box-1', extra || {}), { build: S.FLEET_BUILD, fleet });

test('machineFleetLine — the null cases say nothing at all', () => {
  const c = S.loadMachinesPage().context;
  assert.strictEqual(c.machineFleetLine(null), null, 'no machine, no line');
  assert.strictEqual(c.machineFleetLine(S.member('box-1')), null, 'no fleet block (no reconciler pass) → no line');
  assert.strictEqual(c.machineFleetLine(S.fleetRow(null)), null, 'an explicit null is the same nothing');
  assert.strictEqual(c.machineFleetLine(S.fleetRow({ reason: 'unreachable', target: 'abc1234' })), null,
    'unreachable is already said by the health line — never invent a second status');
  assert.strictEqual(c.machineFleetLine(S.fleetRow({ reason: 'something-new', target: 'abc1234' })), null,
    'a reason this build has never heard of renders nothing rather than a guess');
});

test('machineFleetLine — one row per reason (text + tone)', () => {
  const c = S.loadMachinesPage().context;
  const check = (fleet, text, tone) => {
    const line = c.machineFleetLine(S.fleetRow(fleet));
    assert.ok(line, 'a line for ' + JSON.stringify(fleet.reason));
    assert.strictEqual(line.text, text);
    assert.strictEqual(line.tone, tone);
  };
  const T = '9999999aaaa';

  check({ reason: 'current', target: T }, 'Up to date · abcdef1', 'ok');

  // The three ways the hub says "an update is moving": the two in-flight reasons and the flag.
  check({ reason: 'sending', target: T }, 'Updating to 9999999…', 'pending');
  check({ reason: 'updating', target: T }, 'Updating to 9999999…', 'pending');
  check({ reason: 'behind', target: T, inFlight: true }, 'Updating to 9999999…', 'pending');

  check({ reason: 'restart_pending', target: T }, 'New build on disk — restarts when idle', 'pending');
  check({ reason: 'busy', target: T }, 'Behind — waits for idle sessions', 'pending');
  check({ reason: 'cooldown', target: T }, 'Behind — next update after the 3 h cooldown', 'pending');
  check({ reason: 'behind', target: T }, 'Behind — queued', 'pending');
  check({ reason: 'another_box_updating', target: T }, 'Behind — queued', 'pending');

  check({ reason: 'not_git', target: T }, 'Not a git checkout — not auto-updated', 'muted');
  check({ reason: 'not_main', target: T }, 'Not on main — not auto-updated', 'muted');
  check({ reason: 'dirty', target: T }, 'Local changes — not auto-updated', 'muted');
  check({ reason: 'diverged', target: T }, 'Has commits the hub lacks — not auto-updated', 'muted');
});

test('machineFleetLine — already_attempted reads the hub\'s own lastVerdict', () => {
  const c = S.loadMachinesPage().context;
  const check = (lastVerdict, text, tone, label) => {
    const line = c.machineFleetLine(S.fleetRow({ reason: 'already_attempted', target: '9999999aaaa', lastVerdict }));
    assert.ok(line, label);
    assert.strictEqual(line.text, text, label);
    assert.strictEqual(line.tone, tone, label);
  };

  check({ verdict: 'updated', reason: '' }, 'Up to date · abcdef1', 'ok', 'a proven update is the ok state');
  check({ verdict: 'rolled_back', reason: 'health check failed' }, 'Update rolled back: health check failed', 'warn', 'rolled back');
  check({ verdict: 'rolled_back', reason: '' }, 'Update rolled back', 'warn', 'an empty reason drops the ": …" part');
  check({ verdict: 'manual_intervention', reason: 'wrong branch' }, 'Update failed — needs a manual fix: wrong branch', 'warn', 'manual');
  check({ verdict: 'refused', reason: 'dirty tree' }, 'Update refused: dirty tree', 'warn', 'refused');
  check({ verdict: 'timeout', reason: 'no answer in 5m' }, 'Update timed out', 'warn', 'a timeout carries no reason');
  // Anything else (e.g. `sent`, or no record at all) is NOT a success: it stays muted, never inventing one.
  check({ verdict: 'sent', reason: 'hub commit 9999999' }, 'Behind — waits for the next hub commit', 'muted', 'sent is not done');
  check(null, 'Behind — waits for the next hub commit', 'muted', 'no verdict record at all');
});

test('machineFleetLine — the tooltip names both shas and the last verdict', () => {
  const c = S.loadMachinesPage().context;
  const plain = c.machineFleetLine(S.fleetRow({ reason: 'current', target: '9999999aaaa' }));
  assert.strictEqual(plain.title, 'running abcdef1 · hub 9999999');

  const withVerdict = c.machineFleetLine(S.fleetRow({
    reason: 'already_attempted', target: '9999999aaaa', lastVerdict: { verdict: 'refused', reason: 'dirty tree', sentAt: S.NOW },
  }));
  assert.strictEqual(withVerdict.title, 'running abcdef1 · hub 9999999 · last: refused dirty tree');

  // No build on the row (or a sha-less one) reads "unknown", never an empty slot.
  const noBuild = c.machineFleetLine(Object.assign(S.member('box-2'), { fleet: { reason: 'current', target: '9999999aaaa' } }));
  assert.strictEqual(noBuild.title, 'running unknown · hub 9999999');
  assert.strictEqual(noBuild.text, 'Up to date · unknown');
});

test('the desktop member card renders the fleet line, and nothing when there is none', () => {
  const client = S.loadMachinesPage({ now: () => S.NOW });

  const busy = S.rowCard(client, S.fleetRow({ reason: 'busy', target: '9999999aaaa' }), null);
  assert.match(busy, /<div class="mpc-fleet" data-el="B10" data-fleet-tone="pending" title="[^"]*" data-technical="[^"]*">Behind — waits for idle sessions<\/div>/);

  // fleet: null / absent / unreachable → the card grows NO fleet node at all.
  for (const row of [S.member('box-1'), S.fleetRow(null), S.fleetRow({ reason: 'unreachable', target: '9999999aaaa' })]) {
    assert.doesNotMatch(S.rowCard(client, row, null), /mpc-fleet/);
  }

  // This Mac is not a registry row: it never carries an update status.
  assert.doesNotMatch(S.selfRowCard(client), /mpc-fleet/);
});

test('the fleet line keeps the sha out of the visible text (title + data-technical only)', () => {
  const client = S.loadMachinesPage({ now: () => S.NOW });
  const html = S.rowCard(client, S.fleetRow({ reason: 'current', target: '9999999aaaa' }), null);
  const fleet = /<div class="mpc-fleet"[^>]*>([^<]*)<\/div>/.exec(html);
  assert.ok(fleet, 'the fleet line is rendered');
  assert.doesNotMatch(fleet[1], /[0-9a-f]{7}/, 'no sha in the visible text');
  assert.match(html, /data-technical="[^"]*abcdef1[^"]*"/, 'the sha is kept as data-technical');
  assert.match(html, /title="[^"]*abcdef1[^"]*"/, 'and in the tooltip');
});

test('a hostile verdict reason is escaped on the card, never markup', () => {
  const client = S.loadMachinesPage({ now: () => S.NOW });
  const hostile = S.rowCard(client, S.fleetRow({
    reason: 'already_attempted',
    target: '9999999aaaa',
    lastVerdict: { verdict: 'rolled_back', reason: '"><script>alert(1)</script>', sentAt: S.NOW },
  }), null);
  assert.doesNotMatch(hostile, /<script>/);
  assert.match(hostile, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(hostile, /data-fleet-tone="warn"/);
});

// ── The hub-bridge access surface ────────────────────────────────────────────
// The per-machine trust select + Access block (grants / open asks /
// audit), the page-level "Trust all my machines" switch, the machine-chip click-through, and the
// session-toolbar banner an open ask paints. Every write goes through the SHIPPED presenters here.

S.grantRow = (extra) => Object.assign({
  machineId: 'box-1',
  callerSessionId: 'abcd1234ef',
  tier: 'read',
  expiresAt: S.NOW + 45 * 60 * 1000,
  ttlSec: 2700,
}, extra || {});

// ── The machine card layout ─────
// The card is three always-visible rows and then four collapsed sections. `region` is everything
// ABOVE the first `<details class="mpc-section">` — the part a reader sees without opening anything.

/** The always-visible region of a card: rows 1–3, before the first section's <details>. */
S.visibleRegion = (html) => {
  const at = String(html).indexOf('<details class="mpc-section"');
  return at === -1 ? String(html) : String(html).slice(0, at);
};

/** Every `data-el="..."` in the markup, in document order. */
S.elementIds = (html) => [...String(html).matchAll(/data-el="([A-Za-z0-9]+)"/g)].map((match) => match[1]);

// A row that really reported stats, so the glance row and the Details facts have values to draw.
S.reportedStats = (extra) => S.sample(S.NOW, Object.assign({
  power: { onAC: true, lastSleepAt: S.NOW - 3600000 },
  gpu: { name: 'Apple M3 Max', utilPct: 12 },
  ctm: { rssBytes: 512 * 1024 * 1024, cores: 2 },
}, extra || {}));

S.statsRow = (extra) => S.member('box-1', Object.assign({
  displayName: 'Box box-1',
  os: 'darwin', arch: 'arm64',
  stats: { sample: S.reportedStats(), checkedAt: S.NOW },
}, extra || {}));

test('collapsed, a member card shows exactly the three rows — dot, name, chip, status, CPU, MEM, power, tasks, actions, then the section summaries', () => {
  const row = S.statsRow();
  const history = { latest: row.stats.sample, samples: [S.reportedStats({ cpuPct: 10 }), row.stats.sample] };
  const client = S.loadMachinesPage({ machines: [row], now: () => S.NOW });
  const html = S.rowCard(client, row, history);
  const visible = S.visibleRegion(html);

  // Row 1 — the health dot, the name input (rename kept), the role chip, the ONE status line.
  assert.match(visible, /<div class="mpc-card-row mpc-head"><span class="mpc-dot" data-health="reachable"[^>]*data-el="B2"><\/span>/);
  assert.match(visible, /<input class="mpc-name"[^>]*onchange="machinesPageRename\(&quot;box-1&quot;, this\.value, this\)"/);
  assert.match(visible, /<span class="mpc-chip"[^>]*>[^<]+<\/span>/, 'the role chip');
  assert.match(visible, /<span class="mpc-status" data-tone="[^"]*"[^>]*>[^<]+<\/span>/, 'the status line');
  // Row 2 — CPU and MEM sparks (a non-empty path each) with their values, then power and tasks.
  assert.match(visible, /<div class="mpc-glance"><span class="mpc-spark" data-el="B11"><span class="mpc-spark-label">CPU<\/span><svg class="machine-spark"[^>]*><path d="/);
  assert.match(visible, /<span class="mpc-spark" data-el="B12"><span class="mpc-spark-label">MEM<\/span><svg class="machine-spark"[^>]*><path d="/);
  assert.match(visible, /<span class="mpc-spark-val">25%<\/span>/, 'the CPU percentage');
  assert.match(visible, /<span class="mpc-spark-val">25%<\/span>/, 'the MEM percentage');
  assert.match(visible, /<span class="mpc-glance-fact">AC · slept 1× in 24 h \(last 1h ago\)<\/span>/, 'the power fact');
  assert.match(visible, /<span class="mpc-glance-fact">1 running · 0 needs you · 2 idle<\/span>/, 'the tasks fact');
  // Row 3 — New session here (primary), Favorite, and the ⋯ overflow holding Hide/Remove.
  assert.match(visible, /<button type="button" class="mpc-btn mpc-primary" data-el="B18" onclick="machinesPageNewSessionHere\(&quot;box-1&quot;\)">New session here<\/button>/);
  assert.match(visible, /<button type="button" class="mpc-btn mpc-fav" data-el="B17" aria-pressed="false"/);
  assert.match(visible, /<details class="mpc-overflow"><summary class="mpc-btn mpc-overflow-btn"[^>]*>⋯<\/summary>/);
  // …and NOTHING else: every fact, section body and hub panel is inside a section below.
  for (const gone of ['<dl class="mpc-facts"', 'mpc-skills', 'mpc-models', 'mpc-access', 'machine-hub-host', 'data-net-scope=', 'mpc-fleet', 'data-el="B14"', 'data-el="B15"']) {
    assert.ok(visible.indexOf(gone) === -1, gone + ' is not in the always-visible region');
  }
  // The four sections, in MACHINES_SECTION_ORDER, every one of them closed.
  const summaries = [...html.matchAll(/<details class="mpc-section" data-section="([a-z]+)"( open)?>/g)];
  assert.deepStrictEqual(summaries.map((match) => match[1]), ['details', 'agents', 'access', 'role']);
  assert.deepStrictEqual(summaries.map((match) => match[2] || ''), ['', '', '', ''], 'nothing stored means every section starts closed');
  assert.match(html, /<summary class="mpc-section-head"><span class="mpc-section-title">Details<\/span><\/summary>/);
  assert.match(html, /<span class="mpc-section-title">Data &amp; role<\/span>/, 'the summaries are the view model\'s titles');
  // Nothing the reader used to get is lost — it moved, it did not disappear.
  for (const kept of ['Load', 'Cores', 'Disk free', 'GPU', 'Memory', 'CTM']) {
    assert.ok(html.indexOf('<dt>' + kept + '</dt>') !== -1, 'Details still carries ' + kept);
  }
  assert.ok(html.indexOf('<dt>Power</dt>') === -1 && html.indexOf('<dt>Tasks</dt>') === -1,
    'Power and Tasks are on the glance row, and only there');
});

test('every surviving census element keeps its data-el, A1..A16 and B1..B24', () => {
  const row = S.statsRow({ peerCredential: 'env', url: 'http://192.0.2.2:3456', transport: 'reach', awayReason: 'no_away_path', fleet: { reason: 'current', target: '9999999aaaa', current: '9999999aaaa' }, stats: { sample: S.reportedStats(), checkedAt: S.NOW - S.STALE_MS - 1 } });
  const client = S.loadMachinesPageWithReach({ machines: [row], now: () => S.NOW });
  client.context._machinesPageState.selfInstanceId = 'self-1';
  client.context._machinesPageState.self = { latest: S.reportedStats(), samples: [S.reportedStats()] };
  client.context._machinesPageState.selfSettings = { displayName: 'This Mac' };
  const self = S.selfRowCard(client);
  const member = S.rowCard(client, row, null);

  // A5 (pool note), A11 (self pool chips), B4 (the head credential chip), B7 (the always-visible
  // "stats stale" pill: it is one tooltip line inside the ⓘ now, whose wrapper keeps the A7/B8
  // slot) and A15 (the Outbound-only toggle, replaced by the two-mode Access
  // choice) are the removals; A6 keeps the raw instance id but only as technical text.
  // Everything else must be reachable.
  const selfIds = ['A1', 'A2', 'A3', 'A4', 'A6', 'A7', 'A8', 'A9', 'A10', 'A12', 'A13', 'A14', 'A16'];
  const memberIds = ['B1', 'B2', 'B3', 'B6', 'B8', 'B9', 'B10', 'B11', 'B12', 'B13', 'B14', 'B15', 'B16', 'B17', 'B18', 'B19', 'B20', 'B21', 'B22', 'B23', 'B24'];
  const els = (html) => new Set(S.elementIds(html));
  const memberEls = els(member);
  for (const id of memberIds) assert.ok(memberEls.has(id), 'the member card carries data-el="' + id + '"');
  const selfEls = els(self);
  for (const id of selfIds) assert.ok(selfEls.has(id), 'the self card carries data-el="' + id + '"');
  for (const removed of ['A5', 'A11', 'A15', 'B4', 'B7']) {
    assert.ok(!memberEls.has(removed) && !selfEls.has(removed), removed + ' is gone from both cards');
  }
  // A6 is technical text: the id is on the element, never in the sentence a reader reads.
  const technical = /<div class="mpc-technical" data-technical data-el="A6">([^<]*)<\/div>/.exec(self);
  assert.ok(technical, 'the self card keeps the instance id as [data-technical]');
  assert.strictEqual(technical[1], 'self-1');
  // Each id sits inside the section it belongs to, not loose in the visible region.
  const sectionOf = (html, id) => {
    const at = html.indexOf('data-el="' + id + '"');
    assert.ok(at !== -1, id + ' is on the card');
    const before = html.slice(0, at);
    const open = before.lastIndexOf('<details class="mpc-section" data-section="');
    return open === -1 ? '' : /data-section="([a-z]+)"/.exec(before.slice(open))[1];
  };
  assert.strictEqual(sectionOf(member, 'B13'), 'details');
  assert.strictEqual(sectionOf(member, 'B14'), 'agents');
  assert.strictEqual(sectionOf(member, 'B23'), 'access');
  assert.strictEqual(sectionOf(member, 'B24'), 'role');
});

test('a pending ask opens Access and badges it "1 waiting", even when the stored state says closed', () => {
  const row = S.member('box-1', { displayName: 'Box box-1' });
  const client = S.loadMachinesPage({ machines: [row], now: () => S.NOW });
  // The viewer's own state says: keep Access shut. The ask outranks it.
  client.context.localStorage = {
    store: { 'ctm.machines.sections': JSON.stringify({ 'box-1:access': false }) },
    getItem(key) { return Object.prototype.hasOwnProperty.call(this.store, key) ? this.store[key] : null; },
    setItem(key, value) { this.store[key] = String(value); },
  };
  client.context._machinesPageState.accessPending = [S.pendingRow({ machineId: 'box-1' })];
  const html = S.rowCard(client, row, null);
  assert.match(html, /<details class="mpc-section" data-section="access" open>/);
  assert.match(html, /<summary class="mpc-section-head"><span class="mpc-section-title">Access<\/span><span class="mpc-badge">1 waiting<\/span><\/summary>/);
  // The other three are untouched by the ask.
  for (const key of ['details', 'agents', 'role']) {
    assert.match(html, new RegExp('<details class="mpc-section" data-section="' + key + '">'), key + ' stays closed');
  }
});

test('a section the viewer opened stays open across a re-render, and the store is written', () => {
  const row = S.member('box-1', { displayName: 'Box box-1' });
  const client = S.loadMachinesPage({ machines: [row], now: () => S.NOW });
  const store = { 'ctm.machines.sections': JSON.stringify({ 'box-1:details': true }) };
  client.context.localStorage = {
    getItem(key) { return Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null; },
    setItem(key, value) { store[key] = String(value); },
  };
  const first = S.rowCard(client, row, null);
  assert.match(first, /<details class="mpc-section" data-section="details" open>/, 'the stored state is honoured');
  assert.match(first, /<details class="mpc-section" data-section="agents">/);

  // The page folds the DOM's own <details open> state into the store before the next render replaces
  // the markup — that is what makes a poll re-render keep what the viewer opened by hand.
  const openNode = S.makeNode('details');
  openNode.attributes['data-section'] = 'role';
  openNode.open = true;
  const cardNode = S.makeNode('article');
  cardNode.attributes['data-machine-id'] = 'box-1';
  openNode.closest = () => cardNode;
  const panel = S.makeNode('div');
  panel.querySelectorAll = () => [openNode];
  client.context.machinesPageSectionsCapture(panel);
  assert.strictEqual(JSON.parse(store['ctm.machines.sections'])['box-1:role'], true, 'the open section is remembered');
  const second = S.rowCard(client, row, null);
  assert.match(second, /<details class="mpc-section" data-section="role" open>/, 'and the next render opens it');
  assert.match(second, /<details class="mpc-section" data-section="details" open>/, 'alongside the one already stored');

  // A viewer with no storage at all still gets a page (the guard's try/catch).
  client.context.localStorage = undefined;
  assert.strictEqual(typeof S.rowCard(client, row, null), 'string');
});

test('the self card is the same three rows, and its own overflow keeps the picker toggle', () => {
  const client = S.loadMachinesPageWithReach({ machines: [], now: () => S.NOW });
  client.context._machinesPageState.selfInstanceId = 'self-1';
  client.context._machinesPageState.selfSettings = { displayName: 'This Mac', favorite: 0, hidden: 0, outboundOnly: true };
  client.context._machinesPageState.self = { latest: S.reportedStats(), samples: [S.reportedStats()] };
  const html = S.selfRowCard(client);
  const visible = S.visibleRegion(html);
  assert.match(visible, /<button type="button" class="mpc-btn mpc-primary" data-el="A13" onclick="machinesPageNewSessionHere\(&quot;self-1&quot;\)">New session here<\/button>/);
  assert.match(visible, /data-el="A12" aria-pressed="false"/);
  // A14 — Show/Hide from picker — is the self card's own overflow item, and it is still reachable.
  assert.match(visible, /<details class="mpc-overflow"><summary[^>]*>⋯<\/summary><button type="button" class="mpc-btn" data-el="A14" onclick="machinesPageToggle\(&quot;self-1&quot;,'hidden'\)">Hide from picker<\/button><\/details>/);
  // A15 (the old Outbound-only toggle inside Access) is gone — the two-mode Access choice replaced it.
  // The self card still opens an Access section.
  assert.ok(html.indexOf('<details class="mpc-section" data-section="access">') !== -1, 'the self card still has an Access section');
});
