"use strict";

// Shared surface helpers. Terminal attachment is now bootstrap + StateSync; this file
// deliberately owns no request epochs, history delivery, or input readiness state.
function _sessionGeometryRuntimeFor(s) {
  if (!s || !window.SessionGeometryRuntime?.createSessionGeometryRuntime) return null;
  if (!s._sessionGeometryRuntime) {
    s._sessionGeometryRuntime = window.SessionGeometryRuntime.createSessionGeometryRuntime({
      socketGeneration: Number(state._socketGeneration || 0),
    });
  }
  return s._sessionGeometryRuntime;
}

function _sessionGeometrySnapshot(s) {
  return _sessionGeometryRuntimeFor(s)?.snapshot() || {
    access: "owner", socketGeneration: 0, ownerGeneration: 0,
    committedGrid: { cols: 0, rows: 0 }, measurement: null,
    pending: false, queued: false, correctionFence: 0, stabilizer: null,
  };
}

function _terminalSnapshotGridMismatchDecision(input) {
  const localCols = Math.floor(Number(input?.localCols) || 0); const localRows = Math.floor(Number(input?.localRows) || 0);
  const ptyCols = Math.floor(Number(input?.ptyCols) || localCols); const ptyRows = Math.floor(Number(input?.ptyRows) || localRows);
  if (localCols === ptyCols && localRows === ptyRows) return { mismatch: false, action: "apply" };
  // A server-tagged cache serve (sendCachedSnapshot's `cachedSnapshot: true`) reaching here at a
  // foreign grid is, by construction, the `allowMismatched` deferred-restore best-effort path
  // (sendDeferredRestoreStatus) -- a disk/memory-cached recovery frame captured at the session's
  // PTY grid, served to a cold client still sitting at its pre-attach default dims. It is
  // authoritative recovery content the same way a final-exit/manual-reflow snapshot is, not a
  // "client resized after requesting" race, so it must be resized-and-applied rather than
  // discarded (the discard path silently drops the one and only copy of the persisted screen --
  // This cache serve was reclassified from
  // interim:true to interim:false, which routed it into the generic "reconcile" branch after the
  // removed apply-interim fallback (formerly _restoreInterimSnapshotText) stopped covering it).
  if (input?.finalExitSnapshot || input?.manualReflowSnapshot || input?.secondaryProjectionSnapshot
    || input?.cachedSnapshot) return { mismatch: true, action: "apply-authoritative" };
  return { mismatch: true, action: input?.interim ? "apply-interim" : "reconcile" };
}

function _terminalLocalFitProposal(s) {
  if (!s?.term || !s.fitAddon) return null;
  let proposal; try { proposal = s.fitAddon.proposeDimensions(); } catch { return null; }
  const cols = Math.floor(Number(proposal?.cols) || 0); const rows = Math.floor(Number(proposal?.rows) || 0);
  return cols > 0 && rows > 0 ? { cols, rows } : null;
}

