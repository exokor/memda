'use strict';

// @test-inputs: ../public/js/core/owner-waiting-rule.js ../public/js/core/owner-asks-inbox.js ../public/js/core/owner-asks-cards.js ../public/m/owner-asks.js ../lib/idle-notify.js ../public/index.html ../public/m/index.html

// The parity guard. Every owner-"waiting" surface must reach the ONE rule
// (public/js/core/owner-waiting-rule.js) — the desktop pill / popover / sidebar header, the phone
// tile/pill/cards, and the server's waiting-input push — and the bare "is waiting for you" sentence
// the incident was reported over must never come back to any file under public/.
//
// It reads the sources as strings, so it fails the moment one surface is reverted to a bare
// `statusOf(id, s) === 'waiting'` filter that no longer names the rule. Tier: unit (strings only).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const INBOX = read('public/js/core/owner-asks-inbox.js');
const CARDS = read('public/js/core/owner-asks-cards.js');
const PHONE = read('public/m/owner-asks.js');
const IDLE = read('lib/idle-notify.js');

test('the core count unit keeps only owner rows before it subtracts ask coverage', () => {
  // ownerAskUnit resolves the rule and filters through ownerWaitingRows FIRST.
  assert.match(INBOX, /_ownerAskSplitFn\('ownerWaitingRows'\)/, 'the inbox resolves the rule global-first');
  assert.match(INBOX, /const ownerRows = typeof _splitOwnerWaitingRows === 'function'[\s\S]{0,240}for \(const row of ownerRows\)/,
    'ownerAskUnit filters the rows through the rule before it subtracts ask coverage');
});

test('ownerAskPaintNeedsYouHeader carries the rule\'s input fields on every row it pushes', () => {
  // The desktop sidebar header used to hand the popover a bare {id, title, meta}. It must now carry the
  // program annotation, the wait and the reason — else the rule can never name the action and a lane's
  // wait reads as the owner's again.
  assert.match(INBOX, /ownerAskPaintNeedsYouHeader:[\s\S]{0,2400}program: program/,
    'the row map stamps the program annotation');
  assert.match(INBOX, /ownerAskPaintNeedsYouHeader:[\s\S]{0,2400}wait: wait/, 'the row map stamps the wait');
  assert.match(INBOX, /ownerAskPaintNeedsYouHeader:[\s\S]{0,2400}worker: String\(meta\.agentRole/,
    'the row map stamps the worker marker');
});

test('the card renderer reads the rule for its action and why, and filters through the rule', () => {
  assert.match(CARDS, /_oacWaiting\('ownerWaitingRows'\)/, 'the cards module resolves the rows filter');
  assert.match(CARDS, /_oacWaiting\('ownerWaitingVerdict'\)/, 'the cards module resolves the verdict');
  assert.match(CARDS, /function ownerAskSessionCardHtml[\s\S]{0,600}_oacWaitingVerdict\(session\)/,
    'the card reads the verdict for its action/why');
  assert.match(CARDS, /function ownerAskUncoveredSessionIds[\s\S]{0,900}_oacWaitingRows\(needsYouSessions\)/,
    'the uncovered-id set is filtered through the rule');
});

test('the phone row keeps the fields the rule reads, so its count matches the desktop', () => {
  assert.match(PHONE, /function _needsYouRow\(row\)[\s\S]{0,1200}program:/, '_needsYouRow carries the program annotation');
  assert.match(PHONE, /function _needsYouRow\(row\)[\s\S]{0,1200}wait:/, '_needsYouRow carries the wait');
  assert.match(PHONE, /function _needsYouRow\(row\)[\s\S]{0,1200}worker:/, '_needsYouRow carries the worker marker');
  // And the phone counts through the SAME core unit (which is what filters via the rule).
  assert.match(PHONE, /coreOwnerAskUnit|coreFn\('ownerAskUnit'\)/, 'the phone counts through the shared core unit');
});

test('the server waiting-input push gates on the rule and carries its action', () => {
  assert.match(IDLE, /require\('\.\.\/public\/js\/core\/owner-waiting-rule\.js'\)/, 'idle-notify requires the rule');
  // The verdict lives in a module-level helper (keeping checkIdleNotify within its function-size
  // ceiling), called through a `typeof` guard: this file's checkIdleNotify is sliced out and evaled alone
  // by tests/session-status-wait-screen.test.js, a realm with no module-scope bindings.
  assert.match(IDLE, /function ownerWaitingPushVerdict\([\s\S]{0,300}ownerWaitingVerdict\(ownerWaitingRowFor\(/,
    'the helper builds the row and asks the rule');
  assert.match(IDLE, /typeof ownerWaitingPushVerdict === 'function' \? ownerWaitingPushVerdict\([\s\S]{0,200}verdict\.owner === false\) return/,
    'the owner push is skipped for a non-owner wait, through a typeof guard');
  assert.match(IDLE, /notifyWaitingInput\(\{[\s\S]{0,600}action: verdict \? verdict\.action : ''/,
    'the push carries the rule action');
});

test('both client pages load the rule before owner-asks-cards.js', () => {
  // The server's shell list (server/init/12.js) is NOT what the browser loads — each page's own
  // <script> tags are. If a page loads owner-asks-cards.js before the rule, the cards module resolves
  // no rule at call time and a lane's wait reads as the owner's again.
  for (const rel of ['public/index.html', 'public/m/index.html']) {
    const html = read(rel);
    const ruleAt = html.indexOf('js/core/owner-waiting-rule.js');
    const cardsAt = html.indexOf('js/core/owner-asks-cards.js');
    assert.ok(ruleAt !== -1, rel + ' loads owner-waiting-rule.js');
    assert.ok(cardsAt !== -1, rel + ' loads owner-asks-cards.js');
    assert.ok(ruleAt < cardsAt, rel + ' must load owner-waiting-rule.js BEFORE owner-asks-cards.js');
  }
});

test('no file under the client public/ tree still says "is waiting for you"', () => {
  // The OLD card label was the bare sentence. The rule's own action table keeps ONE longer imperative
  // ("Reply: it is waiting for your next prompt"), whose substring is not the sentence — the `\b` after
  // "you" (a word boundary needs a non-word next char) is what tells the two apart, so a re-introduced
  // bare label is caught while the shipped imperative is not.
  const OLD_LABEL = /is waiting for you\b/;
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!/\.(js|html|css|json)$/.test(entry.name)) continue;
      if (OLD_LABEL.test(fs.readFileSync(full, 'utf8'))) offenders.push(path.relative(ROOT, full));
    }
  };
  walk(path.join(ROOT, 'public'));
  assert.deepEqual(offenders, [], `the bare sentence must be gone from public/: ${offenders.join(', ')}`);
});
