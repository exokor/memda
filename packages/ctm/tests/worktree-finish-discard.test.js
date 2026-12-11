'use strict';
// @test-inputs: ../public/js/app/worktree-delete.js ../public/index.html ../public/js/index/
// The finish gate's
// Discard IS the one confirmation. The button calls wtFinishDiscard() directly — it deletes the
// worktree and its branch (forced) and never opens the second "Delete Worktree" modal — keeps
// progress on the button, reports a failure as a toast, and leaves the finish modal open.
//
// The classic programs are loaded the way the existing worktree client tests load them
// (bin/frontend-source captureFrontendProgram/runFrontendProgram), so the served split program is
// exercised as a page sees it: one shared VM global scope, real declarations.

const { test, describe, before } = require('node:test');
const assert = require('node:assert');
const fsp = require('node:fs');
const path = require('node:path');

const { captureFrontendProgram, runFrontendProgram } = require('../bin/frontend-source');

let panelProgram;
let deleteProgram;
let html;

before(async () => {
  [panelProgram, deleteProgram] = await Promise.all([
    captureFrontendProgram('js/app/worktrees-panel.js'),
    captureFrontendProgram('js/app/worktree-delete.js'),
  ]);
  html = fsp.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
});

// The Discard control as the page ships it: the onclick the browser would run and the visible text.
function discardButtonMarkup() {
  const tag = html.match(/<button[^>]*id="wt-finish-delete-btn"[^>]*>([^<]*)<\/button>/);
  assert.ok(tag, 'index.html has a #wt-finish-delete-btn button');
  const onclick = (tag[0].match(/onclick="([^"]*)"/) || [])[1];
  return { onclick, text: tag[1] };
}

function stubElement(id) {
  return {
    id,
    textContent: '',
    value: '',
    checked: false,
    disabled: false,
    style: {},
    children: [],
    get firstChild() { return this.children[0] || null; },
    appendChild(child) { this.children.push(child); return child; },
    append(...nodes) { for (const node of nodes) this.children.push(node); },
    removeChild(child) { this.children = this.children.filter((entry) => entry !== child); return child; },
    setAttribute() {},
    getAttribute() { return null; },
    classList: {
      hidden: false,
      removed: [],
      added: [],
      remove(name) { this.removed.push(name); if (name === 'hidden') this.hidden = false; },
      add(name) { this.added.push(name); if (name === 'hidden') this.hidden = true; },
      contains(name) { return name === 'hidden' ? this.hidden : false; },
    },
  };
}

function loadFinishGate(options = {}) {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, stubElement(id));
    return elements.get(id);
  }
  const toasts = [];
  const closedModals = [];
  const refreshes = [];
  const requests = [];
  const queued = (options.responses || []).slice();

  const fixtures = {};
  const context = {
    state: { token: 'test-token' },
    _wtCache: { repoRoot: '/repo', items: [] },
    _wtModalState: { branch: '', name: '', mode: null, cwd: '', namespace: 'claude' },
    document: {
      getElementById: element,
      querySelector() { return element('wt-delete-cancel'); },
      createElement(tagName) { const el = stubElement('<' + tagName + '>'); el.tagName = tagName; return el; },
    },
    setInterval: () => 0,
    clearInterval: () => {},
    toast(message, opts) { toasts.push({ message, opts }); },
    closeModal(id) {
      closedModals.push(id);
      const modal = element(id);
      if (modal) modal.classList.hidden = true;
      return undefined;
    },
    loadWorktreesPanel(...args) { refreshes.push(args); return Promise.resolve(); },
    navTo(target) { closedModals.push('nav:' + target); },
    async fetch(url, opts) {
      requests.push({ url, method: (opts || {}).method || 'GET' });
      // The modal hides itself on closeModal, exactly as the real page does.
      const next = queued.shift();
      if (!next) throw new Error('unexpected worktree fetch: ' + url);
      if (typeof next === 'function') return next();
      return { ok: next.ok !== false, status: next.status || 200, json: async () => next.body || {} };
    },
  };
  Object.assign(fixtures, context);
  runFrontendProgram(panelProgram, context);
  runFrontendProgram(deleteProgram, context);
  // The programs declare their own page globals at load; keep the fixture values the test set up
  // (the same retain-the-collaborators step the existing worktree client tests use).
  Object.assign(context, fixtures);
  return { context, elements, element, toasts, closedModals, refreshes, requests };
}

const BRANCH = 'fix/wt-discard';
const WT_PATH = '/repo/.claude/worktrees/wt-discard';

