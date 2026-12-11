'use strict';
// The New Session
// folder picker's per-machine sources. With a box M selected every candidate comes from M — M's own
// recent sessions (GET /api/recent-sessions?…&machine=M&owner=self), the hub's mirrors of M, and the
// active tab only when it runs on M — and the default folder is decided once the box reads are
// judged: the same-repo checkout first, else M's last-used folder. With M === '' (This Mac)
// the sources are the picker's own, byte for byte.
//
// Classic script, loaded by public/index.html on the same line as js/core/recent-machine-source.js
// (whose recentRequestUrl spells the box request). The picker in index.html (nsPickerSources/
// nsPickerCandidatePaths) and the prefill in js/core/session-commands.js (nsMachineFoldersReset/
// nsMachineDefaultFolder) call these globals, all of them at call time.

// The selected box's recency read. One object, reset per machine change; `seq` is the
// request identity — only the request that is still current may publish.
const nsMachineFolders = { machine: '', state: 'idle', rows: [], seq: 0 };

// The hub's mirrors of the current box, as meta objects machineRecentFolders consumes.
function nsMachineMirrorMetas() {
  const metas = [];
  const machine = String(nsMachineFolders.machine || '');
  if (!machine || typeof state === 'undefined' || !state || !state.sessions) return metas;
  for (const [, s] of state.sessions) {
    const meta = s && s.meta;
    if (!meta || String(meta.machine || '') !== machine) continue;
    metas.push(meta);
  }
  return metas;
}

// The newest non-worktree folder, else the newest folder of any kind. A
// failed or still-loading read yields [] — that case is skipped, never guessed.
function nsMachineFoldersForDefault() {
  if (nsMachineFolders.state !== 'ok') return [];
  return machineRecentFolders(nsMachineFolders.rows, nsMachineMirrorMetas());
}

// The box reads are judged by the same three-state prefill judge as this Mac's projects list, so a
// late recency answer re-runs it instead of leaving the "Checking project lists…" copy on screen.
function nsMachineRefreshPicker() {
  if (typeof _nsPathPickerState === 'undefined') return;
  if (typeof nsMachineAfterProjectsLoaded === 'function') nsMachineAfterProjectsLoaded(_nsPathPickerState);
  if (typeof _nsPathRefreshHostStatus === 'function') _nsPathRefreshHostStatus();
  if (_nsPathPickerState && _nsPathPickerState.open && typeof _nsPathRenderSuggestions === 'function') _nsPathRenderSuggestions();
}

// Called for EVERY machine change (session-commands.js machine-change branch), before _nsPathReset.
// Bumps nsMachineFolders.seq and _nsPathPickerState.projectsSeq and clears projectsLoading, so the
// box's own /api/projects read is always issued and neither answer can land under the other
// machine. Every failure is UNKNOWN: state 'failed' with no rows — never a hub fallback,
// and never the sidebar's recentMachineLoad.unavailable (fetchMachineRecentRows is deliberately not
// used here).
function nsMachineFoldersReset(machine) {
  const next = String(machine || '');
  nsMachineFolders.machine = next;
  nsMachineFolders.seq += 1;
  const seq = nsMachineFolders.seq;
  if (typeof _nsPathPickerState !== 'undefined' && _nsPathPickerState) {
    _nsPathPickerState.projectsSeq = (Number(_nsPathPickerState.projectsSeq) || 0) + 1;
    _nsPathPickerState.projectsLoading = false;
  }
  if (!next) {
    nsMachineFolders.state = 'idle';
    nsMachineFolders.rows = [];
    return;
  }
  nsMachineFolders.state = 'loading';
  nsMachineFolders.rows = [];
  const token = (typeof state !== 'undefined' && state && state.token) || '';
  const url = recentRequestUrl('/api/recent-sessions?token=' + encodeURIComponent(token) + '&limit=200',
    { kind: 'machine', machine: next });
  fetch(url)
    .then(function(r) {
      if (!r || !r.ok) throw new Error('box recency read failed');
      return r.json();
    })
    .then(function(body) {
      // An answer belongs to the request that asked; a superseded one changes nothing.
      if (seq !== nsMachineFolders.seq) return;
      nsMachineFolders.rows = Array.isArray(body) ? body : (Array.isArray(body && body.sessions) ? body.sessions : []);
      nsMachineFolders.state = 'ok';
      nsMachineRefreshPicker();
    })
    .catch(function() {
      /* expected: a box that did not answer is UNKNOWN — the default read is skipped, never a hub list */
      if (seq !== nsMachineFolders.seq) return;
      nsMachineFolders.rows = [];
      nsMachineFolders.state = 'failed';
      nsMachineRefreshPicker();
    });
}

