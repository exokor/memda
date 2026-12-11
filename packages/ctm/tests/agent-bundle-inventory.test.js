'use strict';

/**
 * Classification coverage for lib/agent-bundle/inventory.js.
 *
 *   the five classification states, each produced by exactly its own rule, and NOTHING else
 *          (the fixture matrix below is ordered so every rule is reachable only from its own row).
 *   a copy CTM put on the box is never classified: `delegate` (the managed-skill installer's
 *          skill) and a pristine Codex install both drop out; an EDITED agent-bundle copy is the
 *          box's own work and IS classified.
 *   the base  `baseItemsFromManifest` reproduces `buildAgentBundle(...).items[].itemHash` for the same
 *          tree, so the hub classifies against a hash it can compare with its own build.
 *   the hasher  `itemHashOfDir` of the box's copy of a skill equals the hub's item hash for identical
 *          bytes (exec bits included) — the whole comparison the rules rest on.
 *
 * Everything runs against fixture homes and a fixture data dir under ONE mkdtemp; the real ~/.claude,
 * ~/.agents, ~/.codex and this machine's CTM data dir are never read or written. `homeDir`/`env` are
 * always passed explicitly (no top-level process.env mutation), and `now` is injected so
 * no assertion needs a sleep.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const inventory = require('../lib/agent-bundle/inventory');
const build = require('../lib/agent-bundle/build');
const { dirHash } = require('../lib/agent-bundle/codex-install');
const store = require('../lib/agent-bundle/store');
const installer = require('../lib/coding-cli-skill-installer');

const { BOX_SKILL_STATES, classifyBoxSkills, baseItemsFromManifest, itemHashOfDir, readBoxInventory } = inventory;
const MARKER_FILE = installer._internals.MARKER_FILE;
const INSTALLER_SOURCE = 'ctm-coding-cli-skill-installer'; // lib/coding-cli-skill-installer.js SOURCE
const AGENT_BUNDLE_SOURCE = 'agent-bundle'; // lib/agent-bundle/codex-install.js SOURCE

const PEER_ID = 'hub-fixture-inventory';
const NOW = 1_700_000_000_000; // injected clock: no assertion depends on the wall clock

let root = '';
let hubHome = '';
let boxHome = '';
let boxCodexHome = '';
let dataDir = '';
let emptyDataDir = '';
let emptyHome = '';
let hubBundle = null;
let base = null;

async function write(file, content, mode) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, content);
  if (mode != null) await fsp.chmod(file, mode);
  return file;
}

async function writeMarker(dir, marker) {
  return write(path.join(dir, MARKER_FILE), `${JSON.stringify(marker, null, 2)}\n`);
}

function boxEnv() {
  return { CODEX_HOME: boxCodexHome };
}

function readBox(overrides = {}) {
  return readBoxInventory({
    homeDir: boxHome,
    env: boxEnv(),
    dataDir,
    peerInstanceId: PEER_ID,
    now: () => NOW,
    ...overrides,
  });
}

function skillRow(skills, name) {
  return skills.find((row) => row.name === name) || null;
}

/** A plausible item hash — the rules compare strings, so distinctness is all a fixture needs. */
function hash(label) {
  return `sha256:${label.repeat(64).slice(0, 64)}`;
}

