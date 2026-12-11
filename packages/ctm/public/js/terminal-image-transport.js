(function () {
  'use strict';

  function providerAcceptsImagePathPaste(agentType) {
    var provider = String(agentType || '').toLowerCase();
    return provider === 'claude' || provider === 'codex';
  }

  function providerPromptMarker(agentType, line) {
    var provider = String(agentType || '').toLowerCase();
    var value = String(line || '').replace(/\u00a0/g, ' ');
    var match = null;
    if (provider === 'codex') match = value.match(/^(?:›|❯|>)\s/) || value.match(/^user\s*[:>]\s+/i);
    else if (provider === 'claude') match = value.match(/^❯\s/);
    return match ? { contentStart: match[0].length } : null;
  }

  // The ONE copy of the client's path rules (public/js/core/fs-path.js). On the page it
  // is a classic-script global published at that file's load (`globalThis.CtmFsPath`); under Node —
  // the unit tests, and the server seam through lib/terminal-image-transport.js — it is this require.
  // No path rule is re-implemented below: `isAbsolutePath` is the single authority for "absolute in
  // THIS machine's flavor", and the flavor is always an argument (never the ambient platform).
  function fsPathRules() {
    if (typeof globalThis !== 'undefined' && globalThis.CtmFsPath) return globalThis.CtmFsPath;
    if (typeof require === 'function') return require('./core/fs-path');
    return null;
  }

  // The old test was `value.charAt(0) !==
  // '/'`, which refuses every Windows absolute path (`C:\...`, `C:/...`, `\\server\share\...`). Ask
  // the flavor's own rule instead. `flavor` defaults to 'posix' (the `!== 'win32'` fold), so a
  // caller that has not yet threaded the session's machine through keeps today's behaviour exactly.
  function isAbsoluteProviderPath(value, flavor) {
    var rules = fsPathRules();
    if (rules && typeof rules.isAbsolutePath === 'function') {
      return !!rules.isAbsolutePath(value, flavor === 'win32' ? 'win32' : 'posix');
    }
    // No rules module on this page at all (never loaded, and no `require`): the pre-change posix test.
    return String(value).charAt(0) === '/';
  }

  function quoteProviderPath(filePath, flavor) {
    var value = String(filePath || '').replace(/[\x00-\x1f\x7f]/g, '');
    if (!value) throw new TypeError('A provider image path is required');
    // A win32 shell (PowerShell / cmd) does not read the posix single-quote escape, and a
    // Windows path legitimately contains backslashes, so quote with DOUBLE quotes only when the path
    // needs it (whitespace, `'` or `"`), escaping an inner `"` as `\"`; a bare path is left bare.
    if (flavor === 'win32') {
      return /[\s'"]/.test(value) ? '"' + value.replace(/"/g, '\\"') + '"' : value;
    }
    return /[^\w@%+=:,./-]/.test(value) ? "'" + value.replace(/'/g, "'\\''") + "'" : value;
  }

  function bracketedPastePayload(content) {
    return '\x1b[200~' + String(content || '').replace(/\x1b/g, '') + '\x1b[201~';
  }

  function providerPathPastePayload(filePath, flavor) {
    return bracketedPastePayload(quoteProviderPath(filePath, flavor));
  }

  function providerPathReferenceText(filePath) {
    var value = String(filePath || '').replace(/[\x00-\x1f\x7f]/g, '');
    if (!value) throw new TypeError('A provider image path is required');
    return ' [Attached image: ' + JSON.stringify(value) + '] ';
  }

  function providerExplicitReferencePastePayload(filePath, flavor) {
    var value = String(filePath || '');
    if (!value || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value) || !isAbsoluteProviderPath(value, flavor)) {
      throw new TypeError('A valid absolute provider image reference is required');
    }
    if (!/\.(?:png|jpe?g|gif|webp|heic|heif|bmp|tiff?)$/i.test(value)) {
      throw new TypeError('The provider reference must name an image file');
    }
    return providerPathPastePayload(value, flavor);
  }

  var api = {
    providerAcceptsImagePathPaste: providerAcceptsImagePathPaste,
    providerPromptMarker: providerPromptMarker,
    quoteProviderPath: quoteProviderPath,
    bracketedPastePayload: bracketedPastePayload,
    providerPathPastePayload: providerPathPastePayload,
    providerPathReferenceText: providerPathReferenceText,
    providerExplicitReferencePastePayload: providerExplicitReferencePastePayload,
  };
  if (typeof window !== 'undefined') window.TerminalImageTransport = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