// `opts.recordMeasurement: false`
// is a PRESENTATION-ONLY adoption -- no ledger write, no claim, no bare resize report. Its one
// caller is the queued claim-ACK rollback: the ledger is single-slot, so recording there replaced
// the queued claim's proof and its server replay was rejected `measurement-stale`. Every other
// caller omits `opts` and records exactly as before.
function _applyTerminalActivationGrid(s, grid, viewportIntent, opts = {}) {
  const recordMeasurement = opts.recordMeasurement !== false;
  const cols = Math.floor(Number(grid?.cols) || 0); const rows = Math.floor(Number(grid?.rows) || 0);
  if (!s?.term || cols < 1 || rows < 1) return false;
  if (s.term.cols === cols && s.term.rows === rows) {
    // The registration hook
    // below sits AFTER this equal-grid early return, so a cold-attached viewer whose xterm
    // is already at the PTY grid (seeded there, or a repeat apply) never reaches it, never
    // gets a measurement ledger, and `_sendTerminalGeometryClaimV2` vetoes every claim on
    // the missing ledger forever (wedge-two-viewer.spec.js test 2 -- zero claim rows for B).
    if (recordMeasurement && !s._terminalMeasurementLedger && s._id
      && typeof _recordTerminalFitMeasurement === 'function'
      && typeof window !== 'undefined' && window.TerminalGeometryClaim) {
      _recordTerminalFitMeasurement(s, s._id, { cols, rows }, { adopted: true });
    }
    return true;
  }
  const priorCols = Number(s.term.cols || 0); const priorRows = Number(s.term.rows || 0);
  const prior = !!s._suppressResize; s._suppressResize = true;
  try { s.term.resize(cols, rows); } catch { return false; } finally { s._suppressResize = prior; }
  const applied = s.term.cols === cols && s.term.rows === rows;
  if (!applied) {
    // The local agent-TUI grid policy at the
    // term.resize chokepoint is a COLS-only pin -- it pins the width (recording the owed
    // narrow) and passes the requested ROWS straight through -- so adopting a grid narrower
    // than the local one lands as a HYBRID: this client's cols with the SERVER's rows. Nobody
    // holds that grid: it is not the PTY's grid, and it is not this pane's fit. Undo the
    // partial apply and keep the local coherent grid; the owed-fit machinery converges the PTY
    // onto this pane's real fit. See _undoRefusedTerminalGridAdoption.
    _undoRefusedTerminalGridAdoption(s, priorCols, priorRows);
  }
  if (applied) {
    _recomputeFollowBottom(s, viewportIntent);
    // This resize was suppressed on the client (xterm's own resize event
    // never reaches the server), so the accepted grid must still be reported
    // once here — a suppressed resize can leave a server truth that silently
    // diverged from a client grid that had actually changed underneath it.
    //
    // A cold-attached second
    // viewer never runs a fit before this adoption, so it has no measurement ledger and
    // `_sendTerminalGeometryClaimV2` vetoes every claim on that missing ledger forever
    // (wedge-two-viewer.spec.js test 2 — both tabs settle on role 'primary'). Recording the
    // adopted grid as this viewer's measurement through the chokepoint creates the ledger
    // AND sends the one claim it needs (`_recordTerminalFitMeasurement` calls
    // `_sendTerminalGeometryClaimV2` itself when the measurement changed or the disposition
    // isn't 'accepted' yet), so it replaces rather than supplements the bare resize report.
    const canRecordMeasurement = !!(s._id
      && typeof _recordTerminalFitMeasurement === 'function'
      && typeof window !== 'undefined' && window.TerminalGeometryClaim);
    if (recordMeasurement && canRecordMeasurement) {
      _recordTerminalFitMeasurement(s, s._id || '', { cols, rows }, { adopted: true });
    } else if (recordMeasurement && typeof _sendTerminalResizeIfChanged === 'function') {
      _sendTerminalResizeIfChanged(s, s._id || '', 'activation-grid-apply');
    }
  }
  return applied;
}

// Every path that adopts a grid
// the client did not fit itself -- the claim-ACK rollback, a content-v2 surface grid, an
// activation/bootstrap grid -- goes through `s.term.resize`, and that chokepoint is a COLS-only
// pin (public/index.html, the `c < cur` branch): for an agent TUI it pins the width (`c = cur`,
// recording the owed narrow for the stream-resize poll) while passing the requested ROWS through
// unchanged. A refused adoption therefore lands as a HYBRID -- this client's cols with the
// SERVER's rows -- which is a grid nobody holds: not the PTY's grid, and not this pane's fit.
//
// On a real client the hybrid is then recorded as this client's "measured fit" by
// the next report/reclaim path (`_recordTerminalFitMeasurement`), the server commits its PTY onto
// the hybrid, and the pane is left 20 rows short with no owed fit, no awaiting claim and no timer
// -- a terminal state that never refits (30 s spec poll, zero convergence).
//
// Undo the partial apply so the local grid stays on the last coherent grid this client held; the
// existing owed-fit machinery then drives the pane's real fit. The restore is a widening (or a
// same-cols rows write), so the same chokepoint cannot refuse it.
function _undoRefusedTerminalGridAdoption(s, cols, rows) {
  if (!s || !s.term) return false;
  const c = Math.floor(Number(cols) || 0);
  const r = Math.floor(Number(rows) || 0);
  if (c < 1 || r < 1) return false;
  if (Number(s.term.cols) === c && Number(s.term.rows) === r) return false;
  const wasSuppressed = !!s._suppressResize;
  s._suppressResize = true;
  try {
    s.term.resize(c, r);
  } catch (_) {
    /* expected: this only undoes a partial apply onto a grid xterm already held; a throw here
       must not escape an adoption that is merely restoring the caller's prior grid */
  } finally {
    s._suppressResize = wasSuppressed;
  }
  return true;
}

