// Conv view follow-bottom. Desktop only:
// public/index.html loads it; the phone page does not.
//
// The one-shot `scrollTop = scrollHeight` pin ran against content-visibility:auto placeholder heights
// (120 px) and real heights arrived after it, so the view opened ~1 000 px above the bottom. Here the
// pin is a STATE ("following"), and a ResizeObserver re-pins in the same frame whenever the turn list
// or the scroller changes size while that state holds — never a timer.
//
// Following starts true (the view opens at the tail). It ends on a user scroll-up intent (wheel up,
// PageUp/ArrowUp/Home, a touch drag down, a scrollbar grab) or on a scroll that moved the reader up
// past the threshold while the content kept its size (a scrollbar/custom-scrollbar drag, a prompt or
// outline jump). It resumes when the reader moves back down into the threshold, or reaches the bottom.
// The pins this module makes itself never end it.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMConversationFollow = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  // Same threshold as stream-view.js `_conversationScrollNearBottom` (and Vercel's scroll hook).
  const DEFAULT_THRESHOLD_PX = 100;
  // "Reached the bottom" whatever moved it there (sub-pixel scrollTop on scaled displays).
  const AT_BOTTOM_PX = 2;
  const UP_KEYS = Object.freeze(['PageUp', 'ArrowUp', 'Home']);

  function num(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }

  /** scrollHeight - scrollTop - clientHeight, never negative. */
  function distanceFromBottom(scroller) {
    if (!scroller) return 0;
    return Math.max(0, num(scroller.scrollHeight) - num(scroller.scrollTop) - num(scroller.clientHeight));
  }

  function isEditableTarget(target) {
    if (!target) return false;
    if (target.isContentEditable) return true;
    const tag = String(target.tagName || '').toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  }

  /**
   * True when `event` says the reader wants to move UP the transcript: a wheel with deltaY < 0 (not a
   * ctrl-wheel zoom), PageUp/ArrowUp/Home (or Shift+Space) outside an editable field, or a pointer
   * press on the scroller's own scrollbar gutter. Touch drags are stateful and handled by attachFollow.
   */
  function isUserScrollUpIntent(event, scroller) {
    if (!event) return false;
    const type = String(event.type || '');
    if (type === 'wheel') return !event.ctrlKey && num(event.deltaY) < 0;
    if (type === 'keydown') {
      if (isEditableTarget(event.target)) return false;
      if (UP_KEYS.indexOf(event.key) >= 0) return true;
      return event.key === ' ' && !!event.shiftKey;
    }
    if (type === 'pointerdown' || type === 'mousedown') {
      if (!scroller || event.target !== scroller) return false;
      const gutter = num(scroller.offsetWidth) - num(scroller.clientWidth);
      return gutter > 0 && num(event.offsetX) >= num(scroller.clientWidth);
    }
    return false;
  }

  /**
   * The turn whose top edge is at (or last passed) the scroller's top edge: the last `.prompt-turn`
   * child of `list` whose top is <= the scroller top + 12 px, else the first one. Null when none.
   */
  function turnAtTop(scroller, list) {
    if (!scroller || !list || typeof scroller.getBoundingClientRect !== 'function') return null;
    const edge = num(scroller.getBoundingClientRect().top) + 12;
    let first = null;
    let current = null;
    for (const node of Array.from(list.children || [])) {
      if (!node.classList || !node.classList.contains('prompt-turn')) continue;
      if (!first) first = node;
      if (num(node.getBoundingClientRect().top) <= edge) current = node;
      else break;
    }
    return current || first;
  }

  /**
   * Keep `scroller` pinned to its bottom while following. `list` is the content whose size changes
   * (the turn list); the scroller itself is observed too, so a composer or window resize re-pins.
   */
  function attachFollow(scroller, list, opts = {}) {
    const threshold = Number.isFinite(opts.thresholdPx) ? Number(opts.thresholdPx) : DEFAULT_THRESHOLD_PX;
    let following = true;
    let lastTop = num(scroller && scroller.scrollTop);
    let lastHeight = num(scroller && scroller.scrollHeight);
    let touchY = null;
    let observer = null;

    function setFollowing(next) {
      if (following === next) return;
      following = next;
      if (typeof opts.onFollowChange === 'function') opts.onFollowChange(following);
    }

    function remember() {
      lastTop = num(scroller.scrollTop);
      lastHeight = num(scroller.scrollHeight);
    }

    // A programmatic pin: never counts as reader movement (remember() re-baselines before the
    // scroll event it causes arrives, and that event lands inside the threshold anyway).
    function pin() {
      if (!scroller) return;
      if (distanceFromBottom(scroller) > 0.5) scroller.scrollTop = num(scroller.scrollHeight);
      remember();
    }

    function follow() {
      pin();
      setFollowing(true);
    }

    function release() {
      setFollowing(false);
    }

    function onIntent(event) {
      if (isUserScrollUpIntent(event, scroller)) release();
    }

    function touchClientY(event) {
      const touch = event && event.touches && event.touches[0];
      return touch && Number.isFinite(Number(touch.clientY)) ? Number(touch.clientY) : null;
    }

    function onTouchStart(event) {
      touchY = touchClientY(event);
    }

    function onTouchMove(event) {
      const y = touchClientY(event);
      // A finger moving DOWN drags the content down: the reader is going up the transcript.
      if (y !== null && touchY !== null && y > touchY + 2) release();
      if (y !== null) touchY = y;
    }

    function onScroll() {
      if (!scroller || num(scroller.clientHeight) <= 0) return; // a hidden surface reports zeros
      const top = num(scroller.scrollTop);
      const height = num(scroller.scrollHeight);
      const distance = Math.max(0, height - top - num(scroller.clientHeight));
      const movedUp = top < lastTop - 1;
      const movedDown = top > lastTop + 1;
      const resized = Math.abs(height - lastHeight) > 0.5;
      lastTop = top;
      lastHeight = height;
      if (distance <= AT_BOTTOM_PX) {
        setFollowing(true);
        return;
      }
      // Content that changed size moves scrollTop through scroll anchoring; that is not the reader.
      if (resized) return;
      if (following && movedUp && distance > threshold) release();
      else if (!following && movedDown && distance <= threshold) setFollowing(true);
    }

    // A hidden surface (Term mode, an inactive tab) reports zeros: nothing to pin, but onLayout still
    // runs so floating chrome over the scroller can take itself down.
    function onResize() {
      if (scroller && num(scroller.clientHeight) > 0) {
        if (following) pin();
        else remember();
      }
      if (typeof opts.onLayout === 'function') opts.onLayout();
    }

    if (scroller && typeof scroller.addEventListener === 'function') {
      scroller.addEventListener('scroll', onScroll, { passive: true });
      scroller.addEventListener('wheel', onIntent, { passive: true });
      scroller.addEventListener('keydown', onIntent);
      scroller.addEventListener('pointerdown', onIntent);
      scroller.addEventListener('touchstart', onTouchStart, { passive: true });
      scroller.addEventListener('touchmove', onTouchMove, { passive: true });
    }
    const RO = typeof opts.ResizeObserver === 'function' ? opts.ResizeObserver
      : (typeof ResizeObserver === 'function' ? ResizeObserver : null);
    if (RO && scroller) {
      observer = new RO(onResize);
      observer.observe(scroller);
      if (list && list !== scroller) observer.observe(list);
    }

    return {
      isFollowing: () => following,
      follow,
      release,
      detach() {
        if (observer) observer.disconnect();
        observer = null;
        if (scroller && typeof scroller.removeEventListener === 'function') {
          scroller.removeEventListener('scroll', onScroll);
          scroller.removeEventListener('wheel', onIntent);
          scroller.removeEventListener('keydown', onIntent);
          scroller.removeEventListener('pointerdown', onIntent);
          scroller.removeEventListener('touchstart', onTouchStart);
          scroller.removeEventListener('touchmove', onTouchMove);
        }
      },
    };
  }

  return {
    DEFAULT_THRESHOLD_PX,
    AT_BOTTOM_PX,
    attachFollow,
    distanceFromBottom,
    isUserScrollUpIntent,
    turnAtTop,
  };
});