test.before(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-agent-bundle-inventory-'));
  hubHome = path.join(root, 'hub-home');
  boxHome = path.join(root, 'box-home');
  boxCodexHome = path.join(root, 'box-codex-home');
  dataDir = path.join(root, 'data');
  emptyDataDir = path.join(root, 'empty-data');
  emptyHome = path.join(root, 'empty-home');
  await fsp.mkdir(dataDir, { recursive: true });
  await fsp.mkdir(emptyDataDir, { recursive: true });
  await fsp.mkdir(emptyHome, { recursive: true });

  // --- the hub's own skills (the bundle the box was handed) ------------------
  await write(path.join(hubHome, '.claude', 'skills', 'alpha', 'SKILL.md'), '# alpha\n\nbody\n');
  await write(path.join(hubHome, '.claude', 'skills', 'alpha', 'notes.txt'), 'plain notes\n');
  await write(path.join(hubHome, '.claude', 'skills', 'alpha', 'scripts', 'run.sh'), '#!/bin/sh\necho hi\n', 0o755);
  await write(path.join(hubHome, '.claude', 'skills', 'only-hub', 'SKILL.md'), '# only hub\n');
  await write(path.join(hubHome, '.agents', 'skills', 'codex-alpha', 'SKILL.md'), '# codex alpha\n');

  // --- the box: the same bytes for `alpha` and `codex-alpha`, plus its own work ---------
  for (const [rel, content, mode] of [
    ['alpha/SKILL.md', '# alpha\n\nbody\n', null],
    ['alpha/notes.txt', 'plain notes\n', null],
    ['alpha/scripts/run.sh', '#!/bin/sh\necho hi\n', 0o755],
    ['only-box/SKILL.md', '# only box\n', null],
    ['delegate/SKILL.md', '# delegate (CTM managed)\n', null],
    ['marked/SKILL.md', '# marked by the installer\n', null],
    ['pristine/SKILL.md', '# pristine agent-bundle copy\n', null],
    ['synced/SKILL.md', '# account-synced: never an item\n', null],
    ['.hidden/SKILL.md', '# dot-named: never an item\n', null],
  ]) {
    await write(path.join(boxHome, '.claude', 'skills', ...rel.split('/')), content, mode);
  }
  await write(path.join(boxHome, '.agents', 'skills', 'codex-alpha', 'SKILL.md'), '# codex alpha\n');
  await write(path.join(boxHome, '.agents', 'skills', 'codex-beta', 'SKILL.md'), '# codex beta\n');
  await write(path.join(boxHome, '.agents', 'skills', '.system', 'SKILL.md'), '# system: never an item\n');
  await write(path.join(boxCodexHome, 'skills', 'codex-gamma', 'SKILL.md'), '# codex gamma\n');

  // `delegate` is managed by NAME alone — no marker required.
  // `marked` carries the managed-skill installer's own marker.
  const markedDir = path.join(boxHome, '.claude', 'skills', 'marked');
  await writeMarker(markedDir, { schema: 1, name: 'marked', version: '1.0.0', sha256: hash('m'), source: INSTALLER_SOURCE });

  // `pristine` is a Codex install whose bytes still hash to the marker's `sha256`.
  const pristineDir = path.join(boxHome, '.claude', 'skills', 'pristine');
  await writeMarker(pristineDir, {
    schema: 2,
    name: 'pristine',
    source: AGENT_BUNDLE_SOURCE,
    hubPeerId: PEER_ID,
    treeHash: hash('t'),
    sha256: await dirHash(pristineDir),
  });

  // `edited` was an agent-bundle install whose copy the box has since changed: the marker still says
  // agent-bundle, the bytes no longer match it, so it is box work now and IS classified.
  const editedDir = path.join(boxHome, '.claude', 'skills', 'edited');
  await write(path.join(editedDir, 'SKILL.md'), '# edited copy v1\n');
  await writeMarker(editedDir, {
    schema: 2,
    name: 'edited',
    source: AGENT_BUNDLE_SOURCE,
    hubPeerId: PEER_ID,
    treeHash: hash('t'),
    sha256: await dirHash(editedDir),
  });
  await write(path.join(editedDir, 'SKILL.md'), '# edited copy v2, the box changed this\n');

  // --- the hub pushes its bundle, so the box has a base to report -------------
  hubBundle = await build.buildAgentBundle({
    targetPlatform: 'linux',
    env: { CODEX_HOME: path.join(root, 'hub-codex-home') },
    homeDir: hubHome,
    excludePlugins: [],
  });
  for (const [hex, abs] of hubBundle.blobsByHash) {
    await store.putBlob(dataDir, hex, await fsp.readFile(abs));
  }
  await store.putManifest(
    dataDir,
    hubBundle.treeHash,
    { schema: 1, entries: hubBundle.entries, items: hubBundle.items, heldBack: hubBundle.heldBack },
    { peerInstanceId: PEER_ID },
  );
  base = (await readBox()).base;
});

