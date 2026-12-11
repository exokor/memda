'use strict';

// Empty arguments can leave macOS headless Chromium on SwiftShader. Select
// Metal explicitly for native performance runs; keep functional tests on software.
// Linux headless software runs drop DISPLAY/WAYLAND_DISPLAY: a dead SSH X11 forward makes ANGLE
// fail xcb_connect and leaves no WebGL; headless needs no display server.
function resolveBrowserLaunchOptions({ nativeGpu, platform, executablePath, env = process.env, headed = false }) {
  const args = nativeGpu
    ? (platform === 'darwin' ? ['--use-gl=angle', '--use-angle=metal'] : [])
    : ['--use-gl=angle', '--use-angle=swiftshader'];
  const result = { args, ...(executablePath ? { executablePath } : {}) };
  if (!nativeGpu && platform === 'linux' && !headed) {
    // Nightly: on a Linux host with no usable /dev/dri the ANGLE/SwiftShader GPU process
    // init fails (VK_ERROR_INCOMPATIBLE_DRIVER), and after a test disposes its context the browser
    // goes idle and never answers the next Target.createBrowserContext (the next test dies in
    // beforeEach). --disable-gpu removes that wedge and WebGL stays available (browser-renderer-lane
    // asserts activeRendererMode === 'webgl').
    args.push('--disable-gpu');
    const launchEnv = { ...env };
    delete launchEnv.DISPLAY;
    delete launchEnv.WAYLAND_DISPLAY;
    result.env = launchEnv;
  }
  return result;
}

module.exports = { resolveBrowserLaunchOptions };
