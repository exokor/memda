'use strict';

// packages/shared/overlays.js — no dir, one layer, two layers, bad JSON.
//
// The reader is dependency-free and takes its config directory from `MEMDA_PLUGINS_CONFIG`
// (else `$HOME/.memda`), so every case here runs against a throwaway directory and never
// touches the real `~/.memda`. No case sets process.env at module top level; env is passed
// explicitly to the reader and restored in after() for the two cases that need the real one.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { readOverlay, OVERLAY_LAYERS, defaultOverlayConfigDir } = require('../overlays');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-overlays-'));

const savedEnv = { HOME: process.env.HOME, MEMDA_PLUGINS_CONFIG: process.env.MEMDA_PLUGINS_CONFIG };
after(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

let caseId = 0;
// A fresh config dir per case, so one case's layers never leak into the next.
function configDir() {
  caseId += 1;
  const dir = path.join(tmp, `case-${caseId}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeLayer(dir, layer, name, contents) {
  fs.mkdirSync(path.join(dir, 'overlays', layer), { recursive: true });
  fs.writeFileSync(path.join(dir, 'overlays', layer, `${name}.json`), typeof contents === 'string' ? contents : JSON.stringify(contents, null, 2));
}

test('layers are personal then company, lowest precedence first', () => {
  assert.deepEqual([...OVERLAY_LAYERS], ['personal', 'company']);
});

test('no overlay directory: {} — frozen, so a reader cannot mutate what it read', () => {
  const dir = configDir();
  const overlay = readOverlay('feature-defaults', { configDir: dir });
  assert.deepEqual(overlay, {});
  assert.equal(Object.isFrozen(overlay), true);
  assert.throws(() => { 'use strict'; overlay.x = 1; }, TypeError);
});

test('one layer: the personal file is read on its own', () => {
  const dir = configDir();
  writeLayer(dir, 'personal', 'feature-defaults', { memda_memda_telemetry: true });
  const overlay = readOverlay('feature-defaults', { configDir: dir });
  assert.deepEqual(overlay, { memda_memda_telemetry: true });
  assert.equal(Object.isFrozen(overlay), true);
  // A different overlay name in the same layer is untouched by that file.
  assert.deepEqual(readOverlay('telemetry-endpoints', { configDir: dir }), {});
});

test('two layers: company wins on a shared key and personal-only keys survive', () => {
  const dir = configDir();
  writeLayer(dir, 'personal', 'feature-defaults', { memda_memda_telemetry: true, personal_only: 1, shared: 'personal' });
  writeLayer(dir, 'company', 'feature-defaults', { company_only: 2, shared: 'company' });
  const overlay = readOverlay('feature-defaults', { configDir: dir });
  assert.equal(overlay.shared, 'company', 'the more managed layer wins the shared key');
  assert.equal(overlay.memda_memda_telemetry, true);
  assert.equal(overlay.personal_only, 1);
  assert.equal(overlay.company_only, 2);
});

test('merge is shallow: an array in a higher layer replaces, never concatenates, and nested objects are replaced whole', () => {
  const dir = configDir();
  writeLayer(dir, 'personal', 'x', { list: [1, 2], nested: { a: 1, b: 2 } });
  writeLayer(dir, 'company', 'x', { list: [3], nested: { c: 3 } });
  const overlay = readOverlay('x', { configDir: dir });
  assert.deepEqual(overlay.list, [3], 'replaced, not concatenated');
  assert.deepEqual(overlay.nested, { c: 3 }, 'a nested object is replaced whole (no deep merge)');
});

test('invalid JSON throws, naming the file', () => {
  const dir = configDir();
  writeLayer(dir, 'company', 'feature-defaults', '{ "memda_memda_telemetry": true, }'); // trailing comma
  const file = path.join(dir, 'overlays', 'company', 'feature-defaults.json');
  assert.throws(() => readOverlay('feature-defaults', { configDir: dir }), (error) => {
    assert.match(error.message, /invalid JSON/);
    assert.ok(error.message.includes(file), `the message names the file (${error.message})`);
    return true;
  });
});

test('a layer file that is not a JSON object throws, naming the file', () => {
  for (const [label, contents] of [['array', '[1,2]'], ['null', 'null'], ['string', '"nope"']]) {
    const dir = configDir();
    writeLayer(dir, 'personal', 'x', contents);
    const file = path.join(dir, 'overlays', 'personal', 'x.json');
    assert.throws(() => readOverlay('x', { configDir: dir }), (error) => error.message.includes(file) && /must be a JSON object/.test(error.message), label);
  }
});

test('an unreadable layer path (a directory where the file should be) throws, naming the path', () => {
  const dir = configDir();
  fs.mkdirSync(path.join(dir, 'overlays', 'personal', 'x.json'), { recursive: true });
  const file = path.join(dir, 'overlays', 'personal', 'x.json');
  assert.throws(() => readOverlay('x', { configDir: dir }), (error) => error.message.includes(file));
});

test('the config dir defaults to MEMDA_PLUGINS_CONFIG\'s directory, else $HOME/.memda', () => {
  const dir = configDir();
  writeLayer(dir, 'personal', 'feature-defaults', { from_env: true });
  assert.equal(readOverlay('feature-defaults', { env: { MEMDA_PLUGINS_CONFIG: path.join(dir, 'config.json') } }).from_env, true);
  assert.equal(readOverlay('feature-defaults', { env: { MEMDA_PLUGINS_CONFIG: path.join(dir, 'config.json') }, configDir: path.join(tmp, 'empty') }).from_env, undefined, 'an explicit configDir wins over the env');

  const home = path.join(tmp, 'home-with-overlay');
  writeLayer(path.join(home, '.memda'), 'personal', 'feature-defaults', { from_home: true });
  assert.equal(readOverlay('feature-defaults', { env: { HOME: home } }).from_home, true);
  assert.equal(defaultOverlayConfigDir({ env: { HOME: home } }), path.join(home, '.memda'));
  assert.equal(defaultOverlayConfigDir({ env: { MEMDA_PLUGINS_CONFIG: '/x/y/config.json' } }), '/x/y');
});

test('the real process env is honored when no env/configDir is passed, and restored afterwards', () => {
  const dir = configDir();
  writeLayer(dir, 'company', 'feature-defaults', { from_process_env: true });
  process.env.MEMDA_PLUGINS_CONFIG = path.join(dir, 'config.json');
  try {
    assert.deepEqual(readOverlay('feature-defaults'), { from_process_env: true });
  } finally {
    if (savedEnv.MEMDA_PLUGINS_CONFIG === undefined) delete process.env.MEMDA_PLUGINS_CONFIG;
    else process.env.MEMDA_PLUGINS_CONFIG = savedEnv.MEMDA_PLUGINS_CONFIG;
  }
});

test('an invalid overlay name is refused rather than resolved', () => {
  for (const name of ['', '../escape', 'dir/name', '.hidden', 42, undefined]) {
    assert.throws(() => readOverlay(name, { configDir: tmp }), (error) => error instanceof TypeError, String(name));
  }
});