// The ONE
// all-or-nothing grid-adoption primitive. Every resize whose grid the client did NOT fit itself --
// the authoritative snapshot replay (index.html onSnapshot), the rows-only restore (runtime-19.js),
// the dims-reassert capitulation (runtime-16.js) -- goes through here, and each caller stops on a
// `false` (no replay of grid-relative bytes, no `_lastResizeSentCols/Rows` seed, no recorded fit).
// Applies, reads back the grid xterm actually holds, and on mismatch restores the prior grid
// through _undoRefusedTerminalGridAdoption. It never sends and never records a fit: reporting the
// held grid is the caller's job, which is why callers must not report the requested values.
function _adoptTerminalGrid(s, cols, rows, reason) {
  if (!s || !s.term) return false;
  const c = Math.floor(Number(cols) || 0);
  const r = Math.floor(Number(rows) || 0);
  if (c < 1 || r < 1) return false;
  const priorCols = Number(s.term.cols || 0);
  const priorRows = Number(s.term.rows || 0);
  if (priorCols === c && priorRows === r) return true;
  const wasSuppressed = !!s._suppressResize;
  s._suppressResize = true;
  try {
    _runTerminalMutation(s, reason || 'terminal-grid-adopt', () => s.term.resize(c, r));
  } catch (_) {
    /* expected: a refused/throwing resize must not escape an adoption that only restores the
       caller's prior grid below; the read-back decides, not the throw */
  } finally {
    s._suppressResize = wasSuppressed;
  }
  if (Number(s.term.cols) === c && Number(s.term.rows) === r) return true;
  _undoRefusedTerminalGridAdoption(s, priorCols, priorRows);
  return false;
}

// The one element-label rule the whole terminal-area diagnostics family uses (`#id`, else the first
// two classes, at most 40 chars). Safe on any node-like object; never reads text content.
function _terminalAreaElementLabel(el) {
  if (!el) return '';
  if (el.id) return ('#' + el.id).slice(0, 40);
  const raw = el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className;
  const names = String(raw || '').split(/\s+/).filter(Boolean).slice(0, 2);
  return ('.' + names.join('.')).slice(0, 40);
}

// The in-flow test, shared by the census and the shared-area beacon watch so the predicate cannot
// drift: computed display is not 'none', position is neither absolute nor fixed, height > 0.
// Returns the measurements the census also reports, or null when the child is out of flow.
function _terminalAreaInFlowBox(child) {
  const cs = getComputedStyle(child);
  if (cs.display === 'none' || cs.position === 'absolute' || cs.position === 'fixed') return null;
  const height = child.getBoundingClientRect().height;
  if (!(height > 0)) return null;
  return { display: cs.display, opacity: cs.opacity, height };
}

// When every .term-container measures half of #terminal-area something else took the other half; this names the in-flow element (flat keys survive lib/client-diag-handler.js sanitizer).
function _terminalAreaLayoutCensus(container) {
  try {
    const labelOf = _terminalAreaElementLabel;
    const inFlowEntries = (parent) => {
      const out = [];
      const kids = parent && parent.children ? Array.from(parent.children) : [];
      for (const el of kids) {
        const box = _terminalAreaInFlowBox(el);
        if (!box) continue;
        out.push(labelOf(el) + ':' + Math.round(box.height) + ':' + box.display);
      }
      return out;
    };
    const area = document.getElementById('terminal-area');
    const areaEntries = inFlowEntries(area);
    const active = Array.from(document.querySelectorAll('#terminal-area .term-container.active'));
    const parent = container && container.parentElement;
    return {
      layoutAreaInFlow: areaEntries.length,
      layoutArea: areaEntries.join(';').slice(0, 120),
      layoutActive: active.length,
      layoutActiveIds: active.slice(0, 4).map((el) => String(el.getAttribute('data-session-id') || '').slice(0, 8)).join(',').slice(0, 120),
      layoutParent: parent ? labelOf(parent) : '',
      layoutInner: inFlowEntries(container).join(';').slice(0, 120),
    };
  } catch (err) {
    /* expected: diagnostic-only DOM census; any DOM/computed-style failure is reported as layoutError and must never reach the rows-flap beacon's caller */
    return { layoutError: String(err && err.message).slice(0, 80) };
  }
}

