//@provides: CtmServerOsText
// The ONE copy of the
// server-OS wording the setup page prints: the human name of the SERVING machine's OS, and the
// devtunnel install/upgrade command that machine takes.
//
// This is the server's OS (the box CTM runs on), never the browser's. GET /api/setup/network
// (lib/api/setup-network.js -> lib/platform-service.js hostRuntimeInfo) answers `host_platform`
// (`process.platform`: 'darwin' | 'linux' | 'win32'); setup.js keeps that payload and hands the
// platform string to the pure functions here. Browser-side detection is a different question and
// lives in js/core/client-platform.js; the two are deliberately separate.
//
// Dual mode, exactly like js/core/client-platform.js and js/core/fs-path.js: a plain classic script
// (no bundler, no module system on the page) that publishes `CtmServerOsText` on the global object,
// and a CommonJS module the Node tests require. There is NO require() and no Node builtin here, and
// nothing runs at load beyond defining the functions — the page loads this before setup.js.
//
// An unknown or absent platform normalizes to '' and keeps the OS-neutral default the page had
// before (today's brew command, '' for the name), so a payload that has not landed yet never
// guesses at the server's OS.

(function (root) {
  'use strict';

  // One fold from whatever the payload spelled to this module's canonical platform string.
  function normalize(raw) {
    return String(raw == null ? '' : raw).toLowerCase();
  }

  // The name a person reads for the server's OS; '' when the platform is absent or unrecognised.
  function osName(os) {
    var platform = normalize(os);
    if (platform === 'win32') return 'Windows';
    if (platform === 'darwin') return 'macOS';
    if (platform === 'linux') return 'Linux';
    return '';
  }

  // The default devtunnel install command for the server's OS. Linux (and an unknown platform)
  // keeps today's default; a server-provided `commands.install.display` still wins at the call site.
  function devtunnelInstall(os) {
    return normalize(os) === 'win32' ? 'winget install Microsoft.devtunnel' : 'brew install --cask devtunnel';
  }

  // The matching upgrade command (Linux and an unknown platform keep today's default).
  function devtunnelUpgrade(os) {
    return normalize(os) === 'win32' ? 'winget upgrade Microsoft.devtunnel' : 'brew upgrade --cask devtunnel';
  }

  // The serving machine's platform from a /api/setup/network payload ('' when absent).
  function fromSettings(settings) {
    var d = settings || {};
    return normalize(d.host_platform || d.hostPlatform || d.platform || '');
  }

  const api = { normalize, osName, devtunnelInstall, devtunnelUpgrade, fromSettings };

  // The global the page reads. `const CtmServerOsText` is what client-globals-lint.js looks for as
  // this module's declaration of the name it @provides.
  const CtmServerOsText = api;

  if (typeof module !== 'undefined' && module && module.exports) module.exports = CtmServerOsText;
  if (root) root.CtmServerOsText = CtmServerOsText;
}(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this)));
