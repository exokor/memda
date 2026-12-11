'use strict';

// @test-inputs: ../public/js/notify-prefs.js ../public/index.html ../public/js/terminal/runtime-21.js ../public/js/memda-session.js ../public/js/setup.js ../public/js/**/*.js ../public/js/index/
//
// Top-bar speaker button: the two master switches for notification sounds and
// for notifications (session-wait toast, browser Notification, title flash).
//
// The module is loaded fresh per test (module cache cleared) so each case sees a
// pristine in-memory mirror, and the stub localStorage is installed on
// globalThis — the module reads it lazily on every call.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const MODULE_PATH = require.resolve('../public/js/notify-prefs.js');
const PREFS_ITEM_NAME = 'ctm.notifyPrefs.v1';

const ORIGINAL_LOCAL_STORAGE = globalThis.localStorage;

function makeStorage(initial) {
  const map = new Map(Object.entries(initial || {}));
  return {
    map,
    getItem(key) { return map.has(key) ? map.get(key) : null; },
    setItem(key, value) { map.set(key, String(value)); },
    removeItem(key) { map.delete(key); },
  };
}

function throwingStorage() {
  return {
    getItem() { throw new Error('storage blocked'); },
    setItem() { throw new Error('storage blocked'); },
  };
}

// A brand-new module instance bound to `storage` (undefined = no localStorage
// at all, as in a locked-down browser profile).
function load(storage) {
  if (storage === undefined) delete globalThis.localStorage;
  else globalThis.localStorage = storage;
  delete require.cache[MODULE_PATH];
  return require('../public/js/notify-prefs.js');
}

// The cached value is {sounds, notifications, rev}; the two switches keep
// their exact pre-change meaning, so the switch assertions below read those two.
function storedSwitches(storage) {
  const stored = JSON.parse(storage.getItem(PREFS_ITEM_NAME));
  assert.equal(typeof stored.rev, 'number', 'every write stamps rev');
  return { sounds: stored.sounds, notifications: stored.notifications };
}

after(() => {
  delete require.cache[MODULE_PATH];
  if (ORIGINAL_LOCAL_STORAGE === undefined) delete globalThis.localStorage;
  else globalThis.localStorage = ORIGINAL_LOCAL_STORAGE;
});

test('defaults: sounds and notifications are both on with nothing stored', () => {
  const api = load(makeStorage());
  assert.equal(api.notificationsEnabled(), true);
  assert.equal(api.soundsEnabled(), true);
  assert.equal(api.PREFS_ITEM_NAME, PREFS_ITEM_NAME);

  const bare = load(undefined);
  assert.equal(bare.notificationsEnabled(), true);
  assert.equal(bare.soundsEnabled(), true);
});

test('set persists JSON under ctm.notifyPrefs.v1 and survives a reload', () => {
  const storage = makeStorage();
  const api = load(storage);
  const written = api.set({ sounds: false });
  assert.deepEqual(written, { sounds: false, notifications: true });
  assert.deepEqual(storedSwitches(storage), { sounds: false, notifications: true });

  const reloaded = load(storage);
  assert.equal(reloaded.soundsEnabled(), false);
  assert.equal(reloaded.notificationsEnabled(), true);

  reloaded.set({ notifications: false });
  assert.deepEqual(storedSwitches(storage), { sounds: false, notifications: false });
});

test('soundsEnabled is false while notifications are off and returns when they are back on', () => {
  const api = load(makeStorage());
  api.set({ notifications: false });
  assert.equal(api.notificationsEnabled(), false);
  assert.equal(api.soundsEnabled(), false, 'all notifications off silences sounds');

  // the stored sounds value is kept, so turning notifications back on restores it
  const restored = api.set({ notifications: true });
  assert.equal(restored.sounds, true);
  assert.equal(api.soundsEnabled(), true);
});

test('a stored sounds:false is preserved across a notifications off/on round trip', () => {
  const storage = makeStorage();
  const api = load(storage);
  api.set({ sounds: false });
  api.set({ notifications: false });
  api.set({ notifications: true });
  assert.deepEqual(storedSwitches(storage), { sounds: false, notifications: true });
  assert.equal(api.soundsEnabled(), false);
});

