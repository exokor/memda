'use strict';
// The `painted` field of a content frame.
//
// A grid of a live alternate-screen viewport carries `grid.painted` = the session host's painted-row recorder
// state (lib/painted-row-recorder.js). Every content frame repeats { epoch, top, pinned, floor, revision, breaks, below }:
// `epoch` changes when the rows' numbering was rebased, `revision` grows when rows the viewer may hold changed
// content, `breaks` lists the stretch boundaries that could not be proven (at most BREAKS_MAX, the nearest `top`).
// `below` is the count of rows the APP holds below its screen (`hi - top` in the
// recorder); it is what lets a mid-transcript fullscreen screen prove a seam join, and it rides the frame so the client
// store can hand it to findJoin. This rebuild is field-by-field, so a key not named here never reaches a viewer.
// A DELTA also carries what the viewer's acknowledged grid lacks, computed against that grid on every emit, so a
// dropped or unacknowledged frame loses nothing and there is no per-viewer backlog:
//   - the rows [ackedTop, top) of the same epoch and revision (`from`, `rows`), read from the recorder;
//   - or, when the revision grew inside the same epoch, `revisedFrom`: the lowest index revised since the acked
//     revision (and no rows: the viewer drops every row from there and fetches them again).
// A keyframe carries state only; a viewer that missed a revision recognises it by the `revision` number.
// A frame without `painted` is normal (an older host, a normal-buffer surface): nothing depends on it.
const PAINTED_INLINE_MAX = 120;
const BREAKS_MAX = 16;

function isInt(n) { return Number.isSafeInteger(n); }

// The 16 breaks nearest `top` (ascending by `at`).
function nearestBreaks(breaks, top) {
  const list = Array.isArray(breaks) ? breaks.filter((b) => b && isInt(b.at) && typeof b.reason === 'string').map((b) => ({ at: b.at, reason: b.reason })) : [];
  if (list.length <= BREAKS_MAX) return list;
  return list.slice().sort((a, b) => Math.abs(top - a.at) - Math.abs(top - b.at)).slice(0, BREAKS_MAX).sort((a, b) => a.at - b.at);
}

function holdOf(h) {
  if (!h || typeof h !== 'object') return null;
  return { kind: typeof h.kind === 'string' ? h.kind : null, rows: isInt(h.rows) && h.rows >= 0 ? h.rows : 0, top: isInt(h.top) ? h.top : null };
}

// `deps` = { readPainted(id, epoch, from, count), paintedRevisedSince(id, seq) }.
// -> an object to spread into the frame: {} or { painted: { epoch, top, pinned, floor, revision, breaks, below[, revisedFrom][, from, rows] } }
function paintedFrameField(deps, id, keyframe, ackedGrid, grid) {
  const now = grid && grid.painted;
  if (!now || typeof now !== 'object') return {};
  const state = { epoch: now.epoch, top: now.top, pinned: now.pinned, floor: now.floor, revision: isInt(now.revision) ? now.revision : 0, breaks: nearestBreaks(now.breaks, now.top), below: isInt(now.below) && now.below > 0 ? now.below : 0 }; // rows the app holds below its screen; a host that never measured it (or an at-rest app) sends 0
  // Clock-free tests: `samples` (the recorder's monotone observe count) and `hold` (the rejected, uncommitted samples) ride
  // the field so a reader waits on "this write was sampled" instead of a window; neither one decides whether a frame is sent.
  // Each is present only when the recorder published it, so an older recorder's field is unchanged.
  if (isInt(now.samples) && now.samples >= 0) state.samples = now.samples;
  const hold = holdOf(now.hold);
  if (hold) state.hold = hold;
  const before = ackedGrid && ackedGrid.painted;
  if (keyframe || !before || before.epoch !== now.epoch) return { painted: state };
  const beforeRevision = isInt(before.revision) ? before.revision : 0;
  if (beforeRevision < state.revision) {
    if (!deps || typeof deps.paintedRevisedSince !== 'function') return { painted: state };
    try {
      const revisedFrom = deps.paintedRevisedSince(id, beforeRevision);
      return isInt(revisedFrom) ? { painted: { ...state, revisedFrom } } : { painted: state };
    } catch {
      /* expected: revisedFrom is an optimization; without it the viewer sees the higher revision and drops every row it holds */
      return { painted: state };
    }
  }
  if (beforeRevision !== state.revision || !deps || typeof deps.readPainted !== 'function') return { painted: state };
  const advanced = now.top - before.top;
  if (!isInt(advanced) || advanced < 1 || advanced > PAINTED_INLINE_MAX) return { painted: state };
  try {
    const read = deps.readPainted(id, now.epoch, before.top, advanced);
    const rows = read && read.rows;
    if (!Array.isArray(rows) || rows.length !== advanced) return { painted: state };
    return { painted: { ...state, from: before.top, rows } };
  } catch {
    /* expected: the rows are an optimization for the viewer; a failed read sends the state alone and the viewer fetches them by index */
    return { painted: state };
  }
}

module.exports = { paintedFrameField, PAINTED_INLINE_MAX, BREAKS_MAX };
