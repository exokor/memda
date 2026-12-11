'use strict';
// Followups: the Cursor hooks.json merge. The bin/cursor-hook.js bridge is tested in
// tests-integration/agent-hooks-installer.test.js because it spawns a process and binds a port.
// Installer calls run under a temporary HOME set in before() and restored in after().

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = 4321;
let tmpHome;
let origHome;
let ai;
let file;

before(() => {
  origHome = process.env.HOME;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cursor-hooks-'));
  process.env.HOME = tmpHome;
  ai = require('../lib/agent-hooks-installer');
  file = path.join(tmpHome, '.cursor', 'hooks.json');
});
after(() => {
  process.env.HOME = origHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});
beforeEach(() => {
  fs.rmSync(path.join(tmpHome, '.cursor'), { recursive: true, force: true });
});

const USER = {
  version: 1,
  hooks: {
    stop: [{ command: './audit.sh', timeout: 30 }, { command: 'echo done' }],
    beforeShellExecution: [{ command: './guard.sh', failClosed: true }],
  },
};
const userText = JSON.stringify(USER, null, 2) + '\n';
const seed = (text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

test('an existing user hooks.json keeps its entries in order, ours go last, and a backup holds the original', () => {
  seed(userText);
  ai.install('cursor', PORT);
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(data.version, 1);
  assert.deepEqual(data.hooks.stop.slice(0, 2), USER.hooks.stop);
  assert.match(data.hooks.stop[2].command, /cursor-hook\.js" 4321 stop$/);
  assert.deepEqual(data.hooks.beforeShellExecution, USER.hooks.beforeShellExecution, 'a user hook in an unplanned event is untouched');
  assert.equal(fs.readFileSync(`${file}.ctm-bak`, 'utf8'), userText);
  assert.equal(ai.hookStatus('cursor', PORT).state, 'installed');
});

test('install twice yields one CTM entry per event and does not rewrite the backup', () => {
  seed(userText);
  ai.install('cursor', PORT);
  const once = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(`${file}.ctm-bak`, 'sentinel');
  assert.equal(ai.install('cursor', PORT).written, false);
  assert.equal(fs.readFileSync(file, 'utf8'), once);
  assert.equal(fs.readFileSync(`${file}.ctm-bak`, 'utf8'), 'sentinel', 'the first backup is kept');
  const own = Object.values(JSON.parse(once).hooks).flat().filter((e) => ai._internals.isOwnCursorHook(e, PORT));
  assert.equal(own.length, 5);
  assert.deepEqual(ai.hookStatus('cursor', PORT).extra, []);
});

test('uninstall restores the original text', () => {
  seed(userText);
  ai.install('cursor', PORT);
  ai.uninstall('cursor', PORT);
  assert.equal(fs.readFileSync(file, 'utf8'), userText);
});

test('uninstall of a file CTM created deletes it; with a backup it leaves the empty shell', () => {
  ai.install('cursor', PORT);
  assert.ok(fs.existsSync(file));
  assert.deepEqual(ai.uninstall('cursor', PORT), { written: true, removed: true, filePath: file });
  assert.equal(fs.existsSync(file), false);
  seed('{ "hooks": {} }\n'); // a user's empty file: backed up on install, so it survives uninstall
  ai.install('cursor', PORT);
  ai.uninstall('cursor', PORT);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { version: 1, hooks: {} });
});

test('an entry for another port is not ours, and a checkout elsewhere on the same port is', () => {
  const { patchCursorHooks, isOwnCursorHook } = ai._internals;
  assert.equal(isOwnCursorHook({ command: 'node "/other/checkout/bin/cursor-hook.js" 4321 stop' }, PORT), true);
  assert.equal(isOwnCursorHook({ command: 'node "/x/bin/cursor-hook.js" 9999 stop' }, PORT), false);
  const next = patchCursorHooks({ version: 1, hooks: { stop: [{ command: 'node "/x/bin/cursor-hook.js" 9999 stop' }] } }, PORT);
  assert.equal(next.hooks.stop.length, 2);
});

test('an unparsable hooks.json is reported by hookStatus and never overwritten', () => {
  seed('{ nope');
  const st = ai.hookStatus('cursor', PORT);
  assert.equal(st.state, 'missing');
  assert.match(st.error, /not valid JSON/);
  assert.throws(() => ai.install('cursor', PORT), /not valid JSON/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{ nope');
});