function openGate(ctx, msg = {}) {
  const row = {
    branch: msg.branch || BRANCH,
    worktreeName: 'wt-discard',
    path: WT_PATH,
    state: 'ahead',
    ahead: msg.unmergedCommits || 0,
    unmergedCommits: msg.unmergedCommits || 0,
    trackedDirtyFiles: msg.trackedDirtyFiles || 0,
    dirtyFiles: msg.trackedDirtyFiles || 0,
  };
  ctx.context._wtCache.items = [row];
  ctx.context.openWorktreeFinishGate(Object.assign({
    branch: BRANCH, worktreeName: 'wt-discard', worktreePath: WT_PATH, type: 'worktree-finish-gate',
  }, msg), row);
  ctx.element('wt-delete-modal').classList.hidden = true; // the panel's own modal ships hidden
  return ctx;
}

describe('finish gate Discard', () => {
  test('the shipped Discard button calls wtFinishDiscard() directly, and that handler is the page global', () => {
    const { onclick, text } = discardButtonMarkup();
    assert.strictEqual(onclick, 'wtFinishDiscard()', 'Discard goes straight to the delete, not through wtFinishAction');
    // Raw markup: the entity is what index.html ships, and it renders as "Discard worktree & branch".
    assert.strictEqual(text, 'Discard worktree &amp; branch');
    const ctx = loadFinishGate();
    assert.strictEqual(typeof ctx.context.wtFinishDiscard, 'function');
    assert.strictEqual(typeof ctx.context.wtFinishAction, 'function', 'the other three gate actions are untouched');
  });

  test('Discard sends ONE forced DELETE with the branch, the path and the repo cwd — and never opens the Delete modal', async () => {
    const ctx = openGate(loadFinishGate({ responses: [{ ok: true, status: 200, body: { ok: true } }] }), { unmergedCommits: 3 });
    await ctx.context.wtFinishDiscard(); // what the button's onclick names
    assert.strictEqual(ctx.requests.length, 1);
    assert.strictEqual(ctx.requests[0].method, 'DELETE');
    const url = ctx.requests[0].url;
    assert.ok(url.startsWith('/api/worktrees/wt-discard?'), url);
    assert.match(url, /[?&]delete_branch=1/);
    assert.match(url, /[?&]force=true/);
    assert.match(url, /[?&]path=%2Frepo%2F\.claude%2Fworktrees%2Fwt-discard/);
    assert.match(url, /[?&]cwd=%2Frepo/);
    assert.strictEqual(url.includes('undefined'), false);
    assert.deepStrictEqual(ctx.element('wt-delete-modal').classList.removed, [], 'the second Delete Worktree modal is never opened');
    assert.strictEqual(ctx.element('wt-delete-modal').classList.hidden, true, 'and it stays hidden');
    assert.strictEqual(ctx.context._wtModalState.mode, null, 'the panel delete modal state is untouched');
  });

  test('while in flight every finish button is disabled and Discard reads Deleting…', async () => {
    let release;
    const pending = new Promise((resolve) => { release = resolve; });
    const ctx = openGate(loadFinishGate({ responses: [() => pending] }));
    const run = ctx.context.wtFinishDiscard();
    await Promise.resolve();
    for (const id of ['wt-finish-keep-btn', 'wt-finish-delete-btn', 'wt-finish-pr-btn', 'wt-finish-merge-btn']) {
      assert.strictEqual(ctx.element(id).disabled, true, id + ' is disabled while the delete runs');
    }
    assert.strictEqual(ctx.element('wt-finish-delete-btn').textContent, 'Deleting…');
    assert.strictEqual(ctx.element('wt-finish-modal').classList.hidden, false, 'the finish modal stays open');
    release({ ok: true, status: 200, json: async () => ({ ok: true }) });
    await run;
  });

  test('success closes the modal, toasts the name and refreshes the panel', async () => {
    const ctx = openGate(loadFinishGate({ responses: [{ ok: true, status: 200, body: { ok: true } }] }));
    await ctx.context.wtFinishDiscard();
    assert.ok(ctx.closedModals.includes('wt-finish-modal'));
    assert.strictEqual(ctx.toasts.length, 1);
    assert.strictEqual(ctx.toasts[0].message, 'Deleted worktree: wt-discard');
    assert.strictEqual(ctx.toasts[0].opts.type, 'success');
    assert.strictEqual(ctx.refreshes.length, 1);
  });

  test('a 409 WORKTREE_SESSION_CLOSING becomes an error toast, the modal stays open and the buttons come back', async () => {
    const body = {
      code: 'WORKTREE_SESSION_CLOSING',
      sessionId: 'box-a',
      error: 'Session box-a is still shutting down; try Delete again in a few seconds.',
    };
    const ctx = openGate(loadFinishGate({ responses: [{ ok: false, status: 409, body }] }), { unmergedCommits: 1 });
    await ctx.context.wtFinishDiscard();
    assert.strictEqual(ctx.toasts.length, 1);
    assert.strictEqual(ctx.toasts[0].message, 'Delete failed: ' + body.error);
    assert.strictEqual(ctx.toasts[0].opts.type, 'error');
    assert.strictEqual(ctx.toasts[0].opts.key, 'wt-finish-discard');
    assert.strictEqual(ctx.element('wt-finish-modal').classList.hidden, false, 'the modal stays open');
    for (const id of ['wt-finish-keep-btn', 'wt-finish-delete-btn', 'wt-finish-pr-btn', 'wt-finish-merge-btn']) {
      assert.strictEqual(ctx.element(id).disabled, false, id + ' is re-enabled');
    }
    assert.strictEqual(ctx.element('wt-finish-delete-btn').textContent, 'Discard worktree & branch');
    assert.strictEqual(ctx.closedModals.length, 0);
  });

  test('a 409 WORKTREE_IN_USE reports the server error text under the same key', async () => {
    const body = { code: 'WORKTREE_IN_USE', sessionId: 'live1', error: 'Worktree in use by session: coding-2' };
    const ctx = openGate(loadFinishGate({ responses: [{ ok: false, status: 409, body }] }));
    await ctx.context.wtFinishDiscard();
    assert.strictEqual(ctx.toasts.length, 1);
    assert.strictEqual(ctx.toasts[0].message, 'Delete failed: Worktree in use by session: coding-2');
    assert.strictEqual(ctx.toasts[0].opts.key, 'wt-finish-discard');
    assert.strictEqual(ctx.element('wt-finish-modal').classList.hidden, false);
  });

  test('a thrown (network) failure is reported the same way', async () => {
    const ctx = openGate(loadFinishGate({ responses: [() => { throw new Error('network down'); }] }));
    await ctx.context.wtFinishDiscard();
    assert.strictEqual(ctx.toasts.length, 1);
    assert.strictEqual(ctx.toasts[0].message, 'Delete failed: network down');
    assert.strictEqual(ctx.toasts[0].opts.key, 'wt-finish-discard');
    assert.strictEqual(ctx.element('wt-finish-modal').classList.hidden, false);
    assert.strictEqual(ctx.element('wt-finish-delete-btn').disabled, false);
  });

  test('a detached finish modal reports the failure as a toast with its own key', async () => {
    const ctx = openGate(loadFinishGate({
      responses: [{ ok: false, status: 409, body: { code: 'WORKTREE_IN_USE', error: 'Worktree in use by session: coding-2' } }],
    }));
    ctx.element('wt-finish-modal').classList.hidden = true; // closed while the request was in flight
    await ctx.context.wtFinishDiscard();
    assert.strictEqual(ctx.toasts.length, 1);
    assert.strictEqual(ctx.toasts[0].message, 'Delete failed: Worktree in use by session: coding-2');
    assert.strictEqual(ctx.toasts[0].opts.type, 'error');
    assert.strictEqual(ctx.toasts[0].opts.key, 'wt-finish-detached');
  });

  test('the panel Delete flow still goes through the shared request (unchanged behaviour)', async () => {
    const ctx = loadFinishGate({ responses: [{ ok: true, status: 200, body: { ok: true } }] });
    ctx.context._wtModalState = { branch: BRANCH, name: 'wt-discard', worktreeName: 'wt-discard', path: WT_PATH, mode: 'delete', cwd: '/repo' };
    ctx.element('wt-delete-branch').checked = true;
    ctx.element('wt-delete-unmerged').style.display = 'none'; // the guard as the markup ships it
    await ctx.context.submitDeleteWorktree();
    assert.strictEqual(ctx.requests.length, 1);
    assert.match(ctx.requests[0].url, /^\/api\/worktrees\/wt-discard\?token=test-token&delete_branch=1&path=/);
    assert.strictEqual(ctx.requests[0].url.includes('&force=true'), false, 'a panel delete is not forced unless the guard is visible');
    assert.ok(ctx.closedModals.includes('wt-delete-modal'));
    assert.strictEqual(ctx.toasts.length, 1);
    assert.strictEqual(ctx.toasts[0].message, 'Deleted worktree: wt-discard');
    assert.strictEqual(ctx.toasts[0].opts.type, 'success');
  });

  test('an unresolvable worktree sends nothing and points the owner at the panel', async () => {
    const ctx = loadFinishGate();
    ctx.context._wtCache.items = [];
    ctx.context._wtResolveWorktreeForGate = async () => null; // force the "cannot resolve" path
    ctx.context._wtFinishGateState = { msg: { branch: BRANCH }, wt: { branch: BRANCH, unmergedCommits: 0 } };
    await ctx.context.wtFinishDiscard();
    assert.strictEqual(ctx.requests.length, 0);
    assert.strictEqual(ctx.toasts.length, 1);
    assert.strictEqual(ctx.toasts[0].message, 'Open Worktrees to finish this branch');
    assert.strictEqual(ctx.toasts[0].opts.type, 'warning');
    assert.deepStrictEqual(ctx.element('wt-delete-modal').classList.removed, [], 'still no second modal');
  });
});
