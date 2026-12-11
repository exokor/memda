'use strict';

// _validateTerminalActivationGeometry used to refuse an activation whenever EITHER the
// lease fence failed OR the live PTY grid hadn't yet caught up to the grid the
// activation record was authored at (session._ptyCols/_ptyRows racing the resize the
// client's OWN just-accepted geometry claim just committed). A fence-valid activation
// racing its own committed resize doesn't need a refusal -- it needs the PTY to catch
// up. This module is the pure decision: given the fence result and the three grids in
// play (the live PTY grid, the grid the activation record was authored at, and the grid
// the validated lease actually committed), decide ok / repair-then-revalidate / refuse.
//
// Never resize to a grid the lease didn't commit: repair is offered ONLY when the
// lease's cols/rows already equal the activation record's grid -- i.e. the PTY is the
// sole straggler and forcing it to record.grid is provably forcing it to exactly what
// the validated lease agreed to, nothing invented.
function activationGeometryVerdict({
  protocolVersion,
  fence,
  ptyCols,
  ptyRows,
  gridCols,
  gridRows,
  leaseCols,
  leaseRows,
  repairEnabled,
} = {}) {
  if (protocolVersion !== 2) return { ok: true };
  const fenceOk = !!fence?.ok;
  const ptyGridMatches = Number(ptyCols || 0) === Number(gridCols || 0)
    && Number(ptyRows || 0) === Number(gridRows || 0);
  if (fenceOk && ptyGridMatches) return { ok: true };
  if (!fenceOk) {
    return { ok: false, refuse: String(fence?.reason || 'measurement-stale') };
  }
  // fence is valid, PTY grid is the mismatch.
  const leaseMatchesRecordGrid = Number(leaseCols || 0) === Number(gridCols || 0)
    && Number(leaseRows || 0) === Number(gridRows || 0);
  if (repairEnabled && leaseMatchesRecordGrid) {
    return { ok: false, repair: 'resize' };
  }
  return { ok: false, refuse: 'grid-stale' };
}

module.exports = { activationGeometryVerdict };