// The materialized bundle trees are read-only by design (lib/agent-bundle/store.js DIR_MODE 0o555),
// and unlinking inside a 0555 directory fails with EACCES -- so a plain recursive rm left these trees
// in /tmp, and the old silent catch hid it.
// Make every directory owner-writable first (lstat: a symlink is never followed), then remove;
// a cleanup that still fails is a real failure and is rethrown.
async function makeTreeWritable(dir) {
  const stat = await fsp.lstat(dir);
  if (!stat.isDirectory()) return;
  await fsp.chmod(dir, stat.mode | 0o700);
  for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) await makeTreeWritable(path.join(dir, entry.name));
  }
}

test.after(async () => {
  if (!root) return;
  await makeTreeWritable(root);
  await fsp.rm(root, { recursive: true, force: true });
  await assert.rejects(fsp.lstat(root), { code: 'ENOENT' }, `fixture tree left behind: ${root}`);
});

test('each of the five states comes from exactly its own rule, and nothing else is produced', () => {
  // The matrix is built so EVERY row is reachable from its rule only: rule 1 needs no hub item,
  // rule 2 box == hub, rule 3 box == base with hub newer, rule 4 hub == base with the box edited,
  // rule 5 all three distinct.
  const hubItems = [
    { agent: 'claude', kind: 'skill', name: 'same', itemHash: hash('s') },
    { agent: 'claude', kind: 'skill', name: 'shadow', itemHash: hash('h') }, // hub moved on
    { agent: 'claude', kind: 'skill', name: 'changed', itemHash: hash('c') }, // hub == base
    { agent: 'claude', kind: 'skill', name: 'conflict', itemHash: hash('q') },
    { agent: 'claude', kind: 'plugin', name: 'plug@market', itemHash: hash('p') },
    { agent: 'codex', kind: 'skill', name: 'other-agent', itemHash: hash('o') },
  ];
  const baseItems = [
    { agent: 'claude', kind: 'skill', name: 'shadow', itemHash: hash('b') }, // the box's older copy
    { agent: 'claude', kind: 'skill', name: 'changed', itemHash: hash('c') },
    { agent: 'claude', kind: 'skill', name: 'conflict', itemHash: hash('d') },
    // A name the hub no longer has at all: rule 1 still wins, so this is new_on_box, not a 4th state.
    { agent: 'claude', kind: 'skill', name: 'retired', itemHash: hash('r') },
  ];
  const boxSkills = [
    { agent: 'claude', name: 'brand-new', itemHash: hash('n'), managed: null },
    { agent: 'claude', name: 'same', itemHash: hash('s'), managed: null },
    { agent: 'claude', name: 'shadow', itemHash: hash('b'), managed: null },
    { agent: 'claude', name: 'changed', itemHash: hash('e'), managed: null },
    { agent: 'claude', name: 'conflict', itemHash: hash('z'), managed: null },
    { agent: 'claude', name: 'retired', itemHash: hash('r'), managed: null },
    // (agent, name) is the key: the SAME name under another agent has no hub counterpart.
    { agent: 'claude', name: 'other-agent', itemHash: hash('o'), managed: null },
    // neither of these may appear in the output at all.
    { agent: 'claude', name: 'delegate', itemHash: hash('m'), managed: 'ctm-managed' },
    { agent: 'claude', name: 'pristine', itemHash: hash('k'), managed: 'agent-bundle' },
  ];

  const rows = classifyBoxSkills({ hubItems, baseItems, boxSkills });
  const stateOf = new Map(rows.map((row) => [row.name, row.state]));

  assert.equal(stateOf.get('brand-new'), 'new_on_box', 'rule 1: the hub has nothing here');
  assert.equal(stateOf.get('same'), 'same', 'rule 2: box == hub');
  assert.equal(stateOf.get('shadow'), 'shadows_hub', 'rule 3: box == base, hub != base');
  assert.equal(stateOf.get('changed'), 'changed_on_box', 'rule 4: hub == base, box != base');
  assert.equal(stateOf.get('conflict'), 'conflict', 'rule 5: all three differ');
  assert.equal(stateOf.get('retired'), 'new_on_box', 'rule 1 wins over the base: the hub has no such item');
  assert.equal(stateOf.get('other-agent'), 'new_on_box', 'the matching key is (agent, name)');

  // Nothing else: exactly the unmanaged box rows, exactly the five known states.
  assert.equal(rows.length, boxSkills.filter((row) => row.managed == null || row.managed === undefined).length);
  assert.deepEqual([...new Set(rows.map((row) => row.state))].sort(), [...BOX_SKILL_STATES].sort());
  assert.equal(stateOf.has('delegate'), false, 'a ctm-managed copy is never classified');
  assert.equal(stateOf.has('pristine'), false, 'a pristine agent-bundle copy is never classified');

  // The hashes the row carries are the inputs, verbatim (the hub renders them, it does not invent them).
  const shadow = rows.find((row) => row.name === 'shadow');
  assert.deepEqual(shadow, {
    agent: 'claude',
    name: 'shadow',
    state: 'shadows_hub',
    boxHash: hash('b'),
    hubHash: hash('h'),
    baseHash: hash('b'),
  });
  // A row with no hub counterpart reports null, not undefined, so the wire shape is stable.
  const brandNew = rows.find((row) => row.name === 'brand-new');
  assert.equal(brandNew.hubHash, null);
  assert.equal(brandNew.baseHash, null);

  // Sorted by (agent, name).
  assert.deepEqual(
    rows.map((row) => `${row.agent}/${row.name}`),
    [...rows.map((row) => `${row.agent}/${row.name}`)].sort(),
  );

  // A Claude PLUGIN is never a hub counterpart of a box row: the plugin item above is dropped,
  // so a box skill sharing the plugin's name is new, not `same`.
  assert.deepEqual(
    classifyBoxSkills({
      hubItems,
      baseItems: [],
      boxSkills: [{ agent: 'claude', name: 'plug@market', itemHash: hash('p'), managed: null }],
    }).map((row) => row.state),
    ['new_on_box'],
  );

  // Degenerate inputs are empty, never a throw.
  assert.deepEqual(classifyBoxSkills(), []);
  assert.deepEqual(classifyBoxSkills({ hubItems: null, baseItems: null, boxSkills: null }), []);
  assert.deepEqual(classifyBoxSkills({ boxSkills: [null, {}, { agent: 'claude' }] }), []);
});

