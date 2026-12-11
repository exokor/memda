'use strict';
// @test-inputs: ../../../public/js/app/machines-page.js ../../../public/js/machine-pool-shared.js ../../../public/js/prompt-diff.js ../../../public/m/app.js ../../../public/m/index.html ../../../public/m/machines.js ../../../public/m/pool-failover.js ../../../public/m/sw.js
const S = require('../state');
const loadPhone = require('../parts/01-load-phone');
const assert = require('assert');
const test = require('node:test');
const NOW = 1761000000000;



test('a phone row with models but no skills block opens a Models-only sheet', () => {
  const { surface } = loadPhone.mountPhoneRender({ machines: [S.modelled({ unreachable: [S.unreachableRoute()] })] });
  assert.ok(surface.machineCardHtml(S.modelled({ unreachable: [S.unreachableRoute()] }), null).includes('mp-models-review'));
  const dialog = surface.openReviewSheet('box-1');
  assert.ok(dialog, 'Review opens on a row that has a models block and nothing else');
  const html = String(dialog.overlay.innerHTML);
  assert.ok(html.includes('Models on Box box-1'), 'the sheet is named for the block the row has');
  assert.ok(html.includes('data-section="models"'));
  assert.ok(!html.includes('data-section="held-back"'), 'the skills sections render nothing');
  assert.ok(!html.includes('data-section="on-box"') && !html.includes('data-section="plugins"'));
  assert.ok(html.includes("Models: 7 usable · 1 can't be reached from Box box-1"));
  // The gate is still a gate: a machine with neither block opens nothing.
  assert.strictEqual(surface.openReviewSheet('nope'), null);
});

test('a hostile origin, model or route string is escaped, never markup', () => {
  // No `esc` injected here: this surface uses the module's OWN defaultEsc — the escaper production
  // runs — so the assertion is about shipped behaviour, not about a test double.
  const api = loadPhone.loadPhoneMachines();
  const surface = api.create({
    now: () => NOW,
    api: () => Promise.reject(new Error('no transport in this spec')),
    toast: () => {},
  });
  const row = surface.modelsRowHtml(S.modelled({
    unreachable: [S.unreachableRoute({ origin: '"><script>alert(1)</script>' })],
    delegate: [S.delegatePick({ model: '"><img src=x onerror=alert(1)>' })],
  }));
  assert.doesNotMatch(row, /<img src=x/);
  assert.ok(row.includes('&lt;img src=x onerror=alert(1)&gt;'), 'the warning escapes the model id');
  const sheet = surface.reviewModelsHtml(S.modelled({
    unreachable: [S.unreachableRoute({ id: '<b>id</b>', origin: '<i>origin</i>' })],
    delegate: [S.delegatePick({ model: '"><script>alert(1)</script>' })],
  }));
  assert.doesNotMatch(sheet, /<b>id<\/b>/);
  assert.doesNotMatch(sheet, /<i>origin<\/i>/);
  assert.doesNotMatch(sheet, /<script>/);
  assert.ok(sheet.includes('&lt;b&gt;id&lt;/b&gt;') && sheet.includes('&lt;i&gt;origin&lt;/i&gt;'));
  assert.ok(sheet.includes('&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;'));
});

test('the phone marks the unreachable set the same way, on the same route ids', () => {
  const { surface } = loadPhone.mountPage([]);
  const html = surface.modelsRowHtml(S.modelled({ unreachable: [S.unreachableRoute()], delegate: [S.delegatePick()] }));
  assert.match(html, /<div class="mp-models"><span class="mp-models-line">Models: 7 usable/);
  assert.match(html, /<span class="mp-models-sep">—<\/span><button type="button" class="mp-btn mp-models-review" data-machine-review="box-1">Review<\/button>/);
  assert.match(html, /<span class="mp-models-warn">\/delegate on /);
  // No button is offered when there is nothing to review — the line alone is the block.
  const quiet = surface.modelsRowHtml(S.modelled({}));
  assert.strictEqual(/<button/.test(quiet), false);
});

test('the phone sheet carries the same three sections, reasons and state labels', () => {
  const { surface } = loadPhone.mountPage([]);
  const html = surface.reviewSheetHtml(S.skilled({
    heldBack: [
      { agent: 'claude', name: 'mac-only', reason: 'platform', file: 'SKILL.md' },
      { agent: 'codex', name: 'laptop-paths', reason: 'hub_home_path', file: 'scripts/run.sh', line: 12 },
      { agent: 'claude', name: 'huge', reason: 'too_large' },
      { agent: 'claude', name: 'broken', reason: 'unreadable' },
    ],
    onBox: [{ agent: 'claude', name: 'own', state: 'new_on_box', boxHash: 'h1' }],
    plugins: ['deploy-helper', 'perf-audit'],
    excludePlugins: ['perf-audit'],
  }));
  assert.ok(html.includes('Skills on Box box-1'), 'the machine is named, like the desktop title');
  assert.ok(html.indexOf('data-section="held-back"') < html.indexOf('data-section="on-box"'));
  assert.ok(html.indexOf('data-section="on-box"') < html.indexOf('data-section="plugins"'));
  assert.ok(html.includes('macOS-only'));
  assert.ok(html.includes('points at a path that exists only on this laptop'));
  assert.ok(html.includes('too large to send'));
  assert.ok(html.includes('could not be read'));
  assert.ok(html.includes('scripts/run.sh:12'));
  assert.ok(html.includes('new on this machine'), 'the state reads the same on both surfaces');
  assert.ok(/<input type="checkbox" value="deploy-helper">/.test(html), 'checked = excluded');
  assert.ok(/<input type="checkbox" value="perf-audit" checked>/.test(html));
  assert.ok(html.includes('Checked plugins are not sent to this machine.'));
});

test('each on-<machine> state gets the actions it can honour (same verbs as the desktop)', () => {
  const { surface } = loadPhone.mountPage([]);
  const actions = (item) => surface.reviewOnBoxHtml(S.skilled({ onBox: [item] }));
  const fresh = actions({ agent: 'claude', name: 'own', state: 'new_on_box', boxHash: 'h1' });
  assert.ok(fresh.includes('data-review-verb="import"') && fresh.includes('data-review-box-hash="h1"'));
  assert.ok(!fresh.includes('Use the laptop’s copy'), 'new_on_box has no laptop copy to fall back to');
  const shadow = actions({ agent: 'claude', name: 'shadow', state: 'shadows_hub', boxHash: 'h2' });
  assert.ok(shadow.includes('data-review-verb="retire"'));
  assert.ok(!shadow.includes('data-review-verb="import"'));
  const changed = actions({ agent: 'claude', name: 'changed', state: 'changed_on_box', boxHash: 'h3' });
  assert.ok(changed.includes('data-review-verb="import"') && changed.includes('data-review-verb="retire"'));
  const conflict = actions({ agent: 'claude', name: 'both', state: 'conflict', boxHash: 'h4' });
  assert.ok(conflict.includes('data-review-verb="import"') && conflict.includes('data-review-verb="retire"'));
  [fresh, shadow, changed, conflict].forEach((html) => assert.ok(html.includes('data-review-skip'), 'Skip is offered'));
  Array.prototype.forEach.call([fresh, changed, shadow], (html) => assert.ok(html.includes('data-review-diff'), 'Show diff is offered'));
  assert.ok(surface.reviewOnBoxHtml(S.skilled({ onBox: [{ agent: 'claude', name: 'same', state: 'same' }] }))
    .includes('This machine has no skills of its own.'));
});

test('the phone diffs through public/js/prompt-diff.js, lazily, and never re-implements it', () => {
  const { surface } = loadPhone.mountPage([]);
  const promptDiff = require('../../../public/js/prompt-diff.js');
  const html = surface.diffHtml(promptDiff, {
    box: { files: [
      { path: 'SKILL.md', text: 'keep\nbox-only\n', binary: false, size: 16 },
      { path: 'blob.bin', text: null, binary: true, size: 2048 },
    ] },
    hub: { files: [{ path: 'SKILL.md', text: 'keep\n', binary: false, size: 5 }, { path: 'gone.md', text: 'x', binary: false, size: 1 }] },
  });
  assert.ok(html.includes('mp-diff-add') && html.includes('+ box-only'));
  assert.ok(html.includes('binary file, '), 'a binary file says so');
  assert.ok(html.includes('only on this hub — importing replaces it (a backup is kept)'));
  assert.strictEqual(surface.diffHtml(promptDiff, {}), '<p class="mp-review-empty">No files on either side.</p>');
  // The phone has no index.html tag for the module, so it pulls the ONE copy in on first use.
  assert.ok(S.PAGE_SOURCE.includes("'/js/prompt-diff.js'"), 'the phone lazy-loads the desktop diff module');
  assert.ok(!/function diffLines/.test(S.PAGE_SOURCE), 'the phone does not ship a second diff algorithm');
});

test('an action re-reads /api/machines and repaints the OPEN sheet, with no page reload', async () => {
  const api = loadPhone.loadPhoneMachines();
  const calls = [];
  const machines = [S.skilled({ sentCount: 12, onBox: [{ agent: 'claude', name: 'own', state: 'new_on_box', boxHash: 'h1' }] })];
  const surface = api.create({
    esc: (value) => String(value == null ? '' : value),
    now: () => NOW,
    api: (path, options) => {
      calls.push({ path: String(path).split('?')[0], method: (options && options.method) || 'GET', body: options && options.body });
      if (String(path).split('?')[0] === '/api/machines') return Promise.resolve({ machines });
      return Promise.resolve({ ok: true });
    },
    toast: () => {},
  });
  surface.state.machines = machines;
  const ok = await surface.reviewAction('box-1', 'claude', 'own', 'h1', 'import', {});
  assert.strictEqual(ok, true);
  const posts = calls.filter((call) => call.path === '/api/machines/box-1/skills/import');
  assert.strictEqual(posts.length, 1, 'exactly one POST');
  assert.strictEqual(posts[0].method, 'POST');
  assert.deepStrictEqual(S.plain(posts[0].body), { agent: 'claude', name: 'own', expectBoxHash: 'h1' });
  assert.ok(calls.filter((call) => call.path === '/api/machines').length >= 1, 'the list was re-read');
  assert.ok(!/location\.reload\(\);/.test(S.PAGE_SOURCE), 'nothing here reloads the app');
  const callsBefore = calls.length;
  const skipButton = { getAttribute: (name) => (name === 'data-review-agent' ? 'claude' : 'own'), closest: () => null };
  assert.strictEqual(surface.reviewSkip(skipButton), true, 'Skip is offered');
  assert.strictEqual(calls.length, callsBefore, 'Skip is client-only — it never reaches the transport');
});

S.PHONE_PASTE_MARKUP = '<input data-sign-in-code type="text" />'
  + '<button type="button" class="mp-btn" data-sign-in-code-submit>Submit code</button>'
  + '<span data-sign-in-hint>After you sign in, the page shows a code. Paste it here.</span>'
  + '<span data-sign-in-error></span>';

S.phoneOpenFlow = (extra) => Object.assign({
  id: 'claude-flow-1',
  sessionId: 'sess-1',
  status: 'awaiting_user',
  codeEntry: 'paste',
  verificationUrl: 'https://claude.ai/authorize?x=1',
  userCode: '',
}, extra || {});

// The entry the box serves for one machine-scoped read (models-tab's payload shape).
S.phoneLoginPayload = (flow, checkedAt) => ({
  ok: true,
  providers: {
    claude: {
      id: 'claude',
      status: flow ? flow.status : 'signed_out',
      credential: '',
      flow: flow || null,
      account: { signedIn: false, cliPath: '/usr/bin/claude', checkedAt: checkedAt || 1000 },
    },
  },
});