test('corrupt JSON falls back to the defaults', () => {
  const api = load(makeStorage({ [PREFS_ITEM_NAME]: '{not json' }));
  assert.equal(api.notificationsEnabled(), true);
  assert.equal(api.soundsEnabled(), true);

  const wrongShape = load(makeStorage({ [PREFS_ITEM_NAME]: '"nope"' }));
  assert.equal(wrongShape.soundsEnabled(), true);
  assert.equal(wrongShape.notificationsEnabled(), true);
});

test('a missing or non-boolean field degrades field-by-field to its default', () => {
  const api = load(makeStorage({ [PREFS_ITEM_NAME]: JSON.stringify({ sounds: 'off' }) }));
  assert.equal(api.soundsEnabled(), true, 'a non-boolean sounds value is not trusted');
  assert.equal(api.notificationsEnabled(), true);

  const off = load(makeStorage({ [PREFS_ITEM_NAME]: JSON.stringify({ notifications: false }) }));
  assert.equal(off.notificationsEnabled(), false);
  assert.equal(off.soundsEnabled(), false, 'missing sounds defaults to true, notifications gate still wins');
});

test('a localStorage that throws never throws out of the module', () => {
  const api = load(throwingStorage());
  assert.doesNotThrow(() => api.notificationsEnabled());
  assert.equal(api.notificationsEnabled(), true);
  assert.equal(api.soundsEnabled(), true);

  assert.doesNotThrow(() => api.set({ notifications: false }));
  assert.equal(api.notificationsEnabled(), false, 'in-memory state carries the change');
  assert.equal(api.soundsEnabled(), false);
  assert.doesNotThrow(() => api.set({ notifications: true }));
  assert.equal(api.soundsEnabled(), true);
});

test('subscribe fires on set with the new prefs and stops after unsubscribe', () => {
  const api = load(makeStorage());
  const seen = [];
  const unsubscribe = api.subscribe((prefs) => seen.push(prefs));

  api.set({ sounds: false });
  api.set({ notifications: false });
  assert.deepEqual(seen, [
    { sounds: false, notifications: true },
    { sounds: false, notifications: false },
  ]);

  unsubscribe();
  api.set({ sounds: true });
  assert.equal(seen.length, 2, 'no call after unsubscribe');

  assert.doesNotThrow(() => api.subscribe(null));
});

// ---- The server-held pref (rev, setPersist, applyServer) ---------------

test('set stamps a monotonic rev and persists the merged value exactly once', () => {
  const storage = makeStorage();
  const api = load(storage);
  const persisted = [];
  api.setPersist((v) => persisted.push(v));

  const before = Date.now();
  api.set({ sounds: false });
  const stored = JSON.parse(storage.getItem(PREFS_ITEM_NAME));
  assert.equal(persisted.length, 1, 'one persist per set');
  assert.equal(typeof stored.rev, 'number');
  assert.ok(stored.rev >= before && stored.rev <= Date.now(), 'rev is the browser clock');
  assert.deepEqual(persisted[0], { sounds: false, notifications: true, rev: stored.rev });
  assert.equal(api.SETTING_KEY, 'ui_notify_prefs');

  // A browser clock that jumps backwards must not let the newer click lose.
  const realNow = Date.now;
  Date.now = () => stored.rev - 60000;
  try {
    api.set({ sounds: true });
  } finally {
    Date.now = realNow;
  }
  assert.equal(JSON.parse(storage.getItem(PREFS_ITEM_NAME)).rev, stored.rev + 1);
  assert.equal(persisted.length, 2);
});

test('set without a persist fn still writes the cache (today\'s behaviour)', () => {
  const storage = makeStorage();
  const api = load(storage);
  api.setPersist(null);
  const written = api.set({ notifications: false });
  assert.deepEqual(written, { sounds: true, notifications: false });
  assert.equal(JSON.parse(storage.getItem(PREFS_ITEM_NAME)).notifications, false);

  api.setPersist('not a function');
  assert.doesNotThrow(() => api.applyServer(null));
  assert.doesNotThrow(() => api.set({ notifications: true }));
});