// The candidate list _nsPathCollectProjects consumes, in today's add order. `known` rows are
// NOT included — the collector keeps adding _nsPathProjectRows() itself.
//   machine '' -> exactly today's sources (filter, active-tab, last-used, session, recent from
//                 allRecentSessions.slice(0, 200) with today's latest formula); lastCwd = the last
//                 used folder of THIS Mac.
//   machine M  -> sources only; lastCwd = machineLastUsedFolder(machineRecentFolders(rows,
//                 mirrors)); filterPath = ''; activeCwd only when the active tab runs on M.
function nsPickerSources() {
  const sessions = (typeof state !== 'undefined' && state && state.sessions) || null;
  const activeSession = (sessions && state && state.activeTab) ? sessions.get(state.activeTab) : null;
  const activeMeta = (activeSession && activeSession.meta) || null;
  const activeCwd = (activeMeta && activeMeta.cwd) || '';
  const machine = typeof machineSelection === 'function' ? String(machineSelection() || '') : '';
  const candidates = [];
  if (!machine) {
    let lastCwd = '';
    try {
      lastCwd = typeof getLastSessionCwd === 'function' ? String(getLastSessionCwd() || '') : '';
    } catch (_) {
      // expected: no last-session record on this profile — the picker simply browses
      lastCwd = '';
    }
    if (currentProjectFilter) candidates.push({ path: currentProjectFilter, source: 'filter', meta: {} });
    if (activeCwd) candidates.push({ path: activeCwd, source: 'active-tab', meta: activeMeta ? Object.assign({}, activeMeta, { latest: Date.now() }) : { latest: Date.now() } });
    if (lastCwd) candidates.push({ path: lastCwd, source: 'last-used', meta: {} });
    if (sessions) for (const [, s] of sessions) {
      candidates.push({
        path: s && s.meta && s.meta.cwd,
        source: 'session',
        meta: s && s.meta ? Object.assign({}, s.meta, { latest: Number(s.meta.lastActivity || 0) }) : {},
      });
    }
    const recent = Array.isArray(allRecentSessions) ? allRecentSessions : [];
    recent.slice(0, 200).forEach(function(s, idx) {
      candidates.push({
        path: s && (s.cwd || s.project || s.path),
        source: 'recent',
        meta: s ? Object.assign({}, s, { latest: Number((s.lastActivity || s.updatedAt) || (1e11 - idx)) }) : {},
      });
    });
    return { lastCwd, activeCwd, activeMeta, filterPath: currentProjectFilter || '', candidates };
  }
  const onMachine = !!(activeMeta && String(activeMeta.machine || '') === machine);
  if (onMachine && activeCwd) candidates.push({ path: activeCwd, source: 'active-tab', meta: Object.assign({}, activeMeta, { latest: Date.now() }) });
  if (sessions) for (const [, s] of sessions) {
    const meta = s && s.meta;
    if (!meta || String(meta.machine || '') !== machine) continue;
    candidates.push({ path: meta.cwd, source: 'session', meta: Object.assign({}, meta, { latest: Number(meta.lastActivity || 0) }) });
  }
  (Array.isArray(nsMachineFolders.rows) ? nsMachineFolders.rows : []).forEach(function(row) {
    candidates.push({
      path: row && (row.cwd || row.project || row.path),
      source: 'recent',
      meta: row && typeof row === 'object' ? Object.assign({}, row, { latest: machineFolderActivityMs(row) }) : {},
    });
  });
  return {
    lastCwd: machineLastUsedFolder(nsMachineFoldersForDefault()),
    activeCwd: onMachine ? activeCwd : '',
    activeMeta,
    filterPath: '',
    candidates,
  };
}

// The paths whose filesystem truth the picker asks the connected host about. With a box
// selected, only that box's own paths — a hub path is never probed on the box. This is
// _nsPathCandidatePaths' own body, machine-aware; the same 250 cap applies to both branches.
function nsPickerCandidatePaths() {
  const paths = [];
  const seen = {};
  function add(value) {
    const raw = String(value || '').trim();
    const key = _nsNormalizeCwdForCompare(raw);
    if (!raw || !key || seen[key]) return;
    seen[key] = true;
    paths.push(raw);
  }
  const machine = typeof machineSelection === 'function' ? String(machineSelection() || '') : '';
  if (machine) {
    nsPickerSources().candidates.forEach(function(c) { add(c && c.path); });
    return paths.slice(0, 250);
  }
  if (currentProjectFilter) add(currentProjectFilter);
  const sessions = (typeof state !== 'undefined' && state && state.sessions) || null;
  if (sessions) for (const [, s] of sessions) add(s && s.meta && s.meta.cwd);
  const recent = Array.isArray(allRecentSessions) ? allRecentSessions : [];
  recent.slice(0, 200).forEach(function(s) { add(s && (s.cwd || s.project || s.path)); });
  return paths.slice(0, 250);
}

// For the box branch of nsMachineAfterProjectsLoaded. `null` while the recency read is in
// flight — its completion re-runs the judge — else the shared default decision over the box's own
// folders (a failed read contributes none).
function nsMachineDefaultFolder(localKey, boxRows) {
  if (nsMachineFolders.state === 'loading') return null;
  return machineDefaultFolder({ localKey, boxRows, folders: nsMachineFoldersForDefault() });
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    nsMachineFolders,
    nsMachineFoldersReset,
    nsMachineMirrorMetas,
    nsMachineFoldersForDefault,
    nsPickerSources,
    nsPickerCandidatePaths,
    nsMachineDefaultFolder,
  };
}
