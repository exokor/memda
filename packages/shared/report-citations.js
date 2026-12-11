'use strict';
// Distinct `file:line` citations in a report. The same regex the Memda labeller uses, shared here so
// CTM (the counter) and Memda (the labeller) cannot drift. Built per call: a module-level /g
// literal would carry lastIndex between calls.
const CITATION_SOURCE = String.raw`(?:^|[\s|\x60(])([\w.\/-]+\.[A-Za-z0-9]+):(\d+)\b`;
function citationRegex() { return new RegExp(CITATION_SOURCE, 'gm'); }
/** @param {string} text @returns {number} distinct `file:line` pairs; 0 for non-strings */
function countReportCitations(text) {
  if (typeof text !== 'string' || !text) return 0;
  const seen = new Set(); const re = citationRegex(); let m;
  while ((m = re.exec(text))) seen.add(`${m[1]}:${m[2]}`);
  return seen.size;
}
module.exports = { CITATION_SOURCE, citationRegex, countReportCitations };