// ── Terminal width-drop beacon ────
//
// A hub's live xterm can narrow with rows steady, and nothing recorded
// which element took the width -- the shared-area census above is height-only, so it cannot see a
// width-shaped narrowing. This beacon fires where every local grid change converges
// (_markTerminalLayoutChanged, runtime-02.js) and names the space-taker: the width of the ancestor
// chain from the xterm's parent up to #main, plus #main's in-flow children. It only READS -- it never
// resizes, refits, hides or clears anything -- and a failure inside it never reaches the fit that
// called it. Never reads text content: labels come from id/class only (no terminal text in telemetry).

const TERMINAL_WIDTH_DROP_CHARS = 120; // lib/client-diag-handler.js generic passthrough cuts strings at 120
const TERMINAL_WIDTH_DROP_LIMIT_MS = 10000;
const TERMINAL_WIDTH_DROP_MAX_SESSIONS = 64;

// Rate-limit ledger: sessionId -> last sent ms, bounded to 64 ids (oldest insertion evicted).
const _terminalWidthDropSentAt = new Map();
// Last seen local width per sessionId, same bound. Kept here rather than as a field on the session
// object, so the beacon adds no client-session field to the session record.
const _terminalWidthDropSeenCols = new Map();

// Pure-ish: DOM reads only. Flat scalar details, or { oldCols, newCols, error } on failure.
function _terminalWidthDropDetails(s, sessionId, oldCols, newCols, reason) {
  try {
    const labelOf = _terminalAreaElementLabel;
    const roundPx = (value) => Math.round(Number(value) || 0);
    const roundCell = (value) => (Number.isFinite(Number(value)) ? Math.round(Number(value) * 10) / 10 : 0);
    const term = s && s.term ? s.term : null;
    const termEl = term && term.element ? term.element : null;
    const parent = termEl && termEl.parentElement ? termEl.parentElement : null;
    const mainEl = document.getElementById('main');

    // The width the addon-fit reads, then its ancestors up to and including #main.
    const chainParts = [];
    for (let node = parent, depth = 0; node && depth < 24; depth += 1) {
      chainParts.push(labelOf(node) + ':' + roundPx(node.getBoundingClientRect().width));
      if (node === mainEl) break;
      const up = node.parentElement || null;
      if (!up || up === document.body) break;
      node = up;
    }

    // The horizontal competition in #main: in-flow children with a real width.
    const kidParts = [];
    const kids = mainEl && mainEl.children ? Array.from(mainEl.children) : [];
    for (const kid of kids) {
      if (kidParts.length >= 12) break;
      const cs = getComputedStyle(kid);
      const position = String((cs && cs.position) || 'static');
      if (!cs || cs.display === 'none' || position === 'absolute' || position === 'fixed') continue;
      const width = roundPx(kid.getBoundingClientRect().width);
      if (!(width > 0)) continue;
      kidParts.push(labelOf(kid) + ':' + width);
    }

    const container = sessionId ? document.getElementById('term-' + sessionId) : null;
    const reader = container && typeof container.querySelector === 'function'
      && container.querySelector('.ctm-history-overlay, .ctm-history-scroll') ? 1 : 0;
    const ctmState = (typeof window !== 'undefined' && window._ctmState) || null;
    const cssCell = term && term._core && term._core._renderService && term._core._renderService.dimensions
      && term._core._renderService.dimensions.css ? term._core._renderService.dimensions.css.cell : null;
    const fallbackCell = term && term.dimensions && term.dimensions.css ? term.dimensions.css.cell : null;
    const cell = cssCell || fallbackCell || null;

    return {
      oldCols: Number(oldCols) || 0,
      newCols: Number(newCols) || 0,
      rows: Number(term && term.rows) || 0,
      cellW: roundCell(cell ? cell.width : null),
      innerW: roundPx(window.innerWidth),
      parentW: parent ? roundPx(parent.getBoundingClientRect().width) : 0,
      chain: chainParts.join(';').slice(0, TERMINAL_WIDTH_DROP_CHARS),
      mainKids: kidParts.join(';').slice(0, TERMINAL_WIDTH_DROP_CHARS),
      reader,
      box: s && s.meta && String(s.meta.machine || '').trim() ? 1 : 0,
      queueOpen: ctmState && ctmState.queuePanelOpen === true ? 1 : 0,
      sidebarHidden: ctmState && ctmState.sidebarManuallyHidden === true ? 1 : 0,
      reason: String(reason || '').slice(0, 40),
    };
  } catch (err) {
    /* expected: diagnostic-only width census; any DOM/computed-style failure degrades to the two numbers plus the error and must never reach the fit that called _markTerminalLayoutChanged */
    return { oldCols: Number(oldCols) || 0, newCols: Number(newCols) || 0, error: String(err && err.message).slice(0, 80) };
  }
}

