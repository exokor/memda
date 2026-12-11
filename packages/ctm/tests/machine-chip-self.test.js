'use strict';

// @test-inputs: ../lib/remote-machine-catalog.js ../server/init/03.js ../public/m/app.js ../public/m/box-filter.js ../public/m/box-self.js ../public/js/core/session-commands.js ../public/js/core/01-util.js ../public/js/core/recent-machine-source.js ../lib/remote-machine-catalog/ ../lib/remote-machine-catalog/parts/02-last-good.js

//
// On a CTM that has at least one other machine, a mixed session list used to label only the BOX
// rows: the anchor stamped its own rows `machine:''` and both chip renderers drew nothing for
// them (one ◈ row, the rest blank). This change names the anchor's own box too —
// one name per box, on every row.
//
// What each case asserts, and why it is the seam it is:
// lib/remote-machine-catalog.js `mergeSessionRows` stamps every LOCAL row
// `machine:''` / `machineName:<selfName>` / `machineSelf:true`, while a remote row keeps the
// facts its own box sent — the anchor's name never leaks onto a box row, and the merged row
// is what the phone chip turns into `◈ box-a` (the end-to-end pair at the bottom).
// With ZERO machines the SAME array comes back and no key is added, so a single-machine
// install renders byte-for-byte as it did before this work.
// The phone chip (public/m/app.js `phoneMachineChip`): a self row draws the quieter
// `.machine-chip-self` span, a row with no `machineSelf` draws nothing, and the REMOTE output
// is the pre-change string, pinned verbatim below.
// The desktop twin (public/js/core/session-commands.js): the same three cases through
// `machineChipPresentation` and its HTML/node twins, plus — a self chip is DECORATION,
// so the capture-phase chip click opens no Machines card and leaves the event alone.
// The getter server/init/03.js wires is the canonical manifest display name, and a canonical
// build that THROWS yields '' and never throws. The `configureProduction({...})` argument
// object is EXTRACTED from the logical source and CALLED with stubbed collaborators, so a
// text-only edit (a comment mentioning selfName) cannot pass.
//
// Tier: unit. One node:test process, no port bound, no child process, nothing written outside the
// runner's temp world. Every fixture name is fake (box-a/box-b) — never a real hostname.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const catalog = require('../lib/remote-machine-catalog');
const { extractFunctionSource, readLogicalSource, maskStringsAndComments } = require('./helpers/source-slice');
const { REPO_ROOT, projectDirs } = require('../../../tools/lib-repo-layout');

const CTM_DIR = path.join(REPO_ROOT, projectDirs().ctm);
const read = (rel) => fs.readFileSync(path.join(CTM_DIR, rel), 'utf8');

/** This machine's own display name, as server/init/03.js's peer answers it. */
const SELF = 'box-a';
/** The one OTHER machine registered in these fixtures (its own id AND display name). */
const BOX = 'box-b';
const ANCHOR_ID = 'anchor-instance';

// ---------------------------------------------------------------------------------------------
// — the server-side stamp (lib/remote-machine-catalog.js)
// ---------------------------------------------------------------------------------------------

function machineRow(instanceId, overrides = {}) {
  return {
    instanceId,
    displayName: instanceId,
    url: `http://127.0.0.1:9/${instanceId}`,
    enabled: true,
    health: 'reachable',
    ...overrides,
  };
}

/**
 * The hermetic dependency set tests/remote-machine-catalog-pending.test.js uses: an injected registry
 * and link, no db, no port. `selfName` is the peer the production wiring supplies.
 */
function deps({ machines = [], rowsByMachine = {} } = {}) {
  return {
    registry: { listMachines: () => ({ machines, hubNetworkSuspect: false }) },
    link: {
      openLink: (row) => ({ machineInstanceId: row.instanceId }),
      requestSessionList: async (opened) => ({
        ok: true,
        rows: rowsByMachine[opened.machineInstanceId] || [],
        frame: {},
      }),
    },
    localSession: () => false,
    localInstanceId: () => ANCHOR_ID,
    ownerLineage: () => false,
    ledgerOwner: () => ({ exists: false, currentOwner: '' }),
    selfName: SELF,
    onChange: () => {},
    now: () => 1000,
    log: { warn() {}, error() {}, log() {} },
  };
}

/** A fresh catalog with one registered machine and one delivered box row. */
async function configuredWithBoxRow(localRows) {
  catalog._resetForTests();
  const d = deps({ machines: [machineRow(BOX)], rowsByMachine: { [BOX]: [{ id: 'box-sess-1', type: 'pty', status: 'running' }] } });
  catalog.configure(d);
  assert.equal((await catalog.fetchCatalog(BOX, d)).ok, true, 'the stubbed link delivered the box catalog');
  return { d, merged: catalog.mergeSessionRows(localRows, d) };
}

test('with one enabled machine every LOCAL row names its own box; the remote row keeps its own', async () => {
  const localRows = [{ id: 'local-1', title: 'anchor row' }];
  const { merged } = await configuredWithBoxRow(localRows);

  assert.equal(merged.length, 2, 'one local row + one box row');
  const local = merged[0];
  assert.equal(local.id, 'local-1');
  assert.equal(local.machine, '', 'the anchor is not a remote machine');
  assert.equal(local.machineName, SELF, 'the anchor names itself with the canonical display name');
  assert.equal(local.machineSelf, true, 'the self flag is what the chips key on');
  assert.equal(local.machineHealth, '', 'no health: this row is not a remote reach');
  assert.equal(local.title, 'anchor row', 'the row is copied, its own fields untouched');

  const remote = merged[1];
  assert.equal(remote.id, 'box-sess-1');
  assert.equal(remote.machine, BOX, 'a box row keeps the box that sent it');
  assert.equal(remote.machineName, BOX, 'and that box own name, never the anchor name');
  assert.notEqual(remote.machineSelf, true, 'a box row is never a self row');
});

test('the local stamp is a NEW object per row (the caller array is never mutated)', async () => {
  const original = { id: 'local-1', title: 'anchor row' };
  const localRows = [original];
  const { merged } = await configuredWithBoxRow(localRows);

  assert.notEqual(merged[0], original, 'the caller row object is not stamped in place');
  assert.deepEqual(Object.keys(original), ['id', 'title'], 'the caller own object gains nothing');
  assert.deepEqual(Object.keys(merged[0]).sort(),
    ['id', 'machine', 'machineHealth', 'machineName', 'machineSelf', 'title'].sort(),
    'the merged local row carries exactly the four routing fields plus its own');
});

