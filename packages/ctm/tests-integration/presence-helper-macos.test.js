'use strict';

// Darwin integration coverage.
//
// Runs the REAL Swift helper the wrapper builds: probe + pubkey (no UI ever), pubkey twice returns the
// same key_id, and `sign --no-ui` is REFUSED by the enclave with no signature — proving the
// gesture gate from our own binary without raising a real Touch ID sheet.
//
// The open question this test MEASURES: after a forced helper rebuild, does `pubkey` on the
// old blob still return the same key? (The answer is recorded in the diagnostic below.)
//
// Skips off darwin or without swiftc. Also skips (with a reason) when the Secure Enclave cannot mint a
// `kSecAttrAccessibleWhenUnlockedThisDeviceOnly` key in this session — e.g. the Mac is locked, where
// keygen answers errSecInteractionNotAllowed (-25308). It never falls back to a weaker accessibility.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const presence = require('../lib/presence-helper');

function hasSwiftc() {
  try { execFileSync('/usr/bin/swiftc', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

const SKIP = process.platform !== 'darwin'
  ? 'presence helper is macOS only'
  : (hasSwiftc() ? false : 'swiftc is not installed');

test('the real helper probes, keeps one key across runs, and refuses a sign with no UI', { skip: SKIP }, async (t) => {
  presence._resetForTests();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-presence-int-'));
  const bundlesDir = path.join(root, 'bundles');
  const keyPath = path.join(root, 'data', 'presence', 'se-key.blob');
  fs.mkdirSync(path.dirname(keyPath), { recursive: true });

  const built = await presence.ensureHelper({ bundlesDir, swiftc: '/usr/bin/swiftc' });
  assert.equal(built.ok, true, `ensureHelper: ${JSON.stringify(built)}`);
  assert.ok(fs.existsSync(built.path), 'built helper exists');
  // Info.plist shape: CFBundleName "Memda", bundle id com.memda.presence, LSUIElement true.
  const plist = fs.readFileSync(path.join(bundlesDir, 'MemdaPresence.app', 'Contents', 'Info.plist'), 'utf8');
  assert.match(plist, /<key>CFBundleName<\/key><string>Memda<\/string>/);
  assert.match(plist, /<key>CFBundleIdentifier<\/key><string>com\.memda\.presence<\/string>/);
  assert.match(plist, /<key>LSUIElement<\/key><true\/>/);

  // Probe (no UI).
  const probe = JSON.parse(execFileSync(built.path, ['probe'], { encoding: 'utf8' }));
  assert.equal(probe.ok, true);
  assert.equal(typeof probe.secure_enclave, 'boolean');

  // Pubkey creates the key; a second pubkey reuses the SAME blob and key_id.
  const first = await presence.presencePublicKey({ bundlesDir, keyPath });
  if (!first.ok) {
    t.skip(`Secure Enclave cannot mint a WhenUnlockedThisDeviceOnly key in this session (${first.code}); run with the Mac unlocked`);
    return;
  }
  const blob = fs.readFileSync(keyPath);
  const second = await presence.presencePublicKey({ bundlesDir, keyPath });
  assert.equal(second.ok, true);
  assert.equal(second.key_id, first.key_id, 'pubkey run twice returns the same key_id');
  assert.ok(fs.readFileSync(keyPath).equals(blob), 'the blob file is reused, not rewritten');

  // Sign with UI forbidden must be refused, no signature, non-zero exit.
  let refused = null;
  try {
    refused = execFileSync(built.path, ['sign', '--key', keyPath, '--reason', 'rebuild-probe', '--no-ui'], { input: 'hello', encoding: 'utf8' });
  } catch (error) {
    refused = { status: error.status, stdout: String(error.stdout || '') };
  }
  assert.equal(typeof refused.status, 'number');
  assert.notEqual(refused.status, 0, '--no-ui sign exits non-zero');
  const parsed = JSON.parse(String(refused.stdout || '{}'));
  assert.equal(parsed.ok, false);
  assert.equal('signature' in parsed, false, 'no signature is returned');

  // Measured: force a rebuild (drop the stamp) and pubkey the SAME blob with the new binary.
  fs.rmSync(path.join(bundlesDir, 'MemdaPresence.app', 'Contents', 'source.sha256'));
  const rebuilt = await presence.ensureHelper({ bundlesDir, swiftc: '/usr/bin/swiftc' });
  assert.equal(rebuilt.ok, true);
  const after = await presence.presencePublicKey({ bundlesDir, keyPath });
  assert.equal(after.ok, true, 'pubkey on the old blob still works after a rebuild');
  // Report the measurement: same key_id means the blob survived a rebuild; different means ensureHelper
  // must keep the old binary unless the source changed (which it already does).
  t.diagnostic(`key_id before=${first.key_id} after=${after.key_id} same=${first.key_id === after.key_id}`);
  assert.equal(after.key_id, first.key_id, 'a rebuild leaves the old blob usable with the same key');
});
