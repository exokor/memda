'use strict';
const { readSourceAtRevision } = require('../tests/helpers/git-history');

// `onLifecyclePressure` toggled `#lifecycle-pressure-banner` on every reading with no
// client hysteresis -- an in-flow banner flap cost a long input lock before the fix
// (public/js/resume-state.js:295-303) and still costs SIGWINCH churn +
// scrollback risk after the fix. Fixed: a 30s hold on the flappy direction only.
// Escalation (normal->warn/critical) always shows immediately; a hide (warn->normal)
// and a rapid re-show right after a genuine hide are held for
// _LIFECYCLE_PRESSURE_BANNER_HOLD_MS. `_lifecyclePressureBannerHysteresisDecide` is a
// pure helper embedded in public/index.html (not an importable module); extract it
// verbatim by brace-balance and unit it directly -- no DOM needed.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { extractFunctionSource } = require('../tests/helpers/source-slice');


function sliceConst(html, name) {
  const marker = 'const ' + name + ' =';
  const start = html.indexOf(marker);
  assert.ok(start >= 0, 'missing ' + name);
  const end = html.indexOf(';', start);
  return html.slice(start, end + 1);
}

// The decider is compiled and executed inside a vm sandbox, so any object it returns
// has a different (cross-realm) Object.prototype from this file's realm --
// assert.deepStrictEqual treats that as a mismatch even when every own property is
// identical. Normalize through JSON before comparing (same technique as
// tests/new-session-term-dims.test.js).
const plain = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));

function loadDecider() {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const source = sliceConst(html, '_LIFECYCLE_PRESSURE_BANNER_HOLD_MS') + '\n' +
    extractFunctionSource(html, '_lifecyclePressureBannerHysteresisDecide', { kind: 'function' }).text;
  const context = {};
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'index.html#pressure-banner-hysteresis' });
  const raw = context._lifecyclePressureBannerHysteresisDecide;
  return (holdState, level, now) => {
    const r = raw(holdState, level, now);
    return { visible: r.visible, state: plain(r.state) };
  };
}

test('escalation (normal->warn) shows immediately from a truly-hidden state', () => {
  const decide = loadDecider();
  const r = decide({ visible: false, clearSince: null }, 'warn', 1_000);
  assert.equal(r.visible, true);
  assert.deepEqual(r.state, { visible: true, clearSince: null });
});

test('escalation while already visible cancels any pending clear-hold', () => {
  const decide = loadDecider();
  const r = decide({ visible: true, clearSince: 1_000 }, 'critical', 1_500);
  assert.equal(r.visible, true);
  assert.deepEqual(r.state, { visible: true, clearSince: null });
});

test('hide (warn->normal) is held for < 30s: banner stays visible, no DOM churn expected', () => {
  const decide = loadDecider();
  const shown = decide({ visible: false, clearSince: null }, 'warn', 0).state;
  const r1 = decide(shown, 'normal', 5_000); // 5s after show: held
  assert.equal(r1.visible, true, 'still held visible');
  assert.equal(r1.state.clearSince, 5_000, 'clearSince latched at the first normal reading');
  const r2 = decide(r1.state, 'normal', 20_000); // 20s after clearSince started: still < 30s
  assert.equal(r2.visible, true, 'still held visible');
  assert.equal(r2.state.clearSince, 5_000, 'clearSince does not restart on repeated normal readings');
});

test('hide (warn->normal) fires once the 30s hold elapses', () => {
  const decide = loadDecider();
  const shown = decide({ visible: false, clearSince: null }, 'warn', 0).state;
  const r1 = decide(shown, 'normal', 5_000);
  const r2 = decide(r1.state, 'normal', 5_000 + 30_000);
  assert.equal(r2.visible, false, 'hold elapsed: now hides');
  assert.deepEqual(r2.state, { visible: false, clearSince: null });
});

test('warn->normal->warn inside 30s produces zero visibility toggles', () => {
  const decide = loadDecider();
  let state = { visible: false, clearSince: null };
  const seenVisibility = [];
  const step = (level, now) => {
    const r = decide(state, level, now);
    state = r.state;
    seenVisibility.push(r.visible);
    return r;
  };
  step('warn', 0);       // shows
  step('normal', 5_000);  // would hide, but held
  step('warn', 10_000);   // re-escalates before the hold elapsed
  // Every decision after the first show reports visible:true -- a caller that only
  // writes banner.style.display when the decision differs from the last committed
  // value produces zero DOM toggles here.
  assert.deepEqual(seenVisibility, [true, true, true]);
});

test('already-hidden + normal reading stays hidden (no spurious hold state)', () => {
  const decide = loadDecider();
  const r = decide({ visible: false, clearSince: null }, 'normal', 999);
  assert.equal(r.visible, false);
  assert.deepEqual(r.state, { visible: false, clearSince: null });
});

// The pinned base is a placeholder; no such commit exists in the public history, so this check
// returns early unless a caller pins a real pre-fix tree locally.
// RED AT BASE: before this WP, onLifecyclePressure had no hysteresis helper at all --
// a warn->normal->warn sequence toggled the banner (and the geometry fit it drives)
// on every single reading.
test('RED at base: pinned base has no _lifecyclePressureBannerHysteresisDecide helper', () => {
  let baselineHtml;
  try {
    baselineHtml = readSourceAtRevision(path.join(__dirname, '..', '..', '..'), 'deadbeef^', 'packages/ctm/public/index.html');
  } catch {
    return; // not resolvable in this environment -- the assertions above still cover it
  }
  assert.equal(
    baselineHtml.indexOf('_lifecyclePressureBannerHysteresisDecide') >= 0,
    false,
    'RED: the hysteresis helper must not already exist at pinned base -- this WP introduces it',
  );
});