test('delegate / installer-marked copies read ctm-managed, a pristine bundle copy reads agent-bundle, an edited one reads null', async () => {
  const inv = await readBox();
  const managedOf = new Map(inv.skills.map((row) => [row.name, row.managed]));

  assert.equal(managedOf.get('delegate'), 'ctm-managed', 'a MANAGED_SKILLS name is CTM-managed by name alone');
  assert.equal(managedOf.get('marked'), 'ctm-managed', "the installer's own marker");
  assert.equal(managedOf.get('pristine'), 'agent-bundle', 'a pristine agent-bundle copy is the hub bundle');
  assert.equal(managedOf.get('edited'), null, 'an EDITED agent-bundle copy is the box own work');

  // Everything else on the box is unmanaged.
  assert.equal(managedOf.get('alpha'), null);
  assert.equal(managedOf.get('only-box'), null);
  assert.equal(managedOf.get('codex-alpha'), null);
  assert.equal(managedOf.get('codex-beta'), null);
  assert.equal(managedOf.get('codex-gamma'), null);

  // The skill enumeration is build.js's: `synced/`, dot-names and `.system` are not items.
  for (const absent of ['synced', '.hidden', '.system']) {
    assert.equal(managedOf.has(absent), false, `${absent} is never an item`);
  }

  // End to end: the box's own report, classified against the hub's build and the reported base.
  const rows = classifyBoxSkills({ hubItems: hubBundle.items, baseItems: base.items, boxSkills: inv.skills });
  const stateOf = new Map(rows.map((row) => [row.name, row.state]));

  assert.equal(stateOf.get('alpha'), 'same', 'identical bytes to the hub copy');
  assert.equal(stateOf.get('codex-alpha'), 'same', 'identical bytes, other agent');
  assert.equal(stateOf.get('only-box'), 'new_on_box');
  assert.equal(stateOf.get('codex-beta'), 'new_on_box');
  assert.equal(stateOf.get('codex-gamma'), 'new_on_box');
  assert.equal(stateOf.get('edited'), 'new_on_box', 'the edited copy IS classified');

  for (const managed of ['delegate', 'marked', 'pristine']) {
    assert.equal(stateOf.has(managed), false, `${managed} never reaches the matrix`);
  }
  for (const state of stateOf.values()) {
    assert.ok(BOX_SKILL_STATES.includes(state), `unexpected state ${state}`);
  }
});

