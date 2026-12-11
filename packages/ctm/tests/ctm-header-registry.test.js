'use strict';

// The `x-ctm-*` header registry is complete.
//
// The relay terminator no
// longer deletes the whole `x-ctm-` NAMESPACE. It passes the browser's own
// application headers (`END_TO_END_CTM_HEADERS`) and keeps stripping everything
// else — an authority header (`AUTHORITY_CTM_HEADERS`) or any name never
// classified (fail-closed). packages/shared/request-provenance.js owns both lists.
//
// This test is the ratchet that keeps them complete: every `x-ctm-…` name a
// browser module mentions in `public/js` must sit in exactly one list, so a new
// browser header cannot ship unclassified. Failing this test means "classify the
// new header (a/b/c for end-to-end, or authority) in packages/shared/request-provenance.js".

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { END_TO_END_CTM_HEADERS, AUTHORITY_CTM_HEADERS } = require('@memda/shared/request-provenance.js');

const CTM_ROOT = path.join(__dirname, '..');
const PUBLIC_JS = path.join(CTM_ROOT, 'public', 'js');
// Any `x-ctm-…` name, in any string/case — the browser sends these as headers.
const CTM_TOKEN_RE = /x-ctm-[a-z0-9-]+/gi;

function jsFilesUnder(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) jsFilesUnder(full, out);
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

// Every distinct `x-ctm-*` name in a source string, lower-cased and sorted.
function ctmTokensIn(source) {
  const found = new Set();
  for (const match of source.matchAll(CTM_TOKEN_RE)) found.add(match[0].toLowerCase());
  return [...found].sort();
}

// The names in `tokens` that NEITHER registry classifies (the checker's verdict).
function unclassifiedTokens(tokens, endToEnd = END_TO_END_CTM_HEADERS, authority = AUTHORITY_CTM_HEADERS) {
  const known = new Set([...endToEnd, ...authority]);
  return tokens.filter((name) => !known.has(name));
}

test('the two registries are lower-case x-ctm-* names and never intersect', () => {
  const endToEnd = new Set(END_TO_END_CTM_HEADERS);
  const overlap = AUTHORITY_CTM_HEADERS.filter((name) => endToEnd.has(name));
  assert.deepStrictEqual(overlap, [], `a header sits in both lists: ${overlap.join(', ')}`);
  // A duplicate inside one list is the same failure mode as an intersection.
  assert.strictEqual(endToEnd.size, END_TO_END_CTM_HEADERS.length, 'END_TO_END has a duplicate');
  assert.strictEqual(new Set(AUTHORITY_CTM_HEADERS).size, AUTHORITY_CTM_HEADERS.length, 'AUTHORITY has a duplicate');
  for (const name of [...END_TO_END_CTM_HEADERS, ...AUTHORITY_CTM_HEADERS]) {
    assert.strictEqual(name, name.toLowerCase(), `${name} is not lower-case`);
    assert.match(name, /^x-ctm-[a-z0-9-]+$/, `${name} is not an x-ctm-* header name`);
  }
});

test('every x-ctm-* literal in public/js is classified exactly once', () => {
  const files = jsFilesUnder(PUBLIC_JS);
  assert.ok(files.length > 0, `public/js has source files (${PUBLIC_JS})`);
  const unclassified = [];
  const seen = new Set();
  for (const file of files) {
    for (const name of ctmTokensIn(fs.readFileSync(file, 'utf8'))) {
      seen.add(name);
      if (!END_TO_END_CTM_HEADERS.includes(name) && !AUTHORITY_CTM_HEADERS.includes(name)) {
        unclassified.push(`${name} (${path.relative(CTM_ROOT, file)})`);
      }
    }
  }
  assert.deepStrictEqual(
    unclassified,
    [],
    `unclassified x-ctm-* headers in public/js: ${unclassified.join(', ')} — classify each in packages/shared/request-provenance.js and mirror it in plugins/relay/src/client.js`,
  );
  // Guard against a silently empty scan: the browser's best-known headers are seen.
  assert.ok(seen.has('x-ctm-csrf'), `the scan saw x-ctm-csrf (seen: ${[...seen].sort().join(', ')})`);
  assert.ok(seen.has('x-ctm-machine'), 'the scan saw x-ctm-machine');
});

test('the checker fails a synthetic new unclassified header', () => {
  const synthetic = "fetch(url, { headers: { 'X-CTM-Brand-New-Header': 'x' } });";
  const tokens = ctmTokensIn(synthetic);
  assert.deepStrictEqual(tokens, ['x-ctm-brand-new-header']);
  assert.deepStrictEqual(unclassifiedTokens(tokens), ['x-ctm-brand-new-header']);
  // ...and a classified name passes the same checker.
  assert.deepStrictEqual(unclassifiedTokens(ctmTokensIn("headers['x-ctm-csrf'] = t;")), []);
  assert.deepStrictEqual(unclassifiedTokens(ctmTokensIn("'X-CTM-Owner-Assert'")), []);
});
