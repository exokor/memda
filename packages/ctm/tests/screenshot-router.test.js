'use strict';
// @test-inputs: ../public/js/screenshot-capture-route.js ../public/js/screenshot-pickup-ui.js

// screenshot-router.js — pure decision logic for surfacing a hotkey-daemon screenshot.
//
// Bug it fixes: the global Cmd+Shift+S daemon captures from anywhere (server returns
// HTTP 201), but the annotate editor only opened when a CTM document was focused+visible.
// Pressing the hotkey while working in ANOTHER app → no CTM window focused → every tab
// bailed → the capture was saved but never surfaced ("only works on the CTM page").
//
// Fix contract (pinned here):
//   * focused + visible + unclaimed            → OPEN now (the window you're looking at)
//   * not focused (in another app) OR hidden   → DEFER (open when CTM regains focus)
//   * already claimed by a sibling tab         → DROP (never a second overlay)
// Deferral reuses the SAME decision on focus-return, so exactly one tab — the one you
// switch back to — opens the editor; the all-tabs overlay that broke scrolling can't recur.

const assert = require('node:assert/strict');
const test = require('node:test');

const Router = require('../public/js/screenshot-router');
const {
  captureKey,
  decideCaptureAction,
  isClaimed,
  recordClaim,
  ACTIONS,
} = Router;

test('captureKey prefers a stable id, falls back to filename, else empty', () => {
  assert.equal(captureKey({ id: 42, filename: 'a.png' }), '42');
  assert.equal(captureKey({ filename: 'shot-9.png' }), 'shot-9.png');
  assert.equal(captureKey({}), '');
  assert.equal(captureKey(null), '');
});

test('focused + visible + unclaimed → OPEN', () => {
  assert.equal(decideCaptureAction({ focused: true, visible: true, claimed: false }), ACTIONS.OPEN);
});

test('not focused (user in another app) → DEFER, not drop', () => {
  // This is the regression: the screenshot must be held, not discarded.
  assert.equal(decideCaptureAction({ focused: false, visible: true, claimed: false }), ACTIONS.DEFER);
});

test('hidden tab → DEFER (never open an invisible overlay that eats scroll)', () => {
  assert.equal(decideCaptureAction({ focused: true, visible: false, claimed: false }), ACTIONS.DEFER);
});

test('already claimed by a sibling tab → DROP, regardless of focus', () => {
  assert.equal(decideCaptureAction({ focused: true, visible: true, claimed: true }), ACTIONS.DROP);
  assert.equal(decideCaptureAction({ focused: false, visible: true, claimed: true }), ACTIONS.DROP);
});

test('deferred capture opens on focus-return via the same decision', () => {
  // While in another app: DEFER (held).
  assert.equal(decideCaptureAction({ focused: false, visible: true, claimed: false }), ACTIONS.DEFER);
  // User switches back to this CTM window → now focused+visible, still unclaimed → OPEN.
  assert.equal(decideCaptureAction({ focused: true, visible: true, claimed: false }), ACTIONS.OPEN);
});

test('claim store: record then isClaimed within TTL, expires after', () => {
  const ttl = 1000;
  let claims = {};
  assert.equal(isClaimed(claims, 'k1', 0, ttl), false);
  claims = recordClaim(claims, 'k1', 100, ttl);
  assert.equal(isClaimed(claims, 'k1', 200, ttl), true, 'claimed within TTL');
  assert.equal(isClaimed(claims, 'k1', 100 + ttl + 1, ttl), false, 'expires after TTL');
});

test('claim store: recording prunes expired keys so the map cannot grow forever', () => {
  const ttl = 1000;
  let claims = {};
  claims = recordClaim(claims, 'old', 0, ttl);
  claims = recordClaim(claims, 'new', 5000, ttl); // 'old' is now > ttl stale
  assert.deepEqual(Object.keys(claims), ['new'], 'stale key pruned on record');
});

test('recordClaim is pure — does not mutate the input map', () => {
  const ttl = 1000;
  const claims = {};
  const next = recordClaim(claims, 'k', 0, ttl);
  assert.deepEqual(claims, {}, 'input untouched');
  assert.notEqual(next, claims);
  assert.equal(isClaimed(next, 'k', 0, ttl), true);
});

test('empty key never claims (a capture with no id/filename always opens once)', () => {
  let claims = {};
  assert.equal(isClaimed(claims, '', 0, 1000), false);
  claims = recordClaim(claims, '', 0, 1000);
  assert.equal(isClaimed(claims, '', 0, 1000), false, 'empty key is not stored');
});

test('the same capture id remains independent across principal-scoped claim maps', () => {
  const ttl = 1000;
  const ownerA = recordClaim({}, 'same-capture-id', 100, ttl);
  const ownerB = {};
  assert.equal(isClaimed(ownerA, 'same-capture-id', 200, ttl), true);
  assert.equal(isClaimed(ownerB, 'same-capture-id', 200, ttl), false);
});

