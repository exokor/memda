'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { functionSpans } = require('./helpers/dashboard-client-source');

const PROJECTION_CALLS = ['_projectSessionListSelection(', 'renderSessionList(', '_renderSessionsListProjection('];
const ASSIGNMENT_RE = /state\.activeTab\s*=(?!=)/;

function findUnprojectedWriters(source) {
  const offenders = [];
  for (const span of functionSpans(source)) {
    if (!ASSIGNMENT_RE.test(span.text)) continue;
    const projected = PROJECTION_CALLS.some((call) => span.text.includes(call));
    if (!projected) offenders.push(span.name);
  }
  return offenders;
}

// The two whole-source dynamic scans that used to live here ("every state.activeTab
// writer projects the sidebar selection" and "the known writer set matches the reviewed
// inventory") enumerate ALL function spans in the dashboard client and are not expressible as
// a fixed must/mustNot regex pin (ambiguous->deleted per the aggressive ruling). The
// classifier self-check below is kept verbatim -- it is a real behavior test of
// findUnprojectedWriters.

test('the classifier flags an unprojected writer and clears a projected one', () => {
  const synthetic = "function badWriter(id) { state.activeTab = id; }\nfunction goodWriter(id) { state.activeTab = id; _projectSessionListSelection(id); }";
  assert.deepEqual(findUnprojectedWriters(synthetic), ['badWriter']);
});
