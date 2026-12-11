'use strict';

// ONE deduped "tool unavailable" notification, naming the cause and the one fix step.
//
// Unit tier: the clock, both sinks, the machine name, the session title and the store are injected, so
// nothing here opens a port, boots a server, reads the real data dir or touches the network. The one
// case that goes through a REAL file uses a sync file store under a temp dir (a test may use sync fs;
// the module itself may not) and re-requires the module to simulate a CTM restart.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const needNotify = require('../lib/local-browser/need-notify');

const MACHINE = 'box-test-1';
const HUB = 'hub-test-1';

// A sync, file-backed store with the module's own `{load, save}` shape — the restart seam.
function fileStore(file) {
  return {
    load() {
      try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* expected: no file yet, first run */ return {}; }
    },
    save(payload) { fs.writeFileSync(file, JSON.stringify(payload)); },
  };
}

// A recording `notifyMobile`: the phone sink the cases count.
function recorder() {
  const calls = [];
  return { calls, notifyMobile: (event) => { calls.push(event); } };
}

// An in-memory store with the module's `{load, save}` shape: a unit test must never fall through to the
// real data-dir JSON file (the restart tests below deliberately pass a file-backed store instead).
function memoryStore() {
  let payload = {};
  return { load: () => payload, save: (next) => { payload = next; } };
}

function setup(overrides = {}) {
  const rec = recorder();
  needNotify._resetForTests();
  needNotify.configure({
    now: () => overrides.at || 1_700_000_000_000,
    machine: MACHINE,
    notifyMobile: rec.notifyMobile,
    store: memoryStore(),
    ...overrides,
  });
  return rec;
}

describe('need-notify · the dedupe', () => {
  test('three needs with the same code inside 12 h → one notify, counter 3', () => {
    const base = 1_700_000_000_000;
    let now = base;
    const rec = recorder();
    needNotify._resetForTests();
    needNotify.configure({ now: () => now, machine: MACHINE, notifyMobile: rec.notifyMobile, store: memoryStore() });

    const first = needNotify.reportNeed({ code: 'local_browser_missing', source: 'door' });
    now = base + 1 * 60 * 60 * 1000;
    const second = needNotify.reportNeed({ code: 'local_browser_missing', source: 'door' });
    now = base + 11 * 60 * 60 * 1000;
    const third = needNotify.reportNeed({ code: 'local_browser_missing', source: 'cli' });

    assert.equal(rec.calls.length, 1, 'exactly one phone notify for the window');
    assert.equal(first.sent, true);
    assert.equal(first.count, 1);
    assert.equal(second.sent, false);
    assert.equal(second.count, 2);
    assert.equal(third.sent, false);
    assert.equal(third.count, 3, 'the stored row counts every repeat');
    assert.equal(first.key, `tool_unavailable:${MACHINE}:local_browser_missing`);
  });

  test('a need past the 12 h window sends again', () => {
    const base = 1_700_000_000_000;
    let now = base;
    const rec = recorder();
    needNotify._resetForTests();
    needNotify.configure({ now: () => now, machine: MACHINE, notifyMobile: rec.notifyMobile, store: memoryStore() });

    needNotify.reportNeed({ code: 'local_browser_missing' });
    now = base + 12 * 60 * 60 * 1000 + 1;
    const again = needNotify.reportNeed({ code: 'local_browser_missing' });

    assert.equal(rec.calls.length, 2);
    assert.equal(again.sent, true);
    assert.equal(again.count, 1, 'a fresh window starts a new row');
  });

  test('reportSuccess clears the key; the next failure sends again', () => {
    const rec = setup();
    const first = needNotify.reportNeed({ code: 'local_browser_missing' });
    assert.equal(first.sent, true);
    assert.equal(needNotify.reportNeed({ code: 'local_browser_missing' }).sent, false, 'deduped before the clear');

    needNotify.reportSuccess({ code: 'local' });

    const after = needNotify.reportNeed({ code: 'local_browser_missing' });
    assert.equal(after.sent, true, 'a cleared key notifies again');
    assert.equal(rec.calls.length, 2);
  });

  test('reportSuccess({code:owner}) clears the three owner-lane codes', () => {
    const rec = setup();
    needNotify.reportNeed({ code: 'chrome_host_ambiguous', hubNames: ['A', 'B'] });
    needNotify.reportNeed({ code: 'chrome_host_unreachable', hubNames: [HUB] });
    needNotify.reportNeed({ code: 'chrome_remote_debugging_off', hubNames: [HUB] });
    assert.equal(rec.calls.length, 3);

    needNotify.reportSuccess({ code: 'owner' });

    needNotify.reportNeed({ code: 'chrome_host_ambiguous', hubNames: ['A', 'B'] });
    needNotify.reportNeed({ code: 'chrome_host_unreachable', hubNames: [HUB] });
    needNotify.reportNeed({ code: 'chrome_remote_debugging_off', hubNames: [HUB] });
    assert.equal(rec.calls.length, 6, 'every owner-lane key was cleared');
  });

  test('a different code sends independently', () => {
    const rec = setup();
    needNotify.reportNeed({ code: 'local_browser_missing' });
    needNotify.reportNeed({ code: 'chrome_host_unreachable', hubNames: [HUB] });
    assert.equal(rec.calls.length, 2);
    assert.equal(needNotify.reportNeed({ code: 'local_browser_missing' }).sent, false);
    assert.equal(needNotify.reportNeed({ code: 'chrome_host_unreachable' }).sent, false);
    assert.equal(rec.calls.length, 2, 'each key dedupes on its own');
  });

  test('reportSuccess({code:local}) does not clear an owner-lane key', () => {
    const rec = setup();
    needNotify.reportNeed({ code: 'chrome_host_unreachable', hubNames: [HUB] });
    needNotify.reportSuccess({ code: 'local' });
    assert.equal(needNotify.reportNeed({ code: 'chrome_host_unreachable' }).sent, false);
    assert.equal(rec.calls.length, 1);
  });
});