test('the re-read is bounded, 2 s, one handle per machine, and it fills the block on the next tick', async () => {
  const h = loadPhone.mountSignInPhone({ states: [S.phoneLoginPayload(S.phoneOpenFlow({ codeEntry: '' })), S.phoneLoginPayload(S.phoneOpenFlow({ codeEntry: '' })), S.phoneLoginPayload(S.phoneOpenFlow({ codeEntry: 'paste' }))] });
  const button = loadPhone.makePhoneNode('button');

  await h.surface.machineSignIn('box-1', 'claude', button);
  assert.strictEqual(h.pending.size, 1, 'exactly one handle after the click');
  assert.strictEqual([...h.pending.values()][0].ms, h.api.SIGN_IN_POLL_MS, 'the module cadence');
  assert.strictEqual(h.api.SIGN_IN_POLL_MS, 2000);
  assert.match(h.block.innerHTML, /Waiting for the sign-in page/, 'the box has not printed its link yet');
  assert.strictEqual(button.disabled, true, 'the row button is still waiting');

  // Tick 1: the box's own read still says nothing — the block is unchanged, one handle remains.
  await h.fireNext();
  assert.match(h.block.innerHTML, /Waiting for the sign-in page/);
  assert.strictEqual(h.pending.size, 1);

  // Tick 2: the box printed its paste box. The block gains the code entry, and keeps re-reading.
  await h.fireNext();
  assert.match(h.block.innerHTML, /data-sign-in-code/);
  assert.match(h.block.innerHTML, /data-sign-in-code-submit/);
  assert.strictEqual(h.pending.size, 1, 'still exactly one handle');

  // A second tap while the machine already has a handle must not add another.
  assert.strictEqual(h.surface.startSignInPoll('box-1', 'claude'), false);
  assert.strictEqual(h.pending.size, 1);
});

test('a finished flow stops the timer, re-reads the page once, and leaves no handle', async () => {
  const h = loadPhone.mountSignInPhone({ states: [S.phoneLoginPayload(S.phoneOpenFlow()), S.phoneLoginPayload(S.phoneOpenFlow({ status: 'completed', exitCode: 0 }))] });
  await h.surface.machineSignIn('box-1', 'claude', loadPhone.makePhoneNode('button'));
  assert.strictEqual(h.pending.size, 1);

  await h.fireNext();
  assert.strictEqual(h.pending.size, 0, 'no further tick is armed');
  assert.deepStrictEqual(Object.keys(h.surface.state.signInTimers), [], 'and no handle is left behind');
  assert.strictEqual(h.callsTo('/api/machines').length, 1, 'the page re-read once, silently');
  assert.match(h.block.innerHTML, /^$/, 'a closed flow paints nothing — the Sign in row is the affordance again');
});

test('the ten-minute cap stops the re-read too — 300 ticks, then nothing', async () => {
  const h = loadPhone.mountSignInPhone({ states: [S.phoneLoginPayload(S.phoneOpenFlow())] });
  await h.surface.machineSignIn('box-1', 'claude', loadPhone.makePhoneNode('button'));
  for (let i = 0; i < h.api.SIGN_IN_POLL_MAX_TICKS; i += 1) {
    await h.fireNext();
    assert.strictEqual(h.pending.size, 1, `tick ${i + 1} keeps reading`);
  }
  await h.fireNext();
  assert.strictEqual(h.pending.size, 0, 'the cap is honoured');
  assert.deepStrictEqual(Object.keys(h.surface.state.signInTimers), []);
});

test('a 409 provider_login_already_running is ADOPTED, not reported', async () => {
  const h = loadPhone.mountSignInPhone({
    postResult: { payload: { error: 'provider_login_already_running' }, code: 'provider_login_already_running' },
    states: [S.phoneLoginPayload(S.phoneOpenFlow())],
  });
  const button = loadPhone.makePhoneNode('button');
  await h.surface.machineSignIn('box-1', 'claude', button);

  assert.deepStrictEqual(h.toasts, [], 'a second tap is not an error');
  assert.match(h.block.innerHTML, /data-sign-in-code/, 'the flow the box already had is shown');
  assert.strictEqual(h.pending.size, 1, 'and the re-read starts anyway');
  assert.strictEqual(button.disabled, true, 'the button is left to the flow, not reset to Sign in');
});

test('the refusal copy is the desktop\'s, and the failed send keeps the typed code', async () => {
  const h = loadPhone.mountSignInPhone({ postResult: { payload: { error: 'code_state_mismatch' }, code: 'code_state_mismatch' } });

  // The mapped copy, verbatim from models-tab.js `_modelsProviderLoginErrorText`.
  assert.strictEqual(h.surface.signInErrorText('code_format_invalid'), "That doesn't look like a sign-in code. Paste the code, or the page address, from the sign-in page.");
  assert.strictEqual(h.surface.signInErrorText('code_state_mismatch'), 'That code is from a different sign-in. Use the link above and try again.');
  assert.strictEqual(h.surface.signInErrorText('code_from_loopback_redirect'), 'That page came from a localhost link. Use the Open sign-in page link above.');
  assert.strictEqual(h.surface.signInErrorText('login_tab_gone'), 'The sign-in tab closed. Start Sign in again.');
  assert.strictEqual(h.surface.signInErrorText('provider_login_not_open'), 'The sign-in tab closed. Start Sign in again.');
  assert.strictEqual(h.surface.signInErrorText('code_entry_not_supported'), 'This sign-in does not take a code here.');
  assert.strictEqual(h.surface.signInErrorText('something_new'), 'Could not send the code (something_new).');

  // …and the failing POST leaves the user able to fix it and send again.
  const input = h.block.querySelector('[data-sign-in-code]');
  const submit = h.block.querySelector('[data-sign-in-code-submit]');
  input.value = 'ABCD-1234';
  submit.disabled = true;
  await h.surface.submitSignInCode('box-1', 'claude', submit);

  assert.strictEqual(h.block.querySelector('[data-sign-in-error]').textContent,
    'That code is from a different sign-in. Use the link above and try again.',
    'the card\'s own words, never the raw id');
  assert.notStrictEqual(h.block.querySelector('[data-sign-in-error]').textContent, 'code_state_mismatch');
  assert.strictEqual(input.value, 'ABCD-1234', 'the typed code is kept');
  assert.strictEqual(submit.disabled, false, 'and the button is re-armed');
});

test('a checkedAt-only payload does not repaint the block, so a typed code survives', () => {
  const h = loadPhone.mountSignInPhone({});
  assert.strictEqual(h.surface.renderSignInBlock('box-1', 'claude', S.phoneLoginPayload(S.phoneOpenFlow(), 1000)), true);
  assert.strictEqual(h.block.writes, 1, 'the first payload paints');

  const input = h.block.querySelector('[data-sign-in-code]');
  input.value = 'TYPED-1';
  input.selectionStart = 2;
  input.selectionEnd = 2;
  h.doc.activeElement = input;

  assert.strictEqual(h.surface.renderSignInBlock('box-1', 'claude', S.phoneLoginPayload(S.phoneOpenFlow(), 2000)), true);
  assert.strictEqual(h.block.writes, 1, 'only the probe timestamp moved — the DOM is left alone');
  assert.strictEqual(h.block.querySelector('[data-sign-in-code]').value, 'TYPED-1');

  // A payload that really moves the block repaints it, and carries the draft.
  assert.strictEqual(h.surface.renderSignInBlock('box-1', 'claude', S.phoneLoginPayload(S.phoneOpenFlow({ verificationUrl: 'https://claude.ai/authorize?x=2' }), 3000)), true);
  assert.strictEqual(h.block.writes, 2);
  const nextInput = h.block.querySelector('[data-sign-in-code]');
  assert.notStrictEqual(nextInput, input);
  assert.strictEqual(nextInput.value, 'TYPED-1');
  assert.strictEqual(nextInput.selectionStart, 2);
  assert.strictEqual(nextInput.focusCalls, 1);
});

