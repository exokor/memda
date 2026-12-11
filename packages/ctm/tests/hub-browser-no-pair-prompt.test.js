'use strict';
// @test-inputs: ../public/

// The hub browser shows NO
// "Pair this browser" prompt anywhere. The three strings that used to NAME the pairing flow must not
// appear in any served file under public/, with exactly two carve-outs:
//   - the one-time pairing page and its module: public/pair-browser.html and public/js/pair-browser.js;
//   - the whole phone bundle public/m/**, whose copy is deliberately unchanged.
//
// This is a source scan: it pins that no desktop surface — popover, grant card, session
// toolbar menu, owner-login page or the app shell — still offers, links to, or names the pairing flow.
// Finding the strings in an ALLOWED file is asserted too, so the carve-out can never silently go stale
// (a deleted pair page would otherwise make the exception vacuous).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const PUBLIC = path.join(__dirname, '..', 'public');

// The exact strings removed from every non-phone desktop surface, plus the
// pair-auto prompts removed: "Pair now" (the
// owner-pair-now toast action) and "Pair with Touch ID" (pair-browser.html's removed button). "not paired
// as the owner" pins the refused-decide line's own copy (its FIRST letter is capitalised), which the surface must
// never carry again.
const FORBIDDEN = ['Pair this browser', "can't approve grants yet", 'can’t approve grants yet', '/pair-browser.html', 'Pair now', 'Pair with Touch ID', 'not paired as the owner'];

// Only text files carry copy; binary assets (png/ico) cannot, and are skipped so the scan stays cheap.
const TEXT_EXT = new Set(['.js', '.mjs', '.cjs', '.json', '.html', '.css', '.svg', '.map', '.md', '.txt']);

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/** The file's path relative to public/, POSIX-separated (e.g. `js/core/owner-asks-inbox.js`). */
function relOf(file) {
  return path.relative(PUBLIC, file).split(path.sep).join('/');
}

/** The two carve-outs: the pairing page + module, and the whole phone bundle. */
function isAllowed(rel) {
  return rel === 'pair-browser.html' || rel === 'js/pair-browser.js' || rel.startsWith('m/');
}

test('no served hub file names or links the pairing flow — only pair-browser.html, js/pair-browser.js and public/m/**', () => {
  const files = walk(PUBLIC).filter((file) => TEXT_EXT.has(path.extname(file).toLowerCase()));
  assert.ok(files.length > 100, 'the scan covers the served tree, not a handful of files');
  const offenders = [];
  for (const file of files) {
    const rel = relOf(file);
    if (isAllowed(rel)) continue;
    const text = fs.readFileSync(file, 'utf8');
    for (const needle of FORBIDDEN) {
      if (text.includes(needle)) offenders.push(rel + '  ⇐  ' + JSON.stringify(needle));
    }
  }
  assert.deepEqual(offenders, [], 'these served files still name the pairing flow:\n  ' + offenders.join('\n  '));
});

test('the carve-out is real — the pairing page and its module still exist and still name the flow', () => {
  const page = path.join(PUBLIC, 'pair-browser.html');
  const module = path.join(PUBLIC, 'js', 'pair-browser.js');
  assert.ok(fs.existsSync(page), 'public/pair-browser.html still exists');
  assert.ok(fs.existsSync(module), 'public/js/pair-browser.js still exists');
  assert.ok(fs.readFileSync(page, 'utf8').includes('/pair-browser.html'), 'the page names its own path');
  assert.ok(fs.readFileSync(module, 'utf8').includes('Pair this browser'), 'the module still carries the flow');
});

test('the pairing page keeps its legacy code-entry flow but offers no Touch ID button', () => {
  const html = fs.readFileSync(path.join(PUBLIC, 'pair-browser.html'), 'utf8');
  assert.ok(!html.includes('Pair with Touch ID'), 'pair-browser.html no longer offers the Touch ID pairing button');
  assert.ok(!html.includes('id="pair-touch"'), 'and its button node is gone');
  assert.ok(html.includes('id="pair-status"'), 'the legacy code-entry flow (its status line) is still there');
});