test('with ZERO machines the SAME array comes back and no key is added', () => {
  catalog._resetForTests();
  const d = deps({ machines: [] });
  catalog.configure(d);
  const localRows = [{ id: 'local-1', title: 'anchor row' }];

  const merged = catalog.mergeSessionRows(localRows, d);
  assert.equal(merged, localRows, 'same reference — a single-machine install is unchanged');
  assert.deepEqual(Object.keys(merged[0]), ['id', 'title'], 'no machine/machineName/machineSelf key is stamped');
});

test('a registered-but-DISABLED machine is not a machine — the array still comes back untouched', () => {
  catalog._resetForTests();
  const d = deps({ machines: [machineRow(BOX, { enabled: false })] });
  catalog.configure(d);
  const localRows = [{ id: 'local-1' }];

  assert.equal(catalog.mergeSessionRows(localRows, d), localRows);
  assert.equal(Object.prototype.hasOwnProperty.call(localRows[0], 'machineSelf'), false);
});

// ---------------------------------------------------------------------------------------------
// — the phone chip (public/m/app.js)
// ---------------------------------------------------------------------------------------------

/**
 * The real `esc` + `phoneMachineFacts` + `phoneMachineChip`, sliced out of the shipped phone app and
 * run with an EMPTY `window`, so the phone's own escape fallback (not a page-provided escHtml) is
 * under test.
 */
function loadPhoneChip() {
  const src = read(path.join('public', 'm', 'app.js'));
  const parts = ['esc', 'phoneMachineFacts', 'phoneMachineChip']
    .map((name) => extractFunctionSource(src, name).text);
  require('../public/m/box-filter'); // the page loads box-filter.js before app.js; it defines globalThis.CTMBoxFilter
  // eslint-disable-next-line no-new-func
  return new Function('window', `${parts.join('\n')}\nreturn phoneMachineChip;`)({});
}

// The pre-change string for this fixture, captured by running the old function body (git HEAD's
// public/m/app.js) against the same row: a box row must render byte-identically after this work.
const REMOTE_ROW = { id: 'box-sess-1', machine: BOX, machineName: BOX, machineHealth: 'reachable' };
const REMOTE_CHIP_BEFORE = `<span class="machine-chip" title="Runs on box-b" aria-label="Runs on box-b"`
  + ` data-machine-name="box-b" data-machine-health="reachable">◈ box-b</span>`;

test('a self row draws the quieter self chip, with the (this machine) title', () => {
  const chip = loadPhoneChip();
  assert.equal(
    chip({ id: 'local-1', machine: '', machineName: SELF, machineHealth: '', machineSelf: true }),
    `<span class="machine-chip machine-chip-self" title="Runs on box-a (this machine)"`
    + ` aria-label="Runs on box-a (this machine)" data-machine-name="box-a" data-machine-health="">◈ box-a</span>`,
  );
});

test('the snake_case twin of the flag works, and a self row without a name draws nothing', () => {
  const chip = loadPhoneChip();
  assert.match(chip({ machine: '', machine_name: SELF, machine_self: true }), /class="machine-chip machine-chip-self"/);
  // The stamp can only be real with a name: an empty self name renders no chip at all.
  assert.equal(chip({ machine: '', machineName: '', machineSelf: true }), '');
});

test('a remote row is byte-identical to its pre-change render', () => {
  assert.equal(loadPhoneChip()(REMOTE_ROW), REMOTE_CHIP_BEFORE);
});

test('a local row with no machineSelf renders nothing (the pre-hub behaviour)', () => {
  const chip = loadPhoneChip();
  assert.equal(chip({ id: 'local-1', title: 'anchor row' }), '');
  assert.equal(chip({ machine: '', machineName: SELF, machineHealth: '' }), '', 'a name alone is not a self row');
});

test('a self name is escaped, never injected into the markup', () => {
  const html = loadPhoneChip()({ machine: '', machineName: 'box-a<b>', machineSelf: true });
  assert.match(html, /data-machine-name="box-a&lt;b&gt;"/);
  assert.match(html, /◈ box-a&lt;b&gt;<\/span>$/);
  assert.doesNotMatch(html, /<b>/);
});

test('+: the anchor own merged row is what the phone renders as ◈ box-a', async () => {
  const { merged } = await configuredWithBoxRow([{ id: 'local-1', title: 'anchor row' }]);
  const html = loadPhoneChip()(merged[0]);
  assert.match(html, /class="machine-chip machine-chip-self"/);
  assert.match(html, /◈ box-a</);
  assert.equal(loadPhoneChip()(merged[1]), REMOTE_CHIP_BEFORE, 'the box row beside it is unchanged');
});

// ---------------------------------------------------------------------------------------------
// — the desktop twin (public/js/core/session-commands.js)
// ---------------------------------------------------------------------------------------------

/** A DOM element stand-in with exactly what the chip builders touch. */
function fakeElement(tag) {
  const classes = new Set();
  const el = {
    tagName: String(tag).toUpperCase(),
    dataset: {},
    title: '',
    textContent: '',
    attributes: {},
    classList: {
      contains: (name) => classes.has(name),
      toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name); },
      add: (name) => classes.add(name),
    },
    set className(value) { el._className = String(value); for (const name of String(value).split(/\s+/)) if (name) classes.add(name); },
    get className() { return el._className || ''; },
    setAttribute(name, value) { el.attributes[name] = String(value); },
  };
  return el;
}

/**
 * The real presenter + its two twins + the click guard, sliced from the shipped desktop file, with
 * the real `escHtml` (public/js/core/01-util.js) and a recording navTo/machinesPageRevealCard.
 */
function loadDesktopChip({ injectAge = true } = {}) {
  const src = read(path.join('public', 'js', 'core', 'session-commands.js'));
  const util = read(path.join('public', 'js', 'core', '01-util.js'));
  // The chip names a stand-in row's age with the SHIPPED house formatter
  // (public/js/core/recent-machine-source.js, loaded by public/index.html after session-commands.js),
  // sliced with its three unit constants exactly as the page supplies them — the harness follows the
  // page rather than re-implementing the formatter. `injectAge:false` omits it, which is the guard's
  // failure path: a harness (or page) without the formatter must fall back to the plain title.
  const ageSrc = read(path.join('public', 'js', 'core', 'recent-machine-source.js'));
  const ageUnits = injectAge ? ageSrc.match(/^const FLEET_STATUS_UNIT_[A-Z]+ = \d+;$/gm).join('\n') : '';
  const ageFn = injectAge ? extractFunctionSource(ageSrc, 'relativeAge').text : '';
  const parts = ['sessionMachineFacts', 'machineChipPresentation', '_machineRowId', 'machineChipHtml', 'machineSessionChipNode',
    'machineChipMachineId', 'machineChipOpen', 'machineChipClick']
    .map((name) => extractFunctionSource(src, name).text);
  const calls = { nav: [], reveal: [] };
  const navTo = (page, options) => { calls.nav.push([page, options]); };
  const machinesPageRevealCard = (id, name) => { calls.reveal.push([id, name]); return true; };
  // eslint-disable-next-line no-new-func
  const api = new Function('document', 'navTo', 'machinesPageRevealCard',
    `${extractFunctionSource(util, 'escHtml').text}\nconst MACHINE_HEALTH_UNREACHABLE = 'unreachable';\n${ageUnits}\n${ageFn}\n`
    + `${parts.join('\n')}\nreturn { sessionMachineFacts, machineChipPresentation, machineChipHtml, machineSessionChipNode, machineChipClick };`,
  )({ createElement: (tag) => fakeElement(tag) }, navTo, machinesPageRevealCard);
  return { ...api, calls };
}

