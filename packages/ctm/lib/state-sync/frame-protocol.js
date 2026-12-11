'use strict';

const crypto = require('crypto');
const { isValidSurfaceMouse } = require('./surface-mouse');

const FRAME_PROTOCOL_V1 = 1;
const FRAME_PROTOCOL_V2 = 2;
const ROW_DIGEST_ALGORITHM = 'sha256-cell-v1';
const SURFACE_DIGEST_ALGORITHM = 'sha256-rows-v1';

class FrameProtocolValidationError extends TypeError {
  constructor(code, message) {
    super(message);
    this.name = 'FrameProtocolValidationError';
    this.code = String(code || 'invalid_frame');
  }
}

function invalidFrame(code, message) {
  throw new FrameProtocolValidationError(code, message);
}

function negotiateFrameProtocol(clientBuild, options) {
  const enabled = !options || options.enabled !== false;
  return enabled && clientBuild?.terminalCapabilities?.frameContentV2 === true
    ? FRAME_PROTOCOL_V2
    : FRAME_PROTOCOL_V1;
}

// The older shape kept ONE value per session — "the epoch
// already consumed" — so a second NACK at the SAME epoch (a genuinely new content problem, just
// not a new activation) was refused forever, and the client's own keyframe-req for that epoch got
// answered `epoch-consumed`: mutual deadlock. The budget is now keyed by the PAIR (epoch, serial):
// a new serial at an already-consumed epoch is a fresh recovery chance; the exact (epoch, serial)
// pair the server already granted is still refused (no unbounded storm from a client replaying
// the identical nack). Callers with no serial concept pass 0 -- "epoch:0" is a single slot, so
// that caller keeps the exact once-per-epoch behavior it had before (strictly no worse).
// Capped at 32 pairs per session, FIFO-evicted, so a pathological client can't grow this forever.
const _MAX_CONSUMED_PAIRS_PER_SESSION = 32;

function _pairKey(epoch, serial) {
  return `${Number(epoch) || 0}:${Number(serial) || 0}`;
}

function _consumedPairsFor(consumedPairsBySession, id) {
  let pairs = consumedPairsBySession.get(id);
  if (!(pairs instanceof Set)) {
    pairs = new Set();
    consumedPairsBySession.set(id, pairs);
  }
  return pairs;
}

function markV2ContentRecoveryConsumed(consumedPairsBySession, sessionId, epoch, serial = 0) {
  if (!(consumedPairsBySession instanceof Map)) {
    throw new TypeError('consumedPairsBySession must be a Map');
  }
  const id = String(sessionId || '');
  if (!id) return;
  const pairs = _consumedPairsFor(consumedPairsBySession, id);
  pairs.add(_pairKey(epoch, serial));
  while (pairs.size > _MAX_CONSUMED_PAIRS_PER_SESSION) {
    pairs.delete(pairs.values().next().value);
  }
}

function admitV2ContentRecovery(consumedPairsBySession, sessionId, options) {
  if (!(consumedPairsBySession instanceof Map)) {
    throw new TypeError('consumedPairsBySession must be a Map');
  }
  const id = String(sessionId || '');
  const expectedEpoch = Number(options && options.expectedEpoch);
  const reportedEpoch = Number(options && options.reportedEpoch);
  const serial = Number(options && options.serial) || 0;
  if (!id || options?.recoveryAllowed !== true
      || !Number.isSafeInteger(expectedEpoch) || expectedEpoch <= 0
      || reportedEpoch !== expectedEpoch) return false;
  const pairs = _consumedPairsFor(consumedPairsBySession, id);
  const key = _pairKey(expectedEpoch, serial);
  if (pairs.has(key)) return false;
  pairs.add(key);
  while (pairs.size > _MAX_CONSUMED_PAIRS_PER_SESSION) {
    pairs.delete(pairs.values().next().value);
  }
  return true;
}

function isV2ContentRecoveryConsumed(consumedPairsBySession, sessionId, expectedEpoch, serial = 0) {
  if (!(consumedPairsBySession instanceof Map)) return false;
  const epoch = Number(expectedEpoch);
  if (!Number.isSafeInteger(epoch) || epoch <= 0) return false;
  const pairs = consumedPairsBySession.get(String(sessionId || ''));
  return pairs instanceof Set && pairs.has(_pairKey(epoch, serial));
}