test('the base: baseItemsFromManifest reproduces buildAgentBundle(...).items[].itemHash for the same tree', async () => {
  assert.equal(base.treeHash, hubBundle.treeHash, "the caller's base is the tree this hub pushed");

  // Same items, same hashes — the hub can compare a box hash with a base hash directly.
  const baseSkill = base.items.filter((item) => item.kind === 'skill');
  const hubSkill = hubBundle.items.filter((item) => item.kind === 'skill');
  assert.ok(hubSkill.length > 0, 'the fixture bundle has skills');
  assert.deepEqual(
    // Order-insensitive: the base is path-sorted (manifest entries), the hub list is build order.
    baseSkill.map((item) => `${item.agent}/${item.name}/${item.itemHash}`).sort(),
    hubSkill.map((item) => `${item.agent}/${item.name}/${item.itemHash}`).sort(),
  );

  // The full multiset too, so the plugin prefix is derived as well (`plugins/<dirName>/...` — the
  // name differs between the manifest path and the hub's item, the hash does not).
  assert.deepEqual(
    base.items.map((item) => item.itemHash).sort(),
    hubBundle.items.map((item) => item.itemHash).sort(),
  );

  // It is a pure function of the manifest, and a manifest with nothing importable yields nothing —
  // never a throw.
  assert.deepEqual(baseItemsFromManifest(null), []);
  assert.deepEqual(baseItemsFromManifest({}), []);
  assert.deepEqual(baseItemsFromManifest({ entries: [{ path: 'claude/.claude/skills/', mode: 0o444, sha256: 'x', size: 1 }] }), []);
  assert.deepEqual(baseItemsFromManifest({ entries: [{ path: 'unrelated/file.txt', mode: 0o444, sha256: 'x', size: 1 }] }), []);
  assert.deepEqual(
    baseItemsFromManifest({ entries: [{ path: 'claude/.claude/skills/no-folder', mode: 0o444, sha256: 'x', size: 1 }] }),
    [],
  );

  // One entry group hashes exactly like computeTreeHash over the stripped paths.
  const entries = [
    { path: 'codex/solo/a.txt', mode: 0o444, sha256: 'a'.repeat(64), size: 3 },
    { path: 'codex/solo/b.txt', mode: 0o555, sha256: 'b'.repeat(64), size: 4 },
  ];
  assert.deepEqual(baseItemsFromManifest({ entries }), [{
    agent: 'codex',
    kind: 'skill',
    name: 'solo',
    itemHash: build.computeTreeHash([
      { path: 'a.txt', mode: 0o444, sha256: 'a'.repeat(64), size: 3 },
      { path: 'b.txt', mode: 0o555, sha256: 'b'.repeat(64), size: 4 },
    ]),
  }]);
});