test('applyServer adopts a higher rev and no-ops on equal or invalid values', () => {
  const storage = makeStorage();
  const api = load(storage);
  const seen = [];
  api.subscribe((prefs) => seen.push(prefs));

  api.applyServer({ sounds: false, notifications: true, rev: 1 });
  assert.deepEqual(seen, [{ sounds: false, notifications: true }], 'adoption notifies subscribers');
  assert.equal(api.soundsEnabled(), false);
  assert.deepEqual(JSON.parse(storage.getItem(PREFS_ITEM_NAME)), { sounds: false, notifications: true, rev: 1 });

  api.applyServer({ sounds: false, notifications: true, rev: 1 });
  assert.equal(seen.length, 1, 'an equal rev with the same switches changes nothing');

  for (const invalid of [
    'nope', 42, [], {}, { rev: 9 }, { sounds: 'off', notifications: true, rev: 9 },
    { sounds: true, notifications: true, rev: -1 }, { sounds: true, notifications: true, rev: Number.NaN },
  ]) {
    api.applyServer(invalid);
  }
  assert.equal(seen.length, 1, 'an invalid value is a no-op');
  assert.equal(api.soundsEnabled(), false);

  api.applyServer({ sounds: true, notifications: true, rev: 2 });
  assert.equal(seen.length, 2);
  assert.equal(api.soundsEnabled(), true);
});

test('applyServer writes this cache back once when it is newer, or when the server has none', () => {
  const storage = makeStorage({ [PREFS_ITEM_NAME]: JSON.stringify({ sounds: false, notifications: true, rev: 7 }) });
  const api = load(storage);
  const persisted = [];
  api.setPersist((v) => persisted.push(v));

  api.applyServer({ sounds: true, notifications: true, rev: 3 });
  assert.deepEqual(persisted, [{ sounds: false, notifications: true, rev: 7 }], 'the newer cache wins once');
  assert.equal(api.soundsEnabled(), false, 'the cache is not overwritten by an older server value');

  api.applyServer(null);
  assert.deepEqual(persisted[1], { sounds: false, notifications: true, rev: 7 }, 'no server value → push the cache once');
  assert.equal(persisted.length, 2);

  // No persist fn at all: both branches stay silent and never throw.
  const bare = load(makeStorage());
  assert.doesNotThrow(() => bare.applyServer(null));
  assert.doesNotThrow(() => bare.applyServer({ sounds: false, notifications: false, rev: 9 }));
  assert.equal(bare.soundsEnabled(), false);
});

test('an old cache with no rev reads as rev 0, so a rev-1 server value is adopted', () => {
  const storage = makeStorage({ [PREFS_ITEM_NAME]: JSON.stringify({ sounds: true, notifications: true }) });
  const api = load(storage);
  const persisted = [];
  api.setPersist((v) => persisted.push(v));

  api.applyServer({ sounds: false, notifications: true, rev: 1 });
  assert.equal(api.soundsEnabled(), false, 'the server value is newer than the rev-less cache');
  assert.equal(persisted.length, 0, 'adoption is not a write-back');
  assert.deepEqual(JSON.parse(storage.getItem(PREFS_ITEM_NAME)), { sounds: false, notifications: true, rev: 1 });

  // A rev-less cache counts as rev 0, so a rev-0 server value is a tie — and the
  // server wins a tie when the switches differ.
  const other = load(makeStorage({ [PREFS_ITEM_NAME]: JSON.stringify({ sounds: false, notifications: false }) }));
  const writes = [];
  other.setPersist((v) => writes.push(v));
  other.applyServer({ sounds: true, notifications: true, rev: 0 });
  assert.deepEqual(writes, [], 'adoption is never a write-back');
  assert.equal(other.soundsEnabled(), true, 'rev 0 == rev 0 → the server value wins');
});

// ---- Rule 1/2: the rev-0 tie that used to freeze every box tab ---------