// The whole-surface
// primitive. ONE digest over the mirror grid's FULL ordered row-digest list, so a client can compare
// its own whole-surface digest against the box's without widening `changedRows` onto the wire (all-row
// digests would cost ~2.9 KB per frame; this costs 64 B). A grid whose rowDigests is not an array,
// is shorter than `rows`, or carries a row that is not lowercase SHA-256 hex yields NO digest --
// never a partial one. `rows` counts from the grid, and only the first `rows` entries are
// hashed, so a trailing extra entry can never leak into the surface the frame declares.
function surfaceDigestOf(grid) {
  const rows = Number(grid && grid.rows);
  const digests = grid && grid.rowDigests;
  if (!Array.isArray(digests) || !(rows > 0) || digests.length < rows) return undefined;
  const head = digests.slice(0, rows);
  for (const digest of head) {
    if (!/^[0-9a-f]{64}$/.test(String(digest))) return undefined;
  }
  return crypto.createHash('sha256').update(head.join('\n')).digest('hex');
}

function requiredPositiveInteger(value, field) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    invalidFrame('invalid_positive_integer', `${field} must be a positive safe integer`);
  }
  return parsed;
}

function validateV2Authority(frame) {
  if (!frame || typeof frame !== 'object') invalidFrame('invalid_frame', 'frame must be an object');
  if (!['delta', 'keyframe'].includes(frame.kind)) {
    invalidFrame('invalid_kind', 'kind must be delta or keyframe');
  }
  const seq = requiredPositiveInteger(frame.seq, 'seq');
  const gridRevision = requiredPositiveInteger(frame.gridRevision, 'gridRevision');
  const baseSeq = Number(frame.baseSeq || 0);
  const baseGridRevision = Number(frame.baseGridRevision || 0);
  if (!Number.isSafeInteger(baseSeq) || baseSeq < 0) invalidFrame('invalid_base_seq', 'baseSeq must be a non-negative safe integer');
  if (!Number.isSafeInteger(baseGridRevision) || baseGridRevision < 0) {
    invalidFrame('invalid_base_grid_revision', 'baseGridRevision must be a non-negative safe integer');
  }
  if (frame.kind === 'delta' && (baseSeq <= 0 || baseGridRevision <= 0 || gridRevision <= baseGridRevision)) {
    invalidFrame('invalid_delta_base', 'delta baseSeq/baseGridRevision must be positive and gridRevision must advance');
  }
  const surface = frame.surface;
  if (!surface || typeof surface !== 'object' || surface.id !== 'live') {
    invalidFrame('invalid_surface_id', 'surface.id must be live');
  }
  const epoch = requiredPositiveInteger(surface.epoch, 'surface.epoch');
  const top = requiredPositiveInteger(surface.top, 'surface.top');
  const rows = requiredPositiveInteger(surface.rows, 'surface.rows');
  const cols = requiredPositiveInteger(surface.cols, 'surface.cols');
  if (top !== 1) invalidFrame('invalid_surface_top', 'surface.top must be 1 for the live surface');
  // The app's mouse-tracking mode is
  // SURFACE STATE. OPTIONAL on the wire -- a frame minted before this field existed still validates,
  // and its ABSENCE is meaningful to the client (no signal at all, as distinct from tracking:'none'),
  // so an absent field must stay absent through the rebuild below rather than acquire a default.
  // Present-but-unrecognised is rejected, never coerced: a half-understood object must not be able
  // to masquerade as either answer.
  const hasMouse = Object.hasOwn(surface, 'mouse');
  if (hasMouse && !isValidSurfaceMouse(surface.mouse)) {
    invalidFrame('invalid_surface_mouse', 'surface.mouse must be { tracking, encoding } from the documented vocabularies');
  }
  if (!Array.isArray(frame.changedRows)) invalidFrame('invalid_changed_rows', 'changedRows must be an array');
  const changedRows = frame.changedRows.map((row, index) => {
    const parsed = requiredPositiveInteger(row, `changedRows[${index}]`);
    if (parsed > rows) invalidFrame('changed_row_out_of_bounds', `changedRows[${index}] exceeds surface.rows`);
    return parsed;
  });
  for (let index = 1; index < changedRows.length; index += 1) {
    if (changedRows[index] <= changedRows[index - 1]) {
      invalidFrame('changed_rows_not_ascending', 'changedRows must be unique and ascending');
    }
  }
  const rowDigests = frame.rowDigests;
  if (!rowDigests || rowDigests.algorithm !== ROW_DIGEST_ALGORITHM || !Array.isArray(rowDigests.values)) {
    invalidFrame('invalid_row_digests', `rowDigests must use ${ROW_DIGEST_ALGORITHM}`);
  }
  if (rowDigests.values.length !== changedRows.length) {
    invalidFrame('row_digest_count_mismatch', 'rowDigests values must align one-to-one with changedRows');
  }
  for (const digest of rowDigests.values) {
    if (!/^[0-9a-f]{64}$/.test(String(digest || ''))) {
      invalidFrame('invalid_row_digest', 'rowDigests values must be lowercase SHA-256 hex');
    }
  }
  // The whole-surface
  // digest is OPTIONAL on the wire -- a frame minted by a box that predates it still validates, and
  // its ABSENCE is meaningful to the client (no whole-surface check runs at all). A
  // present-but-unrecognised value is rejected, never coerced, so a half-understood object cannot
  // masquerade as a checkable surface. The rebuild below must name the field or the relay path drops
  // it (the same allowlist trap that silently ate `scrollbackElidedCount`).
  if (frame.surfaceDigest !== undefined && !/^[0-9a-f]{64}$/.test(String(frame.surfaceDigest))) {
    invalidFrame('invalid_surface_digest', 'surfaceDigest must be lowercase SHA-256 hex');
  }
  const sourceCursor = frame.cursor;
  if (!sourceCursor || typeof sourceCursor !== 'object') invalidFrame('missing_cursor', 'cursor is required');
  const cursor = {
    row: requiredPositiveInteger(sourceCursor.row, 'cursor.row'),
    col: requiredPositiveInteger(sourceCursor.col, 'cursor.col'),
    visible: sourceCursor.visible,
  };
  if (cursor.row > rows || cursor.col > cols) invalidFrame('cursor_out_of_bounds', 'cursor exceeds surface bounds');
  if (typeof cursor.visible !== 'boolean') invalidFrame('invalid_cursor_visibility', 'cursor.visible must be boolean');
  if (frame.kind === 'keyframe') {
    if (baseSeq !== 0 || baseGridRevision !== 0 || changedRows.length !== rows
        || changedRows.some((row, index) => row !== index + 1)) {
      invalidFrame('invalid_keyframe_authority', 'keyframe must replace and digest every surface row');
    }
  }
  return {
    ...frame,
    seq,
    baseSeq,
    gridRevision,
    baseGridRevision,
    // This rebuild is the exact allowlist trap that once silently dropped `scrollbackElidedCount`
    // on the relay path: a surface field not named here never reaches a v2 client.
    surface: {
      id: 'live', epoch, top, rows, cols,
      ...(hasMouse ? { mouse: { tracking: surface.mouse.tracking, encoding: surface.mouse.encoding } } : {}),
    },
    changedRows,
    rowDigests: { algorithm: ROW_DIGEST_ALGORITHM, values: rowDigests.values.map(String) },
    cursor,
    ...(frame.surfaceDigest !== undefined ? { surfaceDigest: String(frame.surfaceDigest) } : {}),
  };
}