test('the hasher: itemHashOfDir of a box copy equals the hub item hash for identical bytes', async () => {
  const hubAlpha = hubBundle.items.find((item) => item.agent === 'claude' && item.name === 'alpha');
  const hubCodex = hubBundle.items.find((item) => item.agent === 'codex' && item.name === 'codex-alpha');
  assert.ok(hubAlpha && hubCodex, 'the fixture bundle carries both skills');

  // Identical bytes, including the executable bit on scripts/run.sh, on a different path.
  assert.equal(await itemHashOfDir(path.join(boxHome, '.claude', 'skills', 'alpha')), hubAlpha.itemHash);
  assert.equal(await itemHashOfDir(path.join(boxHome, '.agents', 'skills', 'codex-alpha')), hubCodex.itemHash);

  // A dir the hub does not have does have a hash — it just is not the hub's.
  const onlyBox = await itemHashOfDir(path.join(boxHome, '.claude', 'skills', 'only-box'));
  assert.match(onlyBox, /^sha256:[0-9a-f]{64}$/);
  assert.notEqual(onlyBox, hubAlpha.itemHash);

  // A missing folder is null (an item that is not there is not an item), never a throw.
  assert.equal(await itemHashOfDir(path.join(boxHome, '.claude', 'skills', 'does-not-exist')), null);
});

test('readBoxInventory against a temp HOME + temp dataDir: roots, skills, managed and base', async () => {
  const inv = await readBox();
  const realRoot = await fsp.realpath(root);

  assert.equal(inv.platform, process.platform);
  assert.equal(inv.checkedAt, NOW, 'the injected clock is what is reported');

  // Every root is under the fixture home — the real ~/.claude, ~/.agents and ~/.codex are never read.
  assert.equal(inv.roots.length, 3, 'claude, .agents and $CODEX_HOME');
  assert.deepEqual(inv.roots.map((row) => row.agent), ['claude', 'codex', 'codex']);
  for (const row of inv.roots) {
    assert.ok(row.root.startsWith(realRoot), `${row.root} is inside the fixture root`);
  }
  assert.equal(inv.roots[0].root, await fsp.realpath(path.join(boxHome, '.claude', 'skills')));
  assert.equal(inv.roots[1].root, await fsp.realpath(path.join(boxHome, '.agents', 'skills')));
  assert.equal(inv.roots[2].root, await fsp.realpath(path.join(boxCodexHome, 'skills')));

  // Sorted by (agent, name), each row hashed and stamped.
  assert.deepEqual(
    inv.skills.map((row) => `${row.agent}/${row.name}`),
    [...inv.skills.map((row) => `${row.agent}/${row.name}`)].sort(),
  );
  for (const row of inv.skills) {
    assert.match(row.itemHash, /^sha256:[0-9a-f]{64}$/);
    assert.equal(typeof row.mtimeMs, 'number');
    assert.ok(row.mtimeMs > 0);
  }
  assert.equal(skillRow(inv.skills, 'alpha').agent, 'claude');
  assert.equal(skillRow(inv.skills, 'codex-gamma').agent, 'codex');
  assert.equal(
    skillRow(inv.skills, 'alpha').itemHash,
    hubBundle.items.find((item) => item.agent === 'claude' && item.name === 'alpha').itemHash,
  );

  // The base is the caller's own tree; another hub on the same box sees nothing.
  assert.equal(inv.base.treeHash, hubBundle.treeHash);
  const other = await readBox({ peerInstanceId: 'hub-someone-else' });
  assert.deepEqual(other.base, { treeHash: null, items: [] }, 'no pointer for that hub: an empty base');

  // A box with nothing installed and no push yet: empty, still well-formed.
  const empty = await readBoxInventory({
    homeDir: emptyHome,
    env: {},
    dataDir: emptyDataDir,
    peerInstanceId: PEER_ID,
    now: () => NOW,
  });
  assert.equal(empty.platform, process.platform);
  assert.equal(empty.checkedAt, NOW);
  assert.deepEqual(empty.skills, []);
  assert.deepEqual(empty.base, { treeHash: null, items: [] });
  assert.equal(empty.roots.length, 3, 'the roots are named even when they do not exist');
  for (const row of empty.roots) {
    // Nothing to realpath there: a root that does not exist is reported as the joined path, and it is
    // still the fixture home's — never this machine's real ~/.claude.
    assert.ok(row.root.startsWith(emptyHome), `${row.root} is inside the fixture home`);
  }

  // No dataDir / no peer: no base, and no throw (the route refuses an unidentified caller first).
  const noBase = await readBox({ dataDir: null, peerInstanceId: '' });
  assert.deepEqual(noBase.base, { treeHash: null, items: [] });
});