/** A chip element stand-in: `closest('.machine-chip')` resolves to itself, anything else to null. */
function chipElement(dataset) {
  const chip = { dataset, closest: (selector) => (selector === '.machine-chip' ? chip : null) };
  return chip;
}

test('a self row presents as the quiet chip; a local row still presents as nothing', () => {
  const chip = loadDesktopChip();
  assert.deepEqual(
    chip.machineChipPresentation({ id: 'local-1', machine: '', machineName: SELF, machineSelf: true }),
    { machine: '', name: SELF, health: '', unreachable: false, self: true, title: 'Runs on box-a (this machine)', label: '◈ box-a' },
  );
  assert.equal(chip.machineChipPresentation({ machine: '' }), null);
  assert.equal(chip.machineChipPresentation({ machine: '', machineName: SELF }), null, 'a name alone is not a self row');
  assert.equal(chip.machineChipPresentation({ machine: '', machineSelf: true }), null, 'a flag alone is not a self row');
});

test('a remote row presents exactly as before, plus self:false', () => {
  const view = loadDesktopChip().machineChipPresentation(REMOTE_ROW);
  assert.deepEqual(view,
    { machine: BOX, name: BOX, health: 'reachable', unreachable: false, self: false, title: 'Runs on box-b', label: '◈ box-b' });
});

test('the HTML twin renders class machine-chip-self, and the node twin matches it', () => {
  const chip = loadDesktopChip();
  const html = chip.machineChipHtml({ _id: 'local-1', machine: '', machineName: SELF, machineSelf: true });
  assert.equal(html,
    `<span class="machine-chip machine-chip-self" title="Runs on box-a (this machine)"`
    + ` aria-label="Runs on box-a (this machine)" data-session-id="local-1" data-machine-id="" data-machine-self="1"`
    + ` data-machine-name="box-a" data-machine-health="">◈ box-a</span>`);

  const node = chip.machineSessionChipNode({ _id: 'local-1', machine: '', machineName: SELF, machineSelf: true }, 'local-1');
  assert.equal(node.className, 'machine-chip machine-chip-self');
  assert.equal(node.dataset.machineSelf, '1');
  assert.equal(node.dataset.machineId, '');
  assert.equal(node.textContent, '◈ box-a');
  assert.equal(node.title, 'Runs on box-a (this machine)');
  assert.equal(node.dataset.sessionId, 'local-1');
});

test('the HTML twin of a REMOTE row is byte-identical to its pre-change render', () => {
  const html = loadDesktopChip().machineChipHtml({ _id: 'box-sess-1', ...REMOTE_ROW });
  assert.equal(html,
    `<span class="machine-chip" title="Runs on box-b" aria-label="Runs on box-b" data-session-id="box-sess-1"`
    + ` data-machine-id="box-b" data-machine-name="box-b" data-machine-health="reachable">◈ box-b</span>`);
});

test('an unreachable row WITH lastKnownAt names the age; without it the title is byte-identical', () => {
  const chip = loadDesktopChip();
  const THREE_DAYS = 3 * 24 * 60 * 60 * 1000;
  const stale = { machine: BOX, machineName: BOX, machineHealth: 'unreachable', lastKnownAt: Date.now() - THREE_DAYS };

  const aged = chip.machineChipPresentation(stale);
  assert.equal(aged.title, `Runs on ${BOX} — unreachable (last known state from 3 d ago)`, 'the age is named');
  assert.equal(aged.label, `⚠ ${BOX}`, 'the label is unchanged');
  // The presentation object keeps exactly its seven keys — the stamp is an input, never an output.
  assert.deepEqual(aged, {
    machine: BOX, name: BOX, health: 'unreachable', unreachable: true, self: false,
    title: `Runs on ${BOX} — unreachable (last known state from 3 d ago)`, label: `⚠ ${BOX}`,
  });

  const plain = chip.machineChipPresentation({ machine: BOX, machineName: BOX, machineHealth: 'unreachable' });
  assert.equal(plain.title, `Runs on ${BOX} — unreachable (showing its last known state)`, 'no stamp ⇒ the pre-change title');
  assert.equal(plain.label, `⚠ ${BOX}`, 'the label is unchanged');
  // A reachable row never shows an age, even if a stale stamp rode along with it.
  const live = chip.machineChipPresentation({ ...stale, machineHealth: 'reachable' });
  assert.equal(live.title, `Runs on ${BOX}`, 'a reachable row is untouched');
});

test('without the house formatter in scope the guard falls back to the plain title (never throws)', () => {
  const chip = loadDesktopChip({ injectAge: false });
  const view = chip.machineChipPresentation({ machine: BOX, machineName: BOX, machineHealth: 'unreachable', lastKnownAt: Date.now() - 3 * 24 * 60 * 60 * 1000 });
  assert.equal(view.title, `Runs on ${BOX} — unreachable (showing its last known state)`);
  assert.equal(view.label, `⚠ ${BOX}`);
});

test('a click on a SELF chip opens no Machines card and leaves the event alone', () => {
  const chip = loadDesktopChip();
  const selfChip = chipElement({ machineId: '', machineName: SELF, machineSelf: '1' });
  let stops = 0;
  let prevents = 0;
  const handled = chip.machineChipClick({ target: selfChip, stopPropagation: () => { stops += 1; }, preventDefault: () => { prevents += 1; } });

  assert.equal(handled, false, 'the guard in machineChipClick returns false for a self chip');
  assert.deepEqual(chip.calls.nav, [], 'no Machines-page navigation');
  assert.deepEqual(chip.calls.reveal, [], 'no card reveal either');
  assert.equal(stops, 0, 'the row own click still runs — the chip is decoration');
  assert.equal(prevents, 0);
});

