'use strict';

/**
 * Format an array of objects as a plain-text table.
 * @param {object[]} rows
 * @param {string[]} columns - column keys to include
 * @returns {string}
 */
function formatTable(rows, columns) {
  if (!rows.length) return '(no data)';

  // Compute column widths
  const widths = {};
  for (const col of columns) {
    widths[col] = col.length;
    for (const row of rows) {
      const val = String(row[col] ?? '');
      if (val.length > widths[col]) widths[col] = val.length;
    }
  }

  // Header
  const header = columns.map((c) => c.padEnd(widths[c])).join('  ');
  const separator = columns.map((c) => '-'.repeat(widths[c])).join('  ');

  // Rows
  const body = rows.map((row) =>
    columns.map((c) => String(row[c] ?? '').padEnd(widths[c])).join('  ')
  );

  return [header, separator, ...body].join('\n');
}

/**
 * Format data as indented JSON.
 * @param {*} data
 * @returns {string}
 */
function formatJson(data) {
  return JSON.stringify(data, null, 2);
}

module.exports = { formatTable, formatJson };
