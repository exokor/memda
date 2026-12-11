'use strict';
const S = require('../state');


function session(t) {
  const id = 'painted-store-' + (S.seq += 1);
  t.after(() => S.Store.drop(id));
  return { id };
}

// ---- fetch ----
async function withFetch(handler, fn) {
  const original = global.fetch;
  const calls = [];
  global.fetch = (url, init) => { calls.push({ url, init }); return handler(url, init); };
  try { await fn(calls); } finally { global.fetch = original; }
}
function controllerOf(s) { return { sessionId: s.id, _aborters: new Set() }; }
function shapeFixture() {
  const T = ['> Please summarise the release notes for me'];
  for (let i = 0; i < 3; i += 1) T.push(`Paragraph ${i}: the platform team shipped the change on time.`);
  for (let i = 0; i < 9; i += 1) T.push(S.tableRowTranscript(i));
  T.push(''); // the blank row after the table (index 13)
  const answers = Array.from({ length: 40 }, (_, i) => `Answer row ${String(i).padStart(2, '0')}: the values moved by ${i * 3 + 7} steps.`);
  const more = Array.from({ length: 6 }, (_, i) => `Follow-up row ${i}: one more distinct sentence of text.`);
  return { T: T.concat(answers, more), answers, more };
}

// 1,000 generated documents with a fixed seed. The document is a list of rows with distinct ids (0..3 runs of it repeat
// the text of another run); the transcript holds a prefix of it (the whole of it or a few rows less than the screen shows), the
// painted rows and the screen draw a suffix of it with one block re-drawn at another height. The transcript's write time is not
// an input any more, so the fuzz is the proof alone (a `notAfter` the host still sends is ignored).
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let x = Math.imul(a ^ (a >>> 15), 1 | a); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; }; }

// GET /api/session/:id/painted-rows?capture=<int> (lib/api/painted-rows.js).
function paintedRoute(query, hostReply) {
  const { servePaintedRows } = require('../../../lib/api/painted-rows');
  const asked = [];
  const out = {};
  const res = { writeHead(status) { out.status = status; }, end(text) { out.body = JSON.parse(text); } };
  const read = async (sessionId, q) => { asked.push(q); return Object.assign({ known: true, epoch: 2, top: 5, pinned: 0, floor: 0, revision: 4, revisedFrom: null, breaks: [{ at: 3, reason: 'cols' }], from: 0, rows: ['r'] }, hostReply || {}); };
  return servePaintedRows(res, new URL('http://localhost/x?epoch=2&from=0&count=5' + query), 'sess-a', { read, sessionIdRe: /^sess-a$/ }).then(() => ({ out, asked }));
}
exports.session = session;
exports.withFetch = withFetch;
exports.controllerOf = controllerOf;
exports.shapeFixture = shapeFixture;
exports.rng = rng;
exports.paintedRoute = paintedRoute;
