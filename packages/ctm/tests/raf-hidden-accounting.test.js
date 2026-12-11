'use strict';

// Report-only rAF accounting for a
// HIDDEN page. Pure/injected — a fake `win` supplies requestAnimationFrame, a fake predicate supplies
// hidden/visible, and a fake stack reader supplies the call sites, so there is no DOM and no real
// frame in this file.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { createRafHiddenAccounting } = require('../public/js/core/raf-hidden-accounting');

const INDEX_HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

function fakeWindow() {
  const held = [];
  const win = {
    requestAnimationFrame(cb) {
      held.push(cb);
      return held.length; // a handle, like the real one
    },
  };
  return { win, held };
}

function accounting(overrides = {}) {
  const h = fakeWindow();
  const api = createRafHiddenAccounting({
    isHidden: () => true,
    captureSite: () => 'app.js:1',
    ...overrides,
  });
  api.install(h.win);
  return { api, ...h };
}

function queue(win, n, site = undefined) {
  for (let i = 0; i < n; i += 1) win.requestAnimationFrame(site === undefined ? () => {} : site);
}

test('the wrapper passes the EXACT callback reference to the original and returns its handle', () => {
  const untouched = fakeWindow();
  const untouchedRaf = untouched.win.requestAnimationFrame;
  const seen = [];
  const inner = {
    requestAnimationFrame(cb) { seen.push(cb); return 'handle-42'; },
  };
  const api = createRafHiddenAccounting({ isHidden: () => false });
  api.install(inner);

  const cb = function realCallSite() {};
  const returned = inner.requestAnimationFrame(cb);
  assert.equal(returned, 'handle-42', 'the original return value (the handle) is preserved');
  assert.equal(seen.length, 1);
  assert.strictEqual(seen[0], cb, 'the callback must be the SAME reference, not a wrapper closure');
  assert.strictEqual(untouched.win.requestAnimationFrame, untouchedRaf, 'only the window passed to install() is patched');
});

test('install() is idempotent — a second install neither double-counts nor re-wraps', () => {
  const h = fakeWindow();
  const api = createRafHiddenAccounting({ isHidden: () => true, captureSite: () => 'app.js:1' });
  api.install(h.win);
  const patched = h.win.requestAnimationFrame;
  api.install(h.win);
  assert.strictEqual(h.win.requestAnimationFrame, patched, 'the second install is a no-op');
  queue(h.win, 3);
  assert.equal(api.snapshot().calls, 3, 'each call is counted exactly once');
});

test('5,000 hidden calls from 40 sites stay bounded by maxSampled / maxSites while counting every call', () => {
  let counter = 0;
  const { api, win } = accounting({ captureSite: () => `site-${(counter += 1) % 40}.js:${counter}` });
  for (let i = 0; i < 5_000; i += 1) win.requestAnimationFrame(() => {});

  const snap = api.snapshot();
  assert.equal(snap.calls, 5_000);
  assert.equal(snap.hiddenCalls, 5_000);
  assert.ok(snap.sampled <= 2_000, `sampled must stay <= 2000, saw ${snap.sampled}`);
  assert.equal(snap.sampled, 2_000, 'the sample budget is spent exactly once');
  assert.ok(snap.sites.length <= 24, `sites must stay <= 24, saw ${snap.sites.length}`);
  assert.equal(snap.sites.length, 24);
  assert.ok(snap.sitesOverflow > 0, `sitesOverflow must report the dropped distinct sites, saw ${snap.sitesOverflow}`);
  const counts = snap.sites.map(([, n]) => n);
  assert.deepEqual(counts, [...counts].sort((a, b) => b - a), 'sites are sorted desc by count');
});

test('visible calls count in `calls` only, never in hiddenCalls or sites', () => {
  let hidden = false;
  const { api, win } = accounting({ isHidden: () => hidden, captureSite: () => 'app.js:7' });
  queue(win, 2);
  hidden = true;
  queue(win, 3);
  hidden = false;
  queue(win, 4);

  const snap = api.snapshot();
  assert.equal(snap.calls, 9);
  assert.equal(snap.hiddenCalls, 3);
  assert.deepEqual(snap.sites, [['app.js:7', 3]]);
  assert.equal(snap.sampled, 3);
});

test('beginEpisode() zeroes every counter and the site table', () => {
  const { api, win } = accounting({ captureSite: () => 'app.js:9' });
  queue(win, 5);
  api.beginEpisode();
  assert.deepEqual(api.snapshot(), { calls: 0, hiddenCalls: 0, sampled: 0, sitesOverflow: 0, sites: [] });
});

