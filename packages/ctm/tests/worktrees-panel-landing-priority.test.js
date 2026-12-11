'use strict';

// A landing-queue row for a `high` job carries a `[data-landing-priority="high"]` tag whose
// text is the level and whose title is the reason; an `urgent` row tags too (no title when the job
// carries no reason); a `normal` row (or a job with no `priority` at all) renders no tag.
//
// Loaded the way tests/worktree-ui.test.js loads the panel helpers: read the real client file and
// evaluate it in a vm context with a DOM (tests/helpers/mr-dom-shim.js), installed in before() and
// restored in after() — never at module top level.

const assert = require('assert');
const test = require('node:test');
const vm = require('vm');
const shim = require('./helpers/mr-dom-shim.js');

const { captureFrontendProgram, runFrontendProgram } = require('../bin/frontend-source');

// mr-dom-shim elements expose appendChild but not the multi-argument Element.append() the panel's
// row uses (`row.append(position, label)`), so wrap its factory rather than edit the shared helper.
function createDocument() {
  return {
    createElement(tag) {
      const el = shim.createElement(tag);
      if (typeof el.append !== 'function') {
        el.append = function append(...nodes) { for (const node of nodes) el.appendChild(node); };
      }
      return el;
    },
  };
}

function collectDescendants(node, predicate, out = []) {
  for (const child of node.children || []) {
    if (predicate(child)) out.push(child);
    collectDescendants(child, predicate, out);
  }
  return out;
}

function jobRows(block) {
  return collectDescendants(block, (node) => typeof node.getAttribute === 'function' && node.getAttribute('data-landing-job') != null);
}

function priorityTag(row) {
  return collectDescendants(row, (node) => typeof node.getAttribute === 'function' && node.getAttribute('data-landing-priority') != null)[0] || null;
}

let savedDocument;
let savedWindow;
let panel;

test.before(async () => {
  savedDocument = globalThis.document;
  savedWindow = globalThis.window;
  shim.installDocument();
  globalThis.document = createDocument();
  globalThis.window = { document: globalThis.document };
  const context = { document: globalThis.document, window: globalThis.window, console };
  vm.createContext(context);
  runFrontendProgram(await captureFrontendProgram('js/app/worktrees-panel.js'), context);
  panel = context;
});

test.after(() => {
  if (savedDocument === undefined) delete globalThis.document; else globalThis.document = savedDocument;
  if (savedWindow === undefined) delete globalThis.window; else globalThis.window = savedWindow;
});

test('high/urgent landing rows carry a level tag, normal rows do not', () => {
  assert.equal(typeof panel._wtLandingRepoBlock, 'function', 'the panel exposes _wtLandingRepoBlock');

  const status = {
    queue: { order: ['j-normal', 'j-high', 'j-urgent'], depth: 3 },
    jobs: [
      { id: 'j-normal', branch: 'feat/normal', state: 'queued', priority: 'normal', priorityReason: null },
      { id: 'j-high', branch: 'feat/high', state: 'queued', priority: 'high', priorityReason: 'unblocks main' },
      { id: 'j-urgent', branch: 'feat/urgent', state: 'queued', priority: 'urgent', priorityReason: null },
    ],
  };

  const block = panel._wtLandingRepoBlock('/repo', status);
  const rows = jobRows(block);
  assert.deepEqual(rows.map((row) => row.getAttribute('data-landing-job')), ['j-normal', 'j-high', 'j-urgent']);

  const normalTag = priorityTag(rows[0]);
  assert.equal(normalTag, null, 'a normal job renders no priority tag');

  const highTag = priorityTag(rows[1]);
  assert.ok(highTag, 'a high job renders a priority tag');
  assert.equal(highTag.getAttribute('data-landing-priority'), 'high');
  assert.equal(highTag.textContent, 'high');
  assert.equal(highTag.title, 'unblocks main');

  const urgentTag = priorityTag(rows[2]);
  assert.ok(urgentTag, 'an urgent job renders a priority tag');
  assert.equal(urgentTag.getAttribute('data-landing-priority'), 'urgent');
  assert.equal(urgentTag.textContent, 'urgent');
  assert.equal(urgentTag.title || '', '', 'no title when the job carries no reason');

  // The tag is appended after the branch label, never in place of it.
  assert.equal(rows[1].children[0].textContent, '#2');
  assert.equal(rows[1].children[1].textContent, 'feat/high');
  assert.equal(rows[1].children[2], highTag);
});

test('a job with no priority field renders no tag', () => {
  const status = {
    queue: { order: ['j-plain'], depth: 1 },
    jobs: [{ id: 'j-plain', branch: 'feat/plain', state: 'queued' }],
  };
  const block = panel._wtLandingRepoBlock('/repo', status);
  const rows = jobRows(block);
  assert.equal(rows.length, 1);
  assert.equal(priorityTag(rows[0]), null, 'an absent priority renders no tag');
});