test('a click on a BOX chip still opens that machine card (unchanged)', () => {
  const chip = loadDesktopChip();
  const boxChip = chipElement({ machineId: BOX, machineName: BOX, machineHealth: 'reachable' });
  let stops = 0;
  const handled = chip.machineChipClick({ target: boxChip, stopPropagation: () => { stops += 1; }, preventDefault: () => {} });

  assert.equal(handled, true);
  assert.deepEqual(chip.calls.nav, [['machines', { revealMachine: BOX, revealMachineName: BOX }]]);
  assert.equal(stops, 1, 'the box chip still wins over the row');
});

// ---------------------------------------------------------------------------------------------
// — the production wiring, read out of server/init/03.js
// ---------------------------------------------------------------------------------------------

const CATALOG_INIT_ENTRY = path.join('server', 'init', '03.js');
const CATALOG_INIT_SOURCE = readLogicalSource(CATALOG_INIT_ENTRY, { root: CTM_DIR });

/** The balanced slice starting at `openIndex` (comments/strings masked for the scan only). */
function sliceBalanced(source, masked, openIndex) {
  let depth = 0;
  for (let index = openIndex; index < masked.length; index += 1) {
    if (masked[index] === '{') depth += 1;
    else if (masked[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(openIndex, index + 1);
    }
  }
  throw new Error(`unbalanced object literal at ${openIndex}`);
}

/** The literal argument object of server/init/03.js's `configureProduction(` call. */
function catalogConfigureArgumentSource() {
  const masked = maskStringsAndComments(CATALOG_INIT_SOURCE);
  const marker = 'S.remoteMachineCatalog.configureProduction(';
  const callIndex = masked.indexOf(marker);
  assert.ok(callIndex >= 0, 'server/init/03.js calls S.remoteMachineCatalog.configureProduction(');
  assert.equal(masked.indexOf(marker, callIndex + marker.length), -1,
    'exactly one configureProduction call — a second one would clobber the peers (_wired is replaced wholesale)');
  const openParen = masked.indexOf('(', callIndex);
  const openBrace = masked.indexOf('{', openParen);
  assert.ok(openBrace > openParen, 'the call passes a peers object literal');
  return sliceBalanced(CATALOG_INIT_SOURCE, masked, openBrace);
}

/**
 * Evaluate the production peers with stubbed collaborators — `refreshSession._buildInstanceManifest`
 * stands in for the canonical build the real boot resolves lazily.
 *
 * A `require` rooted at the product file is supplied too: the `selfName` getter resolves
 * `lib/machine-self` through server/init/03.js's own module scope, so the
 * eval needs that resolver — `new Function` has no ambient `require` of its own.
 */
const productRequire = createRequire(path.join(CTM_DIR, CATALOG_INIT_ENTRY));

function productionPeers({ buildInstanceManifest }) {
  // eslint-disable-next-line no-new-func
  const factory = new Function('S', 'refreshSession', 'require', `"use strict"; return (${catalogConfigureArgumentSource()});`);
  return factory(
    { _ctmStartTime: Date.now() - 60_000 },
    { _buildInstanceManifest: buildInstanceManifest },
    productRequire,
  );
}

test('the booted peers carry selfName, which answers the canonical manifest display name', () => {
  const built = [];
  const peers = productionPeers({
    buildInstanceManifest: (memdaStatus, uptimeSeconds) => {
      built.push({ memdaStatus, uptimeSeconds });
      return { executionHost: { displayName: SELF } };
    },
  });

  assert.equal(typeof peers.selfName, 'function', 'configureProduction({ selfName }) is wired in 03.js');
  assert.equal(typeof peers.localInstanceId, 'function', 'the pre-existing peers are untouched');
  assert.equal(typeof peers.onChange, 'function');

  assert.equal(peers.selfName(), SELF, 'the canonical display name is what a local row is stamped with');
  assert.equal(built.length, 1, 'exactly one canonical build per call');
  assert.equal(built[0].memdaStatus, null, 'the same (null, uptime) call 13.js makes');
  assert.equal(Number.isInteger(built[0].uptimeSeconds), true, 'the uptime comes from S._ctmStartTime');
});

test('a canonical build that THROWS yields \'\' and never throws', () => {
  const peers = productionPeers({ buildInstanceManifest: () => { throw new Error('canonical build unavailable'); } });
  let name = null;
  assert.doesNotThrow(() => { name = peers.selfName(); });
  assert.equal(name, '', 'a failed build leaves the local rows unnamed, never a failed list');
});

test('a manifest with no display name yields \'\' (and a bare object never throws)', () => {
  assert.equal(productionPeers({ buildInstanceManifest: () => ({}) }).selfName(), '');
  assert.equal(productionPeers({ buildInstanceManifest: () => null }).selfName(), '');
  assert.equal(productionPeers({ buildInstanceManifest: () => ({ executionHost: {} }) }).selfName(), '');
});

test('a manifest display name that is not a string is stringified, never thrown at the caller', () => {
  assert.equal(productionPeers({ buildInstanceManifest: () => ({ executionHost: { displayName: 42 } }) }).selfName(), '42');
});

// ---------------------------------------------------------------------------------------------
// box-filter.js — the phone box chips fold a machine's several registry rows onto one canonical
// id, plus the honest empty state. Kept in this machine-chip test file: the
// same block would push tests/phone-box-filter.test.js past its 1500-line file-size cap.
// ---------------------------------------------------------------------------------------------

const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'box-filter.js'), 'utf8');
const BOX_SELF_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'box-self.js'), 'utf8');
const APP_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'app.js'), 'utf8');
const boxFilter = require('../public/m/box-filter');
// The box-identity helpers public/m/box-filter.js re-exports (`labelLib`), needed by the owner-report chip
// case moved here from tests/phone-box-filter.test.js when that file crossed its 1500-line cap.
const boxSelf = require('../public/m/box-self');

/** A box-owned card, field for field the hub relays (app.js phoneMachineFacts). */
const remoteCard = (id, machine, name) => ({ id, meta: { machine, machineName: name, machineHealth: 'reachable' } });

/** A local (this-machine) card, field for field the hub relays (app.js phoneMachineFacts). */
const localCard = (id, name) => ({ id, meta: { machine: '', machineName: name, machineSelf: !!name } });

/** The page's own escape (public/m/box-filter.js ships one); copied, not exported, for the moved case. */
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

/** box-self.js then box-filter.js into a realm that only has the window global, as the page loads them. */
function loadAsClassicScript(options = {}) {
  const sandbox = { console };
  sandbox.window = sandbox;
  if (options.localStorage !== undefined) sandbox.localStorage = options.localStorage;
  const context = vm.createContext(sandbox);
  vm.runInContext(BOX_SELF_SOURCE, context, { filename: 'box-self.js' });
  vm.runInContext(SOURCE, context, { filename: 'box-filter.js' });
  return sandbox.CTMBoxFilter;
}