// ── Screenshot capture route outcomes (folded from its own file: the test-file-count ratchet prefers growth inside existing files) ──
{
  //
  // Before this change the client path between "the server captured a screenshot" and "the annotate
  // overlay is open" had at least ten silent exits: captures logged `ok` server-side while the
  // overlay never opened and nothing anywhere named the branch that
  // dropped them. public/js/screenshot-capture-route.js (moved verbatim out of public/index.html)
  // now reports exactly one named outcome per _routeScreenshotCapture call.
  //
  // The module is a classic browser script: it declares globals and registers window/document
  // listeners, and it only reaches for Screenshot / _rootPrivateRuntime / toast / send / ScreenshotRouter
  // at call time. So it is loaded here into a vm context with those stubbed, one fresh context per
  // case (module state — the pending capture, the generation counter, the retry queue — must not leak
  // between cases).

  const { test } = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');

  const ROOT = path.join(__dirname, '..');
  const SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'screenshot-capture-route.js'), 'utf8');
  const ScreenshotRouter = require('../public/js/screenshot-router');

  const CLAIM_KEY = 'ctm:screenshotClaims';
  const CAPTURE = { id: 'cap-1', filename: 'screenshot-1.png' };
  const FAILURE = { type: 'screenshot-failed', file: 'kept.png', error: 'boom' };

  function createHarness(overrides = {}) {
    const sent = [];
    const toasts = [];
    const breadcrumbs = [];
    const openCalls = [];
    const cards = [];           // Every showWaitingCard call the route makes
    const permissionCards = []; // Every showPermissionCard call
    const fetches = [];         // The ring acks the route fires on `opened`
    const handledOpened = [];   // Filenames the route marks opened locally (races the ack)
    const handledDeferred = []; // Filenames the route marks deferred locally
    const windowListeners = new Map();
    const documentListeners = new Map();
    const storageValues = new Map();
    let sendMode = 'accept'; // 'accept' | 'refuse' | 'throw'
    let verifyCalls = 0;     // The route must not run an identity verify before deciding

    const config = {
      access: true,          // false -> window.CTMRootPrivateAccess is null
      lease: { id: 'lease-1' }, // null -> capture() has no lease
      verify: true,          // true | false | 'throw' — read by openFromCapture's own identity check
      current: true,         // CTMRootPrivateAccess.isCurrent(lease)
      afterOpen: null,       // (config) => void, runs inside openFromCapture (to rotate the generation)
      store: true,           // false -> _rootPrivateRuntime.storageFor() returns null
      disposer: true,        // registerDisposer result (false -> the lease cannot be held)
      focused: true,
      visibility: 'visible',
      seedClaims: null,      // claims map pre-seeded in the cross-tab store
      openResult: true,      // Screenshot.openFromCapture result
      lastOpenFailure: '',
      ...overrides,
    };

    if (config.seedClaims) storageValues.set(CLAIM_KEY, JSON.stringify(config.seedClaims));

    const store = {
      getItem: (key) => (storageValues.has(key) ? storageValues.get(key) : null),
      setItem: (key, value) => { storageValues.set(key, String(value)); },
    };

    const access = {
      capture: () => config.lease,
      isCurrent: () => config.current,
      verifyCurrent: async () => {
        verifyCalls += 1;
        if (config.verify === 'throw') throw new Error('verify unreachable');
        return config.verify;
      },
      registerDisposer: () => config.disposer,
    };

    const windowStub = {
      CTMRootPrivateAccess: config.access ? access : null,
      __ctmBreadcrumb: (name, details) => breadcrumbs.push({ name, details: { ...details } }),
      // The card module is a separate client file; the route reaches it through the
      // call-time global. Stubbing it here pins WHICH outcomes leave a card (and with which reason)
      // without dragging a DOM into this harness — the DOM-level behaviour is pinned below.
      _ctmState: { token: 'test-token' },
      ScreenshotPickup: {
        showWaitingCard: (arg) => { cards.push({ ...arg }); return null; },
        showPermissionCard: (arg) => { permissionCards.push(arg); return null; },
        noteOpened: (filename) => { handledOpened.push(filename); },
        noteDeferred: (filename) => { handledDeferred.push(filename); },
      },
      addEventListener: (type, handler) => {
        if (!windowListeners.has(type)) windowListeners.set(type, []);
        windowListeners.get(type).push(handler);
      },
    };

    const documentStub = {
      visibilityState: config.visibility,
      hasFocus: () => config.focused,
      activeElement: null,
      addEventListener: (type, handler) => {
        if (!documentListeners.has(type)) documentListeners.set(type, []);
        documentListeners.get(type).push(handler);
      },
    };

    // Mirrors public/js/index/init-01.js openFromCapture: it runs its OWN identity verification
    // (so the open path still fails closed), a non-true verify is 'identity-failed'
    // and `afterOpen` stands in for the lease rotating while the open is in flight (superseded).
    const screenshot = {
      openFromCapture: async (msg, lease) => {
        openCalls.push({ msg, lease });
        let verified = false;
        try { verified = await access.verifyCurrent(lease) === true; } catch { verified = false; }
        if (!verified) { config.lastOpenFailure = 'identity-failed'; return false; }
        if (typeof config.afterOpen === 'function') config.afterOpen(config);
        if (config.current === false) { config.lastOpenFailure = ''; return false; }
        if (config.openResult !== true) return false;
        return true;
      },
      lastOpenFailure: () => config.lastOpenFailure,
    };

    const sandbox = {
      window: windowStub,
      document: documentStub,
      Screenshot: screenshot,
      ScreenshotRouter,
      // The moved block only needs `state` if a future edit reaches it (it reads it at call time).
      state: { token: 'test-token' },
      _rootPrivateRuntime: { storageFor: () => (config.store ? store : null), key: (key) => key },
      toast: (message, options) => toasts.push({ message, options: { ...options } }),
      // The route retires an opened capture from the ring with a POST; the harness
      // records it so the ack contract is pinned here (the pickup-ui DOM harness never acks an open).
      fetch: (url, init) => {
        fetches.push({ url: String(url), init });
        return Promise.resolve({ ok: true, json: async () => ({ ok: true }) });
      },
      send: (frame) => {
        if (sendMode === 'throw') throw new Error('socket closed');
        if (sendMode === 'refuse') return false;
        sent.push(frame);
        return true;
      },
      console,
    };
    vm.runInNewContext(SOURCE, sandbox);

    return {
      config, sent, toasts, breadcrumbs, openCalls, cards, permissionCards, store, storageValues, windowListeners, documentListeners,
      fetches, handledOpened, handledDeferred,
      verifyCalls: () => verifyCalls,
      route: (msg, lease) => sandbox._routeScreenshotCapture(msg, lease),
      setSend: (mode) => { sendMode = mode; },
      acks: () => fetches.filter((call) => call.url.includes('/ack')),
    };
  }

  // Every call reports EXACTLY ONE outcome, to the breadcrumb ring and (socket willing) to the hub.
  function outcomes(h) {
    return h.breadcrumbs.map((crumb) => crumb.details.outcome);
  }

  function assertOneOutcome(h, expected) {
    assert.deepEqual(outcomes(h), [expected], 'exactly one breadcrumb outcome');
    assert.deepEqual(h.sent.map((frame) => frame.details.outcome), [expected],
      'exactly one client-diag frame outcome');
  }

  test('lease-missing when the window holds no root-private access', async () => {
    const h = createHarness({ access: false });
    assert.equal(await h.route(CAPTURE), false);
    assertOneOutcome(h, 'lease-missing');
    assert.deepEqual(h.toasts, [], 'lease-missing is benign — no toast');
  });

  test('lease-missing when the access facade has no lease to capture', async () => {
    const h = createHarness({ lease: null });
    assert.equal(await h.route(CAPTURE), false);
    assertOneOutcome(h, 'lease-missing');
  });

  test('a refused disposer registration on the defer path reports lease-missing', async () => {
    const h = createHarness({ focused: false, disposer: false });
    assert.equal(await h.route(CAPTURE), false);
    assertOneOutcome(h, 'lease-missing');
    assert.equal(h.openCalls.length, 0);
  });

  // The pre-decision network verify is gone, so these two cases now pin the
  // NEW contract — defer/drop decide from local state with zero verify calls, and the only identity
  // read left is the one openFromCapture runs. The old "superseded while verifyCurrent is in flight"
  // is re-pointed at a lease that rotates while the OPEN is in flight (the same outcome, one step
  // later); identity-failed is unchanged, now produced solely inside openFromCapture.
  test('a hidden window defers without calling verifyCurrent at all', async () => {
    const h = createHarness({ visibility: 'hidden', verify: false });
    assert.equal(await h.route(CAPTURE), true, 'a deferred capture is held, not dropped');
    assertOneOutcome(h, 'deferred');
    assert.equal(h.verifyCalls(), 0, 'no identity read before the defer decision');
    assert.deepEqual(h.openCalls, []);
  });

  test('an unfocused window defers without calling verifyCurrent at all', async () => {
    const h = createHarness({ focused: false, verify: false });
    assert.equal(await h.route(CAPTURE), true);
    assertOneOutcome(h, 'deferred');
    assert.equal(h.verifyCalls(), 0, 'no identity read before the defer decision');
    assert.deepEqual(h.openCalls, []);
  });

  test('dropped-claimed is decided without any network call', async () => {
    const h = createHarness({ seedClaims: { [ScreenshotRouter.captureKey(CAPTURE)]: Date.now() }, verify: false });
    assert.equal(await h.route(CAPTURE), false);
    assertOneOutcome(h, 'dropped-claimed');
    assert.equal(h.verifyCalls(), 0, 'a claim is decided from the local claim store alone');
    assert.deepEqual(h.openCalls, []);
  });

  test('superseded when the lease rotates while the open is in flight', async () => {
    const h = createHarness({ afterOpen: (config) => { config.current = false; } });
    assert.equal(await h.route(CAPTURE), false);
    assertOneOutcome(h, 'superseded');
    assert.equal(h.openCalls.length, 1, 'the open was attempted before the rotation');
    assert.equal(h.verifyCalls(), 1, 'the only identity read is openFromCapture’s own');
    assert.deepEqual(h.toasts, [], 'superseded is benign — the sibling tab owns it');
  });

  test('identity-failed when the verify inside openFromCapture returns non-true, and when it throws', async () => {
    const rejected = createHarness({ verify: false });
    assert.equal(await rejected.route(CAPTURE), false);
    assertOneOutcome(rejected, 'identity-failed');
    assert.equal(rejected.verifyCalls(), 1, 'the open path still reads identity exactly once');

    const threw = createHarness({ verify: 'throw' });
    assert.equal(await threw.route(CAPTURE), false);
    assertOneOutcome(threw, 'identity-failed');
    assert.equal(threw.verifyCalls(), 1);
  });

  test('store-missing when the lease has no private storage', async () => {
    const h = createHarness({ store: false });
    assert.equal(await h.route(CAPTURE), false);
    assertOneOutcome(h, 'store-missing');
    assert.deepEqual(h.openCalls, []);
  });

  test('dropped-claimed when a sibling tab already claimed the capture', async () => {
    const h = createHarness({ seedClaims: { [ScreenshotRouter.captureKey(CAPTURE)]: Date.now() } });
    assert.equal(await h.route(CAPTURE), false);
    assertOneOutcome(h, 'dropped-claimed');
    assert.deepEqual(h.openCalls, [], 'a claimed capture never reaches the overlay');
    assert.deepEqual(h.toasts, []);
  });

  test('deferred while unfocused, then opened on the focus-return flush', async () => {
    const h = createHarness({ focused: false });
    assert.equal(await h.route(CAPTURE), true, 'a deferred capture is held, not dropped');
    assertOneOutcome(h, 'deferred');
    assert.deepEqual(h.openCalls, []);
    assert.ok(h.windowListeners.get('focus')?.length >= 1, 'the focus-return flush is registered');

    // The user switches back to this window: every focus listener runs, and the held capture is
    // re-routed through the same policy (focused now) into the overlay.
    h.config.focused = true;
    for (const listener of h.windowListeners.get('focus')) listener();
    await new Promise((resolve) => setImmediate(resolve)); // the re-route is async
    assert.equal(h.openCalls.length, 1);
    assert.deepEqual(outcomes(h), ['deferred', 'opened']);
  });

  test('failed-toast shows the capture failure as an error toast', async () => {
    const h = createHarness();
    assert.equal(await h.route(FAILURE), true);
    assertOneOutcome(h, 'failed-toast');
    assert.deepEqual(h.toasts, [{
      message: 'Screenshot failed: boom (kept as kept.png)',
      options: { type: 'error', key: 'screenshot-error' },
    }]);
    assert.deepEqual(h.openCalls, [], 'a failed capture has no image to open');
  });

  test('opened on success, and openFromCapture sees the exact lease', async () => {
    const h = createHarness();
    assert.equal(await h.route(CAPTURE), true);
    assertOneOutcome(h, 'opened');
    assert.equal(h.openCalls.length, 1);
    assert.equal(h.openCalls[0].lease, h.config.lease);
    assert.deepEqual(h.toasts, [], 'opened is benign — no toast');
  });

  // The 3.5 s warning toast that named an "Images" page is gone.
  // Every openFromCapture failure reason now leaves the persistent card instead — one per outcome,
  // each carrying the reason the card turns into the "plain reason".
  test('each openFromCapture failure reason leaves a card, never a toast', async () => {
    const reasons = ['overlay-busy', 'no-filename', 'superseded', 'identity-failed', 'image-load-failed'];
    for (const reason of reasons) {
      const h = createHarness({ openResult: false, lastOpenFailure: reason });
      assert.equal(await h.route(CAPTURE), false, `${reason} keeps the false return`);
      assertOneOutcome(h, reason);
      assert.deepEqual(h.toasts, [], `${reason} is shown as a card, not a transient toast`);
      assert.equal(h.cards.length, 1, `${reason} leaves exactly one card`);
      assert.equal(h.cards[0].filename, 'screenshot-1.png', 'the card is named by the capture file');
      assert.equal(h.cards[0].reason, reason, 'the card carries the outcome as its reason');
      assert.equal(typeof h.cards[0].onOpen, 'function', 'Open re-runs the route’s open path');
    }
  });

  test('a capture that opened, deferred, was claimed, or failed-to-toast leaves no card', async () => {
    const opened = createHarness();
    assert.equal(await opened.route(CAPTURE), true);
    assertOneOutcome(opened, 'opened');
    assert.deepEqual(opened.cards, [], 'opened has nothing left to show');

    const deferred = createHarness({ focused: false });
    assert.equal(await deferred.route(CAPTURE), true);
    assertOneOutcome(deferred, 'deferred');
    assert.deepEqual(deferred.cards, [], 'deferred is held for focus-return, not carded');

    const claimed = createHarness({ seedClaims: { [ScreenshotRouter.captureKey(CAPTURE)]: Date.now() } });
    assert.equal(await claimed.route(CAPTURE), false);
    assertOneOutcome(claimed, 'dropped-claimed');
    assert.deepEqual(claimed.cards, [], 'a sibling tab owns it — this tab shows nothing');

    const failed = createHarness();
    assert.equal(await failed.route(FAILURE), true);
    assertOneOutcome(failed, 'failed-toast');
    assert.deepEqual(failed.cards, [], 'a capture failure is a toast, not a card');
  });

  test('lease-missing and store-missing leave a card (the shot is saved, this tab cannot open it)', async () => {
    const noAccess = createHarness({ access: false });
    assert.equal(await noAccess.route(CAPTURE), false);
    assertOneOutcome(noAccess, 'lease-missing');
    assert.equal(noAccess.cards.length, 1);
    assert.equal(noAccess.cards[0].reason, 'lease-missing');

    const noStore = createHarness({ store: false });
    assert.equal(await noStore.route(CAPTURE), false);
    assertOneOutcome(noStore, 'store-missing');
    assert.equal(noStore.cards.length, 1);
    assert.equal(noStore.cards[0].reason, 'store-missing');
  });

  test('the card’s Open re-runs the route’s open path (same identity check) and reports its exit', async () => {
    // First attempt fails to open; the card captures the route's own open callback.
    const h = createHarness({ openResult: false, lastOpenFailure: 'image-load-failed' });
    assert.equal(await h.route(CAPTURE), false);
    assert.equal(h.cards.length, 1);
    assert.equal(h.openCalls.length, 1, 'the first open was attempted');

    // The user hits Open: the callback re-enters openFromCapture (no shortcut, no weaker check) and,
    // now that it succeeds, returns true so the card can retire itself.
    h.config.openResult = true;
    const opened = await h.cards[0].onOpen();
    assert.equal(opened, true, 'a successful re-open tells the card to go away');
    assert.equal(h.openCalls.length, 2, 'Open re-runs openFromCapture — not a cached result');
    assert.deepEqual(outcomes(h), ['image-load-failed', 'opened'], 'the re-open reports its own outcome');
  });

  test('a still-failing Open keeps the card (returns false)', async () => {
    const h = createHarness({ openResult: false, lastOpenFailure: 'identity-failed' });
    await h.route(CAPTURE);
    h.config.lastOpenFailure = 'identity-failed';
    assert.equal(await h.cards[0].onOpen(), false, 'the card stays because the file is still not open');
    assert.equal(h.openCalls.length, 2);
  });

  // (dev-instance walk): an `opened` outcome must retire the capture from the server
  // ring, or the next focus refresh lists it again and paints a spurious "Screenshot waiting" card for
  // a shot that just opened. Every open path reports through reportScreenshotOutcome, so the ack lives
  // there — the card's Open re-enters openFromCapture and never POSTs a second ack of its own.
  test('a broadcast-open acks the ring `opened` and marks the file handled locally', async () => {
    const h = createHarness();
    assert.equal(await h.route(CAPTURE), true);
    assertOneOutcome(h, 'opened');
    const acks = h.acks();
    assert.equal(acks.length, 1, 'exactly one ring ack for one opened capture');
    assert.equal(acks[0].init.method, 'POST');
    assert.equal(acks[0].url, '/api/screenshot/recent/screenshot-1.png/ack?token=test-token');
    assert.deepEqual(JSON.parse(acks[0].init.body), { action: 'opened' });
    assert.deepEqual(h.handledOpened, ['screenshot-1.png'], 'the file is marked handled locally');
    assert.deepEqual(h.handledDeferred, [], 'an open is not a defer');
  });

  test('a deferred capture is marked handled locally and is acked only once it opens', async () => {
    const h = createHarness({ focused: false });
    assert.equal(await h.route(CAPTURE), true);
    assertOneOutcome(h, 'deferred');
    assert.deepEqual(h.handledDeferred, ['screenshot-1.png']);
    assert.deepEqual(h.handledOpened, []);
    assert.deepEqual(h.acks(), [], 'a held capture has not opened — nothing to ack yet');

    // The user switches back: the held capture opens and only THEN is the ring acked.
    h.config.focused = true;
    for (const listener of h.windowListeners.get('focus')) listener();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(outcomes(h), ['deferred', 'opened']);
    assert.equal(h.acks().length, 1, 'the deferred-then-focus open acks the ring');
    assert.equal(h.acks()[0].url, '/api/screenshot/recent/screenshot-1.png/ack?token=test-token');
  });

  // The hotkey path's permission verdict and busy collision arrive as a
  // `kind` on the screenshot-failed broadcast.
  test('a permission failure shows the card (not a toast); a busy collision still toasts', async () => {
    const permission = createHarness();
    const frame = {
      type: 'screenshot-failed',
      kind: 'permission',
      error: 'screen_recording_denied',
      file: null,
      ts: 1_700_000_000_000,
      permission: { error: 'screen_recording_denied', hint: 'Turn on Screen Recording for CTM.' },
    };
    assert.equal(await permission.route(frame), true);
    assertOneOutcome(permission, 'permission-card');
    assert.equal(permission.permissionCards.length, 1, 'the permission text is shown as a card');
    assert.equal(permission.permissionCards[0].permission.hint, 'Turn on Screen Recording for CTM.');
    assert.deepEqual(permission.toasts, [], 'a permission failure is not a transient toast');
    assert.deepEqual(permission.cards, [], 'the permission card is not also a generic waiting card');

    const busy = createHarness();
    assert.equal(await busy.route({ type: 'screenshot-failed', kind: 'busy', error: 'capture_in_progress', file: null, ts: 1 }), true);
    assertOneOutcome(busy, 'failed-toast');
    assert.deepEqual(busy.permissionCards, []);
    assert.deepEqual(busy.toasts.map((t) => t.message), ['Screenshot failed: capture_in_progress']);
  });

  test('neither client file mentions the non-existent "Images" page', () => {
    for (const file of ['screenshot-capture-route.js', 'screenshot-pickup-ui.js']) {
      const source = fs.readFileSync(path.join(ROOT, 'public', 'js', file), 'utf8');
      assert.equal(source.includes('It is in Images'), false, `${file} must not point at an Images page`);
      assert.equal(source.includes('in Images'), false, `${file} must not point at an Images page`);
    }
  });

  test('an empty lastOpenFailure falls back to superseded', async () => {
    const h = createHarness({ openResult: false, lastOpenFailure: '' });
    assert.equal(await h.route(CAPTURE), false);
    assertOneOutcome(h, 'superseded');
    assert.deepEqual(h.toasts, []);
  });

  test('the reported frame carries the route detail fields and a 16-char key', async () => {
    const h = createHarness();
    await h.route({ id: 'cap-long', filename: `shot-${'x'.repeat(40)}.png` });
    const [frame] = h.sent;
    assert.equal(frame.type, 'client-diag');
    assert.equal(frame.event, 'screenshot-route');
    assert.equal(frame.id, `screenshot:${`shot-${'x'.repeat(40)}.png`.slice(0, 16)}`);
    assert.equal(frame.details.outcome, 'opened');
    assert.equal(frame.details.focused, true);
    assert.equal(frame.details.visibility, 'visible');
    assert.equal(frame.details.key.length, 16);
    assert.ok(Number.isFinite(frame.details.ms) && frame.details.ms >= 0, 'ms is a client-clock delta');
    assert.equal(h.breadcrumbs.length, 1);
    assert.equal(h.breadcrumbs[0].name, 'screenshot-route');
    assert.deepEqual({ ...h.breadcrumbs[0].details }, { ...frame.details });
  });

  test('an unsent outcome frame is queued (cap 10, oldest dropped) and flushed on the next route call', async () => {
    const h = createHarness();
    h.setSend('refuse');
    for (let i = 0; i < 12; i += 1) await h.route({ id: `cap-${i}`, filename: `f${i}.png` });
    assert.equal(h.sent.length, 0, 'nothing reached the socket');
    assert.equal(outcomes(h).length, 12, 'every call still reached the local breadcrumb ring');

    h.setSend('accept');
    await h.route({ id: 'cap-final', filename: 'final.png' });
    assert.deepEqual(h.sent.map((frame) => frame.details.key),
      ['f2.png', 'f3.png', 'f4.png', 'f5.png', 'f6.png', 'f7.png', 'f8.png', 'f9.png', 'f10.png', 'f11.png', 'final.png'],
      'the 10 held frames (oldest two dropped) flush first, then this call reports itself');

    // The queue is now empty: the next call reports only its own outcome.
    const before = h.sent.length;
    await h.route({ id: 'cap-after', filename: 'after.png' });
    assert.deepEqual(h.sent.slice(before).map((frame) => frame.details.key), ['after.png']);
  });

  test('a send that throws is treated as an unsent frame, not a broken route', async () => {
    const h = createHarness();
    h.setSend('throw');
    assert.equal(await h.route(CAPTURE), true, 'the route still returns its own result');
    assert.deepEqual(outcomes(h), ['opened'], 'exactly one breadcrumb outcome');
    assert.deepEqual(h.sent, [], 'a socket that throws delivered nothing');
    assert.deepEqual(h.toasts, []);

    // The held frame is retried once the socket is back.
    h.setSend('accept');
    await h.route({ id: 'cap-2', filename: 'screenshot-2.png' });
    assert.deepEqual(h.sent.map((frame) => frame.details.key), ['screenshot-1.png', 'screenshot-2.png']);
  });

  // Handler-side coverage for the same contract lives in
  // tests/client-diag-create-ready.test.js, next to the sibling create-ready branch.
}

