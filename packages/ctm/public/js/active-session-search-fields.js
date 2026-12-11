/* public/js/active-session-search-fields.js — the ONE Active Sessions search-field
 * builder.
 *
 * The Active Sessions panel builds this field object and filters with
 * SessionSearchUtils.activeSessionMatchesQuery. The Clean up sessions dialog calls
 * the very same builder for its preview rows, so the two surfaces agree by
 * construction instead of through a second, drifting predicate — the bug was
 * that the dialog matched a raw server record and never saw the Recent/AI title
 * the owner reads.
 *
 * Its inputs are page globals (getSessionStatus, _clientAgentTypeForSession,
 * activeSessionRecentRow, titleViewText/legacyTitleView (public/js/core/session-selectors.js),
 * activeSessionProjectKey, activeSessionDisplayLabel, activeSessionBranchName, AGENT_LABELS,
 * ACTIVE_GROUP_LABELS, SessionSearchUtils). They are read at CALL time, never at load
 * time, so this file only has to load before the first render. The `typeof` guards
 * exist for Node (tests/CLI), where none of them is defined; in the page every one of
 * them is. No state, no caching, no DOM.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.CTMActiveSessionSearch = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* Returns exactly the object SessionSearchUtils.activeSessionMatchesQuery reads.
     Field construction is a verbatim move of public/index.html's inline Active filter:
     display label, branch, project key, agent type + friendly label,
     status text + group label, and the Recent title including its generated AI
     title — the field the server record cannot supply. */
  function fields(id, s) {
    const st = typeof getSessionStatus === 'function' ? getSessionStatus(s) : null;
    const agentType = typeof _clientAgentTypeForSession === 'function' ? _clientAgentTypeForSession(s) : '';
    const recent = typeof activeSessionRecentRow === 'function' ? activeSessionRecentRow(id, s) : null;
    // The deleted client-side title precedence chain is replaced by the ONE renderer — the
    // cached row's own `titleView`, or the legacy fallback built from its fields. The generated AI
    // title still reaches this field (titleViewText renders `text` for rank <= 20).
    const recentView = recent
      ? (recent.titleView || (typeof legacyTitleView === 'function' ? legacyTitleView(recent) : null))
      : null;
    const recentTitle = typeof titleViewText === 'function' ? titleViewText(recentView) : '';
    const agentLabels = typeof AGENT_LABELS === 'object' && AGENT_LABELS ? AGENT_LABELS : {};
    const groupLabels = typeof ACTIVE_GROUP_LABELS === 'object' && ACTIVE_GROUP_LABELS ? ACTIVE_GROUP_LABELS : {};
    return {
      label: typeof activeSessionDisplayLabel === 'function' ? activeSessionDisplayLabel(s, id) : '',
      title: recentTitle,
      recentTitle,
      branch: (typeof activeSessionBranchName === 'function' ? activeSessionBranchName(s) : '')
        || (recent && recent.gitBranch) || (recent && recent.branch) || '',
      project: typeof activeSessionProjectKey === 'function' ? activeSessionProjectKey(s, recent) : '',
      agentType,
      agentLabel: agentLabels[agentType] || '',
      statusText: st && st.text,
      statusLabel: st ? (groupLabels[st.cls] || st.text) : '',
    };
  }

  /* The one predicate: true when the query is a substring of any user-visible facet.
     An empty query matches everything (SessionSearchUtils owns that rule). */
  function matches(id, s, query) {
    if (typeof SessionSearchUtils === 'undefined' || !SessionSearchUtils
      || typeof SessionSearchUtils.activeSessionMatchesQuery !== 'function') return false;
    return SessionSearchUtils.activeSessionMatchesQuery(fields(id, s), query);
  }

  // The session payload's own facts, read off the row exactly as the tree reads them
  // (active-session-tree.js `_metaOf` / `_normalizeRow`): the row keeps its data under `.meta`,
  // a flat row is read as-is.
  function _metaOf(session) {
    if (session && typeof session === 'object') {
      return (session.meta && typeof session.meta === 'object') ? session.meta : session;
    }
    return {};
  }

  // A `[id, session]` pair's id, '' for anything that is not a pair with an id.
  function _entryId(entry) {
    return Array.isArray(entry) ? String(entry[0] == null ? '' : entry[0]).trim() : '';
  }

  function _entrySession(entry) {
    return Array.isArray(entry) ? entry[1] : entry;
  }

  // The program a row carries (`meta.program`), or null. `id` must be non-empty to count.
  function _programOf(entry) {
    const program = _metaOf(_entrySession(entry)).program;
    if (!program || typeof program !== 'object') return null;
    return String(program.id == null ? '' : program.id).trim() ? program : null;
  }

  // The EXACT worker->lead key `active-session-tree.js` `_normalizeRow` uses (its `deps.parentIdOf`
  // default): `meta.parentAgentSessionId || meta.parent_agent_session_id`.
  function _parentIdOf(entry) {
    const meta = _metaOf(_entrySession(entry));
    return String(meta.parentAgentSessionId || meta.parent_agent_session_id || '').trim();
  }

  // The agentRole rule `_isWorkerRow` / `worker-tree.js` `groupWorkerRows` use for a CHILD row.
  function _isWorkerEntry(entry) {
    const meta = _metaOf(_entrySession(entry));
    const role = String(meta.agentRole || meta.agent_role || '').trim();
    return role === 'worker' || role === 'native';
  }

  /* Standard tree-filter rule: a text match keeps its ANCESTORS
     visible. `all` and `kept` are `[id, session]` entry arrays (`kept` ⊆ `all`). Returns `kept`
     plus, from `all`: (a) for every kept row that carries a program, that program's EM row
     (`meta.program.role === 'em'`, same program id); (b) for every kept WORKER row, its parent
     lead (`meta.parentAgentSessionId`) — repeated until no new row is added, so a lane's worker
     brings the lane and then the EM. Ordered by `all`, deduped, and never throws on malformed
     input (a non-array `all`, or a row with no `meta`). */
  function withAncestors(all, kept) {
    if (!Array.isArray(all)) return kept;
    const keptList = Array.isArray(kept) ? kept : [];

    const byId = new Map();
    const emByProgram = new Map();
    for (const entry of all) {
      const id = _entryId(entry);
      if (id && !byId.has(id)) byId.set(id, entry);
      const program = _programOf(entry);
      if (program && String(program.role == null ? '' : program.role).trim() === 'em') {
        const pid = String(program.id).trim();
        if (pid && !emByProgram.has(pid)) emByProgram.set(pid, entry);
      }
    }

    const include = new Set();
    for (const entry of keptList) {
      const id = _entryId(entry);
      if (id) include.add(id);
    }

    // Fixpoint: a newly added row may itself be a worker (b) or carry a program (a).
    let changed = true;
    while (changed) {
      changed = false;
      for (const id of Array.from(include)) {
        const entry = byId.get(id);
        if (!entry) continue;
        const program = _programOf(entry);
        if (program) {
          const em = emByProgram.get(String(program.id).trim());
          if (em && !include.has(_entryId(em))) { include.add(_entryId(em)); changed = true; }
        }
        if (_isWorkerEntry(entry)) {
          const parentId = _parentIdOf(entry);
          if (parentId && byId.has(parentId) && !include.has(parentId)) { include.add(parentId); changed = true; }
        }
      }
    }

    const out = [];
    const seen = new Set();
    for (const entry of all) {
      const id = _entryId(entry);
      if (id && include.has(id) && !seen.has(id)) { seen.add(id); out.push(entry); }
    }
    return out;
  }

  /* The project/agent sidebar filter with the SAME ancestor rule text search already has.
     Runs the caller's `predicate(session, id, entry)` over `entries` and returns the survivors PLUS,
     from `entries`, every survivor's program EM and every survivor worker's parent lead (through
     `withAncestors`). A non-array `entries` returns `[]`; a non-function `predicate` keeps everything
     (the plain `Array.prototype.filter` semantics the inline site had). Never throws. */
  function filterWithAncestors(entries, predicate) {
    if (!Array.isArray(entries)) return [];
    const kept = typeof predicate === 'function'
      ? entries.filter((entry) => predicate(Array.isArray(entry) ? entry[1] : entry, Array.isArray(entry) ? entry[0] : undefined))
      : entries.slice();
    return withAncestors(entries, kept);
  }

  return { fields, matches, withAncestors, filterWithAncestors };
});
