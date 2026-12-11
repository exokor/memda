// @ts-check
'use strict';

// Shared header-fit helpers. Required by
// mobile-wake-banner.spec.js (whose 320x568 meta-abuse case runs the one-truncation invariants) and by
// mobile-session-header-fit.spec.js, so the "exactly one truncation, never a head
// sliver" proof has ONE definition, next to the specs.

const path = require('path');
const { expect } = require('@playwright/test');

// The header path renders exactly ONE
// of three forms — (a) the whole "agent · path", (b) an ellipsizing head plus the WHOLE tail, (c) the
// tail alone (prefixed "…/" while the toggle can hold the prefix). Measures the live header; the caller
// asserts the invariants through expectHeaderFitInvariants, so every header case in this file shares one
// proof that the path is never cut at both ends and never paints a sliver of the head.
const META_HEAD_MIN_CHARS = 6; // must match CTMSessionChrome.META_HEAD_MIN_CHARS
// The header-half share of the title block the path floor may take (capped at 45 %).
const META_FLOOR_SHARE = 0.45;
// Harness screenshots of the three defects (for eyeballing; the assertions are the proof).
const HEADER_FIT_SHOTS_DIR = path.resolve(__dirname, '..', '..', '..', '..', '.lane', 'phone-session-header', 'header-fit-shots');
async function headerFitReport(page) {
  return page.evaluate((headMinChars) => {
    const meta = document.querySelector('#detail-meta');
    const head = document.querySelector('#detail-meta .meta-head');
    const tail = document.querySelector('#detail-meta .meta-tail');
    const toggle = document.querySelector('#detail-meta-toggle');
    const block = document.querySelector('.detail-title-block');
    const title = document.querySelector('#detail-title');
    const view = document.getElementById('detail-view');
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;white-space:nowrap';
    const cs = getComputedStyle(head);
    probe.style.fontFamily = cs.fontFamily;
    probe.style.fontSize = cs.fontSize;
    probe.style.fontWeight = cs.fontWeight;
    probe.style.letterSpacing = cs.letterSpacing;
    meta.appendChild(probe);
    const w = (text) => { probe.textContent = text; return +probe.getBoundingClientRect().width.toFixed(2); };
    const headText = head.textContent || '';
    const tailText = tail.textContent || '';
    const probeWidths = {
      ellipsisSlash: w('…/'),
      tail: w(tailText),
      headMin: w(headText.slice(0, headMinChars)) + w('…'),
    };
    probe.remove();
    const forms = ['whole', 'head', 'tail'].filter((f) => meta.classList.contains(`meta-form-${f}`));
    const titleRect = title.getBoundingClientRect();
    const toggleRect = toggle.getBoundingClientRect();
    const blockRect = block.getBoundingClientRect();
    return {
      formClasses: forms,
      form: forms[0] || null,
      head: { text: headText, display: getComputedStyle(head).display, scrollWidth: head.scrollWidth, clientWidth: head.clientWidth, style: head.getAttribute('style') },
      tail: { text: tailText, scrollWidth: tail.scrollWidth, clientWidth: tail.clientWidth },
      meta: { clientWidth: meta.clientWidth, className: meta.className },
      toggle: { clientWidth: toggle.clientWidth, width: toggleRect.width },
      title: {
        text: title.textContent, scrollWidth: title.scrollWidth, clientWidth: title.clientWidth,
        textOverflow: getComputedStyle(title).textOverflow, right: titleRect.right,
      },
      probeWidths,
      blockWidth: blockRect.width,
      toggleShare: blockRect.width ? toggleRect.width / blockRect.width : 1,
      titleLeftOfToggle: titleRect.right <= toggleRect.left + 0.5,
      viewOverflow: view.scrollWidth - view.clientWidth,
      floor: block.style.getPropertyValue('--meta-floor'),
      titleMaxWidth: getComputedStyle(title).maxWidth,
    };
  }, META_HEAD_MIN_CHARS);
}
function expectHeaderFitInvariants(report, label) {
  const cut = (m) => m.scrollWidth > m.clientWidth + 0.5;
  const headVisible = report.head.display !== 'none' && report.head.clientWidth > 0;
  const headCut = headVisible && cut(report.head);
  const tailCut = cut(report.tail);
  expect(report.formClasses, `${label}: #detail-meta carries exactly one form class`).toHaveLength(1);
  expect(
    [headCut, tailCut].filter(Boolean).length,
    `${label}: at most ONE of .meta-head/.meta-tail is cut (head ${report.head.scrollWidth}/${report.head.clientWidth}, tail ${report.tail.scrollWidth}/${report.tail.clientWidth})`,
  ).toBeLessThanOrEqual(1);
  if (headVisible) {
    expect(
      report.head.clientWidth + 0.5,
      `${label}: a visible .meta-head shows >= ${META_HEAD_MIN_CHARS} chars + "…" (clientWidth ${report.head.clientWidth} vs ${report.probeWidths.headMin})`,
    ).toBeGreaterThanOrEqual(report.probeWidths.headMin);
  } else {
    expect(report.head.clientWidth, `${label}: a hidden .meta-head paints nothing`).toBe(0);
  }
  if (!headVisible && tailCut) {
    expect(
      report.meta.clientWidth,
      `${label}: the tail only ellipsizes when the path area (${report.meta.clientWidth}) is narrower than "…/" + the whole tail (${report.probeWidths.ellipsisSlash + report.probeWidths.tail})`,
    ).toBeLessThan(report.probeWidths.ellipsisSlash + report.probeWidths.tail + 0.5);
  }
  expect(report.viewOverflow, `${label}: #detail-view has no horizontal overflow`).toBeLessThanOrEqual(1);
  expect(report.titleLeftOfToggle, `${label}: the title and the path toggle do not overlap`).toBe(true);
  return report;
}

module.exports = {
  META_HEAD_MIN_CHARS,
  META_FLOOR_SHARE,
  HEADER_FIT_SHOTS_DIR,
  headerFitReport,
  expectHeaderFitInvariants,
};