// ── Card + banner UI (public/js/screenshot-pickup-ui.js) ─────────────────────────────
{
  // The card module is a classic browser script (an IIFE that writes DOM and reads two endpoints).
  // It is loaded here into a vm context with a tiny fake DOM, so the parts the route harness cannot
  // reach — the Open/Dismiss click handlers, the recent-capture read and the health banner — are
  // pinned for real: (Open removes the card + acks `opened`), (Dismiss acks `dismissed`),
  // (boot/focus read of the ring → a `socket-missed` card) and (the banner text).

  const { test } = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');

  const ROOT = path.join(__dirname, '..');
  const SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'screenshot-pickup-ui.js'), 'utf8');

  // A minimal DOM: enough for getElementById (id registry), className/textContent, append/remove,
  // addEventListener/dispatch and `querySelector('.class')` / `querySelector('[data-x="y"]')`.
  function makeDom() {
    const registry = new Map();
    function matches(el, selector) {
      if (selector.startsWith('.')) return String(el.className).split(/\s+/).includes(selector.slice(1));
      if (selector.startsWith('#')) return el.id === selector.slice(1);
      const attr = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(selector);
      if (attr) return attr[2] === undefined ? el.getAttribute(attr[1]) != null : el.getAttribute(attr[1]) === attr[2];
      return el.tagName === selector.toUpperCase();
    }
    function makeEl(tag) {
      const el = {
        tagName: String(tag).toUpperCase(),
        className: '',
        children: [],
        parentNode: null,
        textContent: '',
        type: '',
        disabled: false,
        dataset: {},
        _attrs: {},
        _listeners: {},
        _id: '',
        get id() { return this._id; },
        set id(value) { this._id = String(value); registry.set(this._id, this); },
        setAttribute(name, value) { this._attrs[name] = String(value); if (name === 'id') this.id = value; },
        getAttribute(name) { return Object.prototype.hasOwnProperty.call(this._attrs, name) ? this._attrs[name] : null; },
        appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
        append(...nodes) { for (const node of nodes) this.appendChild(node); },
        remove() {
          const parent = this.parentNode;
          if (parent) { const at = parent.children.indexOf(this); if (at >= 0) parent.children.splice(at, 1); }
          this.parentNode = null;
          if (this._id) registry.delete(this._id); // a detached node is no longer found by getElementById
        },
        addEventListener(type, handler) { (this._listeners[type] = this._listeners[type] || []).push(handler); },
        dispatch(type, event = {}) { for (const handler of [...(this._listeners[type] || [])]) handler(event); },
        querySelector(selector) { return findAll(this, selector)[0] || null; },
        querySelectorAll(selector) { return findAll(this, selector); },
      };
      return el;
    }
    function findAll(root, selector) {
      const out = [];
      const walk = (node) => { for (const child of node.children) { if (matches(child, selector)) out.push(child); walk(child); } };
      walk(root);
      return out;
    }
    const document = {
      readyState: 'complete',
      visibilityState: 'visible',
      head: makeEl('head'),
      body: makeEl('body'),
      _listeners: {},
      createElement: (tag) => makeEl(tag),
      getElementById: (id) => registry.get(id) || null,
      addEventListener(type, handler) { (this._listeners[type] = this._listeners[type] || []).push(handler); },
      dispatch(type, event = {}) { for (const handler of [...(this._listeners[type] || [])]) handler(event); },
    };
    return { document, makeEl };
  }

  const flush = () => new Promise((resolve) => setImmediate(resolve));

  function createPickupHarness() {
    const dom = makeDom();
    const fetchCalls = [];
    const openCalls = [];
    const acks = [];
    let fetchImpl = () => Promise.resolve({ ok: true, json: async () => ({ captures: [] }) });
    // The page's ONE banner writer is the presentation-arbiter store (`public/js/presentation-arbiter.js`
    // `updatePresentationState`; installed on `globalThis.__ctmPresentationStore` by
    // `public/js/presentation-projection-registry.js:88`). The module under test must publish its rail
    // entry through that store instead of appending fixed-position DOM itself (occluding-dom-writer-lint).
    // A minimal fake store records the upsert/remove patches so the banner contract stays pinned.
    const presentation = { banners: new Map(), calls: [] };
    // The "Check again" success toast goes through the page's ONE toast helper (window.toast,
    // public/js/core/02-toast.js). The stub records the calls so the wording/rate-limit is pinned.
    const toastCalls = [];
    const windowStub = {
      _listeners: {},
      // The page's app token (`public/index.html:3442` `const state = window._ctmState = {...}`) — the
      // request-auth convention `overlayFetch` must follow (a remote tab reads the list and acks).
      _ctmState: { token: 'test-token' },
      __ctmPresentationStore: {
        updatePresentationState(patch) {
          presentation.calls.push(patch);
          if (patch && patch.upsertBanner && patch.upsertBanner.id) presentation.banners.set(patch.upsertBanner.id, patch.upsertBanner);
          if (patch && patch.removeBanner) presentation.banners.delete(patch.removeBanner);
        },
      },
      addEventListener(type, handler) { (this._listeners[type] = this._listeners[type] || []).push(handler); },
      dispatch(type, event = {}) { for (const handler of [...(this._listeners[type] || [])]) handler(event); },
      openScreenshotCaptureFromCard: async (capture) => { openCalls.push(capture); return windowStub._openResult; },
      toast: (message, options) => { toastCalls.push({ message, options }); },
      _openResult: true,
    };
    const sandbox = {
      window: windowStub,
      document: dom.document,
      fetch: (url, init) => {
        fetchCalls.push({ url, init });
        if (String(url).includes('/ack')) acks.push({ url, body: init && init.body ? JSON.parse(init.body) : null });
        return fetchImpl(url, init);
      },
      // Host intrinsics so cross-realm comparisons in this file behave (vm gives its own otherwise).
      Date, JSON, Promise, Set, Map, Array, Object, String, Number, Boolean, encodeURIComponent, setTimeout, clearTimeout,
    };
    vm.runInNewContext(SOURCE, sandbox);
    return {
      window: windowStub,
      document: dom.document,
      fetchCalls,
      openCalls,
      acks,
      toastCalls,
      pickup: () => windowStub.ScreenshotPickup,
      setFetch: (fn) => { fetchImpl = fn; },
      setOpenResult: (value) => { windowStub._openResult = value; },
      cards: () => {
        const host = dom.document.getElementById('ctm-screenshot-waiting-host');
        return host ? [...host.children] : [];
      },
      cardNamed: (filename) => {
        const host = dom.document.getElementById('ctm-screenshot-waiting-host');
        return host ? [...host.children].find((el) => el.getAttribute('data-screenshot-filename') === filename) || null : null;
      },
      banner: () => presentation.banners.get('ctm-hotkey-health') || null,
      bannerText: () => {
        const banner = presentation.banners.get('ctm-hotkey-health');
        return banner ? banner.text : null;
      },
    };
  }

  const TS = 1_700_000_000_000;

  test('the card text matches the documented wording, with the time and the plain reason', () => {
    const h = createPickupHarness();
    const text = h.pickup().cardMessage(TS, 'identity-failed');
    assert.match(text, /^Your screenshot from .+ is saved but didn't open \(this window failed its identity check\)\.$/);
    assert.equal(h.pickup().cardMessage(TS, 'socket-missed'), `Your screenshot from ${new Date(TS).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} is saved but didn't open (it arrived while this page wasn't connected).`);
    // An unrecognized outcome still names itself rather than going silent.
    assert.match(h.pickup().cardMessage(TS, 'weird-reason'), /\(weird-reason\)/);
  });

  test('showWaitingCard renders one card per filename and is idempotent', () => {
    const h = createPickupHarness();
    const first = h.pickup().showWaitingCard({ filename: 'a.png', ts: TS, reason: 'identity-failed' });
    const second = h.pickup().showWaitingCard({ filename: 'a.png', ts: TS, reason: 'identity-failed' });
    assert.equal(first, second, 'the same filename reuses its card');
    assert.equal(h.cards().length, 1);
    assert.equal(first.querySelector('[data-action="open"]').textContent, 'Open');
    assert.equal(first.querySelector('[data-action="dismiss"]').textContent, 'Dismiss');
  });

  test('Open re-runs the open path and removes the card (the route owns the `opened` ack)', async () => {
    const h = createPickupHarness();
    h.pickup().showWaitingCard({ filename: 'shot.png', ts: Date.now(), reason: 'image-load-failed' });
    h.setOpenResult(true);
    h.cardNamed('shot.png').querySelector('[data-action="open"]').dispatch('click');
    await flush();
    assert.equal(h.openCalls.length, 1, 'Open ran the real open path');
    assert.equal(h.openCalls[0].filename, 'shot.png');
    assert.equal(h.cards().length, 0, 'a successful open removed the card');
    // The open path (public/js/screenshot-capture-route.js reportScreenshotOutcome) acks `opened`;
    // the card must NOT POST a second ack for the same capture.
    assert.deepEqual(h.acks, [], 'no double ack from the card');
  });

  test('a refresh that races the ack paints no card for a file this page already handled', async () => {
    const h = createPickupHarness();
    // The route opened (or is holding deferred) this capture and called back into the page; the
    // server ring may still list it until the ack lands. The local record must suppress the card.
    h.pickup().noteOpened('just-opened.png');
    h.pickup().noteDeferred('held.png');
    h.setFetch(() => Promise.resolve({ ok: true, json: async () => ({ captures: [
      { filename: 'just-opened.png', ts: TS },
      { filename: 'held.png', ts: TS },
      { filename: 'never-seen.png', ts: TS },
    ] }) }));
    await h.pickup().refreshRecent({ force: true });
    await flush();
    assert.equal(h.cardNamed('just-opened.png'), null, 'a raced ack never re-paints the shot that just opened');
    assert.equal(h.cardNamed('held.png'), null, 'a deferred shot this page already accounted for is not re-carded');
    assert.ok(h.cardNamed('never-seen.png'), 'a genuinely unseen capture is still surfaced');
    assert.equal(h.cards().length, 1);
  });

  test('a permission card has nothing to open — Dismiss only', async () => {
    const h = createPickupHarness();
    const el = h.pickup().showPermissionCard({ ts: TS, permission: { hint: 'Turn on Screen Recording for CTM.' } });
    assert.ok(el);
    assert.equal(el.querySelector('[data-action="open"]'), null, 'a refused capture offers no dead Open button');
    assert.equal(el.querySelector('[data-action="dismiss"]').textContent, 'Dismiss');
    assert.match(el.querySelector('.ctm-shot-text').textContent, /Turn on Screen Recording for CTM\./);
    el.querySelector('[data-action="dismiss"]').dispatch('click');
    await flush();
    assert.equal(h.cards().length, 0, 'Dismiss retires the permission card');
    assert.deepEqual(h.acks.map((a) => a.body), [{ action: 'dismissed' }]);
  });

  test('a failed Open keeps the card (no ack)', async () => {
    const h = createPickupHarness();
    h.pickup().showWaitingCard({ filename: 'stuck.png', ts: Date.now(), reason: 'overlay-busy' });
    h.setOpenResult(false);
    h.cardNamed('stuck.png').querySelector('[data-action="open"]').dispatch('click');
    await flush();
    assert.equal(h.cards().length, 1, 'the shot is still saved — the card must remain');
    assert.deepEqual(h.acks, []);
  });

  test('Dismiss removes the card and acks "dismissed"', async () => {
    const h = createPickupHarness();
    h.pickup().showWaitingCard({ filename: 'nope.png', ts: Date.now(), reason: 'store-missing' });
    h.cardNamed('nope.png').querySelector('[data-action="dismiss"]').dispatch('click');
    await flush();
    assert.equal(h.cards().length, 0);
    assert.deepEqual(h.acks.map((a) => a.body), [{ action: 'dismissed' }]);
  });

  test('the boot read of the ring turns an unknown pending capture into a socket-missed card', async () => {
    const h = createPickupHarness(); // boot ran on load with an empty ring
    assert.equal(h.cards().length, 0, 'an empty ring shows nothing');
    h.setFetch(() => Promise.resolve({ ok: true, json: async () => ({ captures: [{ filename: 'missed.png', ts: TS, ageMs: 10 }] }) }));
    await h.pickup().refreshRecent({ force: true });
    await flush();
    const card = h.cardNamed('missed.png');
    assert.ok(card, 'a capture this page never saw is surfaced');
    assert.match(card.textContent + card.querySelector('.ctm-shot-text').textContent, /arrived while this page wasn't connected/);
  });

  test('the ring read is throttled to at most once per 10 s', async () => {
    const h = createPickupHarness();
    const recentUrl = '/api/screenshot/recent?token=test-token';
    const before = h.fetchCalls.filter((call) => call.url === recentUrl).length;
    await h.pickup().refreshRecent();
    await h.pickup().refreshRecent();
    const after = h.fetchCalls.filter((call) => call.url === recentUrl).length;
    assert.equal(after, before, 'a focus storm does not spam the server');
    await h.pickup().refreshRecent({ force: true });
    assert.equal(h.fetchCalls.filter((call) => call.url === recentUrl).length, before + 1);
  });

  test('every request carries the page token both ways (query + bearer), like the app siblings', async () => {
    const h = createPickupHarness();
    await h.pickup().refreshRecent({ force: true });
    const read = h.fetchCalls.find((call) => call.url.startsWith('/api/screenshot/recent?'));
    assert.ok(read, 'the recent read carries the token query');
    assert.equal(read.url, '/api/screenshot/recent?token=test-token');
    assert.equal(read.init.headers.Authorization, 'Bearer test-token');

    h.pickup().showWaitingCard({ filename: 'a.png', ts: Date.now(), reason: 'identity-failed' });
    h.cardNamed('a.png').querySelector('[data-action="dismiss"]').dispatch('click');
    await flush();
    assert.equal(h.acks[0].url, '/api/screenshot/recent/a.png/ack?token=test-token');
    const ack = h.fetchCalls.find((call) => call.url.includes('/ack'));
    assert.equal(ack.init.headers.Authorization, 'Bearer test-token');
  });

  test('after the first supported:false the page stops reading the hotkey status', async () => {
    const h = createPickupHarness();
    let reads = 0;
    h.setFetch(() => { reads += 1; return Promise.resolve({ ok: true, json: async () => ({ supported: false, health: { state: 'unsupported' } }) }); });
    await h.pickup().refreshHealth({ force: true });
    await flush();
    assert.equal(reads, 1, 'the first read ran');
    assert.equal(h.pickup()._healthUnsupported(), true, 'the non-darwin answer latched');
    await h.pickup().refreshHealth({ force: true });
    await flush();
    assert.equal(reads, 1, 'a later forced read is skipped for the life of the page');
  });

  test('a card whose capture is gone from the ring is removed (opened elsewhere)', async () => {
    const h = createPickupHarness();
    h.pickup().showWaitingCard({ filename: 'from-broadcast.png', ts: Date.now() - 5000, reason: 'identity-failed' });
    h.setFetch(() => Promise.resolve({ ok: true, json: async () => ({ captures: [] }) }));
    await h.pickup().refreshRecent({ force: true });
    await flush();
    assert.equal(h.cardNamed('from-broadcast.png'), null, 'the ring no longer lists it → the card goes');
  });

  test('a non-ok health state shows the message once; ok/unsupported show nothing', async () => {
    const h = createPickupHarness();
    assert.equal(h.banner(), null, 'nothing before the first read resolves');

    const status = (health) => () => Promise.resolve({ ok: true, json: async () => ({ supported: true, health }) });
    const notRunning = "The screenshot hotkey helper isn't running, so Cmd+Shift+S does nothing. Restart it from Settings → Integrations.";
    h.setFetch(status({ state: 'not_running', reason: notRunning }));
    await h.pickup().refreshHealth({ force: true });
    await flush();
    assert.equal(h.bannerText(), notRunning);

    // A second, different state updates the ONE banner rather than stacking a second.
    h.setFetch(status({ state: 'wrong_port', reason: 'The screenshot hotkey sends to port 1, but this CTM is on 2. Reinstall it from Settings → Integrations.' }));
    await h.pickup().refreshHealth({ force: true });
    await flush();
    assert.match(h.bannerText(), /sends to port 1/);

    h.setFetch(status({ state: 'ok', reason: 'ready' }));
    await h.pickup().refreshHealth({ force: true });
    await flush();
    assert.equal(h.banner(), null, 'a healthy hotkey shows no banner');

    h.setFetch(() => Promise.resolve({ ok: true, json: async () => ({ supported: false, health: { state: 'unsupported' } }) }));
    await h.pickup().refreshHealth({ force: true });
    await flush();
    assert.equal(h.banner(), null, 'a non-macOS hub shows no banner');
  });

  // The Integrations row is the row the banner's "Fix in Settings" action scrolls to.
  // A broken state offers a one-click repair; "Install" is reserved for a hotkey that is not there at
  // all, every other broken state is a RE-install of an existing install.
  test('the Integrations hotkey row labels the repair Install (not_installed) or Reinstall (otherwise)', () => {
    const h = createPickupHarness();
    const section = h.document.createElement('div');
    section.id = 'setup-section-integrations';
    h.document.body.appendChild(section);

    h.pickup().renderSettingsRow({ state: 'not_installed', reason: 'The screenshot hotkey is not installed.' });
    const row = h.document.getElementById('setup-screenshot-hotkey-row');
    assert.ok(row, 'the first broken state creates the row');
    assert.equal(row.querySelector('.ctm-hotkey-install-btn').textContent, 'Install');
    assert.equal(row.querySelector('.ctm-hotkey-settings-status').textContent, 'The screenshot hotkey is not installed.');

    // wrong_port is a repair of an install that exists → Reinstall, and the SAME row is updated.
    h.pickup().renderSettingsRow({ state: 'wrong_port', reason: 'sends to port 1' });
    assert.equal(h.document.getElementById('setup-screenshot-hotkey-row'), row, 'the row is reused, never stacked');
    assert.equal(row.querySelector('.ctm-hotkey-install-btn').textContent, 'Reinstall');

    // A healthy hotkey drops the button rather than offering a pointless repair.
    h.pickup().renderSettingsRow({ state: 'ok', reason: 'ready' });
    assert.equal(row.querySelector('.ctm-hotkey-install-btn'), null, 'ok removes the install button');
    assert.equal(row.querySelector('.ctm-hotkey-settings-status').textContent, 'Working');
  });

  test('the row button POSTs /api/hotkey/install with the page token, then re-reads health', async () => {
    const h = createPickupHarness();
    const section = h.document.createElement('div');
    section.id = 'setup-section-integrations';
    h.document.body.appendChild(section);
    h.pickup().renderSettingsRow({ state: 'wrong_port', reason: 'sends to port 1' });
    const row = h.document.getElementById('setup-screenshot-hotkey-row');
    const button = row.querySelector('.ctm-hotkey-install-btn');

    h.setFetch((url) => {
      if (String(url).startsWith('/api/hotkey/status')) {
        return Promise.resolve({ ok: true, json: async () => ({ supported: true, health: { state: 'ok', reason: 'ready' } }) });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) });
    });

    button.dispatch('click');
    await flush();
    await flush();
    await flush();

    const install = h.fetchCalls.find((call) => call.url.startsWith('/api/hotkey/install'));
    assert.ok(install, 'the click POSTed the install route');
    assert.equal(install.init.method, 'POST');
    assert.match(install.url, /token=test-token/, 'the install call carries the page token');
    assert.equal(install.init.headers.Authorization, 'Bearer test-token');
    // refreshHealth({ force: true }) ran after the install and, reading ok, removed the button.
    assert.equal(row.querySelector('.ctm-hotkey-install-btn'), null, 'the post-install re-read removed the repair button');
  });

  // ── Client ──

  test('an unreachable banner offers "Check again"; the click resolves, clears the banner and toasts', async () => {
    const h = createPickupHarness();
    const broken = {
      state: 'unreachable',
      reason: "The screenshot hotkey couldn't reach CTM at 12/3/2026, 6:50:19 PM (Could not connect to the server.). Press Cmd+Shift+S to try again.",
      detail: { lastErrorAt: '12/3/2026, 6:50:19 PM', lastError: 'Could not connect to the server.' },
    };
    h.setFetch(() => Promise.resolve({ ok: true, json: async () => ({ supported: true, health: broken }) }));
    await h.pickup().refreshHealth({ force: true });
    await flush();
    const banner = h.banner();
    assert.ok(banner, 'the unreachable state paints the rail banner');
    assert.equal(banner.actions[0].label, 'Check again', 'the action is "Check again", not "Retry"');
    assert.equal(banner.actions[0].pendingLabel, 'Checking…', 'the pending label the rail shows while it runs');
    assert.equal(banner.dismissKey, 'unreachable|12/3/2026, 6:50:19 PM', 'the key is state|lastErrorAt');

    // The status read now answers ok: the click resolves, the banner is removed and the toast fires.
    h.setFetch(() => Promise.resolve({ ok: true, json: async () => ({ supported: true, health: { state: 'ok', reason: 'ready' } }) }));
    const result = banner.actions[0].onClick();
    assert.ok(result && typeof result.then === 'function', 'onClick returns a promise the rail shows progress for');
    await result;
    await flush();
    assert.equal(h.banner(), null, 'a recovered hotkey removes the banner');
    assert.equal(h.toastCalls.length, 1, 'exactly one success toast');
    assert.match(h.toastCalls[0].message, /CTM is reachable again/);
    // Spread into a host-realm object: the module runs in a vm context whose literals carry that
    // realm's Object.prototype, which assert/strict's deepEqual would flag as a structural mismatch.
    assert.deepEqual({ ...h.toastCalls[0].options }, { key: 'hotkey-recheck', rateLimitMs: 0 });
  });

  test('still unreachable after Check again → the line names the check time and that the press still failed', async () => {
    const h = createPickupHarness();
    const broken = {
      state: 'unreachable',
      reason: "The screenshot hotkey couldn't reach CTM at 1:00 PM (timeout). Press Cmd+Shift+S to try again.",
      detail: { lastErrorAt: '1:00 PM', lastError: 'timeout' },
    };
    h.setFetch(() => Promise.resolve({ ok: true, json: async () => ({ supported: true, health: broken }) }));
    await h.pickup().refreshHealth({ force: true });
    await flush();
    await h.banner().actions[0].onClick();
    await flush();
    assert.match(h.bannerText(), /Checked at \d{2}:\d{2}:\d{2}: the last hotkey press still failed\.$/);
    assert.equal(h.toastCalls.length, 0, 'no success toast while the hotkey is still broken');
  });

  test('a failed status read rejects with HTTP <status> so the rail can paint "Failed: HTTP 503"', async () => {
    const h = createPickupHarness();
    h.setFetch(() => Promise.resolve({ ok: true, json: async () => ({ supported: true, health: { state: 'unreachable', reason: 'down', detail: {} } }) }));
    await h.pickup().refreshHealth({ force: true });
    await flush();
    const banner = h.banner();
    h.setFetch(() => Promise.resolve({ ok: false, status: 503 }));
    await assert.rejects(() => banner.actions[0].onClick(), /HTTP 503/);
    assert.equal(h.toastCalls.length, 0);
  });

  test('a network failure rejects with a named "network error: …"', async () => {
    const h = createPickupHarness();
    h.setFetch(() => Promise.resolve({ ok: true, json: async () => ({ supported: true, health: { state: 'unreachable', reason: 'down', detail: {} } }) }));
    await h.pickup().refreshHealth({ force: true });
    await flush();
    const banner = h.banner();
    h.setFetch(() => Promise.reject(new Error('socket closed')));
    await assert.rejects(() => banner.actions[0].onClick(), /network error: socket closed/);
  });

  test('a ctm-ws-reconnect while the server now answers ok removes the banner with no click', async () => {
    const h = createPickupHarness();
    h.setFetch(() => Promise.resolve({ ok: true, json: async () => ({ supported: true, health: { state: 'unreachable', reason: 'down', detail: {} } }) }));
    await h.pickup().refreshHealth({ force: true });
    await flush();
    assert.ok(h.banner(), 'the stale bar is present before the reconnect');
    h.setFetch(() => Promise.resolve({ ok: true, json: async () => ({ supported: true, health: { state: 'ok', reason: 'ready' } }) }));
    h.window.dispatch('ctm-ws-reconnect');
    await flush();
    assert.equal(h.banner(), null, 'reconnect re-reads health and the stale bar clears by itself');
  });
}

