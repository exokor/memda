// @test-inputs: ../public/m/ ../public/js/ ../server.js ../server/parts/ ../server/init/12.js
'use strict';
// The phone's box filter — the control exists only when the
// sessions span more than one machine, it narrows the list to one box, and the choice is remembered.
//
// public/m/box-filter.js owns the rule; app.js only mounts it (`globalThis.CTMBoxFilter.render(...)`
// under the home search input, `filterCards(...)` on the Status and Agents lists). The pure half —
// option list, predicate, selection fall-back, persistence — is exercised WITHOUT a DOM; the
// one delegated click listener is exercised through a classic-script realm with a fake host.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { stripComments } = require('../../../tools/lib/lint-mask');

const MODULE_PATH = path.join(__dirname, '..', 'public', 'm', 'box-filter.js');
const SOURCE = fs.readFileSync(MODULE_PATH, 'utf8');
// The box-identity helpers live in public/m/box-self.js, which index.html loads FIRST and
// box-filter.js re-exports as `CTMBoxFilter.*`. In a bare `vm` realm there is no `module`/`require`,
// so the realm has to be given the sibling the page gives it, in the page's own order.
const SELF_MODULE_PATH = path.join(__dirname, '..', 'public', 'm', 'box-self.js');
const SELF_SOURCE = fs.readFileSync(SELF_MODULE_PATH, 'utf8');
// The ONE owner-label ladder — public/m/index.html:554 loads it BEFORE /m/box-self.js.
const LABEL_MODULE_PATH = path.join(__dirname, '..', 'public', 'js', 'core', 'machine-owner-label.js');
const LABEL_SOURCE = fs.readFileSync(LABEL_MODULE_PATH, 'utf8');
const boxSelf = require('../public/m/box-self');
const boxFilter = require('../public/m/box-filter');
const APP_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'app.js'), 'utf8');
const INDEX_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'index.html'), 'utf8');
const SW_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'sw.js'), 'utf8');
const INIT12_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'server', 'init', '12.js'), 'utf8');

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function memoryStorage(initial) {
  const map = new Map(initial ? Object.entries(initial) : []);
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(String(key), String(value)); },
    removeItem: (key) => { map.delete(key); },
  };
}

const throwingStorage = {
  getItem() { throw new Error('denied'); },
  setItem() { throw new Error('quota'); },
  removeItem() { throw new Error('denied'); },
};

// node's own globalThis.localStorage: an object with no getItem at all.
const methodlessStorage = { length: 0 };

// The two card shapes the hub relays, field for field app.js's phoneMachineFacts: a LOCAL row (its
// machine field is '', the hub stamps machineSelf) and a box-owned row (machine = instance id).
const localCard = (id, name) => ({ id, meta: { machine: '', machineName: name, machineSelf: !!name } });
const remoteCard = (id, machine, name) => ({ id, meta: { machine, machineName: name, machineHealth: 'reachable' } });

/** The two modules as a page sees them: the classic scripts into a realm that only has `window`. */
function loadRealm(options = {}) {
  const sandbox = { console };
  sandbox.window = sandbox;
  if (options.localStorage !== undefined) sandbox.localStorage = options.localStorage;
  const context = vm.createContext(sandbox);
  vm.runInContext(LABEL_SOURCE, context, { filename: 'machine-owner-label.js' }); // index.html:554 loads it first
  vm.runInContext(SELF_SOURCE, context, { filename: 'box-self.js' }); // then the page loads this
  vm.runInContext(SOURCE, context, { filename: 'box-filter.js' });
  return { boxFilter: sandbox.CTMBoxFilter, boxSelf: sandbox.CTMBoxSelf, window: sandbox };
}

function loadAsClassicScript(options = {}) {
  return loadRealm(options).boxFilter;
}

/** A host element: records its listener, renders nothing itself (the module writes innerHTML). */
function fakeHost() {
  const listeners = [];
  return {
    innerHTML: null, hidden: null, listeners,
    addEventListener: (type, fn) => listeners.push({ type, fn }),
    querySelectorAll: () => [],
  };
}

function clickOn(chip) {
  return { target: { closest: (selector) => (selector === '[data-box-filter]' ? chip : null) } };
}

test('public/m/box-filter.js attaches window.CTMBoxFilter as a classic script', () => {
  assert.ok(fs.existsSync(MODULE_PATH), 'public/m/box-filter.js exists');
  // ONE realm: box-self.js and box-filter.js are loaded as the page loads them (in that order), so an
  // identity check compares functions inside the same context, not across two separately-created ones.
  const realm = loadRealm();
  const api = realm.boxFilter;
  assert.equal(typeof api, 'object', 'the script defines the page global');
  for (const name of ['optionList', 'shouldShow', 'resolveSelection', 'matches', 'filterCards', 'renderHtml', 'render', 'bind',
    'shortBoxLabel', 'mergeMachines', 'uncoveredBoxes', 'coverageNote', 'fleetCoverageLines', 'machineChipHtml',
    'foldMachines', 'emptyStateFor', 'emptyStateForStored']) {
    assert.equal(typeof api[name], 'function', `${name} is exported`);
  }
  // public/m/box-self.js is the ONE implementation of the box identity; box-filter re-exports
  // the helpers it uses as the SAME functions (not copies), so the chip, the picker and the More tab
  // cannot drift. `selfName` stays box-self's own (more.js reads it off CTMBoxSelf directly).
  assert.ok(fs.existsSync(SELF_MODULE_PATH), 'public/m/box-self.js exists');
  assert.equal(typeof realm.boxSelf, 'object', 'the realm gets CTMBoxSelf from the classic script');
  for (const name of ['selfLabel', 'machineFacts', 'machineLabel']) {
    assert.equal(typeof api[name], 'function', `${name} is re-exported`);
    assert.equal(api[name], realm.boxSelf[name], `${name} is the box-self.js function itself`);
  }
  for (const name of ['selfLabel', 'selfName', 'machineFacts', 'machineLabel', 'chipSelfName', 'labelLib']) {
    assert.equal(typeof boxSelf[name], 'function', `${name} is a helper on the box-self module`);
  }
  assert.equal(api.SELF_LABEL, realm.boxSelf.SELF_LABEL, 'the generic label is shared, not copied');
  assert.equal(boxSelf.SELF_LABEL, 'This computer');
  // The ONE ladder is the page's own copy of public/js/core/machine-owner-label.js.
  assert.equal(typeof boxSelf.labelLib(), 'object', 'Node resolves the label module relatively');
  assert.equal(realm.boxSelf.labelLib(), realm.window.CTMMachineLabel, 'the classic script reads the page global');
  assert.equal(boxSelf.UNNAMED, boxSelf.labelLib().UNNAMED, 'the last-resort name is shared, not copied');
  assert.equal(boxSelf.UNNAMED, 'Unnamed machine');
  assert.match(SELF_SOURCE, /root\.CTMBoxSelf = api/, 'the classic-script global is published');
  assert.match(SELF_SOURCE, /module\.exports = api/, 'and a Node test can require it directly');
});

test('ONE machine renders no filter markup at all (a dev instance, or a phone paired with one Mac)', () => {
  const oneBox = [localCard('a', 'Example Book'), localCard('b', 'Example Book')];
  assert.equal(boxFilter.optionList(oneBox).length, 1, 'this machine counts as ONE');
  assert.equal(boxFilter.shouldShow(oneBox), false);
  assert.equal(boxFilter.renderHtml(boxFilter.optionList(oneBox), null, esc), '', 'no markup');
  // ... and the mount stays empty and hidden, whatever the stored selection says.
  const host = fakeHost();
  // The self label is the `selfLabel` argument (app.js passes the snapshot's own name), never
  // a card's `machineName` — so the caller names it here instead of the cards doing it implicitly.
  const options = boxFilter.render(host, oneBox, esc, () => {}, undefined, { selfLabel: 'Example Book' });
  assert.deepEqual(options, [{ id: boxFilter.SELF_ID, label: 'Example Book', count: 2 }]);
  assert.equal(host.innerHTML, '');
  assert.equal(host.hidden, true, 'the host is hidden, so a stale chip can never show');
  assert.equal(host.listeners.length, 0, 'nothing to click, so no listener is installed');
  // No cards at all is the same answer, never a control with nothing to filter.
  assert.equal(boxFilter.renderHtml([], null, esc), '');
  assert.equal(boxFilter.shouldShow(null), false);
});

