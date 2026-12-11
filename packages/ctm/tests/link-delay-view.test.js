// @test-inputs: ../public/js/core/link-delay-view.js ../public/js/terminal/relay-link-state.js ../public/js/terminal/box-composer.js ../public/m/relay-link-status.js ../public/index.html ../public/m/index.html

'use strict';

// The pure delay-view primitive every slow-link surface reads, pinned row by row with an injected
// clock and the page's per-machine `heard` facts.
//
//   - output heard AFTER the slow frame's ping anchor hides the chip.
//   - no output at all -> `No reply from <box> for N s` at the frame's own reading.
//   - a keystroke after that output re-arms the wait, counted from `typedAt`.
//   - a non-slow state hides on the same render (no dwell).
//   - no tier, or tier `down`, is invisible, as today.
//   - a meta-test: the chip sentence never matches /\d\.\d/, /busy/ or /Slow link/.
//   - 1,000 random frame/heard/now triples: `visible` implies `waitMs >= 1000`, and output heard
//     at/after the anchor with no later keystroke implies `!visible`.
//   - the module loads under node (require) AND installs window.CtmLinkDelayView in a vm context.
//   - the file holds no DOM or timer reference.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const L = require('../public/js/core/link-delay-view.js');
const { SHOW_AT_MS, linkDelayView, linkDelayText, linkDelayComposeHint, linkDelayNeedsTick } = L;

const LABEL = 'box-b';
const T0 = 1_000_000;   // a non-zero injected epoch clock

/** A normalised relay-link-state entry, as relay-link-state.js `normalizeFrame` builds it. */
function entry(extra) {
  return {
    machine: 'box-a', state: 'open', silentForMs: 0, srttMs: 0, cause: '', tier: 'poor',
    heldKeys: 0, receivedAt: T0, ...extra,
  };
}

/** The frames of the incident: a 2.5 s overdue probe on a 5 ms path, the box busy. */
const T3_FRAME = entry({ state: 'slow', silentForMs: 2500, srttMs: 5, rtoMs: 112, cause: 'box-busy', tier: 'poor' });