// ── Hotkey health (lib/hotkey-health.js) (folded from its own file: the test-file-count ratchet prefers growth inside existing files) ──
{
  // The pure
  // hotkey-health verdict.
  //
  // Before this, `handleHotkeyStatus` answered `running`/`registered` with substring tests, so a dead
  // daemon whose log still held "Global hotkey registered" reported healthy forever. These
  // cases pin the 8 states, the precedence, the dead-daemon-with-stale-log case and
  // the wrong-port case with both ports in `detail`.

  const { test } = require('node:test');
  const assert = require('node:assert/strict');

  const {
    HOTKEY_HEALTH_MESSAGES,
    HOTKEY_HEALTH_PRECEDENCE,
    deriveHotkeyHealth,
    formatHotkeyHealthMessage,
    readHotkeyPlistPort,
    readHotkeyLogTail,
  } = require('../lib/hotkey-health');

  const START = '[ctm-hotkey] Starting global hotkey daemon (Cmd+Shift+S -> CTM Screenshot)';
  const REGISTERED = '[ctm-hotkey] Global hotkey registered. Press Cmd+Shift+S anywhere to screenshot.';
  const TRIGGERED = '[ctm-hotkey] Screenshot triggered';
  const REQUEST_ERROR = '[ctm-hotkey] Request error: Could not connect to the server.';
  const SERVER_ERROR_500 = '[ctm-hotkey] Server returned HTTP 500';

  // The healthy baseline every case perturbs.
  const HEALTHY = {
    platform: 'darwin',
    binaryExists: true,
    plistExists: true,
    pid: 4471,
    logSinceStart: `${START}\n${REGISTERED}`,
    daemonPort: '3456',
    serverPort: '3456',
    permissionVerdict: null,
  };

  const STATES = [
    ['unsupported', { platform: 'linux' }],
    ['not_installed', { binaryExists: false }],
    // A gone plist over a HEALTHY fixture with a running pid is STILL ok — launchd keeps the
    // job running after its file is removed, so the hotkey works today (the boot self-heal restores
    // the file). Only with no live pid does a missing plist mean not_installed.
    ['ok', { plistExists: false }],
    ['not_installed', { plistExists: false, pid: null }],
    ['not_running', { pid: null }],
    ['not_registered', { logSinceStart: START }],
    ['wrong_port', { daemonPort: '3456', serverPort: '4000' }],
    ['permission_denied', { permissionVerdict: 'denied' }],
    ['unreachable', { logSinceStart: `${START}\n${REGISTERED}\n${TRIGGERED}\n${REQUEST_ERROR}` }],
    ['capture_failed', { logSinceStart: `${START}\n${REGISTERED}\n${TRIGGERED}\n${SERVER_ERROR_500}` }],
    ['ok', {}],
  ];

  test('each state is produced for its fixture', () => {
    for (const [expected, overrides] of STATES) {
      const health = deriveHotkeyHealth({ ...HEALTHY, ...overrides });
      assert.equal(health.state, expected, `${JSON.stringify(overrides)} -> ${expected}`);
      assert.equal(typeof health.reason, 'string');
      assert.ok(health.reason.length > 0, 'every state carries a plain reason');
      assert.ok(health.detail && 'pid' in health.detail && 'daemonPort' in health.detail, 'detail carries the facts');
    }
  });

  test('every state name appears in the precedence list, in precedence order', () => {
    assert.deepEqual(HOTKEY_HEALTH_PRECEDENCE, [
      'unsupported', 'not_installed', 'not_running', 'not_registered',
      'wrong_port', 'permission_denied', 'unreachable', 'capture_failed', 'ok',
    ]);
    for (const [state] of STATES) assert.ok(HOTKEY_HEALTH_PRECEDENCE.includes(state), state);
  });

  test('the precedence holds for every conflicting pair (first match wins)', () => {
    // Walk the list; for each adjacent pair the earlier state must win over the later one.
    const conflictFixtures = {
      unsupported: { platform: 'linux', binaryExists: false, plistExists: false, pid: null, logSinceStart: '', daemonPort: null, serverPort: '3456', permissionVerdict: 'denied' },
      not_installed: { binaryExists: false, pid: null, logSinceStart: '', daemonPort: null },
      not_running: { pid: null, logSinceStart: START, daemonPort: '9999' },
      not_registered: { logSinceStart: START, daemonPort: '9999', permissionVerdict: 'denied' },
      wrong_port: { daemonPort: '9999', permissionVerdict: 'denied', logSinceStart: `${START}\n${REGISTERED}` },
      permission_denied: { permissionVerdict: 'denied', logSinceStart: `${START}\n${REGISTERED}\n${REQUEST_ERROR}` },
      unreachable: { logSinceStart: `${START}\n${REGISTERED}\n${REQUEST_ERROR}` },
      capture_failed: { logSinceStart: `${START}\n${REGISTERED}\n${SERVER_ERROR_500}` },
      ok: {},
    };
    for (let index = 0; index < HOTKEY_HEALTH_PRECEDENCE.length; index += 1) {
      const state = HOTKEY_HEALTH_PRECEDENCE[index];
      const health = deriveHotkeyHealth({ ...HEALTHY, ...conflictFixtures[state] });
      assert.equal(health.state, state, `a fixture satisfying ${state} and every later state must report ${state}`);
    }
  });

  test('a dead daemon whose log still says "registered" is not_running, not healthy', () => {
    const health = deriveHotkeyHealth({ ...HEALTHY, pid: null, logSinceStart: `${START}\n${REGISTERED}` });
    assert.equal(health.state, 'not_running');
    assert.equal(health.detail.pid, null);
  });

  test('a plist CTM_PORT that differs from this server is wrong_port, with both ports in detail', () => {
    const health = deriveHotkeyHealth({ ...HEALTHY, daemonPort: '3456', serverPort: '3999' });
    assert.equal(health.state, 'wrong_port');
    assert.equal(health.detail.daemonPort, '3456');
    assert.equal(health.detail.serverPort, '3999');
    assert.match(health.reason, /3456/);
    assert.match(health.reason, /3999/);
  });

  test('only the lines after the LAST start line decide registered/unreachable', () => {
    // An earlier life registered and then errored; the current life is fine → ok.
    const restarted = [`${START}\n${REGISTERED}\n${REQUEST_ERROR}`, START, REGISTERED].join('\n');
    assert.equal(deriveHotkeyHealth({ ...HEALTHY, logSinceStart: restarted }).state, 'ok');
    // The current life registered but its last request failed → unreachable.
    const errored = [START, REGISTERED, TRIGGERED, REQUEST_ERROR].join('\n');
    assert.equal(deriveHotkeyHealth({ ...HEALTHY, logSinceStart: errored }).state, 'unreachable');
    // A fire AFTER the error means the daemon reached CTM again → ok.
    assert.equal(deriveHotkeyHealth({ ...HEALTHY, logSinceStart: `${errored}\n${TRIGGERED}` }).state, 'ok');
  });

  // ── Verdict ──

  test('a request error written before this CTM started is a restart artifact → ok', () => {
    const health = deriveHotkeyHealth({
      ...HEALTHY,
      logSinceStart: `${START}\n${REGISTERED}\n${TRIGGERED}\n${REQUEST_ERROR}`,
      logMtimeMs: 1000,
      serverStartedAtMs: 2000,
    });
    assert.equal(health.state, 'ok', 'the daemon failed while CTM was down, not now');
    assert.equal(health.detail.lastError, null);
  });

  test('a request error written while this CTM was up stays unreachable and the reason names it', () => {
    const health = deriveHotkeyHealth({
      ...HEALTHY,
      logSinceStart: `${START}\n${REGISTERED}\n${TRIGGERED}\n${REQUEST_ERROR}`,
      logMtimeMs: 3000,
      serverStartedAtMs: 2000,
    });
    assert.equal(health.state, 'unreachable');
    assert.match(health.reason, /Could not connect to the server\./);
    assert.match(health.reason, /Press Cmd\+Shift\+S to try again\./);
    // With no serverStartedAtMs (an older caller) the error is live — today's behaviour is unchanged.
    assert.equal(deriveHotkeyHealth({ ...HEALTHY, logSinceStart: `${START}\n${REGISTERED}\n${REQUEST_ERROR}` }).state, 'unreachable');
    // The boundary is inclusive: an error AT the start time is live.
    assert.equal(deriveHotkeyHealth({ ...HEALTHY, logSinceStart: `${START}\n${REGISTERED}\n${REQUEST_ERROR}`, logMtimeMs: 2000, serverStartedAtMs: 2000 }).state, 'unreachable');
  });

  test('a last line "Server returned HTTP 500" is capture_failed, with the status in the message', () => {
    const health = deriveHotkeyHealth({ ...HEALTHY, logSinceStart: `${START}\n${REGISTERED}\n${TRIGGERED}\n${SERVER_ERROR_500}` });
    assert.equal(health.state, 'capture_failed');
    assert.equal(health.detail.httpStatus, '500');
    assert.match(health.reason, /CTM answered HTTP 500\./);
    // A later successful fire means the daemon got through again → ok.
    assert.equal(deriveHotkeyHealth({ ...HEALTHY, logSinceStart: `${START}\n${REGISTERED}\n${SERVER_ERROR_500}\n${TRIGGERED}` }).state, 'ok');
    // Staleness applies to the HTTP refusal too.
    assert.equal(deriveHotkeyHealth({ ...HEALTHY, logSinceStart: `${START}\n${REGISTERED}\n${TRIGGERED}\n${SERVER_ERROR_500}`, logMtimeMs: 1000, serverStartedAtMs: 2000 }).state, 'ok');
    // A reach error is the more specific truth when the last request never arrived.
    assert.equal(deriveHotkeyHealth({ ...HEALTHY, logSinceStart: `${START}\n${REGISTERED}\n${REQUEST_ERROR}` }).state, 'unreachable');
  });

  test('unsupported never depends on any other fact (no host reads on non-darwin)', () => {
    const health = deriveHotkeyHealth({ platform: 'linux', binaryExists: true, plistExists: true, pid: 1 });
    assert.equal(health.state, 'unsupported');
    assert.equal(health.detail.pid, 1, 'the facts are still reported verbatim');
  });

  test('formatHotkeyHealthMessage fills every placeholder of the templates', () => {
    assert.equal(formatHotkeyHealthMessage('wrong_port', { daemonPort: '1', serverPort: '2' }),
      'The screenshot hotkey sends to port 1, but this CTM is on 2. Reinstall it from Settings → Integrations.');
    assert.match(formatHotkeyHealthMessage('permission_denied', { responsibleName: 'node' }), /Screen Recording is off for node/);
    assert.match(formatHotkeyHealthMessage('unreachable', { lastErrorAt: '1:00 PM' }), /couldn't reach CTM at 1:00 PM/);
    // The unreachable sentence now names the error and the only real retry (press the hotkey).
    assert.equal(formatHotkeyHealthMessage('unreachable', { lastErrorAt: '1:00 PM', lastError: 'Could not connect' }),
      "The screenshot hotkey couldn't reach CTM at 1:00 PM (Could not connect). Press Cmd+Shift+S to try again.");
    // The capture_failed sentence carries the HTTP status.
    assert.equal(formatHotkeyHealthMessage('capture_failed', { lastErrorAt: '1:00 PM', httpStatus: '500' }),
      'The screenshot hotkey reached CTM at 1:00 PM, but CTM answered HTTP 500.');
    // The other templates carry no placeholders and must come through verbatim.
    for (const state of ['not_installed', 'not_running', 'not_registered']) {
      assert.equal(formatHotkeyHealthMessage(state, {}), HOTKEY_HEALTH_MESSAGES[state]);
    }
  });

  test('the permission_denied message names the responsible binary', () => {
    const health = deriveHotkeyHealth({ ...HEALTHY, permissionVerdict: 'denied', responsibleName: 'node' });
    assert.equal(health.state, 'permission_denied');
    assert.equal(health.detail.responsibleName, 'node');
    assert.match(health.reason, /System Settings/);
  });

  test('a malformed/absent log is a fact, not a throw', () => {
    assert.equal(deriveHotkeyHealth({ platform: 'darwin', binaryExists: true, plistExists: true, pid: 9, logSinceStart: null }).state, 'not_registered');
    // With no facts at all, a darwin host is simply "not installed" — never a throw.
    assert.equal(deriveHotkeyHealth({ platform: 'darwin' }).state, 'not_installed');
    // Non-darwin defaults to unsupported without being told the platform.
    assert.equal(deriveHotkeyHealth({}).state, process.platform === 'darwin' ? 'not_installed' : 'unsupported');
  });

  test('readHotkeyPlistPort reads CTM_PORT from a plist, and null when absent/unreadable', async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hotkey-plist-'));
    const withPort = path.join(dir, 'with.plist');
    fs.writeFileSync(withPort, '<dict>\n  <key>CTM_PORT</key>\n  <string>4123</string>\n</dict>');
    assert.equal(await readHotkeyPlistPort(withPort), '4123');
    const withoutPort = path.join(dir, 'without.plist');
    fs.writeFileSync(withoutPort, '<dict><key>Label</key><string>com.ctm.hotkey</string></dict>');
    assert.equal(await readHotkeyPlistPort(withoutPort), null);
    assert.equal(await readHotkeyPlistPort(path.join(dir, 'nope.plist')), null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('readHotkeyLogTail tails at most 64 KB and reports an absent log as empty', async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hotkey-log-'));
    const logPath = path.join(dir, 'ctm-hotkey.log');
    fs.writeFileSync(logPath, 'x'.repeat(80 * 1024) + '\n' + REGISTERED);
    const tail = await readHotkeyLogTail({ logPath });
    assert.equal(tail.exists, true);
    assert.ok(tail.text.length <= 64 * 1024, 'never reads more than the last 64 KB');
    assert.ok(tail.text.includes('Global hotkey registered'), 'the tail keeps the newest lines');
    const missing = await readHotkeyLogTail({ logPath: path.join(dir, 'absent.log') });
    assert.deepEqual({ exists: missing.exists, text: missing.text }, { exists: false, text: '' });
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

// ── recent-capture ring (lib/screenshot-recent.js) (folded from its own file: the test-file-count ratchet prefers growth inside existing files) ──
{
  // The recent-capture
  // ring and its two routes.
  //
  // Why it exists: the capture broadcast only reaches open sockets, so a shot taken while the tab was
  // reconnecting vanished with no trace. The ring keeps the last 5 hotkey captures for 10 minutes
  // and `GET /api/screenshot/recent` hands the unopened ones back; `POST .../ack` retires one.

  const { test } = require('node:test');
  const assert = require('node:assert/strict');
  const { Readable } = require('node:stream');

  const recent = require('../lib/screenshot-recent');
  const {
    SCREENSHOT_RECENT_MAX,
    SCREENSHOT_RECENT_TTL_MS,
    createScreenshotRecentStore,
    handleScreenshotRecent,
    handleScreenshotRecentAck,
    _rememberHotkeyCapture,
    _recentHotkeyCaptures,
    _ackHotkeyCapture,
  } = recent;

  const T0 = 1_700_000_000_000; // a fixed epoch so the TTL test never depends on the clock

  // A minimal res: collects the status and the parsed JSON body.
  function fakeRes() {
    return {
      status: null,
      headers: null,
      body: null,
      writeHead(status, headers) { this.status = status; this.headers = headers; },
      end(text) { this.body = text == null ? null : JSON.parse(text); },
    };
  }

  // A minimal req: a stream so the handler's on('data')/on('end') fire in order. `null`/`undefined`
  // means an empty body; anything else is JSON-encoded.
  function fakeReq(body) {
    const req = new Readable({ read() {} });
    if (body != null) req.push(Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
    req.push(null);
    return req;
  }

  test('the ring constants are fixed (5 captures, 10 minutes)', () => {
    assert.equal(SCREENSHOT_RECENT_MAX, 5);
    assert.equal(SCREENSHOT_RECENT_TTL_MS, 600000);
  });

  test('remember records the last captures newest-first and reports them as pending', () => {
    const store = createScreenshotRecentStore();
    store.remember({ filename: 'a.png', ts: T0 }, T0);
    store.remember({ filename: 'b.png', ts: T0 + 1000 }, T0 + 1000);
    const pending = store.recent(T0 + 1000);
    assert.deepEqual(pending.map((capture) => capture.filename), ['b.png', 'a.png']);
    assert.equal(pending[0].ts, T0 + 1000);
    assert.equal(pending[0].openedBy, undefined, 'recent() exposes only filename/ts/ageMs');
  });

  test('remember caps the ring at 5 and drops the oldest', () => {
    const store = createScreenshotRecentStore();
    for (let i = 0; i < 7; i += 1) store.remember({ filename: `shot-${i}.png`, ts: T0 + i }, T0 + i);
    const pending = store.recent(T0 + 6);
    assert.equal(pending.length, 5);
    assert.deepEqual(pending.map((capture) => capture.filename), ['shot-6.png', 'shot-5.png', 'shot-4.png', 'shot-3.png', 'shot-2.png']);
  });

  test('remembering the same filename twice moves it to the front without duplicating', () => {
    const store = createScreenshotRecentStore();
    store.remember({ filename: 'a.png', ts: T0 }, T0);
    store.remember({ filename: 'b.png', ts: T0 + 1 }, T0 + 1);
    store.remember({ filename: 'a.png', ts: T0 + 2 }, T0 + 2);
    assert.deepEqual(store.recent(T0 + 2).map((capture) => capture.filename), ['a.png', 'b.png']);
  });

  test('a capture with no filename is not rememberable', () => {
    const store = createScreenshotRecentStore();
    assert.equal(store.remember({ ts: T0 }, T0), null);
    assert.equal(store.remember(null, T0), null);
    assert.equal(store.recent(T0).length, 0);
  });

  test('a capture older than the TTL is pruned from recent()', () => {
    const store = createScreenshotRecentStore();
    store.remember({ filename: 'old.png', ts: T0 }, T0);
    store.remember({ filename: 'fresh.png', ts: T0 + SCREENSHOT_RECENT_TTL_MS - 1 }, T0 + SCREENSHOT_RECENT_TTL_MS - 1);
    const pending = store.recent(T0 + SCREENSHOT_RECENT_TTL_MS + 1);
    assert.deepEqual(pending.map((capture) => capture.filename), ['fresh.png']);
    // One millisecond past the TTL, it is gone.
    assert.deepEqual(store.recent(T0 + SCREENSHOT_RECENT_TTL_MS * 2).map((capture) => capture.filename), []);
  });

  test('ack("opened") retires a capture so it is no longer recent', () => {
    const store = createScreenshotRecentStore();
    store.remember({ filename: 'a.png', ts: T0 }, T0);
    assert.equal(store.ack('a.png', 'opened', 'tab-1', T0), true);
    assert.deepEqual(store.recent(T0), []);
  });

  test('ack("dismissed") also retires it, and an unknown filename or action is false', () => {
    const store = createScreenshotRecentStore();
    store.remember({ filename: 'a.png', ts: T0 }, T0);
    assert.equal(store.ack('missing.png', 'opened', null, T0), false);
    assert.equal(store.ack('a.png', 'sideways', null, T0), false);
    assert.deepEqual(store.recent(T0).map((capture) => capture.filename), ['a.png'], 'a rejected ack leaves it pending');
    assert.equal(store.ack('a.png', 'dismissed', null, T0), true);
    assert.deepEqual(store.recent(T0), []);
  });

  test('module singleton helpers write and read the same ring', () => {
    const filename = `singleton-${process.pid}.png`;
    const now = Date.now();
    _rememberHotkeyCapture({ filename, ts: now }, now);
    assert.ok(_recentHotkeyCaptures().some((capture) => capture.filename === filename));
    assert.equal(_ackHotkeyCapture(filename, 'dismissed'), true);
    assert.ok(!_recentHotkeyCaptures().some((capture) => capture.filename === filename));
  });

  test('GET /api/screenshot/recent answers 200 with the pending captures', async () => {
    const filename = `route-${process.pid}.png`;
    _rememberHotkeyCapture({ filename, ts: Date.now() });
    const res = fakeRes();
    handleScreenshotRecent(fakeReq(), res);
    assert.equal(res.status, 200);
    assert.equal(res.headers['Content-Type'], 'application/json');
    assert.ok(Array.isArray(res.body.captures));
    assert.ok(res.body.captures.some((capture) => capture.filename === filename));
    _ackHotkeyCapture(filename, 'dismissed'); // clean up the singleton
  });

  test('POST ack answers 200 {ok:true} for a known capture and 404 unknown_capture otherwise', async () => {
    const filename = `ack-${process.pid}.png`;
    _rememberHotkeyCapture({ filename, ts: Date.now() });

    const ok = fakeRes();
    await handleScreenshotRecentAck(fakeReq({ action: 'opened' }), ok, { pathname: `/api/screenshot/recent/${filename}/ack` });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body, { ok: true });

    const missing = fakeRes();
    await handleScreenshotRecentAck(fakeReq({ action: 'opened' }), missing, { pathname: '/api/screenshot/recent/never-existed.png/ack' });
    assert.equal(missing.status, 404);
    assert.deepEqual(missing.body, { error: 'unknown_capture' });
  });

  test('POST ack rejects a missing or unknown action with 400 invalid_action', async () => {
    const filename = `ack-bad-${process.pid}.png`;
    _rememberHotkeyCapture({ filename, ts: Date.now() });
    for (const body of [{}, { action: 'deleted' }, null]) {
      const res = fakeRes();
      await handleScreenshotRecentAck(fakeReq(body), res, { pathname: `/api/screenshot/recent/${filename}/ack` });
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.deepEqual(res.body, { error: 'invalid_action' });
    }
    _ackHotkeyCapture(filename, 'dismissed'); // clean up the singleton
  });

  test('POST ack decodes a percent-encoded filename', async () => {
    const filename = `weird name ${process.pid}.png`;
    _rememberHotkeyCapture({ filename, ts: Date.now() });
    const res = fakeRes();
    await handleScreenshotRecentAck(fakeReq({ action: 'dismissed' }), res, { pathname: `/api/screenshot/recent/${encodeURIComponent(filename)}/ack` });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { ok: true });
  });
}
