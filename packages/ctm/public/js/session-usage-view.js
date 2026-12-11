/* Session usage view (schema 3 plus additive canonical task projection).
   Overview totals are authoritative; prompt text is fetched only on expansion. */
(function(factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else if (typeof window !== 'undefined') window.CTMSessionUsage = api;
})(function() {
  'use strict';
  var fmt = (typeof window !== 'undefined' && window.CTMUsageFormat) || (typeof require === 'function' ? require('./usage-format.js') : null);
  var pasted = (typeof window !== 'undefined' && window.PastedContent) || (typeof require === 'function' ? require('./pasted-content.js') : null);
  var RESTART_NOTICE = 'This server answers an older usage format — restart CTM.';
  var TABS = [['tasks', 'Tasks'], ['prompts', 'Prompts'], ['agents', 'Agents'], ['models', 'Models']];
  var CALLS_PAGE = 100;
  // Why a measured call is not attached to a prompt, in the user's language. The DIAGNOSTIC code
  // itself is kept in the accounting details, never used as the visible label.
  var REASON_LABELS = {
    prompt_not_linked: 'Prompt link not recorded',
    prompt_ambiguous: 'Several human prompts could own these calls',
    native_prompt_ambiguous: 'Native turn includes multiple human prompts',
    native_prompt_unresolved: 'Native turn has no matching human prompt',
    native_spawn_unresolved: 'Parent link not recorded',
    native_spawn_ambiguous: 'Parent link is ambiguous',
    native_spawn_missing: 'Subagent spawn record missing',
    native_agent_cycle: 'Agent parent links form a cycle',
    delegation_edge_missing: 'Worker launch not recorded in the lead transcript',
    delegation_edge_ambiguous: 'Worker launch matches several lead prompts',
    delegation_generation_unknown: 'Worker resume boundaries not recorded',
    delegation_generation_split: 'Worker usage spans two resumes',
    non_prompt_turn: '/clear or /compact boundary turn',
    turn_not_in_projection: 'Turn outside this view window',
  };
  function reasonLabel(code) { return REASON_LABELS[code] || 'Unknown attribution'; }

  function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function(c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; }); }
  function int(v) { var n = Number(v); return Number.isFinite(n) ? Math.trunc(n) : 0; }
  function tsOf(v) { if (v == null || v === '') return null; var n = Number(v); if (!Number.isFinite(n)) n = Date.parse(v); return Number.isFinite(n) ? n : null; }
  function count(v) { return fmt.formatCount(typeof v === 'number' && Number.isFinite(v) ? v : int(v)); }
  function numOrNull(v) { return v == null || !Number.isFinite(Number(v)) ? null : Number(v); }
  // The DEFAULT presentation is latest-started first. `Array#sort` is stable, so rows that share a
  // start time keep their deterministic source (chronological) order -- the order every action,
  // revision and merge control still uses.
  function latestFirst(rows) {
    return rows.slice().sort(function(a, b) {
      var ta = tsOf(a && a.ts), tb = tsOf(b && b.ts);
      if (ta == null && tb == null) return 0;
      if (ta == null) return 1;
      if (tb == null) return -1;
      return tb - ta;
    });
  }
  function plural(n, one, many) { return Math.abs(n) === 1 ? one : many; }
  // Exact integer micro-dollars -> an exact decimal string. Never a float round-trip: the
  // formatter's title attribute must stay the truth the ledger recorded.
  function microsToDecimal(micros) {
    var n = Number(micros);
    if (!Number.isFinite(n)) return null;
    var negative = n < 0, digits = String(Math.abs(Math.trunc(n)));
    while (digits.length < 7) digits = '0' + digits;
    var whole = digits.slice(0, digits.length - 6), frac = digits.slice(digits.length - 6).replace(/0+$/, '');
    return (negative ? '-' : '') + whole + (frac ? '.' + frac : '');
  }
  function moneyHtmlOf(dec) { return fmt.moneyHtml(dec == null ? '0' : String(dec)); }
  function unpricedNote(n) { return n > 0 ? count(n) + ' unpriced' : ''; }

  // One aggregate shape for the rollup, a prompt, an agent or the whole page.
  function blank() { return { calls: 0, input: 0, output: 0, outputLowerBound: 0, cacheRead: 0, cacheWrite: 0, cacheWrite5m: 0, cacheWrite1h: 0, costMicros: 0, unpricedCalls: 0 }; }
  function addRow(agg, row) {
    agg.calls += int(row.calls);
    agg.input += int(row.input);
    agg.output += int(row.output);
    if (int(row.output_lower_bound) > 0) agg.outputLowerBound = 1;
    agg.cacheRead += int(row.cache_read);
    agg.cacheWrite5m += int(row.cache_write_5m);
    agg.cacheWrite1h += int(row.cache_write_1h);
    agg.cacheWrite += int(row.cache_write_5m) + int(row.cache_write_1h);
    if (row.cost_micros != null && Number.isFinite(Number(row.cost_micros))) agg.costMicros += Math.trunc(Number(row.cost_micros));
    agg.unpricedCalls += int(row.unpriced_calls);
    return agg;
  }
  function pricedCalls(agg) { return Math.max(0, agg.calls - agg.unpricedCalls); }
  // "Show the priced part and an N unpriced note, never $0": a row with no priced call at
  // all shows a dash, not a zero dollars that was never recorded.
  function costCell(agg) {
    var html;
    if (agg.unpricedCalls > 0 && pricedCalls(agg) === 0) html = '<span class="money" title="no priced call">—</span>';
    else html = moneyHtmlOf(microsToDecimal(agg.costMicros));
    var note = unpricedNote(agg.unpricedCalls);
    return note ? html + ' <span class="cost-meta">' + esc(note) + '</span>' : html;
  }
  function outputCell(agg) { return (agg.outputLowerBound ? '≥ ' : '') + count(agg.output); }
  function whenCell(ms) {
    var t = tsOf(ms);
    if (t == null) return '<span class="value-none">—</span>';
    var w = fmt.formatWhen(t);
    return '<time datetime="' + esc(new Date(t).toISOString()) + '"><span class="time-date">' + esc(w.date) + '</span><span class="time-clock">' + esc(w.clock) + '</span></time>';
  }
  function sortHead(key, label, active, numeric) {
    var dir = active && active.key === key ? (active.dir === 'asc' ? 'asc' : 'desc') : null;
    var mark = dir === 'asc' ? ' ▲' : dir === 'desc' ? ' ▼' : '';
    var aria = dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none';
    return '<th' + (numeric ? ' class="num"' : '') + ' aria-sort="' + aria + '"><button type="button" class="sort" data-sort="' + esc(key) + '">'
      + esc(label) + '<span class="sort-mark">' + mark + '</span></button></th>';
  }
  function sortRows(rows, sort, accessors) {
    if (!sort || !sort.key || !accessors[sort.key]) return rows;
    var pick = accessors[sort.key], dir = sort.dir === 'asc' ? 1 : -1;
    return rows.slice().sort(function(a, b) {
      var va = pick(a), vb = pick(b);
      if (va == null && vb == null) return 0;
      if (va == null) return 1;
      if (vb == null) return -1;
      if (typeof va === 'string' || typeof vb === 'string') { va = String(va).toLowerCase(); vb = String(vb).toLowerCase(); }
      if (va < vb) return -dir;
      if (va > vb) return dir;
      return 0;
    });
  }
  function promptKey(sessionId, promptId) { return JSON.stringify([String(sessionId || ''), String(promptId || '')]); }
  // Per-row attribution state. The server's value wins; a payload without one is read from the
  // identity evidence it carries, so a canonical row with NO proven source ref is pending -- never
  // an implicit measured zero.
  function attributionStatusOf(raw) {
    var status = raw && typeof raw.attribution_status === 'string' ? raw.attribution_status : null;
    if (status === 'linked' || status === 'source_linked' || status === 'pending' || status === 'non_prompt') return status;
    var basis = raw && raw.identity_basis;
    if (basis === 'source_pending') return 'source_linked';
    var refs = raw && Array.isArray(raw.source_refs) ? raw.source_refs : [];
    return basis === 'canonical' && refs.length > 0 ? 'linked' : 'pending';
  }
  function statusLabel(r) {
    if (r.raw && r.raw.identity_basis === 'ambiguous') return 'Ambiguous attribution';
    if (r.attributionStatus === 'pending') return 'Attribution pending';
    if (r.attributionStatus === 'source_linked' || (r.raw && r.raw.identity_basis === 'source_pending')) return 'Canonical attribution pending';
    return '';
  }
  function stringsOf(value, limit) {
    return (Array.isArray(value) ? value : []).filter(function(entry) { return typeof entry === 'string'; }).slice(0, limit);
  }
  function normalizeAttribution(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var rawMetrics = raw.metrics && typeof raw.metrics === 'object' ? raw.metrics : {};
    var metrics = Object.create(null);
    ['calls', 'input', 'output', 'cache_read', 'cache_write_5m', 'cache_write_1h', 'reasoning', 'cost_micros', 'unpriced_calls'].forEach(function(name) {
      var entry = rawMetrics[name];
      if (!entry || typeof entry !== 'object') return;
      metrics[name] = { session: numOrNull(entry.session), linked: numOrNull(entry.linked),
        unlinked: numOrNull(entry.unlinked), omitted: numOrNull(entry.omitted) };
    });
    return { sessionCalls: numOrNull(raw.session_calls), linkedCalls: numOrNull(raw.linked_calls),
      unlinkedCalls: numOrNull(raw.unlinked_calls), omittedCalls: numOrNull(raw.omitted_calls),
      complete: raw.complete === true, reasons: stringsOf(raw.reasons, 32),
      pendingCalls: numOrNull(raw.pending_calls), pendingTurns: numOrNull(raw.pending_turns),
      knownCostMicros: numOrNull(raw.known_cost_micros), unpricedCalls: numOrNull(raw.unpriced_calls),
      metrics: metrics, mismatchedMetrics: stringsOf(raw.mismatched_metrics, 16), unavailableMetrics: stringsOf(raw.unavailable_metrics, 16),
      // Which side of the identity is a bounded SUBTOTAL: the measured part stays on the rows (and is
      // shown with `≥`), and this names the metrics whose projected sum is deliberately not certified.
      projectedPartial: raw.projected_partial && typeof raw.projected_partial === 'object'
        ? { linked: stringsOf(raw.projected_partial.linked, 16), unlinked: stringsOf(raw.projected_partial.unlinked, 16) }
        : { linked: [], unlinked: [] },
      // The KNOWN part of each bounded side, in the metric's own unit (micro-dollars for cost_micros).
      // null means nothing was measured for that side -- never a bare zero.
      projectedKnown: normalizeMetricAmounts(raw.projected_known) };
  }
  function normalizeMetricAmounts(raw) {
    var out = { linked: Object.create(null), unlinked: Object.create(null) };
    ['linked', 'unlinked'].forEach(function(side) {
      var source = raw && typeof raw === 'object' && raw[side] && typeof raw[side] === 'object' ? raw[side] : null;
      if (!source) return;
      Object.keys(source).slice(0, 16).forEach(function(key) { out[side][key] = numOrNull(source[key]); });
    });
    return out;
  }
  function normalizePricingStatus(raw) {
    if (!raw || typeof raw !== 'object') return null;
    return { version: typeof raw.version === 'string' ? raw.version : null, repricing: raw.repricing === true,
      repricedTotal: numOrNull(raw.repriced_total), available: raw.available === true };
  }
  function normalizeUsagePayload(payload) {
    payload = payload || {};
    if (payload.schema_version !== 3) {
      return { schemaVersion: payload.schema_version == null ? null : payload.schema_version,
        sessionId: payload.session_id == null ? '' : String(payload.session_id),
        coverage: null, backfill: null, prompts: [], unlinked: null, agentsTree: [], models: [], totals: null,
        reported: null, truncated: false, unsupported: true };
    }
    var rollup = Array.isArray(payload.rollup) ? payload.rollup.filter(function(r) { return r && typeof r === 'object'; }) : [];
    var agentsRaw = Array.isArray(payload.agents) ? payload.agents.filter(function(a) { return a && typeof a === 'object'; }) : [];
    var promptsRaw = Array.isArray(payload.prompts) ? payload.prompts.filter(function(p) { return p && typeof p === 'object'; }) : [];
    var cov = payload.coverage && typeof payload.coverage === 'object' ? payload.coverage : {};
    var scope = payload.scope && typeof payload.scope === 'object' ? payload.scope : {};
    var providerSessions = Array.isArray(scope.provider_sessions) ? scope.provider_sessions.filter(Boolean) : [];

    var promptMeta = Object.create(null), promptOrder = [];
    promptsRaw.forEach(function(p) {
      var id = p.prompt_id == null ? '' : String(p.prompt_id);
      var key = promptKey(p.session_id, id);
      if (id === '' || promptMeta[key]) return;
      promptMeta[key] = { key: key, sessionId: String(p.session_id || ''), promptId: id, ts: tsOf(p.ts), preview: p.preview == null ? null : String(p.preview) };
      promptOrder.push(key);
    });
    var agentIndex = Object.create(null);
    agentsRaw.forEach(function(a) {
      var aid = a.agent_id == null ? '' : String(a.agent_id);
      agentIndex[String(a.session_id) + '\u0000' + aid] = a;
    });
    // A rollup row's prompt is its own prompt_id, else the spawn prompt of the subagent that
    // ran it, else nothing at all (the one "Not linked to a prompt" bucket).
    function resolvedPromptId(row) {
      var pid = row.prompt_id;
      if (pid != null && String(pid) !== '') return String(pid);
      var aid = row.agent_id;
      if (aid == null || String(aid) === '') return null;
      var agent = agentIndex[String(row.session_id) + '\u0000' + String(aid)];
      if (agent && agent.spawn_prompt_id != null && String(agent.spawn_prompt_id) !== '') return String(agent.spawn_prompt_id);
      return null;
    }

    var groups = Object.create(null);
    rollup.forEach(function(row) {
      var pid = resolvedPromptId(row), key = pid == null ? '' : promptKey(row.session_id, pid);
      var g = groups[key] || (groups[key] = { key: key, sessionId: String(row.session_id || ''), promptId: pid, rows: [], agg: blank() });
      g.rows.push(row);
      addRow(g.agg, row);
    });
    Object.keys(promptMeta).forEach(function(id) { if (!groups[id]) groups[id] = { key: id, sessionId: promptMeta[id].sessionId, promptId: promptMeta[id].promptId, rows: [], agg: blank() }; });

    function startTs(g) {
      var meta = g.promptId == null ? null : promptMeta[g.key];
      if (meta && meta.ts != null) return meta.ts;
      var best = null;
      g.rows.forEach(function(r) { var t = tsOf(r.first_ts); if (t != null && (best == null || t > best)) best = t; });
      return best;
    }
    var promptIds = Object.keys(groups).filter(function(k) { return k !== ''; });
    promptIds.sort(function(a, b) {
      var ta = startTs(groups[a]), tb = startTs(groups[b]);
      if (ta == null && tb == null) return a < b ? -1 : a > b ? 1 : 0;
      if (ta == null) return 1;
      if (tb == null) return -1;
      if (ta !== tb) return tb - ta;
      return a < b ? -1 : a > b ? 1 : 0;
    });
    var prompts = promptIds.map(function(id) {
      var g = groups[id], meta = promptMeta[id] || null, agg = g.agg;
      return { key: id, sessionId: g.sessionId, promptId: g.promptId, ts: startTs(g), preview: meta ? meta.preview : null, calls: agg.calls, input: agg.input,
        output: agg.output, outputLowerBound: agg.outputLowerBound, cacheRead: agg.cacheRead, cacheWrite: agg.cacheWrite, cacheWrite5m: agg.cacheWrite5m, cacheWrite1h: agg.cacheWrite1h,
        costMicros: agg.costMicros, unpricedCalls: agg.unpricedCalls, lines: g.rows.map(lineOf) };
    });
    var unlinked = groups[''] ? { promptId: null, ts: startTs(groups['']), preview: null, calls: groups[''].agg.calls,
      input: groups[''].agg.input, output: groups[''].agg.output, outputLowerBound: groups[''].agg.outputLowerBound,
      cacheRead: groups[''].agg.cacheRead, cacheWrite: groups[''].agg.cacheWrite, costMicros: groups[''].agg.costMicros,
      unpricedCalls: groups[''].agg.unpricedCalls, lines: groups[''].rows.map(lineOf) } : null;

    // One row per model, summed over the whole rollup.
    var byModel = Object.create(null), modelOrder = [];
    rollup.forEach(function(row) {
      var name = row.model == null || String(row.model) === '' ? null : String(row.model);
      var key = name == null ? '\u0000unknown' : name;
      var m = byModel[key];
      if (!m) { m = byModel[key] = { model: name, agg: blank() }; modelOrder.push(key); }
      addRow(m.agg, row);
    });
    var models = modelOrder.map(function(key) {
      var agg = byModel[key].agg;
      return { model: byModel[key].model, calls: agg.calls, input: agg.input, output: agg.output, outputLowerBound: agg.outputLowerBound,
        cacheRead: agg.cacheRead, cacheWrite5m: agg.cacheWrite5m, cacheWrite1h: agg.cacheWrite1h, cacheWrite: agg.cacheWrite,
        costMicros: agg.costMicros, unpricedCalls: agg.unpricedCalls };
    }).sort(function(a, b) { return b.calls - a.calls || (String(a.model) < String(b.model) ? -1 : 1); });

    // One pass over the rollup indexes aggregates by session+agent, so building the agents
    // tree is O(rows) rather than O(rows × agents).
    var aggIndex = Object.create(null), rollupAgents = Object.create(null);
    rollup.forEach(function(r) {
      var sid = String(r.session_id == null ? '' : r.session_id);
      var aid = String(r.agent_id == null ? '' : r.agent_id);
      var k = sid + '\u0000' + aid;
      var agg = aggIndex[k] || (aggIndex[k] = blank());
      addRow(agg, r);
      if (aid !== '') rollupAgents[k] = { sessionId: sid, agentId: aid };
    });
    function aggregateFor(sessionId, agentId) { return aggIndex[sessionId + '\u0000' + agentId] || blank(); }
    // Roots are each provider session's MAIN agent, labelled by provider and role; a
    // delegated provider session is a top-level node of its own.
    var nodeFor = Object.create(null), roots = [];
    providerSessions.forEach(function(ps) {
      var sid = ps.session_id == null ? '' : String(ps.session_id), provider = String(ps.provider == null ? '' : ps.provider);
      var role = ps.role === 'delegated' ? 'delegated' : 'session';
      var main = agentIndex[sid + '\u0000'] || null, agg = aggregateFor(sid, '');
      var node = { sessionId: sid, agentId: '', provider: provider, role: role,
        label: (provider || 'session') + (role === 'delegated' ? ' delegated' : ' main agent'),
        agentType: main ? main.agent_type : null, description: main ? main.description : null,
        spawnPromptId: null, spawnPreview: null, calls: agg.calls, output: agg.output,
        outputLowerBound: agg.outputLowerBound, costMicros: agg.costMicros, unpricedCalls: agg.unpricedCalls, children: [] };
      nodeFor[sid + '\u0000'] = node;
      roots.push(node);
    });
    agentsRaw.forEach(function(a) {
      if (a.agent_id == null || String(a.agent_id) === '') return;
      var sid = String(a.session_id == null ? '' : a.session_id), aid = String(a.agent_id);
      var agg = aggregateFor(sid, aid);
      var spawn = a.spawn_prompt_id != null && String(a.spawn_prompt_id) !== '' ? String(a.spawn_prompt_id) : null;
      var meta = spawn == null ? null : promptMeta[promptKey(sid, spawn)];
      nodeFor[sid + '\u0000' + aid] = { sessionId: sid, agentId: aid, provider: '', role: 'subagent', label: aid,
        agentType: a.agent_type || null, description: a.description || null, spawnPromptId: spawn,
        spawnPreview: meta ? meta.preview : null, calls: agg.calls, output: agg.output, outputLowerBound: agg.outputLowerBound,
        costMicros: agg.costMicros, unpricedCalls: agg.unpricedCalls, children: [] };
    });
    // Link meta subagents FIRST, so their document order precedes rollup-only nodes.
    agentsRaw.forEach(function(a) {
      if (a.agent_id == null || String(a.agent_id) === '') return;
      var sid = String(a.session_id == null ? '' : a.session_id), aid = String(a.agent_id);
      var node = nodeFor[sid + '\u0000' + aid];
      if (!node) return;
      var parentId = a.parent_agent_id == null ? '' : String(a.parent_agent_id);
      var parent = parentId === '' ? null : nodeFor[sid + '\u0000' + parentId];
      if (!parent || parent === node) parent = nodeFor[sid + '\u0000'] || null;
      if (parent && parent !== node) parent.children.push(node);
      else roots.push(node);
    });
    // An agent with rollup rows but no usage_agents meta row (a Codex child thread, or a
    // Claude subagent whose meta row is missing) still gets a node — nested under its session's
    // main agent, or a root when that main agent is absent — so its usage never vanishes.
    Object.keys(rollupAgents).forEach(function(k) {
      if (nodeFor[k]) return;
      var rid = rollupAgents[k], sid = rid.sessionId, aid = rid.agentId, agg = aggregateFor(sid, aid);
      var node = { sessionId: sid, agentId: aid, provider: '', role: 'subagent', label: aid,
        agentType: null, description: null, spawnPromptId: null, spawnPreview: null, calls: agg.calls, output: agg.output,
        outputLowerBound: agg.outputLowerBound, costMicros: agg.costMicros, unpricedCalls: agg.unpricedCalls, children: [] };
      nodeFor[k] = node;
      var main = nodeFor[sid + '\u0000'] || null;
      if (main && main !== node) main.children.push(node);
      else roots.push(node);
    });

    // Cyclic or disconnected metadata must not make measured agents disappear.
    var reachable = new Set();
    function markReachable(node) {
      if (reachable.has(node)) return;
      reachable.add(node); node.children.forEach(markReachable);
    }
    roots.forEach(markReachable);
    Object.keys(nodeFor).forEach(function(key) {
      var node = nodeFor[key];
      if (reachable.has(node)) return;
      node.unresolvedHierarchy = true; roots.push(node); markReachable(node);
    });

    var totals = blank();
    if (payload.totals && typeof payload.totals === 'object') addRow(totals, payload.totals);
    else rollup.forEach(function(row) { addRow(totals, row); });

    // Compare only the provider sessions the CLI actually reported, preserving
    // missing prices as unknown instead of manufacturing a zero-dollar gap.
    var reportedRows = Array.isArray(payload.reported) ? payload.reported.filter(Boolean) : [];
    var reported = null;
    if (reportedRows.length > 0) {
      var mine = Object.create(null), reportedMicros = 0, ledgerMicros = 0;
      var reportedKnown = true, matchedCalls = 0, priced = 0, unpriced = 0, allRollupCalls = 0;
      reportedRows.forEach(function(r) {
        mine[String(r.session_id)] = 0;
        if (r.total_cost_usd != null && Number.isFinite(Number(r.total_cost_usd))) reportedMicros += Math.round(Number(r.total_cost_usd) * 1e6);
        else reportedKnown = false;
      });
      rollup.forEach(function(r) {
        var calls = Math.max(0, int(r.calls)); allRollupCalls += calls;
        if (!Object.prototype.hasOwnProperty.call(mine, String(r.session_id))) return;
        mine[String(r.session_id)] += calls; matchedCalls += calls;
        var knownCost = r.cost_micros != null && Number.isFinite(Number(r.cost_micros));
        var missing = knownCost ? Math.min(calls, Math.max(0, int(r.unpriced_calls))) : calls;
        unpriced += missing; priced += calls - missing;
        if (knownCost && calls > missing) ledgerMicros += Math.trunc(Number(r.cost_micros));
      });
      var capped = payload.rollup_truncated === true || payload.prompts_truncated === true || payload.payload_truncated === true
        || scope.scope_truncated === true || cov.scope_truncated === true || cov.sources_truncated === true || (Array.isArray(payload.payload_omitted) && payload.payload_omitted.length > 0)
        || (payload.totals && payload.totals.calls != null && int(payload.totals.calls) !== allRollupCalls);
      var comparable = reportedKnown && matchedCalls > 0 && priced === matchedCalls && unpriced === 0 && !capped
        && cov.complete === true && !(Array.isArray(scope.missing_mappings) && scope.missing_mappings.length)
        && Object.keys(mine).every(function(id) { return mine[id] > 0; });
      reported = { reportedUsd: reportedKnown ? microsToDecimal(reportedMicros) : null,
        ledgerUsd: priced > 0 ? microsToDecimal(ledgerMicros) : null, unpricedCalls: unpriced, capped: capped,
        comparable: comparable, gapUsd: comparable ? microsToDecimal(reportedMicros - ledgerMicros) : null };
    }

    return {
      schemaVersion: 3,
      sessionId: payload.session_id == null ? '' : String(payload.session_id),
      rawTotals: payload.totals || null, rawCoverage: cov, scope: scope, taskProjection: payload.task_projection || null,
      taskGrouping: payload.task_grouping || null, lastContext: payload.last_context || null,
      attribution: normalizeAttribution(payload.task_projection && payload.task_projection.attribution) || normalizeAttribution(payload.attribution),
      pricingStatus: normalizePricingStatus(payload.pricing_status),
      truncations: { scope: scope.scope_truncated === true, prompts: payload.prompts_truncated === true, rollup: payload.rollup_truncated === true, payload: payload.payload_truncated === true || (Array.isArray(payload.payload_omitted) && payload.payload_omitted.length > 0) },
      observedThrough: tsOf(payload.totals && payload.totals.last_ts) || rollup.reduce(function(max, r) { return Math.max(max, tsOf(r.last_ts) || 0); }, 0) || null,
      coverage: { filesTotal: int(cov.files_total), filesCurrent: int(cov.files_current), filesError: int(cov.files_error),
        bytesTotal: int(cov.bytes_total), bytesRead: int(cov.bytes_read), skippedLines: int(cov.skipped_lines) },
      backfill: cov.backfill && typeof cov.backfill === 'object' ? cov.backfill : null,
      prompts: prompts, unlinked: unlinked, agentsTree: roots, models: models, totals: totals,
      reported: reported, truncated: payload.rollup_truncated === true, unsupported: false,
      priceVersion: payload.price_version == null ? null : String(payload.price_version),
    };
  }
  function lineOf(row) {
    return { sessionId: String(row.session_id == null ? '' : row.session_id), agentId: row.agent_id == null ? '' : String(row.agent_id),
      model: row.model == null || String(row.model) === '' ? null : String(row.model), calls: int(row.calls),
      output: int(row.output), outputLowerBound: int(row.output_lower_bound), costMicros: row.cost_micros == null ? null : int(row.cost_micros),
      unpricedCalls: int(row.unpriced_calls) };
  }
  function chipsOf(n) {
    var cov = n.coverage, raw = n.rawCoverage || {}, missingMappings = Array.isArray(n.scope && n.scope.missing_mappings) ? n.scope.missing_mappings.length : null;
    var warn = raw.complete === false || missingMappings > 0 || cov.filesTotal === 0 || cov.filesError > 0 || cov.filesCurrent < cov.filesTotal
      || int(raw.missing_source_count) > 0 || int(raw.stale_source_count) > 0 || int(raw.unknown_source_count) > 0;
    var title = [];
    if (cov.filesError > 0) title.push(count(cov.filesError) + ' file(s) could not be read');
    if (cov.skippedLines > 0) title.push(count(cov.skippedLines) + ' line(s) skipped');
    title.push('Consumed through the last observed bytes; source coverage does not prove live completeness.');
    var html = '<div class="freshness"><span>Observed through ' + (n.observedThrough ? whenCell(n.observedThrough) : 'unknown')
      + '</span><span>Checked ' + (raw.last_observed_at ? whenCell(raw.last_observed_at) : 'unknown') + '</span></div>';
    html += '<div class="chips"><span class="chip' + (warn ? ' warn' : '') + '" data-chip="coverage" title="' + esc(title.join('; ')) + '">'
      + esc(count(cov.filesCurrent) + ' of ' + count(cov.filesTotal) + ' files') + '</span>';
    var bf = n.backfill;
    if (bf && ['queued', 'running', 'paused'].indexOf(String(bf.status)) >= 0) {
      html += '<span class="chip" data-chip="backfill">' + esc('Backfill running — ' + count(bf.filesDone != null ? bf.filesDone : bf.files_done)
        + ' of ' + count(bf.filesTotal != null ? bf.filesTotal : bf.files_total) + ' files') + '</span>';
    }
    var labels = [['expected_source_count', 'expected'], ['discovered_source_count', 'discovered'], ['missing_source_count', 'missing'], ['stale_source_count', 'stale'], ['unknown_source_count', 'unknown']];
    html += '</div><details data-detail-key="sources" class="diagnostics"><summary data-focus-key="sources">Source coverage and technical details</summary><p class="note">'
      + labels.map(function(pair) { return (raw[pair[0]] == null ? 'Unknown' : count(raw[pair[0]])) + ' ' + pair[1]; }).join(' · ') + '</p>';
    html += '<p class="note">' + (missingMappings == null ? 'Unknown' : count(missingMappings)) + ' missing provider mappings.</p>';
    var discovery = raw.discovery;
    html += '<p class="note">Source backlog: ' + (discovery && discovery.backlog != null ? count(discovery.backlog) : 'unknown')
      + '; catalog sweep: ' + (discovery && discovery.last_catalog_sweep_at != null ? whenCell(discovery.last_catalog_sweep_at) : 'unknown')
      + '; last source page: ' + (discovery && discovery.last_page_at != null ? whenCell(discovery.last_page_at) : 'unknown')
      + (discovery ? '; discovery ' + (discovery.paused ? 'paused' : discovery.running ? 'running' : 'idle') : '; discovery state unknown') + '.</p>';
    if (discovery) html += '<p class="note">Source errors: ' + (discovery.source_errors_count == null ? 'unknown' : count(discovery.source_errors_count))
      + (Array.isArray(discovery.error_codes) && discovery.error_codes.length ? '; ' + esc(discovery.error_codes.join(', ')) : '') + '.</p>';
    var caps = Object.keys(n.truncations || {}).filter(function(k) { return n.truncations[k]; });
    html += '<p class="note">' + (caps.length ? esc('Truncated: ' + caps.join(', ') + '.') : 'No reported scope, prompt, rollup or payload truncation.')
      + ' Response reuse and eligible cache misses: unknown. Estimates are not invoices.</p>';
    if (n.priceVersion) html += '<p class="note">Price version: ' + esc(n.priceVersion) + '</p>';
    return html + '</details>';
  }
  function metricsOf(n) {
    var t = n.totals, raw = n.rawTotals, ctx = n.lastContext, tokens = ctx && ctx.tokens_ctx;
    var contextValue = tokens == null ? 'Unknown' : count(tokens);
    var contextNote = ctx ? (ctx.tokens_exact === false || ctx.tokens_exact === 0 ? 'Estimated snapshot' : ctx.tokens_exact ? 'Exact snapshot' : 'Snapshot precision unknown')
      + (ctx.tokens_window == null ? '; window unknown' : '; window ' + count(ctx.tokens_window)) : 'No context snapshot recorded.';
    var cards = [['Estimated cost', raw && raw.cost_micros == null && !t.unpricedCalls ? 'Unknown' : costCell(t), 'Estimate, not an invoice.'], ['Model calls', raw && raw.calls == null ? 'Unknown' : esc(count(t.calls)), ''],
      ['Last observed context', esc(contextValue), contextNote]];
    var html = '<div class="metrics-grid">' + cards.map(function(r) {
      return '<div class="metric"><div class="label">' + esc(r[0]) + '</div><div class="value">' + r[1] + '</div>'
        + (r[2] ? '<p class="note">' + esc(r[2]) + '</p>' : '') + '</div>';
    }).join('') + '</div>';
    if (ctx) html += '<p class="note context-source">Context source: ' + esc(ctx.provider || 'unknown provider') + ' · '
      + esc(ctx.provider_session_id || 'unknown session') + ' · ' + (ctx.observed_at ? whenCell(ctx.observed_at) : 'observation time unknown') + '</p>';
    function value(key, value) { return raw && raw[key] == null ? 'Unknown' : value; }
    var band = [['Ordinary input', value('input', count(t.input))], ['Cache read', value('cache_read', count(t.cacheRead))], ['5m writes', value('cache_write_5m', count(t.cacheWrite5m))],
      ['1h writes', value('cache_write_1h', count(t.cacheWrite1h))], ['New output', value('output', outputCell(t))]];
    return html + '<div class="token-band">' + band.map(function(r) { return '<span><span class="label">' + esc(r[0]) + '</span> <b>' + esc(r[1]) + '</b></span>'; }).join('')
      + '</div><p class="note">Input without read hit includes ordinary input and cache writes; cache eligibility and response reuse are unknown.</p>';
  }
  function modelChips(lines) {
    var seen = Object.create(null), out = [];
    lines.forEach(function(l) {
      var name = l.model == null ? 'unknown model' : l.model;
      var key = name;
      if (seen[key]) { seen[key].calls += l.calls; return; }
      seen[key] = { name: name, calls: l.calls };
      out.push(seen[key]);
    });
    if (out.length === 0) return '<span class="value-none">—</span>';
    return '<span class="model-chips">' + out.map(function(m) {
      return '<span class="model-chip">' + esc(m.name) + ' <b>' + esc(count(m.calls)) + '</b></span>';
    }).join('') + '</span>';
  }
  function promptDetailRow(r) {
    var lines = r.lines.map(function(l) {
      return '<tr><td data-label="Agent">' + esc(l.agentId === '' ? 'main agent' : l.agentId) + '</td>'
        + '<td data-label="Model">' + esc(l.model == null ? 'unknown model' : l.model) + '</td>'
        + '<td class="num" data-label="Calls">' + esc(count(l.calls)) + '</td>'
        + '<td class="num" data-label="Output">' + esc(outputCell(l)) + '</td>'
        + '<td class="num" data-label="Cost">' + costCell({ calls: l.calls, unpricedCalls: l.unpricedCalls, costMicros: l.costMicros == null ? 0 : l.costMicros }) + '</td></tr>';
    }).join('');
    if (!lines) lines = '<tr><td colspan="5" class="empty-state">No calls are recorded against this prompt.</td></tr>';
    return '<tr class="prompt-detail-row"><td colspan="7"><div class="card"><table class="prompt-lines"><thead><tr><th>Agent</th><th>Model</th>'
      + '<th class="num">Calls</th><th class="num">Output</th><th class="num">Cost</th></tr></thead><tbody>' + lines + '</tbody></table></div></td></tr>';
  }
  function promptsTab(n, sort, ui) {
    var rows = sortRows(n.prompts, sort, {
      started: function(r) { return r.ts; }, prompt: function(r) { return r.preview || ''; }, calls: function(r) { return r.calls; },
      input: function(r) { return r.input; }, output: function(r) { return r.output; }, cost: function(r) { return r.costMicros; },
      models: function(r) { return r.lines.length; },
    });
    var expanded = (ui && ui.expanded) || {};
    var head = '<tr>' + sortHead('started', 'Started', sort) + sortHead('prompt', 'Prompt', sort) + sortHead('calls', 'Calls', sort, true)
      + sortHead('input', 'Input without read hit', sort, true) + sortHead('output', 'Output', sort, true) + sortHead('cost', 'Cost', sort, true)
      + sortHead('models', 'Models', sort) + '</tr>';
    function row(r, id, label, title) {
      var open = !!(id && expanded[id]);
      var body = '<tr data-prompt="' + esc(id == null ? '' : id) + '">'
        + '<td data-label="Started">' + whenCell(r.ts) + '</td>'
        + '<td data-label="Prompt"><button type="button" class="prompt" data-prompt-toggle="' + esc(id == null ? '' : id) + '" aria-expanded="' + open + '" title="' + esc(title) + '">' + esc(label) + '</button></td>'
        + '<td class="num" data-label="Calls">' + esc(count(r.calls)) + '</td>'
        + '<td class="num" data-label="Input without read hit">' + esc(count(r.input + (r.cacheWrite || 0))) + '</td>'
        + '<td class="num" data-label="Output">' + esc(outputCell(r)) + '</td>'
        + '<td class="num" data-label="Cost">' + costCell(r) + '</td>'
        + '<td data-label="Models">' + modelChips(r.lines) + '</td></tr>';
      if (open) body += promptDetailRow(r);
      return body;
    }
    var body = rows.map(function(r) { return row(r, r.key, previewLabel(r.preview), 'Prompt ID: ' + r.promptId); }).join('');
    if (n.unlinked) body += row(n.unlinked, null, 'Not linked to a prompt', 'Calls with no verified prompt link');
    if (!body) body = '<tr><td colspan="7" class="empty-state">No prompts or calls are recorded for this session yet.</td></tr>';
    return '<div class="table-wrap"><table class="attribution"><thead>' + head + '</thead><tbody>' + body + '</tbody></table></div>';
  }
  function previewLabel(text) {
    var label = pasted ? pasted.previewText(String(text || '')) : String(text || '');
    var command = /^\s*<command-name>\s*([^<]+)\s*<\/command-name>\s*$/i.exec(label);
    return (command ? command[1].trim() : label) || '(no text)';
  }
  function projectionTurn(raw) {
    var agg = addRow(blank(), raw.totals || {});
    return Object.assign(agg, { key: String(raw.turn_key), turnKey: raw.turn_key, promptId: raw.prompt_id,
      sessionId: raw.provider_session_id, ts: tsOf(raw.ts), preview: raw.preview, raw: raw,
      attributionStatus: attributionStatusOf(raw), totalsPartial: raw.totals_partial === true,
      missingMetrics: stringsOf(raw.missing_metrics, 16),
      // The RAW buckets this row was given, plus the call count they actually measured. A payload that
      // omits a field has not measured it: `emptyTotals`-style zeros are the server's bookkeeping, and
      // a source_ref proves IDENTITY, never metric completeness.
      metrics: raw.totals && typeof raw.totals === 'object' ? raw.totals : {},
      measuredCalls: rawMetric(raw.totals, 'calls'),
      // Which buckets a contributing row actually MEASURED (server evidence, additive). A bucket that
      // is only partly measured keeps its known part; one with no measurement at all stays unknown.
      measuredMetrics: stringsOf(raw.measured_metrics, 16),
      lines: (Array.isArray(raw.models) ? raw.models : []).map(function(m) {
        return Object.assign(addRow(blank(), m), { model: m.model, agentId: '' });
      }) });
  }
  // --- metric evidence -----------------------------------------------------------------------
  // A bucket is AVAILABLE only when the payload carries a finite number for it AND no contributing
  // row was missing it. An absent field is unavailable, never an observed zero.
  function rawMetric(totals, name) {
    var value = totals && typeof totals === 'object' ? totals[name] : undefined;
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  }
  function metricValue(r, name) { return rawMetric(r.metrics, name); }
  // Per-bucket evidence for ONE metric:
  //   'measured' -- every contributing row measured it (or a complete empty scope certified zero)
  //   'partial'  -- a contributing row measured it and another did not: the sum is a LOWER BOUND
  //   'unknown'  -- nothing measured it, so no numeric value may be shown at all
  // The server's `measured_metrics`/`missing_metrics` pair is the evidence. A payload without that
  // metadata (an older or hand-built producer) falls back to its raw finite fields, with a missing
  // marker meaning unknown -- an initialized zero is never evidence.
  function bucketEvidence(r, name) {
    // An EMPTY list is "no evidence metadata" (the server omits the key when nothing was measured), so
    // it must not silently turn a backward-compatible payload into all-unknown.
    var measured = Array.isArray(r.measuredMetrics) && r.measuredMetrics.length > 0 ? r.measuredMetrics : null;
    var marked = (r.missingMetrics || []).indexOf(name) >= 0;
    if (measured) {
      if (measured.indexOf(name) < 0) return 'unknown';
      return marked ? 'partial' : 'measured';
    }
    if (marked) return 'unknown';
    return metricValue(r, name) == null ? 'unknown' : 'measured';
  }
  // 'pending' -- the row's identity is unproven, so its blank is NOT a measured zero.
  function pendingUnmeasured(r) { return r.attributionStatus === 'pending' && !(int(r.measuredCalls) > 0); }
  function unavailableCell(state) {
    return state === 'pending'
      ? '<span class="value-none" title="attribution pending; no measured value recorded">—</span>'
      : '<span class="value-none" title="the ledger did not report this metric">—</span>';
  }
  function unknownCell(r) { return unavailableCell(pendingUnmeasured(r) ? 'pending' : 'missing'); }
  // A bounded subtotal is qualified EXACTLY once: a value that is already a lower bound is never
  // prefixed twice, and the `≥` marks a known part that may be incomplete rather than an exact total.
  function callsCell(r) {
    if (pendingUnmeasured(r)) return unavailableCell('pending');
    var evidence = bucketEvidence(r, 'calls');
    if (evidence === 'unknown') return unavailableCell('missing');
    return esc(((evidence === 'partial' || r.totalsPartial) ? '≥ ' : '') + count(r.calls));
  }
  // Input without read hit = ordinary input + both cache-write buckets, each handled on its OWN
  // evidence: an unmeasured bucket never hides the buckets that ARE measured (the known sum stays
  // visible as a lower bound), and a sum with no measured bucket at all is unavailable.
  function inputCell(r) {
    if (pendingUnmeasured(r)) return unavailableCell('pending');
    var names = ['input', 'cache_write_5m', 'cache_write_1h'];
    var known = 0, present = 0, absent = 0;
    for (var i = 0; i < names.length; i++) {
      var evidence = bucketEvidence(r, names[i]);
      if (evidence === 'unknown') { absent += 1; continue; }
      var value = metricValue(r, names[i]);
      known += value == null ? 0 : value;
      present += 1;
      if (evidence === 'partial') absent += 1;
    }
    if (present === 0) return unavailableCell('missing');
    return esc((absent > 0 || r.totalsPartial ? '≥ ' : '') + count(known));
  }
  function outputCellOf(r) {
    if (pendingUnmeasured(r)) return unavailableCell('pending');
    var evidence = bucketEvidence(r, 'output');
    if (evidence === 'unknown') return unavailableCell('missing');
    return esc(((evidence === 'partial' || r.outputLowerBound || r.totalsPartial) ? '≥ ' : '') + count(r.output));
  }
  // An unlinked bucket is a first-class row: it keeps its own buckets, its own missing metrics and its
  // own bounded subtotal, and it is rendered by the same helpers as a prompt row.
  function unlinkedRow(bucket) {
    var totals = bucket && bucket.totals && typeof bucket.totals === 'object' ? bucket.totals : null;
    return Object.assign(addRow(blank(), totals || {}), { metrics: totals || {},
      missingMetrics: stringsOf(bucket && bucket.missing_metrics, 16),
      measuredMetrics: stringsOf(bucket && bucket.measured_metrics, 16),
      totalsPartial: bucket && bucket.totals_partial === true,
      attributionStatus: 'unlinked', measuredCalls: rawMetric(totals, 'calls') });
  }
  function costMeta(r) {
    return r.unpricedCalls > 0 ? ' <span class="cost-meta">' + esc(unpricedNote(r.unpricedCalls)) + '</span>' : '';
  }
  // Cost needs actual COST evidence. A row whose nominally priced calls have no observed cost is
  // unknown, not free: it shows a dash plus its unpriced count and never a numeric subtotal (and a
  // dash is never prefixed with `≥`). A measured cost of 0 from a priced free call stays `$0.00`, and
  // a partially measured cost keeps its known part as an explicit lower bound.
  function rowCostCell(r) {
    if (pendingUnmeasured(r)) return unavailableCell('pending') + ' <span class="cost-meta">' + esc('attribution pending') + '</span>';
    var evidence = bucketEvidence(r, 'cost_micros');
    if (evidence === 'unknown') return unavailableCell('missing') + costMeta(r);
    var html = costCell(r);
    var allUnpriced = r.unpricedCalls > 0 && pricedCalls(r) === 0;
    return ((evidence === 'partial' || r.totalsPartial) && !allUnpriced) ? '≥ ' + html : html;
  }
  function groupingControl(n, ui) {
    var grouping = ui.grouping || 'heuristics', state = ui.groupingStatus || n.taskGrouping || { status: 'checking' };
    var status = state.status || 'checking', disabled = status === 'unconfigured' || status === 'checking';
    var reason = status === 'unconfigured' ? 'No Jev route is available.' : status === 'checking' ? 'Checking Jev routes.' : '';
    var help = status === 'unconfigured'
      ? 'Add a TypeSafe or OpenRouter key, or a Portkey integration whose catalogue lists a Jev model (for example OpenRouter); then refresh status.'
      : status === 'pending' || state.pending ? 'Jev is routed; grouping is pending.'
      : status === 'upstream-error' ? 'Jev is unavailable; refresh status to retry the configuration check.'
      : status === 'ready' ? 'Jev grouping is ready.' : 'Checking Jev routes.';
    // The route it will use: the display vocabulary is Direct|Portkey and nothing else. Missing
    // detail is simply omitted; no gateway host or base_url exists in this payload.
    var route = (state.route === 'direct' ? 'Direct' : state.route === 'portkey' ? 'Portkey' : 'unknown')
      + (state.provider_id ? ' · ' + esc(state.provider_id) : '')
      + (state.model_id ? ' · ' + esc(state.model_id) : '')
      + (state.policy ? '; policy: ' + esc(state.policy) : '');
    return '<div class="group-by"><span class="label">Group tasks</span><div class="segmented" role="group" aria-label="Task grouping">'
      + '<button class="seg" type="button" data-grouping="heuristics" aria-pressed="' + (grouping === 'heuristics') + '">Rules</button>'
      + '<button class="seg" type="button" data-grouping="jev" aria-pressed="' + (grouping === 'jev') + '"'
      + (disabled ? ' disabled aria-describedby="jev-disabled-reason"' : '') + '>Jev</button></div>'
      + (reason ? '<span class="note" id="jev-disabled-reason">' + esc(reason) + '</span>' : '') + '</div>'
      + '<div class="grouping-help"><p class="note">' + esc(help) + (status === 'unconfigured' ? ' <a href="/#models">AI Providers</a>' : '')
      + '</p><button type="button" data-grouping-status="refresh">Refresh status</button></div>'
      + '<details data-detail-key="grouping"><summary data-focus-key="grouping">Grouping details</summary><p class="note">Status: ' + esc(status)
      + '; configured: ' + (state.configured === true ? 'yes (credentials not verified)' : state.configured === false ? 'no' : 'unknown')
      + '; route: ' + route + (state.error_code ? '; error: ' + esc(state.error_code) : '') + '.</p></details>';
  }
  function turnMenu(r, first, ui) {
    var error = (ui.mutationErrors || {})[r.key], disabled = first ? ' disabled aria-describedby="merge-reason-' + esc(r.key) + '"' : '';
    return '<details class="row-actions" data-detail-key="menu-' + esc(r.key) + '"><summary data-focus-key="menu-' + esc(r.key) + '" aria-label="Task actions" aria-haspopup="true">⋯</summary>'
      + '<div class="row-menu"><button type="button" data-turn-action="split" data-turn-key="' + esc(r.key) + '">Start a separate task</button>'
      + '<button type="button" data-turn-action="merge_prev" data-turn-key="' + esc(r.key) + '"' + disabled + '>Merge with previous task</button>'
      + (first ? '<span class="note" id="merge-reason-' + esc(r.key) + '">There is no previous human turn.</span>' : '') + '</div></details>'
      + (error ? '<span class="inline-error bad" role="status">' + esc(error) + '</span>' : '');
  }
  function fullPromptDetail(r, ui) {
    var detail = (ui.promptDetails || {})[r.key];
    var full = !detail ? 'Loading prompt…' : detail.error ? detail.error : typeof detail.text === 'string' ? detail.text : 'Full prompt unavailable.';
    return '<tr class="prompt-detail-row"><td colspan="7"><div class="card prompt-detail-card"><p class="note">Identity: '
      + esc(detail && detail.identity_basis || r.raw && r.raw.identity_basis || 'unknown') + '</p><div class="prompt-full"><pre>' + esc(full) + '</pre></div>'
      + (detail && detail.text_truncated ? '<p class="warn">Full prompt response is truncated.</p>' : '')
      + '<div class="model-chips">' + modelChips(r.lines || []) + '</div></div></td></tr>';
  }
  function projectedRow(r, first, ui, member) {
    var open = !!(ui.expanded || {})[r.key];
    var identityLabel = statusLabel(r);
    return '<tr data-prompt="' + esc(r.key) + '"' + (member ? ' class="task-member"' : '') + '><td data-label="Started">' + whenCell(r.ts) + '</td>'
      + '<td data-label="Prompt"><div class="row-primary"><button type="button" class="prompt" data-prompt-toggle="' + esc(r.key)
      + '" aria-expanded="' + open + '"><span class="prompt-preview">' + esc(previewLabel(r.preview)) + '</span>' + (identityLabel ? '<span class="decision">' + esc(identityLabel) + '</span>' : '') + '</button>' + turnMenu(r, first, ui) + '</div></td>'
      + '<td class="num" data-label="Calls">' + callsCell(r) + '</td><td class="num" data-label="Input without read hit">' + inputCell(r)
      + '</td><td class="num" data-label="Output">' + outputCellOf(r) + '</td><td class="num" data-label="Cost">' + rowCostCell(r)
      + '</td><td data-label="Models">' + modelChips(r.lines) + '</td></tr>' + (open ? fullPromptDetail(r, ui) : '');
  }
  // A task is only as complete as its members: one pending member makes the aggregate pending, and
  // one partial member makes it a bounded subtotal. The server computes this; a payload that omits
  // it is derived here from the members the row already carries, never defaulted to "all linked".
  function aggregateStatus(task, members) {
    var status = typeof task.attribution_status === 'string' ? task.attribution_status : null;
    if (status == null) {
      status = members.some(function(m) { return m.attributionStatus === 'pending'; }) ? 'pending'
        : members.length > 0 && members.every(function(m) { return m.attributionStatus === 'source_linked'; }) ? 'source_linked' : 'linked';
    }
    var missing = Array.isArray(task.missing_metrics) ? task.missing_metrics.slice() : [];
    members.forEach(function(m) { (m.missingMetrics || []).forEach(function(key) { if (missing.indexOf(key) < 0) missing.push(key); }); });
    // The union of what members MEASURED: one member's gap never hides another member's contribution.
    var measuredKeys = Array.isArray(task.measured_metrics) ? task.measured_metrics.slice() : [];
    members.forEach(function(m) { (m.measuredMetrics || []).forEach(function(key) { if (measuredKeys.indexOf(key) < 0) measuredKeys.push(key); }); });
    var totals = task.totals && typeof task.totals === 'object' ? task.totals : null;
    var measuredCalls = rawMetric(totals, 'calls');
    if (measuredCalls == null) measuredCalls = members.reduce(function(max, m) { return Math.max(max, int(m.measuredCalls)); }, 0);
    return Object.assign(addRow(blank(), totals || {}), { metrics: totals || {}, attributionStatus: status,
      statusLabel: statusLabel({ attributionStatus: status }),
      // A pending member makes the aggregate a BOUNDED subtotal: the measured part is preserved and
      // the group is explicitly partial instead of presenting a member's gap as a complete total.
      totalsPartial: task.totals_partial === true || members.some(function(m) { return m.totalsPartial || m.attributionStatus === 'pending'; }),
      missingMetrics: missing, measuredMetrics: measuredKeys, measuredCalls: measuredCalls });
  }
  // The compact, user-facing accounting identity of this projection: how many calls are attributed,
  // how many are not yet linked and why, and how many this view does not carry at all. Diagnostic
  // codes live in the details; the summary speaks in the user's language.
  function accountingSummary(n) {
    var a = n.attribution, p = n.taskProjection;
    if (!a || !p) return '';
    var buckets = (Array.isArray(p.unlinked) ? p.unlinked : []).map(function(bucket) {
      var row = unlinkedRow(bucket), evidence = bucketEvidence(row, 'calls');
      return { reason: typeof bucket.reason === 'string' ? bucket.reason : 'unknown',
        calls: evidence === 'unknown' ? null : metricValue(row, 'calls'),
        partial: evidence === 'partial' || row.totalsPartial };
    });
    // A nullable side is UNKNOWN, never zero: the summary steps away from arithmetic it was not given.
    var linked = a.linkedCalls, unlinked = a.unlinkedCalls;
    var parts = [linked == null ? 'attributed calls unknown' : count(linked) + ' ' + plural(linked, 'call', 'calls') + ' attributed',
      unlinked == null ? 'unlinked calls unknown' : count(unlinked) + ' ' + plural(unlinked, 'call', 'calls') + ' not yet linked'];
    if (a.omittedCalls) parts.push(a.omittedCalls > 0
      ? count(a.omittedCalls) + ' ' + plural(a.omittedCalls, 'call', 'calls') + ' not included by this view'
      : count(-a.omittedCalls) + ' ' + plural(-a.omittedCalls, 'call', 'calls') + ' counted in more than one bucket');
    var html = '<div class="accounting-summary" data-accounting><p class="note" data-accounting-totals>Accounting: ' + esc(parts.join(' · '))
      + (a.sessionCalls == null ? ' · the session total is unknown' : '')
      + ((linked == null || unlinked == null) ? ' · the attribution arithmetic is incomplete' : '') + '.</p>';
    if (a.pendingCalls) html += '<p class="note" data-accounting-pending>'
      + esc(count(a.pendingCalls) + ' ' + plural(a.pendingCalls, 'call', 'calls') + ' sit on a prompt row whose source link is still pending.') + '</p>';
    if (buckets.length) html += '<p class="note" data-accounting-reasons>Missing links: '
      + buckets.map(function(b) {
        var amount = b.calls == null ? 'calls unknown' : (b.partial ? '≥ ' : '') + count(b.calls) + ' ' + plural(b.calls, 'call', 'calls');
        return esc(reasonLabel(b.reason) + ' (' + amount + ')');
      }).join(' · ') + '.</p>';
    html += '<p class="note" data-accounting-scope>Source freshness above is a different question from attribution completeness.</p>';
    var partial = a.projectedPartial || { linked: [], unlinked: [] };
    var bounded = partial.linked.concat(partial.unlinked.filter(function(key) { return partial.linked.indexOf(key) < 0; }));
    if (bounded.length) {
      var knownParts = a.projectedKnown || { linked: {}, unlinked: {} };
      html += '<p class="note" data-accounting-partial>Bounded subtotals: ' + bounded.map(function(key) {
        var value = knownParts.linked[key] != null ? knownParts.linked[key] : knownParts.unlinked[key];
        if (value == null) return esc(key);
        return esc(key) + ' ≥ ' + (key === 'cost_micros' ? moneyHtmlOf(microsToDecimal(value)) : esc(count(value)));
      }).join(', ') + ' — the known part is shown as a lower bound (≥), never as a complete total.</p>';
    }
    var codes = a.reasons.concat(buckets.map(function(b) { return b.reason; })).filter(function(code, index, all) { return all.indexOf(code) === index; });
    var known = a.knownCostMicros == null ? 'unknown' : moneyHtmlOf(microsToDecimal(a.knownCostMicros));
    return html + '<details data-detail-key="accounting"><summary data-focus-key="accounting">Accounting details</summary>'
      + '<p class="note" data-accounting-known>Session calls ' + (a.sessionCalls == null ? 'unknown' : count(a.sessionCalls))
      + ' · linked ' + (linked == null ? 'unknown' : count(linked)) + ' · unlinked ' + (unlinked == null ? 'unknown' : count(unlinked))
      + ' · omitted ' + (a.omittedCalls == null ? 'unknown' : count(a.omittedCalls))
      + ' · known cost ' + known + ' · ' + (a.unpricedCalls == null ? 'unknown' : count(a.unpricedCalls)) + ' unpriced calls.</p>'
      + '<p class="note" data-accounting-codes>Diagnostic codes: ' + esc(codes.join(', ') || 'none') + '.</p>'
      + '<p class="note">A partial row shows the known subtotal with ≥; unknown values are never rendered as zero.</p></details></div>';
  }
  // Pricing availability is SEPARATE from source discovery and from attribution: a running pricer may
  // legitimately be updating, and a settled pricer may still have no rate for some calls. An unknown
  // rate is never presented as $0.00, and never as a proven catalog miss.
  function pricingNote(n) {
    var p = n.pricingStatus, t = n.totals;
    if (!p) return '';
    var unpriced = t ? int(t.unpricedCalls) : 0;
    var models = (n.models || []).filter(function(m) { return int(m.unpricedCalls) > 0; })
      .map(function(m) { return m.model == null ? 'unknown model' : String(m.model); }).slice(0, 8);
    // Never claim a CATALOG miss: an unpriced call can also come from an identity conflict or an
    // invalid usage shape, so the label names the calls and leaves the cause explicitly unknown.
    var affected = models.length ? ' Models with unpriced calls: ' + esc(models.join(', ')) + '.' : '';
    var pending = unpriced > 0 ? ' ' + count(unpriced) + ' ' + plural(unpriced, 'call has', 'calls have') + ' no price recorded yet.' : '';
    if (p.repricing) return '<p class="note" data-pricing="updating">Prices are updating — a bounded repricing pass is running.' + pending + affected + '</p>';
    if (!p.available) return '<p class="note" data-pricing="unavailable">Pricing evidence is unavailable: no running ledger worker reported a price version.' + pending + affected + '</p>';
    if (unpriced > 0) return '<p class="note" data-pricing="partial">' + count(unpriced) + ' ' + plural(unpriced, 'call has', 'calls have')
      + ' no pricing evidence (price version ' + esc(p.version) + '). A missing catalog rate is one possible cause; an unrecognized model id or usage shape is another. Known subtotals stay beside each count.'
      + affected + '</p>';
    return '<p class="note" data-pricing="settled">Every recorded call carries pricing evidence (price version ' + esc(p.version) + ').</p>';
  }
  function projectedTab(n, sort, ui, isTasks) {
    var p = n.taskProjection, control = isTasks ? groupingControl(n, ui) : '';
    if (!p) return control + '<p class="empty-state" role="status">Canonical human turns are pending; task grouping is unavailable.</p>';
    if (!p.canonical_available) control += '<p class="warn" role="status">Canonical attribution is pending; showing source prompt tasks.</p>';
    var turns = Array.isArray(p.turns) ? p.turns.filter(function(turn) { return turn.kind === 'human' || turn.kind === 'user_prompt'; }).map(projectionTurn) : [], byKey = Object.create(null);
    turns.forEach(function(t) { byKey[t.key] = t; });
    // `turns` keeps the SERVER's chronological order: that order is what every action, revision and
    // merge control reasons about. Only the rendered presentation is latest-first.
    var firstKey = turns.length ? turns[0].key : null;
    var head = '<tr>' + sortHead('started', 'Started', sort) + sortHead('prompt', isTasks ? 'Task / Prompt' : 'Prompt', sort)
      + sortHead('calls', 'Calls', sort, true) + sortHead('input', 'Input without read hit', sort, true) + sortHead('output', 'Output', sort, true)
      + sortHead('cost', 'Estimate', sort, true) + '<th>Models</th></tr>';
    var accessors = { started: function(r) { return tsOf(r.ts); }, prompt: function(r) { return r.preview || ''; }, calls: function(r) { return r.totals ? r.totals.calls : r.calls; },
      input: function(r) { return r.totals ? int(r.totals.input) + int(r.totals.cache_write_5m) + int(r.totals.cache_write_1h) : r.input + r.cacheWrite; },
      output: function(r) { return r.totals ? r.totals.output : r.output; }, cost: function(r) { return r.totals ? r.totals.cost_micros : r.costMicros; } };
    var body = '';
    if (isTasks) {
      var taskRows = (Array.isArray(p.tasks) ? p.tasks : []).map(function(task) {
        var members = (task.turn_keys || []).map(function(key) { return byKey[key]; }).filter(Boolean);
        // `task.ts` is the task's own START. It is never rewritten to the latest member start: that
        // would silently turn "latest started" into "latest active" and display a start the server
        // never recorded. Members/prompts keep their own starts (rendered latest-first separately).
        return Object.assign({}, task, { members: members, ts: tsOf(task.ts) });
      });
      (sort ? sortRows(taskRows, sort, accessors) : latestFirst(taskRows)).forEach(function(task) {
        var members = task.members;
        if (members.length === 1) { body += projectedRow(members[0], members[0].key === firstKey, ui); return; }
        if (!members.length) return;
        var r = aggregateStatus(task, members), expanded = !!(ui.tasksExpanded || {})[task.task_key];
        body += '<tr data-task="' + esc(task.task_key) + '"><td data-label="Started">' + whenCell(task.ts) + '</td><td data-label="Task">'
          + '<button type="button" class="task-toggle" data-task-toggle="' + esc(task.task_key) + '" aria-expanded="' + expanded + '">'
          + '<span class="prompt-preview">' + esc(previewLabel(task.preview)) + '</span><span class="note">' + count(members.length) + ' prompts'
          + (int(task.nudge_count) ? ' · ' + count(task.nudge_count) + ' nudges' : '') + '</span>'
          + (r.statusLabel ? '<span class="decision">' + esc(r.statusLabel) + '</span>' : '') + '</button></td><td class="num" data-label="Calls">' + callsCell(r)
          + '</td><td class="num" data-label="Input without read hit">' + inputCell(r) + '</td><td class="num" data-label="Output">' + outputCellOf(r)
          + '</td><td class="num" data-label="Cost">' + rowCostCell(r) + '</td><td data-label="Models">' + modelChips(task.models || []) + '</td></tr>';
        // Members render in the SAME latest-first presentation; `turn_keys` (and so every action)
        // keeps its original order.
        if (expanded) latestFirst(members).forEach(function(turn) { body += projectedRow(turn, turn.key === firstKey, ui, true); });
      });
    } else body = (sort ? sortRows(turns, sort, accessors) : latestFirst(turns)).map(function(turn) { return projectedRow(turn, turn.key === firstKey, ui); }).join('');
    var unlinked = Array.isArray(p.unlinked) ? p.unlinked : p.unlinked ? [p.unlinked] : [];
    unlinked.forEach(function(bucket) {
      // An unlinked bucket goes through the SAME metric helpers as a prompt row: its missing buckets,
      // partial subtotals and independent known contributions survive, and every metric cell carries
      // its mobile label instead of collapsing into unlabelled numbers.
      var r = unlinkedRow(bucket);
      body += '<tr class="unlinked"><td colspan="2" data-label="Attribution">Not linked to a human prompt · '
        + esc(reasonLabel(bucket.reason)) + '</td>'
        + '<td class="num" data-label="Calls">' + callsCell(r) + '</td>'
        + '<td class="num" data-label="Input without read hit">' + inputCell(r) + '</td>'
        + '<td class="num" data-label="Output">' + outputCellOf(r) + '</td>'
        + '<td class="num" data-label="Cost">' + rowCostCell(r) + '</td>'
        + '<td data-label="Models">' + modelChips(bucket.models || []) + '</td></tr>';
    });
    if (!body) body = '<tr><td colspan="7" class="empty-state">No canonical human prompts recorded yet.</td></tr>';
    var state = p.complete !== true || p.truncated || int(p.pending_count) || int(p.ambiguous_count)
      ? '<p class="warn" role="status">Task projection incomplete: ' + count(p.pending_count) + ' pending, ' + count(p.ambiguous_count) + ' ambiguous'
        + (p.truncated ? '; truncated' : '') + '.</p>' : '';
    return control + state + accountingSummary(n) + '<div class="table-wrap"><table class="attribution"><thead>' + head + '</thead><tbody>' + body + '</tbody></table></div>';
  }
  function agentNode(node, depth, seen) {
    if (seen.has(node)) return '';
    seen.add(node);
    var meta = [node.agentType, node.description].filter(function(v) { return v != null && String(v) !== ''; }).map(String).join(' · ');
    var spawn = node.spawnPromptId == null ? '' : '<p class="note">Spawned by prompt ' + esc(node.spawnPreview == null ? node.spawnPromptId : node.spawnPreview) + '</p>';
    var measures = '<span class="agent-measures"><span class="note">' + esc(count(node.calls)) + ' calls</span> <span class="note">'
      + esc(outputCell({ output: node.output, outputLowerBound: node.outputLowerBound })) + ' output</span> <span class="note">'
      + costCell({ calls: node.calls, unpricedCalls: node.unpricedCalls, costMicros: node.costMicros }) + '</span></span>';
    return '<div class="agent-node" data-agent="' + esc(node.agentId) + '" data-session="' + esc(node.sessionId) + '" data-depth="' + depth + '" style="padding-left:' + (depth * 14) + 'px">'
      + '<div class="agent-face"><span class="agent-label">' + esc(node.label) + '</span>'
      + '<span class="chip" data-role="' + esc(node.role) + '">' + esc(node.role) + '</span>' + measures + '</div>'
      + (node.unresolvedHierarchy ? '<p class="warn">Unresolved agent hierarchy; a parent cycle or disconnected link was detected.</p>' : '')
      + (meta ? '<p class="note">' + esc(meta) + '</p>' : '') + spawn
      + (node.children.length ? '<div class="agent-children">' + node.children.map(function(c) { return agentNode(c, depth + 1, seen); }).join('') + '</div>' : '')
      + '</div>';
  }
  function agentsTab(n) {
    if (n.agentsTree.length === 0) return '<p class="empty-state">No agents are recorded for this session yet.</p>';
    var seen = new Set();
    return '<div class="agent-tree">' + n.agentsTree.map(function(node) { return agentNode(node, 0, seen); }).join('') + '</div>';
  }
  function modelsTab(n, sort) {
    var rows = sortRows(n.models, sort, {
      model: function(r) { return r.model; }, calls: function(r) { return r.calls; }, input: function(r) { return r.input; },
      output: function(r) { return r.output; }, cacheRead: function(r) { return r.cacheRead; },
      cacheWrite: function(r) { return r.cacheWrite; }, cost: function(r) { return r.costMicros; }, unpriced: function(r) { return r.unpricedCalls; },
    });
    var head = '<tr>' + sortHead('model', 'Model', sort) + sortHead('calls', 'Calls', sort, true) + sortHead('input', 'Input without read hit', sort, true)
      + sortHead('output', 'Output', sort, true) + sortHead('cacheRead', 'Cache read', sort, true) + sortHead('cacheWrite', 'Cache write', sort, true)
      + sortHead('cost', 'Cost', sort, true) + sortHead('unpriced', 'Unpriced', sort, true) + '</tr>';
    var body = rows.map(function(r) {
      return '<tr data-model="' + esc(r.model == null ? '' : r.model) + '"><td data-label="Model">' + esc(r.model == null ? 'unknown model' : r.model) + '</td>'
        + '<td class="num" data-label="Calls">' + esc(count(r.calls)) + '</td>'
        + '<td class="num" data-label="Input without read hit">' + esc(count(r.input + (r.cacheWrite || 0))) + '</td>'
        + '<td class="num" data-label="Output">' + esc(outputCell(r)) + '</td>'
        + '<td class="num" data-label="Cache read">' + esc(count(r.cacheRead)) + '</td>'
        + '<td class="num" data-label="Cache write">' + esc(count(r.cacheWrite)) + '</td>'
        + '<td class="num" data-label="Cost">' + costCell(r) + '</td>'
        + '<td class="num" data-label="Unpriced">' + esc(count(r.unpricedCalls)) + '</td></tr>';
    }).join('');
    if (!body) body = '<tr><td colspan="8" class="empty-state">No model rows are recorded for this session yet.</td></tr>';
    return '<div class="table-wrap"><table class="attribution"><thead>' + head + '</thead><tbody>' + body + '</tbody></table></div>';
  }
  function callsSection(n, ui) {
    var calls = (ui && ui.calls) || [];
    var body = calls.map(function(c) {
      var lowerBound = int(c.output_final) === 0 && int(c.output) > 0;
      return '<tr data-call="' + esc(c.call_key) + '"><td data-label="Time">' + whenCell(c.ts) + '</td>'
        + '<td data-label="Agent">' + esc(c.agent_id == null || c.agent_id === '' ? 'main agent' : c.agent_id) + '</td>'
        + '<td data-label="Model">' + esc(c.model == null || c.model === '' ? 'unknown model' : c.model) + '</td>'
        + '<td class="num" data-label="Input without read hit">' + esc(count(int(c.input) + int(c.cache_write_5m) + int(c.cache_write_1h))) + '</td>'
        + '<td class="num" data-label="Output">' + esc((lowerBound ? '≥ ' : '') + count(int(c.output))) + '</td>'
        + '<td class="num" data-label="Cache read">' + esc(count(int(c.cache_read))) + '</td>'
        + '<td class="num" data-label="Cost">' + costCell({ calls: 1, unpricedCalls: c.cost_micros == null ? 1 : 0, costMicros: c.cost_micros == null ? 0 : int(c.cost_micros) }) + '</td></tr>';
    }).join('');
    if (!body) body = '<tr><td colspan="7" class="empty-state">No calls loaded yet.</td></tr>';
    var more = ui && ui.callsNext ? '<button type="button" class="load-more-calls" data-load-more="1">Load more</button>' : '';
    var loading = ui && ui.callsLoading ? '<p class="note">Loading calls…</p>' : '';
    return '<details class="calls" data-detail-key="calls" data-calls-detail="calls"' + (ui && ui.callsOpen ? ' open' : '') + '><summary data-focus-key="calls">Calls (' + esc(count(calls.length)) + ')</summary>'
      + '<div class="table-wrap"><table class="attribution"><thead><tr><th>Time</th><th>Agent</th><th>Model</th><th class="num">Input without read hit</th>'
      + '<th class="num">Output</th><th class="num">Cache read</th><th class="num">Cost</th></tr></thead><tbody>' + body + '</tbody></table></div>'
      + loading + more + '</details>';
  }

  function render(normalized, tab, sort, ui) {
    ui = ui || {};
    if (!normalized || normalized.unsupported) return '<p class="warn">' + esc(RESTART_NOTICE) + '</p>';
    var active = 'tasks';
    for (var i = 0; i < TABS.length; i++) if (TABS[i][0] === tab) active = tab;
    var tabs = '<div class="tabs" role="tablist">' + TABS.map(function(t) {
      return '<button type="button" class="tab" role="tab" data-tab="' + t[0] + '" aria-selected="' + (t[0] === active) + '">' + esc(t[1]) + '</button>';
    }).join('') + '</div>';
    var notice = normalized.truncated ? '<p class="warn" data-truncated>The ledger rollup is truncated: only the newest rows are shown.</p>' : '';
    var comparison = normalized.reported;
    var reported = comparison
      ? '<p class="note" data-reported>Claude Code reports ' + (comparison.reportedUsd == null ? 'unknown' : moneyHtmlOf(comparison.reportedUsd))
        + (comparison.comparable ? '; ledger estimate ' : '; ledger known subtotal ')
        + (comparison.ledgerUsd == null ? 'unknown' : moneyHtmlOf(comparison.ledgerUsd))
        + (comparison.unpricedCalls ? ' · ' + esc(count(comparison.unpricedCalls)) + ' unpriced calls' : '')
        + (comparison.capped ? ' · displayed rows only' : '')
        + (comparison.gapUsd == null ? ' (gap unavailable)' : ' (gap ' + moneyHtmlOf(comparison.gapUsd) + ')') + '</p>'
      : '';

    var panel = active === 'tasks' ? projectedTab(normalized, sort, ui, true) : active === 'agents' ? agentsTab(normalized) : active === 'models' ? modelsTab(normalized, sort)
      : normalized.taskProjection ? projectedTab(normalized, sort, ui, false) : promptsTab(normalized, sort, ui);
    return chipsOf(normalized) + metricsOf(normalized) + pricingNote(normalized) + reported + notice + tabs + '<div class="tab-panel" role="tabpanel">' + panel + '</div>' + callsSection(normalized, ui);
  }
  function callsUrl(sessionId, cursor, expectedRevision, expectedScope) {
    var query = 'limit=' + CALLS_PAGE;
    if (cursor && cursor.before_ts != null && cursor.before_key != null) {
      query += '&before_ts=' + encodeURIComponent(cursor.before_ts) + '&before_key=' + encodeURIComponent(cursor.before_key);
      if (Number.isSafeInteger(expectedRevision)) query += '&expected_revision=' + encodeURIComponent(expectedRevision);
      if (/^[a-f0-9]{64}$/.test(expectedScope || '')) query += '&expected_scope=' + encodeURIComponent(expectedScope);
    }
    return '/api/sessions/' + encodeURIComponent(sessionId) + '/usage/calls?' + query;
  }
  async function jsonBody(response) {
    try { return await response.json(); }
    catch (e) { return null; /* expected: an error reply with no JSON body; the page still shows its failure state */ }
  }
  function failureHtml(f) {
    var message = f.kind === 'ledger'
      ? 'Usage ledger not ready yet' + (f.reason ? ' (' + esc(f.reason) + ')' : '')
      : 'Could not load usage: HTTP ' + esc(f.status) + (f.code ? ' — ' + esc(f.code) : '') + (f.errorCode ? ' (' + esc(f.errorCode) + ')' : '');
    return '<p class="bad">' + message + '</p><button type="button" data-retry="retry">Retry</button>';
  }

  function createController(o) {
    o = o || {};
    var fetcher = o.fetcher, el = o.el, onData = o.onData || function() {};
    var doc = o.visibility || el.ownerDocument || (typeof document !== 'undefined' ? document : null);
    var clock = o.scheduler || {
      setTimeout: function(callback, delay) { return globalThis.setTimeout(callback, delay); },
      clearTimeout: function(handle) { return globalThis.clearTimeout(handle); },
    };
    var storage = o.storage || null, modes = Object.create(null), pendingRequests = new Set();
    var generation = 0, callsRev = 0, session = '', current = null, tab = 'tasks', sort = null, failure = null;
    var disposed = false, flight = null, timer = null, statusFlight = null, mutationFlight = null;
    var view = freshView();
    function freshView() { return { expanded: Object.create(null), tasksExpanded: Object.create(null), promptDetails: Object.create(null),
      mutationErrors: Object.create(null), calls: [], callsSeen: Object.create(null), callsNext: null, callsLoading: false, callsInitialized: false, callsRevision: null, callsScope: null, callsOpen: false, grouping: 'heuristics', notice: '' }; }
    function visible() { return typeof o.isVisible === 'function' ? o.isVisible() : !doc || doc.hidden !== true; }
    function alive(mine, selected) { return !disposed && mine === generation && selected === session; }
    function request(url, options) {
      var abort = typeof AbortController !== 'undefined' ? new AbortController() : null;
      if (abort) pendingRequests.add(abort);
      // Keep the controller registered until response JSON settles: abort during JSON
      // decoding is as important as aborting the initial fetch.
      var promise = Promise.resolve().then(function() { return fetcher(url, Object.assign({}, options || {}, abort ? { signal: abort.signal } : {})); });
      return { promise: promise, done: function() { if (abort) pendingRequests.delete(abort); } };
    }
    function cancel() {
      pendingRequests.forEach(function(abort) { abort.abort(); }); pendingRequests.clear();
      if (timer != null) clock.clearTimeout(timer);
      timer = null; flight = null; statusFlight = null; mutationFlight = null;
    }
    function schedule() {
      if (timer != null) clock.clearTimeout(timer);
      timer = null;
      if (disposed || !session || !visible()) return;
      timer = clock.setTimeout(function() { timer = null; load(session); }, 5000);
      if (timer && typeof timer.unref === 'function') timer.unref();
    }
    function on(selector, handler) {
      var nodes = el.querySelectorAll ? el.querySelectorAll(selector) : [];
      Array.prototype.forEach.call(nodes, function(node) {
        if (node && typeof node.addEventListener === 'function') node.addEventListener('click', function(event) { handler(node, event); });
      });
    }
    function bind() {
      on('[data-tab]', function(node) { tab = node.dataset.tab || 'tasks'; sort = null; paint(); });
      on('[data-sort]', function(node) {
        var key = node.dataset.sort;
        if (!key) return;
        sort = sort && sort.key === key ? { key: key, dir: sort.dir === 'asc' ? 'desc' : 'asc' } : { key: key, dir: 'desc' };
        paint();
      });
      on('[data-task-toggle]', function(node) { var key = node.dataset.taskToggle; view.tasksExpanded[key] = !view.tasksExpanded[key]; paint(); });
      on('[data-prompt-toggle]', function(node) {
        var key = node.dataset.promptToggle;
        if (!key) return;
        view.expanded[key] = !view.expanded[key];
        paint();
        if (view.expanded[key]) loadPrompt(key);
      });
      on('[data-turn-action]', function(node) { if (!node.disabled) mutate(node.dataset.turnKey, node.dataset.turnAction); });
      on('[data-grouping]', function(node) { if (!node.disabled) setGrouping(node.dataset.grouping); });
      on('[data-grouping-status]', function() { refreshStatus(); });
      on('[data-load-more]', function() { loadCalls(view.callsNext); });
      on('[data-retry]', function() { load(session); });
      var callDetails = el.querySelectorAll ? el.querySelectorAll('[data-calls-detail]') : [];
      Array.prototype.forEach.call(callDetails, function(node) {
        node.addEventListener('toggle', function() {
          view.callsOpen = node.open;
          if (node.open && !view.callsInitialized && !view.callsLoading) loadCalls(null);
        });
      });
      var menus = el.querySelectorAll ? el.querySelectorAll('.row-actions') : [];
      Array.prototype.forEach.call(menus, function(menu) {
        menu.addEventListener('keydown', function(event) {
          if (event.key === 'Escape') { menu.open = false; var summary = menu.querySelector('summary'); if (summary) summary.focus(); }
        });
      });
    }
    function paint() {
      if (disposed) return;
      var opened = Object.create(null), activeDoc = el.ownerDocument, active = activeDoc && activeDoc.activeElement;
      var focusAttrs = null, top = el.scrollTop, left = el.scrollLeft;
      var win = activeDoc && activeDoc.defaultView, pageX = win && win.scrollX, pageY = win && win.scrollY;
      if (el.querySelectorAll) Array.prototype.forEach.call(el.querySelectorAll('details[data-detail-key]'), function(node) { opened[node.getAttribute('data-detail-key')] = node.open; });
      if (active && el.contains && el.contains(active) && active.attributes) {
        focusAttrs = Array.prototype.filter.call(active.attributes, function(attr) { return attr.name.indexOf('data-') === 0; })
          .map(function(attr) { return [attr.name, attr.value]; });
      }
      var error = failure ? failureHtml(failure) : '';
      if (current) el.innerHTML = (error ? '<div class="stale-notice" role="status">Showing last good data. ' + error + '</div>' : '')
        + (view.notice ? '<p class="warn" role="status">' + esc(view.notice) + '</p>' : '') + render(current, tab, sort, view);
      else if (failure) el.innerHTML = error;
      else return;
      el.setAttribute('aria-busy', 'false');
      if (el.querySelectorAll) {
        Array.prototype.forEach.call(el.querySelectorAll('details[data-detail-key]'), function(node) {
          var key = node.getAttribute('data-detail-key'); if (Object.prototype.hasOwnProperty.call(opened, key)) node.open = opened[key];
        });
        if (focusAttrs && focusAttrs.length) Array.prototype.some.call(el.querySelectorAll('button, summary, a'), function(node) {
          if (!focusAttrs.every(function(pair) { return node.getAttribute(pair[0]) === pair[1]; })) return false;
          if (node.focus) node.focus({ preventScroll: true }); return true;
        });
      }
      el.scrollTop = top; el.scrollLeft = left;
      if (win && win.scrollTo && (win.scrollX !== pageX || win.scrollY !== pageY)) win.scrollTo(pageX, pageY);
      bind();
    }
    function turnFor(key) {
      var projection = current && current.taskProjection;
      return projection && Array.isArray(projection.turns) ? projection.turns.find(function(turn) { return String(turn.turn_key) === key; }) : null;
    }
    function revision() { return current && current.taskProjection ? current.taskProjection.revision : null; }
    async function loadPrompt(key) {
      var turn = turnFor(key);
      if (!turn) return;
      var mine = generation, selected = session, rev = revision();
      var cacheKey = JSON.stringify([turn.provider_session_id, turn.prompt_id, turn.turn_key, rev]);
      var cached = view.promptDetails[key];
      if (cached && cached.cacheKey === cacheKey && !cached.error) return;
      var query = turn.prompt_id != null && turn.provider_session_id
        ? 'provider_session_id=' + encodeURIComponent(turn.provider_session_id) + '&prompt_id=' + encodeURIComponent(turn.prompt_id)
        : 'turn_key=' + encodeURIComponent(turn.turn_key);
      var req = request('/api/sessions/' + encodeURIComponent(selected) + '/usage/prompt?' + query);
      view.promptDetails[key] = { cacheKey: cacheKey, text: 'Loading prompt…' };
      try {
        var response = await req.promise, body = await jsonBody(response);
        if (!alive(mine, selected) || revision() !== rev) return;
        view.promptDetails[key] = response.ok && body && typeof body.text === 'string'
          ? { cacheKey: cacheKey, text: body.text, text_truncated: body.text_truncated, identity_basis: body.identity_basis }
          : { cacheKey: cacheKey, error: 'Full prompt unavailable.' };
      } catch (e) { if (alive(mine, selected)) view.promptDetails[key] = { cacheKey: cacheKey, error: 'Could not load full prompt.' }; }
      finally { req.done(); }
      if (alive(mine, selected)) paint();
    }
    function loadCalls(cursor) {
      if (view.callsLoading || disposed || !session) return Promise.resolve();
      var mine = generation, selected = session, callVersion = ++callsRev;
      view.callsLoading = true; paint();
      var req = request(callsUrl(selected, cursor, view.callsRevision, view.callsScope));
      return (async function() {
        try {
          var response = await req.promise;
          if (!alive(mine, selected) || callVersion !== callsRev) return;
          if (response.status === 409) {
            if (!cursor) { view.notice = 'Usage changed while loading calls. Refresh to retry.'; return; }
            view.notice = 'Usage changed while paging. Reloaded the current call list.';
            view.calls = []; view.callsSeen = Object.create(null); view.callsNext = null; view.callsInitialized = false; view.callsRevision = null; view.callsScope = null;
            view.callsLoading = false;
            await load(selected);
            return;
          }
          var page = await jsonBody(response);
          if (!alive(mine, selected) || callVersion !== callsRev) return;
          if (response.ok) {
            var pageRevision = Number.isSafeInteger(page && page.revision) ? page.revision : null;
            var pageScope = /^[a-f0-9]{64}$/.test(page && page.scope_fingerprint || '') ? page.scope_fingerprint : null;
            if (view.callsRevision != null && pageRevision != null && view.callsRevision !== pageRevision
              || view.callsScope != null && view.callsScope !== pageScope) {
              view.calls = []; view.callsSeen = Object.create(null); view.callsNext = null; view.callsInitialized = false;
              view.notice = 'Usage changed. Reset the call cursor to the latest revision.';
              if (cursor) {
                view.callsRevision = null; view.callsScope = null; view.callsLoading = false;
                await loadCalls(null); return;
              }
            }
            if (!cursor || view.callsRevision == null) view.callsRevision = pageRevision;
            if (!cursor || view.callsScope == null) view.callsScope = pageScope;
            (page && Array.isArray(page.calls) ? page.calls : []).forEach(function(call) {
              var key = call && call.call_key != null ? String(call.call_key) : null;
              if (key == null) return;
              if (Object.prototype.hasOwnProperty.call(view.callsSeen, key)) view.calls[view.callsSeen[key]] = call;
              else { view.callsSeen[key] = view.calls.length; view.calls.push(call); }
            });
            if (cursor || !view.callsInitialized) view.callsNext = page && page.next && page.next.before_key != null ? page.next : null;
            view.callsInitialized = true;
          }
        } catch (e) { /* expected: retain loaded calls and cursor for retry */ }
        finally { req.done(); if (alive(mine, selected) && callVersion === callsRev) { view.callsLoading = false; paint(); } }
      })();
    }
    function load(id) {
      id = id == null ? '' : String(id);
      if (disposed) return Promise.resolve();
      if (id === session && flight) return flight;
      var changed = id !== session;
      if (changed) {
        generation += 1; callsRev += 1; cancel(); session = id;
        current = null; failure = null; tab = 'tasks'; sort = null; view = freshView();
        var remembered = modes[id];
        try { if (!remembered && storage) remembered = storage.getItem('ctm-usage-grouping:' + id); }
        catch (e) { /* expected: storage may be disabled */ }
        view.grouping = remembered === 'jev' ? 'jev' : 'heuristics';
      }
      if (!id) { el.setAttribute('aria-busy', 'false'); el.textContent = 'No sessions available.'; return Promise.resolve(); }
      var mine = generation, selected = session;
      el.setAttribute('aria-busy', 'true');
      var req = request('/api/sessions/' + encodeURIComponent(id) + '/usage?grouping=' + encodeURIComponent(view.grouping));
      var job = (async function() {
        try {
          var response = await req.promise, body = await jsonBody(response);
          if (!alive(mine, selected)) return;
          if (!response.ok) {
            failure = response.status === 503 && body && body.code === 'usage_ledger_unavailable'
              ? { kind: 'ledger', reason: body.reason == null ? '' : String(body.reason) }
              : { kind: 'http', status: response.status, code: body && body.code, errorCode: body && body.error_code };
            paint(); return;
          }
          var previousRevision = revision();
          failure = null; current = normalizeUsagePayload(body);
          if (current.taskGrouping) view.groupingStatus = current.taskGrouping;
          if (previousRevision !== revision()) view.promptDetails = Object.create(null);
          onData(current); paint();
          Object.keys(view.expanded).forEach(function(key) { if (view.expanded[key]) loadPrompt(key); });
          if (view.callsOpen) loadCalls(null);
        } catch (e) { if (alive(mine, selected)) { failure = { kind: 'http', status: 0 }; paint(); } }
        finally { req.done(); if (alive(mine, selected)) { if (flight === job) flight = null; schedule(); } }
      })();
      flight = job;
      return job;
    }
    function setGrouping(mode) {
      if (['heuristics', 'jev'].indexOf(mode) < 0 || disposed || mode === view.grouping) return Promise.resolve();
      // A mode change invalidates all outstanding reads without clearing the reading state.
      generation += 1; callsRev += 1; cancel(); view.callsLoading = false; view.promptDetails = Object.create(null);
      view.grouping = mode; modes[session] = mode;
      try { if (storage) storage.setItem('ctm-usage-grouping:' + session, mode); }
      catch (e) { /* expected: storage may be disabled */ }
      return load(session);
    }
    function refreshStatus() {
      if (statusFlight || disposed) return statusFlight || Promise.resolve();
      var mine = generation, selected = session, req = request('/api/usage/task-grouping/status');
      var job = (async function() {
        try {
          var response = await req.promise, body = await jsonBody(response);
          if (alive(mine, selected)) view.groupingStatus = response.ok && body ? (body.task_grouping || body)
            : { status: 'upstream-error', configured: null };
        } catch (e) { if (alive(mine, selected)) view.groupingStatus = { status: 'upstream-error', configured: null }; }
        finally { req.done(); if (alive(mine, selected)) { statusFlight = null; paint(); } }
      })();
      statusFlight = job; return job;
    }
    function mutate(key, action) {
      if (mutationFlight || !turnFor(key) || disposed || ['split', 'merge_prev'].indexOf(action) < 0) return Promise.resolve();
      var mine = generation, selected = session;
      var req = request('/api/sessions/' + encodeURIComponent(selected) + '/usage/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ turn_key: key, action: action, grouping: view.grouping, expected_revision: revision() }) });
      var job = (async function() {
        try {
          var response = await req.promise;
          if (!alive(mine, selected)) return;
          if (response.status === 409) view.notice = 'Tasks changed elsewhere. Reloaded the current grouping; please try again.';
          else if (!response.ok) { view.mutationErrors[key] = 'Could not update task grouping. Please retry.'; paint(); return; }
          else { delete view.mutationErrors[key]; view.notice = ''; }
          // Never guess membership optimistically. Refetch the server's current revision.
          if (flight) await flight;
          if (alive(mine, selected)) await load(selected);
        } catch (e) { if (alive(mine, selected)) { view.mutationErrors[key] = 'Could not update task grouping. Please retry.'; paint(); } }
        finally { req.done(); if (alive(mine, selected)) mutationFlight = null; }
      })();
      mutationFlight = job; return job;
    }
    function visibilityChanged() {
      if (!visible()) { if (timer != null) clock.clearTimeout(timer); timer = null; }
      else if (session && !disposed) load(session);
    }
    if (doc && doc.addEventListener) doc.addEventListener('visibilitychange', visibilityChanged);
    function dispose() {
      if (disposed) return;
      disposed = true; generation += 1; callsRev += 1; cancel();
      if (doc && doc.removeEventListener) doc.removeEventListener('visibilitychange', visibilityChanged);
      if (el.replaceChildren) el.replaceChildren();
    }
    return { load: load, loadCalls: loadCalls, loadPrompt: loadPrompt, mutate: mutate, refreshStatus: refreshStatus, setGrouping: setGrouping, dispose: dispose,
      get session() { return session; }, get tab() { return tab; }, get sort() { return sort; }, get current() { return current; } };
  }
  function browserStorage() {
    try { return typeof window !== 'undefined' ? window.sessionStorage : null; }
    catch (e) { return null; /* expected: browser policy can deny even the storage getter */ }
  }

  async function boot(doc) {
    var select = doc.getElementById('session'), el = doc.getElementById('usage'), refresh = doc.getElementById('refresh'),
      title = doc.getElementById('session-title'), sessionName = doc.getElementById('session-name');
    var requested = '';
    try { requested = new URLSearchParams(window.location.search).get('session_id') || ''; }
    catch (e) { requested = ''; /* expected: a document with no navigable location has no requested session */ }
    var controller = createController({ fetcher: typeof window !== 'undefined' ? window.fetch.bind(window) : null, el: el, visibility: doc, storage: browserStorage() });
    var reporting = typeof window !== 'undefined' && window.CTMUsageReporting && typeof window.CTMUsageReporting.boot === 'function' ? window.CTMUsageReporting.boot(doc) : null;
    // Fixed context: the page has no owner/price-view/scope/agent controls any more.
    function reportingContext() { return { sessionId: select && select.value ? select.value : '', owner: 'ctm', priceView: 'latest_recorded', scope: 'session', agentRunId: '', grouping: 'heuristics' }; }
    function addSession(s) {
      if (!select) return;
      var option = doc.createElement('option');
      option.value = (s && (s.id != null ? s.id : s.session_id)) || '';
      option.textContent = (s && (s.title || s.name)) || ('Session ' + String(option.value).slice(0, 8));
      select.appendChild(option);
    }
    function selectSession(id) {
      var option = select && select.options ? select.options[select.selectedIndex] : null;
      var name = (option && option.textContent) || 'Session';
      if (title) title.textContent = 'Session usage';
      if (sessionName) sessionName.textContent = name;
      doc.title = name + ' usage · CTM';
      try {
        var query = new URLSearchParams(window.location.search);
        query.set('session_id', id);
        window.history.replaceState(null, '', window.location.pathname + '?' + query.toString());
      } catch (e) { /* expected: history rewriting is unavailable in a non-navigable document */ }
    }
    async function land(id) {
      if (!id) { el.textContent = 'No sessions available.'; return; }
      if (select) select.value = id;
      selectSession(id);
      await controller.load(id);
      if (reporting) await reporting.load(reportingContext());
    }
    var response = null;
    try { response = await fetch('/api/sessions/standup'); }
    catch (e) { response = null; /* expected: the standup list is best effort; a requested session still loads */ }
    if (response && response.ok) {
      var payload = await jsonBody(response);
      var sessions = Array.isArray(payload) ? payload : (payload && payload.sessions) || [];
      sessions.forEach(addSession);
      if (requested && select && !Array.prototype.some.call(select.options, function(option) { return option.value === requested; })) {
        addSession({ id: requested, title: 'Requested session' });
      }
      await land(requested || (select ? select.value : ''));
    } else if (requested) {
      addSession({ id: requested, title: 'Requested session' });
      await land(requested);
    } else {
      el.innerHTML = '<p class="bad">Could not load sessions.</p>';
      el.setAttribute('aria-busy', 'false');
    }
    if (select && select.addEventListener) select.addEventListener('change', function() { selectSession(select.value); controller.load(select.value); if (reporting) reporting.load(reportingContext()); });
    if (refresh && refresh.addEventListener) refresh.addEventListener('click', function() { controller.load(select ? select.value : ''); if (reporting) reporting.load(reportingContext()); });
    if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('pagehide', function() { controller.dispose(); }, { once: true });
    return controller;
  }

  return { normalizeUsagePayload: normalizeUsagePayload, render: render, createController: createController, boot: boot,
    callsUrl: callsUrl, microsToDecimal: microsToDecimal, reasonLabel: reasonLabel };
});
