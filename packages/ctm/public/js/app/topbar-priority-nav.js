// Topbar priority navigation for a narrow topbar.
(function initTopbarPriorityNav() {
  const NAV_SLACK_PX = 8;
  const topbar = document.getElementById('topbar');
  const nav = document.getElementById('topbar-nav');
  const moreWrap = document.getElementById('nav-more-wrap');
  const dropdown = document.getElementById('nav-more-dropdown');
  const left = topbar && topbar.querySelector('.topbar-left');
  const right = topbar && topbar.querySelector('.topbar-right');
  if (!topbar || !nav || !moreWrap || !dropdown || !left || !right) return; // fail open: today's layout
  const movable = Array.from(nav.querySelectorAll(':scope > .nav-pill[data-nav]'))
    .filter((el) => el.dataset.nav !== 'setup');
  const moved = [];          // stack; last pushed = earliest in source order among moved
  let fitCount = 0;
  const frameOwner = {}; // requestOwnerFrame slot holder (core/frame-slot.js): one pending fit per frame

  function restoreAll() {
    while (moved.length) {
      const pill = moved.pop();
      pill.removeAttribute('role');
      nav.insertBefore(pill, moreWrap);
    }
  }
  function fit() {
    fitCount += 1;
    restoreAll();
    const cs = getComputedStyle(topbar);
    const avail = topbar.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)
      - left.offsetWidth - right.offsetWidth - NAV_SLACK_PX;
    for (let i = movable.length - 1; i >= 0 && nav.offsetWidth > avail; i--) {
      const pill = movable[i];
      pill.setAttribute('role', 'menuitem');
      dropdown.insertBefore(pill, dropdown.firstChild);
      moved.push(pill);
    }
    document.getElementById('nav-more-button')?.classList
      .toggle('nav-more-has-active', !!dropdown.querySelector('.nav-pill.active'));
    return { avail, navWidth: nav.offsetWidth, moved: moved.length };
  }
  function scheduleFit() { requestOwnerFrame(frameOwner, '_fitRaf', fit); }
  dropdown.addEventListener('click', (e) => {
    if (e.target.closest && e.target.closest('.nav-pill')) closeNavMore();
  });
  const ro = new ResizeObserver(scheduleFit);
  ro.observe(topbar); ro.observe(left); ro.observe(right); // never nav
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(scheduleFit, () => { /* expected: fonts API rejection leaves the load-time fit in place */ });
  fit();
  window.TopbarPriorityNav = { fit, movedKeys: () => moved.map((p) => p.dataset.nav), fitCount: () => fitCount };
})();