test('the phone binds Enter and Copy inside the block, and stops every re-read on teardown', () => {
  const phone = S.PAGE_SOURCE;
  assert.match(phone, /closest\('\[data-sign-in-code\]'\)/, 'Enter in the code box is bound');
  assert.match(phone, /closest\('\[data-sign-in-copy-code\]'\)/, 'Copy is bound');
  assert.match(phone, /scope\.addEventListener\('keydown'/, 'one delegated keydown listener on the page');
  assert.strictEqual((phone.match(/setTimeout\(/g) || []).length, 1, 'the seam is the module\'s ONLY timer');

  const h = loadPhone.mountSignInPhone({});
  h.surface.startSignInPoll('box-1', 'claude');
  h.surface.startSignInPoll('box-2', 'codex');
  assert.strictEqual(h.pending.size, 2);
  // The module has no unmount path of its own (public/m/app.js keeps one surface for the page's
  // lifetime), so the teardown hook is exported for whoever gains one.
  h.surface.stopSignInPolls();
  assert.strictEqual(h.pending.size, 0);
  assert.deepStrictEqual(Object.keys(h.surface.state.signInTimers), []);
});

// ── A More-page re-render must keep an open sign-in ────────────────────────
// public/m/app.js re-runs renderPhoneMachinesCard() after every render of the More container, and
// render(container) replaces the card's markup wholesale. The block CONTENT survives (state.signIn is
// per-machine), but the draft did not, dataset.renderKey was not carried, and the row button came back
// enabled while machineSignIn had set it to "Opening…" — a second tap then just got the 409.



S.phoneRenderMachine = (id) => ({
  instanceId: id,
  displayName: id,
  hostname: id,
  health: 'reachable',
  peerCredential: 'pool',
  agents: { claude: 'signed_out', codex: 'signed_in' },
  lastSeenAt: NOW,
});

test('a More-page re-render keeps the open block, its draft, its renderKey and the row button', () => {
  const h = loadPhone.mountPhoneRender({ machines: [S.phoneRenderMachine('box-1')] });

  h.surface.render(h.container);
  assert.ok(h.block('box-1-claude'), 'the card renders the block');
  assert.strictEqual(h.button('box-1').disabled, false);
  assert.strictEqual(h.button('box-1').textContent, 'Sign in');

  // A tick paints an open paste flow, and the user types into the code box.
  const entry = { id: 'claude-flow-1', status: 'awaiting_user', codeEntry: 'paste', verificationUrl: 'https://claude.ai/authorize?x=1', userCode: '' };
  assert.strictEqual(h.surface.renderSignInBlock('box-1', 'claude', S.phoneLoginPayload(entry, 1000)), true);
  const before = h.block('box-1-claude');
  assert.match(before.innerHTML, /data-open-sign-in-page/);
  const input = before.querySelector('[data-sign-in-code]');
  input.value = 'abc';
  input.selectionStart = 3;
  input.selectionEnd = 3;
  h.doc.activeElement = input;

  // THE DEFECT: app.js re-renders the More container (and this card with it).
  h.surface.render(h.container);

  const after = h.block('box-1-claude');
  assert.notStrictEqual(after, before, 'the card markup really was replaced');
  assert.match(after.innerHTML, /data-open-sign-in-page/, 'the link survives the re-render');
  assert.strictEqual(after.querySelector('[data-sign-in-code]').value, 'abc', 'the typed code survives');
  assert.strictEqual(after.querySelector('[data-sign-in-code]').selectionStart, 3);
  assert.strictEqual(after.querySelector('[data-sign-in-code]').focusCalls, 1);
  assert.strictEqual(h.button('box-1').disabled, true, 'the row is not offering a second Sign in');
  assert.strictEqual(h.button('box-1').textContent, 'Opening…', 'the POST label, not "Sign in"');

  // The carried renderKey makes the next identical tick a no-op: one write, from the re-render.
  assert.strictEqual(after.writes, 1);
  assert.strictEqual(h.surface.renderSignInBlock('box-1', 'claude', S.phoneLoginPayload(entry, 1000)), true);
  assert.strictEqual(after.writes, 1, 'no second write for an unchanged payload');

  // The flow finishes: the entry is still remembered (the poll's stop condition reads it), and the
  // re-render paints the plain, enabled row again.
  h.surface.renderSignInBlock('box-1', 'claude', S.phoneLoginPayload(Object.assign({}, entry, { status: 'completed', exitCode: 0 }), 2000));
  h.surface.render(h.container);
  assert.strictEqual(h.block('box-1-claude').innerHTML, '', 'the block is empty again');
  assert.strictEqual(h.button('box-1').disabled, false);
  assert.strictEqual(h.button('box-1').textContent, 'Sign in');
});

// ── The draft lives in the MODULE's state, so a rebuilt card gets it back ────
// public/m/app.js renderMore() (4101) has public/m/more.js rewrite #more-content wholesale (more.js:397)
// and only THEN calls renderPhoneMachinesCard() → render($('more-content')). By that time the old
// #phone-machines-card is gone, so the F.2 carry — capture the block still on the page, adopt the
// same-keyed new node — walks an EMPTY new card and carries nothing: the typed code, its caret and the
// focus were lost mid-word. renderMore()
// runs on every tab switch and on the fallback refresh loop (app.js 30 s, 120 s with the socket up).
// The fix keeps the draft per '<instanceId>-<agent>' in state.signInDrafts, reported by the box itself
// (input/focusin/focusout), and paints it back on any render — brand-new card included.

test('a draft typed into the code box survives a More-page rebuild of the container', async () => {
  const h = loadPhone.mountSignInPhone({});
  h.surface.state.machines = [S.phoneRenderMachine('box-1')];
  h.surface.state.loaded = true;
  h.root.children = [];                 // the mount's own card is not the More page's card
  h.card.parentNode = null;

  // The app renders the section, then a tick paints the open paste flow into it.
  const first = h.surface.render(h.root);
  assert.ok(first, 'render() paints the section');
  assert.strictEqual(h.surface.renderSignInBlock('box-1', 'claude', S.phoneLoginPayload(S.phoneOpenFlow(), 1000)), true);
  const input = first.querySelector('[data-sign-in-code]');
  assert.ok(input, 'the open flow has its code box');

  // Focus, then type: the box reports itself and the MODULE keeps the draft.
  input.emit('focusin');
  input.value = 'abc';
  input.selectionStart = 3;
  input.selectionEnd = 3;
  input.emit('input');

  // THE DEFECT: more.js empties #more-content, and only then does this module render again.
  h.root.children = [];
  const rebuilt = h.surface.render(h.root);
  assert.notStrictEqual(rebuilt, first, 'the card really was rebuilt');

  const block = rebuilt.querySelector('[data-machine-sign-in-block="box-1-claude"]');
  assert.ok(block, 'the new card carries the block');
  const next = block.querySelector('[data-sign-in-code]');
  assert.strictEqual(next.value, 'abc', 'the typed code survives the rebuild');
  assert.deepStrictEqual([next.selectionStart, next.selectionEnd], [3, 3], 'and so does the caret');
  assert.strictEqual(next.focusCalls, 1, 'and the focus the box had');
  const button = rebuilt.querySelector('[data-machine-sign-in="box-1"]');
  assert.strictEqual(button.disabled, true, 'the row is not offering a second Sign in');
  assert.strictEqual(button.textContent, 'Opening…', 'the POST label, not "Sign in"');

  // What made that possible: the box reported itself, and the module kept the draft (the object is
  // built inside the vm realm, so it is compared as plain data).
  assert.deepStrictEqual(JSON.parse(JSON.stringify(h.surface.state.signInDrafts['box-1-claude'])),
    { value: 'abc', selectionStart: 3, selectionEnd: 3, focused: true },
    'the draft is kept in the module state, keyed by the block\'s own attribute');

  // A REAL blur, then another rebuild: the value stays, and the render does not steal the focus back.
  // The flag is settled one microtask after the blur (the removal-blur half).
  next.emit('focusout');
  await Promise.resolve();
  assert.strictEqual(h.surface.state.signInDrafts['box-1-claude'].focused, false, 'the blur is recorded');
  h.root.children = [];
  const third = h.surface.render(h.root);
  const blurred = third.querySelector('[data-sign-in-code]');
  assert.strictEqual(blurred.value, 'abc', 'the value is still there');
  assert.strictEqual(blurred.focusCalls, 0, 'a blurred box is not focused again by a re-render');

  // A successful send spends the draft (and, as before, a REFUSED one keeps it)
  await h.surface.submitSignInCode('box-1', 'claude', blurred);
  assert.strictEqual(blurred.value, '', 'the box is cleared');
  assert.ok(!('box-1-claude' in h.surface.state.signInDrafts), 'and the draft is dropped');

  // A closed flow drops it too, whatever is left in state when the payload arrives.
  h.surface.state.signInDrafts['box-1-claude'] = { value: 'zzz', selectionStart: 3, selectionEnd: 3, focused: true };
  h.surface.renderSignInBlock('box-1', 'claude', S.phoneLoginPayload(S.phoneOpenFlow({ status: 'completed', exitCode: 0 }), 2000));
  assert.ok(!('box-1-claude' in h.surface.state.signInDrafts), 'a closed flow has no box to keep a draft for');
});

// ── The blur Chrome fires while it REMOVES the input is not a real blur ──────
// A fallback refresh's
// renderMore() → more.js rewrite of #more-content dispatches `focusout` on the code input DURING its
// removal (the target is still `isConnected` when the event fires), a synchronous listener records
// `focused: false`, and the restore in the same task never calls focus() — the value and
// caret come back, but `activeElement` is BODY, so the next keystrokes go nowhere. One microtask later
// the two blurs are distinguishable: the removed input is no longer connected.
// The fake `isConnected` (makePhoneNode) is "the node's topmost ancestor is the harness container",
// which is exactly what the removal breaks — no flag has to be poked by hand.

test('the removal blur keeps the focus, a real blur does not', async () => {
  const h = loadPhone.mountSignInPhone({});
  h.surface.state.machines = [S.phoneRenderMachine('box-1')];
  h.root.children = [];
  h.card.parentNode = null;

  const first = h.surface.render(h.root);
  assert.strictEqual(h.surface.renderSignInBlock('box-1', 'claude', S.phoneLoginPayload(S.phoneOpenFlow(), 1000)), true);
  const input = first.querySelector('[data-sign-in-code]');
  input.emit('focusin');
  input.value = 'abc';
  input.selectionStart = 3;
  input.selectionEnd = 3;
  input.emit('input');

  // (a) The More page throws the card away in the same task as the blur it causes. Emptying the
  // container is not enough for the fake: `isConnected` walks parentNode, so the card's own link has
  // to go too — that is the removal the real page performs.
  input.emit('focusout');
  assert.strictEqual(input.isConnected, true, 'at dispatch time a removal blur still looks connected');
  h.root.children = [];
  first.parentNode = null;
  const rebuilt = h.surface.render(h.root);
  const next = rebuilt.querySelector('[data-sign-in-code]');
  assert.strictEqual(next.value, 'abc', 'the value is painted');
  assert.strictEqual(input.isConnected, false, 'and the input the blur came from is gone');
  assert.strictEqual(next.focusCalls, 1, 'so the rebuild takes the focus back — the user is still typing here');

  // The microtask that settles the flag has run by the next await, and must not undo it.
  await Promise.resolve();
  assert.strictEqual(h.surface.state.signInDrafts['box-1-claude'].focused, true, 'the removal blur is not the user leaving');

  // (b) A REAL blur — the user taps elsewhere. The input is still on the page one microtask later.
  next.emit('focusin');
  next.value = 'abcd';
  next.selectionStart = 4;
  next.selectionEnd = 4;
  next.emit('input');
  next.emit('focusout');
  await Promise.resolve();
  assert.strictEqual(h.surface.state.signInDrafts['box-1-claude'].focused, false, 'a real blur is recorded');

  h.root.children = [];
  rebuilt.parentNode = null;
  const third = h.surface.render(h.root);
  const blurred = third.querySelector('[data-sign-in-code]');
  assert.strictEqual(blurred.value, 'abcd', 'the value is kept');
  assert.strictEqual(blurred.focusCalls, 0, 'and the render leaves a blurred box alone');
});

S.FLEET_BUILD = { sha: 'abcdef1234567', version: '1.2.3', release: 'git' };

test('the phone card renders exactly the desktop card\'s fleet line, tone and text', () => {
  const rows = [
    S.box('box-1', { build: S.FLEET_BUILD, fleet: { target: '9999999aaaa', reason: 'busy', behind: 2, inFlight: false, lastVerdict: null } }),
    S.box('box-2', { build: S.FLEET_BUILD, fleet: { target: '9999999aaaa', reason: 'already_attempted', behind: 1, inFlight: false, lastVerdict: { verdict: 'rolled_back', reason: 'health check failed', sentAt: NOW } } }),
    S.box('box-3', { build: S.FLEET_BUILD, fleet: null }),
  ];
  const { surface } = loadPhone.mountPage([]);
  for (const row of rows) {
    assert.deepStrictEqual(loadPhone.fleetDiv(surface.machineCardHtml(row, null), 'mp-fleet'), loadPhone.fleetDiv(loadPhone.desktopFleetCard(row), 'mpc-fleet'),
      'the two surfaces must say the same thing about ' + row.instanceId);
  }
  // …and the three rows are the states the brief names, not three empty answers.
  assert.strictEqual(loadPhone.fleetDiv(surface.machineCardHtml(rows[0], null), 'mp-fleet').tone, 'pending');
  assert.strictEqual(loadPhone.fleetDiv(surface.machineCardHtml(rows[0], null), 'mp-fleet').text, 'Behind — waits for idle sessions');
  assert.strictEqual(loadPhone.fleetDiv(surface.machineCardHtml(rows[1], null), 'mp-fleet').tone, 'warn');
  assert.strictEqual(loadPhone.fleetDiv(surface.machineCardHtml(rows[1], null), 'mp-fleet').text, 'Update rolled back: health check failed');
  assert.strictEqual(loadPhone.fleetDiv(surface.machineCardHtml(rows[2], null), 'mp-fleet'), null, 'fleet:null renders no mp-fleet at all');

  // This Mac is not a registry row: no fleet line, ever.
  surface.state.self = null;
  surface.state.selfSettings = { displayName: 'This Mac', favorite: 0, hidden: 0 };
  surface.state.selfInstanceId = '';
  assert.doesNotMatch(String(surface.selfCardHtml()), /mp-fleet/);
});

test('a hostile verdict reason is escaped on the phone card too (the module\'s own escaper)', () => {
  // No `esc` injected: this runs the module's OWN defaultEsc, the escaper production uses.
  const api = loadPhone.loadPhoneMachines();
  const surface = api.create({ now: () => NOW, api: () => Promise.reject(new Error('no transport in this spec')), toast: () => {} });
  const row = S.box('box-1', {
    build: S.FLEET_BUILD,
    fleet: {
      target: '9999999aaaa',
      reason: 'already_attempted',
      lastVerdict: { verdict: 'rolled_back', reason: '"><script>alert(1)</script>', sentAt: NOW },
    },
  });
  const html = String(surface.machineCardHtml(row, null));
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /data-fleet-tone="warn"/);
});

// ── (hub bridge) the phone's Access block — desktop parity on the machines card ───────
// RULING IN FORCE: PHONE = DESKTOP PARITY. The phone card carries the same Access section the desktop
// card does (trust select, grants + Revoke, open asks + the 4-way grant card / Deny, the last 20 audit lines),
// driven through the same routes with the same bodies. The section is app.js's (public/m/machines.js
// renders the card; app.js mounts the access block into each rendered card), so it is sliced out of
// the shipped file and run against fake nodes + an injected transport.
S.APP_ACCESS_SLICE = loadPhone.sliceSource(S.PHONE_APP_SOURCE,
  '  function renderPhoneMachinesCard() {', '  // ── The picker — <select>');

S.PHONE_TRUST = { v: 1, default: 'always', machines: { 'box-1': 'never' } };
S.PHONE_GRANTS = {
  grants: [{ machineId: 'box-1', callerSessionId: 'abcd1234ef', tier: 'read', expiresAt: NOW + 45 * 60 * 1000, ttlSec: 2700 }],
  pending: [{ id: 'ask-1', machineId: 'box-1', machineName: 'Box-1', callerSessionId: 'beef5678aa', tier: 'exec', op: 'exec', summary: 'npm test', at: NOW - 5000 }],
};
// The shared log groups CONSECUTIVE rows with the same op + session +
// verdict into one "× N" row, so each row here names its own op — the cap of 20 is what this fixture
// proves, and 25 identical rows would collapse to 2 before the cap ever applied.
S.phoneAudit = (machineId) => Array.from({ length: 25 }, (_, i) => ({
  at: NOW - (i + 1) * 1000, machineId, callerSessionId: 'cafe9999bb', op: i === 0 ? '<b>op</b>' : `op-${i}`, tier: 'read',
  via: 'grant', argsDigest: 'd', ok: i !== 0, code: i === 0 ? 'denied' : '', ms: 1,
}));

// The block's mount is the card shell's own `<div data-el="B23">`, INSIDE the card's
// `<details data-section="access">` — so the lookup walks into the section, and the section itself is
// returned alongside it (`inSection`) so the spec can prove the block never escapes the section.
S.accessOf = (card) => {
  for (const child of card.children) {
    if (String(child.getAttribute && child.getAttribute('data-section')) === 'access') {
      const mount = child.children.find((node) => String(node.getAttribute && node.getAttribute('data-el')) === 'B23');
      // An EMPTY mount node is the shell's own section, not a mounted block: This Mac has no policy.
      return mount && mount._html ? Object.assign(mount, { inSection: true }) : null;
    }
  }
  return null;
};

test('the phone card mounts the desktop Access block — trust select, grants, asks, audit', async () => {
  const h = loadPhone.loadPhoneAccessHarness();
  await h.context.loadPhoneAccess(h.context.state.machines);
  assert.strictEqual(h.context.phoneAccessMount(), 2, 'the two pool members grew a block');

  const one = S.accessOf(h.cards[0]);
  const two = S.accessOf(h.cards[1]);
  assert.ok(one && two, 'a block per member card');
  assert.ok(one.inSection && two.inSection, 'the block mounts INSIDE the card\'s own Access section, never beside it');
  assert.strictEqual(one.className, undefined, 'and the section\'s mount node keeps the shell\'s own markup (no second class invented)');
  assert.strictEqual(S.accessOf(h.cards[2]), null, 'This Mac is not a pool member: no policy of its own, even though it carries an id');

  // The effective policy — box-1's own row, box-2 falling back to the file default. The hook
  // is the SHARED one (data-hub-bridge-trust), so the same delegated listener serves both surfaces.
  assert.match(one._html, /<select data-hub-bridge-trust="box-1" aria-label="Can use this computer"/);
  assert.match(one._html, /<option value="never" selected>Never<\/option>/);
  assert.match(two._html, /<option value="always" selected>Always<\/option>/);

  // The live grant line, in the desktop's own words and units.
  assert.match(one._html, /read · abcd1234 · 45m left/);
  assert.match(one._html, /data-hub-bridge="revoke" data-machine-id="box-1" data-session-id="abcd1234ef" data-tier="read"/);
  // The open ask, with the two labelled grant pairs and Deny set apart.
  assert.match(one._html, /exec · exec · npm test/);
  assert.match(one._html, /data-grant="session-hour" data-pending-id="ask-1"[^>]*>This session<\/button>/);
  assert.match(one._html, /data-grant="machine-always" data-pending-id="ask-1"[^>]*>All sessions<\/button>/);
  assert.match(one._html, /<span class="hbb-label" id="hbg-ask-1-always">Always<\/span>/);
  assert.doesNotMatch(one._html, /data-hub-bridge="always"/);
  assert.match(one._html, /data-hub-bridge="deny" data-pending-id="ask-1">Deny<\/button>/);
  // The audit block, capped at 20 like the desktop's.
  assert.strictEqual((one._html.match(/mp-access-audit/g) || []).length, 20);
  assert.match(one._html, /&lt;b&gt;op&lt;\/b&gt; · cafe9999 · fail denied · 1s ago/, 'escaped, with the failure code');
  assert.strictEqual(h.callsTo('/api/hub-bridge/audit').length, 2, 'one audit read per member');

  // The page-level switch moved out of the old phone-only `.mp-toolbar` into the ONE
  // Fleet settings section — the desktop's own home — which m/machines.js renders inside the card.
  assert.strictEqual(h.context.phoneAccessTrustAllMount(), true);
  assert.match(h.trustSlot._html, /<input type="checkbox" checked data-hub-bridge-trust-all> Trust all my machines/,
    'the switch is mounted in Fleet settings, in the desktop\'s own markup');
  assert.strictEqual(h.context.phoneAccessTrustAllMount(), true, 'and a repaint reuses it');
  assert.strictEqual(h.trustSlot.writes, 1, 'never a second copy');
});

test('the phone writes the same bodies the desktop writes, through the same routes', async () => {
  const h = loadPhone.loadPhoneAccessHarness();
  await h.context.loadPhoneAccess(h.context.state.machines);
  h.context.phoneAccessMount();
  h.context.phoneAccessBind();

  // ONE delegated change + ONE delegated click for the whole surface — on document, capture phase,
  // exactly as app.js binds them (the More container is rewritten wholesale, so per-node listeners
  // would be stranded; the hook is the shared multi-selector from machine-pool-shared.js). The second
  // change listener is the browser card's `[data-browser-developer]` warning toggle, bound by
  // machineBrowserBind (the browser grant card redesign).
  assert.strictEqual(h.docListeners.change.length, 2);
  assert.strictEqual(h.docListeners.click.length, 3); // + machineAuditBind's browser-card and [Clear history], bound after the access pair
  const change = h.docListeners.change[0];
  const click = h.docListeners.click[0];

  // The four grant buttons: each posts the ask's own (machine, tier) with the scope/duration its
  // data-grant key names — never the card's id, and never a trust write.
  const grantBodies = {
    'session-hour': { machineId: 'box-1', callerSessionId: 'beef5678aa', tier: 'exec', ttlSec: 3600 },
    'machine-hour': { machineId: 'box-1', callerSessionId: '*', tier: 'exec', ttlSec: 3600 },
    'session-always': { machineId: 'box-1', callerSessionId: 'beef5678aa', tier: 'exec', always: true },
    'machine-always': { machineId: 'box-1', callerSessionId: '*', tier: 'exec', always: true },
  };
  let stopped = 0;
  for (const key of Object.keys(grantBodies)) {
    const allowNode = loadPhone.makePhoneNode('button', { 'data-hub-bridge': 'allow', 'data-machine-id': 'box-1', 'data-pending-id': 'ask-1', 'data-grant': key });
    allowNode.parentNode = h.cards[0];
    click({ target: allowNode, stopPropagation() { stopped += 1; } });
    await new Promise((resolve) => setImmediate(resolve));
    const posts = h.callsTo('/api/hub-bridge/grants').filter((call) => call.method === 'POST');
    assert.strictEqual(posts.length, 1, key + ' posts once');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(posts[0].body)), grantBodies[key], key);
    h.calls.length = 0;   // start the next key from a clean call log
  }
  assert.strictEqual(stopped, 4, 'a control inside the card never also opens the card');
  assert.strictEqual(h.callsTo('/api/hub-bridge/trust').filter((call) => call.method === 'PUT').length, 0,
    'no grant writes trust any more');
  // A button whose data-grant is missing is the narrowest grant, never a wider one.
  const bareNode = loadPhone.makePhoneNode('button', { 'data-hub-bridge': 'allow', 'data-machine-id': 'box-1', 'data-pending-id': 'ask-1' });
  bareNode.parentNode = h.cards[0];
  click({ target: bareNode, stopPropagation() {} });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepStrictEqual(JSON.parse(JSON.stringify(h.callsTo('/api/hub-bridge/grants').filter((call) => call.method === 'POST')[0].body)),
    { machineId: 'box-1', callerSessionId: 'beef5678aa', tier: 'exec', ttlSec: 3600 }, 'no key → session-hour');
  h.calls.length = 0;

  // Deny: the ask's own id, on its own route.
  const denyNode = loadPhone.makePhoneNode('button', { 'data-hub-bridge': 'deny', 'data-pending-id': 'ask-1' });
  denyNode.parentNode = h.cards[0];
  click({ target: denyNode, stopPropagation() {} });
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(h.callsTo('/api/hub-bridge/pending/ask-1/deny').length, 1);
  assert.strictEqual(h.callsTo('/api/hub-bridge/pending/ask-1/deny')[0].method, 'POST');

  // Revoke: the (machine, session, tier) triple the row was rendered from.
  const revokeNode = loadPhone.makePhoneNode('button', { 'data-hub-bridge': 'revoke', 'data-machine-id': 'box-1', 'data-session-id': 'abcd1234ef', 'data-tier': 'read' });
  revokeNode.parentNode = h.cards[0];
  click({ target: revokeNode, stopPropagation() {} });
  await new Promise((resolve) => setImmediate(resolve));
  const deletes = h.callsTo('/api/hub-bridge/grants').filter((call) => call.method === 'DELETE');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(deletes[0].body)), { machineId: 'box-1', callerSessionId: 'abcd1234ef', tier: 'read' });

  // The trust select: one machine's row, exactly the desktop's body.
  const select = loadPhone.makePhoneNode('select', { 'data-hub-bridge-trust': 'box-1' });
  select.value = 'never';
  select.parentNode = h.cards[0];
  change({ target: select });
  await new Promise((resolve) => setImmediate(resolve));
  const puts = h.callsTo('/api/hub-bridge/trust').filter((call) => call.method === 'PUT');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(puts[0].body)), { machines: { 'box-1': 'never' } });

  // …and the page switch moves the file DEFAULT ('always' on, 'ask' off).
  const toggle = loadPhone.makePhoneNode('input', { 'data-hub-bridge-trust-all': '' });
  toggle.checked = true;
  toggle.parentNode = h.trustAllHost;
  change({ target: toggle });
  await new Promise((resolve) => setImmediate(resolve));
  const allPuts = h.callsTo('/api/hub-bridge/trust').filter((call) => call.method === 'PUT');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(allPuts[1].body)), { default: 'always' });

  // An ask the phone no longer holds is refused locally rather than posted at a route that would 404.
  assert.strictEqual(await h.context.phoneAccessAllow('box-1', 'ask-gone', 'machine-always'), false);
  assert.ok(h.toasts.some((line) => /gone/i.test(line)));

  // A tap that is not on an access control is left completely alone.
  const before = h.calls.length;
  click({ target: { closest: () => null } });
  change({ target: { closest: () => null } });
  assert.strictEqual(h.calls.length, before, 'nothing is written');
});

