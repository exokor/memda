'use strict';

const crypto = require('node:crypto');
const { serializeRowState, ROW_DIGEST_ALGORITHM } = require('./state-sync/row-serializer');

function mirrorSeamProof(entry) {
  const term = entry?.term;
  const normal = term?.buffer?.normal;
  const cursor = entry?.captureHandle?.getArchiveCursor?.();
  const nextAbsRow = Number(cursor?.nextAbsRow);
  const cols = Number(term?.cols);
  const rows = Number(term?.rows);
  const normalBufferLength = rows + Number(normal?.baseY);
  if (!term || term.buffer?.active?.type !== 'normal' || !normal || Number(normal.baseY) < 3
      || !Number.isSafeInteger(nextAbsRow) || nextAbsRow < 1 || Number(cursor?.lossySuppressedTrims) > 0
      || !Number.isSafeInteger(cols) || cols < 1 || cols > 1000 || !Number.isSafeInteger(rows) || rows < 1
      || !Number.isSafeInteger(normalBufferLength) || normalBufferLength < rows) return null;
  const lines = [0, 1, 2].map((index) => normal.getLine(index));
  if (lines.some((line) => !line)) return null;
  const states = lines.map((line) => serializeRowState(line, cols));
  return {
    row0: nextAbsRow - 1, cols, rows, normalBufferLength, algorithm: ROW_DIGEST_ALGORITHM,
    digests: states.map((state) => state.digest),
    archiveAnsiDigest: crypto.createHash('sha256').update(states[0].ansi).digest('hex'),
  };
}

module.exports = { mirrorSeamProof };