describe('need-notify · the words', () => {
  const cases = [
    {
      code: 'local_browser_missing',
      input: {},
      title: 'Screenshots unavailable on box-test-1',
      body: 'No Chrome or Chromium found for agent screenshots. Fix: install Google Chrome, or run npx playwright install chromium.',
    },
    {
      code: 'chrome_host_ambiguous',
      input: { hubNames: ['A', 'B'] },
      title: "Browser tools can't pick a hub",
      body: 'box-test-1 sees 2 hubs (A, B). Fix: set CTM_CHROME_HUB=<name> on box-test-1, or disconnect one hub. Local screenshots still work.',
    },
    {
      code: 'chrome_remote_debugging_off',
      input: { hubNames: [HUB] },
      title: "Your Chrome isn't reachable by agents",
      body: 'An agent needed your Chrome on hub-test-1. Fix: open chrome://inspect/#remote-debugging and turn it on (Chrome 144+).',
    },
    {
      code: 'chrome_host_unreachable',
      input: { hubNames: [HUB] },
      title: 'Browser host unreachable',
      body: 'box-test-1 could not reach the Chrome host hub-test-1. Fix: check the pool link on the Machines page. Local screenshots still work.',
    },
  ];

  for (const { code, input, title, body } of cases) {
    test(`${code}: title/body match the table`, () => {
      const rec = setup();
      needNotify.reportNeed({ code, ...input });
      assert.equal(rec.calls.length, 1);
      assert.equal(rec.calls[0].title, title);
      assert.equal(rec.calls[0].body, body);
      assert.ok(body.length <= 140, `body is ${body.length} chars (≤140)`);
    });
  }

  test('the body names the requesting session title when it fits, still ≤140', () => {
    // chrome_remote_debugging_off's base body is 116 chars, leaving 12 for a title inside the cap.
    const rec = setup({ sessionTitle: (id) => (id === 's1' ? 'ux-check' : '') });
    needNotify.reportNeed({ code: 'chrome_remote_debugging_off', sessionId: 's1', hubNames: [HUB] });
    const { body } = rec.calls[0];
    assert.match(body, / Needed by ux-check\.$/);
    assert.ok(body.length <= 140, `body is ${body.length} chars (≤140)`);
  });

  test('a session title that does not fit is truncated first (the base body is kept)', () => {
    // local_browser_missing's base body is 118 chars → only 10 left, so the 17-char title is cut, not the body.
    const rec = setup({ sessionTitle: () => 'phone-selection-ux' });
    needNotify.reportNeed({ code: 'local_browser_missing', sessionId: 's2' });
    const { body } = rec.calls[0];
    assert.ok(body.length <= 140, `body is ${body.length} chars (≤140)`);
    assert.ok(body.startsWith('No Chrome or Chromium found'), 'the base body is never truncated while a title clause exists');
    assert.match(body, / Needed by phone-sel…\.$/, 'the session title was the part truncated');
  });

  test('a body with no room at all drops the title clause rather than shipping a stub title', () => {
    // chrome_host_ambiguous's body is 129 chars: no room left inside the 140 cap.
    const rec = setup({ sessionTitle: () => 'phone-selection-ux' });
    needNotify.reportNeed({ code: 'chrome_host_ambiguous', sessionId: 's3', hubNames: ['A', 'B'] });
    const { body } = rec.calls[0];
    assert.equal(body.includes('Needed by'), false);
    assert.ok(body.length <= 140);
  });

  test('wordsFor is pure and returns null for a code that does not notify', () => {
    assert.equal(needNotify.wordsFor('nope'), null);
    assert.deepEqual(
      needNotify.wordsFor('local_browser_missing', { machine: 'box-1' }),
      {
        title: 'Screenshots unavailable on box-1',
        body: 'No Chrome or Chromium found for agent screenshots. Fix: install Google Chrome, or run npx playwright install chromium.',
      },
    );
  });
});

