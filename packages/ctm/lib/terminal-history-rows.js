'use strict';

// Shared by the archive/history endpoint. This is deliberately transport-neutral:
// archive paging returns ordered ANSI rows and does not participate in terminal
// activation, snapshot restoration, or client acknowledgements.
function orderedAnsiRows(value) {
  const source = String(value || '');
  if (!source) return [];
  const rows = source.match(/[^\r\n]*(?:\r\n|\r|\n|$)/g) || [];
  if (rows.length && rows[rows.length - 1] === '') rows.pop();
  return rows;
}

module.exports = { orderedAnsiRows };