test('a pre-change cache (rev 0, non-default) is stamped then pushed once on applyServer(null)', () => {
  const storage = makeStorage({ [PREFS_ITEM_NAME]: JSON.stringify({ sounds: false, notifications: true }) });
  const api = load(storage);
  const persisted = [];
  api.setPersist((v) => persisted.push(v));
  const before = Date.now();

  api.applyServer(null);
  assert.equal(persisted.length, 1, 'a real pre-change choice is migrated once');
  assert.equal(persisted[0].sounds, false);
  assert.ok(persisted[0].rev >= 1 && persisted[0].rev >= before, 'it gets a real browser-clock rev, never 0');
  assert.equal(JSON.parse(storage.getItem(PREFS_ITEM_NAME)).rev, persisted[0].rev, 'the cache is stamped before the push');
  assert.equal(api.soundsEnabled(), false, 'the migration does not change this tab');
});

test('an untouched defaults cache is never pushed (rev-0 defaults are not a choice)', () => {
  const storage = makeStorage();
  const api = load(storage);
  const persisted = [];
  api.setPersist((v) => persisted.push(v));

  api.applyServer(null);
  api.applyServer(undefined);
  assert.deepEqual(persisted, [], 'defaults must not be pushed — a rev-0 fleet could never be ordered');

  // The same, for a rev-less defaults cache a previous visit left behind.
  const existing = makeStorage({ [PREFS_ITEM_NAME]: JSON.stringify({ sounds: true, notifications: true }) });
  const visited = load(existing);
  const persistedAgain = [];
  visited.setPersist((v) => persistedAgain.push(v));
  visited.applyServer(null);
  assert.deepEqual(persistedAgain, []);
});

test('equal rev with different switches adopts the server value (tie → server is truth)', () => {
  const storage = makeStorage({ [PREFS_ITEM_NAME]: JSON.stringify({ sounds: false, notifications: true, rev: 5 }) });
  const api = load(storage);
  const seen = [];
  api.subscribe((prefs) => seen.push(prefs));
  const persisted = [];
  api.setPersist((v) => persisted.push(v));

  api.applyServer({ sounds: true, notifications: true, rev: 5 });
  assert.deepEqual(seen, [{ sounds: true, notifications: true }], 'the server value wins the tie');
  assert.equal(api.soundsEnabled(), true);
  assert.deepEqual(persisted, [], 'a tie is never a write-back');
  assert.deepEqual(JSON.parse(storage.getItem(PREFS_ITEM_NAME)), { sounds: true, notifications: true, rev: 5 });
});

test('equal rev with the same switches emits nothing and persists nothing', () => {
  const storage = makeStorage({ [PREFS_ITEM_NAME]: JSON.stringify({ sounds: false, notifications: true, rev: 5 }) });
  const api = load(storage);
  const seen = [];
  api.subscribe((prefs) => seen.push(prefs));
  const persisted = [];
  api.setPersist((v) => persisted.push(v));

  api.applyServer({ sounds: false, notifications: true, rev: 5 });
  assert.deepEqual(seen, []);
  assert.deepEqual(persisted, []);
  assert.deepEqual(JSON.parse(storage.getItem(PREFS_ITEM_NAME)), { sounds: false, notifications: true, rev: 5 });
});

// ---- static wiring: the button, its icon states, and the call-site gates -----

const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

test('the speaker button sits immediately right of the top-bar mic slot', () => {
  const mic = INDEX_HTML.indexOf('<span class="memda-dictation-mic-slot topbar-dictation-slot" id="topbar-dictation-slot"></span>');
  const btn = INDEX_HTML.indexOf('<button id="topbar-notify-btn"');
  assert.ok(mic > 0, 'the mic slot is still in the top bar');
  assert.ok(btn > mic, 'the speaker button follows it');
  assert.equal(
    INDEX_HTML.slice(mic, btn).trim(),
    '<span class="memda-dictation-mic-slot topbar-dictation-slot" id="topbar-dictation-slot"></span>',
    'nothing sits between the mic slot and the speaker button',
  );
  assert.match(INDEX_HTML.slice(btn, INDEX_HTML.indexOf('</button>', btn)), /class="topbar-util-btn"/);
  assert.match(INDEX_HTML.slice(btn, INDEX_HTML.indexOf('</button>', btn)), /aria-haspopup="true"/);
  assert.match(INDEX_HTML.slice(btn, INDEX_HTML.indexOf('</button>', btn)), /notify-icon-sound/);
  assert.match(INDEX_HTML.slice(btn, INDEX_HTML.indexOf('</button>', btn)), /notify-icon-muted/);
});

