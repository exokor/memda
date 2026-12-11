//@provides: CtmClientPlatform
// The ONE copy of the client's
// platform rules: which OS the BROWSER runs on, which modifier is "primary" there, what a chord reads
// as, whether a keystroke is an IME composition, and a clipboard writer that works off a secure
// context. Nothing here keys on the SERVER's OS; that comes from the machine manifest instead.
//
// Dual mode, exactly like js/core/fs-path.js, js/core/grant-card.js and js/core/owner-asks-inbox.js: a
// plain classic script (no bundler, no module system on the page) that publishes `CtmClientPlatform`
// on the global object, and a CommonJS module the Node tests require. There is NO require() and no
// Node builtin in this file. Nothing touches the DOM, timers or the network at load, and nothing runs
// at load beyond defining the functions: the page may load this file before the machine list exists.
//
// Every function takes an optional `env` ({ navigator, isSecureContext, document }) so a test can
// inject a fixture; the production default is globalThis. tests/client-fs-path.test.js is the gate
// that keeps new navigator.platform / navigator.clipboard.writeText( / literal ⌘ or ⌥ sites from
// appearing outside this module — the module is the one place those names are allowed to live.

(function (root) {
  'use strict';

  // The production environment. `envOf` is why every reader below can be handed a fixture object
  // without a null check at the call site.
  const GLOBAL_ENV = typeof globalThis !== 'undefined' ? globalThis : root;
  function envOf(env) {
    return env && typeof env === 'object' ? env : GLOBAL_ENV;
  }

  function navigatorOf(env) {
    const nav = env.navigator;
    return nav && typeof nav === 'object' ? nav : null;
  }

  // clientOs memoisation is per env OBJECT (WeakMap), so a page pays the detection once and a test
  // that reuses one fixture object sees a stable answer. A fresh object is a fresh detection.
  const OS_CACHE = new WeakMap();

  // One fold from the two spellings a browser reports to this module's six names (the chain).
  function fromUserAgentData(platform) {
    if (platform === 'macOS') return 'mac';
    if (platform === 'Windows') return 'windows';
    if (platform === 'Linux' || platform === 'Chrome OS') return 'linux';
    if (platform === 'Android') return 'android';
    if (platform === 'iOS') return 'ios';
    return '';
  }

  function fromPlatform(platform) {
    const value = String(platform || '');
    if (/^Mac/.test(value)) return 'mac';
    if (/^Win/.test(value)) return 'windows';
    if (/Linux|X11/.test(value)) return 'linux';
    if (/iPhone|iPad|iPod/.test(value)) return 'ios';
    return '';
  }

  function fromUserAgent(userAgent) {
    const value = String(userAgent || '');
    if (/Windows NT/.test(value)) return 'windows';
    if (/Mac OS X/.test(value)) return 'mac';
    if (/Android/.test(value)) return 'android';
    if (/Linux/.test(value)) return 'linux';
    return '';
  }

  // The client OS, and the ONLY reader of navigator.platform in public/.
  // Order: userAgentData.platform, then platform (MDN discourages it — the spec allows ""), then
  // userAgent. 'other' when nothing matches; a caller must never treat 'other' as a platform.
  function clientOs(env) {
    const e = envOf(env);
    const cached = OS_CACHE.get(e);
    if (cached) return cached;
    const nav = navigatorOf(e);
    let os = '';
    if (nav) {
      const uaData = nav.userAgentData;
      if (uaData && typeof uaData === 'object') os = fromUserAgentData(uaData.platform);
      if (!os) os = fromPlatform(nav.platform);
      if (!os) os = fromUserAgent(nav.userAgent);
    }
    const resolved = os || 'other';
    OS_CACHE.set(e, resolved);
    return resolved;
  }

  // Replaces every /Mac|iPhone|iPad|iPod/ copy in the client. iOS counts as Mac because an iPad
  // keyboard has a Command key.
  function isMacClient(env) {
    const os = clientOs(env);
    return os === 'mac' || os === 'ios';
  }

  // ADAPTED from tinykeys' `$mod` rule (MIT, src/tinykeys.ts
  // `$mod`): Meta on a Mac, Control everywhere else, and NOT both at once, so a real Cmd keypress on a
  // keyboard sent Ctrl as well (or a Ctrl chord that happens to carry Meta) does not double-match.
  function isPrimaryMod(e, env) {
    if (!e) return false;
    return isMacClient(env) ? !!e.metaKey && !e.ctrlKey : !!e.ctrlKey && !e.metaKey;
  }

  // The one label builder. A spec is 'Mod+K', 'Mod+Shift+V', 'Mod+Enter', 'Alt+Enter', 'Mod+[',
  // ... — the tokens Mod/Shift/Alt/Enter/Left/Right plus a literal key. Mac writes glyphs with no
  // separator (⌘⇧V); every other platform spells the modifiers out with '+' (Ctrl+Shift+V).
  const MAC_TOKENS = { Mod: '⌘', Shift: '⇧', Alt: '⌥', Enter: '↵', Left: '←', Right: '→' };
  const PLAIN_TOKENS = { Mod: 'Ctrl', Shift: 'Shift', Alt: 'Alt', Enter: 'Enter', Left: 'Left', Right: 'Right' };

  function chordLabel(spec, env) {
    const mac = isMacClient(env);
    const tokens = String(spec == null ? '' : spec).split('+');
    const parts = tokens.map((token) => {
      const table = mac ? MAC_TOKENS : PLAIN_TOKENS;
      return Object.prototype.hasOwnProperty.call(table, token) ? table[token] : token;
    });
    return parts.join(mac ? '' : '+');
  }

  // MDN's IME guard (https://developer.mozilla.org/en-US/docs/Web/API/Element/keydown_event) plus
  // keyCode 229, which is what Safari still reports when compositionend fired before keydown
  // (WebKit bug 165004). A composer that sends on the Enter which confirms a Pinyin candidate
  // submits half-composed text.
  function isImeComposing(e) {
    return !!(e && (e.isComposing === true || e.keyCode === 229));
  }

  // Whether this page may read the clipboard programmatically. navigator.clipboard is
  // secure-context-only (MDN Clipboard API), so a plain-http LAN origin answers false and the caller
  // must let the browser's own paste event deliver text instead.
  function canReadClipboard(env) {
    const e = envOf(env);
    if (e.isSecureContext !== true) return false;
    const nav = navigatorOf(e);
    const clipboard = nav && nav.clipboard;
    return !!clipboard && typeof clipboard.readText === 'function';
  }

  function messageOf(error) {
    if (error && typeof error.message === 'string' && error.message) return error.message;
    return String(error == null ? '' : error);
  }

  function withError(result, error) {
    if (error) result.error = error;
    return result;
  }

  // The one clipboard writer. Order: the async Clipboard API when the context is secure and it
  // exists, then a hidden-textarea execCommand('copy') (deprecated, kept only as the last resort).
  // It resolves { ok, method, error? } and NEVER throws, never rejects, and never logs the text —
  // callers toast on ok:false. `/public/**` may not call navigator.clipboard.writeText( itself.
  async function copyText(text, env, isCurrent) {
    const e = envOf(env);
    const value = String(text == null ? '' : text);
    let error = '';
    try {
      const nav = navigatorOf(e);
      const clipboard = nav && nav.clipboard;
      if (e.isSecureContext === true && clipboard && typeof clipboard.writeText === 'function') {
        try {
          await clipboard.writeText(value);
          return { ok: true, method: 'async' };
        } catch (writeError) {
          error = messageOf(writeError);
        }
      }
      // Re-check the caller's staleness before the deprecated execCommand fallback, so a
      // completion whose session was retired mid-write cannot draw focus or a clipboard write into
      // a new surface (mobile-pwa.spec.js "consolidation: phone clipboard completion …").
      if (typeof isCurrent === 'function' && !isCurrent()) return withError({ ok: false, method: 'stale' }, error);
      const doc = e.document;
      if (doc && typeof doc.execCommand === 'function' && typeof doc.createElement === 'function') {
        let area = null;
        // The hidden textarea takes focus to be selected; give it back afterwards (a terminal or a
        // composer must keep the keyboard after a Ctrl+C copy).
        const previous = doc.activeElement || null;
        try {
          area = doc.createElement('textarea');
          area.value = value;
          area.setAttribute('readonly', '');
          if (area.style) { area.style.position = 'fixed'; area.style.left = '-9999px'; area.style.top = '0'; }
          const host = doc.body || doc.documentElement || null;
          if (host && typeof host.appendChild === 'function') host.appendChild(area);
          if (typeof area.select === 'function') area.select();
          if (typeof area.setSelectionRange === 'function') area.setSelectionRange(0, value.length);
          const ok = doc.execCommand('copy') === true;
          return ok ? { ok: true, method: 'execCommand' } : withError({ ok: false, method: 'execCommand' }, error);
        } catch (execError) {
          return withError({ ok: false, method: 'execCommand' }, error || messageOf(execError));
        } finally {
          try {
            if (area && area.parentNode && typeof area.parentNode.removeChild === 'function') {
              area.parentNode.removeChild(area);
            }
            if (previous && previous !== area && typeof previous.focus === 'function') previous.focus();
          } catch (_) { /* expected: a stub document may have no removable parent or focusable element */ }
        }
      }
      return withError({ ok: false, method: 'none' }, error);
    } catch (unexpected) {
      // The promise contract is "never rejects"; a broken env object must still resolve, not throw.
      return withError({ ok: false, method: 'none' }, messageOf(unexpected));
    }
  }

  const api = {
    clientOs,
    isMacClient,
    isPrimaryMod,
    chordLabel,
    isImeComposing,
    canReadClipboard,
    copyText,
  };

  // The global the page reads. `const CtmClientPlatform` is what client-globals-lint.js looks for as
  // this module's declaration of the name it @provides.
  const CtmClientPlatform = api;

  if (typeof module !== 'undefined' && module && module.exports) module.exports = CtmClientPlatform;
  if (root) root.CtmClientPlatform = CtmClientPlatform;
}(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this)));