describe('the delay view, case by case', () => {
  test('output heard after the ping anchor keeps the chip hidden at +7.9 s (the owner\'s complaint)', () => {
    const v = linkDelayView(null, T3_FRAME, T0 + 7900, { heardAt: T0 + 1000, typedAt: T0 - 2500 });
    assert.equal(v.visible, false);
    assert.equal(v.waitMs, 0);
    assert.equal(v.overdueSince, T0 - 2500, 'the slow-entry anchor is kept for the next render');
    assert.equal(linkDelayText(v, LABEL, 0), '');
    assert.equal(linkDelayComposeHint(v, LABEL), '');
    // A hub re-emit moves receivedAt but keeps silentForMs: the drifted anchor (T0+2500) must not re-arm a wait
    // the output already answered, because the kept slow-entry anchor wins.
    const reemit = entry({ state: 'slow', silentForMs: 2500, srttMs: 5, cause: 'box-busy', tier: 'poor', receivedAt: T0 + 5000 });
    const again = linkDelayView(v, reemit, T0 + 9000, { heardAt: T0 + 1000, typedAt: T0 - 2500 });
    assert.equal(again.visible, false, 're-emitted slow frame after output stays hidden');
    assert.equal(again.overdueSince, T0 - 2500);
  });

  test('no output -> "No reply from box-b for 10 s" at T+7.9 s', () => {
    const v = linkDelayView(null, T3_FRAME, T0 + 7900, { heardAt: 0, typedAt: T0 - 2500 });
    assert.equal(v.visible, true);
    assert.equal(v.overdueSince, T0 - 2500);
    assert.equal(v.waitMs, 10_400);
    assert.equal(linkDelayText(v, LABEL, 0), 'No reply from box-b for 10 s');
    assert.equal(linkDelayComposeHint(v, LABEL), 'box-b is slow to answer: type here to send in one go');
    assert.equal(linkDelayNeedsTick(v), true);
  });

  test('a keystroke after the output re-arms the wait, counted from typedAt', () => {
    const heard = { heardAt: T0 + 1000, typedAt: T0 + 1500 };   // typed after what was heard
    const early = linkDelayView(null, T3_FRAME, T0 + 2400, heard);
    assert.equal(early.visible, false, '999 ms after the keystroke is under the 1.0 s floor');
    assert.equal(early.waitMs, 900, 'the wait counts from the keystroke, not the ping');
    assert.equal(linkDelayNeedsTick(early), true, 'an anchored wait keeps the ticker honest');
    const at = linkDelayView(null, T3_FRAME, T0 + 2500, heard);
    assert.equal(at.visible, true, 'exactly 1.0 s after the keystroke');
    assert.equal(linkDelayText(at, LABEL, 0), 'No reply from box-b for 1 s');
  });

  test('a non-slow state hides on the same render (no dwell)', () => {
    const v = linkDelayView(null, entry({ state: 'open', srttMs: 1200, tier: 'poor' }), T0 + 5000);
    assert.equal(v.visible, false, 'an open link never waits, whatever srtt says');
    assert.equal(v.waitMs, 0);
    assert.equal(v.overdueSince, 0);
    assert.equal(linkDelayText(v, LABEL, 0), '');
    assert.equal(linkDelayComposeHint(v, LABEL), '');
    assert.equal(linkDelayNeedsTick(v), false);
  });

  test('no tier, or tier down, is invisible', () => {
    const noTier = linkDelayView(null, entry({ tier: '', state: 'slow', silentForMs: 9000 }), T0 + 9000, { heardAt: 0, typedAt: 0 });
    assert.deepEqual(noTier, { visible: false, waitMs: 0, overdueSince: 0 });
    const down = linkDelayView(null, entry({ tier: 'down', state: 'closed', silentForMs: 9000 }), T0 + 9000);
    assert.deepEqual(down, { visible: false, waitMs: 0, overdueSince: 0 });
    assert.equal(linkDelayText(down, LABEL, 0), '');
  });

  test('the hide is immediate; the anchor is kept across a slow re-emit and the number grows', () => {
    const v1 = linkDelayView(null, T3_FRAME, T0, { heardAt: 0, typedAt: 0 });
    assert.equal(linkDelayText(v1, LABEL, 0), 'No reply from box-b for 2 s');
    // The hub's 1 s re-emit carries the silentForMs recorded at entry: the anchor is kept, not
    // re-stamped, so the printed number advances.
    const rere = entry({ state: 'slow', silentForMs: 2500, srttMs: 5, cause: 'box-busy', tier: 'poor', receivedAt: T0 + 1000 });
    const v2 = linkDelayView(v1, rere, T0 + 1000, { heardAt: 0, typedAt: 0 });
    assert.equal(v2.overdueSince, T0 - 2500, 'the entry anchor is kept');
    assert.equal(linkDelayText(v2, LABEL, 0), 'No reply from box-b for 3 s');
    // The pong lands: a non-slow frame is invisible on the SAME render — no held peak.
    const pong = entry({ state: 'open', srttMs: 317, tier: 'poor' });
    const v3 = linkDelayView(v2, pong, T0 + 1500, { heardAt: 0, typedAt: 0 });
    assert.equal(v3.visible, false);
    assert.equal(linkDelayText(v3, LABEL, 0), '');
  });

  test('held keys ride the sentence when heldKeys > 0', () => {
    const v = linkDelayView(null, entry({ state: 'slow', silentForMs: 4000, srttMs: 5 }), T0, { heardAt: 0, typedAt: 0 });
    assert.equal(linkDelayText(v, LABEL, 3), 'No reply from box-b for 4 s · 3 keystrokes waiting to send');
    assert.equal(linkDelayText(v, LABEL, 1), 'No reply from box-b for 4 s · 1 keystroke waiting to send', 'singular, plain words');
    assert.equal(/keys held|\b1 keys\b/.test(linkDelayText(v, LABEL, 1) + linkDelayText(v, LABEL, 2)), false);
    assert.equal(linkDelayText(v, LABEL, 0), 'No reply from box-b for 4 s');
  });
});

describe('the wording never carries a decimal, "busy" or "Slow link"', () => {
  const frames = [
    entry({ state: 'slow', silentForMs: 2500, srttMs: 5, cause: 'box-busy', tier: 'poor' }),
    entry({ state: 'slow', silentForMs: 2100, srttMs: 5, cause: 'network', tier: 'poor' }),
    entry({ state: 'slow', silentForMs: 4000, srttMs: 5 }),
    entry({ state: 'open', srttMs: 1200, cause: 'network', tier: 'fair' }),
  ];
  const heards = [{ heardAt: 0, typedAt: 0 }, { heardAt: T0, typedAt: 0 }, { heardAt: T0 + 1000, typedAt: T0 + 1500 }];
  test('no view in the table ever matches /\\d\\.\\d/, /busy/ or /Slow link/', () => {
    for (const f of frames) {
      for (const heard of heards) {
        const v = linkDelayView(null, f, T0 + 7900, heard);
        const text = linkDelayText(v, LABEL, 2);
        assert.equal(/\d\.\d/.test(text), false, `no decimal in "${text}"`);
        assert.equal(/busy/.test(text), false, `no "busy" in "${text}"`);
        assert.equal(/Slow link/.test(text), false, `no "Slow link" in "${text}"`);
      }
    }
  });
});

