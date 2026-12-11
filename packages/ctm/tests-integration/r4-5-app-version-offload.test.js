'use strict';

// R4-5: `app-version-watch` sync stat/hash on main. The 15s watch tick did synchronous
// fs.statSync calls plus (on signature change) SHA-256 of server.js / index.html / all public
// js+css ON MAIN, blocking the event loop. Fix: one read-pool op `appVersionSignature` returns
// { statSig, hashes? } — hashes only when the signature moved vs the previous value; main keeps
// cache/compare/broadcast; pool failure keeps the previous info (skip tick).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createReadPoolClient } = require('../lib/read-pool-client');
const {
  statSignatureForFiles,
  hashFileContents,
  computeAppVersionSignature,
} = require('../lib/app-version-signature');
const { snapshotStaticTree, computeStaticTreeIdentity } = require('../lib/boot-static-assets');

let tmpDir = '';
let pool = null;

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-r4-5-'));
  fs.writeFileSync(path.join(tmpDir, 'a.js'), 'console.log("a");\n');
  fs.writeFileSync(path.join(tmpDir, 'b.css'), 'body{}\n');
  fs.writeFileSync(path.join(tmpDir, 'c.html'), '<html></html>\n');
  pool = createReadPoolClient({ size: 1, requestTimeoutMs: 10000 });
  await pool.start();
});

after(async () => {
  if (pool) await pool.close();
  if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
});

test('R4-5: worker op returns statSig + hashes on first call (no prevStatSig)', async () => {
  const res = await pool.request('appVersionSignature', {
    root: tmpDir,
    buildFiles: ['a.js'],
    desktopFiles: ['b.css'],
    mobileFiles: ['c.html'],
    prevStatSig: '',
  });
  assert.ok(res.statSig, 'stat signature present');
  assert.ok(res.hashes, 'hashes computed when no previous signature');
  // Parity with the shared lib computed in-process.
  assert.equal(res.hashes.build, hashFileContents(tmpDir, ['a.js']).hash);
  assert.equal(res.hashes.desktop, hashFileContents(tmpDir, ['b.css']).hash);
  assert.equal(res.hashes.mobile, hashFileContents(tmpDir, ['c.html']).hash);
  assert.equal(res.statSig, statSignatureForFiles(tmpDir, ['a.js', 'b.css', 'c.html']));
});

test('R4-5: unchanged signature skips hash computation entirely', async () => {
  const payload = { root: tmpDir, buildFiles: ['a.js'], desktopFiles: ['b.css'], mobileFiles: ['c.html'] };
  const first = await pool.request('appVersionSignature', { ...payload, prevStatSig: '' });
  const second = await pool.request('appVersionSignature', { ...payload, prevStatSig: first.statSig });
  assert.equal(second.statSig, first.statSig);
  assert.equal(second.hashes, undefined, 'no hashes on the unchanged-signature fast path');
});

test('R4-5: a file change moves the signature and recomputes hashes', async () => {
  const payload = { root: tmpDir, buildFiles: ['a.js'], desktopFiles: ['b.css'], mobileFiles: ['c.html'] };
  const first = await pool.request('appVersionSignature', { ...payload, prevStatSig: '' });
  fs.writeFileSync(path.join(tmpDir, 'a.js'), 'console.log("a-CHANGED");\n');
  const second = await pool.request('appVersionSignature', { ...payload, prevStatSig: first.statSig });
  assert.notEqual(second.statSig, first.statSig, 'signature moves with the file');
  assert.ok(second.hashes, 'hashes recomputed on change');
  assert.notEqual(second.hashes.build, first.hashes.build, 'build hash reflects the new content');
  assert.equal(second.hashes.desktop, first.hashes.desktop, 'untouched group hash is stable');
});

test('R4-5: computeAppVersionSignature handles missing files without throwing', () => {
  const res = computeAppVersionSignature({
    root: tmpDir,
    buildFiles: ['nope.js'],
    desktopFiles: [],
    mobileFiles: [],
    prevStatSig: '',
  });
  assert.match(res.statSig, /nope\.js:missing/);
  assert.ok(res.hashes.build, 'missing files still produce a deterministic hash');
});

test('live static epoch uses exact boot framing and observes newly added files', async () => {
  const beforeIdentity = await computeStaticTreeIdentity(tmpDir);
  assert.equal(beforeIdentity, snapshotStaticTree(tmpDir).identity);
  fs.writeFileSync(path.join(tmpDir, 'new-runtime-asset.js'), 'export const live = true;\n');
  const afterIdentity = await computeStaticTreeIdentity(tmpDir);
  assert.equal(afterIdentity, snapshotStaticTree(tmpDir).identity);
  assert.notEqual(afterIdentity, beforeIdentity);
  const workerResult = await pool.request('staticAssetEpoch', { root: tmpDir });
  assert.equal(workerResult.identity, afterIdentity);
});

test('R4-5 source guard: watch tick dispatches off-thread; pool failure keeps previous info; getAppVersionInfo serves the cache with no statSync', () => {
  const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  // The scheduler job must run the off-thread variant (pool:'io' does not offload by itself).
  assert.match(source, /run: async \(\) => checkAndBroadcastAppVersionOffThread\('watch'\)/);
  // Failure fallback = previous info (skip tick), never a main-thread stat/hash.
  const helperStart = source.indexOf('async function _refreshAppVersionInfoOffThread()');
  assert.notEqual(helperStart, -1);
  const helper = source.slice(helperStart, source.indexOf('\n}', source.indexOf('onFail', helperStart)));
  assert.match(helper, /onFail: \(\) => \(_appVersionInfoCache \? _appVersionInfoCache\.info : null\)/);
  // Interactive callers serve the cache without statting when the offload owns freshness.
  const infoStart = source.indexOf('function getAppVersionInfo(opts = {}) {');
  assert.notEqual(infoStart, -1);
  const infoHead = source.slice(infoStart, infoStart + 700);
  assert.match(infoHead, /CTM_APP_VERSION_OFFLOAD && !opts\.forceStat && _appVersionInfoCache/);
  // Env flag defaults ON with the !== '0' convention.
  assert.match(source, /CTM_APP_VERSION_OFFLOAD = process\.env\.CTM_APP_VERSION_OFFLOAD !== '0'/);
  assert.match(source, /_bootAppVersionInfo/);
  assert.match(source, /const _staticAssetEpochBreaker = createReadPoolBreaker\(\{/);
  const staticStart = source.indexOf('async function refreshStaticAssetEpochOffThread()');
  const staticEnd = source.indexOf('\n}', staticStart);
  assert.match(source.slice(staticStart, staticEnd), /breaker: _staticAssetEpochBreaker/);
  assert.match(source, /backendRestartRequired/);
  assert.match(source, /terminalProtocol:/);
  assert.match(source, /PUBLIC_ASSET_FILES/);
  assert.match(source, /APP_BUILD_ID_FILES[\s\S]*?\.\.\.PUBLIC_ASSET_FILES/);
  const broadcastStart = source.indexOf('function broadcastAppVersionHello');
  const broadcastEnd = source.indexOf('\n}', broadcastStart);
  assert.doesNotMatch(source.slice(broadcastStart, broadcastEnd), /_runtimeAppVersionInfo/,
    'serverHelloPayload owns the single runtime/boot projection');
});