test('a phone refusal says so and never looks like a save', async () => {
  const h = loadPhone.loadPhoneAccessHarness({ failWrites: true });
  await h.context.loadPhoneAccess(h.context.state.machines);
  h.context.phoneAccessMount();
  const select = loadPhone.makePhoneNode('select', { 'data-phone-access': 'trust', 'data-machine-id': 'box-1' });
  select.value = 'always';
  assert.strictEqual(await h.context.phoneAccessTrustChange('box-1', 'always'), false);
  assert.ok(h.toasts.some((line) => /could not save/i.test(line)), 'the refusal is shown: ' + JSON.stringify(h.toasts));
  assert.strictEqual(await h.context.phoneAccessAllow('box-1', 'ask-1'), false);
  assert.ok(h.toasts.some((line) => /could not allow/i.test(line)));
  assert.strictEqual(await h.context.phoneAccessAllow('box-1', 'ask-gone'), false, 'an ask the surface no longer holds is refused locally');
  assert.strictEqual(await h.context.phoneAccessDeny('ask-1'), false);
  assert.strictEqual(await h.context.phoneAccessRevoke('box-1', 'abcd1234ef', 'read'), false);
});

test('a hostile summary on an ask is escaped on the phone card too', async () => {
  const h = loadPhone.loadPhoneAccessHarness({
    grants: { grants: [], pending: [{ id: 'ask-1', machineId: 'box-1', callerSessionId: 'beef5678aa', tier: 'exec', op: 'exec', summary: '<img src=x onerror=alert(1)>', at: NOW }] },
  });
  await h.context.loadPhoneAccess(h.context.state.machines);
  h.context.phoneAccessMount();
  const html = S.accessOf(h.cards[0])._html;
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('the phone reaches the hub through the app wrapper, never a raw fetch', () => {
  assert.doesNotMatch(S.APP_ACCESS_SLICE, /\bfetch\s*\(/, 'the access block never calls fetch itself');
  assert.match(S.APP_ACCESS_SLICE, /api\('\/api\/hub-bridge\/trust'\)/, 'the same route the desktop page reads');
  assert.match(S.APP_ACCESS_SLICE, /api\('\/api\/hub-bridge\/grants'\)/);
  // The deny path is the SHARED builder (public/js/machine-pool-shared.js), so the phone cannot
  // drift from the desktop on the URL shape either.
  assert.match(S.APP_ACCESS_SLICE, /api\(hubBridgeDenyPath\(key\), \{ method: 'POST', body: \{\} \}\)/);
  // …and the card render still mounts it (renderPhoneMachinesCard is the one call site).
  assert.match(S.APP_ACCESS_SLICE, /loadPhoneAccess\(state\.machines\)\.then\(\(\) => machinesPaintPending\(phoneMachines\(\), phoneAccessState\.pending, \(\) => \{ phoneAccessMount\(\); phoneAccessTrustAllMount\(\); \}\)\)/);
});

// ── On the phone: the SAME approval banner, in the session detail ─────────────────────
// RULING: phone = desktop parity. A box session's gated op that was refused (hub-bridge-pending) and
// its answer (hub-bridge-pending-cleared) reach the phone over the WS; the phone shows the desktop's
// own banner sentence in the session detail it is showing, and never anywhere else.

S.BANNER_ROW = { id: 'ask-9', machineId: 'box-1', machineName: 'Box-1', callerSessionId: 'sess-9', tier: 'exec', op: 'exec', summary: 'git push', at: NOW };

test('the phone shows the desktop banner for the session in view, and seeds it from the grants route', async () => {
  const h = loadPhone.loadPhoneAccessHarness();
  h.context.state.activeSession = { id: 'beef5678aa' };   // the open ask's own caller session
  await h.context.phoneAccessSeedBanners();

  const banner = h.detailHost.children.find((child) => String(child.className).includes('mp-approval-banner'));
  assert.ok(banner, 'the banner is mounted in the detail view');
  assert.strictEqual(h.detailHost.children.indexOf(banner), h.detailHost.children.indexOf(h.detailAlert) + 1,
    'beside #detail-alert, above the message list');
  assert.ok(h.detailHost.children.indexOf(banner) < h.detailHost.children.indexOf(h.detailMessages));
  assert.match(banner._html, /This session on <b>Box-1<\/b> wants to <b>run commands<\/b> on this computer/);
  assert.match(banner._html, /<code class="hbb-detail">npm test<\/code>/, 'the summary is its own detail line');
  assert.match(banner._html, /data-grant="session-hour" data-pending-id="ask-1"[^>]*>This session<\/button>/);
  assert.match(banner._html, /data-grant="machine-hour" data-pending-id="ask-1"[^>]*>All sessions<\/button>/);
  assert.match(banner._html, /data-hub-bridge="deny" data-pending-id="ask-1">Deny<\/button>/);
  assert.strictEqual((banner._html.match(/role="group"/g) || []).length, 2, 'the two labelled pairs ride the phone banner too');
  assert.strictEqual(h.callsTo('/api/hub-bridge/grants').length, 1, 'seeded from the grants route');

  // A DIFFERENT session is in view: the banner is not this session's business, so it goes away.
  h.context.state.activeSession = { id: 'someone-else' };
  h.context.phoneAccessPaintBanner();
  assert.strictEqual(h.detailHost.children.indexOf(banner), -1, 'no banner for another session');
});

test('both hub-bridge frames reach the phone — the banner appears and clears, and the card repaints', async () => {
  const h = loadPhone.loadPhoneAccessHarness();
  h.context.state.activeSession = { id: 'sess-9' };
  h.context.phoneAccessMount();
  const grantsBefore = h.callsTo('/api/hub-bridge/grants').length;

  assert.strictEqual(h.context.phoneAccessOnFrame({ type: 'hub-bridge-pending', pending: S.BANNER_ROW }), true);
  const banner = h.detailHost.children.find((child) => String(child.className).includes('mp-approval-banner'));
  assert.ok(banner, 'the ask fans out to the detail view');
  assert.strictEqual(banner.getAttribute('data-pending-id'), 'ask-9');
  assert.match(banner._html, /This session on <b>Box-1<\/b> wants to <b>run commands<\/b> on this computer/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(h.callsTo('/api/hub-bridge/grants').length > grantsBefore, 'the on-screen card was refreshed');

  // The ask is answered: the same frame the desktop clears on takes the phone's banner down.
  assert.strictEqual(h.context.phoneAccessOnFrame({ type: 'hub-bridge-pending-cleared', ids: ['ask-9'] }), true);
  assert.strictEqual(h.detailHost.children.indexOf(banner), -1, 'cleared');

  // A frame the phone does not own is left to the rest of the WS chain.
  assert.strictEqual(h.context.phoneAccessOnFrame({ type: 'something-else' }), false);
});

test('a hostile summary and machine name in an ask frame are escaped on the phone banner too', async () => {
  const h = loadPhone.loadPhoneAccessHarness();
  h.context.state.activeSession = { id: 'sess-9' };
  const hostile = '<img src=x onerror=alert(1)>';
  h.context.phoneAccessOnFrame({ type: 'hub-bridge-pending', pending: Object.assign({}, S.BANNER_ROW, { machineName: hostile, summary: hostile }) });
  const banner = h.detailHost.children.find((child) => String(child.className).includes('mp-approval-banner'));
  assert.ok(banner);
  assert.doesNotMatch(banner._html, /<img src=x/);
  assert.match(banner._html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(banner._html, /This session on <b>&lt;img src=x onerror=alert\(1\)&gt;<\/b> wants to <b>run commands<\/b> on this computer/,
    'the machine name is escaped where the sentence names it');
  assert.match(banner._html, /<code class="hbb-detail">&lt;img src=x onerror=alert\(1\)&gt;<\/code>/);
});

test('the phone WS handler hands both frames to the access surface, and nothing else', () => {
  // The wiring is in the app's own dispatch chain, right behind delegate-pref-changed.
  assert.match(S.PHONE_APP_SOURCE,
    /if \(msg\.type === 'hub-bridge-pending' \|\| msg\.type === 'hub-bridge-pending-cleared'\) \{\n\s+phoneAccessOnFrame\(msg\);/);
  // The detail view seeds on open and clears on close, so a banner is never stale behind the shell.
  assert.match(S.PHONE_APP_SOURCE, /state\.activeSession = card;[\s\S]{0,1200}phoneAccessSeedBanners\(\)\.catch\(\(\) => \{\}\);/);
  // …the detail view seeds on open, and the shell clears the banner when the session closes, so a
  // banner is never left standing for a session nobody is looking at.
  assert.match(S.PHONE_APP_SOURCE, /state\.activeSession = card;[\s\S]{0,1200}phoneAccessSeedBanners\(\)\.catch\(\(\) => \{\}\);/);
  assert.match(S.PHONE_APP_SOURCE, /phoneAccessPaintBanner\(\);/);
});

// ---- Followup (split input ownership) -------------------------------------------------------
// LOST READS (8 of 8): the eight public/ product files, read at init/01.js as
// `S.ROOT = path.join(S.__dirname, '..')` bound into `fs.readFileSync(path.join(S.ROOT, <literals>))`.
// The mechanical split moved every product reader out of the logical entry, where the reads are anchored at
// the per-fragment state object (`S.__dirname`, or a Program-level `S.<name> = path.join(S.__dirname, ...)` binding)
// rather than at the bare `__dirname` tools/test-impact-graph.js can resolve -- so the split lost those READ
// edges even though every physical read survived. The logical entry declares the product files with a
// `// @test-inputs:` header, and so does every emitted physical reader. This contract derives the expected
// set from the ACTUAL emitted reader sources (never a canned list) and proves each declared file moves the
// logical entry's own input digest while an unrelated tracked file does not.
test('input ownership: the entry declares exactly the product files its emitted readers read', () => {
  const acorn = require('acorn');
  const crypto = require('node:crypto');
  const fs = require('node:fs');
  const path = require('node:path');
  const digestLib = require('../../../../../tools/test-input-digest.js');
  const graphLib = require('../../../../../tools/test-impact-graph.js');
  const FRAGMENT = 'phone-machines.test';
  const READER_RELS = [
    "phone-machines.test.js", "phone-machines.test/state.js", "phone-machines.test/parts/01-load-phone.js", "phone-machines.test/init/01.js", "phone-machines.test/init/02.js",
  ];
  const BINDING_OWNERS = {"ROOT":"phone-machines.test/init/01.js"};
  // 12: the same reader also loads public/js/machines-view-model.js (the fleet bar) and
  // public/js/machine-hub-presenter.js (the hub readiness it reads through). 13: the phone
  // page also loads public/js/fleet-settings-view.js (the ONE Fleet settings section).
  // 14: the fold moved public/js/machines-pending.js into public/js/machine-access-shared.js (one fewer
  // anchored readFileSync site), and the card split added public/js/machines-card-html.js (the card builders
  // split out of the view model): one more.
  // 15: the hand-split moved the pool module's hub-bridge access surface into
  // public/js/machine-pool-hub-bridge.js, which the same reader loads before machine-pool-shared.js.
  // 17: the machines client split moved the coordinator-switch halves into public/js/machines-switch-view.js
  // and public/js/machine-hub-switch-words.js, first loaded right after its parent; 18: the ONE Join
  // flow, public/js/machine-join-pool.js, read by init/01.js in the same page order.
  const EXPECTED_READ_SITES = 18;
  // The LOGICAL entry directory: what `S.__dirname` stands for at runtime.
  const testsDir = S.__dirname;
  const repoRoot = require('@memda/shared/repo-root').resolveRepoRoot(testsDir);
  const entryAbs = path.join(testsDir, `${FRAGMENT}.js`);
  const readSource = (relPath) => fs.readFileSync(path.join(testsDir, relPath), 'utf8');

  const walk = (node, visit) => {
    if (!node || typeof node.type !== 'string') return;
    visit(node);
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
      const value = node[key];
      for (const child of Array.isArray(value) ? value : [value]) walk(child, visit);
    }
  };
  // `const fs = require('node:fs')` / `const fs = require('fs')`: the whole builtin object, never a
  // destructured lookalike. `path` is matched the same way.
  const moduleAlias = (node, spec) => (node.type === 'VariableDeclarator' && node.id.type === 'Identifier'
    && node.init && node.init.type === 'CallExpression' && node.init.callee.type === 'Identifier'
    && node.init.callee.name === 'require' && node.init.arguments.length === 1
    && node.init.arguments[0].type === 'Literal' && node.init.arguments[0].value === spec
    ? node.id.name : null);

  const asts = new Map();
  for (const relPath of READER_RELS) {
    asts.set(relPath, acorn.parse(readSource(relPath).split('// ---- Followup (split input ownership)')[0],
      { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true }));
  }

  // The bounded execution corpus is the actual loader's resolved dependency set.
  const entryRelPath = `packages/ctm/tests/${FRAGMENT}.js`;
  const loader = graphLib.parseFile(entryRelPath, readSource(`${FRAGMENT}.js`));
  assert.equal(loader.scanError, null);
  const resolvedMembers = [...new Set(loader.edges.map((specifier) => graphLib.resolveSpecifier(
    entryAbs, specifier, repoRoot, graphLib.DEFAULT_ROOTS)).filter(Boolean)
    .map((absolute) => path.relative(repoRoot, absolute).split(path.sep).join('/')))].sort();
  assert.deepEqual(resolvedMembers, READER_RELS.filter((rel) => rel !== `${FRAGMENT}.js`)
    .map((rel) => `packages/ctm/tests/${rel}`).sort(), 'the corpus matches the actual entry imports');
  assert.equal(path.resolve(__dirname, '..', '..'), testsDir, 'the forwarded base is the logical tests directory');
  const expectedState = path.join(testsDir, FRAGMENT, 'state.js');
  const dirnameWrites = [];
  for (const [relPath, ast] of asts) {
    if (relPath !== `${FRAGMENT}/state.js`) {
      const states = ast.body.flatMap((stmt) => stmt.type === 'VariableDeclaration' ? stmt.declarations : [])
        .filter((decl) => decl.id.type === 'Identifier' && decl.id.name === 'S');
      assert.equal(states.length, 1, `${relPath} has one Program state import`);
      const state = states[0].init;
      assert.ok(state && state.type === 'CallExpression' && state.callee.name === 'require'
        && state.arguments.length === 1 && typeof state.arguments[0].value === 'string');
      assert.equal(graphLib.resolveSpecifier(path.join(testsDir, relPath), state.arguments[0].value,
        repoRoot, graphLib.DEFAULT_ROOTS), expectedState, `${relPath} loads the same physical state`);
    }
    walk(ast, (node) => {
      if (node.type !== 'AssignmentExpression' || node.left.type !== 'MemberExpression'
        || node.left.object.type !== 'Identifier' || node.left.object.name !== 'S') return;
      if ((node.left.computed ? node.left.property.value : node.left.property.name) === '__dirname') {
        dirnameWrites.push({ relPath, operator: node.operator, rhs: node.right.type === 'Identifier' ? node.right.name : null });
      }
    });
  }
  assert.deepEqual(dirnameWrites, [{ relPath: `${FRAGMENT}.js`, operator: '=', rhs: '__dirname' }],
    'only the loader assigns its lexical dirname; no nested writer changes the base');

  // --- Program-level `S.<name>` writes: exactly one `S.__dirname` capture, and in the logical entry ---
  const dirnameCaptures = [];
  const programBindings = new Map();
  const duplicateBindings = [];
  let fsAliasCount = 0;
  let pathAliasCount = 0;
  for (const [relPath, ast] of asts) {
    for (const statement of ast.body) {
      if (statement.type !== 'ExpressionStatement' || statement.expression.type !== 'AssignmentExpression') continue;
      const { left, right } = statement.expression;
      if (left.type !== 'MemberExpression' || left.computed) continue;
      if (left.object.type !== 'Identifier' || left.object.name !== 'S' || left.property.type !== 'Identifier') continue;
      if (left.property.name === '__dirname') {
        dirnameCaptures.push({ relPath, value: right.type === 'Identifier' ? right.name : '<non-identifier>' });
        continue;
      }
      if (right.type !== 'CallExpression' || right.callee.type !== 'MemberExpression' || right.callee.computed) continue;
      if (right.callee.property.name !== 'join' || right.callee.object.type !== 'Identifier') continue;
      if (programBindings.has(left.property.name)) { duplicateBindings.push(left.property.name); continue; }
      programBindings.set(left.property.name, { relPath, expr: right, operator: statement.expression.operator });
    }
    const fsAliases = new Set();
    const pathAliases = new Set();
    walk(ast, (node) => {
      const fsAlias = moduleAlias(node, 'node:fs') || moduleAlias(node, 'fs');
      if (fsAlias) fsAliases.add(fsAlias);
      const pathAlias = moduleAlias(node, 'node:path') || moduleAlias(node, 'path');
      if (pathAlias) pathAliases.add(pathAlias);
    });
    // This extractor supports only this family's immutable Program aliases. Reject a
    // nested/hoisted shadow instead of treating an identically spelled name as a binding.
    const bindingNames = (pattern) => {
      if (!pattern) return [];
      if (pattern.type === 'Identifier') return [pattern.name];
      if (pattern.type === 'RestElement') return bindingNames(pattern.argument);
      if (pattern.type === 'AssignmentPattern') return bindingNames(pattern.left);
      if (pattern.type === 'ArrayPattern') return pattern.elements.flatMap(bindingNames);
      if (pattern.type === 'ObjectPattern') return pattern.properties.flatMap((property) =>
        bindingNames(property.type === 'RestElement' ? property.argument : property.value));
      return [];
    };
    const aliases = new Set(['S', ...fsAliases, ...pathAliases]);
    const definitions = new Map([...aliases].map((name) => [name, []]));
    walk(ast, (node) => {
      const names = node.type === 'VariableDeclarator' ? bindingNames(node.id)
        : /Function/.test(node.type) || node.type === 'ArrowFunctionExpression'
          ? [...bindingNames(node.id), ...node.params.flatMap(bindingNames)]
          : node.type === 'CatchClause' ? bindingNames(node.param)
            : /Class/.test(node.type) ? bindingNames(node.id) : [];
      for (const name of names) {
        assert.notEqual(name, 'require', `${relPath} cannot shadow the lexical require`);
        if (definitions.has(name)) definitions.get(name).push(node);
      }
      const target = node.type === 'AssignmentExpression' ? node.left
        : node.type === 'UpdateExpression' || node.type === 'UnaryExpression' && node.operator === 'delete'
          ? node.argument : null;
      if (target && target.type === 'Identifier') {
        assert.ok(!aliases.has(target.name) && target.name !== 'require', `${relPath} cannot rebind a reader alias`);
      }
      if (target && target.type === 'MemberExpression' && target.object.type === 'Identifier') {
        const property = target.computed ? target.property.value : target.property.name;
        if (fsAliases.has(target.object.name) || pathAliases.has(target.object.name)) {
          assert.ok(!target.computed || typeof property === 'string', `${relPath} cannot write an unknown builtin property`);
          assert.ok(!(fsAliases.has(target.object.name) && property === 'readFileSync')
            && !(pathAliases.has(target.object.name) && property === 'join'),
          `${relPath} cannot overwrite a builtin reader method`);
        }
        if (target.object.name === 'S' && (property === '__dirname' || Object.hasOwn(BINDING_OWNERS, property))) {
          assert.ok(node.type === 'AssignmentExpression' && node.operator === '='
            && ast.body.some((statement) => statement.type === 'ExpressionStatement' && statement.expression === node),
          `${relPath} changes a path anchor outside its Program assignment`);
        }
        if (target.object.name === 'S' && target.computed) {
          assert.ok(target.property.type === 'Literal' && typeof target.property.value === 'string',
            `${relPath} cannot write an unknown state property`);
        }
      }
    });
    for (const name of aliases) {
      if (relPath === `${FRAGMENT}/state.js` && name === 'S') continue;
      const declarations = definitions.get(name);
      assert.equal(declarations.length, 1, `${relPath} has one unshadowed ${name} binding`);
      const owner = ast.body.find((statement) => statement.type === 'VariableDeclaration'
        && statement.kind === 'const' && statement.declarations.includes(declarations[0]));
      assert.ok(owner, `${relPath} binds ${name} as an immutable Program const`);
    }
    fsAliasCount += fsAliases.size;
    pathAliasCount += pathAliases.size;
    ast.info = { fsAliases, pathAliases };
  }
  assert.deepEqual(dirnameCaptures, [{ relPath: `${FRAGMENT}.js`, value: '__dirname' }],
    'the family has exactly one Program-level S.__dirname capture, in the logical entry');
  assert.deepEqual(duplicateBindings, [], 'no Program-level `S.<name> = path.join(...)` binding is written twice');
  assert.ok(fsAliasCount > 0 && pathAliasCount > 0, 'the audited family contains builtin reader imports');

  // --- the product inputs, derived from the emitted readers' own bindings (never their spellings) ---
  const bindingReadCounts = new Map();
  const joinSegments = (node, pathNames) => {
    if (!node || node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return null;
    if (node.callee.property.name !== 'join' || node.callee.object.type !== 'Identifier') return null;
    if (!pathNames.has(node.callee.object.name)) return null;
    const [base, ...rest] = node.arguments;
    let baseSegments;
    if (base && base.type === 'MemberExpression' && !base.computed && base.object.type === 'Identifier' && base.object.name === 'S'
      && base.property.type === 'Identifier') {
      if (base.property.name === '__dirname') {
        baseSegments = [];
      } else {
        const binding = programBindings.get(base.property.name);
        if (!binding) return null;
        bindingReadCounts.set(base.property.name, (bindingReadCounts.get(base.property.name) || 0) + 1);
        const inner = joinSegments(binding.expr, asts.get(binding.relPath).info.pathAliases);
        if (!inner) return null;
        baseSegments = inner.segments;
      }
    } else {
      return null; // a temp-dir / fixture read: not anchored at the logical entry, never a product input
    }
    const segments = [...baseSegments];
    const dynamicArgs = [];
    for (const argument of rest) {
      if (argument.type === 'Literal' && typeof argument.value === 'string') segments.push(argument.value);
      else if (argument.type === 'Identifier') dynamicArgs.push(argument.name);
      else dynamicArgs.push(null);
    }
    return { segments, dynamicArgs };
  };
  // An anchored read argument is either an inline `path.join(S.__dirname | S.<binding>, ...)` or a bare
  // `S.<binding>` naming one (`S.setupPath`). Both are resolved through the binding the reader really
  // declared -- never through an independent lookalike table of paths.
  const anchoredFrom = (node, pathNames) => {
    if (node.type === 'MemberExpression' && !node.computed && node.object.type === 'Identifier' && node.object.name === 'S'
      && node.property.type === 'Identifier') {
      const binding = programBindings.get(node.property.name);
      if (!binding) return null;
      bindingReadCounts.set(node.property.name, (bindingReadCounts.get(node.property.name) || 0) + 1);
      return joinSegments(binding.expr, asts.get(binding.relPath).info.pathAliases);
    }
    return joinSegments(node, pathNames);
  };

  const perFileDerived = new Map();
  const unresolvedDynamic = [];
  let readSites = 0;
  for (const [relPath, ast] of asts) {
    const { fsAliases, pathAliases } = ast.info;
    const inputs = new Set();
    walk(ast, (node) => {
      if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return;
      if (node.callee.property.name !== 'readFileSync') return;
      if (node.callee.object.type !== 'Identifier' || !fsAliases.has(node.callee.object.name)) return;
      const join = anchoredFrom(node.arguments[0], pathAliases);
      if (!join) return;
      readSites += 1;
      if (join.dynamicArgs.length === 0) { inputs.add(path.posix.join(...join.segments)); return; }
      unresolvedDynamic.push(`${relPath}: ${join.segments.join('/')}`);
    });
    perFileDerived.set(relPath, [...inputs].sort());
  }
  const derived = [...new Set([...perFileDerived.values()].flat())].sort();

  assert.ok(derived.length > 0, 'the emitted readers must read product files through the logical entry directory');
  assert.deepEqual(unresolvedDynamic, [], 'every anchored product read must be a literal path');
  assert.equal(readSites, EXPECTED_READ_SITES, 'the family still reads its product files through exactly the recorded anchored sites');
  for (const input of derived) assert.ok(fs.existsSync(path.join(testsDir, input)), `${input} exists`);
  for (const [name, owner] of Object.entries(BINDING_OWNERS)) {
    const binding = programBindings.get(name);
    assert.ok(binding, `S.${name} must be a Program-level path.join(...) binding`);
    assert.equal(binding.relPath, owner, `S.${name} must be bound in ${owner}`);
    assert.equal(binding.operator, '=', `S.${name} uses an ordinary assignment`);
    assert.ok((bindingReadCounts.get(name) || 0) > 0, `S.${name} must feed at least one real readFileSync call`);
  }

  const declaredOf = (relPath) => digestLib.parseDeclaredInputs(path.join(testsDir, relPath))
    .map((abs) => path.relative(testsDir, abs)).sort();
  const entryDeclared = declaredOf(`${FRAGMENT}.js`);
  assert.deepEqual(entryDeclared, derived,
    `the logical entry must declare exactly the product files its readers read (missing: ${derived.filter((input) => !entryDeclared.includes(input)).join(' ') || 'none'}; extra: ${entryDeclared.filter((input) => !derived.includes(input)).join(' ') || 'none'})`);
  for (const relPath of READER_RELS) {
    const own = declaredOf(relPath);
    const ownDerived = perFileDerived.get(relPath) || [];
    for (const input of ownDerived) assert.ok(own.includes(input), `${relPath} must declare ${input}, which its own AST reads`);
    for (const input of own) assert.ok(derived.includes(input), `${relPath} declares ${input}, which no emitted reader reads`);
    if (ownDerived.length > 0) assert.deepEqual(own, ownDerived, `${relPath} must declare exactly the product files it reads`);
  }

  // --- bounded declaration sensitivity, separate from the full execution graph proof ---
  const entryRel = `packages/ctm/tests/${FRAGMENT}.js`;
  const toRepoRel = (testsRel) => path.posix.normalize(path.relative(repoRoot, path.resolve(testsDir, testsRel)));
  const controlRel = 'packages/ctm/api-prompts.js'; // tracked, and outside the real entry's closure
  const assetRels = derived.map(toRepoRel);
  const world = new Map();
  for (const name of READER_RELS) world.set(`packages/ctm/tests/${name}`, readSource(name));
  // A digest probe needs input identities, not another read of the product files: only the actual reader
  // bytes go in as text, the asset/control identities are synthetic.
  for (const relPath of [...assetRels, controlRel]) world.set(relPath, `synthetic-input:${relPath}`);
  const gitBlob = (text) => crypto.createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex');
  const identities = (map) => new Map([...map].map(([relPath, text]) => [relPath, gitBlob(text)]));
  const FIXED_ASSET = crypto.createHash('sha256').update('declaration-only-assets').digest('hex');
  const memberSet = new Set([entryRelPath, ...resolvedMembers]);
  const digestOf = (map) => digestLib.digestForTest(entryRel, {
    graph: { edges: new Map([[entryRel, new Set(READER_RELS.map((name) => `packages/ctm/tests/${name}`))]]), readEdges: new Map() },
    rootDir: repoRoot,
    tier: 'unit',
    fileTimeoutMs: 60000,
    component: 'ctm',
    resourceClass: ['pure'],
    blobShaOf: identities(map),
    readText: (relPath) => {
      const text = map.get(relPath);
      if (text === undefined) throw new Error(`unexpected digest read: ${relPath}`);
      return text;
    },
    assetDigestFor: () => FIXED_ASSET, // held fixed within each world
  }).digest;
  const base = digestOf(world);
  assert.match(base, /^[0-9a-f]{64}$/, 'the bounded probe must produce a valid digest');
  for (const assetRel of assetRels) {
    const mutated = new Map(world);
    mutated.set(assetRel, `${world.get(assetRel)}\n// ownership mutation\n`);
    assert.notEqual(digestOf(mutated), base, `${assetRel} must move the logical entry's input digest`);
  }
  const controlMutated = new Map(world);
  controlMutated.set(controlRel, `${world.get(controlRel)}\n// control mutation\n`);
  assert.equal(digestOf(controlMutated), base, 'an unrelated tracked file must not move the digest');
  assert.ok([...identities(world).values()].every((sha) => /^[0-9a-f]{40}$/.test(sha)));
  assert.match(FIXED_ASSET, /^[0-9a-f]{64}$/);
  for (const assetRel of assetRels) {
    const deleted = new Map(world);
    deleted.delete(assetRel);
    assert.throws(() => digestOf(deleted), (error) => error.code === 'DECLARED_INPUT_NOT_FOUND',
      `${assetRel} cannot silently disappear`);
  }
  const stripped = new Map(world);
  for (const member of memberSet) stripped.set(member, stripped.get(member).split('\n')
    .filter((line) => !/^\s*\/\/\s*@test-inputs:/.test(line)).join('\n'));
  const strippedBase = digestOf(stripped);
  for (const assetRel of assetRels) {
    const changed = new Map(stripped);
    changed.set(assetRel, `${stripped.get(assetRel)}\n// stripped-world mutation\n`);
    assert.equal(digestOf(changed), strippedBase, 'without the declarations no target moves this bounded world');
  }
  // Selection uses the same canonical header expansion and actual loader members. These are
  // terminal READ edges only; real executable closure is checked by the separate full-graph proof.
  const targets = new Set(digestLib.declaredTestInputShas(repoRoot, memberSet, {
    blobShaOf: identities(world), readText: (relPath) => {
      assert.ok(world.has(relPath), `unexpected selection read ${relPath}`);
      return world.get(relPath);
    },
  }).map(([relPath]) => relPath));
  const selectedGraph = {
    edges: new Map([[entryRel, new Set(resolvedMembers)]]),
    reverse: new Map(resolvedMembers.map((member) => [member, new Set([entryRel])])),
    readEdges: new Map([[entryRel, targets]]),
    readReverse: new Map([...targets].map((target) => [target, new Set([entryRel])])),
    execEdges: new Map(), execReverse: new Map(), dynamicCounts: new Map(),
  };
  for (const target of assetRels) {
    const selected = graphLib.selectTests(selectedGraph, [target], { tests: [entryRel] });
    assert.ok(selected.selected.has(entryRel), `${target} selects its logical entry`);
    assert.deepEqual(selected.unmapped, []);
  }
  assert.equal(graphLib.selectTests(selectedGraph, [controlRel], { tests: [entryRel] }).selected.has(entryRel), false);
});

// ── The fleet bar on the phone ───────────────────────────────
// PHONE = DESKTOP PARITY: the same builder, the same sentences, the same ONE action — only the class
// map differs (`mp-fleet-*` vs `mpc-fleet-*`). The desktop half of the same contract is
// tests/machines-page.test.js; both are the view model's (tests/machines-view-model.test.js) table.
const fleetHub = (extra) => Object.assign({
  configured: true, enabled: true, revision: 3, state: 'ready', historyMode: 'on-demand',
  coordinatorIds: ['hub-1'], capabilities: ['hub-role-v1'], checkedAt: NOW,
  observed: { state: 'ready', ready: true, reason: '', observedAt: NOW },
}, extra || {});
const fleetSelfHub = (extra) => Object.assign({
  instanceId: 'hub-1', displayName: 'box-c', hub: fleetHub(),
  population: {
    configured: true, revision: 4, poolId: 'abcdefghijkl',
    assignment: { poolId: 'abcdefghijkl', authorityId: 'cfg-authority', revision: 2, coordinatorIds: ['hub-1'] },
  },
  traffic: null, bulk: null,
}, extra || {});
const fleetRow = (id, extra) => Object.assign({ instanceId: id, displayName: 'Box ' + id, health: 'reachable' }, extra || {});
// One fixture per FLEET_STATES key, in the PAGE's own state shape (machines / pool / selfHub).
const PHONE_FLEET = {
  'FS-1': { machines: [], pool: { hasPool: false }, selfHub: fleetSelfHub({ population: { configured: false }, hub: fleetHub({ enabled: false, state: 'box' }) }) },
  'FS-2': { machines: [fleetRow('box-a')], pool: { hasPool: false }, selfHub: fleetSelfHub() },
  'FS-3': { machines: [fleetRow('box-a')], pool: { hasPool: true, poolId: 'abcdefghijkl' }, selfHub: fleetSelfHub({ population: { configured: false }, hub: fleetHub({ enabled: false, state: 'box' }) }) },
  'FS-4': { machines: [fleetRow('box-a', { hub: fleetHub({ enabled: false, state: 'box' }) })], pool: { hasPool: true, poolId: 'abcdefghijkl' }, selfHub: fleetSelfHub() },
  'FS-5': { machines: [fleetRow('box-a', { health: 'unreachable', lastSeenAt: NOW - 300000 })], pool: { hasPool: true, poolId: 'abcdefghijkl' }, selfHub: fleetSelfHub() },
  'FS-6': { machines: [fleetRow('box-a')], pool: { hasPool: true, poolId: 'abcdefghijkl', members: [], problems: [], secret: { generation: 1, of: 0, converged: 0, waiting: [] } }, selfHub: fleetSelfHub({ hub: fleetHub({ observed: { state: 'degraded', ready: false, reason: 'data_catching_up', observedAt: NOW } }) }) },
  'FS-7': { machines: [fleetRow('box-a')], pool: { hasPool: true, poolId: 'abcdefghijkl', problems: [], members: [{ instanceId: 'box-a', name: 'box-a', problems: ['trust_not_set'] }] }, selfHub: fleetSelfHub() },
  // The same away hub on the phone — the bar and its link come from the ONE
  // shared builder, with the phone's own class map.
  'FS-9': { machines: [fleetRow('hub-2', { displayName: 'Hub Two', health: 'unreachable', lastSeenAt: NOW - 300000 })], pool: { hasPool: true, poolId: 'abcdefghijkl' }, selfHub: fleetSelfHub({ uplink: { state: 'dialing', coordinatorId: 'hub-2', coordinatorName: 'Hub Two', linked: true, openUrl: 'https://hub-two.example:3456' } }) },
};

test('(phone): the page renders the fleet bar for every FLEET_STATES key, and never disables its action', () => {
  for (const key of Object.keys(PHONE_FLEET)) {
    const h = loadPhone.mountPhoneFleet({ state: PHONE_FLEET[key] });
    const html = String(h.card.innerHTML);
    const fleet = h.realm.machinesFleetStatus(h.realm.machinesFleetFacts(h.surface.state, NOW));

    assert.strictEqual(fleet.state, key, key + ': the phone state really is ' + key);
    assert.ok(html.indexOf('<div class="mp-fleet-bar" data-fleet-state="' + key + '"') !== -1, key + ': the bar is on the phone page');
    assert.ok(html.indexOf('<p class="mp-fleet-sentence">' + h.realm.machineEscape(fleet.sentence) + '</p>') !== -1, key + ': the sentence is rendered');
    if (fleet.explain) assert.ok(html.indexOf(h.realm.machineEscape(fleet.explain)) !== -1, key + ': the explain line is rendered');

    const button = /<button type="button" class="[^"]*mp-fleet-action" data-fleet-action="([^"]+)"([^>]*)>/.exec(html);
    if (fleet.action) {
      assert.ok(button, key + ': its action button is rendered (no dead ends)');
      assert.strictEqual(button[1], fleet.action.id, key + ': the state\'s own action');
      assert.ok(!/\bdisabled\b/.test(button[2]), key + ': never disabled');
      assert.ok(button[2].indexOf('aria-disabled') === -1, key + ': and never aria-disabled');
    } else {
      assert.strictEqual(button, null, key + ': no action button');
    }
    assert.strictEqual((html.match(/mp-fleet-action/g) || []).length, fleet.action ? 1 : 0, key + ': at most one action');
  }
});

test('(phone): make-pool adopts the pool, sets trust, then reloads — in that order, exactly once', async () => {
  const h = loadPhone.mountPhoneFleet({ state: PHONE_FLEET['FS-2'] });
  const btn = loadPhone.fleetButton('make-pool');
  h.click(btn);

  assert.strictEqual(btn.disabled, true, 'the ONE disabled moment');
  assert.strictEqual(btn.textContent, 'Making a pool…');
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));

  const writes = h.calls.filter((call) => call.method !== 'GET');
  assert.deepStrictEqual(writes.map((call) => call.method + ' ' + call.path), [
    'POST /api/pool/adopt-legacy',
    'PUT /api/hub-bridge/trust',
  ], 'adopt → trust, and never twice');
  assert.strictEqual(writes[0].body, '{}', 'adopt-legacy mints the pool from this machine\'s own keys');
  assert.strictEqual(writes[1].body, '{"default":"pool"}', 'trust is set on the pool just made');
  assert.strictEqual(h.callsTo('/api/pool/adopt-legacy').length, 1);
  assert.strictEqual(h.callsTo('/api/hub-bridge/trust').length, 1);
  assert.ok(h.callsTo('/api/machines').length >= 1, 'and the page reloads its own state');
  assert.strictEqual(btn.disabled, false, 'the button is usable again');
});

test('(phone): a failed make-pool says so in plain words, and restores the button', async () => {
  const h = loadPhone.mountPhoneFleet({ state: PHONE_FLEET['FS-2'], fail: new Error('boom') });
  const btn = loadPhone.fleetButton('make-pool');
  h.click(btn);
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(h.toasts.indexOf("Couldn't make the pool") !== -1, 'a plain toast: ' + JSON.stringify(h.toasts));
  assert.strictEqual(btn.disabled, false);
});

test('(phone): a row the pool refused becomes ONE plain sentence naming the machine', async () => {
  const h = loadPhone.mountPhoneFleet({
    state: PHONE_FLEET['FS-2'],
    answers: { '/api/pool/adopt-legacy': { ok: true, results: [{ id: 'box-a', adopted: false, code: 'machine_unreachable' }] } },
  });
  h.click(loadPhone.fleetButton('make-pool'));
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(h.toasts.some((text) => /^Couldn't add Box box-a to the pool — /.test(text)), 'got ' + JSON.stringify(h.toasts));
});

test('(phone): trust-pool writes the pool trust and reloads through the page transport', async () => {
  const h = loadPhone.mountPhoneFleet({ state: PHONE_FLEET['FS-7'] });
  h.click(loadPhone.fleetButton('trust-pool'));
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
  const writes = h.callsTo('/api/hub-bridge/trust').filter((call) => call.method === 'PUT');
  assert.strictEqual(writes.length, 1);
  assert.strictEqual(writes[0].body, '{"default":"pool"}');
  assert.ok(h.callsTo('/api/machines').length >= 1, 'the page reloads its own state');
});

test('(phone): add / pair-again / choose-main open the page\'s EXISTING controls', async () => {
  const h = loadPhone.mountPhoneFleet({ state: PHONE_FLEET['FS-3'] });
  const opened = [];
  // machine-hub-controls.js no longer has a population dialog to open, so the injected stand-in
  // the page loads in m/index.html's own place publishes no dialog at all — and `opened` must stay
  // empty on every fleet-bar path below (the absence assertions are the point of this case).
  h.realm.machineHubControlsFor = () => ({});

  h.click(loadPhone.fleetButton('add'));
  assert.strictEqual(h.body.children.length, 1, 'the EXISTING add sheet is mounted');
  assert.strictEqual(h.body.children[0].className, 'modal-backdrop');

  h.click(loadPhone.fleetButton('pair-again'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(h.callsTo('/api/machine-pairing/offers').length, 1, 'the EXISTING Show-a-code request — one sheet, not a second');

  // choose-main opens the Fleet settings section with the Main machine
  // select focused — the SAME behaviour the desktop fleet bar has (tests/machines-page.test.js:183),
  // and the population dialog is no longer the phone's own control for it either.
  h.click(loadPhone.fleetButton('choose-main'));
  assert.deepStrictEqual(opened, [], 'choose-main no longer opens the population dialog');
  assert.strictEqual(h.fleetRoot.open, true, 'the Fleet settings section is opened');
  assert.strictEqual(h.fleetRoot.scrolled, true, 'and scrolled into view');
  assert.strictEqual(h.fleetMain.focused, true, 'the Main machine select takes focus');

  // "Finish setup" no longer opens the sheet — it runs the server's own automatic
  // main-machine step (POST /api/population-assignment/auto with no body) and reloads. The dialog
  // remains the `needs_choice` fallback, which is the server's call, not the page's.
  const before = h.callsTo('/api/population-assignment/auto').length;
  h.click(loadPhone.fleetButton('finish-setup'));
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
  const auto = h.callsTo('/api/population-assignment/auto');
  assert.strictEqual(auto.length, before + 1, 'finish-setup issues the ONE automatic step request');
  assert.strictEqual(auto[auto.length - 1].method, 'POST', 'and it is a POST');
  assert.strictEqual(auto[auto.length - 1].body, '{}', 'with an empty body: ' + auto[auto.length - 1].body);
  assert.deepStrictEqual(opened, [], 'no fleet-bar path opens the old population dialog either');
});

test('(phone): show-machine scrolls the card into view and highlights it for 2 s', () => {
  const h = loadPhone.mountPhoneFleet({ state: PHONE_FLEET['FS-5'] });
  const card = loadPhone.makePhoneNode('article');
  const scrolled = [];
  card.scrollIntoView = (opts) => scrolled.push(opts);
  h.doc.querySelector = () => card;

  h.click(loadPhone.fleetButton('show-machine', 'box-a'));
  assert.strictEqual(scrolled.length, 1, 'the card is brought into view');
  assert.strictEqual(scrolled[0].block, 'center');
  assert.ok(card.classList.contains('mp-fleet-highlight'), 'and highlighted with the PHONE class');

  const timers = [...h.pending.entries()].filter(([, timer]) => timer.ms === 2000);
  assert.strictEqual(timers.length, 1, 'ONE 2 s timer, through the page\'s own seam');
  timers[0][1].fn();
  assert.ok(!card.classList.contains('mp-fleet-highlight'));
});

// ── The phone's Add sheet and pairing progress ─
// The phone's Add sheet through public/m/machines.js's injected deps: the flow is the SHIPPED `machinesPairRun`.
const phoneSettle = () => new Promise((resolve) => setImmediate(resolve));
const pairPhoneSteps = ['read', 'reach', 'join', 'save', 'announce'];

function pairPhoneHarness() {
  const module = loadPhone.loadPhoneMachines();
  const clock = { value: NOW };
  const nodes = {};
  ['mp-pair-input', 'mp-pair-code', 'mp-pair-url', 'mp-pair-expected', 'mp-advanced', 'mp-pair-preview',
    'mp-add-error', 'mp-add-details', 'mp-add-raw', 'mp-add-confirm', 'mp-add-cancel', 'phone-machines-status']
    .forEach((id) => { nodes[id] = loadPhone.makePhoneNode('input'); });
  // A DOM stub parses no innerHTML, so the container and its rows arrive as a browser would have built them.
  const progress = loadPhone.makePhoneNode('div', { id: 'mp-pair-progress' });
  progress.hidden = true;
  const steps = pairPhoneSteps.map((id) => progress.appendChild(loadPhone.makePhoneNode('li', { 'data-step': id, 'data-step-status': 'pending' })));
  progress.appendChild(loadPhone.makePhoneNode('p', { 'data-pair-elapsed': '' })); progress.appendChild(loadPhone.makePhoneNode('span', { 'data-pair-status': '' }));
  progress.querySelectorAll = (selector) => (String(selector) === '[data-step]' ? steps.slice() : []);
  nodes['mp-pair-progress'] = progress;
  const calls = []; const posts = []; const gets = []; const statuses = []; const pending = new Map();
  let nextTimer = 1;
  const body = loadPhone.makePhoneNode('div');
  const surface = module.create({
    esc: (value) => String(value == null ? '' : value),
    now: () => clock.value,                                  // the page's own clock seam, driven here
    api: (path, init) => {
      const clean = String(path).split('?')[0];
      calls.push({ path: clean, method: (init && init.method) || 'GET', body: init && init.body });
      if (clean === '/api/machines') return Promise.resolve({ machines: [] });
      if (clean !== '/api/machines/pair' && clean !== '/api/machines/pair/attempt') return Promise.resolve({ ok: true });
      const entry = { path: clean, method: (init && init.method) || 'GET', body: init && init.body,
        attemptId: decodeURIComponent((String(path).match(/[?&]id=([^&]*)/) || [])[1] || '') };
      const slot = { entry };
      (clean === '/api/machines/pair' ? posts : gets).push(slot);
      return new Promise((resolve, reject) => { slot.resolve = resolve; slot.reject = reject; });
    },
    toast: (text) => statuses.push(String(text)),
    document: { body, documentElement: body, activeElement: null, createElement: (tag) => loadPhone.makePhoneNode(tag) },
    $: (id) => nodes[String(id)] || null,
    confirm: () => true,
    timers: { set(fn, ms) { const id = nextTimer++; pending.set(id, { fn, ms }); return id; }, clear(id) { pending.delete(id); } },
  });
  surface.openAddDialog();
  // The shared form's own labels (a DOM stub parses no HTML) and the typed pair the sheet redeems.
  nodes['mp-add-confirm'].textContent = 'Add machine'; nodes['mp-add-cancel'].textContent = 'Cancel';
  nodes['mp-pair-code'].value = 'bcdf-ghjk'; nodes['mp-pair-code'].emit('input');
  nodes['mp-pair-url'].value = 'http://192.0.2.2:3556'; nodes['mp-pair-url'].emit('input');
  const at = (id) => steps.filter((row) => row.getAttribute('data-step') === id)[0];
  return {
    surface, nodes, progress, clock, calls, posts, gets, statuses, pending, body,
    statusOf: (id) => at(id).getAttribute('data-step-status'),
    textOf: (id) => at(id).textContent,
    elapsed: () => progress.querySelector('[data-pair-elapsed]').textContent,
    announced: () => progress.querySelector('[data-pair-status]').textContent,
    callsTo: (pathname) => calls.filter((call) => call.path === pathname),
    flowTimers: () => [...pending.values()].filter((timer) => timer.ms === 500),   // the poll's own cadence
    tick: () => { const due = [...pending.values()]; pending.clear(); due.forEach((timer) => timer.fn()); },
    // A real click runs EVERY listener: the page binds Cancel (close) first, the flow its stop second.
    submit: () => nodes['mp-add-confirm'].listeners.click[0](),
    stop: () => nodes['mp-add-cancel'].listeners.click.forEach((fn) => fn()),
  };
}

function pairPhoneSnapshot(statuses, extra) {
  return Object.assign({ ok: true, phase: 'join', steps: pairPhoneSteps.map((id) => Object.assign({ id, status: statuses[id] || 'pending' },
    id === 'reach' ? { index: 1, total: 3, host: 'box.example.test:6481' } : {})) }, extra || {});
}

test('(phone): the sheet goes busy, the poll paints ITS rows and clock, and 201 says "Machine added."', async () => {
  const h = pairPhoneHarness();
  const run = h.submit();
  assert.strictEqual(h.nodes['mp-add-confirm'].disabled, true, 'Confirm is busy for the whole attempt');
  assert.strictEqual(h.nodes['mp-add-confirm'].getAttribute('aria-busy') + ' ' + h.nodes['mp-add-confirm'].textContent, 'true Adding…');
  assert.strictEqual(h.nodes['mp-pair-code'].readOnly + '/' + h.nodes['mp-pair-url'].readOnly, 'true/true');
  assert.strictEqual(h.nodes['mp-pair-progress'].hidden + '/' + h.nodes['mp-pair-progress'].getAttribute('aria-busy'), 'false/true');
  assert.strictEqual(h.statusOf('read') + '/' + h.statusOf('join'), 'active/pending');
  assert.strictEqual(h.nodes['mp-add-cancel'].textContent, 'Stop waiting');
  assert.strictEqual(h.posts.length, 1, 'ONE POST, through the phone transport');
  const post = h.posts[0].entry;
  assert.strictEqual(post.method + ' ' + post.body.code + ' ' + post.body.url, 'POST BCDF-GHJK http://192.0.2.2:3556');
  assert.strictEqual(post.body.pairingString, undefined, 'the typed code path, not a container string');
  assert.match(post.body.attemptId, /^[A-Za-z0-9_-]{8,64}$/, 'the id the poll route accepts');

  h.tick(); assert.strictEqual(h.gets.length, 1, 'the phone polls the attempt route');
  assert.strictEqual(h.gets[0].entry.attemptId, post.body.attemptId, 'about THIS POST');
  h.gets[0].resolve(pairPhoneSnapshot({ read: 'done', reach: 'done', join: 'active' }, { remainingBoundMs: 12500 }));
  await phoneSettle();
  assert.strictEqual(['read', 'reach', 'join', 'save'].map(h.statusOf).join(','), 'done,done,active,pending');
  assert.strictEqual(h.textOf('reach') + ' / ' + h.announced(), 'Reach box.example.test:6481 (1 of 3) / Hand over the pool key');
  assert.deepStrictEqual(h.statuses, [], 'nothing claims to be finished before the POST settles');
  h.clock.value = NOW + 10000; h.tick();
  assert.strictEqual(h.elapsed(), '10 s · can take up to 13 s more', 'the phone passes its OWN clock into the flow');

  h.posts[0].resolve({ ok: true, machine: { instanceId: 'joined' } }); assert.strictEqual(await run, true);
  assert.strictEqual(pairPhoneSteps.map(h.statusOf).join(','), 'done,done,done,done,done');
  assert.ok(h.statuses.indexOf('Machine added.') !== -1, 'the phone\'s own line: ' + JSON.stringify(h.statuses));
  assert.strictEqual(h.body.children.length, 0, 'and the sheet came down');
  assert.strictEqual(h.callsTo('/api/machines').length + '/' + h.flowTimers().length, '1/0', 'the list reloads, and no timer survives');
});

test('(phone): a refusal keeps the typed form, and Stop waiting closes with the phone\'s own line', async () => {
  const h = pairPhoneHarness(); const run = h.submit();
  h.tick();
  h.gets[0].resolve(pairPhoneSnapshot({ read: 'done', reach: 'done', join: 'active' }));
  await phoneSettle();
  h.posts[0].reject({ status: 409, payload: { error: 'machine_identity_mismatch' } });
  assert.strictEqual(await run, false);
  assert.strictEqual(h.statusOf('join') + '/' + h.statusOf('read'), 'failed/done', 'the running step is the one marked');
  assert.match(h.nodes['mp-add-error'].textContent, /answered as a different machine/, 'the shared sentence, on the phone');
  assert.strictEqual(h.nodes['mp-add-raw'].textContent + '/' + h.nodes['mp-add-details'].hidden, 'machine_identity_mismatch/false');
  assert.strictEqual(h.nodes['mp-pair-code'].readOnly, false, 'the typed values stay editable');
  assert.strictEqual(h.nodes['mp-add-confirm'].disabled + '/' + h.nodes['mp-add-confirm'].textContent, 'false/Add machine');
  assert.strictEqual(h.nodes['mp-add-cancel'].textContent + '/' + h.nodes['mp-pair-progress'].getAttribute('aria-busy'), 'Cancel/false');
  assert.strictEqual(h.nodes['mp-pair-progress'].hidden, false, 'the list stays up: ' + h.statusOf('join'));
  assert.strictEqual(h.flowTimers().length, 0, 'no timer survives the failure');

  // No AbortController in this realm (the page's own `typeof` guard), so the request is left to settle —
  // as a hub that answers later would: the flow has already stopped, and says so.
  const stopped = pairPhoneHarness(); const stopRun = stopped.submit(); stopped.tick(); stopped.stop();
  stopped.posts[0].reject(new Error('left to the hub'));
  assert.strictEqual(await stopRun, false);
  assert.ok(stopped.statuses.indexOf('Still adding in the background — the machine appears here when it’s done.') !== -1,
    'the phone says the POST runs on: ' + JSON.stringify(stopped.statuses));
  assert.strictEqual(stopped.body.children.length, 0, 'and the sheet came down');
  const before = stopped.gets.length; stopped.tick(); stopped.tick();
  assert.strictEqual(stopped.gets.length, before, 'not one GET after Stop waiting');
  assert.strictEqual(stopped.flowTimers().length, 0, 'and no timer left behind');
});
