'use strict';
// tests/access-methods-phone-parity.test.js — phone/desktop Access methods parity.
//
// The phone renders the SAME "Access methods" group the desktop does. The group is built once by the
// SHARED view (public/js/access-methods-view.js) and reaches each surface through the shared card
// builder's `opts.accessMethodsHtml` seam; public/m/machines.js creates the ONE mount
// (public/js/access-methods-mount.js) and feeds `htmlFor(id, isSelf)` from both card builders.
//
// These specs drive the SHIPPED phone surface: the real view + controller + mount in public/m/index.html's
// load order, with the page's own `api` seam stubbed (the only thing a vm realm cannot supply). They pin:
//   The phone card carries the same method rows (labels, chips, mode choice) as the desktop's
//           own shared builder, from ONE fixture descriptor.
//   The group fixes no width over 390 px and every switch/button is >= 44 px (CSS text).
//   The group leads with the two-mode choice, the per-method rows sit under a CLOSED "Advanced",
//           and a notice is present with its dismiss control.
//   The phone shell's copy scan still holds for the two files this task edited (no "Mac" literal).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { stripComments } = require('../../../tools/lib/lint-mask');
const view = require('../public/js/access-methods-view.js');

const ROOT = path.join(__dirname, '..');
const NOW = 1750000000000;
const SELF_ID = 'self-1';

// public/m/index.html's order for every module the Machines card renders from, plus the three modules it now
// loads right after machine-access-shared.js. None of them reads a DOM at load time.
const PHONE_FILES = [
  'public/js/machine-pool-hub-bridge.js',
  'public/js/machine-pool-shared.js',
  'public/js/machines-view-model.js',
  'public/js/machines-switch-view.js',
  'public/js/machines-card-html.js',
  'public/js/fleet-settings-view.js',
  'public/js/machine-access-shared.js',
  'public/js/machine-phone-origin.js',
  'public/js/machine-join-pool.js',
  'public/js/machine-hub-presenter.js',
  'public/js/machine-hub-switch-words.js',
  'public/js/access-methods-view.js',
  'public/js/access-methods-controller.js',
  'public/js/access-methods-mount.js',
  'public/m/machines.js',
];
const SOURCES = PHONE_FILES.map((rel) => [rel, fs.readFileSync(path.join(ROOT, rel), 'utf8')]);

/** The shipped files in one classic-script realm. `overrides` land on the realm global AFTER the load. */
function loadRealm(overrides) {
  const sandbox = { console };
  vm.createContext(sandbox);
  for (const [rel, source] of SOURCES) vm.runInContext(source, sandbox, { filename: rel });
  Object.assign(sandbox, overrides || {});
  return sandbox;
}

/** Wrap the real mount's `create` so a spec can see exactly what machines.js handed it. */
function observeMount(realm, mounts) {
  const real = realm.AccessMethodsMount;
  assert.ok(real && typeof real.create === 'function', 'public/js/access-methods-mount.js must publish AccessMethodsMount');
  const created = [];
  realm.AccessMethodsMount = {
    GROUP_OPEN: real.GROUP_OPEN,
    create: function (deps) {
      created.push(deps);
      const mount = real.create(deps);
      if (mounts) mounts.push(mount);
      return mount;
    },
  };
  return created;
}

// ── a DOM-less page root, only as much as the mount's delegated dispatch walks ───────────────────
/** `<control>` -> row -> `<article data-machine-id=…>` -> root, exactly the shape render() builds. */
function chain(root, machineId, attrs) {
  const node = (a) => ({ attributes: Object.assign({}, a || {}), parentNode: null,
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; } });
  const card = node(machineId ? { 'data-machine-id': machineId } : {});
  const row = node({});
  const control = node(attrs);
  control.parentNode = row;
  row.parentNode = card;
  card.parentNode = root;
  return control;
}
function makeRoot() { return { listeners: {}, addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); } }; }
function dispatch(root, type, target) { (root.listeners[type] || []).forEach((fn) => fn({ type: type, target: target })); }

function phoneDeps(over) {
  return Object.assign({
    $: () => null,
    esc: (value) => String(value == null ? '' : value),
    api: () => new Promise(() => {}),   // never resolves: a spec that wants a load injects its own api
    now: () => NOW,
    toast: () => {},
  }, over || {});
}