describe('need-notify · restart survival', () => {
  test('the dedupe state reloads from the JSON file and still suppresses within the window', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-need-notify-'));
    const file = path.join(dir, needNotify.STATE_FILE_NAME);
    const store = fileStore(file);
    const base = 1_700_000_000_000;
    try {
      // Process 1: sends once, writes the row.
      const first = recorder();
      needNotify._resetForTests();
      needNotify.configure({ now: () => base, machine: MACHINE, notifyMobile: first.notifyMobile, store });
      assert.equal(needNotify.reportNeed({ code: 'local_browser_missing' }).sent, true);
      assert.equal(first.calls.length, 1);
      assert.ok(fs.existsSync(file), 'the atomic store wrote the state file');

      // Restart: a FRESH module instance (drop the require cache), re-wired to the same file store.
      delete require.cache[require.resolve('../lib/local-browser/need-notify')];
      const fresh = require('../lib/local-browser/need-notify');
      const second = recorder();
      fresh.configure({ now: () => base + 60 * 60 * 1000, machine: MACHINE, notifyMobile: second.notifyMobile, store });

      const again = fresh.reportNeed({ code: 'local_browser_missing' });
      assert.equal(again.sent, false, 'the pre-restart row suppressed the re-send');
      assert.equal(again.count, 2);
      assert.equal(second.calls.length, 0);

      // And the counter is really on disk: a third instance reads count 2 and bumps to 3.
      delete require.cache[require.resolve('../lib/local-browser/need-notify')];
      const third = require('../lib/local-browser/need-notify');
      const thirdRec = recorder();
      third.configure({ now: () => base + 2 * 60 * 60 * 1000, machine: MACHINE, notifyMobile: thirdRec.notifyMobile, store });
      assert.equal(third.reportNeed({ code: 'local_browser_missing' }).count, 3);
      assert.equal(thirdRec.calls.length, 0);
    } finally {
      needNotify._resetForTests();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('reportSuccess clears the persisted key across a restart', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-need-notify-clear-'));
    const file = path.join(dir, needNotify.STATE_FILE_NAME);
    const store = fileStore(file);
    try {
      const rec = recorder();
      needNotify._resetForTests();
      needNotify.configure({ now: () => 1_000, machine: MACHINE, notifyMobile: rec.notifyMobile, store });
      needNotify.reportNeed({ code: 'chrome_host_unreachable', hubNames: [HUB] });
      needNotify.reportSuccess({ code: 'owner' });

      delete require.cache[require.resolve('../lib/local-browser/need-notify')];
      const fresh = require('../lib/local-browser/need-notify');
      const rec2 = recorder();
      fresh.configure({ now: () => 2_000, machine: MACHINE, notifyMobile: rec2.notifyMobile, store });
      assert.equal(fresh.reportNeed({ code: 'chrome_host_unreachable', hubNames: [HUB] }).sent, true);
      assert.equal(rec2.calls.length, 1);
    } finally {
      needNotify._resetForTests();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('need-notify · surfaces and guards', () => {
  test('an unknown code sends nothing', () => {
    const rec = setup();
    const result = needNotify.reportNeed({ code: 'something_else' });
    assert.deepEqual(result, { sent: false, key: '', count: 0 });
    assert.equal(rec.calls.length, 0);
  });

  test('a missing code sends nothing', () => {
    const rec = setup();
    assert.equal(needNotify.reportNeed({}).sent, false);
    assert.equal(rec.calls.length, 0);
  });

  test('a known door alias resolves to the canonical code', () => {
    const rec = setup();
    const result = needNotify.reportNeed({ code: 'remote_debugging_off', hubNames: [HUB] });
    assert.equal(result.sent, true);
    assert.equal(result.key, `tool_unavailable:${MACHINE}:chrome_remote_debugging_off`);
    assert.equal(rec.calls[0].code, 'chrome_remote_debugging_off');
  });

  test('the in-app feed seam receives the toast frame once per send', () => {
    const frames = [];
    const rec = setup({ notifyFeed: (frame) => frames.push(frame) });
    needNotify.reportNeed({ code: 'local_browser_missing' });
    needNotify.reportNeed({ code: 'local_browser_missing' }); // deduped: no second frame
    assert.equal(frames.length, 1);
    assert.equal(frames[0].type, 'toast');
    assert.equal(frames[0].level, 'warning');
    assert.match(frames[0].message, /Screenshots unavailable on box-test-1/);
    assert.equal(rec.calls.length, 1);
  });

  test('a throwing phone sink does not stop the in-app surface', () => {
    const frames = [];
    needNotify._resetForTests();
    needNotify.configure({
      machine: MACHINE,
      notifyMobile: () => { throw new Error('boom'); },
      notifyFeed: (frame) => frames.push(frame),
      store: memoryStore(),
    });
    assert.equal(needNotify.reportNeed({ code: 'local_browser_missing' }).sent, true);
    assert.equal(frames.length, 1);
  });
});
