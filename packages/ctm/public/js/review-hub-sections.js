'use strict';

/*
 * review-hub-sections.js — the Review Hub becomes queue-first: repo
 * groups land in ordered sections (Awaiting review / Active / Clean / Stale) instead of one
 * long flat list.
 *
 * Same shape as review-tree.js / review-sources-panel.js: a pure core (`sectionize`,
 * node-unit-testable) plus a thin render/DOM layer, attached as `window.ReviewHubSections`.
 * reviews.js calls `sectionize()` + `renderSectionsHtml()` in place of its old flat
 * `groups` loop and hands in its own per-group renderer (group markup/sort/solo-card rules
 * stay in reviews.js — this module owns only section membership + section chrome).
 */

(function initReviewHubSections(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.ReviewHubSections = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildReviewHubSections() {
  function _escAttr(s) {
    return (s || '').replace(/\\/g, '\\\\').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '\\x27').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, ' ').replace(/\r/g, '');
  }
  function _escHtml(s) {
    return (s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // --- pure core -------------------------------------------------------------------------

  const SECTION_ORDER = [
    { id: 'awaiting', title: 'Awaiting review' },
    { id: 'active', title: 'Active' },
    { id: 'clean', title: 'Clean' },
    { id: 'stale', title: 'Stale' },
  ];
  const STALE_MS = 7 * 24 * 60 * 60 * 1000;
  const DEFAULT_STATE = { awaiting: false, active: false, clean: true, stale: true };

  function _hasActiveSession(member) {
    return ((member && member.sessions) || []).some((s) => !!(s && s.active));
  }

  // check in the fixed order Awaiting, Active, Clean/Stale — a
  // group lands in the highest-priority section ANY of its members qualifies for. A member
  // that is both dirty and idle wins Awaiting even over a sibling member that is active
  // (mixed groups always resolve to the earliest-listed qualifying section).
  function _groupSectionId(group, now) {
    const members = (group && group.members) || [];
    if (members.some((m) => Number(m && m.fileCount) > 0 && !_hasActiveSession(m))) return 'awaiting';
    if (members.some(_hasActiveSession)) return 'active';
    let newest = 0;
    for (const m of members) {
      const t = m && m.lastSessionAt ? new Date(m.lastSessionAt).getTime() : NaN;
      if (Number.isFinite(t) && t > newest) newest = t;
    }
    return newest && (now - newest) <= STALE_MS ? 'clean' : 'stale';
  }

  // groups: [{ key, members: [ProjectCard, ...] }, ...] (already filtered/ordered by the
  // caller). Returns ordered sections with empty ones dropped — "an empty section is
  // not rendered" is true of the pure output itself, not just the render layer.
  function sectionize(groups, opts) {
    const now = (opts && opts.now) || Date.now();
    const buckets = { awaiting: [], active: [], clean: [], stale: [] };
    for (const group of groups || []) {
      buckets[_groupSectionId(group, now)].push(group);
    }
    return SECTION_ORDER
      .map((s) => ({ id: s.id, title: s.title, groups: buckets[s.id] }))
      .filter((s) => s.groups.length > 0);
  }

  // --- render + browser-only state ---------------------------------------------------

  function renderSectionsHtml(sections, opts) {
    const options = opts || {};
    const renderGroupHtml = typeof options.renderGroupHtml === 'function' ? options.renderGroupHtml : () => '';
    const state = options.sectionState || DEFAULT_STATE;
    let html = '';
    for (const section of sections || []) {
      if (!section.groups.length) continue;
      const collapsed = !!state[section.id];
      html += `<div class="cr-section${collapsed ? ' collapsed' : ''}" data-section-id="${_escAttr(section.id)}">
        <button class="cr-section-head" type="button" aria-expanded="${collapsed ? 'false' : 'true'}" onclick="ReviewHubSections.toggleSection('${_escAttr(section.id)}')">
          <span class="cr-section-chevron" aria-hidden="true">&#x25B8;</span>
          <span class="cr-section-title">${_escHtml(section.title)}</span>
          <span class="cr-section-count">${section.groups.length}</span>
        </button>
        <div class="cr-section-body">${section.groups.map(renderGroupHtml).join('')}</div>
      </div>`;
    }
    return html;
  }

  let _stateCache = null;
  function loadSectionState() {
    if (_stateCache) return _stateCache;
    let stored = {};
    try { stored = JSON.parse(localStorage.getItem('ctm.review.sections') || '{}') || {}; }
    catch { stored = {}; }
    _stateCache = Object.assign({}, DEFAULT_STATE, stored);
    return _stateCache;
  }
  function _saveSectionState() {
    try { localStorage.setItem('ctm.review.sections', JSON.stringify(_stateCache || DEFAULT_STATE)); } catch { /* expected: private-mode/quota storage write is best-effort */ }
  }

  // Toggle + patch the DOM in place (no full repaint needed) — same pattern as
  // reviews.js's CR.toggleProjectGroup.
  function toggleSection(id) {
    const state = loadSectionState();
    state[id] = !state[id];
    _saveSectionState();
    const el = typeof document !== 'undefined' && document.querySelector(`.cr-section[data-section-id="${CSS.escape(id)}"]`);
    if (el) {
      const on = !state[id];
      el.classList.toggle('collapsed', !on);
      const head = el.querySelector('.cr-section-head');
      if (head) head.setAttribute('aria-expanded', on ? 'true' : 'false');
    }
  }

  const core = { sectionize };
  return Object.assign(core, { renderSectionsHtml, loadSectionState, toggleSection });
});