test('a throwing isHidden or captureSite never throws out of requestAnimationFrame', () => {
  const { api, win } = accounting({
    isHidden: () => { throw new Error('predicate blew up'); },
  });
  assert.doesNotThrow(() => win.requestAnimationFrame(() => {}));
  assert.equal(api.snapshot().calls, 1, 'the call is still counted');
  assert.equal(api.snapshot().hiddenCalls, 0, 'a throwing predicate is treated as "not hidden"');

  const second = accounting({
    captureSite: () => { throw new Error('stack blocked'); },
  });
  assert.doesNotThrow(() => queue(second.win, 2));
  assert.equal(second.api.snapshot().hiddenCalls, 2);
  assert.deepEqual(second.api.snapshot().sites, [['', 2]], 'an unreadable site lands in the empty bucket');
});

test('a site string longer than 80 chars is truncated to 80', () => {
  const long = `x${'y'.repeat(200)}.js:12`;
  const { api, win } = accounting({ captureSite: () => long });
  queue(win, 1);
  assert.equal(api.snapshot().sites[0][0].length, 80);
});

test('maxSites 0 keeps no sites but still counts, and reports every distinct site as overflow', () => {
  const { api, win } = accounting({ maxSites: 0, captureSite: () => 'app.js:3' });
  queue(win, 4);
  const snap = api.snapshot();
  assert.equal(snap.hiddenCalls, 4);
  assert.deepEqual(snap.sites, []);
  // sitesOverflow is now "distinct sites not shown" (reservoir), not "calls that
  // fell past the budget". One distinct site exists ('app.js:3'), maxSites is 0, so one site is
  // hidden from the table.
  assert.equal(snap.sitesOverflow, 1);
});

// ---------------------------------------------------------------------------------------------
// Primary evidence:
// the sampler must cover the WHOLE hidden episode and must keep the <line> of a versioned script.
// ---------------------------------------------------------------------------------------------

test('a storm that starts late is still attributed — the sample is a reservoir over the whole episode', () => {
  let n = 0;
  const { api, win } = accounting({
    maxSampled: 100,
    random: () => 0,
    captureSite: () => {
      n += 1;
      return n <= 100 ? 'A:1' : 'B:2';
    },
  });
  queue(win, 150);

  const snap = api.snapshot();
  assert.equal(snap.hiddenCalls, 150);
  assert.equal(snap.sampled, 100);
  const late = snap.sites.find(([site]) => site === 'B:2');
  assert.ok(late, `the late site must appear in the sample, saw ${JSON.stringify(snap.sites)}`);
  assert.ok(late[1] >= 1, 'the late site must carry >= 1 sampled call');
});

test('the site keeps its <line> when the script URL carries ?v=<epoch>', () => {
  const { api, win } = accounting({
    captureSite: undefined,
    readStack: () => 'Error\n    at fn (http://h:3456/js/x.js?v=abc:5800:12)',
  });
  queue(win, 1);
  assert.equal(api.snapshot().sites[0][0], '/js/x.js:5800');
});

test('an inline index.html frame keeps its line too', () => {
  const { api, win } = accounting({
    captureSite: undefined,
    readStack: () => 'Error\n    at fn (http://h:3456/index.html:28525:9)',
  });
  queue(win, 1);
  assert.equal(api.snapshot().sites[0][0], '/index.html:28525');
});

test('with a real RNG every site is present and within 0.05 of its uniform share (3 runs)', () => {
  for (let run = 1; run <= 3; run += 1) {
    let n = 0;
    let draws = 0;
    const { api, win } = accounting({
      maxSampled: 2000,
      random: () => {
        draws += 1;
        return Math.random();
      },
      captureSite: () => {
        const i = n % 10;
        n += 1;
        return `S${i}:1`;
      },
    });
    queue(win, 100_000);

    const snap = api.snapshot();
    assert.equal(snap.hiddenCalls, 100_000);
    assert.equal(snap.sampled, 2000);
    assert.equal(draws, 100_000 - 2000, `run ${run}: the RNG must be consulted once per call past the fill`);
    assert.equal(snap.sites.length, 10, `run ${run}: all ten sites must be present`);
    for (let i = 0; i < 10; i += 1) {
      const entry = snap.sites.find(([site]) => site === `S${i}:1`);
      assert.ok(entry, `run ${run}: site S${i}:1 missing from ${JSON.stringify(snap.sites)}`);
      const share = entry[1] / snap.sampled;
      assert.ok(
        Math.abs(share - 0.1) <= 0.05,
        `run ${run}: S${i}:1 share ${share.toFixed(4)} must be within 0.05 of 0.10`,
      );
    }
  }
});