describe('1,000 random frame/heard/now triples', () => {
  test('visible implies waitMs >= 1000, and output heard at/after the anchor with no later keystroke implies !visible', () => {
    const rnd = (n) => Math.floor(Math.random() * n);
    for (let i = 0; i < 1000; i += 1) {
      const receivedAt = T0 + rnd(20_000);
      const silentForMs = rnd(20_000);
      const f = entry({
        state: rnd(2) === 0 ? 'slow' : 'open',
        silentForMs: silentForMs,
        srttMs: rnd(3000),
        tier: ['', 'good', 'fair', 'poor', 'down'][rnd(5)],
        receivedAt: receivedAt,
      });
      const heard = { heardAt: T0 + rnd(20_000), typedAt: T0 + rnd(20_000) };
      const now = T0 + rnd(60_000);
      const v = linkDelayView(null, f, now, heard);

      if (v.visible) {
        assert.ok(v.waitMs >= SHOW_AT_MS, `visible but waitMs=${v.waitMs}`);
        assert.ok(v.overdueSince > 0 && v.overdueSince <= now, 'a visible view has a live anchor');
      }
      // The anchor the module starts from (prev === null), per: receivedAt - silentForMs.
      const anchor0 = Math.max(0, receivedAt - silentForMs);
      if (f.state === 'slow' && anchor0 > 0 && v.visible && heard.typedAt <= heard.heardAt) {
        assert.ok(heard.heardAt < anchor0, 'the ping anchor survives only while nothing was heard after it');
      }
      if (f.state === 'slow' && anchor0 > 0 && heard.heardAt >= anchor0 && heard.typedAt <= heard.heardAt) {
        assert.equal(v.visible, false, 'heard after the ping with no later keystroke is never a wait');
      }
    }
  });
});

describe('the module is pure and dual-mode', () => {
  test('require() yields the API; a vm context installs window.CtmLinkDelayView', () => {
    assert.equal(typeof L.linkDelayView, 'function');
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'core', 'link-delay-view.js'), 'utf8');
    const sandbox = {};
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(src, sandbox, { filename: 'link-delay-view.js' });
    assert.ok(sandbox.window.CtmLinkDelayView, 'window.CtmLinkDelayView is set');
    assert.equal(typeof sandbox.window.CtmLinkDelayView.linkDelayView, 'function');
    assert.equal(sandbox.window.CtmLinkDelayView.SHOW_AT_MS, 1000);
    assert.equal('HIDE_BELOW_MS' in sandbox.window.CtmLinkDelayView, false, 'the hide band is gone');
    assert.equal('DWELL_MS' in sandbox.window.CtmLinkDelayView, false, 'the dwell is gone');
  });

  test('no DOM or timer reference in the module', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'core', 'link-delay-view.js'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.equal(/\bdocument\b/.test(src), false, 'no document');
    assert.equal(/\bsetTimeout\b|\bsetInterval\b|\brequestAnimationFrame\b/.test(src), false, 'no timer');
    assert.equal(/\bDate\b|\bperformance\b/.test(src), false, 'no clock of its own');
    assert.equal(/\blocalStorage\b/.test(src), false, 'no storage');
  });
});

describe('the RTO number is gone from every text builder', () => {
  const root = path.join(__dirname, '..');
  for (const rel of ['public/js/terminal/relay-link-state.js', 'public/m/relay-link-status.js']) {
    test(`${rel} exists and never calls rtoText(`, () => {
      const src = fs.readFileSync(path.join(root, rel), 'utf8');
      assert.ok(src.length > 0, `${rel} exists`);
      assert.equal(/rtoText\s*\(/.test(src), false, 'no rtoText( call survives');
      assert.equal(/\{\s*\(?\s*rtoMs\s*\/\s*1000\s*\)?/.test(src), false, 'rtoMs is never formatted to seconds');
    });
  }
});