/** The state the page's own `load()` would have written, so a card paints without a live hub. */
function readyState() {
  return {
    loaded: true, loading: false, error: '',
    machines: [{ instanceId: 'box-1', displayName: 'Box One', health: 'reachable', peerCredential: 'pool' }],
    histories: {}, pool: null, selfHub: null,
    selfInstanceId: SELF_ID, selfSettings: { displayName: 'This computer' }, self: null,
    accessStatus: null, accessPending: [],
  };
}

/** Drain the vm realm's microtasks (the mount schedules its first load on one). */
async function flush() {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

// ── ONE fixture descriptor ────────────────────────────────────────────────────────────────
const LABELS = {
  outbound_only: 'Outbound-only', pool_links: 'Pool links', tailnet_bind: 'Tailnet address',
  lan_listener: 'Local network', mdns: 'Announce on local network', relay: 'Relay', dev_tunnel: 'Dev tunnel',
};
function row(id, over) {
  return Object.assign({
    id: id, label: LABELS[id] || id, kind: id === 'pool_links' || id === 'outbound_only' ? 'info' : 'switch',
    state: 'off', reason: null, blockedBy: null, changeable: true,
    exposes: { audience: 'nobody', sentence: 'Exposes sentence for ' + id + '.' },
    apply: 'live', pendingRestart: false, source: { kind: 'env', where: 'served .env (' + id + ')' },
    detail: null, lastChange: null,
  }, over || {});
}
/** One mixed box: mode lan, one row pending a restart (so the restart notice renders) — the same descriptor both surfaces get. */
function descriptor() {
  return {
    schema: 1, instanceId: 'box-1', checkedAt: NOW, outboundOnly: false,
    mode: { stored: 'lan', applied: 'lan', pending: false, restartRequired: false },
    modeOptions: [
      { id: 'lan', label: 'On my home network (LAN): connect both ways', exposes: 'Both directions.', current: true },
      { id: 'away', label: 'Away from home: outbound only (no tunnel)', exposes: 'No door.', current: false },
    ],
    offHomeLan: { signal: null, checkedAt: NOW },
    methods: [
      row('outbound_only', { state: 'off' }), row('pool_links', { state: 'on' }),
      row('tailnet_bind', { state: 'on', apply: 'restart', pendingRestart: true }),
      row('lan_listener', { state: 'on' }), row('mdns', { state: 'on' }),
      row('relay', { state: 'off' }), row('dev_tunnel', { state: 'unknown' }),
    ],
    changes: [],
  };
}

// ── reading rendered HTML back ───────────────────────────────────────────────────────────────────
/** The mode options, in render order: id, whether it is the current one, and its label. */
function modeOptionsOf(html) {
  const out = [];
  const re = /<div class="access-methods-mode-option" data-mode="([^"]*)" data-current="(true|false)">[\s\S]*?<span class="access-methods-mode-label">([^<]*)<\/span>/g;
  let m;
  while ((m = re.exec(String(html))) !== null) out.push({ id: m[1], current: m[2] === 'true', label: m[3] });
  return out;
}
/** The per-method rows, in render order: id, state, label, chip text, apply tag. */
function methodRowsOf(html) {
  const out = [];
  const re = /<div class="access-methods-row" data-access-method="([^"]*)" data-access-state="([^"]*)">[\s\S]*?<span class="access-methods-label">([^<]*)<\/span><span class="access-methods-chip" data-chip-state="([^"]*)">([^<]*)<\/span><span class="access-methods-apply" data-apply="([^"]*)">([^<]*)<\/span>/g;
  let m;
  while ((m = re.exec(String(html))) !== null) {
    out.push({ id: m[1], state: m[2], label: m[3], chipState: m[4], chip: m[5], apply: m[6], applyTag: m[7] });
  }
  return out;
}
/** The bytes of ONE card, by its machine id. */
function cardOf(html, id) {
  const m = new RegExp('<article class="[^"]*" data-machine-id="' + id + '"[\\s\\S]*?</article>').exec(String(html));
  return m ? m[0] : '';
}

// ── The phone renders the desktop's own rows, from ONE descriptor ─────────────────────────
test('the phone card carries the same method rows and mode choice as the desktop, from one descriptor', async () => {
  const calls = [];
  const api = (p, init) => { calls.push(String(p)); return Promise.resolve(descriptor()); };
  const realm = loadRealm();
  const created = observeMount(realm);
  const surface = realm.CtmPhoneMachines.create(phoneDeps({ api: api }));
  Object.assign(surface.state, readyState());

  // The phone wired the group into BOTH cards and created the mount exactly ONCE, with its own rerender
  // and the page's transport in the {ok,status,data} shape the controller's module form needs.
  assert.strictEqual(created.length, 1, 'the mount is created once per page');
  assert.strictEqual(created[0].view, realm.AccessMethodsView, 'the mount gets the shared view');
  assert.strictEqual(created[0].controller, realm.AccessMethodsController, 'the mount gets the shared controller');
  assert.strictEqual(typeof created[0].rerender, 'function', 'the phone supplies its own rerender');
  assert.strictEqual(typeof created[0].fetchJson, 'function', 'the phone supplies fetchJson (its own api seam)');

  // Before the async load resolves, no card can carry the group: the mount returns '' until loaded.
  assert.doesNotMatch(surface.bodyHtml(), /data-access-group="methods"/, 'nothing renders before the first load');
  await flush();
  const html = surface.bodyHtml();

  const phoneMember = cardOf(html, 'box-1');
  const phoneSelf = cardOf(html, SELF_ID);
  assert.match(phoneMember, /data-access-group="methods"/, 'the member card renders the methods group');
  assert.match(phoneSelf, /data-access-group="methods"/, 'the self card renders the methods group');
  assert.deepEqual([...calls].sort(), ['/api/access-methods', '/api/access-methods?machine=box-1'],
    'the self card asks with no ?machine=, the peer with ?machine=box-1');

  // The DESKTOP's own shared builder, over the same descriptor and the same group markup.
  const groupHtml = view.machinesCardAccessMethodsHtml(descriptor(), { machineId: 'box-1' });
  const desktop = realm.machinesCardAccessHtml(
    { instanceId: 'box-1', displayName: 'box-1' }, false, NOW, undefined, undefined, {},
    { permissionGroupTitle: 'Mac permissions', accessMethodsHtml: groupHtml },
  );
  assert.match(desktop, /data-access-group="methods"/, 'the desktop card renders the same group');

  // Same rows, same mode choice, entry for entry.
  assert.deepEqual(modeOptionsOf(phoneMember), modeOptionsOf(desktop), 'the mode choice is the same');
  assert.deepEqual(methodRowsOf(phoneMember), methodRowsOf(desktop), 'the method rows are the same');
  assert.deepEqual(modeOptionsOf(phoneMember), [
    { id: 'lan', current: true, label: 'On my home network (LAN): connect both ways' },
    { id: 'away', current: false, label: 'Away from home: outbound only (no tunnel)' },
  ], 'the two modes render in order, the current one marked');
  const rows = methodRowsOf(phoneMember);
  assert.strictEqual(rows.length, 7, 'every method row renders');
  assert.deepEqual(rows.map((r) => r.label), [
    'Outbound-only', 'Pool links', 'Tailnet address', 'Local network',
    'Announce on local network', 'Relay', 'Dev tunnel',
  ], 'the row labels, in order');
  assert.deepEqual(rows.map((r) => r.chip), ['Off', 'On', 'On', 'On', 'On', 'Off', 'Unknown'], 'the state chips, in order');
  assert.deepEqual(rows.filter((r) => r.applyTag === 'After restart').map((r) => r.id), ['tailnet_bind'],
    'the one restart-gated row is tagged');
  // The self card carries the SAME group (the phone feeds the same descriptor for This Mac).
  assert.deepEqual(methodRowsOf(phoneSelf), methodRowsOf(phoneMember), 'This Mac shows the same rows');
});

test('negative controls: no mount renders no group, and a diverging row fails the comparison', async () => {
  // Failure path of the call this task added: a realm with no mount renders no group and does not throw.
  const bare = loadRealm({ AccessMethodsMount: undefined });
  const bareSurface = bare.CtmPhoneMachines.create(phoneDeps());
  Object.assign(bareSurface.state, readyState());
  assert.doesNotMatch(cardOf(bareSurface.bodyHtml(), 'box-1'), /data-access-group="methods"/, 'no mount, no group');
  assert.doesNotMatch(bareSurface.bodyHtml(), /access-methods-row/, 'no mount, no method rows');

  // Non-vacuous: the comparison keys on the descriptor, so ONE changed label makes the surfaces disagree.
  const fixture = descriptor();
  const group = view.machinesCardAccessMethodsHtml(fixture, { machineId: 'box-1' });
  const mutated = group.replace('Announce on local network', 'Announce on local network (phone)');
  assert.notStrictEqual(mutated, group, 'the fixture mutation must land');
  const realm = loadRealm();
  const api = () => Promise.resolve({ ...fixture, methods: fixture.methods.map((r) => (r.id === 'mdns' ? { ...r, label: 'Announce on local network (phone)' } : r)) });
  const surface = realm.CtmPhoneMachines.create(phoneDeps({ api: api }));
  Object.assign(surface.state, readyState());
  surface.bodyHtml();
  await flush();
  assert.notDeepEqual(methodRowsOf(cardOf(surface.bodyHtml(), 'box-1')), methodRowsOf(group),
    'a diverging row must fail the parity comparison');
});

// ── The phone self card dispatches to the LOCAL controller (no ?machine=) ─────────────
// The phone must feed the mount the SELF card's own instance id, exactly as the desktop
// does (`machinesPageAccessMethodsHtml(id, true)`), so the mount records `domToKey[<self id>] = ''` and
// the delegated click resolves to the local controller. Passing '' instead keys the self card's controls
// to the instance id, which the page's own card never reads — the preview then rides `?machine=<self>`
// and nothing shows. This drives the SHIPPED phone surface + the real mount dispatch.
test('the phone self card clicks through to the local controller (no ?machine=)', async () => {
  const calls = [];
  const api = (p) => { calls.push(String(p)); return Promise.resolve(descriptor()); };
  const realm = loadRealm();
  const mounts = [];
  observeMount(realm, mounts);
  const surface = realm.CtmPhoneMachines.create(phoneDeps({ api }));
  Object.assign(surface.state, readyState());
  surface.bodyHtml();
  await flush();

  const mount = mounts[0];
  assert.ok(mount && typeof mount.bind === 'function', 'the phone created the shared mount');
  const root = makeRoot();
  mount.bind(root);
  const before = calls.length;
  // The self card's `<article>` carries the instance id; the mode control lives inside it.
  dispatch(root, 'click', chain(root, SELF_ID, { 'data-access-action': 'mode', 'data-mode': 'away' }));
  await flush();

  const sent = calls.slice(before);
  assert.deepEqual(sent, ['/api/access-methods/preview'],
    'the phone self card previews the LOCAL box, never ?machine=<its own instance id>');
});

// ── Mode first, per-method rows under a CLOSED Advanced, a dismissible notice present ─────
test('the group leads with the two-mode choice, Advanced ships closed, and a notice is dismissible', async () => {
  const realm = loadRealm();
  const surface = realm.CtmPhoneMachines.create(phoneDeps({ api: () => Promise.resolve(descriptor()) }));
  Object.assign(surface.state, readyState());
  surface.bodyHtml();
  await flush();
  const html = cardOf(surface.bodyHtml(), 'box-1');

  const modeAt = html.indexOf('data-access-mode');
  const advancedAt = html.indexOf('data-access-advanced');
  assert.ok(modeAt >= 0 && advancedAt > modeAt, 'the two-mode choice leads the per-method disclosure');
  assert.match(html, /<details class="access-methods-advanced" data-access-advanced>/, 'Advanced is a disclosure');
  assert.doesNotMatch(html.slice(advancedAt, advancedAt + 80), /<details class="access-methods-advanced"[^>]*\bopen\b/,
    'Advanced ships CLOSED');
  // The mode control IS the outbound-only switch — its row only points at the mode above.
  assert.match(html, /<span class="access-methods-follows">Follows the mode above<\/span>/);
  assert.match(html, /Switching needs a restart of CTM on this box/, 'the restart line is present');
  // The restart notice is present and carries its own dismiss control with a non-empty fingerprint.
  assert.match(html, /data-access-notice[^>]*data-kind="restart"/, 'the pending-restart notice renders');
  assert.match(html, /data-access-dismiss="restart:box-1:[^"]+"/, 'the notice names a dismissable fingerprint');
});

// ── 390 px rules, asserted on the group's CSS text ────────────────────────────────────────
test('the group fixes no width over 390 px and every switch/button is at least 44 px', () => {
  const css = view.ACCESS_METHODS_CSS;
  // Drop the `@media (...)` PRELUDES (a viewport condition, not a fixed element width), then scan the
  // declarations: no `width`/`min-width`/`max-width` may exceed the 390 px viewport.
  const declarations = css.replace(/@media[^{]*\{/g, '{');
  const widths = [...declarations.matchAll(/(?:^|[;{])\s*(?:min-|max-)?width\s*:\s*(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]));
  assert.ok(widths.length >= 1, 'the scan must actually see the group\'s width declarations');
  for (const width of widths) assert.ok(width <= 390, `fixed width ${width}px exceeds the 390px viewport`);

  assert.match(css, /\.access-methods-switch\{[^}]*min-height:44px/, 'the mode/toggle switch keeps its 44px floor');
  assert.match(css, /\.access-methods-dismiss,\.access-methods-undo,\.access-methods-apply,\.access-methods-cancel\{min-height:44px;\}/,
    'dismiss / undo / apply / cancel keep their 44px floor');

  // Every control the group emits is a `<button class="mpc-btn …">`, and the phone stylesheet already
  // floors every button at 44px — so the notice actions (which the view's own list does not name) hold too.
  const appCss = fs.readFileSync(path.join(ROOT, 'public/m/app.css'), 'utf8');
  assert.match(appCss, /(^|[}\s])button\s*\{[^}]*min-height:\s*44px/, 'the phone stylesheet sizes every button at >= 44px');
});

// ── render(): bind once per paint, css injected exactly once ─────────────────────────────────────
test('the phone binds the group once per card and injects its stylesheet exactly once', () => {
  const styles = [];
  const doc = fakeDoc(styles);
  const container = fakeEl('div');
  let card = null;
  container.querySelector = (sel) => (sel === '#phone-machines-card' ? card : null);
  container.appendChild = (node) => { container.children.push(node); if (node.id === 'phone-machines-card') card = node; return node; };

  const realm = loadRealm();
  const surface = realm.CtmPhoneMachines.create(phoneDeps({ document: doc, $: () => container }));
  Object.assign(surface.state, readyState());
  surface.render(container);
  const afterFirst = card.listeners.slice();
  assert.ok(afterFirst.some((l) => l.type === 'click'), 'the group binds a delegated click');
  assert.ok(afterFirst.some((l) => l.type === 'change'), 'the group binds a delegated change');
  surface.render(container);

  assert.strictEqual(styles.length, 1, 'the group stylesheet is injected once, however many paints happen');
  assert.ok(styles[0].includes('.access-methods-group'), 'the injected sheet is the group CSS');
  // A re-render reuses the same card, and both the page's bind and the mount's guard hold: no new listener.
  assert.strictEqual(card.listeners.length, afterFirst.length, 'a re-render on the same node never double-binds');
});

// ── The phone shell's copy scan still passes for the edited files ─────────────────────────
test('the two phone files this task edited carry no "Mac" literal in user-visible copy', () => {
  for (const rel of ['public/m/machines.js', 'public/m/index.html']) {
    const raw = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    // The repo's own scanner (tests/phone-box-filter.test.js): stripComments masks JS comments but
    // not an HTML comment, so index.html is masked first — mirrored here so the two can never drift.
    const masked = rel.endsWith('.html')
      ? raw.replace(/<!--[\s\S]*?-->/g, (block) => block.replace(/[^\n]/g, ' '))
      : stripComments(raw);
    masked.split('\n').forEach((line, index) => {
      assert.doesNotMatch(line, /\bMac\b/, `${rel}:${index + 1} must carry no "Mac" copy`);
    });
  }
});

// ── tiny fake DOM, only as much as render() touches ──────────────────────────────────────────────
function fakeDoc(styles) {
  return {
    createElement: (tag) => fakeEl(tag),
    head: { appendChild: (node) => { styles.push(node.textContent); } },
    documentElement: { appendChild: () => {} },
    activeElement: null,
  };
}
function fakeEl(tag) {
  return {
    tagName: String(tag).toUpperCase(), id: '', className: '', textContent: '', innerHTML: '', value: null,
    style: {}, attributes: Object.create(null), children: [], dataset: Object.create(null), listeners: [],
    parentNode: null,
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    setAttribute(k, v) { this.attributes[k] = v; if (k === 'id') this.id = v; },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; },
    addEventListener(type, fn) { this.listeners.push({ type: type, fn: fn }); },
    removeEventListener() {},
    querySelector() { return null; }, querySelectorAll() { return []; }, closest() { return null; },
  };
}
