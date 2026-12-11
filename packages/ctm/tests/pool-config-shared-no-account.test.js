'use strict';

// The Machines page shows `no account` for a machine with no Google account of its own, and points
// the owner at the machine that holds one — never the false `own account` an earlier bug printed for
// the pool's own state.
//
// The module is loaded exactly as the sibling pool-config tests load it: require()d directly (it is a
// classic script with a module.exports tail). The presenters are pure over snapshot data — no DOM.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const shared = require('../public/js/pool-config-shared.js');

// A real escaper, exactly as the desktop (escHtml) and the phone (esc) render one.
function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

// The google group: this machine (self, displayName '') holds no account, Box C holds two.
// Self is FIRST, as lib/pool-credentials.js status() always publishes it.
const GOOGLE_GROUP = {
  groupId: 'google',
  label: 'Google accounts',
  shared: false,
  items: [],
  machines: [
    { instanceId: 'member-b', displayName: '', state: 'no_account', code: '', detail: '', ownAccounts: { google: 0, googleReauth: 0 } },
    { instanceId: 'box-c', displayName: 'Box C', state: 'own_account', code: '', detail: '', ownAccounts: { google: 2, googleReauth: 0 } },
  ],
};

test('a no_account machine reads "no account" and names the holder with the Share hint', () => {
  const html = shared.poolCredentialGroupHtml(GOOGLE_GROUP, { escape: escapeHtml });
  assert.match(html, /member-b: no account — turn on Share to use Box C's/);
  // The holder's own chip is unchanged — it does not advertise the fix to itself.
  assert.match(html, /Box C: own account/);
});

test('the chip is the plain word when no machine in the group holds an account', () => {
  const group = {
    groupId: 'google', label: 'Google accounts', shared: false, items: [],
    machines: [{ instanceId: 'member-b', displayName: '', state: 'no_account', code: '', detail: '' }],
  };
  const html = shared.poolCredentialGroupHtml(group, { escape: escapeHtml });
  assert.match(html, /member-b: no account</);
  assert.doesNotMatch(html, /turn on Share/);
});

test('the chip renders the bare "no account" / "unknown" words (never empty)', () => {
  assert.equal(shared.poolCredentialChip({ displayName: 'M', state: 'no_account', code: '' }, escapeHtml), 'M: no account');
  assert.equal(shared.poolCredentialChip({ displayName: 'M', state: 'unknown', code: '' }, escapeHtml), 'M: unknown');
});

test('the holder is the FIRST own_account machine in the group order', () => {
  const group = {
    groupId: 'google', label: 'Google accounts', shared: false, items: [],
    machines: [
      { instanceId: 'member-b', displayName: '', state: 'no_account', code: '', detail: '' },
      { instanceId: 'box-b', displayName: 'Box B', state: 'own_account', code: '', detail: '' },
      { instanceId: 'box-c', displayName: 'Box C', state: 'own_account', code: '', detail: '' },
    ],
  };
  const html = shared.poolCredentialGroupHtml(group, { escape: escapeHtml });
  assert.match(html, /member-b: no account — turn on Share to use Box B's/);
  assert.doesNotMatch(html, /turn on Share to use Box C's/);
});

test('an HTML-significant holder name is escaped', () => {
  const group = {
    groupId: 'google', label: 'Google accounts', shared: false, items: [],
    machines: [
      { instanceId: 'member-b', displayName: '', state: 'no_account', code: '', detail: '' },
      { instanceId: 'x', displayName: '<img>', state: 'own_account', code: '', detail: '' },
    ],
  };
  const html = shared.poolCredentialGroupHtml(group, { escape: escapeHtml });
  assert.match(html, /turn on Share to use &lt;img&gt;'s/);
  assert.doesNotMatch(html, /<img>/);
});