/* ================================================================================================
 * — one machine, several registry rows; and the honest empty state.
 *
 * The phone drew TWO chips for ONE machine: a re-mint left a live row and a stale prior row of the
 * SAME machine ("box-a (ctm-…-3456)" beside "box-a (ctm-…-1a2c9c)"). Their labels collide, so
 * `uniqueChipLabels` appended the id (which is why the id showed), ordering put the stale away row
 * first, and tapping it listed nothing ("Nothing running") while the live chip sat off-screen.
 *
 * `public/m/box-filter.js` folds the rows the DATA says are one machine (a shared non-empty
 * `memberKeyFingerprint`, or a prior id one row lists for the other) onto ONE canonical id; item 7
 * additionally hides a card-less unreachable row the hub has not seen for a day (or never). app.js's
 * wiring is pinned by source (it sits at its file-size freeze). Made-up ids and names only.
 * ============================================================================================== */

const FOLD_FP = 'a1b2c3d4e5f60718'; // a pinned member-key digest -> one machine
const FOLD_LIVE = 'ctm-example-box-1-3456';
const FOLD_STALE = 'ctm-example-box-1-3456-1a2c9c';
const FOLD_NAME = 'box-a';

/** The owner's exact live shape: one live box-a row and a stale prior row of the SAME machine. */
function foldRows() {
  return [
    { instanceId: FOLD_LIVE, displayName: `${FOLD_NAME} (${FOLD_LIVE})`, baseDisplayName: FOLD_NAME, health: 'reachable', memberKeyFingerprint: FOLD_FP, lastSeenAt: 2000 },
    { instanceId: FOLD_STALE, displayName: `${FOLD_NAME} (${FOLD_STALE})`, baseDisplayName: FOLD_NAME, health: 'unreachable', memberKeyFingerprint: FOLD_FP, lastSeenAt: 1000 },
  ];
}

test('cards under a machine\'s previous id fold into its live chip — one chip, both sets of cards', () => {
  const machines = foldRows().map((machine) => ({ ...machine, lastSeenAt: undefined })); // no clock help: health alone decides
  const cards = [
    remoteCard('old-1', FOLD_STALE, FOLD_NAME), remoteCard('old-2', FOLD_STALE, FOLD_NAME),
    remoteCard('new-1', FOLD_LIVE, FOLD_NAME), remoteCard('new-2', FOLD_LIVE, FOLD_NAME), remoteCard('new-3', FOLD_LIVE, FOLD_NAME),
  ];
  const options = boxFilter.optionList(cards, machines);
  assert.deepEqual(options, [{ id: FOLD_LIVE, label: FOLD_NAME, count: 5 }],
    'exactly ONE chip for the machine, under the reachable id, counting BOTH id sets');
  // The tap lists both sets, whichever id it names — including the remembered (folded) old id.
  assert.deepEqual(boxFilter.filterCards(cards, FOLD_LIVE, machines).map((card) => card.id).sort(),
    ['new-1', 'new-2', 'new-3', 'old-1', 'old-2']);
  assert.deepEqual(boxFilter.filterCards(cards, FOLD_STALE, machines).map((card) => card.id).sort(),
    ['new-1', 'new-2', 'new-3', 'old-1', 'old-2'], 'the folded id filters under the canonical chip');
  assert.equal(boxFilter.resolveSelection(cards, FOLD_STALE, machines), FOLD_LIVE,
    'a remembered selection naming the folded id resolves to the canonical id');
  assert.equal(boxFilter.matches(cards[0], FOLD_STALE, machines), true, 'matches agrees with the fold');
  assert.equal(boxFilter.matches(cards[2], FOLD_STALE, machines), true);
  assert.equal(options.some((option) => option.id === FOLD_STALE), false, 'the stale row never draws its own chip');
});

test('owner shape: the stale away row is GONE; the live chip lists the 52-style cards', () => {
  const machines = foldRows();
  const cards = [];
  for (let i = 0; i < 52; i += 1) cards.push(remoteCard(`s${i}`, FOLD_LIVE, FOLD_NAME)); // the live chip's cards
  // A second, unrelated box keeps the control on offer (more than one chip).
  machines.push({ instanceId: 'ctm-other-9999', displayName: 'Other', baseDisplayName: 'Other', health: 'reachable', memberKeyFingerprint: 'ffffffffffffffff' });
  cards.push(remoteCard('o1', 'ctm-other-9999', 'Other'));

  const options = boxFilter.optionList(cards, machines);
  const dd = options.filter((option) => option.id === FOLD_LIVE || option.id === FOLD_STALE);
  assert.deepEqual(dd, [{ id: FOLD_LIVE, label: FOLD_NAME, count: 52 }], 'one box-a chip, no away row for the stale id');
  assert.equal(options.some((option) => option.away && String(option.id).includes('1a2c9c')), false,
    'the stale row is never an away chip');
  assert.deepEqual(boxFilter.uncoveredBoxes(cards, machines), [],
    'a machine that is reachable under its live id is COVERED, so no "away" debt');
  assert.equal(boxFilter.filterCards(cards, FOLD_LIVE, machines).length, 52, 'the live chip lists all 52');
});

