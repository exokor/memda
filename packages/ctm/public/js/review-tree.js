'use strict';

/*
 * review-tree.js — the Review page's left rail becomes the whole repo tree,
 * not just the flat changed-files list reviews.js used to render there. A clean
 * repo is browsable instead of blank; any row opens either its diff or the read-only source
 * viewer in the center pane.
 *
 * Same shape as review-sources-panel.js: a pure render/build core (node-unit-testable) plus
 * browser-only DOM wiring, attached as `window.ReviewTree`. reviews.js calls `mount(el, opts)`
 * on every repaint (idempotent — event binding happens once per el) and never renders
 * `#cr-file-tree` itself anymore.
 */

(function initReviewTree(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.ReviewTree = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildReviewTree() {
  // Every attribute below (data-*, title, value) uses HTML-attribute escaping — a JS-
  // string escaper (the old `_escAttr`, which turned `'` into `\x27`) rendered a bogus
  // attribute value for a path containing an apostrophe, breaking click routing.
  function _escHtml(s) {
    return (s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // --- pure core -------------------------------------------------------------------------

  // Builds a nested { dirs: Map<name,node>, files: [{name,path}] } tree from a flat list of
  // repo-relative paths (tracked entries + untracked paths, already deduped by the caller).
  // A bare filename (no '/') lands directly in the root node's `files`.
  // The viewed-state key `<path>@<blob>` reviews.js persists —
  // `tree.blobs[path]` (the real working-tree hash) wins over the committed `entries[].sha`
  // fallback. Takes `tree` explicitly (not an implicit crState read) so it's pure/testable.
  function blobForPath(tree, p) {
    const fresh = tree && tree.blobs && tree.blobs[p];
    if (fresh) return fresh;
    const hit = ((tree && tree.entries) || []).find((e) => e.path === p);
    return (hit && hit.sha) || '';
  }

  function buildTree(paths) {
    const root = { name: '', path: '', dirs: new Map(), files: [] };
    for (const p of paths) {
      if (!p) continue;
      const parts = String(p).split('/');
      let node = root;
      for (let i = 0; i < parts.length - 1; i++) {
        const name = parts[i];
        const dirPath = parts.slice(0, i + 1).join('/');
        let child = node.dirs.get(name);
        if (!child) { child = { name, path: dirPath, dirs: new Map(), files: [] }; node.dirs.set(name, child); }
        node = child;
      }
      node.files.push({ name: parts[parts.length - 1], path: p });
    }
    return root;
  }

  // Sort order within one folder: folders before files; within files, changed/untracked
  // before clean; then alphabetical (applied to folders too, among themselves).
  // In Docs mode (opts.docOrder), the root's `docs/` folder and
  // any root `README*` file sort first — Array.sort is stable (guaranteed since ES2019 /
  // every Node this project runs on), so layering a second docs-first sort on top of the
  // existing one just reorders ties without disturbing the rest of the order.
  function _sortedDirs(node, opts) {
    const list = [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name));
    if (opts && opts.docOrder && node.path === '') {
      list.sort((a, b) => (a.name === 'docs' ? 0 : 1) - (b.name === 'docs' ? 0 : 1));
    }
    return list;
  }
  function sortedFiles(node, opts) {
    const o = opts || {};
    const m = o.marks || {};
    const list = [...node.files].sort((a, b) => {
      const ra = m[a.path] ? 0 : 1;
      const rb = m[b.path] ? 0 : 1;
      if (ra !== rb) return ra - rb;
      return a.name.localeCompare(b.name);
    });
    if (o.docOrder && node.path === '') {
      list.sort((a, b) => (/^readme/i.test(a.name) ? 0 : 1) - (/^readme/i.test(b.name) ? 0 : 1));
    }
    return list;
  }

  // Ancestor folder paths (not including the file itself) for a set of file paths — used
  // both for "default expanded" (ancestors of changed files) and for filter-with-ancestors.
  function ancestorsOf(paths) {
    const out = new Set();
    for (const p of paths || []) {
      const parts = String(p || '').split('/');
      for (let i = 1; i < parts.length; i++) out.add(parts.slice(0, i).join('/'));
    }
    return out;
  }

  // Every path (tracked + untracked) that matches `query` as a case-insensitive substring,
  // pure so the filter box's narrowing logic is node-testable without the DOM.
  function matchingPaths(paths, query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return paths.slice();
    return paths.filter((p) => p.toLowerCase().includes(q));
  }

  // A folder renders only if it has at least one qualifying descendant FILE under the
  // current filter/changed-only decisions — otherwise "Changed only" on a repo with one
  // changed file deep in a tree would still show every ancestor's SIBLING folders as empty,
  // expandable dead ends.
  function _dirHasVisibleFile(node, opts) {
    const isVisible = (path) => !opts.visibleSet || opts.visibleSet.has(path);
    for (const file of node.files) {
      if (!isVisible(file.path)) continue;
      if (opts.changedOnly && !(opts.marks || {})[file.path]) continue;
      return true;
    }
    for (const dir of node.dirs.values()) {
      if (isVisible(dir.path) && _dirHasVisibleFile(dir, opts)) return true;
    }
    return false;
  }

  // Flattened, in-render-order list of visible FILE paths for a built tree, given the same
  // expand/filter/changed-only decisions the HTML renderer uses — this is also what powers
  // keyboard j/k tree navigation (visibleFilePaths() below reads the cached result of the
  // last render).
  function flattenVisible(node, opts, out) {
    out = out || [];
    const o = opts || {};
    const isVisible = (path) => !o.visibleSet || o.visibleSet.has(path);
    for (const dir of _sortedDirs(node, o)) {
      if (!isVisible(dir.path) || !_dirHasVisibleFile(dir, o)) continue;
      out.push({ type: 'dir', path: dir.path, name: dir.name });
      if (o.isExpanded && o.isExpanded(dir.path)) flattenVisible(dir, o, out);
    }
    for (const file of sortedFiles(node, o)) {
      if (!isVisible(file.path)) continue;
      if (o.changedOnly && !(o.marks || {})[file.path]) continue;
      out.push({ type: 'file', path: file.path, name: file.name });
    }
    return out;
  }

  function _rowHtml(row, depth, opts) {
    const indent = `style="padding-left:${8 + depth * 14}px"`;
    if (row.type === 'dir') {
      const expanded = !!(opts.isExpanded && opts.isExpanded(row.path));
      return `<div class="cr-tree-row cr-tree-dir" ${indent} data-tree-path="${_escHtml(row.path)}" data-tree-type="dir">
        <span class="cr-tree-chevron">${expanded ? '&#x25BE;' : '&#x25B8;'}</span>
        <span class="cr-tree-name">${_escHtml(row.name)}</span>
      </div>`;
    }
    const marks = opts.marks || {};
    const isUntracked = !!(opts.untrackedSet && opts.untrackedSet.has(row.path));
    const dot = isUntracked ? '<span class="cr-tree-dot untracked" title="Untracked"></span>'
      : marks[row.path] ? '<span class="cr-tree-dot changed" title="Changed"></span>' : '<span class="cr-tree-dot-spacer"></span>';
    const active = row.path === opts.activeFile ? ' active' : '';
    const inDiff = !!(opts.diffFileSet && opts.diffFileSet.has(row.path));
    let viewedHtml = '';
    let badgeHtml = '';
    if (inDiff) {
      const viewed = !!(opts.viewedFiles && opts.viewedFiles.has(row.path));
      viewedHtml = `<span class="cr-file-viewed ${viewed ? 'on' : ''}" role="checkbox" aria-checked="${viewed}"
            title="${viewed ? 'Mark as not viewed' : 'Mark as viewed'} (v)" data-tree-action="toggle-viewed" data-tree-path="${_escHtml(row.path)}">${viewed ? '&#x2714;' : ''}</span>`;
      const commentCount = (opts.comments || []).filter((c) => c.file_path === row.path && c.status === 'open').length;
      badgeHtml = commentCount ? `<span class="cr-file-badge">${commentCount}</span>` : '';
    } else if (opts.badges) {
      // Docs mode's open-comment badge — a plain path→count map computed
      // server-side (lib/review-documents-api.js), independent of diffFileSet (docs have no
      // diff to be "in").
      const n = opts.badges[row.path] || 0;
      badgeHtml = n ? `<span class="cr-file-badge">${n}</span>` : '';
    }
    return `<div class="cr-tree-row cr-tree-file${active}" ${indent} data-tree-path="${_escHtml(row.path)}" data-tree-type="file">
      ${viewedHtml}
      ${dot}
      <span class="cr-tree-name" title="${_escHtml(row.path)}">${_escHtml(row.name)}</span>
      ${badgeHtml}
    </div>`;
  }

  function renderNodeHtml(node, depth, opts, out) {
    out = out || [];
    const isVisible = (path) => !opts.visibleSet || opts.visibleSet.has(path);
    for (const dir of _sortedDirs(node, opts)) {
      if (!isVisible(dir.path) || !_dirHasVisibleFile(dir, opts)) continue;
      out.push(_rowHtml({ type: 'dir', path: dir.path, name: dir.name }, depth, opts));
      if (opts.isExpanded && opts.isExpanded(dir.path)) renderNodeHtml(dir, depth + 1, opts, out);
    }
    for (const file of sortedFiles(node, opts)) {
      if (!isVisible(file.path)) continue;
      if (opts.changedOnly && !(opts.marks || {})[file.path]) continue;
      out.push(_rowHtml({ type: 'file', path: file.path, name: file.name }, depth, opts));
    }
    return out;
  }

  // The Diff|File toggle markup — reviews.js only decides WHETHER to show it (a file must
  // be active and in the current diff); the markup itself lives here.
  function paneToggleHtml(pane) {
    return `<div class="cr-pane-toggle" role="group" aria-label="Pane">
    <button class="cr-pane-toggle-btn ${pane !== 'file' && pane !== 'edit' ? 'active' : ''}" type="button" onclick="CR.setPane('diff')">Diff</button>
    <button class="cr-pane-toggle-btn ${pane === 'file' || pane === 'edit' ? 'active' : ''}" type="button" onclick="CR.setPane('file')">File</button>
  </div>`;
  }

  // --- browser-only state + DOM wiring ----------------------------------------------------
  const _uiByProject = new Map();
  let _lastVisibleFiles = [];

  function _loadUi(project) {
    if (_uiByProject.has(project)) return _uiByProject.get(project);
    let stored = null;
    try { stored = JSON.parse(localStorage.getItem('ctm.review.tree.' + project) || 'null'); } catch { /* expected: missing/corrupt pref degrades to defaults */ }
    const ui = {
      expanded: new Set(Array.isArray(stored && stored.expanded) ? stored.expanded : []),
      changedOnly: !!(stored && stored.changedOnly),
      filter: '',
      initialized: !!stored,
    };
    _uiByProject.set(project, ui);
    return ui;
  }
  function _saveUi(project, ui) {
    try { localStorage.setItem('ctm.review.tree.' + project, JSON.stringify({ expanded: [...ui.expanded], changedOnly: ui.changedOnly })); } catch { /* expected: storage full/unavailable is a non-fatal degrade */ }
  }

  function visibleFilePaths() { return _lastVisibleFiles.slice(); }

  // Body-only render (rows + truncated note) — kept separate from the toolbar so a filter
  // keystroke can repaint just this part without recreating (and thus stealing focus/cursor
  // position from) the filter `<input>` itself.
  function _bodyHtml(state) {
    const s = state || {};
    const ui = _loadUi(s.project || '');
    const entries = (s.treeData && Array.isArray(s.treeData.entries)) ? s.treeData.entries : [];
    const untracked = (s.treeData && Array.isArray(s.treeData.untracked)) ? s.treeData.untracked : [];
    const changed = (s.treeData && s.treeData.changed) || {};
    const allPaths = [...new Set([...entries.map((e) => e.path), ...untracked])];
    if (!ui.initialized && allPaths.length) {
      const hintPaths = (s.expandHintPaths && s.expandHintPaths.length) ? s.expandHintPaths : Object.keys(changed);
      ui.expanded = ancestorsOf(hintPaths);
      ui.initialized = true;
      _saveUi(s.project || '', ui);
    }
    const tree = buildTree(allPaths);
    const marks = { ...changed };
    for (const p of untracked) marks[p] = marks[p] || 'untracked';
    const untrackedSet = new Set(untracked);
    const diffFileSet = new Set(s.diffFilePaths || []);
    let visibleSet = null;
    const query = ui.filter;
    if (query) {
      const matched = matchingPaths(allPaths, query);
      visibleSet = new Set([...matched, ...ancestorsOf(matched)]);
    }
    const isExpanded = (path) => ui.expanded.has(path) || !!query;
    const opts = { marks, untrackedSet, diffFileSet, activeFile: s.activeFile, comments: s.comments, viewedFiles: s.viewedFiles, changedOnly: ui.changedOnly, visibleSet, isExpanded, badges: s.badges, docOrder: !!s.docOrder };
    _lastVisibleFiles = flattenVisible(tree, opts).filter((r) => r.type === 'file').map((r) => r.path);
    const rows = allPaths.length ? renderNodeHtml(tree, 0, opts).join('') : '<div class="cr-tree-empty">No files</div>';
    const truncatedNote = (s.treeData && s.treeData.truncated) ? '<div class="cr-tree-truncated">Tree truncated — too many files to list in full</div>' : '';
    return `${truncatedNote}<div class="cr-tree-body">${rows}</div>`;
  }

  function render(state) {
    const ui = _loadUi((state && state.project) || '');
    return `
      <div class="cr-tree-toolbar">
        <input type="text" class="cr-tree-filter" placeholder="Filter files..." value="${_escHtml(ui.filter)}" data-tree-action="filter">
        <label class="cr-tree-changed-only"><input type="checkbox" data-tree-action="changed-only" ${ui.changedOnly ? 'checked' : ''}> Changed only</label>
      </div>
      <div class="cr-tree-body-wrap">${_bodyHtml(state)}</div>
    `;
  }

  // Idempotent event delegation, bound once per el (mirrors review-sources-panel.js's
  // rootEl.__reviewSourcesPanelBound guard) — mount() is called on every repaint, but
  // handlers read the CURRENT opts via a closure cell updated on every call.
  function mount(el, opts) {
    if (!el) return;
    const options = opts || {};
    el._reviewTreeOpts = options;
    const commentHtml = typeof options.prefixHtml === 'string' ? options.prefixHtml : '';
    el.innerHTML = commentHtml + render(options);
    if (el.__reviewTreeBound) return;
    el.__reviewTreeBound = true;
    el.addEventListener('click', (ev) => {
      const current = el._reviewTreeOpts || {};
      const project = current.project || '';
      const row = ev.target.closest && ev.target.closest('[data-tree-path]');
      const viewedTarget = ev.target.closest && ev.target.closest('[data-tree-action="toggle-viewed"]');
      if (viewedTarget) {
        ev.stopPropagation();
        if (typeof current.onToggleViewed === 'function') current.onToggleViewed(viewedTarget.getAttribute('data-tree-path'), ev);
        return;
      }
      if (!row) return;
      const ui = _loadUi(project);
      if (row.getAttribute('data-tree-type') === 'dir') {
        const path = row.getAttribute('data-tree-path');
        if (ui.expanded.has(path)) ui.expanded.delete(path); else ui.expanded.add(path);
        _saveUi(project, ui);
        mount(el, current);
        return;
      }
      if (typeof current.onSelect === 'function') current.onSelect(row.getAttribute('data-tree-path'));
    });
    el.addEventListener('input', (ev) => {
      const target = ev.target.closest && ev.target.closest('[data-tree-action="filter"]');
      if (!target) return;
      const current = el._reviewTreeOpts || {};
      const ui = _loadUi(current.project || '');
      ui.filter = target.value || '';
      // Repaint only the body wrapper, never the toolbar — replacing the filter `<input>`
      // itself mid-keystroke would steal its own focus/cursor position.
      const bodyWrap = el.querySelector('.cr-tree-body-wrap');
      if (bodyWrap) bodyWrap.innerHTML = _bodyHtml(current);
    });
    el.addEventListener('change', (ev) => {
      const target = ev.target.closest && ev.target.closest('[data-tree-action="changed-only"]');
      if (!target) return;
      const current = el._reviewTreeOpts || {};
      const ui = _loadUi(current.project || '');
      ui.changedOnly = !!target.checked;
      _saveUi(current.project || '', ui);
      mount(el, current);
    });
  }

  // The `F` shortcut's two-element toggle, extracted so
  // reviews.js's keydown handler needs one call instead of two statements it would
  // otherwise have to join onto one line to hold its ceiling.
  function toggleCollapsed() {
    document.getElementById('cr-file-tree')?.classList.toggle('cr-rail-collapsed');
    document.getElementById('cr-resize-handle')?.classList.toggle('cr-rail-collapsed');
  }

  // reviews.js's `_loadTree()` catch used to silently set `crState.tree = null` — the
  // rail just showed "No files" with no signal a fetch failed. Extracted here (rather than
  // inlined in reviews.js, which is at its file-size-lint ceiling) so the catch REPORTs:
  // console.warn for the transcript plus a toast the user actually sees.
  function reportTreeLoadFailure(error) {
    console.warn('[review-tree] failed to load tree:', error);
    if (typeof window !== 'undefined' && typeof window.toast === 'function') {
      window.toast('Failed to load file tree', { type: 'error', key: 'tree-load-error' });
    }
  }

  return {
    buildTree, sortedFiles, ancestorsOf, matchingPaths, flattenVisible, renderNodeHtml, render,
    mount, visibleFilePaths, paneToggleHtml, toggleCollapsed, blobForPath, reportTreeLoadFailure,
  };
});
