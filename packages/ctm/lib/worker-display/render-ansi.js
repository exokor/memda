'use strict';
/**
 * WorkerEntry[] -> ANSI text in Codex's exec-cell grammar (reference: codex-rs/tui/src/exec_cell/render.rs). Pure string layer: only the seven SGR
 * sequences in SGR are ever emitted (no OSC, no cursor movement). Provider strings are already
 * cleanText'd by the normalizer; they are stripped of control bytes again here defensively.
 */

const SGR = { reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m', red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m', cyan: '\x1b[36m' };
const TOOL_OUTPUT_HEAD = 5;
const TOOL_OUTPUT_TAIL = 5;
const OUTPUT_LINE_COLS = 160;
const DIFF_MAX_LINES = 12;
const HEADER_COLS = 150;

const { reset: Z, bold: B, dim: D, red: R, green: G, yellow: Y, cyan: C } = SGR;
const FIRST = `${D}  └ ${Z}`;
const REST = '    ';
const GUTTER = `${D}│ ${Z}`;

const head = (failed, label) => (failed ? `${R}•${Z} ${B}${label}${Z}` : `${B}• ${label}${Z}`);
const safe = (v) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
const flat = (v) => safe(v).replace(/[\n\t]+/g, ' ');
function cut(text, cols) {
  const s = safe(text);
  if (s.length <= cols) return s;
  const chars = Array.from(s);
  return chars.length <= cols ? s : `${chars.slice(0, cols).join('')}…`;
}
const basename = (p) => { const s = flat(p).replace(/\/+$/, ''); return s.slice(s.lastIndexOf('/') + 1) || s; };
function tokens(n) {
  if (n < 1000) return String(n);
  return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
}
function duration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

function createRenderState(init) {
  return { group: null, cwd: safe(init && init.cwd), toolsDone: 0 };
}

function relPath(state, p) {
  const s = flat(p);
  const cwd = state.cwd.replace(/\/+$/, '');
  return cwd && s.startsWith(`${cwd}/`) ? s.slice(cwd.length + 1) : s;
}
/** Search/list/LS paths: as given when relative, else relative to cwd when under it, else basename. */
function shortPath(state, p) {
  const s = flat(p);
  if (!s.startsWith('/')) return s;
  if (s === state.cwd.replace(/\/+$/, '')) return '.';
  const rel = relPath(state, s);
  return rel !== s ? rel : basename(s);
}

function outputLines(output, exitCode) {
  const lines = safe(output).replace(/\r/g, '').split('\n').map((l) => l.replace(/\s+$/, ''));
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  // The normalizer keeps Claude's "Exit code N" banner; the header already says (exit N).
  if (isNum(exitCode) && lines[0] === `Exit code ${exitCode}`) lines.shift();
  return lines;
}