test('notify-prefs.js is a plain script tag loaded before the modules that call it', () => {
  const tag = '<script src="/js/notify-prefs.js?v=__CTM_ASSET_EPOCH__"></script>';
  const at = INDEX_HTML.indexOf(tag);
  assert.ok(at > 0, 'index.html loads the module');
  for (const later of [
    '<script src="js/memda-session.js?v=__CTM_ASSET_EPOCH__"></script>',
    '<script src="js/terminal/runtime-21.js?v=__CTM_ASSET_EPOCH__"></script>',
    '<script src="/js/setup.js?v=__CTM_ASSET_EPOCH__"></script>',
  ]) {
    const index = INDEX_HTML.indexOf(later);
    assert.ok(index > 0, `expected ${later} in index.html`);
    assert.ok(at < index, `notify-prefs.js must load before ${later}`);
  }
});

test('every notification call site guards on window.CtmNotifyPrefs and degrades to enabled', () => {
  const runtime = fs.readFileSync(path.join(ROOT, 'public', 'js', 'terminal', 'runtime-21.js'), 'utf8');
  const memdaSession = fs.readFileSync(path.join(ROOT, 'public', 'js', 'memda-session.js'), 'utf8');
  const setup = fs.readFileSync(path.join(ROOT, 'public', 'js', 'setup.js'), 'utf8');

  assert.match(runtime, /window\.CtmNotifyPrefs[\s\S]{0,200}notificationsEnabled\(\)\) return;/,
    'the waiting path bails out before the sound/toast/Notification/title flash');
  assert.match(memdaSession, /window\.CtmNotifyPrefs[\s\S]{0,200}notificationsEnabled\(\)\)+ return;/,
    'the Memda interrupted notification is gated');
  assert.match(setup, /window\.CtmNotifyPrefs[\s\S]{0,200}notificationsEnabled\(\)/,
    'the Phone-access-offline notification is gated');
  assert.match(INDEX_HTML, /function playNotificationSound\(type\) \{[\s\S]{0,400}window\.CtmNotifyPrefs[\s\S]{0,200}soundsEnabled\(\)/,
    'playNotificationSound returns early when sounds are off');
});

// ---- Silent pop-ups ---------------------------------------------------

// Every `new Notification(` call, as the source text of the whole call
// (paren-matched so a later `silent:` elsewhere in the file cannot satisfy it).
function notificationCalls(source) {
  const marker = 'new Notification(';
  const calls = [];
  let from = 0;
  for (;;) {
    const at = source.indexOf(marker, from);
    if (at < 0) return calls;
    let depth = 0;
    let i = at + marker.length - 1;
    for (; i < source.length; i++) {
      if (source[i] === '(') depth += 1;
      else if (source[i] === ')') {
        depth -= 1;
        if (depth === 0) { i += 1; break; }
      }
    }
    calls.push({ index: at, text: source.slice(at, i) });
    from = i;
  }
}

function jsFilesUnder(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) jsFilesUnder(full, out);
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

test('every browser Notification in the client passes a silent key', () => {
  const files = [path.join(ROOT, 'public', 'index.html'), ...jsFilesUnder(path.join(ROOT, 'public', 'js'), [])];
  const offenders = [];
  let calls = 0;
  for (const file of files) {
    for (const call of notificationCalls(fs.readFileSync(file, 'utf8'))) {
      calls += 1;
      if (!/\bsilent\s*:/.test(call.text)) offenders.push(`${path.relative(ROOT, file)}: ${call.text.replace(/\s+/g, ' ').slice(0, 80)}`);
    }
  }
  assert.deepEqual(offenders, [], 'a Notification without silent lets the OS add its own sound');
  assert.ok(calls >= 3, `expected the three known pop-up sites, found ${calls}`);
});

