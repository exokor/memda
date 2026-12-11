'use strict';

// Older-turn loading through the v4 older-history lane (turn-addressed history): scrolling
// into the top sentinel loads the next older page without moving the reader's anchor, and a failed
// page pauses on the chrome Retry row until the retry (or the ladder) succeeds. The mock serves
// contract-v4 whole-turn pages (tests/rendering/helpers/conversation-v4-mock.js).

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { installConversationV4Mock } = require('../helpers/conversation-v4-mock');
installRenderIsolation(test);

// The Conv tab reads the
// same v4 record as Review, so a prompt carrying image_refs must paint a decoded thumbnail img.
const IMAGE_REF = {
  kind: 'image', label: '[Image #1]', filename: 'abc.png',
  url: '/api/images/file/abc.png', mediaType: 'image/png',
};
// A valid 1x1 PNG: the browser only reports naturalWidth > 0 for bytes it can actually decode.
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';

test.describe('Automatic older-turn loading', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
    await installConversationV4Mock(page);
  });

  test('scrolling into the top sentinel loads older turns without moving the visible anchor', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const sid = 'automatic-older-success';
      const realFetch = window.fetch.bind(window);
      const calls = [];
      const runtimeErrors = [];
      const onError = event => runtimeErrors.push(String(event.error?.message || event.message || event));
      const onRejection = event => runtimeErrors.push(String(event.reason?.message || event.reason || event));
      window.addEventListener('error', onError);
      window.addEventListener('unhandledrejection', onRejection);

      const prompts = (start) => Array.from({ length: 12 }, (_, index) => ({
        id: `automatic-row-${start + index}`, role: 'user', text: `Prompt ${start + index}`,
        timestamp: new Date(1770000000000 + (start + index) * 1000).toISOString(),
      }));
      const latest = window.__v4.page(prompts(16), { firstOrdinal: 16, hasOlder: true, olderTurns: 16 });
      const older = window.__v4.page(prompts(4), { firstOrdinal: 4, hasOlder: false, olderTurns: 4 });
      window.fetch = async (input, options) => {
        const url = new URL(String(input || ''), location.href);
        if (!url.pathname.includes('/api/session/messages')) return realFetch(input, options);
        if (String(url.searchParams.get('id') || '') !== sid) return realFetch(input, options);
        const before = url.searchParams.get('before') || '';
        calls.push(before ? 'older' : 'latest');
        return window.__v4.response(before ? older : latest);
      };

      const host = document.createElement('div');
      host.className = 'term-container active';
      host.dataset.sessionId = sid;
      host.style.cssText = 'width:900px;height:420px;position:fixed;left:280px;top:180px;z-index:10000;';
      const view = createConversationView(sid);
      view.style.cssText += ';display:flex;height:420px;min-height:420px;max-height:420px;width:100%;overflow-y:auto;';
      host.appendChild(view);
      document.getElementById('terminal-area').appendChild(host);

      const nextFrames = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      // Resolves the frame the predicate first holds: the lane's DOM mutation is painted by the page's
      // own owner frames (public/js/core/frame-slot.js requestOwnerFrame), so a requestAnimationFrame
      // tick is the event this waits on -- no clock read and no fixed sleep. The spec's own per-test
      // timeout (playwright.config.js:24) is the only deadline.
      const waitFor = (predicate) => new Promise(resolve => {
        const tick = () => {
          const value = predicate();
          if (value) resolve(value);
          else requestAnimationFrame(tick);
        };
        tick();
      });

      try {
        await _primeConversationView(sid, view, { force: true, fresh: true });
        const lane = _conversationOlderLane(sid, view);
        await waitFor(() => view.querySelector('[data-message-id="automatic-row-16"]'));
        // Let the tail projection finish (it follows the bottom) before the reader scrolls to the top.
        await nextFrames();
        await nextFrames();
        view.scrollTop = 0;
        await nextFrames();
        const anchor = view.querySelector('[data-message-id="automatic-row-16"]');
        const anchorTopBefore = anchor.getBoundingClientRect().top - view.getBoundingClientRect().top;
        await lane.request();
        await lane.request();
        await waitFor(() => view.querySelector('[data-message-id="automatic-row-4"]'));
        await nextFrames();
        const currentAnchor = view.querySelector('[data-message-id="automatic-row-16"]');
        const anchorTopAfter = currentAnchor.getBoundingClientRect().top - view.getBoundingClientRect().top;
        return {
          olderRequestCount: calls.filter(kind => kind === 'older').length,
          retryRowCount: document.querySelectorAll('.conversation-older-failed-banner').length,
          oldestPrompt: view.querySelector('[data-message-id="automatic-row-4"] .msg-text')?.textContent || '',
          anchorDelta: Math.abs(anchorTopAfter - anchorTopBefore),
          laneState: lane.state,
          runtimeErrors,
        };
      } finally {
        window.fetch = realFetch;
        window.removeEventListener('error', onError);
        window.removeEventListener('unhandledrejection', onRejection);
        _resetPrimingState(sid);
        host.remove();
      }
    });

    expect(result.olderRequestCount).toBe(1);
    expect(result.retryRowCount).toBe(0);
    expect(result.oldestPrompt).toContain('Prompt 4');
    expect(result.anchorDelta).toBeLessThanOrEqual(3);
    expect(result.laneState).toBe('end');
    expect(result.runtimeErrors).toEqual([]);
  });

  test('a failed older page shows the chrome Retry row and the retry succeeds without moving the anchor', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const sid = 'automatic-older-retry';
      const realFetch = window.fetch.bind(window);
      const runtimeErrors = [];
      const onError = event => runtimeErrors.push(String(event.error?.message || event.message || event));
      const onRejection = event => runtimeErrors.push(String(event.reason?.message || event.reason || event));
      window.addEventListener('error', onError);
      window.addEventListener('unhandledrejection', onRejection);

      const prompts = (start) => Array.from({ length: 8 }, (_, index) => ({
        id: `retry-row-${start + index}`, role: 'user', text: `Retry prompt ${start + index}`,
        timestamp: new Date(1771000000000 + (start + index) * 1000).toISOString(),
      }));
      const latest = window.__v4.page(prompts(8), { firstOrdinal: 8, hasOlder: true, olderTurns: 8 });
      const older = window.__v4.page(prompts(0), { firstOrdinal: 0, hasOlder: false });
      // The older page fails until the test releases it: the lane's own sentinel requests it as soon
      // as the tail lands, and its ladder may retry before the reader clicks Retry.
      let olderAttempts = 0;
      let failOlder = true;
      window.fetch = async (input, options) => {
        const url = new URL(String(input || ''), location.href);
        if (!url.pathname.includes('/api/session/messages')) return realFetch(input, options);
        if (String(url.searchParams.get('id') || '') !== sid) return realFetch(input, options);
        if (url.searchParams.get('before') && (olderAttempts += 1) && failOlder) {
          return new Response(JSON.stringify({ error: 'temporary' }), {
            status: 503, headers: { 'Content-Type': 'application/json' },
          });
        }
        return window.__v4.response(url.searchParams.get('before') ? older : latest);
      };

      const host = document.createElement('div');
      host.className = 'term-container active';
      host.dataset.sessionId = sid;
      host.style.cssText = 'width:900px;height:360px;position:fixed;left:280px;top:180px;z-index:10000;';
      const view = createConversationView(sid);
      view.style.cssText += ';display:flex;height:360px;min-height:360px;max-height:360px;width:100%;overflow-y:auto;';
      host.appendChild(view);
      document.getElementById('terminal-area').appendChild(host);

      const nextFrames = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      // Same frame-event wait as the success case above: the retry row and the retried page are
      // painted by the page's own owner frames, and the spec's per-test timeout is the only deadline.
      const waitFor = (predicate) => new Promise(resolve => {
        const tick = () => {
          const value = predicate();
          if (value) resolve(value);
          else requestAnimationFrame(tick);
        };
        tick();
      });
      try {
        await _primeConversationView(sid, view, { force: true, fresh: true });
        const lane = _conversationOlderLane(sid, view);
        await waitFor(() => view.querySelector('[data-message-id="retry-row-8"]'));
        // Let the tail projection finish (it follows the bottom) before measuring the anchor.
        await nextFrames();
        await nextFrames();
        void lane.request();
        const retry = await waitFor(
          () => Array.from(view._ctmConversationChrome.querySelectorAll('.conversation-older-failed-retry'))
            .find(button => button.textContent === 'Retry'),
        );
        const laneStateOnFailure = lane.state;
        const anchorTopFailed = view.querySelector('[data-message-id="retry-row-8"]')
          .getBoundingClientRect().top - view.getBoundingClientRect().top;
        failOlder = false;
        retry.click();
        await waitFor(() => view.querySelector('[data-message-id="retry-row-0"]'));
        await nextFrames();
        const anchorTopRetried = view.querySelector('[data-message-id="retry-row-8"]')
          .getBoundingClientRect().top - view.getBoundingClientRect().top;
        return {
          olderAttempts,
          laneStateOnFailure,
          retryButtonInScroller: view.querySelectorAll('.conversation-older-failed-retry').length,
          chromeRetryGone: !view._ctmConversationChrome.querySelector('.conversation-older-failed-banner'),
          retryAnchorDelta: Math.abs(anchorTopRetried - anchorTopFailed),
          runtimeErrors,
        };
      } finally {
        window.fetch = realFetch;
        window.removeEventListener('error', onError);
        window.removeEventListener('unhandledrejection', onRejection);
        _resetPrimingState(sid);
        host.remove();
      }
    });

    expect(result.olderAttempts).toBeGreaterThanOrEqual(2);
    expect(result.laneStateOnFailure).toBe('failed');
    expect(result.retryButtonInScroller).toBe(0);
    expect(result.chromeRetryGone).toBe(true);
    expect(result.retryAnchorDelta).toBeLessThanOrEqual(2);
    expect(result.runtimeErrors).toEqual([]);
  });

  // The client must keep
  // BOTH url shapes — the legacy /api/images/file/<name> and the session-scoped
  // /api/sessions/<sid>/images/<name> — and paint a decoded thumbnail for each. The session-scoped
  // case is the regression guard: collapsing it to the basename path would fetch a file the hub
  // does not have for a box-owned session.
  const IMAGE_SRC_VARIANTS = [
    { label: 'legacy /api/images/file path', src: '/api/images/file/abc.png' },
    { label: 'session-scoped /api/sessions/<sid>/images path', src: '/api/sessions/conversation-image-refs/images/abc.png' },
  ];

  for (const variant of IMAGE_SRC_VARIANTS) {
    test(`a v4 prompt with image_refs paints a decoded thumbnail in the user card (${variant.label})`, async ({ page }) => {
      await page.route('**' + variant.src, async (route) => {
        return route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from(TINY_PNG_BASE64, 'base64') });
      });

      const result = await page.evaluate(async ({ src }) => {
        const sid = 'conversation-image-refs';
        const realFetch = window.fetch.bind(window);
        const runtimeErrors = [];
        const onError = event => runtimeErrors.push(String(event.error?.message || event.message || event));
        const onRejection = event => runtimeErrors.push(String(event.reason?.message || event.reason || event));
        window.addEventListener('error', onError);
        window.addEventListener('unhandledrejection', onRejection);

        const withImage = {
          kind: 'image', label: '[Image #1]', filename: 'abc.png',
          url: src, mediaType: 'image/png',
        };
        const body = window.__v4.page([
          { id: 'image-row-1', role: 'user', text: 'here is the shot' },
          { id: 'image-row-a1', role: 'assistant', text: 'Thanks for the picture' },
        ], { hasOlder: false });
        // The shared v4 mock emits the four-field prompt; attach the server's image_refs here.
        body.turns.find(turn => turn.prompt && turn.prompt.stableKey === 'image-row-1').prompt.image_refs = [withImage];
        window.fetch = async (input, options) => {
          const url = new URL(String(input || ''), location.href);
          if (!url.pathname.includes('/api/session/messages')) return realFetch(input, options);
          if (String(url.searchParams.get('id') || '') !== sid) return realFetch(input, options);
          return window.__v4.response(body);
        };

        const host = document.createElement('div');
        host.className = 'term-container active';
        host.dataset.sessionId = sid;
        host.style.cssText = 'width:900px;height:420px;position:fixed;left:280px;top:180px;z-index:10000;';
        const view = createConversationView(sid);
        view.style.cssText += ';display:flex;height:420px;min-height:420px;max-height:420px;width:100%;overflow-y:auto;';
        host.appendChild(view);
        document.getElementById('terminal-area').appendChild(host);

        const nextFrames = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        // The thumbnail's <img> load is a browser network event, not a page frame; wait on the DOM
        // node first, then on its decoded naturalWidth (the spec's per-test timeout is the deadline).
        const waitFor = (predicate) => new Promise(resolve => {
          const tick = () => {
            const value = predicate();
            if (value) resolve(value);
            else requestAnimationFrame(tick);
          };
          tick();
        });

        try {
          await _primeConversationView(sid, view, { force: true, fresh: true });
          await waitFor(() => view.querySelector('[data-message-id="image-row-1"]'));
          await nextFrames();
          const image = await waitFor(
            () => view.querySelector('.prompt-turn-prompt img[src="' + src + '"]'),
          );
          const naturalWidth = await waitFor(() => (image.naturalWidth > 0 ? image.naturalWidth : 0));
          const cardImages = view.querySelectorAll('.prompt-turn-prompt .msg-image-attachment img').length;
          return { src: image.getAttribute('src'), naturalWidth, cardImages, runtimeErrors };
        } finally {
          window.fetch = realFetch;
          window.removeEventListener('error', onError);
          window.removeEventListener('unhandledrejection', onRejection);
          _resetPrimingState(sid);
          host.remove();
        }
      }, { src: variant.src });

      expect(result.src, variant.label).toBe(variant.src);
      expect(result.cardImages, variant.label).toBe(1);
      expect(result.naturalWidth, variant.label).toBeGreaterThan(0);
      expect(result.runtimeErrors, variant.label).toEqual([]);
    });
  }
});
