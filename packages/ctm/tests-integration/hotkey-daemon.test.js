// Architecture-only assertions are enforced by lint/source-pins.json.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.join(__dirname, '..');

test('hotkeyEnsureAction: rebuilds on missing binary or changed source, reloads if unloaded, else noop', () => {
  const { hotkeyEnsureAction } = require('../api-prompts');

  // New source shipped (CGEventTap→Carbon): the installed binary's recorded hash no longer
  // matches the current source → MUST rebuild. This is the end-user self-heal case.
  assert.equal(hotkeyEnsureAction({ binaryExists: true, builtHash: 'old', srcHash: 'new', loaded: true }), 'rebuild');
  // Never installed → rebuild (covers a fresh end-user machine).
  assert.equal(hotkeyEnsureAction({ binaryExists: false, builtHash: null, srcHash: 'new', loaded: false }), 'rebuild');
  // Current source but the launchd job got booted out → reload without recompiling.
  assert.equal(hotkeyEnsureAction({ binaryExists: true, builtHash: 'same', srcHash: 'same', loaded: false }), 'reload');
  // Current + loaded → cheap no-op on every subsequent boot (no swiftc).
  assert.equal(hotkeyEnsureAction({ binaryExists: true, builtHash: 'same', srcHash: 'same', loaded: true }), 'noop');
});

test('ensureHotkeyDaemon is exported and contractually returns a status (never throws)', () => {
  // NB: we do NOT invoke it here — it manages the GLOBAL hotkey .app bundle + LaunchAgent, and a
  // test run must never rebuild/reload the user's primary. The decision logic is covered purely
  // by hotkeyEnsureAction above; here we just pin the export + its never-throw contract by source.
  const api = require('../api-prompts');
  assert.equal(typeof api.ensureHotkeyDaemon, 'function');
  const src = fs.readFileSync(path.join(ROOT, 'api-prompts.js'), 'utf8');
  // Body is wrapped so a daemon hiccup returns { ok:false } instead of throwing into the boot path.
  assert.match(src, /function ensureHotkeyDaemon\(\)\s*\{[\s\S]*?try\s*\{[\s\S]*?catch \(e\)[\s\S]*?ensure_failed/);
});

test('_isEphemeralHome flags temp/throwaway HOMEs (the create-memda-npx-e2e hijack signature)', () => {
  const { _isEphemeralHome } = require('../api-prompts');
  const path = require('node:path');
  const sep = path.sep;

  // The exact observed hijack: an e2e instance booted under a temp HOME beneath os.tmpdir().
  const tmp = `${sep}var${sep}folders${sep}3j${sep}xyz${sep}T`;
  assert.equal(_isEphemeralHome(`${tmp}${sep}create-memda-npx-e2e-gzyEGW${sep}home`, tmp), true);
  assert.equal(_isEphemeralHome(tmp, tmp), true); // HOME == tmpdir itself

  // The real primary HOME is never under tmpdir → must manage the daemon normally.
  assert.equal(_isEphemeralHome(`${sep}Users${sep}example`, tmp), false);
  // A sibling that merely shares a prefix but isn't under tmpdir must NOT false-positive.
  assert.equal(_isEphemeralHome(`${tmp}-notunder${sep}home`, tmp), false);
  // Degrade safe (manage as normal) when either path is unknown.
  assert.equal(_isEphemeralHome('', tmp), false);
  assert.equal(_isEphemeralHome(`${sep}Users${sep}example`, ''), false);
});

// ── Hotkey boot self-heal (server/api-prompts/part-06.js `hotkeyEnsureAction`) ──────────
// Moved here from tests/screenshot-router.test.js: these tests require ../api-prompts, which the
// tier classifier reads as integration [requires-heavy-module], so they belong in this tier.
// A launchd job keeps running when its plist file is removed, so the boot ensure must treat a missing plist as "reload"
// (rewrite the file + reload the agent) even while the job is loaded — otherwise the hotkey silently
// fails to come back after a reboot or logout. This block pins the decision and the
// call site supplies the plist fact.

// The entry api-prompts.js, not the generated section server/api-prompts/part-06.js: the test-fs
// layer (tools/lib/a4-test-fs.js) virtualises an entry's text to the pre-split source and answers ''
// for a section file, so the program's logical source is read through the entry.
const HOTKEY_ENSURE_SRC = path.join(ROOT, 'api-prompts.js');

test('a loaded job with a missing plist reloads; with the plist present it is noop', () => {
  const { hotkeyEnsureAction } = require('../api-prompts');

  // The headline case: binary current and job running, but the plist file was removed → reload so
  // the file is restored (a reboot would otherwise silently lose the hotkey).
  assert.equal(
    hotkeyEnsureAction({ binaryExists: true, builtHash: 'h', srcHash: 'h', loaded: true, plistExists: false }),
    'reload',
  );
  // Plist present + job loaded → the cheap no-op (the every-boot happy path).
  assert.equal(
    hotkeyEnsureAction({ binaryExists: true, builtHash: 'h', srcHash: 'h', loaded: true, plistExists: true }),
    'noop',
  );
});

test('plistExists defaults to true, so the pre-existing four-fact contract is unchanged', () => {
  const { hotkeyEnsureAction } = require('../api-prompts');

  // New source shipped → rebuild (even if the plist is missing — a rebuild also rewrites it).
  assert.equal(hotkeyEnsureAction({ binaryExists: true, builtHash: 'old', srcHash: 'new', loaded: true }), 'rebuild');
  // Never installed → rebuild.
  assert.equal(hotkeyEnsureAction({ binaryExists: false, builtHash: null, srcHash: 'new', loaded: false }), 'rebuild');
  // Job booted out → reload without recompiling.
  assert.equal(hotkeyEnsureAction({ binaryExists: true, builtHash: 'same', srcHash: 'same', loaded: false }), 'reload');
  // Current + loaded + plist (defaulted true) → noop.
  assert.equal(hotkeyEnsureAction({ binaryExists: true, builtHash: 'same', srcHash: 'same', loaded: true }), 'noop');
});

test('rebuild wins over a missing plist (the source-hash branch is checked first)', () => {
  const { hotkeyEnsureAction } = require('../api-prompts');
  assert.equal(
    hotkeyEnsureAction({ binaryExists: true, builtHash: 'old', srcHash: 'new', loaded: true, plistExists: false }),
    'rebuild',
  );
  // A missing binary is still a rebuild regardless of the plist.
  assert.equal(
    hotkeyEnsureAction({ binaryExists: false, builtHash: 'h', srcHash: 'h', loaded: true, plistExists: false }),
    'rebuild',
  );
});

test('ensureHotkeyDaemon passes plistExists from _pathExists(HOTKEY_PLIST)', () => {
  // The call site must supply the plist fact; without it the decision defaults to `true` and the
  // missing-plist self-heal never fires. Pinned by source (invoking ensureHotkeyDaemon would manage
  // the real per-user LaunchAgent — the runbook forbids that from a test).
  const src = fs.readFileSync(HOTKEY_ENSURE_SRC, 'utf8');
  assert.match(
    src,
    /hotkeyEnsureAction\(\{[\s\S]*?plistExists:\s*await _pathExists\(HOTKEY_PLIST\)/,
    'the ensure call site must pass plistExists: await _pathExists(HOTKEY_PLIST)',
  );
});