test('the silent scan rejects a call with no silent key', () => {
  const calls = notificationCalls("function f(){ new Notification('x', {}); }");
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0].text, /\bsilent\s*:/);
  assert.equal(calls[0].text, "new Notification('x', {})", 'the whole call is captured, not a fixed window');
  assert.match(notificationCalls("new Notification('x', { silent: true });")[0].text, /\bsilent\s*:/);
});

test('the three pop-up sites pass silent from the speaker pref', () => {
  const runtime = fs.readFileSync(path.join(ROOT, 'public', 'js', 'terminal', 'runtime-21.js'), 'utf8');
  const memdaSession = fs.readFileSync(path.join(ROOT, 'public', 'js', 'memda-session.js'), 'utf8');
  const setup = fs.readFileSync(path.join(ROOT, 'public', 'js', 'setup.js'), 'utf8');

  // `!!(... && typeof …soundsEnabled === 'function' && !…soundsEnabled())` is false
  // when the module is absent, so a failed /js/notify-prefs.js load is unchanged.
  assert.match(runtime, /silent: !!\(_notifyPrefs && typeof _notifyPrefs\.soundsEnabled === 'function' && !_notifyPrefs\.soundsEnabled\(\)\)/,
    'runtime-21.js: silent while the speaker is muted');
  assert.match(memdaSession, /silent: !!\(window\.CtmNotifyPrefs && typeof window\.CtmNotifyPrefs\.soundsEnabled === 'function' && !window\.CtmNotifyPrefs\.soundsEnabled\(\)\)/,
    'memda-session.js: silent while the speaker is muted');
  assert.match(setup, /silent: !!\(notifyPrefs && typeof notifyPrefs\.soundsEnabled === 'function' && !notifyPrefs\.soundsEnabled\(\)\)/,
    'setup.js: silent while the speaker is muted');
});

test('index.html wires the server-held pref, both calls guarded', () => {
  // The writer is no longer injected by index.html (its file-size freeze): notify-prefs.js writes through
  // the page's global savePref itself — see the next test. index.html keeps the two read-side calls.
  assert.doesNotMatch(INDEX_HTML, /CtmNotifyPrefs\.setPersist/, 'index.html no longer injects the writer');
  assert.match(INDEX_HTML, /window\.CtmNotifyPrefs\?\.applyServer\?\.\(prefs\.notify_prefs \?\? null\);/,
    'loadPrefs hydrates from the server value (null when the server has none)');
  assert.match(INDEX_HTML, /case 'ui_notify_prefs': window\.CtmNotifyPrefs\?\.applyServer\?\.\(value\); break;/,
    'the ui-prefs-changed broadcast applies through applyServer');
  assert.doesNotMatch(INDEX_HTML, /savePref\('ui_notify_prefs'/, 'never double-prefix the setting key');
});

test('with no injected writer, set() persists through the page global savePref with the BARE name', () => {
  // savePrefs() prepends `ui_` itself: the default writer must pass the bare name, or the value lands
  // under `ui_ui_notify_prefs` and no other tab, browser or pool member ever sees it.
  const calls = [];
  const hadSavePref = Object.prototype.hasOwnProperty.call(globalThis, 'savePref');
  const previous = globalThis.savePref;
  globalThis.savePref = (key, value) => { calls.push([key, value]); };
  try {
    const api = load(makeStorage());
    api.set({ sounds: false });
    assert.equal(calls.length, 1, 'one write per set');
    assert.equal(calls[0][0], 'notify_prefs');
    assert.equal(calls[0][1].sounds, false);
    // An injected writer still wins (the tests' seam).
    const injected = [];
    api.setPersist((v) => injected.push(v));
    api.set({ sounds: true });
    assert.equal(injected.length, 1);
    assert.equal(calls.length, 1, 'the global is not called when a writer is injected');
  } finally {
    if (hadSavePref) globalThis.savePref = previous; else delete globalThis.savePref;
  }
});