function renderEntries(state, entries) {
  const lines = [];
  // A `running` entry whose completion is in this same batch is redundant: skip its `• Running` line.
  const completedIds = new Set();
  for (const e of Array.isArray(entries) ? entries : []) if (e && e.kind === 'tool' && e.tool && e.tool.status !== 'running') completedIds.add(e.id);
  let merge = null; // last exploration line, still open for `Read a, b, c` merging within this call

  const emit = (parentId, text) => { lines.push(parentId ? `${GUTTER}${text}` : text); merge = null; };
  const closeGroup = () => { state.group = null; };
  const dimLine = (parentId, prefix, text) => emit(parentId, `${D}${prefix}${cut(text, OUTPUT_LINE_COLS)}${Z}`);
  const failSuffix = (t) => (isNum(t.exitCode) ? `${R} (exit ${t.exitCode})${Z}` : `${R} (failed)${Z}`);
  const firstOutputLine = (t) => outputLines(t.output, t.exitCode)[0];

  function assistant(parentId, text) {
    const body = safe(text).replace(/\s+$/, '');
    if (!body) return;
    closeGroup();
    body.split('\n').forEach((line, i) => emit(parentId, i === 0 ? `${B}•${Z} ${line}` : (line ? `  ${line}` : '')));
  }

  function openGroup(kind, parentId, header) {
    if (!state.group || state.group.kind !== kind || state.group.parentId !== parentId) {
      state.group = { kind, parentId, rows: 0 };
      emit(parentId, `${B}• ${header}${Z}`);
    }
    return state.group;
  }
  const rowPrefix = (g) => { g.rows += 1; return g.rows === 1 ? FIRST : REST; };

  function exploreRow(t, seg) {
    // Shell segments are already short; provider tools carry raw paths.
    const raw = !t.segments;
    if (seg.action === 'read') return { verb: 'Read', text: basename(seg.target), read: true };
    if (seg.action === 'list') {
      const sp = raw && seg.searchPath ? ` ${D}in${Z} ${shortPath(state, seg.searchPath)}` : '';
      return { verb: 'List', text: `${raw ? (seg.searchPath ? flat(seg.target) : shortPath(state, seg.target)) : flat(seg.target)}${sp}` };
    }
    const where = seg.searchPath === undefined || seg.searchPath === '' ? '' : ` ${D}in${Z} ${raw ? shortPath(state, seg.searchPath) : flat(seg.searchPath)}`;
    return { verb: 'Search', text: `${flat(seg.target)}${where}` };
  }

  function exploration(parentId, t) {
    if (state.group && state.group.parentId !== parentId) closeGroup();
    const g = openGroup('explore', parentId, 'Explored');
    const segs = t.segments && t.segments.length ? t.segments : [{ action: t.action, target: t.target, searchPath: t.searchPath }];
    const failed = t.status === 'failed';
    segs.forEach((seg, i) => {
      const last = i === segs.length - 1;
      const row = exploreRow(t, seg);
      const mergeable = row.read && !failed && !t.noMatches && segs.length === 1;
      if (mergeable && merge && merge.parentId === parentId && merge.group === g) {
        if (!merge.names.includes(row.text)) merge.names.push(row.text);
        const idx = merge.idx;
        lines[idx] = `${parentId ? GUTTER : ''}${merge.prefix}${C}Read${Z} ${merge.names.join(', ')}`;
        return;
      }
      const prefix = rowPrefix(g);
      let suffix = '';
      if (last && t.noMatches) suffix = `${D} (no matches)${Z}`;
      else if (last && failed) suffix = failSuffix(t);
      emit(parentId, `${prefix}${C}${row.verb}${Z} ${row.text}${suffix}`);
      if (mergeable) merge = { idx: lines.length - 1, parentId, group: g, prefix, names: [row.text] };
      if (last && failed && !t.noMatches) {
        const first = firstOutputLine(t);
        if (first) emit(parentId, `${REST}${D}${cut(first, OUTPUT_LINE_COLS)}${Z}`);
      }
    });
  }

  function outputBlock(parentId, rows) {
    if (!rows.length) return;
    rows.forEach((row, i) => emit(parentId, `${i === 0 ? FIRST : REST}${row}`));
  }

  function command(parentId, t) {
    const failed = t.status === 'failed';
    emit(parentId, `${head(failed, 'Ran')} ${cut(flat(t.target), HEADER_COLS)}${failed ? failSuffix(t) : ''}`);
    const all = outputLines(t.output, t.exitCode);
    const row = (l, i) => dimLine(parentId, i === 0 ? '  └ ' : '    ', l);
    if (all.length <= TOOL_OUTPUT_HEAD + TOOL_OUTPUT_TAIL) { all.forEach(row); return; }
    all.slice(0, TOOL_OUTPUT_HEAD).forEach(row);
    emit(parentId, `${D}    … +${all.length - TOOL_OUTPUT_HEAD - TOOL_OUTPUT_TAIL} lines${Z}`);
    all.slice(all.length - TOOL_OUTPUT_TAIL).forEach((l) => row(l, 1));
  }

  function headerWithFailure(parentId, t, ok, tail) {
    const failed = t.status === 'failed';
    emit(parentId, `${head(failed, ok)}${tail}`);
    if (failed) {
      const first = firstOutputLine(t);
      if (first) dimLine(parentId, '  └ ', first);
    }
  }

  function edit(parentId, t) {
    const failed = t.status === 'failed';
    const known = isNum(t.added) || isNum(t.removed);
    const path = relPath(state, t.target);
    let verb = 'Edited';
    let counts = known ? ` ${G}+${t.added || 0}${Z} ${R}−${t.removed || 0}${Z}` : '';
    if (t.created) { verb = 'Added'; counts = isNum(t.added) ? ` ${G}+${t.added}${Z}` : ''; }
    else if (t.deleted) { verb = 'Deleted'; counts = ''; }
    headerWithFailure(parentId, t, verb, ` ${path}${counts}`);
    if (failed) return;
    const rows = (Array.isArray(t.diff) ? t.diff : []).slice(0, DIFF_MAX_LINES).map((l) => {
      const line = cut(l, OUTPUT_LINE_COLS);
      if (line[0] === '+') return `${G}${line}${Z}`;
      if (line[0] === '-') return `${R}${line}${Z}`;
      return `${D}${line}${Z}`;
    });
    outputBlock(parentId, rows);
  }

  function todo(parentId, t) {
    if (Array.isArray(t.todos)) closeGroup(); // a TodoWrite / todo_list snapshot is a fresh plan
    const g = openGroup('plan', parentId, 'Updated Plan');
    const row = (text) => emit(parentId, `${rowPrefix(g)}${text}`);
    if (Array.isArray(t.todos)) {
      for (const item of t.todos) row(item.done ? `${D}☑ ${flat(item.text)}${Z}` : `☐ ${flat(item.text)}`);
    } else if (t.name === 'TaskUpdate' && safe(t.output) === 'completed') {
      row(`${D}☑ ${flat(t.target)}${Z}`);
    } else if (t.name === 'TaskUpdate' && t.output) {
      row(`☐ ${flat(t.target)} (${flat(t.output)})`);
    } else {
      row(`☐ ${flat(t.target)}`);
    }
  }

  function agent(parentId, e) {
    const t = e.tool;
    if (t.status === 'running') { emit(parentId, `${head(false, 'Agent')} ${flat(t.target)}`); return; }
    const u = e.usage || {};
    const parts = [];
    if (isNum(u.tools)) parts.push(`${u.tools} tool ${u.tools === 1 ? 'use' : 'uses'}`);
    if (isNum(u.tokens)) parts.push(`${tokens(u.tokens)} tokens`);
    if (isNum(u.durationMs)) parts.push(duration(u.durationMs));
    emit(parentId, `${head(t.status === 'failed', 'Agent')} ${flat(t.target)}${parts.length ? `${D} · ${parts.join(' · ')}${Z}` : ''}`);
    const first = outputLines(t.output)[0];
    if (first) emit(parentId, `${D}  └ ${cut(first, OUTPUT_LINE_COLS)}${Z}`);
  }

  function tool(e) {
    const t = e.tool || {};
    const parentId = e.parentId || '';
    if (state.group && state.group.parentId !== parentId) closeGroup();
    const exploring = t.action === 'read' || t.action === 'list' || t.action === 'search';
    if (t.status === 'running') {
      if (t.action === 'agent') { closeGroup(); agent(parentId, e); }
      else if (t.action === 'command') { if (completedIds.has(e.id)) return; closeGroup(); emit(parentId, `${D}• Running ${cut(flat(t.target), HEADER_COLS)}${Z}`); }
      return;
    }
    state.toolsDone += 1;
    if (exploring) { exploration(parentId, t); return; }
    if (t.action !== 'todo') closeGroup();
    switch (t.action) {
      case 'command': command(parentId, t); break;
      case 'edit': edit(parentId, t); break;
      case 'mcp': headerWithFailure(parentId, t, 'Called', ` ${flat(t.target)}`); break;
      case 'web': headerWithFailure(parentId, t, /^https?:\/\//i.test(flat(t.target)) ? 'Searched page' : 'Searched for', ` ${flat(t.target)}`); break;
      case 'todo': todo(parentId, t); break;
      case 'agent': agent(parentId, e); break;
      default: headerWithFailure(parentId, t, 'Called', ` ${flat(t.name)}${t.target ? `(${flat(t.target)})` : ''}`); break;
    }
  }

  function finished(e) {
    const parentId = e.parentId || '';
    if (e.text) assistant(parentId, e.text);
    closeGroup();
    const u = e.usage || {};
    if (u.isError) {
      emit(parentId, `${R}─ Worker failed${u.subtype ? `: ${flat(u.subtype)}` : ''}${Z}`);
    } else {
      const parts = [`${state.toolsDone} tools`];
      if (isNum(u.numTurns)) parts.push(`${u.numTurns} turns`);
      if (isNum(u.costUsd)) parts.push(`$${u.costUsd.toFixed(2)}`);
      if (isNum(u.inputTokens) || isNum(u.outputTokens)) parts.push(`${tokens(u.inputTokens || 0)} in / ${tokens(u.outputTokens || 0)} out`);
      emit(parentId, `${D}─ Worked${isNum(u.durationMs) ? ` for ${duration(u.durationMs)}` : ''} · ${parts.join(' · ')}${Z}`);
    }
    state.toolsDone = 0;
  }

  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || typeof e !== 'object') continue;
    const parentId = e.parentId || '';
    switch (e.kind) {
      case 'session': {
        closeGroup();
        if (e.cwd) state.cwd = safe(e.cwd);
        const parts = [flat(e.model) || 'codex', basename(state.cwd), flat(e.sessionId).slice(0, 8)].filter(Boolean);
        emit('', `${D}worker · ${parts.join(' · ')}${Z}`);
        break;
      }
      case 'assistant_text': assistant(parentId, e.text); break;
      case 'tool': tool(e); break;
      case 'retry': {
        closeGroup();
        const r = e.retry || {};
        let head = 'retry';
        if (isNum(r.attempt)) head += ` ${r.attempt}${isNum(r.max) ? `/${r.max}` : ''}`;
        const rest = [r.status ? flat(r.status) : '', e.text ? flat(e.text) : ''].filter(Boolean);
        emit(parentId, `${Y}↻ ${[head, ...rest].join(' · ')}${Z}`);
        break;
      }
      case 'error': closeGroup(); emit(parentId, `${R}✗ ${flat(e.text)}${Z}`); break;
      case 'notice': closeGroup(); emit(parentId, `${D}⚠ ${flat(e.text)}${Z}`); break;
      case 'finished': finished(e); break;
      default: break;
    }
  }
  return lines.join('\n');
}

module.exports = { SGR, createRenderState, renderEntries };