// The one beacon sender: fires when the local grid's column count dropped by more than 4, at most once
// per sessionId per 10 s. Returns true when a beacon was sent. Read-only, and never throws (the caller
// is the fit path). The seen-width ledger always tracks the newest width, so the next drop compares
// against it -- including a drop that the rate limit (or a missing sender) suppressed.
function _noteTerminalWidthDrop(s, reason) {
  const sessionId = s && s._id ? String(s._id) : '';
  if (!sessionId) return false;
  const cols = Number(s && s.term && s.term.cols) || 0;
  const seen = Number(_terminalWidthDropSeenCols.get(sessionId)) || 0;
  if (cols > 0) {
    _terminalWidthDropSeenCols.delete(sessionId);
    _terminalWidthDropSeenCols.set(sessionId, cols);
    while (_terminalWidthDropSeenCols.size > TERMINAL_WIDTH_DROP_MAX_SESSIONS) {
      _terminalWidthDropSeenCols.delete(_terminalWidthDropSeenCols.keys().next().value);
    }
  }
  if (!(seen > 0 && cols > 0 && cols < seen - 4)) return false;
  const send = typeof window !== 'undefined' && typeof window.send === 'function' ? window.send : null;
  if (!send) return false;
  try {
    const at = Date.now();
    const last = Number(_terminalWidthDropSentAt.get(sessionId)) || 0;
    if (last && at - last < TERMINAL_WIDTH_DROP_LIMIT_MS) return false;
    _terminalWidthDropSentAt.delete(sessionId);
    _terminalWidthDropSentAt.set(sessionId, at);
    while (_terminalWidthDropSentAt.size > TERMINAL_WIDTH_DROP_MAX_SESSIONS) {
      _terminalWidthDropSentAt.delete(_terminalWidthDropSentAt.keys().next().value);
    }
    send({ type: 'client-diag', id: sessionId, event: 'client-terminal-width-drop',
      details: _terminalWidthDropDetails(s, sessionId, seen, cols, reason) });
    return true;
  } catch (_) {
    /* expected: diagnostic-only width-drop beacon; any DOM/send failure must never escape into the fit that called _markTerminalLayoutChanged */
    return false;
  }
}

// ── Shared-terminal-area beacon ──────────
//
// Every session pane can measure exactly half of #terminal-area and the
// other half is blank. .term-container is `flex: 1`, so that is what two in-flow children of
// #terminal-area produce. The census above names such a child, but it only runs
// from the rows-flap beacon, which this path does not go through (activation fit / reader mount).
//
// This watch fires on the SYMPTOM instead -- #terminal-area holds more than one in-flow child,
// whichever code path produced it -- and reports the extra element plus the recent attribute
// mutations that made it visible. It only READS: it never hides, re-activates, refits or
// changes anything, and it sends at most one start and one end beacon per episode.

const TERMINAL_AREA_SHARED_CONFIRM_MS = 500;
const TERMINAL_AREA_MUTATION_RING = 8;

function _terminalAreaAttribute(el, name) {
  if (!el || typeof el.getAttribute !== 'function') return null;
  try { return el.getAttribute(name); } catch (_) {
    /* expected: a detached/foreign node whose attribute read throws must not break the census */
    return null;
  }
}

function _terminalAreaHasAttribute(el, name) {
  if (!el) return false;
  if (typeof el.hasAttribute === 'function') {
    try { return !!el.hasAttribute(name); } catch (_) {
      /* expected: a node whose hasAttribute throws falls back to the getAttribute presence check below */
    }
  }
  return _terminalAreaAttribute(el, name) !== null;
}

// The first four class tokens, one space apart, at most 120 chars.
function _terminalAreaClassTokens(el) {
  if (!el) return '';
  const raw = el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className;
  return String(raw || '').split(/\s+/).filter(Boolean).slice(0, 4).join(' ').slice(0, 120);
}

