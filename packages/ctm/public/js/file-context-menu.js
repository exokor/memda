'use strict';

/*
 * file-context-menu.js — where does a clicked file reference go?
 *
 * Why this module exists: CTM only linkified `.md`/`.txt` (→ the doc reviewer).
 * This module generalizes that into a file router with two interactions:
 *   - smart LEFT-click  → open by type (html→new tab, md→doc reviewer, source→diff at file)
 *   - RIGHT-click       → a context menu offering every target explicitly
 *
 * The decision core (classifyFile / primaryActionForFile / targetsForFile) is pure and
 * node-unit-testable (mirrors screenshot-router.js). The DOM menu + router actions are
 * browser-only and degrade safely when a dependency is missing.
 */

(function initFileContextMenu(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.FileContextMenu = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildFileContextMenu() {
  const RESOLUTION = (typeof module === 'object' && module.exports)
    ? require('./file-resolution-client')
    : ((typeof window !== 'undefined' && window.CTMFileResolutionClient) || null);
  // The shared review-routing chokepoint (appends `machine=` for a box-owned target). A
  // no-op fallback keeps every menu action working in a shell that has not loaded
  // review-target.js yet (the phone case).
  const ReviewTarget = (typeof module === 'object' && module.exports)
    ? require('./review-target')
    : ((typeof window !== 'undefined' && window.ReviewTarget) || { url: (p) => p });
  // The ONE copy of the path rules (public/js/core/fs-path.js, a classic script on
  // the page and require()d by the node tests). Null in a shell that booted without it, which refuses
  // the link rather than guessing a flavor.
  const _ctmFsPath = (typeof module === 'object' && module.exports)
    ? require('./core/fs-path.js')
    : ((typeof window !== 'undefined' && window.CtmFsPath) || null);
  const HTML_EXTS = ['html', 'htm'];
  // html/htm ARE document types now (lib/document-review.js's
  // SUPPORTED_EXTENSIONS grew to match) — DOC_EXTS must mirror that set
  // exactly (tests/file-context-menu.test.js). ClassifyFile still checks HTML_EXTS
  // first below, so `.html` keeps its own 'html' classifyFile() type (menu labeling stays
  // distinct: "Open in reviewer" + a secondary "Open in new tab"), while its primary
  // left-click action now routes to the doc reviewer like every other doc type.
  const DOC_EXTS = ['md', 'markdown', 'mdown', 'txt', 'html', 'htm'];
  const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'ico', 'bmp'];
  const SOURCE_EXTS = [
    'js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'json', 'py', 'rb', 'go', 'rs', 'java',
    'c', 'h', 'cpp', 'cc', 'hpp', 'cs', 'php', 'swift', 'kt', 'scala', 'sh', 'bash',
    'zsh', 'yaml', 'yml', 'toml', 'ini', 'css', 'scss', 'less', 'sql', 'vue', 'svelte',
    'lua', 'pl', 'r', 'dart', 'ex', 'exs', 'elm', 'clj', 'hs', 'ml', 'gradle', 'xml',
    'rst', 'adoc',
  ];

  // --- pure decision core --------------------------------------------------------------
  function extOf(p) {
    const m = String(p || '').toLowerCase().match(/\.([a-z0-9]+)(?::\d+)?$/);
    return m ? m[1] : '';
  }

  // 'html' | 'doc' | 'source' | 'image' | 'other'
  function classifyFile(p) {
    const e = extOf(p);
    if (HTML_EXTS.includes(e)) return 'html';
    if (DOC_EXTS.includes(e)) return 'doc';
    if (IMAGE_EXTS.includes(e)) return 'image';
    if (SOURCE_EXTS.includes(e)) return 'source';
    return 'other';
  }

  // Default ON in source (`!== '0'`), never via plist/.env. When off, source reverts
  // to the historical open-diff behaviour and the invariant still holds — the href follows whatever
  // the click handler actually does, in both states.
  function sourceViewerEnabled() {
    try {
      if (typeof window === 'undefined') return true;
      return window.CTM_SOURCE_FILE_VIEWER !== '0';
    } catch { return true; }
  }

  // The default left-click action id for a path.
  // Source opens the FILE, not a branch-vs-main diff. A diff cannot render a file
  // that did not change, which is how clicking an unchanged path used to dead-end on
  // "No changes detected" — or silently show an unrelated file (reviews.js:1085).
  function primaryActionForFile(p) {
    switch (classifyFile(p)) {
      // html is a doc type now — the smart click opens the sandboxed Docs
      // pane (Rendered/Source/Split + the Blocks comment strip), not a bare new tab.
      // "Open in new tab" survives as a non-primary item in targetsForFile() below.
      case 'html': return 'open-doc';
      case 'doc': return 'open-doc';
      case 'source': return sourceViewerEnabled() ? 'open-source' : 'open-diff';
      default: return 'copy';
    }
  }

  // The right-click menu items for a path. The first item (primary) matches the
  // left-click action; common actions (copy / reveal) always trail.
  // opts: { changed?: boolean, base?: string, line?: number }
  //   changed === false -> the diff item is present but DISABLED with a reason. An honest
  //   disabled control beats a live link to "No changes detected". changed
  //   undefined means "not known yet", so the item stays enabled rather than asserting.
  function targetsForFile(p, opts) {
    const t = classifyFile(p);
    const o = opts || {};
    const items = [];
    if (t === 'source') {
      if (sourceViewerEnabled()) {
        items.push({ id: 'open-source', label: 'Open file', primary: true });
        const diff = { id: 'open-diff', label: 'Open in diff' };
        if (o.changed === false) {
          diff.enabled = false;
          diff.reason = o.base ? `no changes vs ${o.base}` : 'no changes';
        }
        items.push(diff);
      } else {
        items.push({ id: 'open-diff', label: 'Open in diff', primary: true });
      }
    } else if (t === 'doc') items.push({ id: 'open-doc', label: 'Open in reviewer', primary: true });
    // html's primary action is now the doc reviewer too (matches
    // primaryActionForFile) — "Open in new tab" survives as a non-primary item.
    else if (t === 'html') {
      items.push({ id: 'open-doc', label: 'Open in reviewer', primary: true });
      items.push({ id: 'open-html', label: 'Open in new tab' });
    }
    // Cross-type extras: a doc can also be opened raw in a tab.
    if (t === 'doc') items.push({ id: 'open-raw', label: 'Open raw in new tab' });
    // Opt-in only. Absent unless the user configured an editor, because a failed
    // scheme launch is undetectable from a web page — it must never be the only path.
    const editor = o.editor !== undefined ? o.editor : configuredEditor();
    if (editor && (t === 'source' || t === 'doc' || t === 'html')) {
      items.push({ id: 'open-editor', label: `Open in ${editor}` });
    }
    items.push({ id: 'sep' });
    items.push({ id: 'copy', label: 'Copy path' });
    if (o.line) items.push({ id: 'copy-line', label: `Copy path:${o.line}${o.col ? ':' + o.col : ''}` });
    // Reveal opens the file manager on the SERVING machine — meaningless (and refused by the
    // server) for a box-owned target, so it is omitted when the context names a machine.
    // The label is that machine's OS, never the browser's.
    if (!o.machine) items.push({ id: 'reveal', label: revealLabelForMachine(o.machine) });
    return items;
  }

  // --- editor deep links -------------------------------------------------
  // Opt-in only. These launch an external application from a string an AGENT printed, so
  // xterm's own warning applies — "Enabling this option without proper protection in
  // activate function may cause security issues" — and sanitization is ours to do:
  // fixed scheme allowlist, absolute path required, never `file://`.
  //
  // `file://` is not merely discouraged, it is inert: Chrome/Edge forbid navigation to a
  // file:// URL from an http:// origin and there is no opt-out, so emitting one would be
  // a silent no-op.
  const CONTROL_CHAR_RE = new RegExp('[\\u0000-\\u001f\\u007f]');

  const EDITOR_SCHEMES = ['vscode', 'vscode-insiders', 'cursor', 'idea', 'zed'];

  // Returns the deep link, or '' when it cannot be built safely. Never throws.
  function buildEditorUrl(editor, absPath, line, col, machineId) {
    const scheme = String(editor || '').trim().toLowerCase();
    if (!EDITOR_SCHEMES.includes(scheme)) return '';
    if (!_ctmFsPath) return '';                 // No rules, no guess
    const p = String(absPath || '');
    // Absolute in the SESSION MACHINE's flavor — a win32 path is absolute too, and
    // its deep link carries the drive as the first segment (`/C:/...`). Never guess a relative path.
    const flavor = _ctmFsPath.flavorForPath(p, machineId);
    if (!p || !_ctmFsPath.isAbsolutePath(p, flavor)) return '';
    if (CONTROL_CHAR_RE.test(p)) return '';   // control chars cannot appear in a real path
    const n = Math.max(1, Number(line) || 1);
    const c = Math.max(1, Number(col) || 1);
    // The documented VS Code form, which cursor/idea/zed follow:
    // vscode://file/<absolute path>:<line>:<column>
    const encodedPath = flavor === _ctmFsPath.WIN32
      ? _ctmFsPath.toFileUrlPath(p, flavor)
      : '/' + _ctmFsPath.splitSegments(p, flavor).map((part) => encodeURIComponent(part)).join('/');
    return `${scheme}://file${encodedPath}:${n}:${c}`;
  }

  // --- The reveal label names the SERVING machine's file manager ---------------
  //
  // The browser's own OS is irrelevant: a Mac browser viewing a Windows box must read "Explorer".
  // Two os sources, both classic-script bindings reached by BARE NAME under a typeof guard — never at
  // load, exactly like CtmFsPath's own `_nsMachineState` reader (js/core/fs-path.js:242), so this
  // module still loads under node:
  //   * a named machine -> its /api/machines row's `os` (session-commands.js binds the rows);
  //   * no machine (the local server) -> this box's own boot manifest, `executionHost.os`
  //     (index.html's `_currentInstanceManifest`, the same binding terminal/runtime-06.js reads).
  // '' means "this page has not heard of that OS", and the label then follows the path-flavor fold.
  function _osForMachine(machineId) {
    const wanted = String(machineId == null ? '' : machineId).trim();
    try {
      if (wanted) {
        const state = (typeof _nsMachineState !== 'undefined') ? _nsMachineState : null;
        const rows = state && Array.isArray(state.machines) ? state.machines : [];
        const row = rows.find((m) => m && String(m.instanceId || '') === wanted);
        return String((row && row.os) || '');
      }
      const manifest = (typeof _currentInstanceManifest !== 'undefined') ? _currentInstanceManifest : null;
      const host = manifest && manifest.executionHost;
      return String((host && host.os) || '');
    } catch (_) { /* expected: the picker/manifest binding is absent on a shell page */ }
    return '';
  }

  // The label for `machineId` ('' = the local server). A win32 path flavor is the only other signal
  // left, and it keeps today's Finder wording for every box this page cannot identify.
  function revealLabelForMachine(machineId) {
    const os = _osForMachine(machineId);
    if (os === 'win32') return 'Reveal in Explorer';
    if (os === 'linux') return 'Show in folder';
    if (os === 'darwin') return 'Reveal in Finder';
    return (_ctmFsPath && _ctmFsPath.flavorForMachine(machineId) === _ctmFsPath.WIN32)
      ? 'Reveal in Explorer'
      : 'Reveal in Finder';
  }

  // The configured editor, or '' when the user has not opted in. Unset => no menu item and
  // no behaviour change, which is the default.
  function configuredEditor() {
    try {
      if (typeof window === 'undefined') return '';
      const prefs = (window._ctmState && window._ctmState.prefs) || {};
      const raw = String(prefs.sourceEditor || '').trim().toLowerCase();
      return EDITOR_SCHEMES.includes(raw) ? raw : '';
    } catch { return ''; }
  }

  // Build the serve-html URL WITHOUT the auth token. The new tab is same-origin, so
  // the HttpOnly `ctm_token` cookie (set on page load) authenticates the request via
  // the server's cookie fallback. Putting the token in the URL leaked it into browser
  // history, the new tab's address bar, and server access logs.
  function buildServeHtmlUrl(project, filePath, machine) {
    return ReviewTarget.url('/api/reviews/serve-html?project=' + encodeURIComponent(project) +
      '&path=' + encodeURIComponent(filePath), machine);
  }

  // Canonical links resolve and authorize on the server; authentication stays in cookies/headers.
  const buildHtmlPreviewUrl = RESOLUTION.buildHtmlPreviewUrl;
  const buildRawTextUrl = RESOLUTION.buildRawTextUrl;
  const buildFileResolveUrl = RESOLUTION.buildFileResolveUrl;
  const classifyResolveResponse = RESOLUTION.classifyResolveResponse;

  const core = {
    HTML_EXTS, DOC_EXTS, SOURCE_EXTS, IMAGE_EXTS, extOf, classifyFile,
    primaryActionForFile, targetsForFile, buildServeHtmlUrl, buildHtmlPreviewUrl,
    buildRawTextUrl, buildFileResolveUrl, classifyResolveResponse,
    sourceViewerEnabled, buildEditorUrl, configuredEditor, EDITOR_SCHEMES, revealLabelForMachine,
  };
  if (typeof document === 'undefined') return core; // node: expose pure core only

  // --- router actions (browser) --------------------------------------------------------
  function _token() {
    try { return (window._ctmState && window._ctmState.token) || ''; } catch { return ''; }
  }

  function _toast(message, type, key) {
    if (typeof window.toast === 'function') window.toast(message, { type: type || 'error', key });
  }

  function _openNewTab(href) {
    const link = document.createElement('a');
    link.href = href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.click();
  }

  const resolutionClient = RESOLUTION.create({ token: _token, toast: _toast });
  const _resolveCanonical = resolutionClient.resolveCanonical;
  const _reportResolutionFailure = resolutionClient.reportFailure;
  const linkDiagnostics = resolutionClient.diagnostics;

  function _canonicalContext(outcome, ctx) {
    const resolved = outcome.resolved;
    return {
      path: resolved.path,
      cwd: ctx.cwd || '',
      sessionId: ctx.sessionId || '',
      machine: ctx.machine || '',
      line: ctx.line || 1,
      col: ctx.col || null,
      fragment: ctx.fragment || '',
    };
  }

  function _positionedPath(path, ctx) {
    let value = String(path || '') + ':' + Math.max(1, Number(ctx && ctx.line) || 1);
    if (ctx && ctx.col) value += ':' + Math.max(1, Number(ctx.col) || 1);
    if (ctx && ctx.fragment) value += '#' + ctx.fragment;
    return value;
  }

  // ctx: { cwd, sessionId, line, col }
  const Router = {
    async 'open-doc'(path, ctx) {
      if (!window.CR || typeof window.CR.openDocumentReference !== 'function') {
        _toast('The document reviewer is unavailable', 'error', 'document-reviewer-unavailable');
        return;
      }
      try {
        const canonical = _canonicalContext(await _resolveCanonical(path, ctx), ctx);
        window.CR.openDocumentReference(_positionedPath(canonical.path, canonical), canonical);
      } catch (error) {
        _reportResolutionFailure(error);
      }
    },
    'open-html'(path, ctx) {
      const project = ctx.cwd || '';
      if (!project) {
        _toast('Cannot preview this file because its session folder is unavailable', 'error', 'html-preview-missing-context');
        return;
      }
      const href = buildHtmlPreviewUrl(project, path, ctx.sessionId || '', ctx.machine);
      _openNewTab(ctx.fragment ? href + '#' + encodeURIComponent(ctx.fragment) : href);
    },
    'open-raw'(path, ctx) {
      const project = ctx.cwd || '';
      if (!project) {
        _toast('Cannot open raw text because its session folder is unavailable', 'error', 'raw-text-missing-context');
        return;
      }
      _openNewTab(buildRawTextUrl(project, path, ctx.sessionId || '', ctx.machine));
    },
    'open-diff'(path, ctx) {
      const project = ctx.cwd || '';
      if (!project) { Router.copy(path); return; }
      if (window.CR && typeof window.CR.openReviewForProject === 'function') {
        window.CR.openReviewForProject(project, ctx.sessionId || '', path);
      }
    },
    // The source file itself, at the line, via the read-only viewer.
    async 'open-source'(path, ctx) {
      if (!window.CR || typeof window.CR.openSourceView !== 'function') {
        _toast('The source viewer is unavailable', 'error', 'source-viewer-unavailable');
        return;
      }
      try {
        const canonical = _canonicalContext(await _resolveCanonical(path, ctx), ctx);
        window.CR.openSourceView(canonical.path, canonical.line, canonical);
      } catch (error) {
        _reportResolutionFailure(error);
      }
    },
    'copy-line'(path, ctx) {
      const line = Number(ctx && ctx.line) || 1;
      const col = Number(ctx && ctx.col) || null;
      Router.copy(`${path}:${line}${col ? ':' + col : ''}`);
    },
    // Resolves a relative path against the session cwd first — buildEditorUrl
    // refuses anything not absolute rather than guessing.
    async 'open-editor'(path, ctx) {
      const editor = configuredEditor();
      if (!editor) {
        _toast('Choose an editor in Settings before opening this file', 'error', 'editor-not-configured');
        return;
      }
      try {
        const outcome = await _resolveCanonical(path, ctx);
        const url = buildEditorUrl(editor, outcome.resolved.path, ctx && ctx.line, ctx && ctx.col, ctx && ctx.machine);
        if (!url) throw Object.assign(new Error('Could not build an editor link for this path'), { kind: 'invalid' });
        window.location.href = url;
      } catch (error) {
        _reportResolutionFailure(error);
      }
    },
    copy(path) {
      // One clipboard writer — the async API then a hidden-textarea execCommand,
      // so a plain-http origin copies too. Both toasts keep their existing wording.
      return CtmClientPlatform.copyText(String(path || '')).then(
        (result) => {
          if (result && result.ok) _toast('Copied path', 'success', 'file-copy-success');
          else _toast('Could not copy path: ' + ((result && result.error) || 'clipboard unavailable'), 'error', 'file-copy-error');
        },
        (error) => _toast('Could not copy path: ' + (error && error.message || 'clipboard unavailable'), 'error', 'file-copy-error')
      );
    },
    async reveal(path, ctx) {
      try {
        const outcome = await _resolveCanonical(path, ctx);
        const resolved = outcome.resolved;
        const response = await fetch(ReviewTarget.url('/api/reviews/reveal', ctx && ctx.machine), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + _token() },
          body: JSON.stringify({
            project: ctx.cwd || '',
            path: resolved.path,
            sessionId: ctx.sessionId || '',
            machine: ctx.machine || undefined,
          }),
        });
        if (!response.ok) throw Object.assign(new Error('Reveal request failed with HTTP ' + response.status), { kind: 'error' });
      } catch (error) {
        _reportResolutionFailure(error);
      }
    },
  };

  // Smart left-click: run the primary action for the file type.
  function route(path, ctx) {
    const action = primaryActionForFile(path);
    if (Router[action]) Router[action](path, ctx || {});
  }

  // --- DOM context menu ----------------------------------------------------------------
  let _menuEl = null;
  function closeMenu() {
    if (_menuEl) { _menuEl.remove(); _menuEl = null; }
    document.removeEventListener('mousedown', _onDocMouseDown, true);
    document.removeEventListener('keydown', _onKey, true);
  }
  function _onDocMouseDown(e) { if (_menuEl && !_menuEl.contains(e.target)) closeMenu(); }
  function _onKey(e) { if (e.key === 'Escape') closeMenu(); }

  function _esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function openMenu(x, y, path, ctx) {
    closeMenu();
    ctx = ctx || {};
    const items = targetsForFile(path, { line: ctx.line, changed: ctx.changed, base: ctx.base, machine: ctx.machine });
    const menu = document.createElement('div');
    menu.className = 'ctm-file-menu';
    menu.setAttribute('role', 'menu');
    let html = `<div class="ctm-file-menu-head" title="${_esc(path)}">${_esc(path)}</div>`;
    for (const it of items) {
      if (it.id === 'sep') { html += '<div class="ctm-file-menu-sep"></div>'; continue; }
      // An item we know leads nowhere is shown DISABLED with the reason, not hidden
      // and not live. Hiding it would be confusing; leaving it live is the "No changes
      // detected" dead end this menu exists to remove.
      const off = it.enabled === false;
      const label = off && it.reason ? `${it.label} — ${it.reason}` : it.label;
      html += `<button class="ctm-file-menu-item${it.primary ? ' primary' : ''}${off ? ' disabled' : ''}"`
        + ` type="button" data-action="${_esc(it.id)}" role="menuitem"${off ? ' disabled aria-disabled="true"' : ''}`
        + `${off && it.reason ? ` title="${_esc(it.reason)}"` : ''}>${_esc(label)}</button>`;
    }
    menu.innerHTML = html;
    menu.addEventListener('click', (ev) => {
      const btn = ev.target.closest('.ctm-file-menu-item');
      if (!btn || btn.disabled) return;
      const action = btn.getAttribute('data-action');
      closeMenu();
      if (Router[action]) Router[action](path, ctx);
    });
    document.body.appendChild(menu);
    _menuEl = menu;
    // Position within viewport (flip if it would overflow).
    const r = menu.getBoundingClientRect();
    const vw = window.innerWidth, vh = window.innerHeight;
    const px = Math.min(x, vw - r.width - 8);
    const py = Math.min(y, vh - r.height - 8);
    menu.style.left = Math.max(8, px) + 'px';
    menu.style.top = Math.max(8, py) + 'px';
    setTimeout(() => {
      document.addEventListener('mousedown', _onDocMouseDown, true);
      document.addEventListener('keydown', _onKey, true);
    }, 0);
  }

  return Object.assign(core, { route, openMenu, closeMenu, Router, linkDiagnostics });
});