function projectFrameForProtocol(frame, protocol) {
  if (protocol === FRAME_PROTOCOL_V2) {
    const authority = validateV2Authority(frame);
    return { ...authority, type: 'frame-v2', protocolVersion: FRAME_PROTOCOL_V2 };
  }
  if (protocol !== FRAME_PROTOCOL_V1) throw new TypeError(`unsupported frame protocol: ${protocol}`);
  const {
    protocolVersion: _protocolVersion,
    kind: _kind,
    surface: _surface,
    changedRows: _changedRows,
    rowDigests: _rowDigests,
    surfaceDigest: _surfaceDigest, // protocol 2 only: the whole-surface digest is never a v1 field
    painted: _painted, // protocol 2 only: a protocol-1 client never sees the painted-row field
    ...legacy
  } = frame || {};
  return { ...legacy, type: 'frame' };
}

module.exports = {
  FRAME_PROTOCOL_V1,
  FRAME_PROTOCOL_V2,
  ROW_DIGEST_ALGORITHM,
  SURFACE_DIGEST_ALGORITHM,
  surfaceDigestOf,
  FrameProtocolValidationError,
  negotiateFrameProtocol,
  admitV2ContentRecovery,
  isV2ContentRecoveryConsumed,
  markV2ContentRecoveryConsumed,
  projectFrameForProtocol,
  validateV2Authority,
};