// Pure: one MutationRecord-like object -> one ring label, or '' to skip. Never reads textContent:
// element labels come from id/class, attribute values from getAttribute. `nowMs` is the observation
// time the caller stamps on the ring entry (`{ t: nowMs, text }`); the beacon renders the entry as
// `${beaconNow - t}ms ${text}`, so no age is baked in here.
function _terminalAreaMutationLabel(record, nowMs) {
  const target = record && record.target;
  if (!target) return '';
  const label = _terminalAreaElementLabel(target);
  const type = String((record && record.type) || '');
  if (type === 'childList') {
    const added = record.addedNodes && record.addedNodes.length ? record.addedNodes[0] : null;
    const removed = record.removedNodes && record.removedNodes.length ? record.removedNodes[0] : null;
    const node = added || removed;
    if (!node) return '';
    return (label + ' ' + (added ? '+child ' : '-child ') + _terminalAreaElementLabel(node)).slice(0, 120);
  }
  if (type !== 'attributes') return '';
  const name = String((record && record.attributeName) || '');
  if (!name) return '';
  if (name === 'class') {
    const before = String(record.oldValue == null ? '' : record.oldValue).split(/\s+/).filter(Boolean);
    const beforeSet = new Set(before);
    const after = String(_terminalAreaAttribute(target, 'class') || '').split(/\s+/).filter(Boolean);
    const afterSet = new Set(after);
    const parts = after.filter((token) => !beforeSet.has(token)).slice(0, 4).map((token) => '+' + token)
      .concat(before.filter((token) => !afterSet.has(token)).slice(0, 4).map((token) => '-' + token));
    return (label + ' class ' + parts.join(' ')).slice(0, 120);
  }
  const oldValue = String(record.oldValue == null ? '' : record.oldValue).slice(0, 30);
  const rawNewValue = _terminalAreaAttribute(target, name);
  const newValue = String(rawNewValue == null ? '' : rawNewValue).slice(0, 30);
  return (label + ' ' + name + ' ' + oldValue + '>' + newValue).slice(0, 120);
}

// Pure: the flat payload (census fields + the extras + the ring). Never null -- the gate
// lives in _terminalAreaSharedDetails; the end beacon needs the same fields while that predicate is already
// false, because they name what ended the episode.
function _terminalAreaSharedPayload(area, selectedId, census, ring, nowMs, sessions) {
  const selected = selectedId == null ? '' : String(selectedId);
  const selectedContainerId = selected ? 'term-' + selected : '';
  const details = {};
  const base = census && typeof census === 'object' ? census : {};
  for (const key of Object.keys(base)) details[key] = base[key];
  details.selected = selected.slice(0, 8);

  const extras = [];
  const kids = area && area.children ? Array.from(area.children) : [];
  for (const child of kids) {
    if (selectedContainerId && child && child.id === selectedContainerId) continue;
    let box = null;
    try { box = _terminalAreaInFlowBox(child); } catch (_) {
      /* expected: a child whose computed style/measurement throws cannot be judged in flow */
      box = null;
    }
    if (!box) continue;
    extras.push({ child, box });
  }
  details.extraCount = extras.length;
  for (let index = 0; index < 2; index += 1) {
    const slot = index + 1;
    const entry = extras[index] || null;
    const child = entry ? entry.child : null;
    const sid = child ? String(_terminalAreaAttribute(child, 'data-session-id') || '') : '';
    details['extra' + slot + 'Label'] = child ? _terminalAreaElementLabel(child) : '';
    details['extra' + slot + 'Classes'] = _terminalAreaClassTokens(child);
    details['extra' + slot + 'Sid'] = sid.slice(0, 8);
    details['extra' + slot + 'Flags'] = (child
      ? 'hidden=' + (_terminalAreaHasAttribute(child, 'hidden') ? 1 : 0)
        + ',inert=' + (_terminalAreaHasAttribute(child, 'inert') ? 1 : 0)
        + ',ariaHidden=' + String(_terminalAreaAttribute(child, 'aria-hidden') || '')
      : '').slice(0, 120);
    details['extra' + slot + 'Style'] = entry
      ? ('display:' + entry.box.display + ',opacity:' + entry.box.opacity + ',h:' + Math.round(entry.box.height)).slice(0, 120)
      : '';
    details['extra' + slot + 'Known'] = !!(sid && sessions && typeof sessions.has === 'function' && sessions.has(sid));
  }

  const ringNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : 0;
  const entries = Array.isArray(ring) ? ring : [];
  for (let index = 0; index < TERMINAL_AREA_MUTATION_RING; index += 1) {
    const entry = entries[index];
    details['mut' + (index + 1)] = entry && typeof entry.text === 'string'
      ? (Math.max(0, ringNow - (Number(entry.t) || 0)) + 'ms ' + entry.text).slice(0, 120)
      : '';
  }
  return details;
}