test('+: two rows of ONE machine (a live row and an `old` one) fold to ONE "box-a" chip counting both', () => {
  // The owner's report through the FOLD path: both box-a rows carry the SAME memberKeyFingerprint, so the
  // data says they are one machine; the stale row is ALSO labelRole:'old'. This phone is coordinator.
  // Before the merge the fingerprint-carrying rows did NOT fold under the `old` hide, and the phone drew
  // two box-a chips (one an id-suffixed away row) or dropped the stale row's session from the count.
  const machines = [
    { instanceId: FOLD_LIVE, ownerLabel: FOLD_NAME, displayName: FOLD_NAME, labelRole: 'primary', health: 'reachable', memberKeyFingerprint: FOLD_FP, lastSeenAt: 2000 },
    { instanceId: FOLD_STALE, ownerLabel: FOLD_NAME, displayName: FOLD_NAME, labelRole: 'old', health: 'unreachable', memberKeyFingerprint: FOLD_FP, lastSeenAt: 1000 },
  ];
  const cards = [
    remoteCard('r-live', FOLD_LIVE, FOLD_NAME), // one session on the live row
    remoteCard('r-stale', FOLD_STALE, FOLD_NAME), // one on the stale prior row — it counts under the ONE chip
    { id: 'self-1', meta: { machine: '', machineName: 'coordinator', machineSelf: true } },
  ];
  const options = boxFilter.optionList(cards, machines, { selfLabel: 'coordinator' });
  assert.deepEqual(options, [
    { id: boxFilter.SELF_ID, label: 'coordinator', count: 1 },
    { id: FOLD_LIVE, label: FOLD_NAME, count: 2 },
  ], 'exactly TWO chips: this phone (coordinator) and ONE box-a counting BOTH rows\' sessions');
  assert.equal(options.filter((option) => option.label === FOLD_NAME).length, 1, 'never two box-a chips');
  // The `old` hide and the fold agree: the stale row draws no chip of its own and no away chip.
  assert.equal(options.some((option) => option.id === FOLD_STALE || option.away), false,
    'the stale id is folded, not a separate away chip');
  // An id is a DOM token, never the owner text — no chip label carries `ctm-`.
  for (const option of options) assert.doesNotMatch(String(option.label), /ctm-/, `${option.label} is a name`);
  const esc = (value) => String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const html = boxFilter.renderHtml(options, null, esc);
  assert.match(html, /◈ box-a</); assert.match(html, /◈ coordinator</, 'the chips carry names');
  assert.doesNotMatch(html, /box-filter-chip-label">[^<]*ctm-|title="[^"]*ctm-/, 'no chip label and no title draws an id');
  // Tapping the canonical id OR the remembered stale id lists BOTH rows' cards — the count is honest.
  assert.deepEqual(boxFilter.filterCards(cards, FOLD_LIVE, machines).map((card) => card.id).sort(), ['r-live', 'r-stale']);
  assert.deepEqual(boxFilter.filterCards(cards, FOLD_STALE, machines).map((card) => card.id).sort(), ['r-live', 'r-stale']);
  assert.deepEqual(boxFilter.uncoveredBoxes(cards, machines), [], 'a reachable machine is covered, not a debt');
});

// Moved here from tests/phone-box-filter.test.js (which crossed its 1500-line cap); it is the same
// owner-report chip case, sharing this file's boxFilter/remoteCard helpers, plus localCard/esc above.
test('the owner\'s report — a chip reads the box NAME, and a stale duplicate is hidden', () => {
  // The reported phone: two box-a rows (one live, one the server's `(old)` duplicate) and this machine,
  // whose own name is coordinator. Before a chip read "box-a (ctm-hub-alpha-…-1a2c9c)".
  const machines = [
    { instanceId: 'ctm-hub-alpha-3456', ownerLabel: 'box-a', displayName: 'box-a', labelRole: 'primary', health: 'reachable' },
    { instanceId: 'ctm-hub-alpha-3456-1a2c9c', ownerLabel: 'box-a', displayName: 'box-a', labelRole: 'old', health: 'unreachable' },
  ];
  const cards = [localCard('l1', 'coordinator'), remoteCard('r1', 'ctm-hub-alpha-3456', 'box-a')];
  const options = boxFilter.optionList(cards, machines, { selfLabel: 'coordinator' });
  assert.deepEqual(options.map((o) => o.label), ['coordinator', 'box-a'], 'this machine first, then the box by its ownerLabel');
  assert.deepEqual(options.map((o) => o.id), [boxFilter.SELF_ID, 'ctm-hub-alpha-3456'],
    'the row marked labelRole "old" is hidden, and the id stays a DOM token');
  // The owner text is always a name — for a nameless peer with a hostname-style id too.
  const nameless = boxFilter.optionList([], [{ instanceId: 'ctm-hub-alpha-3456', health: 'reachable' }]);
  assert.deepEqual(nameless.map((o) => o.label), ['hub-alpha'], 'the id\'s own host is a name');
  for (const o of options.concat(nameless)) assert.equal(boxSelf.labelLib().looksLikeMachineId(o.label), false, `${o.label} is a name, not an id`);
  // The id is a DOM token only: neither a chip's text nor its title may carry one.
  const html = boxFilter.renderHtml(options, null, esc);
  assert.match(html, /◈ box-a</); assert.match(html, /◈ coordinator</, 'the drawn chips carry the names');
  assert.doesNotMatch(html, /box-filter-chip-label">[^<]*ctm-|title="[^"]*ctm-/, 'no chip label and no title draws an id');
  assert.deepEqual(boxFilter.uncoveredBoxes(cards, machines), [], 'the stale duplicate is not a missing box');
});

test('the grouping key is a shared NON-EMPTY fingerprint OR a self-listed prior id — nothing else', () => {
  // Different fingerprints: two machines, never folded.
  const different = [
    { instanceId: 'box-a', displayName: 'Box', health: 'reachable', memberKeyFingerprint: 'aaaaaaaaaaaaaaaa' },
    { instanceId: 'box-b', displayName: 'Box', health: 'reachable', memberKeyFingerprint: 'bbbbbbbbbbbbbbbb' },
  ];
  assert.deepEqual(boxFilter.optionList([], different).map((option) => option.id).sort(), ['box-a', 'box-b']);
  // EMPTY fingerprints do not group (an empty digest is "no evidence"), even with the same display name.
  const empty = [
    { instanceId: 'box-c', displayName: 'Box', health: 'reachable', memberKeyFingerprint: '' },
    { instanceId: 'box-d', displayName: 'Box', health: 'reachable' },
  ];
  assert.deepEqual(boxFilter.optionList([], empty).map((option) => option.id).sort(), ['box-c', 'box-d'],
    'a blank fingerprint is not a grouping key');
  // ALIAS fold: no fingerprint at all, but the live row names the old id as its prior id.
  const aliased = [
    { instanceId: 'new-id', displayName: 'Box', baseDisplayName: 'Box', health: 'reachable', priorInstanceId: 'old-id' },
    { instanceId: 'old-id', displayName: 'Box', baseDisplayName: 'Box', health: 'unreachable' },
  ];
  assert.deepEqual(boxFilter.optionList([], aliased).map((option) => option.id), ['new-id'], 'the alias link folds the pair');
  assert.equal(boxFilter.foldMachines([], aliased).canonicalIdOf.get('old-id'), 'new-id');
  // The reverse direction: the OLD row lists the new id as an alias too.
  const reverse = [
    { instanceId: 'new-id', displayName: 'Box', health: 'reachable' },
    { instanceId: 'old-id', displayName: 'Box', health: 'unreachable', aliases: ['new-id'] },
  ];
  assert.equal(boxFilter.foldMachines([], reverse).canonicalIdOf.get('old-id'), 'new-id');
});

test('canonical pick — reachable over unreachable, then most recent lastSeenAt, then the id a card names', () => {
  const bothReachable = [
    { instanceId: 'box-older', displayName: 'Box', health: 'reachable', memberKeyFingerprint: 'k', lastSeenAt: 1000 },
    { instanceId: 'box-newer', displayName: 'Box', health: 'reachable', memberKeyFingerprint: 'k', lastSeenAt: 5000 },
  ];
  assert.equal(boxFilter.foldMachines([], bothReachable).canonicalIdOf.get('box-older'), 'box-newer',
    'the most recently seen row is canonical');
  const tied = [
    { instanceId: 'box-x', displayName: 'Box', health: 'reachable', memberKeyFingerprint: 'k', lastSeenAt: 1000 },
    { instanceId: 'box-y', displayName: 'Box', health: 'reachable', memberKeyFingerprint: 'k', lastSeenAt: 1000 },
  ];
  const cards = [remoteCard('c1', 'box-y', 'Box')];
  assert.equal(boxFilter.foldMachines(cards, tied).canonicalIdOf.get('box-x'), 'box-y',
    'the id a card already names wins the final tie');
  assert.deepEqual(boxFilter.optionList(cards, tied), [{ id: 'box-y', label: 'Box', count: 1 }]);
});

test('a three-row chain folds to ONE canonical row, and this machine never folds', () => {
  const chain = [
    { instanceId: 'id-3', displayName: 'Box', health: 'reachable', memberKeyFingerprint: 'zzz' },
    { instanceId: 'id-2', displayName: 'Box', health: 'unreachable', memberKeyFingerprint: 'zzz' },
    { instanceId: 'id-1', displayName: 'Box', health: 'unreachable', memberKeyFingerprint: 'zzz' },
  ];
  assert.deepEqual(boxFilter.optionList([], chain).map((option) => option.id), ['id-3'], 'one chip for the whole chain');
  const selfy = [{ instanceId: boxFilter.SELF_ID, displayName: 'Box', health: 'reachable', memberKeyFingerprint: 'zzz' }];
  assert.equal(boxFilter.foldMachines([], selfy).canonicalIdOf.get(boxFilter.SELF_ID), boxFilter.SELF_ID);
});

/* ------------------------------------------------------------------------------------------------
 * item 7 — a card-less unreachable row the hub has not seen for a day (or never) draws no chip
 * ---------------------------------------------------------------------------------------------- */

const DAY = 24 * 60 * 60 * 1000;
const FIXED_NOW = 1_760_000_000_000;

test('item 7: a card-less unreachable row never seen (or stale for days) draws no chip of its own', () => {
  // Never seen: the minimal registry shape with no clock at all.
  const never = { instanceId: 'ctm-never-3456', displayName: 'Never Box', health: 'unreachable' };
  assert.deepEqual(boxFilter.optionList([], [never], { now: FIXED_NOW }), [],
    'a row with no lastSeenAt is never seen -> no chip (not even an away one)');
  assert.equal(boxFilter.shouldShow([], [never]), false, 'and a lone such row offers no control');
  // Seen, but days ago: stale noise.
  const stale = { instanceId: 'ctm-gone-3456', displayName: 'Gone Box', health: 'unreachable', lastSeenAt: FIXED_NOW - 3 * DAY };
  assert.deepEqual(boxFilter.optionList([], [stale], { now: FIXED_NOW }), [], 'a row last seen 3 days ago draws no chip');
  assert.equal(boxFilter.awayRowHidden(stale, false, FIXED_NOW), true, 'awayRowHidden says so');
  // ... but the status line still NAMES it, so the phone never silently forgets the box.
  assert.deepEqual(boxFilter.uncoveredBoxes([], [stale]).map((box) => box.id), ['ctm-gone-3456']);
  assert.equal(boxFilter.coverageNote(boxFilter.uncoveredBoxes([], [stale]), { query: false }), ' · Gone Box unreachable');
  // The boundary: exactly 24 h old is still inside the window (the rule is "older than").
  const edge = { instanceId: 'ctm-edge-3456', displayName: 'Edge Box', health: 'unreachable', lastSeenAt: FIXED_NOW - DAY };
  assert.equal(boxFilter.optionList([], [edge], { now: FIXED_NOW }).length, 1, 'exactly 24 h is not yet stale');
  assert.equal(boxFilter.optionList([], [edge], { now: FIXED_NOW + 1 }).length, 0, 'a millisecond later it is');
});

test('item 7: an unreachable row seen an hour ago keeps its away chip', () => {
  const fresh = { instanceId: 'ctm-away-3456', displayName: 'Away Box', health: 'unreachable', lastSeenAt: FIXED_NOW - 60 * 60 * 1000 };
  assert.deepEqual(boxFilter.optionList([], [fresh], { now: FIXED_NOW }),
    [{ id: 'ctm-away-3456', label: 'Away Box', count: 0, away: true, health: 'unreachable' }],
    'inside the 24 h window the away chip is honest, not noise');
  // A reachable box with no cards is UNAFFECTED whatever its clock says (item 7 is only for unreachable rows).
  const reachable = { instanceId: 'ctm-idle-3456', displayName: 'Idle Box', health: 'reachable' };
  assert.equal(boxFilter.optionList([], [reachable], { now: FIXED_NOW }).length, 1, 'a reachable empty box always shows');
  // A hidden row folded into a LIVE row changes nothing: the live chip owns the group (no id shown for it).
  const live = { instanceId: 'ctm-live-3456', displayName: 'Live Box', health: 'reachable', memberKeyFingerprint: 'g' };
  const hiddenStale = { instanceId: 'ctm-live-3456-old', displayName: 'Live Box', health: 'unreachable', memberKeyFingerprint: 'g', lastSeenAt: 0 };
  assert.deepEqual(boxFilter.optionList([], [live, hiddenStale], { now: FIXED_NOW }), [{ id: 'ctm-live-3456', label: 'Live Box', count: 0, away: true, health: 'reachable' }],
    'the group is one chip under the reachable canonical id');
});

/* ------------------------------------------------------------------------------------------------
 * — the honest empty state, wired through the RESOLVED selection
 * ---------------------------------------------------------------------------------------------- */

test('an UNREACHABLE selected box says so; a REACHABLE empty box keeps "Nothing running"', () => {
  const unreachable = [{ instanceId: 'ctm-sick-3456', displayName: 'Sick Box', baseDisplayName: 'Sick Box', health: 'unreachable' }];
  assert.equal(boxFilter.emptyStateFor('ctm-sick-3456', [], unreachable),
    "Can't reach Sick Box — its sessions can't be listed right now");
  assert.match(boxFilter.emptyStateFor('ctm-h-3456', [], [{ instanceId: 'ctm-h-3456', displayName: 'H', health: 'unhealthy' }]), /^Can't reach H —/);
  assert.match(boxFilter.emptyStateFor('ctm-u-3456', [], [{ instanceId: 'ctm-u-3456', displayName: 'U' }]), /^Can't reach U —/);
  // A REACHABLE box with genuinely zero sessions: '' — the caller's "Nothing running" is the truth.
  assert.equal(boxFilter.emptyStateFor('ctm-ok-3456', [], [{ instanceId: 'ctm-ok-3456', displayName: 'OK', health: 'reachable' }]), '');
  assert.equal(boxFilter.emptyStateFor('ctm-r-3456', [], [{ instanceId: 'ctm-r-3456', displayName: 'R', health: 'restarting' }]), '');
  // All boxes / this machine / nothing selected / an unknown id: never the reach line.
  assert.equal(boxFilter.emptyStateFor(null, [], unreachable), '');
  assert.equal(boxFilter.emptyStateFor(boxFilter.SELF_ID, [], unreachable), '');
  assert.equal(boxFilter.emptyStateFor('no-such-box', [], unreachable), '');
  // The reach line names the plain (un-suffixed) name; a nameless row falls back to the id's short form.
  assert.equal(boxFilter.emptyStateFor('ctm-Example-Box.local-3456', [], [{ instanceId: 'ctm-Example-Box.local-3456', health: 'unreachable' }]),
    "Can't reach Example-Box — its sessions can't be listed right now");
});

test('an empty state on a FOLDED stale id reads the canonical (live) row, never the stale one', () => {
  const machines = foldRows();
  assert.equal(boxFilter.emptyStateFor(FOLD_STALE, [], machines), '',
    'the fold makes the stale id the LIVE id (reachable) -> the caller keeps "Nothing running"');
  assert.equal(boxFilter.emptyStateFor('ctm-solo-3456', [], machines.concat([{ instanceId: 'ctm-solo-3456', displayName: 'Solo', health: 'unreachable' }])),
    "Can't reach Solo — its sessions can't be listed right now");
});

test('owner review: emptyStateForStored RESOLVES the remembered id first — a stale stored id answers "" (the bug)', () => {
  const gone = { instanceId: 'ctm-gone-3456', displayName: 'Gone Box', health: 'unreachable', lastSeenAt: Date.now() - 5 * DAY };
  const live = { instanceId: 'ctm-idle-3456', displayName: 'Idle Box', health: 'reachable' };
  const machines = [gone, live];
  const cards = [remoteCard('r1', 'ctm-idle-3456', 'Idle Box')];

  // The trap as it shipped: the RAW hidden id still speaks, even though the list would show every card.
  assert.equal(boxFilter.emptyStateFor('ctm-gone-3456', cards, machines),
    "Can't reach Gone Box — its sessions can't be listed right now", 'the raw id form is what the bug fed in');
  // item 7 hides the row, so the stored id is no longer an option; resolveSelection -> ALL (null).
  assert.equal(boxFilter.resolveSelection(cards, 'ctm-gone-3456', machines), null,
    'a hidden stored id resolves to All boxes');
  assert.equal(boxFilter.emptyStateForStored(cards, machines), '',
    'emptyStateForStored resolves FIRST: All boxes shows every card, so the honest empty text is \'\'');

  // The same through the REAL storage read, as app.js calls it.
  const api = loadAsClassicScript({ localStorage: memoryStorage({ [boxFilter.STORAGE_KEY]: JSON.stringify('ctm-gone-3456') }) });
  assert.equal(api.readSelection(), 'ctm-gone-3456', 'the remembered hidden id is what storage holds');
  assert.equal(api.resolveSelection(cards, api.readSelection(), machines), null, 'and it resolves to ALL');
  assert.equal(api.emptyStateForStored(cards, machines), '', 'so the empty state keeps the caller\'s default');

  // A remembered FOLDED id resolves to the live id (reachable) — also ''.
  const folded = loadAsClassicScript({ localStorage: memoryStorage({ [boxFilter.STORAGE_KEY]: JSON.stringify(FOLD_STALE) }) });
  assert.equal(folded.emptyStateForStored([], foldRows()), '', 'a folded stale id reads its live row -> ""');
});

test('.js wiring: both empty-state sites call emptyStateForStored (line-NEUTRAL, resolved selection)', () => {
  assert.equal((APP_SOURCE.match(/CTMBoxFilter\.mergeMachines\(state\.standupMachines, state\.machines\)/g) || []).length, 4,
    'the four snapshot-wheel sites are unchanged (the new calls alias the global as `B`, so no 5th literal joins)');
  assert.match(APP_SOURCE, /function homeCountEmptyText\(filter\) \{\s*const B = globalThis\.CTMBoxFilter; return \(B && B\.emptyStateForStored \? B\.emptyStateForStored\(/,
    'the count-filter empty line asks box-filter for the honest text, on the RESOLVED selection');
  assert.match(APP_SOURCE, /const boxEmpty = \(!cards\.length && B && B\.emptyStateForStored\) \? B\.emptyStateForStored\(/,
    'the bucket sections ask box-filter too, so the reach line reaches running/needs_you/recent');
  assert.equal(/B\.emptyStateFor\(B\.readSelection\(\)/.test(APP_SOURCE), false,
    'no call site feeds the RAW stored id to emptyStateFor any more');
  // The decision itself lives in box-filter.js, not app.js.
  assert.match(SOURCE, /function emptyStateForStored\(cards, machines\) \{/);
  assert.match(SOURCE, /function emptyStateFor\(selection, cards, machines\)/);
});

/* ================================================================================================
 * The server's standup `machines` builder carries the grouping field (so a phone with no
 * /api/machines read still folds) and the age (so item 7 can hide a stale row) — one-way only,
 * never the key, and both spread ONLY when present.
 * ============================================================================================== */

test('the standup machines builder publishes memberKeyFingerprint (a digest) and lastSeenAt, never the key', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'remote-machine-catalog', 'parts', '02-last-good.js'), 'utf8');
  assert.match(source, /memberKeyFingerprint: fingerprint/, 'the digest rides the standup machine entry');
  assert.match(source, /crypto\.createHash\('sha256'\)\.update\(key\)\.digest\('hex'\)\.slice\(0, 16\)/,
    'the digest is the 16-hex prefix, the same projection /api/machines publishes');
  assert.match(source, /\.\.\.\(lastSeenAt > 0 \? \{ lastSeenAt \} : \{\}\)/, 'lastSeenAt rides only when it is a real clock');
  assert.match(source, /const lastSeenAt = Number\(machine\.lastSeenAt\) \|\| 0;/, 'and a never-seen row publishes none');
  assert.doesNotMatch(source, /memberKey:/, 'the key itself is never put on a payload');
});