test('the reservoir reads far fewer stacks than the raw hidden-call count', () => {
  let reads = 0;
  const { api, win } = accounting({
    maxSampled: 2000,
    random: Math.random,
    captureSite: () => {
      reads += 1;
      return 'app.js:1';
    },
  });
  queue(win, 100_000);

  const bound = 2000 * (1 + Math.log(100_000 / 2000)) * 1.5;
  assert.equal(api.snapshot().hiddenCalls, 100_000);
  assert.ok(reads < bound, `captureSite invocations must stay under ${Math.round(bound)}, saw ${reads}`);
});

test('maxSampled 0 samples nothing but still counts every hidden call', () => {
  let reads = 0;
  let draws = 0;
  const { api, win } = accounting({
    maxSampled: 0,
    random: () => {
      draws += 1;
      return 0;
    },
    captureSite: () => {
      reads += 1;
      return 'app.js:1';
    },
  });
  queue(win, 25);
  const snap = api.snapshot();
  assert.equal(snap.hiddenCalls, 25);
  assert.equal(snap.sampled, 0);
  assert.deepEqual(snap.sites, []);
  assert.equal(reads, 0, 'a zero sample budget must not read a single stack');
  assert.equal(draws, 0, 'a zero sample budget must not even draw');
});

test('a random seam that throws or returns a non-number never throws out of requestAnimationFrame', () => {
  const throwing = accounting({
    maxSampled: 1,
    random: () => { throw new Error('rng blew up'); },
    captureSite: () => 'app.js:1',
  });
  assert.doesNotThrow(() => queue(throwing.win, 5));
  assert.equal(throwing.api.snapshot().hiddenCalls, 5);
  assert.equal(throwing.api.snapshot().sampled, 1, 'the first call still fills the reservoir');
  assert.deepEqual(throwing.api.snapshot().sites, [['app.js:1', 1]], 'a throwing rng means "no replacement"');

  const nan = accounting({
    maxSampled: 1,
    random: () => 'nope',
    captureSite: () => 'app.js:2',
  });
  assert.doesNotThrow(() => queue(nan.win, 5));
  assert.equal(nan.api.snapshot().hiddenCalls, 5);
  assert.deepEqual(nan.api.snapshot().sites, [['app.js:2', 1]], 'a non-number rng means "no replacement"');
});

test('install() on a window without requestAnimationFrame is a silent no-op', () => {
  const api = createRafHiddenAccounting({ isHidden: () => true });
  assert.doesNotThrow(() => api.install({}));
  assert.doesNotThrow(() => api.install(null));
  assert.deepEqual(api.snapshot().calls, 0);
});

test('the default captureSite reads a "<file>:<line>" frame from this module and stays within 80 chars', () => {
  // No captureSite seam: the real Error.stack reader runs. Its own frames must be skipped, so the
  // first reported frame is THIS test file.
  const { api, win } = accounting({ captureSite: undefined });
  queue(win, 1);
  const [site] = api.snapshot().sites[0];
  assert.ok(site.length > 0 && site.length <= 80, `site must be a bounded non-empty string, saw "${site}"`);
  assert.match(site, /raf-hidden-accounting\.test\.js:\d+$/, 'the first non-module frame is the caller');
});

test('the module exports exactly the documented surface', () => {
  const api = createRafHiddenAccounting({ isHidden: () => false });
  assert.deepEqual(Object.keys(api).sort(), ['beginEpisode', 'install', 'snapshot']);
});

test('wiring: the SHIPPED index.html inline init installs the module on the page window', () => {
  const initSource = /<script>(window\.__ctmRafHidden[\s\S]*?)<\/script>/.exec(INDEX_HTML)?.[1];
  assert.ok(initSource, 'index.html must carry the inline install script');
  const held = [];
  const win = {
    CTMRafHiddenAccounting: require('../public/js/core/raf-hidden-accounting'),
    requestAnimationFrame(cb) { held.push(cb); return held.length; },
  };
  const document = { hidden: true };
  new Function('window', 'document', initSource)(win, document);

  assert.ok(win.__ctmRafHidden, 'the inline script must publish the instance on window');
  assert.equal(held.length, 0, 'installing must not itself queue a frame');
  win.requestAnimationFrame(() => {});
  win.requestAnimationFrame(() => {});
  assert.equal(win.__ctmRafHidden.snapshot().hiddenCalls, 2, 'calls made while document.hidden count');

  win.__ctmRafHidden.beginEpisode();
  assert.equal(win.__ctmRafHidden.snapshot().hiddenCalls, 0, 'beginEpisode() starts a fresh episode');

  document.hidden = false;
  win.requestAnimationFrame(() => {});
  assert.deepEqual(win.__ctmRafHidden.snapshot(), { calls: 1, hiddenCalls: 0, sampled: 0, sitesOverflow: 0, sites: [] });
});