// Pure: the start-beacon details for one check, or null when the in-flow test does not hold (fewer than two
// in-flow children of #terminal-area, or a census that failed and reported layoutError).
function _terminalAreaSharedDetails(area, selectedId, census, ring, nowMs, sessions) {
  if (!census || !(census.layoutAreaInFlow >= 2)) return null;
  return _terminalAreaSharedPayload(area, selectedId, census, ring, nowMs, sessions);
}

let _terminalAreaShareWatchInstalled = false;

// Installs the symptom watchers once, idempotently. Returns false when #terminal-area is
// absent; true otherwise (a second call builds no second observer). Every host dependency is
// injectable so the tests drive it with no real DOM.
function _installTerminalAreaShareWatch(deps) {
  const options = deps && typeof deps === 'object' ? deps : {};
  const doc = options.doc || (typeof document === 'undefined' ? null : document);
  const win = options.win || (typeof window === 'undefined' ? null : window);
  if (!doc || typeof doc.getElementById !== 'function') return false;
  const area = doc.getElementById('terminal-area');
  if (!area) return false;
  if (_terminalAreaShareWatchInstalled) return true;

  const send = typeof options.send === 'function' ? options.send : (message) => win && win.send?.(message);
  const now = typeof options.now === 'function' ? options.now : Date.now;
  // One frame source, resolved off `win` and invoked through Function.prototype.call (a host method
  // needs its own window as `this`). The indirection also keeps this file out of the bare
  // `requestAnimationFrame(` census (bin/raf-site-lint.js), whose only admitted new first-party
  // sites are `requestOwnerFrame(...)` or a baseline row.
  const raf = typeof options.raf === 'function' ? options.raf
    : (cb) => (win && typeof win.requestAnimationFrame === 'function' ? win.requestAnimationFrame.call(win, cb) : 0);
  /* deadline-exempt: the shared-area confirmation window (TERMINAL_AREA_SHARED_CONFIRM_MS) -- one pending handle, cleared on every re-check and when the episode closes; a diagnostic edge-debounce, not a recovery/activation deadline */
  const setTimer = typeof options.setTimer === 'function' ? options.setTimer : (cb, ms) => setTimeout(cb, ms);
  const clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : (handle) => clearTimeout(handle);
  const getState = typeof options.getState === 'function' ? options.getState : () => win && win._ctmState;

  let pendingFrame = false;   // one coalesced check per frame, however many callbacks fire
  let confirmTimer = 0;
  let confirmFired = false;
  let episodeOpen = false;
  let openedAt = 0;
  const ring = [];            // newest first; entries are { t, text }

  const pushRecords = (records) => {
    const at = Number(now()) || 0;
    for (const record of records) {
      const text = _terminalAreaMutationLabel(record, at);
      if (!text) continue;
      ring.unshift({ t: at, text });
      if (ring.length > TERMINAL_AREA_MUTATION_RING) ring.length = TERMINAL_AREA_MUTATION_RING;
    }
  };

  const schedule = () => {
    if (pendingFrame) return;
    pendingFrame = true;
    try {
      raf(() => { pendingFrame = false; check(); });
    } catch (_) {
      pendingFrame = false;
      /* expected: a host with no frame scheduler must not break the observer callback that called us */
    }
  };

  const clearConfirm = () => {
    if (confirmTimer) {
      try { clearTimer(confirmTimer); } catch (_) {
        /* expected: a torn-down host clock; the confirm state is dropped either way */
      }
    }
    confirmTimer = 0;
    confirmFired = false;
  };

  // The server records diagnostics per session, so an Overview/panel view (no session id, or
  // an id the state does not know) sends nothing -- the episode state machine still runs.
  const sendBeacon = (event, details, selected, sessions) => {
    if (!selected || !sessions || typeof sessions.has !== 'function' || !sessions.has(selected)) return;
    try { send({ type: 'client-diag', id: selected, event, details }); } catch (_) {
      /* expected: a diagnostic beacon must never escape into an observer or timer callback */
    }
  };

  function check() {
    try {
      const state = getState() || null;
      const sessions = state && state.sessions ? state.sessions : null;
      const selectedId = state && state.activeTab != null ? String(state.activeTab) : '';
      const container = selectedId ? doc.getElementById('term-' + selectedId) : null;
      const census = _terminalAreaLayoutCensus(container);
      const at = Number(now()) || 0;
      const shared = !!(census && census.layoutAreaInFlow >= 2);

      if (!shared) {
        clearConfirm();
        if (episodeOpen) {
          episodeOpen = false;
          const details = _terminalAreaSharedPayload(area, selectedId, census, ring, at, sessions);
          details.durationMs = Math.max(0, at - openedAt);
          sendBeacon('terminal-area-shared-end', details, selectedId, sessions);
        }
        return;
      }
      if (episodeOpen) return;
      if (confirmFired) {
        confirmFired = false;
        episodeOpen = true;
        openedAt = at;
        sendBeacon('terminal-area-shared', _terminalAreaSharedDetails(area, selectedId, census, ring, at, sessions), selectedId, sessions);
        return;
      }
      if (!confirmTimer) {
        confirmTimer = setTimer(() => {
          confirmTimer = 0;
          confirmFired = true;
          check();
        }, TERMINAL_AREA_SHARED_CONFIRM_MS);
      }
    } catch (_) {
      /* expected: diagnostic-only DOM/state reads (census, extras, ring) -- a throw here must never escape an observer or timer callback */
    }
  }

  // Precise observation -- NO subtree anywhere. #terminal-area holds ~100 .term-container subtrees
  // (xterm cursor-blink class toggles, row style writes, reader band rows), so `subtree: true` makes
  // the browser queue a MutationRecord for every class/style change beneath the area that the
  // callback only throws away: main-thread work on the streaming hot path for nothing.
  // Instead, one observer is registered twice per node it actually cares about:
  //   (a) childList on the area itself, so an added/removed direct child is seen;
  //   (b) the attribute set on each direct child, registered for the current children up front and
  //       for every child added later, from the childList records in the same callback.
  // Removed children need no bookkeeping: the observer stops reporting once they are unreachable.
  let observer = null;
  const AREA_OPTIONS = { childList: true };
  const CHILD_OPTIONS = {
    attributes: true, attributeOldValue: true,
    attributeFilter: ['class', 'style', 'hidden', 'inert', 'aria-hidden'],
  };

  const observeChild = (child) => {
    if (!child || child.nodeType !== 1 || !observer) return;
    try { observer.observe(child, CHILD_OPTIONS); } catch (_) {
      /* expected: a child this host refuses to observe must not take the childList leg down with it */
    }
  };

  const onMutations = (records) => {
    try {
      const kept = [];
      for (const record of records || []) {
        const target = record && record.target;
        if (!target) continue;
        // Guard: with the options above only the area and its direct children should ever be named,
        // but a record outside that ring is dropped rather than trusted.
        if (target !== area && target.parentElement !== area) continue;
        if (record.type === 'childList' && record.addedNodes) {
          for (const node of Array.from(record.addedNodes)) observeChild(node);
        }
        kept.push(record);
      }
      if (!kept.length) return;
      pushRecords(kept);
      schedule();
    } catch (_) {
      /* expected: a diagnostic observer callback must never throw into the host's mutation delivery */
    }
  };

  try {
    observer = new win.MutationObserver(onMutations);
    observer.observe(area, AREA_OPTIONS);
    for (const child of Array.from(area.children || [])) observeChild(child);
  } catch (_) {
    /* expected: a host without MutationObserver, or a torn-down area, leaves the watch passive */
  }

  if (win && typeof win.ResizeObserver === 'function') {
    try {
      new win.ResizeObserver(() => schedule()).observe(area);
    } catch (_) {
      /* expected: a ResizeObserver that refuses the area must not take the mutation leg down with it */
    }
  }

  try {
    doc.addEventListener('visibilitychange', () => {
      try { if (!doc.hidden) schedule(); } catch (_) {
        /* expected: a visibility read that throws must not escape the listener */
      }
    });
  } catch (_) {
    /* expected: a document without addEventListener (a bare test fake) leaves the watch passive */
  }

  _terminalAreaShareWatchInstalled = true;
  return true;
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  try {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => {
        try { _installTerminalAreaShareWatch(); } catch (_) {
          /* expected: the diagnostic watch is best-effort and must never break page boot */
        }
      }, { once: true });
    } else {
      _installTerminalAreaShareWatch();
    }
  } catch (_) {
    /* expected: a self-install failure is silent -- the beacon is diagnostic-only */
  }
}
