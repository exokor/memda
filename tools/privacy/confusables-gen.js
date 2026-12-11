#!/usr/bin/env node
'use strict';

// tools/privacy/confusables-gen.js — regenerate tools/privacy/confusables-ascii.json from Unicode's
// UTS #39 confusables.txt (a generator, run once by hand; the JSON it writes is checked in).
//
//   node tools/privacy/confusables-gen.js <path-to-confusables.txt>
//
// Why a generated table and not a dependency: the company gate's `skeleton` view (see
// ./company-normalize.js) has to read a term written with look-alike code points -- a Cyrillic `а`,
// a full-width `ａ`, a mathematical-bold `𝗮` -- as the ASCII text it imitates. TR39's confusables
// table is exactly that mapping; loading the 9,000-line text file at runtime would couple the engine
// to a file the export does not carry, so the ASCII half of the mapping is frozen into JSON beside
// the module that reads it.
//
// What is kept: an entry whose TARGET sequence is entirely printable ASCII (0x20..0x7E). The
// restriction is deliberate -- a skeleton that mapped `1` to `l` (or a Cyrillic letter to another
// Cyrillic letter) would fold unrelated text and manufacture matches the term's own spelling does
// not make. A non-ASCII target is dropped, never followed transitively.
//
// The output object is commit-ready and deterministic:
//   { source, date, sha256, notice, map }
//     source  the input file's basename
//     date    the `# Date: ...` header line's value, verbatim
//     sha256  the sha256 of the input file's exact bytes (a reader can prove which table this is)
//     notice  Unicode's own copyright line, kept because the table is their data
//     map     { '<code point hex, upper-case, >= 4 digits>': '<ascii target>' }
//
// Nothing here touches the network, and nothing in the output names a term.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/** The one file this script writes; it sits beside the module that reads it. */
const OUTPUT_PATH = path.join(__dirname, 'confusables-ascii.json');
const ASCII_PRINTABLE_MIN = 0x20;
const ASCII_PRINTABLE_MAX = 0x7e;

/** A canonical, printable key for one code point: upper-case hex, zero-padded to at least four digits. */
const hexKey = (codePoint) => codePoint.toString(16).toUpperCase().padStart(4, '0');

/** The `# Date: ...` value and Unicode's copyright line, read from the file's own header comments. */
function readHeader(lines) {
  let date = '';
  let notice = '';
  for (const line of lines) {
    if (!line.startsWith('#')) break;
    const body = line.replace(/^#\s*/, '').trim();
    if (date === '' && /^Date:/.test(body)) date = body;
    if (notice === '' && body.includes('©')) notice = body;
  }
  return { date, notice };
}

/** True when every code point of `chars` is printable ASCII -- the restriction this table is for. */
function isAsciiTarget(chars) {
  if (chars.length === 0) return false;
  for (const char of chars) {
    const code = char.codePointAt(0);
    if (code < ASCII_PRINTABLE_MIN || code > ASCII_PRINTABLE_MAX) return false;
  }
  return true;
}

/**
 * The `map` of a confusables.txt text: one entry per data line, when the target is printable ASCII.
 * A data line is `<source> ; <targets...> ; <type>` with '#' starting the comment; the two fields
 * this reader needs are the first two, so a comment that itself contains ';' is harmless.
 */
function buildMap(text) {
  const map = {};
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const fields = line.split(';');
    if (fields.length < 2) continue;
    const source = Number.parseInt(fields[0].trim(), 16);
    const targets = fields[1].trim().split(/\s+/).filter(Boolean)
      .map((hex) => String.fromCodePoint(Number.parseInt(hex, 16)));
    if (!Number.isInteger(source) || Number.isNaN(source)) continue;
    // An ASCII source is never rewritten (`m` -> `rn`, `1` -> `l`, `0` -> `O`): the deny terms are
    // ASCII and are matched as written, so folding ASCII onto other ASCII would make a term unable
    // to match its own skeleton spelling. Only a non-ASCII look-alike is mapped onto ASCII.
    if (source <= 0x7f) continue;
    const target = targets.join('');
    if (!isAsciiTarget(target)) continue;
    map[hexKey(source)] = target;
  }
  return map;
}

/** The whole generated document for one confusables.txt file: header fields, digest and the map. */
function buildDocument(file) {
  const bytes = fs.readFileSync(file);
  const text = bytes.toString('utf8');
  const { date, notice } = readHeader(text.split('\n'));
  return {
    source: path.basename(file),
    date,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    notice,
    map: buildMap(text),
  };
}

/** The exact bytes written to disk: sorted keys, two-space JSON, one trailing newline. */
function render(document) {
  const sorted = {};
  for (const key of Object.keys(document.map).sort()) sorted[key] = document.map[key];
  return `${JSON.stringify({ ...document, map: sorted }, null, 2)}\n`;
}

function main(argv) {
  const input = argv[0];
  if (typeof input !== 'string' || input === '') {
    process.stderr.write('usage: confusables-gen.js <path-to-confusables.txt>\n');
    return 2;
  }
  const document = buildDocument(input);
  fs.writeFileSync(OUTPUT_PATH, render(document));
  process.stdout.write(`confusables-gen: ${Object.keys(document.map).length} ASCII entries `
    + `from ${document.source} (${document.date || 'no date'})\n`);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { buildMap, buildDocument, render, readHeader, isAsciiTarget, OUTPUT_PATH };
