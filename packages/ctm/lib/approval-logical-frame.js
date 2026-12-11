'use strict';

const ANCHOR_RE = /Esc to cancel|esc to cancel|Press enter to confirm|\(esc or n\)/;
const YES_RE = /^\s*(?:[❯›▶▸>]\s*)?\d+\.\s*(?:Yes|Allow)\b/i;
const CURSOR_RUN_RE = /^\s*(?:[▸❯›▶→>-]+\s*)?Run\s*\(once\)\s*\(y\)/i;
// Codex's MCP approval asks 'Allow <actor> to run tool "<tool>"?' where the
// actor is "the <server> MCP server", "this app", or the connector's display
// name (e.g. "Google Drive") — hence both the bare "Allow this/the" form below
// and the "Allow … to run tool" form.
const QUESTION_RE = /Would you like to|Do you want to|Run this command\?|Allow (?:this|the)|Allow .+ to run tool|needs? (?:your )?(?:approval|permission)/i;
const SELECTION_RE = /[❯›▶▸→]|^\s*>\s*\d+\./;

function lineStyled(line) {
  if (!line) return false;
  for (let x = 0; x < line.length; x++) {
    const cell = line.getCell(x);
    if (!cell) continue;
    if ((cell.getFgColorMode() !== 0 && cell.getFgColor() !== -1)
        || (cell.getBgColorMode() !== 0 && cell.getBgColor() !== -1)) return true;
  }
  return false;
}

function freezeRow(row) {
  return Object.freeze({
    text: row.text,
    physicalStart: row.physicalStart,
    physicalEnd: row.physicalEnd,
    styled: row.styled,
    selected: row.selected,
  });
}

function assembleApprovalLogicalFrame(term, options = {}) {
  if (!term?.buffer?.active) {
    return Object.freeze({
      frameGeneration: Math.max(0, Number(options.frameGeneration) || 0),
      bufferKind: 'missing', viewportStart: 0, viewportEnd: 0,
      physicalRows: 0, logicalRows: Object.freeze([]),
    });
  }
  const buffer = term.buffer.active;
  const viewportStart = Math.max(0, Number(buffer.viewportY) || 0);
  const physicalRows = Math.max(0, Number(term.rows) || 0);
  const logicalRows = [];
  let current = null;

  for (let y = 0; y < physicalRows; y++) {
    const line = buffer.getLine(viewportStart + y);
    if (!line) continue;
    const text = line.translateToString(true);
    const styled = lineStyled(line);
    const selected = SELECTION_RE.test(text);
    if (line.isWrapped === true && current) {
      current.text += text;
      current.physicalEnd = y;
      current.styled ||= styled;
      current.selected ||= selected;
      continue;
    }
    if (current) logicalRows.push(freezeRow(current));
    current = { text, physicalStart: y, physicalEnd: y, styled, selected };
  }
  if (current) logicalRows.push(freezeRow(current));

  return Object.freeze({
    frameGeneration: Math.max(0, Number(options.frameGeneration) || 0),
    bufferKind: buffer === term.buffer.alternate ? 'alternate' : 'normal',
    viewportStart,
    viewportEnd: viewportStart + physicalRows,
    physicalRows,
    logicalRows: Object.freeze(logicalRows),
  });
}

function invalid(frame, reason) {
  return { valid: false, reason, frameGeneration: frame.frameGeneration };
}

function validateApprovalLogicalFrame(frame) {
  if (!frame || !Array.isArray(frame.logicalRows) || frame.logicalRows.length === 0) {
    return invalid(frame || { frameGeneration: 0 }, 'footer-not-current');
  }
  const rows = frame.logicalRows;
  let footerIndex = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (ANCHOR_RE.test(rows[i].text)) { footerIndex = i; break; }
  }
  const end = footerIndex >= 0 ? footerIndex : rows.length;
  const yesIndexes = [];
  for (let i = 0; i < end; i++) {
    if (YES_RE.test(rows[i].text) || CURSOR_RUN_RE.test(rows[i].text)) {
      yesIndexes.push(i);
    }
  }
  const selectedYesIndex = yesIndexes.find(index => rows[index].selected);
  const yesIndex = selectedYesIndex == null ? (yesIndexes[0] ?? -1) : selectedYesIndex;
  if (yesIndex < 0) return invalid(frame, footerIndex >= 0 ? 'yes-not-current' : 'footer-not-current');

  let questionIndex = -1;
  for (let i = yesIndex - 1; i >= 0; i--) {
    if (QUESTION_RE.test(rows[i].text)) { questionIndex = i; break; }
  }
  if (questionIndex < 0) return invalid(frame, 'yes-not-current');

  const optionRows = rows.slice(yesIndex, end);
  const formatted = optionRows.some(row => row.selected || row.styled);
  if (!formatted) return invalid(frame, 'no-widget-formatting');

  return {
    valid: true,
    reason: 'ok',
    frameGeneration: frame.frameGeneration,
    yesRow: rows[yesIndex].physicalStart,
    yesLogicalRow: yesIndex,
    questionLogicalRow: questionIndex,
    footerLogicalRow: footerIndex,
  };
}

module.exports = {
  ANCHOR_RE,
  YES_RE,
  CURSOR_RUN_RE,
  assembleApprovalLogicalFrame,
  validateApprovalLogicalFrame,
};