// The hub's
// manifest gained `kind:'command'` and `kind:'project-command'` / `kind:'project-skill'` items. Box
// classification is deliberately UNCHANGED: a box reports skill DIRECTORIES, so only `kind:'skill'` is
// ever a hub-side counterpart. This pins that, so a later "just add the new kinds" edit fails here.
test('_skillItems ignores command and project kinds — only kind:skill is a box counterpart', () => {
  const items = [
    { agent: 'claude', kind: 'skill', name: 'plain', itemHash: hash('plain') },
    // A personal command ships AS a skill directory with the same name: the hub has no separate
    // `command` item to match, so a box row of that name is new, not `same`.
    { agent: 'claude', kind: 'command', name: 'my-cmd', itemHash: hash('cmd') },
    { agent: 'claude', kind: 'project-skill', name: 'readme', projectRel: 'example-project', itemHash: hash('ps') },
    { agent: 'claude', kind: 'project-command', name: 'telemetry', projectRel: 'example-project', itemHash: hash('pc') },
    { agent: 'claude', kind: 'plugin', name: 'plug@market', itemHash: hash('plug') },
  ];
  const boxSkills = [
    { agent: 'claude', name: 'plain', itemHash: hash('plain'), managed: null },
    { agent: 'claude', name: 'my-cmd', itemHash: hash('cmd'), managed: null },
    { agent: 'claude', name: 'readme', itemHash: hash('ps'), managed: null },
    { agent: 'claude', name: 'telemetry', itemHash: hash('pc'), managed: null },
  ];
  const rows = classifyBoxSkills({ hubItems: items, baseItems: [], boxSkills });
  const stateOf = new Map(rows.map((row) => [row.name, row.state]));

  assert.equal(stateOf.get('plain'), 'same', 'kind:skill is the one kind that classifies');
  for (const name of ['my-cmd', 'readme', 'telemetry']) {
    assert.equal(stateOf.get(name), 'new_on_box', `${name} has no hub-side skill counterpart`);
    assert.equal(rows.find((row) => row.name === name).hubHash, null, `${name} reports a null hubHash`);
  }

  // `baseItemsFromManifest` is the other half of the same contract, and it reads the MANIFEST ENTRIES,
  // not `manifest.items[]`: a command ships as a skill directory, so the base cannot tell a command
  // item from a skill item — and a `projects/` entry is not box inventory at all (its prefix is not one
  // of ITEM_PREFIXES), so a repo item can never become a counterpart of a box row either.
  assert.deepEqual(
    baseItemsFromManifest({
      schema: 1,
      entries: [
        { path: 'claude/.claude/skills/my-cmd/SKILL.md', mode: 0o444, sha256: hash('cmd'), size: 3 },
        { path: 'claude/.claude/skills/plain/SKILL.md', mode: 0o444, sha256: hash('plain'), size: 5 },
        { path: 'projects/example-project/.claude/skills/telemetry/SKILL.md', mode: 0o444, sha256: hash('pc'), size: 4 },
        { path: 'codex/other-agent/SKILL.md', mode: 0o444, sha256: hash('o'), size: 1 },
      ],
      items: [],
      heldBack: [],
    }).map((item) => `${item.agent}/${item.kind}/${item.name}`),
    ['claude/skill/my-cmd', 'claude/skill/plain', 'codex/skill/other-agent'],
    'a command entry reads as a skill item and a projects/ entry is not an item at all',
  );
});
