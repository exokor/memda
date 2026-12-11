'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { resolveBrowserLaunchOptions } = require('./rendering/browser-launch-options');

test('uses Metal through ANGLE for native GPU rendering on macOS', () => {
  assert.deepEqual(resolveBrowserLaunchOptions({ nativeGpu: true, platform: 'darwin' }), {
    args: ['--use-gl=angle', '--use-angle=metal'],
  });
});

test('keeps native GPU rendering automatic outside macOS', () => {
  assert.deepEqual(resolveBrowserLaunchOptions({ nativeGpu: true, platform: 'linux' }), { args: [] });
});

test('keeps software rendering on the default path', () => {
  assert.deepEqual(resolveBrowserLaunchOptions({ nativeGpu: false, platform: 'darwin' }), {
    args: ['--use-gl=angle', '--use-angle=swiftshader'],
  });
});

test('preserves an executable path override', () => {
  assert.deepEqual(resolveBrowserLaunchOptions({
    nativeGpu: true,
    platform: 'darwin',
    executablePath: '/Applications/Chromium.app/Contents/MacOS/Chromium',
  }), {
    args: ['--use-gl=angle', '--use-angle=metal'],
    executablePath: '/Applications/Chromium.app/Contents/MacOS/Chromium',
  });
});

test('functional curated lanes use the default renderer and standalone latency opts into native GPU', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  const curated = packageJson.scripts['test:render:smoke:curated'];
  assert.match(curated, /CTM_RENDER_TRACE=off playwright test[^&]*--project=curated-latency-cat/);
  assert.doesNotMatch(curated, /CTM_STATE_SYNC=1/);
  assert.doesNotMatch(curated, /CTM_RENDER_NATIVE_GPU|typing-supersede-chain|verify-latency-assertion-bites/);
  assert.match(packageJson.scripts['test:latency'], /^CTM_RENDER_NATIVE_GPU=1 CTM_STATE_SYNC=1 CTM_RENDER_TRACE=off /);
});

test('standalone verifier exercises the remaining latency assertion target', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.equal(packageJson.scripts['test:latency:assertion-bites'], 'node bin/verify-latency-assertion-bites.js');
  const verifier = fs.readFileSync(path.join(__dirname, '..', 'bin', 'verify-latency-assertion-bites.js'), 'utf8');
  assert.match(verifier, /name: 'typing-under-compact-burst \(active-session\)'/);
  assert.doesNotMatch(verifier, /typing-supersede-chain/);
  assert.doesNotMatch(verifier, /quarantineEntryFor/);
});

test('linux software rendering launches with a copy of env minus DISPLAY and WAYLAND_DISPLAY', () => {
  const env = { DISPLAY: ':10.0', WAYLAND_DISPLAY: 'w', PATH: '/p', HOME: '/h' };
  const out = resolveBrowserLaunchOptions({ nativeGpu: false, platform: 'linux', env });
  assert.deepEqual(out.env, { PATH: '/p', HOME: '/h' });
  assert.deepEqual(env, { DISPLAY: ':10.0', WAYLAND_DISPLAY: 'w', PATH: '/p', HOME: '/h' });
});

test('linux software headed rendering keeps the display (no env key)', () => {
  const out = resolveBrowserLaunchOptions({ nativeGpu: false, platform: 'linux', env: { DISPLAY: ':0' }, headed: true });
  assert.equal('env' in out, false);
});

test('linux native GPU rendering has no env key', () => {
  const out = resolveBrowserLaunchOptions({ nativeGpu: true, platform: 'linux', env: { DISPLAY: ':0' } });
  assert.equal('env' in out, false);
});

test('linux headless software rendering disables the GPU process (no /dev/dri wedge); headed and macOS keep it', () => {
  assert.deepEqual(resolveBrowserLaunchOptions({ nativeGpu: false, platform: 'linux', env: {} }).args,
    ['--use-gl=angle', '--use-angle=swiftshader', '--disable-gpu']);
  assert.deepEqual(resolveBrowserLaunchOptions({ nativeGpu: false, platform: 'linux', env: {}, headed: true }).args,
    ['--use-gl=angle', '--use-angle=swiftshader']);
  assert.ok(!resolveBrowserLaunchOptions({ nativeGpu: false, platform: 'darwin' }).args.includes('--disable-gpu'));
  assert.ok(!resolveBrowserLaunchOptions({ nativeGpu: true, platform: 'linux' }).args.includes('--disable-gpu'));
});
