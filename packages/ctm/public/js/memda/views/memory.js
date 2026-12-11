'use strict';
// Memda Memory view.
//
// Memory used to be four unrelated legacy surfaces — `MD.renderBrain` (a "Brain
// Inspector" over /knowledge), `MD.renderEntities` (a flat chip wall over
// /entities), `MD.renderTimeline` (which ordered by the TEXT `timestamp` and
// paged with `?offset=`) and `MD.renderQuestions` (a status-bucketed question
// reader over /questions). They are one surface now, one view, four tabs:
//
//   Knowledge  the grouped fact list, its filters and its per-fact verdicts
//              (this is MD.renderBrain/renderBrainContent/renderBrainActions +
//              MD._updateKnowledge, moved here and re-expressed as DOM).
//   Entities   the entity chips grouped by type, the depth-2 graph, and the
//              People/persona cards (MD.renderEntities/showEntityGraph +
//              renderPersonasSection/_editPersona/_savePersona, moved here).
//   Timeline   memories ordered by `occurred_at_ms` descending, with the rows
//              more than a day out shown first as "Upcoming" and a
//              `before_ms`-cursor "Load older". NOT the deleted
//              /api/memda/timeline, which paged by offset over TEXT timestamps.
//   Conflicts  the pending contradictions, old vs new side by side, with row
//              checkboxes and three bulk verdicts. NOT the deleted
//              /api/memda/questions status buckets.
//
// This is a NATIVE shell view (not a legacy view adapter): it takes its transport
// from `ctx.api`, threads `ctx.signal` into every read, and drops every stale
// write on `ctx.isCurrent()`, exactly like views/skills.js and views/jobs.js.
// Server strings reach the DOM through textContent/createTextNode only.
//
// UMD wrapper mirrors public/js/memda/shell.js: browser global
// (`window.MemdaMemoryView`) and Node `require` for unit tests.
(function(root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MemdaMemoryView = api;
})(typeof window !== 'undefined' ? window : globalThis, function() {
  'use strict';

  var TABS = [
    { id: 'knowledge', title: 'Knowledge' },
    { id: 'entities', title: 'Entities' },
    { id: 'timeline', title: 'Timeline' },
    { id: 'conflicts', title: 'Conflicts' },
  ];
  var TAB_IDS = TABS.map(function(tab) { return tab.id; });
  // The server clamps to 200 and defaults to 100; the view asks for the
  // default so "Load older" advances by exactly one server page.
  var TIMELINE_LIMIT = 100;
  var CONFLICT_LIMIT = 100;
  var ENTITY_LIMIT = 200;
  var CONTENT_MAX = 400;
  var DEFAULT_CATEGORIES = ['technical', 'preference', 'relationship', 'work', 'personal', 'world', 'fact'];
  var STATUS_OPTIONS = [
    { value: 'active', label: 'Active' },
    { value: 'disputed', label: 'Disputed' },
    { value: 'retracted', label: 'Retracted' },
    { value: 'superseded', label: 'Superseded' },
    { value: 'all', label: 'All statuses' },
  ];
  var SORT_OPTIONS = [
    { value: 'recent', label: 'Recently confirmed' },
    { value: 'confidence', label: 'Highest confidence' },
    { value: 'subject', label: 'Subject' },
    { value: 'oldest', label: 'Oldest confirmed' },
  ];
  var LIMIT_OPTIONS = ['50', '100', '250', '500'];
  // The three verdicts the route accepts, in the order the bulk bar shows
  // them. The verb is the wire value; the label says what it does to the graph.
  var RESOLUTION_ACTIONS = [
    { resolution: 'keep_newer', label: 'Keep newer', className: 'primary' },
    { resolution: 'keep_older', label: 'Keep older', className: '' },
    { resolution: 'dismiss', label: 'Dismiss', className: '' },
  ];

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function truncate(value, max) {
    var s = String(value === undefined || value === null ? '' : value);
    return s.length > max ? s.slice(0, max) + '...' : s;
  }

  // Legacy timeAgo: SQLite datetime('now') stores UTC with no zone suffix, so a
  // bare 'YYYY-MM-DD HH:MM:SS' is read as UTC rather than as local time.
  function timeAgo(ts) {
    if (!ts) return '';
    var s = String(ts);
    if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(s) && !/[Z+-]\d{0,4}$/.test(s)) s += 'Z';
    var d = new Date(s);
    if (isNaN(d.getTime())) return String(ts);
    var diff = Math.floor((Date.now() - d.getTime()) / 1000);
    if (diff < 0) return 'just now';
    if (diff < 60) return diff + 's ago';
    if (diff < 3600) return Math.floor(diff / 60) + 'm ago';
    if (diff < 86400) return Math.floor(diff / 3600) + 'h ago';
    return Math.floor(diff / 86400) + 'd ago';
  }

  function absoluteTime(ms) {
    var n = Number(ms);
    if (!isFinite(n) || n <= 0) return '';
    return new Date(n).toLocaleString();
  }

  function confidenceText(value) {
    if (value === null || value === undefined || value === '') return '';
    var n = Number(value);
    if (!isFinite(n)) return '';
    return Math.round(n * 100) + '%';
  }

  // Both a bare `{rows, total}` (the memory routes project with `data => data`)
  // and a `{data: {rows}}` envelope (the knowledge/entities families) unwrap to
  // the same object here.
  function body(result) {
    if (result && typeof result === 'object' && result.data !== undefined && result.data !== null) return result.data;
    return result;
  }

  // NOTE: deliberately not named `list` — every panel below declares a local
  // `list` element, and a helper of the same name is shadowed by the DOM node
  // (which then throws `list is not a function` on the first load).
  function readList(result, key) {
    var payload = body(result);
    if (Array.isArray(payload)) return payload;
    var value = payload && payload[key];
    return Array.isArray(value) ? value : [];
  }

  function tagClass(value) {
    return String(value || 'unknown').toLowerCase().replace(/[^a-z0-9_-]/g, '');
  }

  function parseJsonArray(value) {
    if (Array.isArray(value)) return value;
    try {
      var parsed = JSON.parse(value || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      // expected: legacy rows may carry a malformed JSON column; render nothing.
      return [];
    }
  }

  function normalizeTab(value) {
    return TAB_IDS.indexOf(value) === -1 ? TAB_IDS[0] : value;
  }

  function mount(container, ctx) {
    ctx = ctx || {};
    var api = ctx.api;
    var unmounted = false;
    // One counter per tab-bearing fetch chain. A response whose sequence is not
    // the latest is dropped even when the shell generation has not advanced
    // (filter change → typing → filter change).
    var seq = { knowledge: 0, entities: 0, graph: 0, timeline: 0, conflicts: 0 };
    var activeTab = normalizeTab(ctx.params && ctx.params.tab);

    var root = el('div', 'md-memory');
    var header = el('div', 'md-memory-header');
    header.appendChild(el('h2', 'md-memory-title', 'Memory'));
    root.appendChild(header);

    var strip = el('div', 'md-memory-tabs memda-subnav memda-subnav--inner');
    var tabButtons = {};
    var panels = {};
    TABS.forEach(function(tab) {
      var btn = el('button', 'md-memory-tab memda-subnav-btn memda-subnav-btn--inner', tab.title);
      btn.type = 'button';
      btn.dataset.memdaTab = tab.id;
      btn.onclick = function() { selectTab(tab.id); };
      tabButtons[tab.id] = btn;
      strip.appendChild(btn);
      var panel = el('div', 'md-memory-panel');
      panel.dataset.memdaMemoryPanel = tab.id;
      panel.hidden = true;
      panels[tab.id] = panel;
    });
    root.appendChild(strip);
    var host = el('div', 'md-memory-panels');
    TABS.forEach(function(tab) { host.appendChild(panels[tab.id]); });
    root.appendChild(host);
    container.appendChild(root);

    function guard() {
      return !unmounted && (typeof ctx.isCurrent !== 'function' || ctx.isCurrent());
    }

    function requestOptions() {
      return ctx.signal ? { signal: ctx.signal } : undefined;
    }

    function applyTab(id) {
      activeTab = id;
      TABS.forEach(function(tab) {
        var selected = tab.id === id;
        panels[tab.id].hidden = !selected;
        if (selected) tabButtons[tab.id].classList.add('active');
        else tabButtons[tab.id].classList.remove('active');
      });
    }

    // Tab switching is shell navigation when the shell is driving (so the view
    // is restored to the same tab and the URL/state stays in sync), and a local
    // swap when it is not (unit tests, or a bare mount).
    function selectTab(id) {
      if (typeof ctx.navigate === 'function') {
        ctx.navigate('memory', { tab: id });
        return;
      }
      applyTab(id);
      loadTab(id);
    }

    // ── shared render helpers ──────────────────────────────────────────────

    function showError(panel, message) {
      clear(panel);
      panel.appendChild(el('div', 'md-memory-empty', message));
    }

    function chip(text, className) {
      return el('span', 'md-memory-chip' + (className ? ' ' + className : ''), text);
    }

    function sectionTitle(text, count) {
      var title = el('div', 'md-memory-section-title');
      title.appendChild(el('span', null, count === undefined ? text : text + ' (' + count + ')'));
      return title;
    }

    function side(label, row) {
      var box = el('div', 'md-memory-conflict-side');
      box.appendChild(el('div', 'md-memory-conflict-side-label', label));
      if (!row) {
        box.appendChild(el('div', 'md-memory-conflict-missing', 'not found (already resolved)'));
        return box;
      }
      var statement = el('div', 'md-memory-conflict-statement');
      statement.appendChild(el('span', 'md-memory-conflict-subject', row.subject || ''));
      statement.appendChild(el('span', 'md-memory-conflict-predicate', row.predicate || ''));
      statement.appendChild(el('span', 'md-memory-conflict-object', row.object || ''));
      box.appendChild(statement);
      var meta = el('div', 'md-memory-conflict-meta');
      var conf = confidenceText(row.confidence);
      if (conf) meta.appendChild(chip(conf + ' confidence'));
      if (row.status) meta.appendChild(chip(row.status, 'status'));
      if (row.created_at) meta.appendChild(chip(timeAgo(row.created_at)));
      box.appendChild(meta);
      return box;
    }

    // ── tab: Knowledge ─────────────────────────────────────────────────────
    // Moved from MD.renderBrain / readBrainFilters / renderBrainContent /
    // renderBrainEvidence / renderBrainActions / MD._updateKnowledge.
    function createKnowledgePanel() {
      var panel = panels.knowledge;
      var filters = {
        status: 'active',
        sort: 'recent',
        limit: '100',
        category: 'all',
        q: '',
      };
      var searchTimer = null;
      var current = [];

      var toolbar = el('div', 'md-memory-toolbar');
      var titleBlock = el('div', 'md-memory-title-block');
      titleBlock.appendChild(el('div', 'md-memory-section-title', 'Knowledge'));
      var meta = el('div', 'md-memory-meta');
      titleBlock.appendChild(meta);
      toolbar.appendChild(titleBlock);

      var links = el('div', 'md-memory-links');
      var toEntities = el('button', 'memda-btn', 'Entities');
      toEntities.type = 'button';
      toEntities.onclick = function() { selectTab('entities'); };
      links.appendChild(toEntities);
      var toConflicts = el('button', 'memda-btn', 'Conflicts');
      toConflicts.type = 'button';
      toConflicts.onclick = function() { selectTab('conflicts'); };
      links.appendChild(toConflicts);
      toolbar.appendChild(links);
      panel.appendChild(toolbar);

      var stats = el('div', 'md-memory-stats');
      panel.appendChild(stats);

      var filterBar = el('div', 'md-memory-filters');
      var search = el('input', 'md-memory-search');
      search.type = 'search';
      search.placeholder = 'Search facts, people, projects...';
      search.setAttribute('aria-label', 'Search Memda memory');
      search.autocomplete = 'off';
      search.spellcheck = false;
      search.oninput = function() {
        if (searchTimer) clearTimeout(searchTimer);
        searchTimer = setTimeout(function() {
          searchTimer = null;
          filters.q = search.value || '';
          loadKnowledge();
        }, 200);
      };
      filterBar.appendChild(search);
      filterBar.appendChild(selectEl('md-memory-status-filter', STATUS_OPTIONS, filters.status, function(value) {
        filters.status = value;
        loadKnowledge();
      }));
      var categorySelect = selectEl('md-memory-category-filter', categoryOptions([], 'all'), filters.category, function(value) {
        filters.category = value;
        loadKnowledge();
      });
      filterBar.appendChild(categorySelect);
      filterBar.appendChild(selectEl('md-memory-sort-filter', SORT_OPTIONS, filters.sort, function(value) {
        filters.sort = value;
        loadKnowledge();
      }));
      filterBar.appendChild(selectEl('md-memory-limit-filter', LIMIT_OPTIONS.map(function(value) {
        return { value: value, label: value + ' rows' };
      }), filters.limit, function(value) {
        filters.limit = value;
        loadKnowledge();
      }));
      panel.appendChild(filterBar);

      var list = el('div', 'md-memory-knowledge-list');
      panel.appendChild(list);

      function selectEl(id, options, selected, onChange) {
        var node = el('select', 'md-memory-select');
        node.id = id;
        options.forEach(function(opt) {
          var value = typeof opt === 'string' ? opt : opt.value;
          var label = typeof opt === 'string' ? opt : opt.label;
          var option = el('option', null, label);
          option.value = value;
          if (value === selected) option.selected = true;
          node.appendChild(option);
        });
        node.onchange = function() { onChange(node.value); };
        return node;
      }

      function categoryOptions(knowledge, selected) {
        var seen = {};
        DEFAULT_CATEGORIES.concat(['all']).forEach(function(value) { seen[value] = true; });
        if (selected) seen[selected] = true;
        knowledge.forEach(function(row) { if (row && row.category) seen[row.category] = true; });
        return Object.keys(seen).map(function(value) {
          return {
            value: value,
            label: value === 'all' ? 'All categories' : value.charAt(0).toUpperCase() + value.slice(1),
          };
        });
      }

      function syncCategoryOptions() {
        var options = categoryOptions(current, filters.category);
        clear(categorySelect);
        options.forEach(function(opt) {
          var option = el('option', null, opt.label);
          option.value = opt.value;
          if (opt.value === filters.category) option.selected = true;
          categorySelect.appendChild(option);
        });
      }

      function renderStats(counts) {
        clear(stats);
        [
          { label: 'Shown', value: current.length },
          { label: 'Knowledge', value: counts.knowledge_count || 0 },
          { label: 'Memories', value: counts.memory_count || 0 },
          { label: 'Conflicts', value: counts.pending_question_count || 0 },
        ].forEach(function(item) {
          var box = el('div', 'md-memory-stat');
          box.appendChild(el('div', 'md-memory-stat-value', item.value));
          box.appendChild(el('div', 'md-memory-stat-label', item.label));
          stats.appendChild(box);
        });
      }

      function evidenceBlock(row) {
        var evidence = Array.isArray(row.evidence) ? row.evidence : [];
        if (evidence.length === 0) {
          var count = parseJsonArray(row.source_memory_ids).length;
          return el('div', 'md-memory-evidence muted', count > 0
            ? 'Evidence unavailable for ' + count + ' linked memor' + (count === 1 ? 'y' : 'ies') + '.'
            : 'No source memory linked.');
        }
        var wrap = el('div', 'md-memory-evidence-list');
        evidence.forEach(function(ev) {
          var source = ev.source_channel || ev.source || ev.memory_type || 'memory';
          var when = ev.timestamp ? timeAgo(ev.timestamp) : '';
          var item = el('div', 'md-memory-evidence');
          item.appendChild(el('div', 'md-memory-evidence-meta', source + (when ? ' · ' + when : '')));
          item.appendChild(el('div', 'md-memory-evidence-snippet', truncate(ev.snippet || '', CONTENT_MAX)));
          wrap.appendChild(item);
        });
        return wrap;
      }

      function actionButtons(row) {
        var wrap = el('div', 'md-memory-knowledge-actions');
        if (!row.id) return wrap;
        var status = row.status || 'active';
        var buttons = [{ label: 'Confirm', className: 'memda-btn', body: { action: 'confirm' } }];
        if (status !== 'disputed') buttons.push({ label: 'Dispute', className: 'memda-btn', body: { status: 'disputed' } });
        if (status !== 'retracted') buttons.push({ label: 'Retract', className: 'memda-btn danger', body: { status: 'retracted' } });
        if (status !== 'active') buttons.push({ label: 'Restore', className: 'memda-btn primary', body: { status: 'active' } });
        buttons.forEach(function(spec) {
          var btn = el('button', spec.className, spec.label);
          btn.type = 'button';
          btn.onclick = function() { updateKnowledge(row, spec.body, btn); };
          wrap.appendChild(btn);
        });
        return wrap;
      }

      function updateKnowledge(row, payload, btn) {
        if (!api || typeof api.put !== 'function') return;
        btn.disabled = true;
        api.put('/knowledge/' + encodeURIComponent(row.id), payload, requestOptions())
          .then(function(result) {
            if (!guard()) return;
            btn.disabled = false;
            if (result && result.error) {
              meta.textContent = 'Could not update the fact: ' + result.error;
              return;
            }
            loadKnowledge();
          })
          .catch(function(error) {
            if (!guard()) return;
            btn.disabled = false;
            meta.textContent = 'Could not update the fact: ' + ((error && error.message) || 'unknown error');
          });
      }

      function renderRows() {
        clear(list);
        if (current.length === 0) {
          list.appendChild(el('div', 'md-memory-empty', 'No matching facts.'));
          return;
        }
        var order = [];
        var bySubject = {};
        current.forEach(function(row) {
          var subject = row.subject || 'Unknown';
          if (!bySubject[subject]) {
            bySubject[subject] = { subject: subject, rows: [] };
            order.push(bySubject[subject]);
          }
          bySubject[subject].rows.push(row);
        });
        order.forEach(function(group) {
          var section = el('section', 'md-memory-group');
          section.appendChild(el('div', 'md-memory-group-title', group.subject));
          group.rows.forEach(function(row) {
            var status = row.status || 'active';
            var article = el('article', 'md-memory-row status-' + tagClass(status));
            var main = el('div', 'md-memory-row-main');
            var statement = el('div', 'md-memory-statement');
            statement.appendChild(el('span', 'md-memory-tag ' + tagClass(row.category), row.category || 'unknown'));
            statement.appendChild(el('span', 'md-memory-predicate', row.predicate || ''));
            statement.appendChild(el('span', 'md-memory-object', row.object || ''));
            main.appendChild(statement);
            var rowMeta = el('div', 'md-memory-row-meta');
            var conf = confidenceText(row.confidence);
            if (conf) rowMeta.appendChild(chip(conf + ' confidence'));
            rowMeta.appendChild(chip(status, 'status'));
            if (row.extraction_method) rowMeta.appendChild(chip(row.extraction_method));
            if (row.times_confirmed !== null && row.times_confirmed !== undefined) {
              rowMeta.appendChild(chip(row.times_confirmed + ' confirmations'));
            }
            if (row.first_seen) rowMeta.appendChild(chip('seen ' + timeAgo(row.first_seen)));
            if (row.last_confirmed) rowMeta.appendChild(chip('confirmed ' + timeAgo(row.last_confirmed)));
            main.appendChild(rowMeta);
            main.appendChild(evidenceBlock(row));
            article.appendChild(main);
            article.appendChild(actionButtons(row));
            section.appendChild(article);
          });
          list.appendChild(section);
        });
      }

      function loadKnowledge() {
        seq.knowledge += 1;
        var mine = seq.knowledge;
        var params = new URLSearchParams();
        params.set('limit', filters.limit);
        params.set('status', filters.status);
        params.set('sort', filters.sort);
        params.set('include_evidence', '1');
        if (filters.category && filters.category !== 'all') params.set('category', filters.category);
        if (filters.q) params.set('q', filters.q);
        return Promise.all([
          api.get('/knowledge?' + params.toString(), requestOptions()),
          api.get('/status', requestOptions()),
        ]).then(function(results) {
          if (!guard() || mine !== seq.knowledge) return;
          current = readList(results[0], 'knowledge');
          var statusPayload = results[1] || {};
          renderStats(statusPayload.stats || (statusPayload.data && statusPayload.data.stats) || {});
          meta.textContent = 'Showing ' + current.length + ' facts.';
          syncCategoryOptions();
          renderRows();
        }).catch(function(error) {
          if (!guard() || mine !== seq.knowledge) return;
          meta.textContent = '';
          showError(panel, 'Failed to load knowledge: ' + ((error && error.message) || 'unknown error'));
        });
      }

      return { load: loadKnowledge, panel: panel };
    }

    // ── tab: Entities ──────────────────────────────────────────────────────
    // Moved from MD.renderEntities / MD.showEntityGraph / renderPersonasSection
    // / MD._editPersona / MD._savePersona.
    function createEntitiesPanel() {
      var panel = panels.entities;
      var graphArea = el('div', 'md-memory-graph-area');
      var entitiesList = el('div', 'md-memory-entities');
      var graphSeq = 0;

      var toolbar = el('div', 'md-memory-toolbar');
      var titleBlock = el('div', 'md-memory-title-block');
      var heading = el('div', 'md-memory-section-title', 'Entities');
      titleBlock.appendChild(heading);
      toolbar.appendChild(titleBlock);
      panel.appendChild(toolbar);
      panel.appendChild(entitiesList);
      panel.appendChild(graphArea);

      var peopleSection = el('section', 'md-memory-people');
      peopleSection.appendChild(el('h3', 'md-memory-section-title', 'People'));
      var peopleList = el('div', 'md-memory-people-list');
      peopleSection.appendChild(peopleList);
      panel.appendChild(peopleSection);

      function renderGraph(graph) {
        clear(graphArea);
        var nodes = (graph && graph.nodes) || [];
        var edges = (graph && graph.edges) || [];
        graphArea.appendChild(el('h3', 'md-memory-section-title', 'Entity graph (depth 2)'));
        if (nodes.length === 0) {
          graphArea.appendChild(el('div', 'md-memory-empty', 'No graph data for this entity.'));
          return;
        }
        var columns = el('div', 'md-memory-graph-columns');
        var nodeCol = el('div', 'md-memory-graph-column');
        nodeCol.appendChild(el('div', 'md-memory-graph-column-title', 'Nodes (' + nodes.length + ')'));
        var nodeUl = el('ul', 'md-memory-graph-list');
        nodes.forEach(function(node) {
          var li = el('li', null);
          li.appendChild(el('strong', null, node.canonical_name || node.id));
          li.appendChild(el('span', 'md-memory-graph-type', ' (' + (node.entity_type || '?') + ')'));
          nodeUl.appendChild(li);
        });
        nodeCol.appendChild(nodeUl);
        columns.appendChild(nodeCol);

        var edgeCol = el('div', 'md-memory-graph-column');
        edgeCol.appendChild(el('div', 'md-memory-graph-column-title', 'Relationships (' + edges.length + ')'));
        var edgeUl = el('ul', 'md-memory-graph-list');
        var byId = {};
        nodes.forEach(function(node) { byId[node.id] = node; });
        edges.forEach(function(edge) {
          var from = byId[edge.from];
          var to = byId[edge.to];
          var li = el('li', null);
          li.appendChild(el('span', null, from ? from.canonical_name : edge.from));
          li.appendChild(el('span', 'md-memory-graph-predicate', ' ' + (edge.predicate || '') + ' '));
          li.appendChild(el('span', null, to ? to.canonical_name : edge.to));
          edgeUl.appendChild(li);
        });
        edgeCol.appendChild(edgeUl);
        columns.appendChild(edgeCol);
        graphArea.appendChild(columns);
      }

      function showGraph(entityId) {
        graphSeq += 1;
        var mine = graphSeq;
        clear(graphArea);
        graphArea.appendChild(el('div', 'md-memory-loading', 'Loading graph...'));
        api.get('/entities/' + encodeURIComponent(entityId) + '/graph?depth=2', requestOptions())
          .then(function(result) {
            if (!guard() || mine !== graphSeq) return;
            renderGraph(body(result));
          })
          .catch(function(error) {
            if (!guard() || mine !== graphSeq) return;
            clear(graphArea);
            graphArea.appendChild(el('div', 'md-memory-error', 'Could not load the graph: ' + ((error && error.message) || 'unknown error')));
          });
      }

      function renderEntityList(entities) {
        clear(entitiesList);
        heading.textContent = 'Entities (' + entities.length + ')';
        if (entities.length === 0) {
          entitiesList.appendChild(el('div', 'md-memory-empty', 'No entities yet.'));
          return;
        }
        var byType = {};
        entities.forEach(function(entity) {
          var type = entity.entity_type || 'unknown';
          if (!byType[type]) byType[type] = [];
          byType[type].push(entity);
        });
        Object.keys(byType).sort().forEach(function(type) {
          entitiesList.appendChild(el('h3', 'md-memory-entity-type', type + ' (' + byType[type].length + ')'));
          var row = el('div', 'md-memory-entity-row');
          byType[type].forEach(function(entity) {
            var chipNode = el('div', 'md-memory-entity');
            chipNode.dataset.entityId = entity.id;
            chipNode.appendChild(el('strong', null, entity.canonical_name || 'unknown'));
            var aliases = parseJsonArray(entity.aliases);
            if (aliases.length > 0) chipNode.appendChild(el('span', 'md-memory-entity-alias', ' aka ' + aliases.join(', ')));
            chipNode.onclick = function() { showGraph(entity.id); };
            row.appendChild(chipNode);
          });
          entitiesList.appendChild(row);
        });
      }

      function personaCard(person, persona) {
        var card = el('div', 'md-memory-card');
        card.appendChild(el('div', 'md-memory-card-title', person.name));
        if (persona) {
          card.appendChild(el('div', 'md-memory-card-meta', 'Tone: ' + (persona.tone || 'professional')));
          card.appendChild(el('div', 'md-memory-card-meta', 'Type: ' + (persona.persona_type || 'default')));
          var rules = {};
          try {
            rules = typeof persona.sharing_rules === 'string'
              ? (JSON.parse(persona.sharing_rules) || {})
              : (persona.sharing_rules || {});
          } catch (error) {
            // expected: a malformed sharing_rules column renders as no rules.
            rules = {};
          }
          var shareable = Array.isArray(rules.shareable) ? rules.shareable : [];
          if (shareable.length > 0) card.appendChild(el('div', 'md-memory-card-meta', 'Shares: ' + shareable.join(', ')));
        } else {
          card.appendChild(el('div', 'md-memory-card-meta muted', 'No persona configured'));
        }
        var edit = el('button', 'memda-btn md-memory-card-action', 'Edit persona');
        edit.type = 'button';
        edit.onclick = function() { renderPersonaForm(person, persona); };
        card.appendChild(edit);
        return card;
      }

      function renderPersonaForm(person, persona) {
        clear(peopleList);
        var rules = {};
        try {
          rules = persona
            ? (typeof persona.sharing_rules === 'string' ? (JSON.parse(persona.sharing_rules) || {}) : (persona.sharing_rules || {}))
            : {};
        } catch (error) {
          // expected: a malformed sharing_rules column edits as empty rules.
          rules = {};
        }
        var card = el('div', 'md-memory-card md-memory-persona-form');
        card.appendChild(el('div', 'md-memory-card-title', 'Edit persona for ' + person.name));

        function field(labelText, options) {
          var wrap = el('div', 'md-memory-field');
          wrap.appendChild(el('label', 'md-memory-field-label', labelText));
          var input = el(options && options.tag === 'select' ? 'select' : 'input', 'md-memory-field-input');
          if (!options || options.tag !== 'select') {
            input.type = 'text';
            input.autocomplete = 'off';
            input.spellcheck = false;
          }
          (options && options.choices || []).forEach(function(choice) {
            var option = el('option', null, choice.label);
            option.value = choice.value;
            if (choice.value === options.value) option.selected = true;
            input.appendChild(option);
          });
          if (!options || options.tag !== 'select') input.value = (options && options.value) || '';
          wrap.appendChild(input);
          return { wrap: wrap, input: input };
        }

        var tone = field('Tone', {
          tag: 'select',
          value: (persona && persona.tone) || 'professional',
          choices: ['professional', 'casual', 'friendly', 'formal', 'brief'].map(function(value) {
            return { value: value, label: value.charAt(0).toUpperCase() + value.slice(1) };
          }),
        });
        var type = field('Persona type', { value: (persona && persona.persona_type) || 'default' });
        var shareable = field('Shareable categories (comma-separated)', {
          value: (rules.shareable || []).join(', '),
        });
        var neverShare = field('Never share (comma-separated)', {
          value: (rules.never_share || []).join(', '),
        });
        [tone, type, shareable, neverShare].forEach(function(entry) { card.appendChild(entry.wrap); });

        var actions = el('div', 'md-memory-card-actions');
        var save = el('button', 'memda-btn primary', 'Save');
        save.type = 'button';
        save.onclick = function() {
          save.disabled = true;
          var shareList = splitList(shareable.input.value);
          var neverList = splitList(neverShare.input.value);
          api.post('/personas', {
            person_id: person.id,
            tone: tone.input.value,
            persona_type: type.input.value,
            sharing_rules: { shareable: shareList, never_share: neverList },
            boundaries: { never_share: neverList },
          }, requestOptions()).then(function() {
            if (!guard()) return;
            save.disabled = false;
            loadEntities();
          }).catch(function(error) {
            if (!guard()) return;
            save.disabled = false;
            card.appendChild(el('div', 'md-memory-error', 'Could not save the persona: ' + ((error && error.message) || 'unknown error')));
          });
        };
        var cancel = el('button', 'memda-btn', 'Cancel');
        cancel.type = 'button';
        cancel.onclick = function() { loadEntities(); };
        actions.appendChild(save);
        actions.appendChild(cancel);
        card.appendChild(actions);
        peopleList.appendChild(card);
      }

      function splitList(value) {
        return String(value || '').split(',').map(function(part) { return part.trim(); }).filter(Boolean);
      }

      function renderPeople(people, personas) {
        clear(peopleList);
        if (people.length === 0) {
          peopleList.appendChild(el('div', 'md-memory-empty', 'No people configured yet.'));
          return;
        }
        var byPerson = {};
        personas.forEach(function(persona) { byPerson[persona.person_id] = persona; });
        var grid = el('div', 'md-memory-people-grid');
        people.forEach(function(person) { grid.appendChild(personaCard(person, byPerson[person.id] || null)); });
        peopleList.appendChild(grid);
      }

      function loadEntities() {
        seq.entities += 1;
        var mine = seq.entities;
        return Promise.all([
          api.get('/entities?limit=' + ENTITY_LIMIT, requestOptions()),
          api.get('/people', requestOptions()).catch(function() { return { data: [] }; }),
          api.get('/personas', requestOptions()).catch(function() { return { data: [] }; }),
        ]).then(function(results) {
          if (!guard() || mine !== seq.entities) return;
          renderEntityList(readList(results[0], 'entities'));
          renderPeople(readList(results[1], 'people'), readList(results[2], 'personas'));
        }).catch(function(error) {
          if (!guard() || mine !== seq.entities) return;
          showError(panel, 'Failed to load entities: ' + ((error && error.message) || 'unknown error'));
        });
      }

      return { load: loadEntities, panel: panel };
    }

    // ── tab: Timeline ──────────────────────────────────────────────────────
    // `occurred_at_ms <= now + 1 day` newest-first, `Upcoming` above it, and
    // a `before_ms` cursor for "Load older".
    function createTimelinePanel() {
      var panel = panels.timeline;
      var toolbar = el('div', 'md-memory-toolbar');
      var titleBlock = el('div', 'md-memory-title-block');
      titleBlock.appendChild(el('div', 'md-memory-section-title', 'Timeline'));
      var meta = el('div', 'md-memory-meta');
      titleBlock.appendChild(meta);
      toolbar.appendChild(titleBlock);
      panel.appendChild(toolbar);

      var upcomingSection = el('section', 'md-memory-upcoming');
      var upcomingList = el('div', 'md-memory-timeline-list');
      upcomingSection.appendChild(el('h3', 'md-memory-section-title', 'Upcoming'));
      upcomingSection.appendChild(upcomingList);
      panel.appendChild(upcomingSection);

      var list = el('div', 'md-memory-timeline-list');
      panel.appendChild(list);

      var footer = el('div', 'md-memory-load-more');
      var older = el('button', 'memda-btn', 'Load older');
      older.type = 'button';
      footer.appendChild(older);
      panel.appendChild(footer);

      var nextBefore = null;
      // Every page the cursor has produced so far. "Load older" APPENDS: the
      // cursor is a position in one descending list, so a re-render of only the
      // newest page would silently discard what the owner already scrolled past.
      var accumulated = [];

      older.onclick = function() {
        if (nextBefore === null) return;
        older.disabled = true;
        loadPage(nextBefore);
      };

      function timelineRow(row, upcoming) {
        var item = el('div', 'md-memory-timeline-item');
        item.dataset.memoryId = row.id;
        item.appendChild(el('div', 'md-memory-timeline-time', upcoming ? absoluteTime(row.occurred_at_ms) : timeAgo(row.timestamp || row.occurred_at_ms)));
        var badgeClass = tagClass(row.source || 'ctm');
        item.appendChild(el('span', 'md-memory-timeline-badge ' + badgeClass, String(row.source || 'ctm')));
        item.appendChild(el('div', 'md-memory-timeline-content', truncate(row.content || '', CONTENT_MAX)));
        return item;
      }

      function renderUpcoming(rows) {
        clear(upcomingList);
        upcomingSection.hidden = rows.length === 0;
        rows.forEach(function(row) { upcomingList.appendChild(timelineRow(row, true)); });
      }

      function renderRows(rows) {
        clear(list);
        rows.forEach(function(row) { list.appendChild(timelineRow(row, false)); });
        if (rows.length === 0) list.appendChild(el('div', 'md-memory-empty', 'No timeline entries yet.'));
      }

      function loadPage(beforeMs) {
        seq.timeline += 1;
        var mine = seq.timeline;
        var query = '/memory/timeline?limit=' + TIMELINE_LIMIT;
        if (beforeMs !== null && beforeMs !== undefined) query += '&before_ms=' + encodeURIComponent(String(beforeMs));
        return api.get(query, requestOptions()).then(function(result) {
          if (!guard() || mine !== seq.timeline) return;
          var payload = body(result) || {};
          var rows = Array.isArray(payload.rows) ? payload.rows : [];
          if (beforeMs === null || beforeMs === undefined) {
            renderUpcoming(Array.isArray(payload.upcoming) ? payload.upcoming : []);
            accumulated = [];
          }
          accumulated = accumulated.concat(rows);
          renderRows(accumulated);
          nextBefore = payload.next_before_ms === null || payload.next_before_ms === undefined
            ? null : payload.next_before_ms;
          older.disabled = nextBefore === null;
          footer.hidden = nextBefore === null;
          meta.textContent = accumulated.length + ' memor' + (accumulated.length === 1 ? 'y' : 'ies') + ' shown.';
        }).catch(function(error) {
          if (!guard() || mine !== seq.timeline) return;
          older.disabled = false;
          meta.textContent = '';
          showError(panel, 'Failed to load the timeline: ' + ((error && error.message) || 'unknown error'));
        });
      }

      function loadTimeline() {
        nextBefore = null;
        accumulated = [];
        footer.hidden = true;
        renderUpcoming([]);
        return loadPage(null);
      }

      return { load: loadTimeline, panel: panel };
    }

    // ── tab: Conflicts ─────────────────────────────────────────────────────
    // Old vs new side by side, per-row checkboxes, a select-all for the
    // page, and the three bulk verdicts.
    function createConflictsPanel() {
      var panel = panels.conflicts;
      var toolbar = el('div', 'md-memory-toolbar');
      var titleBlock = el('div', 'md-memory-title-block');
      titleBlock.appendChild(el('div', 'md-memory-section-title', 'Conflicts'));
      toolbar.appendChild(titleBlock);
      panel.appendChild(toolbar);

      var note = el('div', 'md-memory-conflict-note',
        'Contradictions Memda found between a new fact and an existing one. Each verdict writes the knowledge graph.');
      panel.appendChild(note);

      var bulk = el('div', 'md-memory-bulk');
      var selectAll = el('input', 'md-memory-select-all');
      selectAll.type = 'checkbox';
      var selectAllLabel = el('label', 'md-memory-select-all-label', 'Select all on page');
      var selectAllId = 'md-memory-select-all';
      selectAll.id = selectAllId;
      selectAllLabel.setAttribute('for', selectAllId);
      bulk.appendChild(selectAll);
      bulk.appendChild(selectAllLabel);
      var actionButtons = [];
      RESOLUTION_ACTIONS.forEach(function(action) {
        var btn = el('button', 'memda-btn' + (action.className ? ' ' + action.className : ''), action.label);
        btn.type = 'button';
        btn.disabled = true;
        btn.onclick = function() { submit(action.resolution); };
        actionButtons.push(btn);
        bulk.appendChild(btn);
      });
      panel.appendChild(bulk);

      var status = el('div', 'md-memory-conflict-status');
      panel.appendChild(status);

      var list = el('div', 'md-memory-conflict-list');
      panel.appendChild(list);

      var rows = [];
      // The one line under the bulk bar. It carries either the last verdict
      // ("Resolved 3, skipped 1."), a failure, or — when there is no such message
      // — the current selection. A verdict must survive the reload it triggers,
      // and a failure must never be overwritten by the selection count a moment
      // later, so the message wins whenever it exists.
      var lastVerdict = '';

      function selectedIds() {
        var ids = [];
        rows.forEach(function(entry) { if (entry.checkbox.checked) ids.push(entry.id); });
        return ids;
      }

      function syncBulkState() {
        var count = selectedIds().length;
        actionButtons.forEach(function(btn) { btn.disabled = count === 0; });
        selectAll.checked = rows.length > 0 && count === rows.length;
        status.textContent = lastVerdict || (count > 0 ? count + ' selected.' : '');
      }

      // Any change to the selection acknowledges the previous message.
      function onSelectionChange() {
        lastVerdict = '';
        syncBulkState();
      }

      selectAll.onchange = function() {
        rows.forEach(function(entry) { entry.checkbox.checked = selectAll.checked; });
        onSelectionChange();
      };

      function renderConflicts(summary) {
        clear(list);
        rows = [];
        if (summary.rows.length === 0) {
          list.appendChild(el('div', 'md-memory-empty', summary.total === 0
            ? 'No conflicts. Memda has nothing to reconcile.'
            : 'No conflicts on this page.'));
          syncBulkState();
          selectAll.disabled = true;
          return;
        }
        selectAll.disabled = false;
        summary.rows.forEach(function(row) {
          var item = el('article', 'md-memory-conflict');
          item.dataset.conflictId = row.id;

          var head = el('div', 'md-memory-conflict-head');
          var checkbox = el('input', 'md-memory-conflict-check');
          checkbox.type = 'checkbox';
          checkbox.dataset.conflictId = row.id;
          var checkboxId = 'md-memory-conflict-' + row.id;
          checkbox.id = checkboxId;
          checkbox.onchange = onSelectionChange;
          head.appendChild(checkbox);
          head.appendChild(el('div', 'md-memory-conflict-question', row.question || 'Untitled conflict'));
          head.appendChild(el('div', 'md-memory-conflict-age', timeAgo(row.created_at)));
          item.appendChild(head);

          var sides = el('div', 'md-memory-conflict-sides');
          sides.appendChild(side('Existing', row.old));
          sides.appendChild(side('New', row.new));
          item.appendChild(sides);

          rows.push({ id: row.id, checkbox: checkbox });
          list.appendChild(item);
        });
        syncBulkState();
      }

      function loadConflicts() {
        seq.conflicts += 1;
        var mine = seq.conflicts;
        return api.get('/memory/conflicts?limit=' + CONFLICT_LIMIT, requestOptions()).then(function(result) {
          if (!guard() || mine !== seq.conflicts) return;
          var payload = body(result) || {};
          var summary = {
            rows: Array.isArray(payload.rows) ? payload.rows : [],
            total: Number(payload.total) || 0,
          };
          renderConflicts(summary);
        }).catch(function(error) {
          if (!guard() || mine !== seq.conflicts) return;
          showError(panel, 'Failed to load conflicts: ' + ((error && error.message) || 'unknown error'));
        });
      }

      function submit(resolution) {
        var ids = selectedIds();
        if (ids.length === 0) {
          lastVerdict = 'Select at least one conflict first.';
          syncBulkState();
          return;
        }
        actionButtons.forEach(function(btn) { btn.disabled = true; });
        status.textContent = 'Applying ' + resolution.replace(/_/g, ' ') + '...';
        api.post('/memory/conflicts', { ids: ids, resolution: resolution }, requestOptions())
          .then(function(result) {
            if (!guard()) return;
            var resolved = Number(result && result.resolved) || 0;
            var skipped = Number(result && result.skipped) || 0;
            // The verdict is the user-visible outcome, so it stays on screen
            // through the reload it triggers.
            lastVerdict = 'Resolved ' + resolved + ', skipped ' + skipped + '.';
            status.textContent = lastVerdict;
            return loadConflicts();
          })
          .catch(function(error) {
            if (!guard()) return;
            lastVerdict = 'Could not resolve: ' + ((error && error.message) || 'unknown error');
            syncBulkState();
          });
      }

      return { load: loadConflicts, panel: panel };
    }

    // ── tab wiring ─────────────────────────────────────────────────────────
    var tabHandles = {
      knowledge: createKnowledgePanel(),
      entities: createEntitiesPanel(),
      timeline: createTimelinePanel(),
      conflicts: createConflictsPanel(),
    };

    function loadTab(id) {
      // Fetch on first view and on every re-selection: two tabs read the same
      // tables (a retracted fact is a knowledge row, a resolved conflict is a
      // question), so a tab must never paint a pre-verdict snapshot.
      var handle = tabHandles[id];
      if (handle) handle.load();
    }

    applyTab(activeTab);
    loadTab(activeTab);

    return {
      // Reported for the shell/tests: which tab is showing.
      activeTab: function() { return activeTab; },
      showTab: selectTab,
      unmount: function() {
        unmounted = true;
        Object.keys(seq).forEach(function(key) { seq[key] += 1; });
      },
    };
  }

  return {
    id: 'memory',
    title: 'Memory',
    tabs: TABS.map(function(tab) { return tab.id; }),
    mount: mount,
  };
});