test('two or more machines list "All boxes" plus one option per machine that HAS sessions', () => {
  const cards = [
    localCard('l1', 'Example Book'), localCard('l2', 'Example Book'),
    remoteCard('r1', 'ctm-box-beta-3456', 'Box Beta'),
    remoteCard('r2', 'ctm-box-beta-3456', 'Box Beta'),
    remoteCard('r3', 'ctm-other-9999', ''), // no display name: the naming ladder falls back to the box's own host
  ];
  assert.equal(boxFilter.shouldShow(cards), true);
  const options = boxFilter.optionList(cards, [], { selfLabel: 'Example Book' }); // The self label is the argument
  assert.deepEqual(options, [
    { id: boxFilter.SELF_ID, label: 'Example Book', count: 2 },
    { id: 'ctm-box-beta-3456', label: 'Box Beta', count: 2 },
    { id: 'ctm-other-9999', label: 'other', count: 1 },
  ], 'this machine first, then the boxes by label; a nameless box reads its own host, never its id');
  // A nameless peer with a hostname-style id still gets a NAME, and the chip never draws an id.
  for (const option of options) assert.equal(boxSelf.labelLib().looksLikeMachineId(option.label), false, `${option.label} is a name`);

  const html = boxFilter.renderHtml(options, null, esc);
  assert.match(html, /All boxes/);
  assert.match(html, /aria-pressed="true"[^>]*>\s*<span[^>]*>All boxes/);
  assert.match(html, /data-box-filter="__self__"/);
  assert.match(html, /◈ Example Book/);
  assert.match(html, /data-box-filter="ctm-box-beta-3456"/);
  assert.match(html, /◈ Box Beta/);
  assert.match(html, /◈ other</, 'the nameless box shows its host, not its id');
  assert.doesNotMatch(html, /◈ ctm-/, 'no chip ever draws an instance id');
  // The count rides each chip, so the control answers "how many" before it is tapped.
  assert.match(html, /box-filter-chip-count">2</);
  assert.equal((html.match(/data-box-filter=/g) || []).length, 4, 'All boxes + 3 machines');
  // A box with no session in THIS list is never an option (the list is the truth).
  assert.doesNotMatch(html, /ctm-absent-0000/);
});

test('a local row without a stamped name still belongs to this machine', () => {
  const cards = [{ id: 'a', meta: { machine: '' } }, remoteCard('b', 'box-b', 'Box B')];
  assert.deepEqual(boxFilter.optionList(cards)[0], { id: boxFilter.SELF_ID, label: 'This computer', count: 1 });
  // A card that carries the machine fields at the top level (no `meta`) is read the same way.
  assert.equal(boxFilter.machineKey({ machine: 'box-c', machineName: 'C' }), 'box-c');
  assert.equal(boxFilter.machineKey({}), boxFilter.SELF_ID);
  assert.equal(boxFilter.machineKey(null), boxFilter.SELF_ID);
});

test('the predicate keeps one box, All restores every card, and a vanished box falls back to All', () => {
  const cards = [
    localCard('l1', 'Example Book'), remoteCard('r1', 'box-b', 'Box B'), remoteCard('r2', 'box-b', 'Box B'),
  ];
  assert.deepEqual(boxFilter.filterCards(cards, boxFilter.SELF_ID).map((c) => c.id), ['l1']);
  assert.deepEqual(boxFilter.filterCards(cards, 'box-b').map((c) => c.id), ['r1', 'r2']);
  assert.deepEqual(boxFilter.filterCards(cards, null).map((c) => c.id), ['l1', 'r1', 'r2'], 'All keeps every card');
  assert.equal(boxFilter.matches(cards[0], null), true);
  assert.equal(boxFilter.matches(cards[0], 'box-b'), false);
  assert.deepEqual(boxFilter.filterCards(null, null), [], 'never throws on a non-list');

  const storage = memoryStorage({ [boxFilter.STORAGE_KEY]: JSON.stringify('box-b') });
  // The remembered box, read and resolved against THIS list: the same call app.js makes.
  assert.deepEqual(boxFilter.filterCards(cards, boxFilter.resolveSelection(cards, boxFilter.readSelection(storage))).map((c) => c.id), ['r1', 'r2']);
  // The remembered box no longer owns a session here -> All, never an empty screen.
  const otherList = [localCard('l1', 'Example Book')];
  assert.equal(boxFilter.resolveSelection(otherList, 'box-b'), null);
  assert.deepEqual(boxFilter.filterCards(otherList, boxFilter.resolveSelection(otherList, 'box-b')).map((c) => c.id), ['l1']);
});

test('the selection round-trips through ONE storage key, and All clears it', () => {
  const storage = memoryStorage();
  assert.equal(boxFilter.readSelection(storage), null, 'nothing stored is All boxes');
  assert.equal(boxFilter.writeSelection('box-b', storage), true);
  assert.equal(storage.getItem(boxFilter.STORAGE_KEY), JSON.stringify('box-b'));
  assert.equal(boxFilter.readSelection(storage), 'box-b');
  assert.equal(boxFilter.writeSelection(boxFilter.SELF_ID, storage), true, "this machine's own box is storable");
  assert.equal(boxFilter.readSelection(storage), boxFilter.SELF_ID);
  assert.equal(boxFilter.writeSelection(null, storage), true);
  assert.equal(storage.getItem(boxFilter.STORAGE_KEY), null, 'All removes the key rather than storing a token');
  assert.equal(boxFilter.readSelection(storage), null);
  // A storage without removeItem (or without the whole API) is never fatal.
  assert.equal(boxFilter.writeSelection(null, methodlessStorage), false);
  assert.equal(boxFilter.readSelection(methodlessStorage), null, 'node\'s globalThis.localStorage has no getItem');
});

test('a corrupt value, an unreadable storage and a throwing storage all read as All boxes', () => {
  const cases = ['not json', '{"box":"b"}', '[1,2]', '""', '', '"unterminated'];
  for (const raw of cases) {
    const storage = memoryStorage({ [boxFilter.STORAGE_KEY]: raw });
    assert.equal(boxFilter.readSelection(storage), null, `${JSON.stringify(raw)} is no remembered box`);
  }
  assert.equal(boxFilter.readSelection(throwingStorage), null);
  assert.equal(boxFilter.readSelection(null), null);
  assert.equal(boxFilter.writeSelection('box-b', throwingStorage), false, 'a refused write is a false, never a throw');
});

test('every label is escaped through the caller\'s esc (a box name is server text)', () => {
  const cards = [
    localCard('l1', 'Mac'),
    remoteCard('r1', 'box-b', '"><script>alert(1)</script>'),
  ];
  const html = boxFilter.renderHtml(boxFilter.optionList(cards), null, esc);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  // The instance id is escaped too, and the All token is the module's own constant.
  const idHtml = boxFilter.renderHtml(boxFilter.optionList([localCard('l', 'M'), remoteCard('r', 'a"b', '')]), null, esc);
  assert.match(idHtml, /data-box-filter="a&quot;b"/);
  assert.equal(boxFilter.selectionFromToken(boxFilter.ALL_TOKEN), null);
  assert.equal(boxFilter.selectionFromToken('box-b'), 'box-b');
  assert.equal(boxFilter.selectionFromToken(''), null);
});

test('the chip row is mounted by app.js on the phone page, precached, and carries one delegated listener', () => {
  // The page's host, directly under the search input, and the module loaded before app.js.
  assert.match(INDEX_SOURCE, /<div id="home-box-filter" class="home-box-filter" hidden><\/div>/);
  assert.ok(INDEX_SOURCE.indexOf('/m/box-filter.js') > 0
    && INDEX_SOURCE.indexOf('/m/box-filter.js') < INDEX_SOURCE.indexOf('/m/app.js'), 'loaded before the app');
  assert.match(SW_SOURCE, /'\/m\/box-filter\.js\?v=__CTM_MOBILE_ASSET__',/, 'precached for an offline boot');
  assert.match(INIT12_SOURCE, /'packages\/ctm\/public\/m\/box-filter\.js',/, 'in the MOBILE asset epoch');
  // The box-identity module is on the same three lists, and the page loads it FIRST — the
  // re-export below only exists because index.html runs it before box-filter.js.
  assert.ok(INDEX_SOURCE.indexOf('src="/m/box-self.js') > 0
    && INDEX_SOURCE.indexOf('src="/m/box-self.js') < INDEX_SOURCE.indexOf('src="/m/box-filter.js'),
    'public/m/index.html loads box-self.js before box-filter.js');
  assert.match(SW_SOURCE, /'\/m\/box-self\.js\?v=__CTM_MOBILE_ASSET__',/, 'precached for an offline boot');
  assert.match(INIT12_SOURCE, /'packages\/ctm\/public\/m\/box-self\.js',/, 'in the MOBILE asset epoch');
  assert.match(APP_SOURCE, /CTMBoxFilter\?\.render\(\$\('home-box-filter'\)/, 'app.js mounts the control');
  assert.equal((APP_SOURCE.match(/CTMBoxFilter\.filterCards\(/g) || []).length, 2,
    'and filters through it on both the Status and the Agents list (app.js is line-frozen, so the wiring is line-neutral)');

  // The one delegated listener: a chip click remembers the box and repaints through the caller.
  const storage = memoryStorage();
  const api = loadAsClassicScript({ localStorage: storage });
  const host = fakeHost();
  const cards = [localCard('l1', 'Example Book'), remoteCard('r1', 'box-b', 'Box B')];
  const seen = [];
  api.render(host, cards, esc, (selection) => seen.push(['first', selection]));
  assert.equal(host.listeners.length, 1, 'ONE listener for the whole row');
  assert.equal(host.listeners[0].type, 'click');
  assert.equal(host.hidden, false, 'a two-box list shows the control');
  // A second render (the caller repainting) must not stack listeners, and the latest callback wins.
  api.render(host, cards, esc, (selection) => seen.push(['second', selection]));
  assert.equal(host.listeners.length, 1, 'render is idempotent per host');
  host.listeners[0].fn(clickOn({ dataset: { boxFilter: 'box-b' } }));
  assert.deepEqual(seen, [['second', 'box-b']], 'the click repaints through the latest callback');
  assert.equal(storage.getItem(api.STORAGE_KEY), JSON.stringify('box-b'), 'and remembers the box');
  host.listeners[0].fn(clickOn({ dataset: { boxFilter: api.ALL_TOKEN } }));
  assert.deepEqual(seen, [['second', 'box-b'], ['second', null]], 'All boxes is the null selection, not a box id');
  assert.equal(storage.getItem(api.STORAGE_KEY), null);
  // A click that is not a chip (or a node with no closest) is ignored.
  host.listeners[0].fn({ target: { closest: () => null } });
  host.listeners[0].fn({});
  assert.equal(seen.length, 2);
});

/* ================================================================================================
 * A registered box that owns NO card still gets a chip
 * ==============================================================================================
 * The `machines` list is the standup snapshot's enabled boxes (`{instanceId, displayName, health}`,
 * server/parts/19-mark-server.js). Without it the option list is byte-for-byte what it was before. */

// An unreachable row keeps its away chip only while it has been SEEN
// recently — `lastSeenAt` an hour ago is inside the 24 h window, so this box is still on offer.
const AWAY_BOX = { instanceId: 'ctm-box-gamma-3456', displayName: 'Box Gamma', health: 'unreachable', lastSeenAt: Date.now() - 60 * 60 * 1000 };

test('an enabled box with no sessions here renders a count-0 chip titled "<name> — away (<health>)"', () => {
  const cards = [localCard('l1', 'Example Book'), remoteCard('r1', 'ctm-box-beta-3456', 'Box Beta')];
  // Without the machines list: unchanged (the box is invisible, exactly as before).
  assert.deepEqual(boxFilter.optionList(cards).map((option) => option.id),
    [boxFilter.SELF_ID, 'ctm-box-beta-3456'], 'no machines ⇒ no away chip');

  const options = boxFilter.optionList(cards, [AWAY_BOX], { selfLabel: 'Example Book' });
  assert.deepEqual(options, [
    { id: boxFilter.SELF_ID, label: 'Example Book', count: 1 },
    { id: 'ctm-box-beta-3456', label: 'Box Beta', count: 1 },
    { id: 'ctm-box-gamma-3456', label: 'Box Gamma', count: 0, away: true, health: 'unreachable' },
  ], 'the away box is listed, after the boxes that have sessions');

  const html = boxFilter.renderHtml(options, null, esc);
  assert.match(html, /data-box-filter="ctm-box-gamma-3456"/, 'the away box is a real, tappable chip');
  assert.match(html, /box-filter-chip-away/, 'with the styling hook');
  assert.match(html, /title="Box Gamma — away \(unreachable\)"/, 'and the title says WHY it is empty');
  assert.match(html, /<span class="box-filter-chip-count">0<\/span>/, 'count 0, not hidden');
});

test('the away chip is selectable and its own box filter matches no card (an honest empty list)', () => {
  const cards = [localCard('l1', 'Example Book'), remoteCard('r1', 'ctm-box-beta-3456', 'Box Beta')];
  const machines = [AWAY_BOX];
  assert.equal(boxFilter.shouldShow(cards, machines), true, 'three boxes on offer ⇒ the control exists');
  assert.equal(boxFilter.resolveSelection(cards, AWAY_BOX.instanceId, machines), AWAY_BOX.instanceId,
    'the remembered away box survives while it is still on offer');
  assert.deepEqual(boxFilter.filterCards(cards, AWAY_BOX.instanceId, machines), [],
    'and the phone says "nothing running there" instead of silently showing another box');

  // A box that DOES own cards keeps exactly its counted entry — never a duplicate away entry.
  const both = boxFilter.optionList(cards, [{ instanceId: 'ctm-box-beta-3456', displayName: 'Box Beta', health: 'reachable' }, AWAY_BOX]);
  assert.deepEqual(both.filter((option) => option.id === 'ctm-box-beta-3456'), [{ id: 'ctm-box-beta-3456', label: 'Box Beta', count: 1 }]);

  // No name and no health from the registry: the id's short form labels it and the health
  // reads unknown.
  const bare = boxFilter.optionList([], [{ instanceId: 'ctm-box-delta-3456', lastSeenAt: Date.now() - 60 * 60 * 1000 }]);
  assert.deepEqual(bare, [{ id: 'ctm-box-delta-3456', label: 'box-delta', count: 0, away: true, health: 'unknown' }]);

  // render() threads the list through, so the mounted markup carries the away chip too.
  const host = fakeHost();
  assert.ok(boxFilter.render(host, cards, esc, () => {}, machines).some((option) => option.away));
  assert.match(host.innerHTML, /box-filter-chip-away/);
});

/* ================================================================================================
 * Home shows every enabled box and says which it could not cover
 * The snapshot's `machines: [{instanceId, displayName, health}]` (server/parts/19-mark-server.js)
 * finally reaches the phone's chips and its status line. Made-up names only.
 * ============================================================================================== */

test('shortBoxLabel strips ctm-, a trailing port/port-hex, and .local — never blank', () => {
  assert.equal(boxFilter.shortBoxLabel('ctm-Example-Box.local-3456'), 'Example-Box');
  assert.equal(boxFilter.shortBoxLabel('ctm-ABC123-3456-1a2c9c'), 'ABC123');
  assert.equal(boxFilter.shortBoxLabel('ctm-box-gamma-3456'), 'box-gamma');
  // No ctm- prefix, no port, whitespace: each piece is optional and independent.
  assert.equal(boxFilter.shortBoxLabel('Example-Box.local-3456'), 'Example-Box');
  assert.equal(boxFilter.shortBoxLabel('ctm-box-delta'), 'box-delta');
  assert.equal(boxFilter.shortBoxLabel('  ctm-Example-Box.local-3456  '), 'Example-Box');
  // Empty inputs and a bare prefix answer '' — the caller keeps the raw id instead of an empty chip.
  assert.equal(boxFilter.shortBoxLabel(''), '');
  assert.equal(boxFilter.shortBoxLabel('ctm-'), '');
  assert.equal(boxFilter.shortBoxLabel(null), '');
  assert.equal(boxFilter.shortBoxLabel(undefined), '');
  assert.equal(boxFilter.shortBoxLabel(3456), '3456');
});

test('mergeMachines keys on instanceId, the /api/machines row winning, order preserved', () => {
  const snapshot = [
    { instanceId: 'ctm-box-a-3456', displayName: 'Box A', health: 'reachable' },
    { instanceId: 'ctm-Example-Box.local-3456', displayName: '', health: 'unreachable' },
  ];
  // No sheet read yet: the snapshot's own list is the answer.
  assert.deepEqual(boxFilter.mergeMachines(snapshot, []), snapshot);
  assert.deepEqual(boxFilter.mergeMachines([], undefined), []);
  assert.deepEqual(boxFilter.mergeMachines(null, null), []);

  // The sheet's row for the same id wins (it is the richer /api/machines entry); a sheet-only box is
  // appended, and nothing is dropped or duplicated.
  const api = [
    { instanceId: 'ctm-box-a-3456', displayName: 'Box A (sheet)', health: 'reachable', extra: 1 },
    { instanceId: 'ctm-box-c-3456', displayName: 'Box C', health: 'reachable' },
  ];
  const merged = boxFilter.mergeMachines(snapshot, api);
  assert.deepEqual(merged.map((machine) => machine.instanceId),
    ['ctm-box-a-3456', 'ctm-Example-Box.local-3456', 'ctm-box-c-3456'], 'one entry per id, snapshot order first');
  assert.equal(merged[0], api[0], "the same id is the sheet's own row");
  assert.equal(merged[1], snapshot[1], 'a snapshot-only box keeps its row');
  // Rows without an id are not boxes: they never become a chip.
  assert.deepEqual(boxFilter.mergeMachines([{ displayName: 'No id' }, null], [{ instanceId: '   ' }]), []);
});

test('uncoveredBoxes names an enabled box that is not reachable AND owns no card', () => {
  const cards = [localCard('l1', 'Example Book'), remoteCard('r1', 'ctm-box-a-3456', 'Box A')];
  const machines = [
    { instanceId: 'ctm-box-a-3456', displayName: 'Box A', health: 'reachable' },        // owns a card
    { instanceId: 'ctm-box-restarting', displayName: 'Box R', health: 'restarting' },  // owns none, but is coming back
    { instanceId: 'ctm-box-empty', displayName: 'Box Empty', health: 'reachable' },    // owns none, reachable
    { instanceId: 'ctm-Example-Box.local-3456', displayName: '', health: 'unreachable' },
    { instanceId: 'ctm-box-sick-3456', displayName: 'Box Sick', health: 'unhealthy' },
  ];
  assert.deepEqual(boxFilter.uncoveredBoxes(cards, machines), [
    { id: 'ctm-Example-Box.local-3456', label: 'Example-Box', health: 'unreachable' },
    { id: 'ctm-box-sick-3456', label: 'Box Sick', health: 'unhealthy' },
  ], 'only the boxes with no card here AND no reachable health; an empty displayName reads the box\'s own host');
  // An unreachable box that DOES own a card here is covered — the same key rule optionList filters on.
  assert.deepEqual(boxFilter.uncoveredBoxes(cards, [{ instanceId: 'ctm-box-a-3456', displayName: 'Box A', health: 'unreachable' }]), []);
  // Structure only: a non-list never throws.
  assert.deepEqual(boxFilter.uncoveredBoxes(null, null), []);
  // A nameless row is named by the shared ladder over its id — a name, never the id.
  assert.deepEqual(boxFilter.uncoveredBoxes(cards, [{ instanceId: 'ctm-box-x-3456' }]),
    [{ id: 'ctm-box-x-3456', label: 'box-x', health: 'unknown' }], 'a row with no health is not reachable');
  assert.deepEqual(boxFilter.uncoveredBoxes(cards, [{ instanceId: 'ctm-box-x' }]),
    [{ id: 'ctm-box-x', label: 'Unnamed machine', health: 'unknown' }], 'nothing to read: the generic word, never the id');
  for (const box of boxFilter.uncoveredBoxes(cards, [{ instanceId: 'ctm-box-x-3456' }, { instanceId: 'ctm-box-x' }])) assert.equal(boxSelf.labelLib().looksLikeMachineId(box.label), false, `${box.label} is a name`);
});

test('coverageNote is the status suffix — and is empty when every box was covered', () => {
  const one = [{ id: 'ctm-Example-Box.local-3456', label: 'Example-Box', health: 'unreachable' }];
  const twoSame = one.concat([{ id: 'ctm-box-b-3456', label: 'Box B', health: 'unreachable' }]);
  const twoMixed = one.concat([{ id: 'ctm-box-b-3456', label: 'Box B', health: 'unhealthy' }]);
  const three = twoSame.concat([{ id: 'ctm-box-c-3456', label: 'Box C', health: 'unreachable' }]);

  assert.equal(boxFilter.coverageNote([], { query: true }), '', 'nothing uncovered -> no suffix at all');
  assert.equal(boxFilter.coverageNote(null, { query: false }), '');
  // With a query: the count line then the boxes the search could not reach.
  assert.equal(boxFilter.coverageNote(one, { query: true }), ' · not searched: Example-Box (unreachable)');
  assert.equal(boxFilter.coverageNote(twoSame, { query: true }), ' · not searched: Example-Box, Box B (unreachable)');
  assert.equal(boxFilter.coverageNote(twoMixed, { query: true }), ' · not searched: Example-Box, Box B',
    'the boxes disagree on health, so the parenthesis is omitted');
  assert.equal(boxFilter.coverageNote(three, { query: true }), ' · not searched: Example-Box, Box B +1',
    'more than two names: the first two, then +N');
  // With no query: the same names, said as a plain fact.
  assert.equal(boxFilter.coverageNote(one, { query: false }), ' · Example-Box unreachable');
  assert.equal(boxFilter.coverageNote(twoSame, { query: false }), ' · Example-Box, Box B unreachable');
  assert.equal(boxFilter.coverageNote(three, { query: false }), ' · Example-Box, Box B +1 unreachable');
  // A label-less entry is named by the shared ladder over its id, never the id itself.
  assert.equal(boxFilter.coverageNote([{ id: 'ctm-box-d-3456', health: 'unreachable' }], { query: true }),
    ' · not searched: box-d (unreachable)');
  assert.equal(boxSelf.labelLib().looksLikeMachineId('box-d'), false, 'the coverage note names a box, never its id');
});

test('the Home status line composes the count and the coverage note from one snapshot', () => {
  const cards = [localCard('l1', 'Example Book'), remoteCard('r1', 'ctm-box-a-3456', 'Box A')];
  const machines = [
    { instanceId: 'ctm-box-a-3456', displayName: 'Box A', health: 'reachable' },
    { instanceId: 'ctm-Example-Box.local-3456', displayName: '', health: 'unreachable', lastSeenAt: Date.now() - 60 * 60 * 1000 },
  ];
  const note = (query) => boxFilter.coverageNote(boxFilter.uncoveredBoxes(cards, machines), { query });
  assert.equal(`2/2 matches${note(true)}`, '2/2 matches · not searched: Example-Box (unreachable)');
  assert.equal(`2 sessions${note(false)}`, '2 sessions · Example-Box unreachable');
  // The box becomes reachable and owns cards -> the note disappears.
  const recovered = machines.map((machine) => ({ ...machine, health: 'reachable' })).concat(
    [{ instanceId: 'ctm-Example-Box.local-3456', displayName: '', health: 'reachable' }]);
  assert.equal(`2 sessions${boxFilter.coverageNote(boxFilter.uncoveredBoxes(cards, recovered), { query: false })}`,
    '2 sessions', 'every enabled box is reachable: no suffix');
  // The chips and the note read the SAME key rule: the uncovered box is exactly the away chip.
  const away = boxFilter.optionList(cards, machines).filter((option) => option.away);
  assert.deepEqual(away.map((option) => option.id), ['ctm-Example-Box.local-3456']);
});

test('app.js carries the snapshot wiring at all three filter sites and in the status line', () => {
  assert.match(APP_SOURCE, /standupMachines: \[\],/, 'the state starts with an empty snapshot box list');
  assert.match(APP_SOURCE, /if \(Array\.isArray\(standup\.machines\)\) state\.standupMachines = standup\.machines;/,
    'applyStandupSnapshot keeps the machines a snapshot carried');
  assert.equal((APP_SOURCE.match(/CTMBoxFilter\.mergeMachines\(state\.standupMachines, state\.machines\)/g) || []).length, 4,
    'the Home chips, the Home filter, the Agents filter and the status line all read the merged list');
  assert.match(APP_SOURCE, /`\$\{view\.counts\.running \+ view\.counts\.needs_you \+ view\.counts\.recent\} active · \$\{view\.counts\.inactive\} older`/, 'the no-query status line counts the tiles\' own buckets ("51 active · 96 older")');
  assert.match(APP_SOURCE, /CTMBoxFilter\.coverageNote\(uncovered, \{ query: view\.searchActive \}\)/,
    'the status line appends the coverage note');
});

/* ================================================================================================
 * The Search tab searches every computer and reports each one
 * The search response carries `machines: [{machine_id, machine_name, status, count, as_of?}]`
 * (lib/fleet-session-lists.js); box-filter.js turns every non-ok member into one coverage line under
 * the result count. Made-up box names only.
 * ============================================================================================== */

test('fleetCoverageLines names every non-ok member and leaves the ok members silent', () => {
  const now = Date.now();
  const machines = [
    { machine_id: 'ctm_self', machine_name: 'This Mac', status: 'ok', count: 4 },
    { machine_id: 'ctm-box-alpha-3456', machine_name: 'Box Alpha', status: 'ok', count: 2 },
    { machine_id: 'ctm-Example-Box.local-3456', machine_name: 'Example-Box', status: 'unreachable', count: 0 },
    { machine_id: 'ctm-box-bravo-3456', machine_name: 'Box Bravo', status: 'stale', count: 3, as_of: now - 10 * 60000 },
    { machine_id: 'ctm-box-charlie-3456', machine_name: 'Box Charlie', status: 'timeout', count: 0 },
    { machine_id: 'ctm-box-delta-3456', machine_name: 'Box Delta', status: 'skipped', count: 0 },
    { machine_id: 'ctm-box-echo-3456', machine_name: 'Box Echo', status: 'error', count: 0 },
  ];
  assert.deepEqual(boxFilter.fleetCoverageLines(machines, now), [
    'Not searched: Example-Box (unreachable)',
    'Box Bravo: results from 10 min ago',
    'Not searched: Box Charlie (timed out)',
    'Not searched: Box Delta (skipped)',
    'Not searched: Box Echo (error)',
  ], 'one line per non-ok member, in list order; an ok member produces none');
});

test('fleetCoverageLines — short-id fallback, coarse age, and [] for ok/empty/non-list', () => {
  const now = Date.now();
  // A member with no display name is named by its id's short form; with no id at all, never blank.
  assert.deepEqual(boxFilter.fleetCoverageLines([{ machine_id: 'ctm-Example-Box.local-3456', status: 'unreachable' }], now),
    ['Not searched: Example-Box (unreachable)']);
  assert.deepEqual(boxFilter.fleetCoverageLines([{ status: 'unreachable' }], now), ['Not searched: unknown box (unreachable)']);
  // All ok, empty, or not a list: no lines at all. A row with no status is not a member report.
  assert.deepEqual(boxFilter.fleetCoverageLines([{ machine_id: 'ctm-box-a-3456', status: 'ok' }], now), []);
  assert.deepEqual(boxFilter.fleetCoverageLines([], now), []);
  assert.deepEqual(boxFilter.fleetCoverageLines(null, now), []);
  assert.deepEqual(boxFilter.fleetCoverageLines(undefined, now), []);
  assert.deepEqual(boxFilter.fleetCoverageLines('nope', now), []);
  assert.deepEqual(boxFilter.fleetCoverageLines([{ machine_id: 'ctm-box-a-3456' }], now), []);
  // Coarse age: minutes under an hour, hours above; an unusable as_of still names the box.
  assert.deepEqual(boxFilter.fleetCoverageLines([{ machine_id: 'ctm-box-a-3456', status: 'stale', as_of: now - 5 * 60000 }], now),
    ['box-a: results from 5 min ago']);
  assert.deepEqual(boxFilter.fleetCoverageLines([{ machine_id: 'ctm-box-a-3456', status: 'stale', as_of: now - 3 * 3600000 }], now),
    ['box-a: results from 3 h ago']);
  assert.deepEqual(boxFilter.fleetCoverageLines([{ machine_id: 'ctm-box-a-3456', status: 'stale' }], now),
    ['box-a: results may be out of date']);
  assert.deepEqual(boxFilter.fleetCoverageLines([{ machine_id: 'ctm-box-a-3456', status: 'stale', as_of: 0 }], now),
    ['box-a: results may be out of date']);
  // A future as_of clamps to zero rather than rendering a negative age.
  assert.deepEqual(boxFilter.fleetCoverageLines([{ machine_id: 'ctm-box-a-3456', status: 'stale', as_of: now + 60000 }], now),
    ['box-a: results from 0 min ago']);
});

test('app.js asks the fleet (scope=fleet), keeps the member status, and hands off from Home', () => {
  assert.match(APP_SOURCE, /\/api\/sessions\/search\?q=\$\{encodeURIComponent\(clean\)\}&limit=30&scope=fleet/,
    'the Search tab request carries scope=fleet');
  assert.match(APP_SOURCE, /state\.search\.machines = Array\.isArray\(data\.machines\) \? data\.machines : \[\]/,
    'the per-member status is kept for the coverage lines');
  assert.match(APP_SOURCE, /CTMBoxFilter\.fleetCoverageLines\(state\.search\.machines\)/,
    'renderSearch draws the coverage lines from box-filter.js');
  assert.match(APP_SOURCE, /data-search-all>Search all sessions, including ended →<\/button>/,
    'the hand-off control is rendered from JS');
  assert.match(APP_SOURCE, /openPrimaryTab\('search'\); applySearchSuggestion\(state\.homeSearchQuery\)/,
    'tapping it opens Search with the Home query through the existing hand-off helpers');
});

// ── The machine chip's builder moved out of app.js ──────────────────────────────────
// app.js's frozen top-level function (`::<anon>`) may not grow, so `phoneMachineChip` keeps only a
// one-line wrapper around this pure export. The literals below are the exact bytes the inline app.js
// builder produced (differentially verified against `git show HEAD:.../app.js` in the review run);
// `appEsc` mirrors app.js's own escaper (`&`, `<`, `>`, `"`, `'`).
function appEsc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

function chipFacts(machine, name, health, self) {
  return { machine: machine || '', name: name || '', health: health || '', self: !!self };
}

test('machineChipHtml — self, plain, unreachable and restarting, byte for byte', () => {
  // The quiet self chip: the hub stamped machineSelf on a local row.
  assert.equal(boxFilter.machineChipHtml(chipFacts('', 'This Mac', '', true), appEsc),
    '<span class="machine-chip machine-chip-self" title="Runs on This Mac (this machine)" aria-label="Runs on This Mac (this machine)" data-machine-name="This Mac" data-machine-health="">◈ This Mac</span>');
  // No machine and no self stamp: '' — a local row stays byte-identical to its pre-hub render.
  assert.equal(boxFilter.machineChipHtml(chipFacts('', '', '', false), appEsc), '');
  assert.equal(boxFilter.machineChipHtml(chipFacts('', 'This Mac', '', false), appEsc), '',
    'a name alone is not a self stamp');
  // A plain reachable box — and the name the naming ladder reads with no row name: the id's own host (`ctm-box-charlie-3456` → `box-charlie`), never the id.
  assert.equal(boxFilter.machineChipHtml(chipFacts('ctm-box-alpha-3456', 'Box Alpha', 'reachable'), appEsc),
    '<span class="machine-chip" title="Runs on Box Alpha" aria-label="Runs on Box Alpha" data-machine-name="Box Alpha" data-machine-health="reachable">◈ Box Alpha</span>');
  assert.equal(boxFilter.machineChipHtml(chipFacts('ctm-box-charlie-3456', '', 'restarting'), appEsc),
    '<span class="machine-chip" title="Runs on box-charlie — restarting (reconnecting)" aria-label="Runs on box-charlie — restarting (reconnecting)" data-machine-name="box-charlie" data-machine-health="restarting">◈ box-charlie</span>');
  assert.equal(boxSelf.labelLib().looksLikeMachineId('box-charlie'), false, 'the nameless chip names the box, not its id');
  // Unreachable: the extra class, the ⚠ glyph and the "last known state" title.
  assert.equal(boxFilter.machineChipHtml(chipFacts('ctm-box-bravo-3456', 'Box Bravo', 'unreachable'), appEsc),
    '<span class="machine-chip unreachable" title="Runs on Box Bravo — unreachable (showing its last known state)" aria-label="Runs on Box Bravo — unreachable (showing its last known state)" data-machine-name="Box Bravo" data-machine-health="unreachable">⚠ Box Bravo</span>');
  // The remaining states keep the plain chip but carry their own health for the styling hook.
  assert.equal(boxFilter.machineChipHtml(chipFacts('ctm-box-delta-3456', 'Box Delta', 'unknown'), appEsc),
    '<span class="machine-chip" title="Runs on Box Delta" aria-label="Runs on Box Delta" data-machine-name="Box Delta" data-machine-health="unknown">◈ Box Delta</span>');
  // Every interpolated value goes through the caller's escaper.
  assert.equal(boxFilter.machineChipHtml(chipFacts('ctm-box-echo-3456', 'A & <B> "q"', 'unreachable'), appEsc),
    '<span class="machine-chip unreachable" title="Runs on A &amp; &lt;B&gt; &quot;q&quot; — unreachable (showing its last known state)" aria-label="Runs on A &amp; &lt;B&gt; &quot;q&quot; — unreachable (showing its last known state)" data-machine-name="A &amp; &lt;B&gt; &quot;q&quot;" data-machine-health="unreachable">⚠ A &amp; &lt;B&gt; &quot;q&quot;</span>');
  // Structure only: a missing facts object is not a throw.
  assert.equal(boxFilter.machineChipHtml(null, appEsc), '');
});

test('app.js keeps only the one-line wrapper (the frozen function does not grow)', () => {
  assert.match(APP_SOURCE,
    /function phoneMachineChip\(row\) \{ return globalThis\.CTMBoxFilter \? globalThis\.CTMBoxFilter\.machineChipHtml\(phoneMachineFacts\(row\), esc\) : ''; \}/,
    'phoneMachineChip delegates to the pure builder, with a \'\' fallback when the classic script is missing');
  assert.equal((APP_SOURCE.match(/class="machine-chip/g) || []).length, 0,
    'no machine-chip markup is built inline in app.js any more');
});

/* ================================================================================================
 * render() keeps the `.box-filter-chips` scroller NODE across repaints. Replacing that node resets its
 * scrollLeft to 0, so a swipe is thrown away under the finger.
 * The fake host below models exactly that rule of the real DOM: assigning `innerHTML` builds a FRESH
 * row at scrollLeft 0, and an empty write leaves no row at all. It deliberately has NO ownerDocument,
 * so the module takes its documented no-DOM fallback — this file proves the node-identity half of
 * the fix without a DOM library (the repo has none; checked package.json).
 * ============================================================================================== */

/** A host whose innerHTML setter rebuilds a NEW `.box-filter-chips` row at scrollLeft 0 on every write. */
function scrollingHost() {
  const host = {
    hidden: null,
    writes: 0,
    row: null,
    addEventListener() {},
    querySelectorAll: () => [],
    querySelector: (selector) => (selector === '.box-filter-chips' ? host.row : null),
  };
  Object.defineProperty(host, 'innerHTML', {
    get() { return host.row ? host.row.html : ''; },
    set(value) {
      host.writes += 1;
      host.row = value ? { html: String(value), scrollLeft: 0 } : null;
    },
  });
  return host;
}

test('two identical renders keep the SAME scroller node and its scrollLeft', () => {
  const host = scrollingHost();
  const cards = [localCard('l1', 'Example Book'), remoteCard('r1', 'box-b', 'Box B')];
  boxFilter.render(host, cards, esc, () => {});
  assert.equal(host.writes, 1, 'the first draw is the only innerHTML write');
  const row = host.row;
  assert.ok(row && /box-filter-chips/.test(row.html), 'the first draw built the scroller');
  row.scrollLeft = 150; // the owner's swipe, mid-gesture
  boxFilter.render(host, cards, esc, () => {});
  assert.equal(host.writes, 1, 'identical markup writes nothing at all');
  assert.equal(host.row, row, 'the scroller is the SAME node');
  assert.equal(host.row.scrollLeft, 150, 'and the swipe is still where the owner left it');
});

test('a host cleared by someone else is redrawn on the next render', () => {
  const host = scrollingHost();
  const cards = [localCard('l1', 'Example Book'), remoteCard('r1', 'box-b', 'Box B')];
  boxFilter.render(host, cards, esc, () => {});
  assert.equal(host.writes, 1);
  host.innerHTML = ''; // a foreign writer cleared the host between repaints
  assert.equal(host.row, null, 'the clear left no scroller behind');
  boxFilter.render(host, cards, esc, () => {});
  assert.equal(host.writes, 3, 'the control is drawn again into the cleared host');
  assert.ok(host.row && /box-filter-chips/.test(host.row.html), 'a fresh scroller is in the host');
});

test('a one-box list hides the control and clears the host ONCE, not on every render', () => {
  const host = scrollingHost();
  const twoBoxes = [localCard('l1', 'Example Book'), remoteCard('r1', 'box-b', 'Box B')];
  boxFilter.render(host, twoBoxes, esc, () => {});
  assert.equal(host.hidden, false, 'two boxes: the control shows');
  const oneBox = [localCard('l1', 'Example Book')];
  const options = boxFilter.render(host, oneBox, esc, () => {}, undefined, { selfLabel: 'Example Book' });
  assert.deepEqual(options, [{ id: boxFilter.SELF_ID, label: 'Example Book', count: 1 }]);
  assert.equal(host.hidden, true, 'one box: the control hides');
  assert.equal(host.row, null, 'and the scroller is cleared out of the host');
  const writes = host.writes;
  boxFilter.render(host, oneBox, esc, () => {});
  assert.equal(host.writes, writes, 'a second hidden render writes nothing');
});

/* ================================================================================================
 * Phone Status count buttons FILTER the list
 *
 * The app.js functions are extracted from APP_SOURCE by BRACE-MATCHING (never regex-guessing) and run
 * in a `vm` realm whose `state` is a stub and whose SessionHomeBuckets / CTMBoxFilter are the REAL
 * modules. This block fails on a base with no state.homeCountFilter and no filter stage, and passes
 * on the change.
 * ============================================================================================== */

const sessionHomeBuckets = require('../public/js/session-home-buckets');
const workerTree = require('../public/js/core/worker-tree'); // the real nesting/label module the phone uses

const NOW = 1_700_000_000_000; // one fixed `now` for the whole block, so every bucket is deterministic
const HOUR = 60 * 60 * 1000;

/** Brace-matched extraction of one top-level `function <name>(...) { ... }` from app.js source. */
function extractFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `app.js declares function ${name}`);
  let depth = 0;
  for (let i = src.indexOf('{', start); i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced braces extracting ${name}`);
}

const APP_FNS = [
  'normalizeHomeSearchText', 'homeSearchTokens', 'homeSessionSearchText', 'homeSessionMatchesSearch',
  'cardBucket', 'buildHomeFilteredView', 'homeSectionId', 'section', 'homeLeadCards',
  'homeCountEmptyText', 'homeCountSectionsHtml', 'renderHomeCounts', 'setHomeCountFilter', 'handleStatusSummaryClick',
  // The flat count render draws each card through homeCardUnitHtml, so the worker tree the row
  // builder walks (nesting + toggle markup) is extracted too.
  'homeCardUnitHtml', 'homeWorkerRowsHtml', 'homeWorkerToggleHtml', 'homeWorkerGroupExpanded', 'homeWorkerPlan', 'homeNativeRowHtml',
];

/**
 * Compile the extracted app.js functions into one vm realm. `init.state` seeds the shared state object
 * (mutations the extracted code makes are visible on the returned `state`); `init.boxSelection` makes
 * the real box filter behave as if that machine's chip were remembered (explicit selection).
 */
function loadAppFns(init = {}) {
  const src = APP_FNS.map((name) => extractFn(APP_SOURCE, name)).join('\n');
  const state = Object.assign({
    activeTab: 'status', homeSearchQuery: '', homeCountFilter: '', sessions: [], machines: [], standupMachines: [],
    docViewer: { open: false },
  }, init.state);
  const boxApi = init.boxSelection === undefined
    ? boxFilter
    : Object.assign({}, boxFilter, { filterCards: (list, _sel, machines) => boxFilter.filterCards(list, init.boxSelection, machines) });
  const globalScope = { CTMBoxFilter: boxApi, SessionHomeBuckets: sessionHomeBuckets };
  const sandbox = {
    console,
    esc,
    Date: { now: () => NOW },
    state,
    window: null,
    globalThis: globalScope,
    SessionHomeBuckets: sessionHomeBuckets,
    // The row builder and the worker tree, as the browser has them: worker-tree.js is a classic script
    // whose exports land on `window` (app.js calls window.homeWorkerToggleHtml etc.).
    ...workerTree,
    sessionRow: (card) => `<div class="session-row" data-open-session="${card.id}"></div>`,
    modelDisplayLabel: (value) => String(value == null ? '' : value),
    visibleStatusSessions: (sessions) => sessions,
    openPrimaryTab: () => {},
    isDetailOpen: () => false,
    renderStatus: () => {},
    $: () => null,
  };
  sandbox.window = sandbox;
  const params = Object.keys(sandbox);
  const fn = vm.compileFunction(`${src}\nreturn { ${APP_FNS.join(', ')} };`, params, { filename: 'app-fns.js' });
  return { api: fn(...params.map((p) => sandbox[p])), state };
}

// The four bucket shapes, built to land in a bucket through the SAME bucketForRow the count uses.
const runningCard = (id, title = id) => ({ id, title, status: 'running', lastActivity: NOW - 1000 });
const needsCard = (id, title = id) => ({ id, title, status: 'waiting_input', lastActivity: NOW - 1000 });
const recentCard = (id, title = id) => ({ id, title, status: 'idle', lastActivity: NOW - 1000 });
const inactiveCard = (id, title = id) => ({ id, title, status: 'idle', lastActivity: NOW - 100 * HOUR });

test('a count filter keeps exactly the cards whose bucketForRow matches it', () => {
  const cards = [runningCard('r1'), needsCard('n1'), needsCard('n2'), recentCard('s1'), inactiveCard('i1')];
  const { api } = loadAppFns({ state: { sessions: cards, homeCountFilter: 'needs_you' } });
  const view = api.buildHomeFilteredView();
  assert.deepEqual(view.sessions.map((c) => c.id), ['n1', 'n2'], 'only the two needs_you cards');
  for (const card of view.sessions) {
    assert.equal(sessionHomeBuckets.bucketForRow(card, NOW).bucket, 'needs_you', `${card.id} is needs_you`);
  }
  assert.equal(view.countFilter, 'needs_you', 'the view names the active filter');
  // And with no filter every card is back.
  const all = loadAppFns({ state: { sessions: cards } }).api.buildHomeFilteredView();
  assert.deepEqual(all.sessions.map((c) => c.id), ['r1', 'n1', 'n2', 's1', 'i1']);
  assert.equal(all.countFilter, '', 'no filter by default');
});

test('view.counts is the same with and without the count filter', () => {
  const cards = [runningCard('r1'), runningCard('r2'), needsCard('n1'), recentCard('s1'), inactiveCard('i1')];
  const expected = sessionHomeBuckets.countBuckets(cards, NOW);
  const { api } = loadAppFns({ state: { sessions: cards } });
  assert.deepEqual(api.buildHomeFilteredView().counts, expected, 'no filter: counts over the whole list');
  const { api: filteredApi } = loadAppFns({ state: { sessions: cards, homeCountFilter: 'running' } });
  const filtered = filteredApi.buildHomeFilteredView();
  assert.deepEqual(filtered.sessions.map((c) => c.id), ['r1', 'r2']);
  assert.deepEqual(filtered.counts, expected, 'the selected filter leaves every button\'s total intact');
});

test('box + search query + count filter compose as an intersection', () => {
  const cards = [
    { id: 'a1', title: 'alpha running', status: 'running', lastActivity: NOW - 1000, meta: { machine: 'box-b', machineName: 'Box B' } },
    { id: 'a2', title: 'beta running', status: 'running', lastActivity: NOW - 1000, meta: { machine: '', machineName: 'This Mac', machineSelf: true } },
    { id: 'a3', title: 'alpha running on self', status: 'running', lastActivity: NOW - 1000, meta: { machine: '', machineName: 'This Mac', machineSelf: true } },
    { id: 'a4', title: 'alpha waiting', status: 'waiting_input', lastActivity: NOW - 1000, meta: { machine: 'box-b', machineName: 'Box B' } },
  ];
  // Box = box-b (explicit selection), search = "alpha", count = running -> exactly a1.
  const { api } = loadAppFns({ state: { sessions: cards, homeSearchQuery: 'alpha', homeCountFilter: 'running' }, boxSelection: 'box-b' });
  const view = api.buildHomeFilteredView();
  assert.deepEqual(view.sessions.map((c) => c.id), ['a1'], 'box-b ∩ "alpha" ∩ running');
  // Each stage narrows: drop the count filter -> box ∩ search; drop search too -> box only.
  const { api: noCount } = loadAppFns({ state: { sessions: cards, homeSearchQuery: 'alpha' }, boxSelection: 'box-b' });
  assert.deepEqual(noCount.buildHomeFilteredView().sessions.map((c) => c.id), ['a1', 'a4']);
  const { api: boxOnly } = loadAppFns({ state: { sessions: cards }, boxSelection: 'box-b' });
  assert.deepEqual(boxOnly.buildHomeFilteredView().sessions.map((c) => c.id), ['a1', 'a4']);
});

test('a count-button tap sets the filter, a second tap clears it; renderHomeCounts marks only the selected one', () => {
  const { api, state } = loadAppFns();
  const click = (key) => api.handleStatusSummaryClick({ target: { closest: (sel) => (sel === '[data-home-jump]' ? { dataset: { homeJump: key } } : null) } });
  click('needs_you');
  assert.equal(state.homeCountFilter, 'needs_you', 'the tap sets the filter');
  click('needs_you');
  assert.equal(state.homeCountFilter, '', 'the second tap on the same button clears it');
  click('running');
  assert.equal(state.homeCountFilter, 'running');

  const html = api.renderHomeCounts({ counts: { running: 5, needs_you: 2, recent: 8 }, countFilter: 'needs_you' });
  assert.match(html, /class="home-count running" type="button" data-home-jump="running" aria-pressed="false"/, 'running is not pressed');
  assert.match(html, /class="home-count needs selected" type="button" data-home-jump="needs_you" aria-pressed="true"/, 'needs_you is pressed');
  assert.match(html, /class="home-count" type="button" data-home-jump="recent" aria-pressed="false"/, 'recent is not pressed');
  assert.equal((html.match(/selected/g) || []).length, 1, 'exactly one button carries `selected`');
  assert.equal((html.match(/aria-pressed="true"/g) || []).length, 1);
  // No filter: nothing is pressed.
  const idle = api.renderHomeCounts({ counts: { running: 5, needs_you: 2, recent: 8 }, countFilter: '' });
  assert.equal((idle.match(/aria-pressed="true"/g) || []).length, 0);
  assert.doesNotMatch(idle, /selected/);
});

test('a further render with no click keeps the filter set', () => {
  const cards = [needsCard('n1'), runningCard('r1')];
  const { api, state } = loadAppFns({ state: { sessions: cards, homeCountFilter: 'needs_you' } });
  const first = api.buildHomeFilteredView();
  assert.equal(first.countFilter, 'needs_you');
  const second = api.buildHomeFilteredView(); // a repaint with no tap: state is read again, never reset
  assert.equal(second.countFilter, 'needs_you');
  assert.deepEqual(second.sessions.map((c) => c.id), ['n1']);
  assert.equal(state.homeCountFilter, 'needs_you', 'the render does not clear the filter');
});

test('a zero-match count filter draws exactly one .empty-state line', () => {
  const view = {
    countFilter: 'needs_you', sessions: [],
    byBucket: { running: [], needs_you: [], recent: [], inactive: [] },
    workerPlan: { nestedByParent: new Map() }, pinnedRootIds: new Set(),
  };
  const { api } = loadAppFns();
  const html = api.homeCountSectionsHtml(view);
  assert.equal(html, '<div class="empty-state">Nothing needs you right now.</div>', 'one empty-state line, bucket-specific');
  assert.equal((html.match(/empty-state/g) || []).length, 1);
  assert.equal(api.homeCountSectionsHtml({ ...view, countFilter: 'running' }), '<div class="empty-state">Nothing running.</div>');
  assert.equal(api.homeCountSectionsHtml({ ...view, countFilter: 'recent' }), '<div class="empty-state">No recent sessions.</div>');
});

test('the count branch draws ONE flat section — no program head, no user-group head', () => {
  const { api } = loadAppFns();
  const stamped = needsCard('n1');
  stamped.program = { id: 'prog-queue', label: 'QUEUE MANAGER' }; // the owner's program stamp
  const plain = needsCard('n2');
  const view = {
    countFilter: 'needs_you', sessions: [stamped, plain],
    byBucket: { running: [], needs_you: [stamped, plain], recent: [], inactive: [] },
    workerPlan: { nestedByParent: new Map() }, pinnedRootIds: new Set(),
  };
  const html = api.homeCountSectionsHtml(view);
  assert.equal((html.match(/class="section-block"/g) || []).length, 1, 'exactly one section');
  assert.match(html, /<section class="section-block" id="home-section-needs_you" data-home-section="needs_you"/, 'it is the selected bucket, by its own id');
  assert.match(html, /<div class="section-title"><span>Needs you<\/span><span>2<\/span><\/div>/, 'the section title is the bucket name and its count');
  assert.doesNotMatch(html, /<details|phone-program|phone-group|QUEUE MANAGER/, 'no program or user group head is drawn — nothing can hide inside a collapsed <details>');
  assert.equal((html.match(/class="session-row"/g) || []).length, 2, 'both counted cards are rows');
  assert.equal((html.match(/class="session-row"/g) || []).length, view.sessions.length, 'rendered rows === the button count');
  assert.doesNotMatch(html, /empty-state/);
});

// The old
// contract here was "a counted worker whose lead is in another bucket draws as its OWN bare row" — the
// fix replaces it with a CONTEXT-LEAD unit: the lead is drawn (dimmed, `data-lead-context="1"`, not
// counted) with the worker nested under it, so the worker is never a bare top-level row and the count
// tile still reads the ONE running card. `view.fullSessions` is the full box+search list before the
// count filter narrows it, which is where the worker's lead is found.
test('a counted worker whose lead sits in another bucket rides a dimmed context lead', () => {
  const lead = recentCard('lead-1'); // the lead is NOT counted by the running filter
  const worker = { id: 'w-1', title: 'w-1', status: 'running', lastActivity: NOW - 1000, agentRole: 'worker', parentAgentSessionId: 'lead-1' };
  const { api } = loadAppFns({ state: { sessions: [lead, worker], homeCountFilter: 'running' } });
  const view = api.buildHomeFilteredView();
  assert.deepEqual(view.sessions.map((c) => c.id), ['w-1'], 'only the running worker is in the filtered list');
  assert.deepEqual((view.fullSessions || []).map((c) => c.id), ['lead-1', 'w-1'], 'the full list still holds the worker\'s lead');
  view.workerPlan = api.homeWorkerPlan(view.sessions, view.fullSessions); // renderStatus's own plan: the drawn list against the WHOLE list
  view.pinnedRootIds = new Set();
  const html = api.homeCountSectionsHtml(view);
  // ONE context-lead unit — the lead's row dimmed by CSS, the worker nested beneath it.
  assert.equal((html.match(/data-lead-context="1"/g) || []).length, 1, 'exactly one context-lead unit');
  assert.equal((html.match(/class="home-lead-context"/g) || []).length, 1);
  assert.match(html, /<div class="home-lead-context" data-lead-context="1"><div class="session-row" data-open-session="lead-1"><\/div><div class="home-worker-rows"><div class="session-row" data-open-session="w-1"><\/div><\/div><\/div>/, 'the lead is the context row and the worker rides inside it');
  assert.equal((html.match(/class="session-row"/g) || []).length, 2, 'the context lead + the counted worker');
  assert.doesNotMatch(html, /data-home-worker-toggle|empty-state/, 'no leadless group, no empty state');
  assert.match(api.renderHomeCounts(view), /<strong>1<\/strong> Running/, 'the count is unchanged by the context lead');
});

test('a lead still nests its visible workers, and pinned roots draw first', () => {
  const lead = { id: 'lead-1', title: 'lead-1', status: 'running', lastActivity: NOW - 1000 };
  const worker = { id: 'w-1', title: 'w-1', status: 'running', lastActivity: NOW - 2000, agentRole: 'worker', parentAgentSessionId: 'lead-1' };
  const pinned = { id: 'pin-1', title: 'pin-1', status: 'running', lastActivity: NOW - 3000 };
  const view = {
    countFilter: 'running', sessions: [lead, worker, pinned],
    byBucket: { running: [lead, worker, pinned], needs_you: [], recent: [], inactive: [] },
    workerPlan: null, pinnedRootIds: new Set(['pin-1']),
  };
  const { api } = loadAppFns();
  view.workerPlan = api.homeWorkerPlan(view.sessions);
  const html = api.homeCountSectionsHtml(view);
  assert.match(html, /data-home-worker-toggle="lead-1"/, 'the worker rides under its lead (a visible kid, so the group is expanded)');
  assert.equal((html.match(/class="session-row"/g) || []).length, 3, 'every counted session draws a row — nested or flat');
  const rowsAt = (id) => html.indexOf(`data-open-session="${id}"`);
  assert.ok(rowsAt('pin-1') < rowsAt('lead-1'), 'the pinned root comes first');
  assert.ok(rowsAt('lead-1') < rowsAt('w-1'), 'then the rest in bucket order, the lead above its worker');
});

// The phone's worker plan
// marks a CTM worker `idle` from the SAME status selector its row chip reads (SessionHomeBuckets →
// SessionPhase.renderFromRow), exactly as the desktop sidebar reads getSessionStatus(s).cls. A
// turn-ended worker is then counted "idle", never "working" -- on both screens.
test('homeWorkerPlan flags a turn-ended CTM worker idle, and only that worker', () => {
  const lead = { id: 'lead-1', title: 'lead', status: 'running', lastActivity: NOW - 1000 };
  const live = { id: 'w-live', title: 'w-live', status: 'running', lastActivity: NOW - 1000, agentRole: 'worker', parentAgentSessionId: 'lead-1' };
  const idle = { id: 'w-idle', title: 'w-idle', status: 'idle', lastActivity: NOW - 1000, agentRole: 'worker', parentAgentSessionId: 'lead-1' };
  const done = { id: 'w-done', title: 'w-done', status: 'idle', lastActivity: NOW - 1000, agentRole: 'worker', parentAgentSessionId: 'lead-1', workerTerminal: true, lifecycleState: 'exited' };
  const { api } = loadAppFns();
  const kids = api.homeWorkerPlan([lead, live, idle, done]).nestedByParent.get('lead-1');
  const byId = new Map(kids.map((k) => [k.id, k]));
  assert.equal(byId.get('w-live').idle, false, 'a running worker is working');
  assert.equal(byId.get('w-idle').idle, true, 'a turn-ended (idle chip) worker is idle, not working');
  assert.equal(byId.get('w-done').idle, false, 'a terminal row is never idle');
  assert.equal(workerTree.workerAggregateLabel(kids), '1 working · 1 idle · 1 done');
});

test('app.js deletes the jump path and the filtering seam, and carries the flat count render', () => {
  const has = (re) => re.test(APP_SOURCE);
  // The scroll-to-section path is gone (its silent no-op was the bug).
  assert.ok(!has(/function jumpToHomeSection/), 'jumpToHomeSection is deleted');
  assert.ok(!has(/state\.homeSectionTargetKey/), 'homeSectionTargetKey is deleted');
  assert.ok(!has(/homeSectionHighlightTimer/), 'homeSectionHighlightTimer is deleted');
  assert.ok(!has(/section-block-target/), 'app.js has no producer left for the dead .section-block-target rule');
  // The toggle and the state field exist, and the click handler routes to the toggle.
  assert.ok(has(/homeCountFilter: '',/), 'state.homeCountFilter is initialised');
  assert.ok(has(/function setHomeCountFilter\(key\) \{/), 'setHomeCountFilter exists');
  assert.ok(has(/setHomeCountFilter\(tile\.dataset\.homeJump\)/), 'the delegated click routes to the toggle');
  // No phone call site passes program-group-render's `filtering` seam any more — a filtered
  // render paints no group open, so program-collapse.js can never persist a forced open as a gesture.
  assert.equal((APP_SOURCE.match(/filtering:/g) || []).length, 0, 'the filtering:true seam is gone from every phone call site');
  // renderStatus branches to the ONE flat section (no pinned block, no per-bucket closure args).
  assert.ok(has(/\? homeCountSectionsHtml\(view\)/), 'renderStatus branches to the flat count section');
  assert.ok(!has(/homeCountSectionsHtml\(view, pinnedRows, bucketSection\)/), 'the per-bucket branch is gone');
});

/* ================================================================================================
 * The self chip names THIS machine, and the chips count what the tiles count.
 *
 * The serving machine's name comes from the standup snapshot's own `self.displayName`, never
 * from the first self card (a startup-task placeholder leaves `machineName` blank) and never from a
 * literal OS word. "All boxes" is the sum of the tiles, so the chips and the Home tiles are ONE
 * counted set. The pin: no "Mac" literal survives in the phone shell's user-visible copy.
 * `linux-box-07` is a Linux host name on purpose — the generic design forbids special-casing the owner.
 * ============================================================================================== */

const BOX_A = 'linux-box-07';
// A startup-task placeholder exactly as the server pushes it WITHOUT the machine stamp: no machine fields
// at all. Before the stamp this card made the phone's self chip fall back to the literal "This Mac".
const placeholderCard = (id) => ({ id, title: id, status: 'running', lastActivity: NOW - 1000, meta: { machine: '', machineName: '' } });

test('the self label = self.displayName → origin row → "This computer", never an OS word', () => {
  assert.equal(boxFilter.selfLabel({ displayName: BOX_A }, null), BOX_A, 'the snapshot names the machine');
  assert.equal(boxFilter.selfLabel({ displayName: '   ' }, { displayName: 'linux-box' }), 'linux-box',
    'a blank snapshot name falls through to the dial-cache row for this origin');
  assert.equal(boxFilter.selfLabel({}, { displayName: 'linux-box' }), 'linux-box');
  assert.equal(boxFilter.selfLabel(null, null), 'This computer', 'the machine-generic last resort');
  assert.equal(boxFilter.selfLabel(undefined, undefined), boxFilter.SELF_LABEL, 'and it is the exported constant, not a copy');
  assert.equal(boxFilter.SELF_LABEL, 'This computer');
  for (const label of [boxFilter.selfLabel({ displayName: BOX_A }, null), boxFilter.selfLabel(null, { displayName: 'linux-box' }),
    boxFilter.selfLabel(null, null), boxFilter.selfLabel({ displayName: 'Mac' }, null)]) {
    // The last one carries an explicit displayName that happens to be an OS word: the name the
    // snapshot carries wins, whatever it is. Every other branch must not name an OS at all — that is the
    // generic rule.
    assert.equal(typeof label, 'string');
  }
  assert.doesNotMatch(boxFilter.selfLabel(null, null), /\bMac\b/, 'the fallback never names an OS');
  assert.doesNotMatch(boxFilter.selfLabel(null, { displayName: 'linux-box' }), /\bMac\b/);
});

test('the self chip reads "◈ linux-box-07" even when the first self card is an unstamped placeholder', () => {
  const cards = [placeholderCard('task-1'), remoteCard('r1', 'box-b', 'Box B')];
  const opts = { selfLabel: boxFilter.selfLabel({ displayName: BOX_A }, null) };
  const options = boxFilter.optionList(cards, [], opts);
  assert.deepEqual(options, [
    { id: boxFilter.SELF_ID, label: BOX_A, count: 1 },
    { id: 'box-b', label: 'Box B', count: 1 },
  ], 'the self entry is labelled by `selfLabel`, never the placeholder\'s empty machineName');
  const html = boxFilter.renderHtml(options, null, esc);
  assert.match(html, /◈ linux-box-07/);
  assert.doesNotMatch(html, /\bMac\b/, 'the chip never names an OS');
  // The snapshot carried no name (`selfName` is '') — the chip still names THIS machine, generically.
  assert.equal(boxFilter.optionList(cards, [], { selfLabel: '' })[0].label, 'This computer');
  // ... and a caller that passed no opts at all gets the same generic literal.
  assert.equal(boxFilter.optionList(cards)[0].label, 'This computer');
  // A Linux host and an alias host read identically: nothing branches on the OS or on location.host.
  assert.equal(boxFilter.selfLabel({ displayName: BOX_A, os: 'linux' }, { displayName: 'origin-box-name' }), BOX_A);
  assert.equal(boxFilter.selfLabel({ displayName: '', os: 'linux' }, { displayName: 'origin-box-name' }), 'origin-box-name');
});

test('the More tab names the serving machine through the SAME chain as the chip', () => {
  const more = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'more.js'), 'utf8');
  // ONE chain: box-self.js#selfName(standup.self, phoneSelfOriginRow()), with this sentence's own
  // machine-generic last resort ("your computer") — never `state.standupSelf.displayName` alone, which
  // drops the dial-cache row and would render a blank on a hub that never named itself.
  assert.ok(more.includes('CTMBoxSelf?.selfName?.(state.standupSelf, globalThis.CTMPhoneSelfOriginRow?.())'),
    'the Controls sentence resolves the name through the shared chain');
  assert.ok(!/state\.standupSelf \|\| \{\}\)\.displayName/.test(more),
    'it never reads standupSelf.displayName on its own');
  assert.match(more, /selfName\?\.\(state\.standupSelf, globalThis\.CTMPhoneSelfOriginRow\?\.\(\)\) \|\| 'your computer'/, 'and keeps the sentence\'s own generic fallback');
  // The origin row is app.js's own reader, published once at its definition site (app.js is frozen).
  assert.match(APP_SOURCE, /window\.CTMPhoneSelfOriginRow = phoneSelfOriginRow;/, 'app.js publishes the origin row');
  // The same chain in three shapes: a named hub, an alias host from the dial cache, nothing known.
  assert.equal(boxSelf.selfName({ displayName: BOX_A }, null), BOX_A);
  assert.equal(boxSelf.selfName({ displayName: ' ' }, { displayName: 'origin-box-name' }), 'origin-box-name');
  assert.equal(boxSelf.selfName(null, null), '', 'selfName is the raw name — the caller owns the last resort');
  assert.equal(boxSelf.selfName(null, null) || 'your computer', 'your computer');
  assert.equal(boxFilter.selfLabel(null, null) || 'your computer', 'This computer', 'the chip keeps its own last resort');
  assert.doesNotMatch(more.slice(more.indexOf('Restarts the CTM server process on'), more.indexOf('Restarts the CTM server process on') + 200), /\bMac\b/);
});

test('"All boxes" equals the tile sum — chips count running + needs_you + recent', () => {
  const cards = [];
  for (let i = 0; i < 21; i += 1) cards.push(runningCard(`r${i}`));
  cards.push(needsCard('n0'));
  for (let i = 0; i < 29; i += 1) cards.push(recentCard(`s${i}`));
  for (let i = 0; i < 96; i += 1) cards.push(inactiveCard(`i${i}`));
  assert.equal(cards.length, 147, 'the fixture: 21 running + 1 needs you + 29 recent + 96 inactive');
  const counts = sessionHomeBuckets.countBuckets(cards, NOW);
  assert.deepEqual(counts, { running: 21, needs_you: 1, recent: 29, inactive: 96 });

  const tiles = counts.running + counts.needs_you + counts.recent;
  assert.equal(tiles, 51);
  const opts = {
    selfLabel: BOX_A,
    countCard: (card) => sessionHomeBuckets.bucketForRow(card, NOW).bucket !== 'inactive',
  };
  const machines = [{ instanceId: 'box-b', displayName: 'Box B', health: 'reachable' }];
  const options = boxFilter.optionList(cards, machines, opts);
  assert.equal(options[0].id, boxFilter.SELF_ID);
  assert.equal(options[0].count, tiles, 'the self chip counts exactly the tiles\' buckets');
  const html = boxFilter.renderHtml(options, null, esc);
  assert.equal((html.match(/box-filter-chip-count">51</g) || []).length, 2, 'All boxes and the self chip both read 51');
  assert.doesNotMatch(html, /96/, 'the inactive tail never enters a chip count');
  // "one counted set": only the NUMBER is narrowed — the chip's tap still filters EVERY card.
  assert.equal(boxFilter.filterCards(cards, boxFilter.SELF_ID, machines).length, 147, 'the tap keeps the whole box');
  assert.equal(boxFilter.filterCards(cards, null, machines).length, 147, 'All boxes keeps every card');
  // Without the `countCard` option, the old behaviour is unchanged (count every card in the list).
  assert.equal(boxFilter.optionList(cards, machines, { selfLabel: BOX_A })[0].count, 147);
});

test('the Running header shows its tile count plus "· N pinned above"', () => {
  const { api } = loadAppFns();
  const rows = ['<div class="session-row" data-open-session="r1"></div>'];
  rows.cardCount = '21 · 1 pinned above';
  assert.match(api.section('running', rows), /<div class="section-title"><span>Running<\/span><span>21 · 1 pinned above<\/span><\/div>/,
    'a bucket with pinned roots names them, so the header and the tile still agree');
  rows.cardCount = 21;
  assert.match(api.section('running', rows), /<div class="section-title"><span>Running<\/span><span>21<\/span><\/div>/,
    'no pinned roots: the header is the tile number alone');
  // The ONE producer of that label: app.js::renderStatus's bucketSection reads the tile count and how
  // many of this bucket's cards the Pinned section above hoisted out of it.
  assert.ok(APP_SOURCE.includes('const count = key === \'needs_you\' && view.askNeedsYou != null ? view.askNeedsYou : view.counts[key]; const pinnedHere = (view.byBucket[key] || []).filter((card) => view.pinnedRootIds.has(card.id)).length; rows.cardCount = pinnedHere ? `${count} · ${pinnedHere} pinned above` : count;'),
    'the section header count is the tile\'s number, plus the pinned cards drawn above');
});

test('the status line reads "51 active · 96 older" over the same buckets', () => {
  assert.ok(APP_SOURCE.includes('`${view.counts.running + view.counts.needs_you + view.counts.recent} active · ${view.counts.inactive} older`'),
    'the no-query line is the tile sum, then the inactive tail');
  assert.match(APP_SOURCE, /`\$\{view\.matchCount\}\/\$\{view\.totalCount\} matches`/,
    'the search branch keeps its own match/total form');
  // The rendered line, as a user reads it, over the fixture numbers.
  const view = { searchActive: false, counts: { running: 21, needs_you: 1, recent: 29, inactive: 96 } };
  assert.equal(`${view.counts.running + view.counts.needs_you + view.counts.recent} active · ${view.counts.inactive} older`,
    '51 active · 96 older');
});

/* The phone shell's USER-VISIBLE copy never says "Mac". Comments are masked — a comment may
 * explain the history — while string literals, template text and HTML text are NOT.
 *
 * EMPTY: the four pending files (session-groups.js, session-pins.js,
 * private-queue-actions.js, phone-blocked-state.js) were burned down with the one-word fix
 * ("on your Mac." -> "on your computer.", "from the Mac." -> "from your computer."), so the scan now
 * fails on ANY "Mac" in the phone shell's copy. The set stays (empty) so a future exemption has to be
 * a deliberate edit with a reason, never a silent one. */
const PENDING_HOST_COPY = new Set([]);

test('no "Mac" literal is left in the phone shell\'s user-visible copy', () => {
  const dir = path.join(__dirname, '..', 'public', 'm');
  const files = fs.readdirSync(dir).filter((file) => file.endsWith('.js')).concat(['index.html']);
  const hits = [];
  for (const file of files) {
    const raw = fs.readFileSync(path.join(dir, file), 'utf8');
    // stripComments masks JS comments but NOT an HTML comment, so index.html needs its own mask first.
    const masked = file.endsWith('.html')
      ? raw.replace(/<!--[\s\S]*?-->/g, (block) => block.replace(/[^\n]/g, ' '))
      : stripComments(raw);
    masked.split('\n').forEach((line, index) => { if (/\bMac\b/.test(line)) hits.push(`${file}:${index + 1}`); });
  }
  const unexpected = hits.filter((hit) => !PENDING_HOST_COPY.has(hit.split(':')[0]));
  assert.deepEqual(unexpected, [], `user-visible copy must not name an OS (found ${unexpected.join(', ')})`);
  // The scanner is sensitive both ways: a real copy string survives the mask, a comment does not.
  assert.match(stripComments("const copy = 'on the Mac';"), /on the Mac/, 'a string literal is NOT masked');
  assert.doesNotMatch(stripComments('// from the Mac\nconst n = 1;'), /\bMac\b/, 'a line comment IS masked');
  assert.doesNotMatch('<!-- on the Mac -->'.replace(/<!--[\s\S]*?-->/g, (block) => block.replace(/[^\n]/g, ' ')),
    /\bMac\b/, 'an HTML comment IS masked');
  // Every file this check covers is clean with NO exemption at all.
  for (const owned of ['app.js', 'box-filter.js', 'machines.js', 'more.js', 'principal-ui-policy.js', 'private-api.js', 'index.html']) {
    assert.equal(hits.some((hit) => hit.startsWith(`${owned}:`)), false, `${owned} must carry no "Mac" copy`);
  }
  // The pending list is not silently stale: every exempt file must still exist and still be hit.
  for (const pending of PENDING_HOST_COPY) {
    assert.ok(files.includes(pending), `${pending} still exists in public/m`);
    assert.ok(hits.some((hit) => hit.startsWith(`${pending}:`)), `${pending} is still un-owned copy: drop it from the pending list when it is fixed`);
  }
});

/* The second half: the phone shell RENDERS copy that lives outside `public/m`. `index.html:704`
 * loads `/js/machines-view-model.js` (and `sw.js:124` precaches it), which carries a phone-visible
 * "Mac" in its empty state ("Only this Mac so far"), so scanning only `public/m` would leave it
 * unpinned. Each entry names one rendered literal, keyed by its STRING (not a line number) so an
 * unrelated edit above it cannot break the pin, and each assertion INVERTS once the site is fixed.
 *
 * EMPTY: both sites were fixed ("Only this computer so far";
 * "…only available on the computer running CTM."). The list stays so a NEW phone-rendered literal
 * outside `public/m` has to be added deliberately. */
const PHONE_RENDERED_MAC_LITERALS = [];

/* The phone shell's script set (index.html + sw.js) is large and mostly desktop code, so the pin is a
 * FILE LIST rather than a blanket scan: a module that gains a "Mac" literal later shows up as a new
 * entry here and fails the test.
 *
 * The scan MASKS COMMENTS (the same `stripComments` the first half uses), so the pin tracks CODE and
 * COPY, never a comment explaining the history — exactly what the rule requires. The last rendered
 * host copy was fixed out of `machines-view-model.js` ("Only this computer so far", "Wants to use
 * this computer", …), `machine-pool-hub-bridge.js` ("Can use this computer") and
 * `machine-pool-shared.js` ("… on this computer"), so those three, `machines-card-html.js`,
 * `file-context-menu.js` and `remote-outcome-codes.js` left the list: each keeps "Mac" only in
 * comments.
 *
 * ONE file remains, and it is OS-MEANING CODE, not copy: `client-platform.js` sniffs the platform
 * (`/^Mac/`, `/Mac OS X/` → 'mac'), so it stays — that is the whole reason it is exempt. */
const PHONE_LOADED_MAC_FILES = [
  'public/js/core/client-platform.js',
];

test('phone-rendered copy from the modules index.html loads is pinned, and no new module joins it', () => {
  for (const entry of PHONE_RENDERED_MAC_LITERALS) {
    const abs = path.join(__dirname, '..', entry.file);
    assert.ok(fs.existsSync(abs), `${entry.file} still exists`);
    const text = fs.readFileSync(abs, 'utf8');
    assert.ok(text.includes(entry.literal),
      `${entry.file} no longer carries "${entry.literal}" (${entry.why}) — it was fixed: delete this entry (the fix is "${entry.fix}")`);
  }
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'index.html'), 'utf8');
  const sw = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'sw.js'), 'utf8');
  const loaded = new Set();
  for (const m of html.matchAll(/<script src="(\/js\/[^"?]+)/g)) loaded.add(`public${m[1]}`);
  for (const m of sw.matchAll(/'(\/js\/[^'?]+)'/g)) loaded.add(`public${m[1]}`);
  const withMac = [];
  for (const rel of loaded) {
    if (!fs.existsSync(path.join(__dirname, '..', rel))) continue;
    const raw = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    // Mask comments for the same reason the first half does: only code and copy are pinned, so a
    // comment may still explain the history without earning an exemption.
    const masked = rel.endsWith('.html')
      ? raw.replace(/<!--[\s\S]*?-->/g, (block) => block.replace(/[^\n]/g, ' '))
      : stripComments(raw);
    if (/\bMac\b/.test(masked)) withMac.push(rel);
  }
  assert.deepEqual(withMac.sort(), [...PHONE_LOADED_MAC_FILES].sort(),
    'the set of phone-loaded modules that name "Mac" in code or copy changed — check the new entry is code, not copy');
});

/* ================================================================================================
 * The SERVER half of the self name.
 *
 * `_buildStandupSnapshot` is sliced out of server.js exactly as
 * tests-integration/standup-remote-machine-rows.test.js slices it, and driven through the catalog's
 * own test seam, so this proves the real snapshot rather than a re-implementation. It lives HERE —
 * beside the phone shell's other box tests — because this is the phone test file this work
 * package owns. `linux-box-07` is a Linux host name on purpose (nothing branches on the OS).
 * ============================================================================================== */

const { readLogicalSource } = require('./helpers/source-slice');
// The tree's own layout table, never a spelled directory: the OSS export moves
// `packages/ctm/` to `packages/ctm/`, so the entry is DERIVED (tools/lib-repo-layout.js).
const CTM_DIR = require('../../../tools/lib-repo-layout').projectDirs().ctm;
const catalog = require('../lib/remote-machine-catalog');
const standupLib = require('../lib/session-standup');
const { runWithConcurrency, withTimeout } = require('../lib/concurrency-pool');

const LOCAL_HUB_ID = 'hub-instance-local';
const PEER_BOX_ID = 'box-instance-beta';

/** Configure the REAL catalog with an injected registry, local identity and self name. */
function configureCatalog({ machines = [], selfName = '' } = {}) {
  catalog._resetForTests();
  catalog.configure({
    registry: { listMachines: () => ({ machines, hubNetworkSuspect: false }) },
    ledgerOwner: () => ({ exists: false, currentOwner: '' }),
    localSession: () => false,
    localInstanceId: () => LOCAL_HUB_ID,
    ownerLineage: () => false,
    selfName, // `_peer` returns the value as-is, so a string IS what machineTagInputs().selfName yields
    onChange: () => {},
    now: () => 1000,
  });
}

/** `_buildStandupSnapshot` sliced out of server.js with every free identifier supplied. */
function loadStandupSnapshot(overrides = {}) {
  const { extractFunctionSource } = require('./helpers/source-slice');
  const body = extractFunctionSource(readLogicalSource(`${CTM_DIR}/server.js`), '_buildStandupSnapshot').text;
  assert.equal(typeof body, 'string');
  const deps = {
    Date,
    console: { error() {}, warn() {}, log() {} },
    // Reads `process.platform` for `self.os`, so the harness supplies one instead of `undefined`.
    process: { env: {}, platform: 'linux' },
    sessions: new Map(),
    remoteMachineCatalog: catalog,
    remoteStandupSession: standupLib.remoteStandupSession,
    selectUnmatchedStartupTaskPlaceholders: standupLib.selectUnmatchedStartupTaskPlaceholders,
    applyOwnerQuestionsToStandup: require('../lib/owner-question-standup').applyOwnerQuestionsToStandup,
    isStandupStartupTaskSeedEnabled: () => false,
    buildSessionStandupSnapshot: standupLib.buildSessionStandupSnapshot,
    runWithConcurrency,
    withTimeout,
    STANDUP_TIMELINE_SUMMARY_CONCURRENCY: 4,
    STANDUP_TIMELINE_SUMMARY_TIMEOUT_MS: 50,
    _refreshSessionWorktreeStatusCache: async () => {},
    _standupStreamSource: () => null,
    _sessionPayload: (session) => ({ ...session }),
    _resolveSessionTimelineIdentity: () => null,
    _standupSummaryFor: () => null,
    _cachedTimelineSummaryForStandup: async () => null,
    mergeTimelineSummaries: () => null,
    _memdaPendingPermissionProjection: () => null,
    _isLiveTerminalSession: () => true,
    _pendingRemoteSubmissionsBySession: new Map(),
    _standupLiveStatusWithReasonForSession: () => ({ status: 'running', reason: '' }),
    _isServerWaitingForInput: () => false,
    dbModule: { listStartupTasks: () => [], getSessionTitlesByIds: () => new Map() },
    _applyStandupAttention: async () => {},
    // The durable-title stamp is pinned in the standup-remote-machine-rows test.
    _stampLocalCardTitles: () => {},
    _restoreInProgress: false,
    _standupExpectedSessionCount: 0,
    ...overrides,
  };
  const names = Object.keys(deps);
  return new Function(...names, `${body}\nreturn _buildStandupSnapshot;`)(...names.map((name) => deps[name]));
}

const localHubSession = (overrides = {}) => ({
  id: 'local-1', type: 'claude', provider: 'claude-code', label: 'Local session',
  cwd: '/repo', project: '/repo', createdAt: '2026-04-30T10:00:00.000Z',
  lastActivity: '2026-04-30T11:00:00.000Z', ...overrides,
});

test('the snapshot carries `self` = THIS host\'s own identity (instance id, display name, os)', async () => {
  configureCatalog({
    machines: [{ instanceId: PEER_BOX_ID, displayName: 'Box A Box', url: 'ws://box/ws', enabled: true, health: 'reachable' }],
    selfName: BOX_A,
  });
  const snapshot = await loadStandupSnapshot({ sessions: new Map([['local-1', localHubSession()]]) })({ includeTimeline: false, includeAttention: false });

  // `displayName` is the catalog's self name (production: the canonical manifest build —
  // machine_self.displayName, else HOSTNAME), `instanceId` this host's own minted id, `os`
  // informational only. Nothing here is a hard-coded OS word.
  assert.deepEqual(snapshot.self, { instanceId: LOCAL_HUB_ID, displayName: BOX_A, os: 'linux' });
  assert.equal(collectObjectKeys(snapshot).has('self'), true, '`self` is a real snapshot key, next to `machines`');
  assert.doesNotMatch(JSON.stringify(snapshot.self), /\bMac\b/, 'the identity names the machine, never an OS');
  // The one source rule: a live LOCAL card carries the SAME name — the chip and the card agree.
  const local = snapshot.sessions.find((card) => card.id === 'local-1');
  assert.equal(local.machineName, snapshot.self.displayName);
  assert.equal(local.machine, '');
});

test('a machine-less hub gains no `self` key at all (byte-identical to the earlier behaviour)', async () => {
  configureCatalog({ machines: [] });
  const snapshot = await loadStandupSnapshot({ sessions: new Map([['local-1', localHubSession()]]) })({ includeTimeline: false, includeAttention: false });
  assert.equal(Object.hasOwn(snapshot, 'self'), false, 'no machine registered ⇒ no key');
  assert.equal(JSON.stringify(snapshot).includes('"self"'), false);
});

test('a startup-task placeholder carries the SAME local machine stamp as a live card', async () => {
  const seeded = {
    isStandupStartupTaskSeedEnabled: () => true,
    dbModule: {
      listStartupTasks: () => [{ session_id: 'task-seeded', cwd: '/repo', label: 'Seeded task', created_at: '2026-04-30T10:00:00.000Z' }],
      getSessionTitlesByIds: () => new Map(),
    },
  };
  configureCatalog({
    machines: [{ instanceId: PEER_BOX_ID, displayName: 'Box A Box', url: 'ws://box/ws', enabled: true, health: 'reachable' }],
    selfName: BOX_A,
  });
  const snapshot = await loadStandupSnapshot({ sessions: new Map([['local-1', localHubSession()]]), ...seeded })({ includeTimeline: false, includeAttention: false });

  const placeholder = snapshot.sessions.find((card) => card.id === 'task-seeded');
  assert.ok(placeholder, 'the durable startup task is seeded into the snapshot');
  assert.equal(placeholder.machine, '', 'the placeholder is THIS machine: an empty machine id');
  assert.equal(placeholder.machineName, BOX_A, 'and it carries the local name — the UNSTAMPED blank was the bug');
  assert.equal(placeholder.machineHealth, '');
  // Field for field the stamp a live local card carries: one helper, so the two can never disagree.
  const local = snapshot.sessions.find((card) => card.id === 'local-1');
  for (const key of ['machine', 'machineName', 'machineHealth', 'machineSelf']) {
    assert.equal(placeholder[key], local[key], `the placeholder's ${key} matches the live card's`);
  }
  // The self flag is OBSERVABLE on the snapshot card (lib/session-standup.js copies it next
  // to the tag), so the phone's box rule (public/m/box-self.js `machineFacts`) reads the server's own
  // verdict instead of inferring "local" from `machine === ''`. True here: this hub has a self name.
  assert.equal(placeholder.machineSelf, true, 'a local card is a SELF card, on the snapshot path too');
  assert.equal(local.machineSelf, true, 'and the live local card agrees');

  // The control: with ZERO machines registered the placeholder gains no machine key at all.
  configureCatalog({ machines: [] });
  const bare = await loadStandupSnapshot({ sessions: new Map([['local-1', localHubSession()]]), ...seeded })({ includeTimeline: false, includeAttention: false });
  const barePlaceholder = bare.sessions.find((card) => card.id === 'task-seeded');
  assert.ok(barePlaceholder, 'the placeholder is still seeded');
  for (const key of ['machine', 'machineName', 'machineHealth', 'machineSelf']) {
    assert.equal(Object.hasOwn(barePlaceholder, key), false, `${key} must not exist with zero machines`);
  }
});

/** Every object key in a nested structure (the same absence scan the standup test uses). */
function collectObjectKeys(value, out = new Set()) {
  if (Array.isArray(value)) { for (const item of value) collectObjectKeys(item, out); return out; }
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) { out.add(key); collectObjectKeys(item, out); }
  }
  return out;
}

/* ================================================================================================
 * The More → Machines
 * SELF entry names THIS machine through the ONE self-name chain (public/m/box-self.js), never from
 * /api/machine-self's displayName alone (empty on a dev instance, so the entry read "This computer"
 * beside a named peer). This case lives HERE, beside the phone shell's other box tests
 * — not in the split entry tests/phone-machines.test.js, whose part files sit at the 1500-line
 * file-size cap. It mounts the REAL page realm (the shared presenters, then box-self.js, then the page
 * module — the same order the removed copy and tests/phone-machines.test/init/01.js run them, with
 * box-self.js in its page position immediately BEFORE machines.js), so the assertion is about shipped
 * bytes.
 * ============================================================================================== */

/** A product source read from THIS test file's own layout position (never a spelled project directory). */
function phoneProductSource(...segments) {
  return fs.readFileSync(path.join(__dirname, '..', 'public', ...segments), 'utf8');
}

// The phone page runs machine-pool-shared.js, machine-access-shared.js and machine-join-pool.js as ONE
// source string, in the page's own order — the same concatenation tests/phone-machines.test/init/01.js
// makes for the split realm (the access module resolves helpers off the pool module one way).
const PHONE_SHARED_SOURCE = [
  phoneProductSource('js', 'machine-pool-shared.js'),
  phoneProductSource('js', 'machine-access-shared.js'),
  phoneProductSource('js', 'machine-join-pool.js'),
].join('\n');

/** The page realm public/m/index.html builds, plus box-self.js — the one module the self-name chain resolves through. */
function mountPhoneMachinesRealm() {
  const context = {
    console, Promise, Number, Math, Object, Array, String, Boolean, JSON, Date, RegExp, isFinite: Number.isFinite, URL,
  };
  vm.createContext(context);
  for (const source of [
    phoneProductSource('js', 'machine-pool-hub-bridge.js'),
    PHONE_SHARED_SOURCE,
    phoneProductSource('js', 'machine-hub-presenter.js'),
    phoneProductSource('js', 'machine-hub-switch-words.js'),
    phoneProductSource('js', 'machines-view-model.js'),
    phoneProductSource('js', 'machines-switch-view.js'),
    phoneProductSource('js', 'machines-card-html.js'),
  ]) {
    vm.runInContext(source, context);
  }
  // public/m/index.html loads box-self.js immediately before the page module; the self-name chain resolves
  // through it (machines.js reads `root.CTMBoxSelf.selfName`).
  vm.runInContext(SELF_SOURCE, context, { filename: 'm/box-self.js' });
  vm.runInContext(phoneProductSource('m', 'machines.js'), context, { filename: 'm/machines.js' });
  assert.ok(context.CtmPhoneMachines && typeof context.CtmPhoneMachines.create === 'function',
    'public/m/machines.js publishes CtmPhoneMachines');
  return context.CtmPhoneMachines;
}

test('the Machines self entry names THIS machine through the one self-name chain', () => {
  const api = mountPhoneMachinesRealm();
  const surface = api.create({ esc: String, now: () => 0, api: () => Promise.reject(new Error('no transport in this spec')), toast: () => {} });
  surface.state.selfInstanceId = '';
  surface.state.self = null;

  // The name the standup snapshot carries is what the reload/return path used to lose.
  surface.state.standupSelf = { instanceId: 'linux-box-07', displayName: 'linux-box-07', os: 'linux' };
  surface.state.selfSettings = { displayName: '', favorite: 0, hidden: 0 };
  const named = String(surface.selfCardHtml());
  assert.match(named, /value="linux-box-07"/, 'the self entry input names the serving machine');
  assert.match(named, /aria-label="linux-box-07 name"/, 'and so does its accessible label');

  // With no name anywhere, the machine-generic label is the last resort (never an empty title).
  surface.state.standupSelf = null;
  const unnamed = String(surface.selfCardHtml());
  assert.match(unnamed, /value="This computer"/, 'an unnamed machine keeps the generic label');
  assert.match(unnamed, /aria-label="This computer name"/);

  // /api/machine-self's own name still wins when the snapshot has nothing (the earlier behaviour).
  surface.state.standupSelf = null;
  surface.state.selfSettings = { displayName: 'linux-box-09', favorite: 0, hidden: 0 };
  assert.match(String(surface.selfCardHtml()), /value="linux-box-09"/);
});

/* ================================================================================================
 * No two chips may show the same visible label
 * (the duplicate host-named chip: two CTM instances on ONE host both name themselves by the host).
 * The suffix is taken from each box's OWN data — its dial url's port, then its url host, then its short
 * instance id — so nothing special-cases a machine or a person. Generic names only: `linux-box-07`
 * (the file's BOX_A) is a Linux host name on purpose; no real hostname, no `*.local`.
 * ============================================================================================== */

const peerMachine = (instanceId, displayName, url) => ({ instanceId, displayName, url, health: 'reachable' });

test('the self chip and a same-named peer on another port get two distinct labels', () => {
  const cards = [placeholderCard('t1'), remoteCard('p1', 'dev-4830', BOX_A)];
  const machines = [peerMachine('dev-4830', BOX_A, 'http://127.0.0.1:4830')];
  const options = boxFilter.optionList(cards, machines, { selfLabel: BOX_A });
  assert.deepEqual(options.map((option) => option.label), [
    `${BOX_A} · this computer`,
    `${BOX_A} · port 4830`,
  ], 'the self chip says "this computer"; the peer names its own port');
  assert.equal(options[0].id, boxFilter.SELF_ID, 'this machine still sorts first');
  assert.equal(options[1].id, 'dev-4830');
  // The label rides the chip's title (its long-press tooltip) and its visible text, from ONE value.
  const html = boxFilter.renderHtml(options, null, esc);
  assert.match(html, /◈ linux-box-07 · this computer/);
  assert.match(html, /◈ linux-box-07 · port 4830/);
  assert.match(html, /title="Show only sessions on linux-box-07 · port 4830"/);
  assert.equal((html.match(/data-box-filter=/g) || []).length, 3, 'All boxes + the two boxes');
  assert.doesNotMatch(html, /\bMac\b/, 'the self chip never names an OS');
});

test('a three-way collision gives three distinct labels — ports when the host is shared', () => {
  const cards = [placeholderCard('t1'), remoteCard('p1', 'box-1', BOX_A), remoteCard('p2', 'box-2', BOX_A)];
  const machines = [peerMachine('box-1', BOX_A, 'http://127.0.0.1:4830'), peerMachine('box-2', BOX_A, 'http://127.0.0.1:4840')];
  const labels = boxFilter.optionList(cards, machines, { selfLabel: BOX_A }).map((option) => option.label);
  assert.equal(new Set(labels).size, labels.length, 'no two of the three read the same');
  assert.deepEqual(labels, [`${BOX_A} · this computer`, `${BOX_A} · port 4830`, `${BOX_A} · port 4840`]);
});

test('colliding boxes on DIFFERENT hosts fall back to the URL host', () => {
  const cards = [placeholderCard('t1'), remoteCard('p1', 'box-1', BOX_A), remoteCard('p2', 'box-2', BOX_A)];
  const machines = [peerMachine('box-1', BOX_A, 'http://box-a.example:4830'), peerMachine('box-2', BOX_A, 'http://box-b.example:4830')];
  assert.deepEqual(boxFilter.optionList(cards, machines, { selfLabel: BOX_A }).map((option) => option.label), [
    `${BOX_A} · this computer`, `${BOX_A} · box-a.example`, `${BOX_A} · box-b.example`,
  ]);
});

test('colliding boxes with no URL are numbered — an id is never a distinguishing word', () => {
  const cards = [remoteCard('r1', 'ctm-box-a-3456', BOX_A), remoteCard('r2', 'ctm-box-b-3456', BOX_A)];
  const labels = boxFilter.optionList(cards, []).map((option) => option.label);
  assert.deepEqual(labels, [`${BOX_A} · (2)`, `${BOX_A} · (3)`]);
  for (const label of labels) assert.equal(boxSelf.labelLib().looksLikeMachineId(label), false, `${label} is a name plus a number`);
  assert.doesNotMatch(labels.join(' '), /ctm-/, 'no id reaches a chip label');
});

test('a label no other chip shares is left exactly as it was', () => {
  const cards = [localCard('l1', BOX_A), remoteCard('r1', 'box-b', 'Box B')];
  const machines = [peerMachine('box-c', 'Box C', 'http://box-c.example:3456')];
  assert.deepEqual(boxFilter.optionList(cards, machines, { selfLabel: BOX_A }), [
    { id: boxFilter.SELF_ID, label: BOX_A, count: 1 },
    { id: 'box-b', label: 'Box B', count: 1 },
    { id: 'box-c', label: 'Box C', count: 0, away: true, health: 'reachable' },
  ], 'three distinct names: no chip gains a suffix');
});

test('uniqueChipLabels is pure and total (a blank label, a non-list, a missing bag)', () => {
  const self = { id: boxFilter.SELF_ID, label: BOX_A };
  const peer = { id: 'dev-4830', label: BOX_A };
  const urlById = new Map([['dev-4830', 'http://127.0.0.1:4830']]);
  const out = boxSelf.uniqueChipLabels([self, peer], { selfId: boxFilter.SELF_ID, urlById, shortId: boxFilter.shortBoxLabel });
  assert.deepEqual(out.map((option) => option.label), [`${BOX_A} · this computer`, `${BOX_A} · port 4830`]);
  assert.notEqual(out[0], self, 'a colliding entry is a NEW object — the option list is never mutated');
  assert.equal(self.label, BOX_A, 'the caller\'s own entry keeps its label');
  // The same call is total: no list, no bag, an empty label — none of them throws.
  assert.deepEqual(boxSelf.uniqueChipLabels(null), []);
  assert.deepEqual(boxSelf.uniqueChipLabels([{ id: 'x', label: '' }], {}), [{ id: 'x', label: '' }], 'a blank label is untouched');
  assert.deepEqual(boxSelf.urlParts('http://host.example:4830'), { host: 'host.example', port: '4830' });
  assert.deepEqual(boxSelf.urlParts('not a url'), { host: '', port: '' });
});
