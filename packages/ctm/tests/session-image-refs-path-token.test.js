'use strict';

// The manifest↔prompt matcher must accept the PATH-CARRYING token form `[Image #N: "…"]`, which the
// phone composer writes (public/m/app.js:11690) and which the old `/\[Image #\d+\]/g` could not
// see — it required `]` immediately after the digits. Measured live: the path form matched
// nothing, so even a manifest recorded for a phone prompt would have attached no refs.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildSessionImageRefs,
  attachSessionImageRefs,
  imageRefsByPromptKey,
} = require('../lib/session-image-refs');
const { SCAN_CAP_CHARS } = require('../lib/regex-scan-bound');

const ISO = (ms) => new Date(ms).toISOString();
const SID = '5e5543ff-5e55-4c13-8aa5-7e6a9caeb55c';
const SHA = '66263425'.padEnd(64, 'a');

// Manifest timestamps are the compact `YYYYMMDDTHHMMSSmmmZ` slug.
function slug(t) {
  const d = new Date(t);
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`
    + `T${String(d.getUTCHours()).padStart(2, '0')}${String(d.getUTCMinutes()).padStart(2, '0')}`
    + `${String(d.getUTCSeconds()).padStart(2, '0')}${String(d.getUTCMilliseconds()).padStart(3, '0')}Z`;
}

function refsAt(t, link) {
  return buildSessionImageRefs([{ submitted_at: slug(t), links: [link] }], { sessionId: SID });
}

test('the probe now attaches the path form with a normalized label and the session url', () => {
  const sent = Date.UTC(2026, 10, 8, 4, 1, 7, 866);
  const rowAt = sent + 1014; // observed gap: send 04:01:07.866Z, row 04:01:08.880Z
  const refs = refsAt(sent, { label: '[Image #1]', target: `../../images/${SHA}.png`, mime_type: 'image/png' });
  const text = `x\n\n[Image #1: "/Users/example/.memda/data/images/${SHA}.png"]`;

  const out = attachSessionImageRefs([{ role: 'user', text, timestamp: ISO(rowAt) }], refs);
  assert.equal(out[0].image_refs.length, 1, 'the path form is a candidate now');
  assert.deepEqual(out[0].image_refs[0], {
    kind: 'image',
    label: '[Image #1]',
    filename: `${SHA}.png`,
    url: `/api/sessions/${SID}/images/${SHA}.png`,
    mediaType: 'image/png',
  });

  // The v4 key-addressed wrapper must see it too (the row shape the conversation page uses).
  const byKey = imageRefsByPromptKey([{ stableKey: 'k-1', text, createdAtMs: rowAt }], refs);
  assert.equal(byKey.get('k-1')[0].url, `/api/sessions/${SID}/images/${SHA}.png`);
});

test('the label is normalized — the manifest caption never carries the path', () => {
  const t = Date.UTC(2026, 10, 8, 4, 1, 7, 866);
  const refs = refsAt(t, { label: '[Image #1]', target: `../../images/${SHA}.png` });
  const out = attachSessionImageRefs(
    [{ role: 'user', text: `[Image #7: "/Users/example/.memda/data/images/${SHA}.png"]`, timestamp: ISO(t + 900) }],
    refs,
  );
  assert.equal(out[0].image_refs[0].label, '[Image #7]');
  assert.equal(out[0].image_refs[0].label.includes('/'), false, 'no host path leaks into the caption');
});

test('the compact token form keeps working exactly as before (single-quoted and bare too)', () => {
  const t = Date.UTC(2026, 10, 8, 4, 1, 7, 866);
  const forms = [
    `[Image #1]`,
    `[Image #1: "${SHA}.png"]`,
    `[Image #1: '${SHA}.png']`,
    `[Image #1: ${SHA}.png]`,
  ];
  for (const text of forms) {
    const refs = refsAt(t, { label: '[Image #1]', target: `../../images/${SHA}.png` });
    const out = attachSessionImageRefs([{ role: 'user', text, timestamp: ISO(t + 900) }], refs);
    assert.equal(out[0].image_refs.length, 1, `one ref for ${text}`);
    assert.equal(out[0].image_refs[0].label, '[Image #1]');
    assert.equal(out[0].image_refs[0].url, `/api/sessions/${SID}/images/${SHA}.png`);
  }
});

test('a non-image label and a plain prompt stay untouched; objects are never mutated', () => {
  const t = Date.UTC(2026, 10, 8, 4, 1, 7, 866);
  const refs = refsAt(t, { label: '[Image #1]', target: `../../images/${SHA}.png` });
  const rows = [
    { role: 'user', text: `[File #1: "/tmp/report.pdf"]`, timestamp: ISO(t + 900) },
    { role: 'user', text: 'no token here', timestamp: ISO(t + 1000) },
  ];
  assert.equal(attachSessionImageRefs(rows, refs), rows, 'an unmatched set is returned as-is');

  const hit = [{ role: 'user', text: `[Image #2: "${SHA}.png"]`, timestamp: ISO(t + 900) }];
  const enriched = attachSessionImageRefs(hit, refs);
  assert.equal(enriched[0].image_refs.length, 1);
  assert.equal(hit[0].image_refs, undefined, 'the caller’s cached row objects are not mutated');
});

test('a 300 MB prompt completes under the bounded matcher instead of OOM-ing', () => {
  const t = Date.UTC(2026, 10, 8, 4, 1, 7, 866);
  const refs = refsAt(t, { label: '[Image #1]', target: `../../images/${SHA}.png` });
  // Same fixture shape as tests/regex-scan-bound.test.js: build the giant text as a joined
  // ConsString, which any regex op would flatten into a single ~text-sized allocation.
  const parts = Array.from({ length: 300 }, () => 'b'.repeat(1024 * 1024));
  const giant = [`[Image #1: "${SHA}.png"]`, ...parts].join('\n');
  assert.ok(giant.length > SCAN_CAP_CHARS, 'the fixture is above the scan cap');

  const messages = [{ role: 'user', text: giant, timestamp: ISO(t + 900) }];
  const out = attachSessionImageRefs(messages, refs);
  assert.equal(out, messages, 'a past-cap prompt is treated as ordinary content, never scanned');
  assert.equal(out[0].image_refs, undefined);
});
