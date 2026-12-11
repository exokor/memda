// @test-inputs: ../../../public/css/app.css
'use strict';
const S = require('../state');
const pmakeElement = require('../parts/01-make-element');
const assert = require('node:assert');



// Regression for the stale-Conv-tab incident: the bounded catch-up ladder
// (~30s) exhausted BEFORE a slow durable import landed (post-restart sweep backlog), the
// entry was deleted, and the later conversation-updated push found nothing to kick — the
// tab stayed stale until a manual reload. The fix PARKS the exhausted entry (no timer) so
// the push still triggers exactly one fetch.
S.describe('conversation catch-up parked ladder', () => {
  S.beforeEach(() => {
    pmakeElement.resetState();
    for (const [sid, pending] of S.SV._conversationCatchUps) {
      if (pending && pending.timer) clearTimeout(pending.timer);
      S.SV._conversationCatchUps.delete(sid);
    }
  });

  S.test('exhausted ladder parks the entry; a conversation-updated push kicks one fetch and re-renders', async () => {
    const sid = 'sess-parked';
    const container = pmakeElement.mkContainer(sid);
    // Prime serves a STALE page (catchingUp) — arms the timed ladder.
    S._fetchImpl = async () => ({ ok: true, json: async () => ({
      messages: [{ role: 'user', text: 'Prompt', parentUuid: 'u1', timestamp: 'T1' }],
      total: 1, has_more: false, catchingUp: true,
    })});
    await S.SV._primeConversationView(sid, container);
    const armed = S.SV._conversationCatchUps.get(sid);
    assert.ok(armed && armed.timer, 'stale prime arms the timed ladder');
    clearTimeout(armed.timer);

    // Drive the ladder past its last rung — the entry must be PARKED, not dropped.
    const token = S.SV._streamState._primeToken.get(sid);
    S.SV._scheduleConversationCatchUp(sid, container, token, S.SV._CONVERSATION_CATCHUP_DELAYS_MS.length);
    const parked = S.SV._conversationCatchUps.get(sid);
    assert.ok(parked, 'exhausted ladder keeps a parked entry');
    // The exhausted rung keeps a LOW-FREQUENCY safety poll rather than no timer at all:
    // push is still the primary wake-up, but a missed publication must not park a visible
    // stale tab forever. What matters is that the entry survives to be kicked.
    assert.ok(parked.timer, 'parked entry keeps a slow safety poll');
    assert.strictEqual(
      parked.attempt >= S.SV._CONVERSATION_CATCHUP_DELAYS_MS.length, true,
      'parked entry is past the fast ladder',
    );
    assert.strictEqual(parked.running, false);

    // The durable import finally lands and the server pushes conversation-updated.
    S._fetchImpl = async () => ({ ok: true, json: async () => ({
      messages: [
        { role: 'user', text: 'Prompt', parentUuid: 'u1', timestamp: 'T1' },
        { role: 'assistant', text: 'Late final answer', parentUuid: 'a1', timestamp: 'T2' },
      ],
      total: 2, has_more: false,
    })});
    S.SV.handleStreamMessage({ type: 'conversation-updated', ctmSessionId: sid, sourceId: 'agent-1', inserted: 2 });
    for (let i = 0; i < 50 && S.SV._conversationCatchUps.get(sid); i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.ok(pmakeElement.rowByParent(container, 'a1'), 'push refreshed the stale tab with the late final');
    assert.strictEqual(S.SV._conversationCatchUps.get(sid), undefined, 'fresh page clears the catch-up entry');
  });

  S.test('catch-up fetch renders a syncing page instead of discarding it', async () => {
    const sid = 'sess-catchup-renders-stale';
    const container = pmakeElement.mkContainer(sid);
    S._fetchImpl = async () => ({ ok: true, json: async () => ({
      messages: [{ role: 'user', text: 'Prompt', parentUuid: 'u1', timestamp: 'T1' }],
      total: 1,
      has_more: false,
      catchingUp: true,
    })});
    await S.SV._primeConversationView(sid, container);
    const armed = S.SV._conversationCatchUps.get(sid);
    assert.ok(armed && armed.timer, 'stale prime arms the timed ladder');
    clearTimeout(armed.timer);

    S._fetchImpl = async () => ({ ok: true, json: async () => ({
      messages: [
        { role: 'user', text: 'Prompt', parentUuid: 'u1', timestamp: 'T1' },
        { role: 'assistant', text: 'Complete but still flagged', parentUuid: 'a-stale', timestamp: 'T2' },
      ],
      total: 2,
      has_more: false,
      catchingUp: true,
      rowHwm: { rowCount: 2, maxRowId: 20, maxMessageIndex: 1, rowMaxTimestamp: '2026-06-01T00:00:02.000Z' },
    })});
    S.SV.handleStreamMessage({ type: 'conversation-updated', ctmSessionId: sid, inserted: 1 });
    assert.equal(await pmakeElement.waitFor(() => pmakeElement.rowByParent(container, 'a-stale')), true);
    assert.ok(pmakeElement.rowByParent(container, 'a-stale'), 'a syncing page still rendered the complete transcript');
    // v4 carries no importer-lag byte counts, so `status: syncing` is the whole signal: the chip
    // stays on until the importer catches up and the page comes back `ready`.
    assert.strictEqual(container.dataset.syncing, '1', 'a syncing page keeps the chip on');
    const pending = S.SV._conversationCatchUps.get(sid);
    assert.ok(pending, 'still polls because the server asked for a refresh');
    if (pending.timer) clearTimeout(pending.timer);
    S.SV._cancelConversationCatchUp(sid);
  });

  S.test('visibility on a parked entry performs a full re-prime', async () => {
    const sid = 'sess-parked-visible';
    const container = pmakeElement.mkContainer(sid);
    S._fetchImpl = async () => ({ ok: true, json: async () => ({
      messages: [{ role: 'user', text: 'Prompt', parentUuid: 'u1', timestamp: 'T1' }],
      total: 1,
      has_more: false,
      catchingUp: true,
      dbLagBytes: 12,
    })});
    await S.SV._primeConversationView(sid, container);
    const armed = S.SV._conversationCatchUps.get(sid);
    assert.ok(armed && armed.timer);
    clearTimeout(armed.timer);
    const token = S.SV._streamState._primeToken.get(sid);
    S.SV._scheduleConversationCatchUp(sid, container, token, S.SV._CONVERSATION_CATCHUP_DELAYS_MS.length);
    const parked = S.SV._conversationCatchUps.get(sid);
    assert.strictEqual(
      parked?.attempt >= S.SV._CONVERSATION_CATCHUP_DELAYS_MS.length, true,
      'entry is parked past the fast ladder',
    );
    // Park keeps only the slow safety poll; visibility must still force a full re-prime.
    clearTimeout(parked.timer);
    parked.timer = null;

    let fetches = 0;
    S._fetchImpl = async () => {
      fetches += 1;
      return { ok: true, json: async () => ({
        messages: [
          { role: 'user', text: 'Prompt', parentUuid: 'u1', timestamp: 'T1' },
          { role: 'assistant', text: 'Visible re-prime final', parentUuid: 'a-visible', timestamp: 'T2' },
        ],
        total: 2,
        has_more: false,
      }) };
    };
    S.SV._resumeConversationFreshnessOnVisible();
    assert.equal(await pmakeElement.waitFor(() => pmakeElement.rowByParent(container, 'a-visible')), true);
    assert.equal(fetches, 1, 'visibility used one full prime fetch');
    assert.ok(pmakeElement.rowByParent(container, 'a-visible'));
    assert.strictEqual(S.SV._conversationCatchUps.get(sid), undefined, 'full prime clears the parked entry');
  });

  S.test('document hide suspends conversation ownership without consuming refresh debt', async () => {
    const sid = 'sess-document-hidden';
    const container = pmakeElement.mkContainer(sid);
    let fetches = 0;
    S._fetchImpl = async () => {
      fetches += 1;
      return { ok: true, json: async () => ({
        messages: [{ id: 'visible-row', role: 'user', text: 'Visible', timestamp: 'T1' }],
        total: 1,
        has_more: false,
      }) };
    };
    await S.SV._primeConversationView(sid, container);
    assert.equal(S.SV._conversationTimelineDiagnostics(sid).lifecycle, 'active');

    S.fakeDocument.hidden = true;
    S.fakeDocument.visibilityState = 'hidden';
    S.SV._handleConversationDocumentVisibilityChange();
    let diagnostics = S.SV._conversationTimelineDiagnostics(sid);
    assert.equal(diagnostics.lifecycle, 'suspended');
    assert.equal(diagnostics.pendingRequestCount, 0);
    assert.equal(diagnostics.refreshTimerArmed, false);

    await S.SV._primeConversationView(sid, container, { force: true, retryAfterMs: 60_000 });
    diagnostics = S.SV._conversationTimelineDiagnostics(sid);
    assert.equal(fetches, 1, 'hidden scheduling does not issue another request');
    assert.equal(diagnostics.lifecycle, 'suspended');
    assert.equal(diagnostics.refreshDebt.reason, 'document-hidden');
    assert.equal(diagnostics.refreshTimerArmed, false, 'hidden debt is retained without a timer');

    S.fakeDocument.hidden = false;
    S.fakeDocument.visibilityState = 'visible';
    S.SV._handleConversationDocumentVisibilityChange();
    diagnostics = S.SV._conversationTimelineDiagnostics(sid);
    assert.equal(diagnostics.lifecycle, 'active');
    assert.equal(diagnostics.refreshTimerArmed, true, 'resume re-arms the retained debt once');
    S.SV._streamState._conversationControllers.dispose(sid, 'test-complete');
  });

  S.test('document visibility resumes only the currently visible conversation surface', async () => {
    const visibleId = 'sess-doc-visible';
    const hiddenId = 'sess-doc-hidden-tab';
    const visible = pmakeElement.mkContainer(visibleId);
    const hidden = pmakeElement.mkContainer(hiddenId);
    S._fetchImpl = async url => ({ ok: true, json: async () => ({ messages: [{
      id: String(url).includes(hiddenId) ? 'hidden' : 'visible', role: 'user', text: 'row', timestamp: 'T1',
    }], total: 1, has_more: false }) });
    await S.SV._primeConversationView(visibleId, visible);
    await S.SV._primeConversationView(hiddenId, hidden);
    S.fakeDocument.hidden = true;
    S.fakeDocument.visibilityState = 'hidden';
    S.SV._handleConversationDocumentVisibilityChange();
    S.SV._streamState.activeView.set(visibleId, 'conversation');
    S.SV._streamState.activeView.set(hiddenId, 'terminal');
    S.fakeDocument.hidden = false;
    S.fakeDocument.visibilityState = 'visible';
    S.SV._handleConversationDocumentVisibilityChange();
    assert.equal(S.SV._conversationTimelineDiagnostics(visibleId).lifecycle, 'active');
    const hiddenState = S.SV._conversationTimelineDiagnostics(hiddenId);
    assert.equal(hiddenState.lifecycle, 'suspended');
    assert.equal(hiddenState.refreshDebt.reason, 'document-hidden');
    assert.equal(hiddenState.refreshTimerArmed, false);
  });

  // The freshness chip is the only signal that a Conv tab has stopped keeping up, and it used
  // to be incapable of saying so: its text was written only when a fetch reached the renderer
  // and was never revisited, and the age was floored at one minute. A view that stopped
  // refreshing therefore displayed "Synced 1 min ago" indefinitely over hours-old content —
  // the most reassuring possible reading, permanently frozen.
  S.test('freshness chip reports age truthfully and keeps ticking without a new fetch', async () => {
    const sid = 'sess-freshness-chip';
    const container = pmakeElement.mkContainer(sid);
    const chipOf = () => pmakeElement.findByClass(container, 'conversation-freshness-chip');

    const realNow = Date.now;
    try {
      let now = 1_800_000_000_000;
      Date.now = () => now;
      const page = {
        messages: [{ role: 'user', text: 'Prompt', parentUuid: 'u1', timestamp: 'T1' }],
        freshnessEnvelope: { generatedAtMs: now, staleReason: 'import-deferred' },
      };

      S.SV._renderConversationFreshnessBadge(sid, container, page);
      assert.match(chipOf()?.textContent || '', /^Synced just now · history catching up · Retry$/,
        'a page fetched seconds ago must not claim a minute of age');

      // No further fetch — only time passes. The chip must age on its own.
      now += 7 * 60_000;
      S.SV._refreshConversationFreshnessBadges();
      assert.match(chipOf()?.textContent || '', /^Synced 7 min ago/, 'age must advance without a refetch');

      now += 3 * 3_600_000;
      S.SV._refreshConversationFreshnessBadges();
      assert.match(chipOf()?.textContent || '', /^Synced 3h ago/, 'hours-scale staleness must read as hours');

      now += 2 * 86_400_000;
      S.SV._refreshConversationFreshnessBadges();
      assert.match(chipOf()?.textContent || '', /^Synced 2d ago/, 'days-scale staleness must read as days');

      // A genuinely fresh page clears the chip.
      S.SV._renderConversationFreshnessBadge(sid, container, {
        messages: page.messages,
        freshnessEnvelope: { generatedAtMs: now, staleReason: '' },
      });
      assert.strictEqual(chipOf(), null, 'a fresh page removes the chip');
    } finally {
      Date.now = realNow;
      S.SV._refreshConversationFreshnessBadges();
    }
  });

  S.test('freshness age wording is truthful at every scale', () => {
    assert.strictEqual(S.SV._conversationFreshnessAgeText(0), 'Synced just now');
    assert.strictEqual(S.SV._conversationFreshnessAgeText(59_000), 'Synced just now');
    assert.strictEqual(S.SV._conversationFreshnessAgeText(60_000), 'Synced 1 min ago');
    assert.strictEqual(S.SV._conversationFreshnessAgeText(59 * 60_000), 'Synced 59 min ago');
    assert.strictEqual(S.SV._conversationFreshnessAgeText(60 * 60_000), 'Synced 1h ago');
    assert.strictEqual(S.SV._conversationFreshnessAgeText(29 * 3_600_000), 'Synced 1d ago');
  });

  // Regression for the stale-Conv-tab incident: the Conv tab sat far behind
  // 29h behind while /api/session/messages served the newest turns correctly on every poll.
  // Cause: _applyConversationPage returns false when its DOM reconcile is SUPERSEDED
  // mid-flight (the reconcile yields per node and aborts once the view's reconcile token
  // moves). Every call site treated that as "delivered" and returned — no re-render, no
  // timer, and on the prime path no catch-up entry at all, so neither the conversation-
  // updated push nor the visibility net had anything to revive. The page was dropped and
  // the tab kept its old DOM indefinitely, under a freshness chip that still read
  // "Synced 1 min ago". A superseded render must re-arm recovery.
  //
  // supersedeDuringRender() reproduces the abort deterministically: the reconcile awaits
  // between nodes, so a microtask that keeps moving _ctmConversationReconcileToken lands
  // inside the loop and invalidates it, exactly as a concurrent apply would.
  function supersedeDuringRender(container, ticks = 60) {
    const renderOwner = container._ctmConversationStructure?.turnList || container;
    let remaining = ticks;
    const bump = () => {
      if (remaining-- <= 0) return;
      renderOwner._ctmConversationReconcileToken = Number(renderOwner._ctmConversationReconcileToken || 0) + 1;
      queueMicrotask(bump);
    };
    queueMicrotask(bump);
    return () => { remaining = 0; };
  }

  S.test('a superseded prime render arms recovery instead of stranding a stale view', async () => {
    const sid = 'sess-superseded-prime';
    const container = pmakeElement.mkContainer(sid);
    // First prime serves a FRESH page: it renders, and arms no ladder. Any catch-up entry
    // observed after the second prime can therefore only come from the supersession path.
    S._fetchImpl = async () => ({ ok: true, json: async () => ({
      messages: [{ role: 'user', text: 'Old prompt', parentUuid: 'u-old', timestamp: 'T1' }],
      total: 1, has_more: false,
    })});
    await S.SV._primeConversationView(sid, container);
    assert.ok(pmakeElement.rowByParent(container, 'u-old'), 'first prime rendered');
    assert.strictEqual(S.SV._conversationCatchUps.get(sid), undefined, 'fresh prime arms no ladder');

    // Second prime carries the newer turn, but its reconcile is superseded mid-render.
    S._fetchImpl = async () => ({ ok: true, json: async () => ({
      messages: [
        { role: 'user', text: 'Old prompt', parentUuid: 'u-old', timestamp: 'T1' },
        { role: 'assistant', text: 'Newest answer', parentUuid: 'a-new', timestamp: 'T2' },
      ],
      total: 2, has_more: false,
    })});
    const stop = supersedeDuringRender(container);
    await S.SV._primeConversationView(sid, container, { force: true, fresh: true });
    stop();

    const pending = S.SV._conversationCatchUps.get(sid);
    assert.ok(pending, 'a dropped page must leave a catch-up entry behind');
    assert.ok(pending.timer, 'the dropped page must be retried on a timer');
    clearTimeout(pending.timer);
    S.SV._cancelConversationCatchUp(sid);
  });

  S.test('a superseded catch-up render re-arms the ladder instead of killing it', async () => {
    const sid = 'sess-superseded-catchup';
    const container = pmakeElement.mkContainer(sid);
    S._fetchImpl = async () => ({ ok: true, json: async () => ({
      messages: [{ role: 'user', text: 'Prompt', parentUuid: 'u1', timestamp: 'T1' }],
      total: 1, has_more: false, catchingUp: true, dbLagBytes: 4,
    })});
    await S.SV._primeConversationView(sid, container);
    const armed = S.SV._conversationCatchUps.get(sid);
    assert.ok(armed && armed.timer, 'stale prime arms the timed ladder');
    clearTimeout(armed.timer);
    armed.timer = null;

    S._fetchImpl = async () => ({ ok: true, json: async () => ({
      messages: [
        { role: 'user', text: 'Prompt', parentUuid: 'u1', timestamp: 'T1' },
        { role: 'assistant', text: 'Late final', parentUuid: 'a-late', timestamp: 'T2' },
      ],
      total: 2, has_more: false, catchingUp: true, dbLagBytes: 4,
    })});
    // A push runs the catch-up fetch now; its render is superseded mid-flight.
    const stop = supersedeDuringRender(container);
    S.SV.handleStreamMessage({ type: 'conversation-updated', ctmSessionId: sid, inserted: 1 });
    await pmakeElement.waitFor(() => S.SV._conversationCatchUps.get(sid)?.running === false);
    stop();

    const pending = S.SV._conversationCatchUps.get(sid);
    assert.ok(pending, 'the ladder entry survives a superseded render');
    assert.ok(pending.timer, 'the ladder re-arms rather than going dark');
    clearTimeout(pending.timer);
    S.SV._cancelConversationCatchUp(sid);
  });

  S.test('reconnect on a parked entry performs a full re-prime', async () => {
    const sid = 'sess-parked-reconnect';
    const container = pmakeElement.mkContainer(sid);
    globalThis.state = { activeTab: sid };
    S._fetchImpl = async () => ({ ok: true, json: async () => ({
      messages: [{ role: 'user', text: 'Prompt', parentUuid: 'u1', timestamp: 'T1' }],
      total: 1,
      has_more: false,
      catchingUp: true,
      dbLagBytes: 8,
    })});
    await S.SV._primeConversationView(sid, container);
    const armed = S.SV._conversationCatchUps.get(sid);
    assert.ok(armed && armed.timer);
    clearTimeout(armed.timer);
    const token = S.SV._streamState._primeToken.get(sid);
    S.SV._scheduleConversationCatchUp(sid, container, token, S.SV._CONVERSATION_CATCHUP_DELAYS_MS.length);

    S._fetchImpl = async () => ({ ok: true, json: async () => ({
      messages: [
        { role: 'user', text: 'Prompt', parentUuid: 'u1', timestamp: 'T1' },
        { role: 'assistant', text: 'Reconnect re-prime final', parentUuid: 'a-reconnect-parked', timestamp: 'T2' },
      ],
      total: 2,
      has_more: false,
    })});
    S.SV._resumeConversationFreshnessOnReconnect('test-reconnect');
    assert.equal(await pmakeElement.waitFor(() => pmakeElement.rowByParent(container, 'a-reconnect-parked')), true);
    assert.ok(pmakeElement.rowByParent(container, 'a-reconnect-parked'));
    assert.strictEqual(S.SV._conversationCatchUps.get(sid), undefined);
  });

  S.test('a push with no catch-up entry (view served fresh) does not refetch', async () => {
    const sid = 'sess-fresh';
    const container = pmakeElement.mkContainer(sid);
    S._fetchImpl = async () => ({ ok: true, json: async () => ({
      messages: [{ role: 'user', text: 'Prompt', parentUuid: 'u1', timestamp: 'T1' }],
      total: 1, has_more: false,
    })});
    await S.SV._primeConversationView(sid, container);
    assert.strictEqual(S.SV._conversationCatchUps.get(sid), undefined, 'fresh prime arms no ladder');

    let fetches = 0;
    S._fetchImpl = async () => { fetches++; return { ok: true, json: async () => ({ messages: [], total: 0 }) }; };
    S.SV.handleStreamMessage({ type: 'conversation-updated', ctmSessionId: sid, sourceId: 'agent-1', inserted: 1 });
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(fetches, 0, 'no entry → push ignored (live tabs are not re-render-churned)');
  });

  S.test('a push with a newer row HWM refetches a view that previously served fresh', async () => {
    const sid = 'sess-hwm-newer';
    const container = pmakeElement.mkContainer(sid);
    let fetches = 0;
    S._fetchImpl = async () => {
      fetches += 1;
      const fresh = fetches > 1;
      return { ok: true, json: async () => ({
        messages: fresh
          ? [
              { role: 'user', text: 'Prompt', parentUuid: 'u1', timestamp: 'T1' },
              { role: 'assistant', text: 'New final answer', parentUuid: 'a1', timestamp: 'T2' },
            ]
          : [{ role: 'user', text: 'Prompt', parentUuid: 'u1', timestamp: 'T1' }],
        total: fresh ? 2 : 1,
        has_more: false,
        rowHwm: fresh
          ? { rowCount: 2, maxRowId: 12, maxMessageIndex: 1, rowMaxTimestamp: '2026-06-01T00:00:02.000Z' }
          : { rowCount: 1, maxRowId: 10, maxMessageIndex: 0, rowMaxTimestamp: '2026-06-01T00:00:01.000Z' },
      }) };
    };

    await S.SV._primeConversationView(sid, container);
    assert.strictEqual(S.SV._conversationCatchUps.get(sid), undefined, 'fresh prime arms no ladder');
    S.SV.handleStreamMessage({
      type: 'conversation-updated',
      ctmSessionId: sid,
      inserted: 1,
      rowHwm: { rowCount: 2, maxRowId: 12, maxMessageIndex: 1, rowMaxTimestamp: '2026-06-01T00:00:02.000Z' },
    });
    for (let i = 0; i < 50 && !pmakeElement.rowByParent(container, 'a1'); i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.strictEqual(fetches, 2, 'newer HWM triggers one fresh refetch');
    assert.ok(pmakeElement.rowByParent(container, 'a1'), 'new final answer rendered after HWM push');
    assert.strictEqual(container.dataset.syncing, '0', 'syncing chip clears after fresh render');
  });

  S.test('a push with the same row HWM does not refetch a fresh view', async () => {
    const sid = 'sess-hwm-same';
    const container = pmakeElement.mkContainer(sid);
    S._fetchImpl = async () => ({ ok: true, json: async () => ({
      messages: [{ role: 'user', text: 'Prompt', parentUuid: 'u1', timestamp: 'T1' }],
      total: 1,
      has_more: false,
      rowHwm: { rowCount: 1, maxRowId: 10, maxMessageIndex: 0, rowMaxTimestamp: '2026-06-01T00:00:01.000Z' },
    })});
    await S.SV._primeConversationView(sid, container);

    let fetches = 0;
    S._fetchImpl = async () => { fetches += 1; return { ok: true, json: async () => ({ messages: [], total: 0 }) }; };
    S.SV.handleStreamMessage({
      type: 'conversation-updated',
      ctmSessionId: sid,
      inserted: 0,
      rowHwm: { rowCount: 1, maxRowId: 10, maxMessageIndex: 0, rowMaxTimestamp: '2026-06-01T00:00:01.000Z' },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(fetches, 0, 'same HWM does not churn the rendered view');
  });

  S.test('WebSocket reconnect primes the visible conversation view even without a pushed HWM', async () => {
    const sid = 'sess-reconnect';
    const container = pmakeElement.mkContainer(sid);
    globalThis.state = { activeTab: sid };
    let fetches = 0;
    S._fetchImpl = async () => {
      fetches += 1;
      return { ok: true, json: async () => ({
        messages: [{ role: 'assistant', text: 'reconnected final', parentUuid: 'a-reconnect', timestamp: 'T2' }],
        total: 1,
        has_more: false,
        rowHwm: { rowCount: 1, maxRowId: 1, maxMessageIndex: 0, rowMaxTimestamp: 'T2' },
      }) };
    };

    S.SV._resumeConversationFreshnessOnReconnect('test-reconnect');
    for (let i = 0; i < 50 && !pmakeElement.rowByParent(container, 'a-reconnect'); i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(fetches, 1, 'reconnect triggers one fresh prime for the visible conversation view');
    assert.ok(pmakeElement.rowByParent(container, 'a-reconnect'), 'reconnected content rendered');
  });
});

// ── Conversation-view turn-addressed history: live rows fold by turnId; outline, jump, elision ──
S.describe('One timeline, outline and jumps', () => {
  S.beforeEach(() => { pmakeElement.resetState(); });

  const v4Page = (turns, extra = {}) => ({
    contractVersion: 4, status: 'ready', generation: '2', hasOlder: false, hasNewer: false,
    turnCount: turns.length, turns, ...extra,
  });
  const v4TurnRecord = (ordinal, extra = {}) => ({
    turnId: `t${ordinal}`, ordinal, kind: 'human', firstPositionKey: `0000${ordinal}|a`,
    cursor: `0000${ordinal}|a|t${ordinal}|2`, startedAtMs: 1000 + ordinal, endedAtMs: 1000 + ordinal,
    rowCount: 2, byteCount: 20,
    prompt: { stableKey: `p${ordinal}`, text: `prompt ${ordinal}`, createdAtMs: 1000 + ordinal, provenance: 'human' },
    entries: [{ kind: 'answer', stableKeys: [`a${ordinal}`], text: `answer ${ordinal}`, createdAtMs: 1001 + ordinal, final: true, hiddenReasoningCount: 0 }],
    ...extra,
  });
  const jsonResponse = (body) => ({ ok: true, status: 200, headers: { get() { return null; } }, json: async () => body });
  const turnNode = (container, turnId) => pmakeElement.findAllByClass(container, 'prompt-turn').find(node => node.dataset.turnId === turnId);

  S.test('a live answer row folds into its turn by turnId even when a newer turn exists in the DOM', async () => {
    const sid = 'sess-live-fold-by-turn-id';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    S._fetchImpl = async () => jsonResponse(v4Page([
      v4TurnRecord(1, { entries: [] }),
      v4TurnRecord(2, { entries: [] }),
    ]));
    await S.SV._primeConversationView(sid, container);
    await pmakeElement.settleProjection(sid);
    assert.ok(turnNode(container, 't1') && turnNode(container, 't2'), 'both turns are on screen');

    // The answer to the OLDER turn arrives after the newer prompt: it belongs to t1.
    S.SV.handleStreamMessage({
      type: 'stream-event', ctmSessionId: sid, id: 'late-answer', turnId: 't1', kind: 'assistant_final',
      data: { type: 'assistant', text: 'Late answer for the first turn' }, timestamp: '2026-09-20T10:00:03.000Z',
    });
    await pmakeElement.settleProjection(sid);
    assert.match(turnNode(container, 't1').textContent, /Late answer for the first turn/);
    assert.doesNotMatch(turnNode(container, 't2').textContent, /Late answer/, 'never attached to the DOM-latest turn');
    assert.equal(pmakeElement.findAllByClass(container, 'prompt-turn').length, 2, 'no third turn was minted');
  });

  S.test('a live prompt creates a keyed turn whose header is never empty and which the store owns', async () => {
    const sid = 'sess-live-prompt-keyed';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    S._fetchImpl = async () => jsonResponse(v4Page([v4TurnRecord(1)]));
    await S.SV._primeConversationView(sid, container);
    await pmakeElement.settleProjection(sid);
    S.SV.handleStreamMessage({
      type: 'stream-event', ctmSessionId: sid, id: 'live-prompt-2', turnId: 'live-t2', kind: 'user_prompt', provenance: 'human',
      data: { type: 'user', text: 'a brand new prompt' }, timestamp: '2026-09-20T10:05:00.000Z',
    });
    await pmakeElement.settleProjection(sid);
    const node = turnNode(container, 'live-t2');
    assert.ok(node, 'the live turn is attached by its turnId');
    assert.match(pmakeElement.findByClass(node, 'prompt-turn-head-main').textContent, /a brand new prompt/);
    assert.ok(S.SV._conversationController(sid, container).store.turnById('live-t2'), 'the store holds it');
  });

  S.test('the prime asks for the outline; the panel lists every turn and a jump to a non-resident turn fetches around=', async () => {
    const sid = 'sess-outline-jump';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    const urls = [];
    const outline = [0, 1, 2, 3, 4].map(ordinal => ({
      ordinal, turnId: `t${ordinal}`, kind: ordinal === 2 ? 'compaction' : 'human',
      promptPreview: `prompt ${ordinal}`, startedAtMs: 1000 + ordinal,
    }));
    S._fetchImpl = async (url) => {
      urls.push(String(url));
      if (/around=t1/.test(String(url))) {
        return jsonResponse(v4Page([v4TurnRecord(0), v4TurnRecord(1), v4TurnRecord(2)], { hasOlder: false, hasNewer: true }));
      }
      return jsonResponse(v4Page([v4TurnRecord(3), v4TurnRecord(4)], { hasOlder: true, olderCursor: '00003|a|t3|2', outline }));
    };
    await S.SV._primeConversationView(sid, container);
    await pmakeElement.settleProjection(sid);
    assert.match(urls[0], /outline=1/, 'the prime carries outline=1');

    const panel = container._ctmConversationOutline;
    assert.ok(panel, 'the outline panel exists beside the chrome');
    assert.equal(panel.parentNode, container.parentNode, 'outside the scroller');
    assert.match(panel._ctmSummary.textContent, /Outline · 5 turns/);
    panel.open = true;
    panel.dispatchEvent({ type: 'toggle' });
    const rows = pmakeElement.findAllByClass(panel, 'conversation-outline-row');
    assert.equal(rows.length, 5);
    assert.deepEqual(rows.map(row => row.dataset.ordinal), ['0', '1', '2', '3', '4']);
    assert.match(rows[2].textContent, /Context compacted/);
    assert.match(rows[0].textContent, /prompt 0/);

    assert.equal(turnNode(container, 't1'), undefined, 'ordinal 1 is not resident');
    assert.equal(await S.SV._jumpToConversationTurn(sid, container, 't1'), true);
    assert.ok(urls.some(url => /around=t1/.test(url)), 'the jump fetched around=<turnId>');
    assert.ok(turnNode(container, 't1'), 'the target card is on screen');
  });

  // A window the reader jumped into (around=t1): newer history exists past it.
  async function primeDetachedWindow(sid, container, urls, extraHandler) {
    const outline = [0, 1, 2, 3, 4, 5, 6, 7, 8].map(ordinal => ({ ordinal, turnId: `t${ordinal}`, kind: 'human', promptPreview: `prompt ${ordinal}`, startedAtMs: 1000 + ordinal }));
    S._fetchImpl = async (url) => {
      urls.push(String(url));
      const custom = extraHandler ? extraHandler(String(url)) : null;
      if (custom) return custom;
      // The newer lane's own page stays in flight unless a test says otherwise.
      if (!extraHandler && /after=/.test(String(url))) return new Promise(() => {});
      if (/around=t1/.test(String(url))) {
        return jsonResponse(v4Page([v4TurnRecord(0), v4TurnRecord(1), v4TurnRecord(2)], { hasOlder: false, hasNewer: true }));
      }
      return jsonResponse(v4Page([v4TurnRecord(7), v4TurnRecord(8)], { hasOlder: true, olderCursor: '00007|a|t7|2', outline }));
    };
    await S.SV._primeConversationView(sid, container);
    await pmakeElement.settleProjection(sid);
    assert.equal(await S.SV._jumpToConversationTurn(sid, container, 't1'), true);
  }

  S.test('a tail re-read after an outline jump leaves the window alone and shows the newer-activity chip', async () => {
    const sid = 'sess-c1-detached-prime';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    const urls = [];
    await primeDetachedWindow(sid, container, urls);
    assert.ok(turnNode(container, 't1'));
    await S.SV._primeConversationView(sid, container, { force: true, fresh: true });
    await pmakeElement.settleProjection(sid);
    assert.ok(turnNode(container, 't1'), 'the card the reader jumped to is still on screen');
    assert.ok(turnNode(container, 't0') && turnNode(container, 't2'), 'the resident window was not dropped');
    assert.equal(turnNode(container, 't8'), undefined, 'the tail page was not projected');
    assert.equal(container.dataset.newerAvailable, '1');
    // The floating Jump-to-latest button replaced the in-flow `.conversation-newer-chip`.
    // This fake container never models a real layout size (clientHeight 0, a hidden surface in
    // production too); give it one so the button's own visibility gate reads a shown surface.
    container.clientHeight = 400;
    container._ctmJump?.update();
    assert.equal(container._ctmJump?.button?.hidden, false, 'the Jump button is shown');
    assert.equal(S.SV._conversationController(sid, container).hasNewer(), true);
  });

  S.test('the chip returns to the tail with a forced prime and hides itself', async () => {
    const sid = 'sess-c1-chip-latest';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    const urls = [];
    await primeDetachedWindow(sid, container, urls);
    await S.SV._primeConversationView(sid, container, { force: true, fresh: true });
    await pmakeElement.settleProjection(sid);
    assert.equal(await S.SV._jumpToConversationLatest(sid, container), true);
    await pmakeElement.settleProjection(sid);
    assert.ok(turnNode(container, 't8'), 'the tail is on screen');
    assert.equal(container.dataset.newerAvailable, undefined);
    assert.equal(container._ctmJump?.button?.hidden, true, 'the Jump button hides itself');
  });

  S.test('a live row while the window is detached is not rendered; it counts as unseen newer activity', async () => {
    const sid = 'sess-c2-detached-live';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    await primeDetachedWindow(sid, container, []);
    const before = pmakeElement.findAllByClass(container, 'prompt-turn').length;
    S.SV.handleStreamMessage({
      type: 'stream-event', ctmSessionId: sid, id: 'live-answer-x', kind: 'assistant_progress',
      data: { type: 'assistant', text: 'still streaming the newest turn' }, timestamp: '2026-09-20T10:00:03.000Z',
    });
    S.SV.handleStreamMessage({
      type: 'stream-event', ctmSessionId: sid, id: 'live-prompt-y', turnId: 'live-t9', kind: 'user_prompt', provenance: 'human',
      data: { type: 'user', text: 'a prompt typed while reading history' }, timestamp: '2026-09-20T10:00:04.000Z',
    });
    await pmakeElement.settleProjection(sid);
    assert.equal(pmakeElement.findAllByClass(container, 'prompt-turn').length, before, 'no card was added below the old window');
    assert.doesNotMatch(turnNode(container, 't2').textContent, /still streaming/, 'never folded into the last resident (old) turn');
    assert.equal(turnNode(container, 'live-t9'), undefined);
    assert.equal(Number(container.dataset.unseenNewCount), 2);
    assert.equal(container.dataset.newerAvailable, '1');
  });

  S.test('a failing newer page is a visible failed lane with a retry row, not a silent false', async () => {
    const sid = 'sess-i2-newer-failure';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    let fail = true;
    await primeDetachedWindow(sid, container, [], (url) => {
      if (/after=/.test(url) && fail) return { ok: false, status: 503, headers: { get() { return null; } }, json: async () => ({}) };
      if (/after=/.test(url)) return jsonResponse(v4Page([v4TurnRecord(3), v4TurnRecord(4)], { hasOlder: true, hasNewer: false }));
      return null;
    });
    const lane = S.SV._conversationNewerLane(sid, container);
    assert.equal(lane.direction, 'newer');
    void lane.request();
    for (let i = 0; i < 100 && lane.state !== 'failed'; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(lane.state, 'failed');
    assert.ok(pmakeElement.findByClass(container._ctmConversationChrome, 'conversation-newer-failed-banner'), 'the retry row is shown');
    fail = false;
    lane.pause();
    lane.resume();
    for (let i = 0; i < 100 && lane.state !== 'end'; i++) await new Promise(resolve => setImmediate(resolve));
    await pmakeElement.settleProjection(sid);
    assert.equal(lane.state, 'end');
    assert.ok(turnNode(container, 't4'), 'the newer page landed');
    assert.equal(pmakeElement.findByClass(container._ctmConversationChrome, 'conversation-newer-failed-banner'), null);
  });

  S.test('suspending the surface pauses both lanes; resuming it resumes them', async () => {
    const sid = 'sess-i6-lane-pause';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    await primeDetachedWindow(sid, container, []);
    const older = S.SV._conversationOlderLane(sid, container);
    const newer = S.SV._conversationNewerLane(sid, container);
    S.SV._streamState._conversationControllers.suspend(sid, 'surface-hidden');
    assert.equal(older.paused, true);
    assert.equal(newer.paused, true);
    S.SV._streamState._conversationControllers.resume(sid, container._ctmConversationStructure);
    assert.equal(older.paused, false);
    assert.equal(newer.paused, false);
  });

  S.test('Review keeps a merged answer when one of its row keys is re-delivered, and never appends a twin', async () => {
    const sid = 'sess-i4-review-merged';
    const container = pmakeElement.makeElement('div');
    container.dataset.turnMode = 'conversation';
    container.dataset.sessionId = sid;
    assert.equal(await S.SV._populateConversationTurnsFromRecords(container, sid, [v4TurnRecord(1, {
      entries: [{ kind: 'answer', stableKeys: ['k1', 'k2', 'k3'], text: 'part one\n\npart two\n\npart three', createdAtMs: 1002, final: true, hiddenReasoningCount: 0 }],
    })]), true);
    const redeliver = (id, text) => S.SV._applyStreamEvent(sid, container, {
      type: 'stream-event', ctmSessionId: sid, id, kind: 'assistant_final', turnId: 't1',
      data: { type: 'assistant', text }, timestamp: '2026-09-20T10:00:03.000Z',
    });
    redeliver('k1', 'part one');
    assert.match(container.textContent, /part one[\s\S]*part two[\s\S]*part three/, 'the merged answer survived a re-delivery of its first key');
    redeliver('k2', 'part two');
    redeliver('k3', 'part three');
    // A collapsed turn also carries an "Agent" preview of the same answer in
    // its header, so count the twin in the ANSWER BODY (the merged run), not the whole card's text.
    const bodyText = container.querySelector('.prompt-turn-response').textContent;
    assert.equal((bodyText.match(/part two/g) || []).length, 1, 're-delivered keys are seen, not appended');
  });

  S.test('a live human prompt on Review is the same provisional v4 card the Conversation tab mints', async () => {
    const sid = 'sess-i4-review-live-prompt';
    const container = pmakeElement.makeElement('div');
    container.dataset.turnMode = 'conversation';
    container.dataset.sessionId = sid;
    await S.SV._populateConversationTurnsFromRecords(container, sid, [v4TurnRecord(1)]);
    S.SV._applyStreamEvent(sid, container, {
      type: 'stream-event', ctmSessionId: sid, id: 'lp1', turnId: 'live-t2', kind: 'user_prompt', provenance: 'human',
      data: { type: 'user', text: 'a live question' }, timestamp: '2026-09-20T10:05:00.000Z',
    });
    const node = turnNode(container, 'live-t2');
    assert.ok(node, 'the card carries the live turn id like a Conversation card');
    assert.equal(node.dataset.turnKey, 'turn:live-t2');
    assert.match(node.textContent, /a live question/);
  });

  S.test('the Latest badge survives a status refresh addressed to the scroller (turns live in the turn list)', async () => {
    const sid = 'sess-latest-badge-refresh';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    S._fetchImpl = async () => jsonResponse(v4Page([v4TurnRecord(1), v4TurnRecord(2)]));
    await S.SV._primeConversationView(sid, container);
    await pmakeElement.settleProjection(sid);
    // The status pipeline addresses the .conversation-view, whose children are chrome/scroller, not turns.
    S.SV._refreshLatestPromptTurnStatus(sid, container);
    const badges = pmakeElement.findAllByClass(container, 'prompt-turn-recency-badge');
    assert.equal(badges.length, 1);
    assert.equal(turnNode(container, 't2').querySelector('.prompt-turn-recency-badge'), badges[0]);
    assert.equal(badges[0].textContent, 'Latest');
  });

  S.test('a live status flip re-derives the latest card\'s Running pill without a re-mint, and idle drops it', async () => {
    const sid = 'sess-status-flip-pill';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    S._fetchImpl = async () => jsonResponse(v4Page([v4TurnRecord(1), v4TurnRecord(2)]));
    await S.SV._primeConversationView(sid, container);
    await pmakeElement.settleProjection(sid);
    const meta = () => pmakeElement.findByClass(turnNode(container, 't2'), 'prompt-turn-meta');
    assert.doesNotMatch(meta().textContent, /Running/);
    const priorState = globalThis.state;
    const session = { meta: { id: sid, cmd: 'codex' }, _streamStatus: 'running' };
    globalThis.state = { sessions: new Map([[sid, session]]) };
    try {
      S.SV._refreshLatestPromptTurnStatus(sid, container);
      assert.match(meta().textContent, /Running/);
      assert.equal(pmakeElement.findAllByClass(container, 'prompt-turn-recency-badge').length, 0, 'Running owns the slot: no Latest chip');
      session._streamStatus = 'idle';
      S.SV._refreshLatestPromptTurnStatus(sid, container);
      assert.doesNotMatch(meta().textContent, /Running/);
      assert.match(meta().textContent, /Latest/);
    } finally {
      globalThis.state = priorState;
    }
  });

  S.test('a placeholder live: turn never appears in the outline, and a stale one is dropped', async () => {
    const sid = 'sess-m4-outline-live';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    const outline = [1, 2].map(ordinal => ({ ordinal, turnId: `t${ordinal}`, kind: 'human', promptPreview: `prompt ${ordinal}`, startedAtMs: 1000 + ordinal }));
    S._fetchImpl = async () => jsonResponse(v4Page([v4TurnRecord(1), v4TurnRecord(2)], { outline }));
    await S.SV._primeConversationView(sid, container);
    await pmakeElement.settleProjection(sid);
    S.SV.handleStreamMessage({
      type: 'stream-event', ctmSessionId: sid, id: 'lp-no-turn', kind: 'user_prompt', provenance: 'human',
      data: { type: 'user', text: 'typed before its turn exists' }, timestamp: '2026-09-20T10:05:00.000Z',
    });
    await pmakeElement.settleProjection(sid);
    assert.ok(container._ctmConversationStructure.turnList.children.some(node => String(node.dataset?.turnId || '').startsWith('live:')), 'the placeholder card is on screen');
    assert.deepEqual(container._ctmOutlineRows.map(row => row.turnId), ['t1', 't2'], 'but never in the outline');
    container._ctmOutlineRows.push({ ordinal: 3, turnId: 'live:stale', kind: 'human', promptPreview: 'x', startedAtMs: 1 });
    S.SV._extendConversationOutline(container, []);
    assert.deepEqual(container._ctmOutlineRows.map(row => row.turnId), ['t1', 't2'], 'a stale provisional row is dropped');
  });

  S.test('the Conv surface owns Alt+Up/Down only while it is the active visible view', async () => {
    const sid = 'sess-m6-nav-owns';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    S.SV._streamState.activeView.set(sid, 'terminal');
    assert.equal(S.SV.conversationPromptNavOwns(sid), false);
    S.SV._streamState.activeView.set(sid, 'conversation');
    assert.equal(S.SV.conversationPromptNavOwns(sid), true);
  });

  S.test('Alt+Arrow prompt navigation is owned by the Conv surface only when it is the active view', async () => {
    const sid = 'sess-prompt-nav';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    S.SV._streamState.activeView.set(sid, 'terminal');
    assert.equal(S.SV.conversationPromptNavGo(sid, -1), false, 'terminal surface: the terminal handler keeps the key');
    S.SV._streamState.activeView.set(sid, 'conversation');
    const urls = [];
    const outline = [2, 3, 4].map(ordinal => ({ ordinal, turnId: `t${ordinal}`, kind: 'human', promptPreview: `prompt ${ordinal}`, startedAtMs: 1000 + ordinal }));
    S._fetchImpl = async (url) => {
      urls.push(String(url));
      if (/around=t3/.test(String(url))) return jsonResponse(v4Page([v4TurnRecord(2), v4TurnRecord(3), v4TurnRecord(4)], { hasOlder: true, olderCursor: '00002|a|t2|2' }));
      return jsonResponse(v4Page([v4TurnRecord(4)], { hasOlder: true, olderCursor: '00004|a|t4|2', outline }));
    };
    await S.SV._primeConversationView(sid, container);
    await pmakeElement.settleProjection(sid);
    assert.equal(S.SV.conversationPromptNavGo(sid, -1), true, 'the Conv surface owns the key');
    for (let i = 0; i < 50 && !turnNode(container, 't3'); i++) await new Promise(resolve => setImmediate(resolve));
    assert.ok(urls.some(url => /around=t3/.test(url)), 'previous prompt = the outline row before the current turn, fetched by around=');
  });

  S.test('"Show N more entries" fetches entries=<cursor> and the turn re-projects with every entry', async () => {
    const sid = 'sess-elided-expand';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    const urls = [];
    S._fetchImpl = async (url) => {
      urls.push(String(url));
      if (/entries=/.test(String(url))) {
        return jsonResponse({ contractVersion: 4, turnId: 't1', entries: [
          { kind: 'answer', stableKeys: ['e1'], text: 'an earlier answer that was elided', createdAtMs: 1001, final: false, hiddenReasoningCount: 0 },
        ] });
      }
      return jsonResponse(v4Page([v4TurnRecord(1, {
        elided: { count: 1, bytes: 50, entriesCursor: 't1|00001|b' },
        entries: [{ kind: 'answer', stableKeys: ['e2'], text: 'the final answer', createdAtMs: 1005, final: true, hiddenReasoningCount: 0 }],
      })]));
    };
    await S.SV._primeConversationView(sid, container);
    await pmakeElement.settleProjection(sid);
    const row = pmakeElement.findByClass(container, 'conversation-elided-row');
    assert.ok(row, 'the elided turn shows its row');
    assert.equal(row.textContent, 'Show 1 more entry');
    container._ctmConversationStructure.turnList.dispatchEvent({
      type: 'conversation-elided-expand', detail: { turnId: 't1', entriesCursor: 't1|00001|b', row },
    });
    for (let i = 0; i < 50 && pmakeElement.findByClass(container, 'conversation-elided-row'); i++) await new Promise(resolve => setImmediate(resolve));
    await pmakeElement.settleProjection(sid);
    assert.ok(urls.some(url => /entries=t1%7C00001%7Cb/.test(url)), 'entries= carries the server cursor');
    assert.equal(pmakeElement.findByClass(container, 'conversation-elided-row'), null, 'the row is gone once the entries landed');
    const text = turnNode(container, 't1').textContent;
    assert.match(text, /an earlier answer that was elided[\s\S]*the final answer/, 'merged back in position order');
  });

  S.test('the final answer deep link lands on the newest final answer card of a v4 page', async () => {
    const sid = 'sess-final-answer-v4';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    const turns = [v4TurnRecord(1), v4TurnRecord(2, { entries: [
      { kind: 'answer', stableKeys: ['x1', 'x2'], text: 'chunk one', createdAtMs: 5, final: false, hiddenReasoningCount: 0 },
      { kind: 'answer', stableKeys: ['x3'], text: 'chunk two', createdAtMs: 6, final: true, hiddenReasoningCount: 0 },
    ] })];
    assert.deepEqual(S.SV._newestFinalAnswerIdentity(turns), { id: 'x1', turnId: 't2' },
      'the card is identified by the first row of the final answer run');
    S._fetchImpl = async () => jsonResponse(v4Page(turns));
    await S.SV._primeConversationView(sid, container);
    await pmakeElement.settleProjection(sid);
    const walk = (node, out = []) => { if (node.dataset && node.dataset.kind === 'assistant_final') out.push(node); (node.children || []).forEach(child => walk(child, out)); return out; };
    const finals = walk(container);
    assert.equal(finals.length, 2, 'one final-answer card per turn that has one');
    const card = finals[finals.length - 1];
    assert.ok(card, 'the toolbar anchor exists');
    assert.equal(card.dataset.messageId, 'x1');
    assert.equal(S.SV._conversationRowByMessageId(container, { id: 'x1' }), card);
  });
});

S.test('private stream-status HTTP refresh denies a missing root access capability before fetch', async () => {
  pmakeElement.resetState();
  let requests = 0;
  S._fetchImpl = async () => { requests += 1; return { ok: true, text: async () => '{"sessions":[]}' }; };
  await S.SV.refreshStreamStatuses({ force: true, render: false, timeoutMs: 1000 });
  assert.equal(requests, 0, 'the async private status poll must not run without the actual root lease capability');
});

S.test('root stream-status refresh handles a synchronous fetch throw and leaves the next request independent', async () => {
  pmakeElement.resetState();
  const reports = [];
  const reconcilerApi = require('../../../public/js/stream-status-reconciler');
  const makeRuntime = (fetch, owner) => S.RootPrivateStateRuntime.createStreamStatusRuntime({
    window: globalThis.window,
    access: globalThis.window.CTMRootPrivateAccess,
    getSocket: () => globalThis.state.ws || globalThis.window._ws,
    reconcilerApi, qosApi: null, fetch,
    applyStatus: status => {
      const session = globalThis.state.sessions.get(status.sessionId || status.ctmSessionId);
      if (!session) return false;
      session._streamStatus = status.status;
      return true;
    },
    queueRender() {},
    reportError: (...args) => reports.push({ owner, args }),
    document: S.fakeDocument,
  });

  const rootA = await pmakeElement.prepareRealRootLease({ readyState: 1 }, 'owner-sync-fetch-a');
  globalThis.state.sessions.set('sync-fetch-session', { _streamStatus: 'before' });
  let requestsA = 0;
  const runtimeA = makeRuntime(() => {
    requestsA += 1;
    if (requestsA === 1) throw new Error('synchronous fetch failure');
    return Promise.resolve({ ok: true, text: async () => JSON.stringify({ sessions: [
      { sessionId: 'sync-fetch-session', status: 'running', timestamp: 29 },
    ] }) });
  }, 'A');
  assert.equal(await runtimeA.refresh({ force: true, render: false, timeoutMs: 1000 }), false);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].owner, 'A');
  assert.equal(reports[0].args[0], 'stream-status-poll');
  assert.equal(await runtimeA.refresh({ force: true, render: false, timeoutMs: 1000 }), true);
  assert.equal(requestsA, 2, 'the failed owner finalizer released only its own in-flight slot');
  assert.equal(globalThis.state.sessions.get('sync-fetch-session')._streamStatus, 'running');
  rootA.runtime.retire();

  const rootB = await pmakeElement.prepareRealRootLease({ readyState: 1 }, 'owner-sync-fetch-b');
  const reportsBeforeBFailure = reports.length;
  const runtimeB = makeRuntime(() => {
    rootB.runtime.retire();
    throw new Error('stale synchronous failure');
  }, 'B');
  assert.equal(await runtimeB.refresh({ force: true, render: false, timeoutMs: 1000 }), false);
  assert.equal(reports.length, reportsBeforeBFailure, 'a synchronously retired request cannot report under B');
  delete globalThis.window.CTMRootPrivateAccess;
});

S.test('held retired root stream-status body cannot coalesce with or overwrite B refresh for the same session', async () => {
  pmakeElement.resetState();
  const socketA = { readyState: 1 };
  const rootA = await pmakeElement.prepareRealRootLease(socketA, 'owner-stream-a');
  const sid = 'same-session-id';
  globalThis.state.sessions.set(sid, { _streamStatus: 'before-a' });
  let releaseBodyA;
  let requests = 0;
  S._fetchImpl = async () => {
    requests += 1;
    if (requests === 1) return { ok: true, text: () => new Promise(resolve => { releaseBodyA = resolve; }) };
    return { ok: true, text: async () => JSON.stringify({ sessions: [{ sessionId: sid, status: 'running', timestamp: 22 }] }) };
  };
  const oldRefresh = S.SV.refreshStreamStatuses({ force: true, render: false, timeoutMs: 1000 });
  await S.sharedWaitFor(() => typeof releaseBodyA === 'function');

  rootA.runtime.retire();
  const socketB = { readyState: 1 };
  const rootB = await pmakeElement.prepareRealRootLease(socketB, 'owner-stream-b');
  globalThis.state.sessions.set(sid, { _streamStatus: 'before-b' });
  const currentRefresh = S.SV.refreshStreamStatuses({ force: true, render: false, timeoutMs: 1000 });
  await currentRefresh;
  assert.equal(requests, 2, 'B starts a distinct status request while A body is held');
  assert.equal(globalThis.state.sessions.get(sid)._streamStatus, 'running');

  releaseBodyA(JSON.stringify({ sessions: [{ sessionId: sid, status: 'idle', timestamp: 11 }] }));
  await oldRefresh;
  assert.equal(globalThis.state.sessions.get(sid)._streamStatus, 'running', 'retired A never paints over B');
  assert.equal(rootB.runtime.isCurrent(rootB.lease), true);
  rootB.runtime.retire();
  delete globalThis.window.CTMRootPrivateAccess;
});