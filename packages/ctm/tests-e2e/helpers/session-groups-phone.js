'use strict';

// Phone-group helpers extracted from tests-e2e/session-groups-flow.test.js so the test file stays under
// the file-size cap (the split `node tools/file-size-lint.js` itself prescribes). Moved verbatim; the hang
// guard is now the caller's, passed in as `hangGuardMs`.

/**
 * Flake: what the phone's group disclosures looked like at ONE instant, gathered with ONE
 * `page.evaluate`. It exists only to build a failure message -- a step that failed must say what it saw
 * instead of leaving the cause to a guess.
 *
 * The evaluate is SYNCHRONOUS in the page (DOM + CTMProgramCollapse.groupExpandedMap() +
 * document.visibilityState + document.hasFocus()): it arms no timer of its own, so a wedged renderer
 * cannot be waited on here. Its own failure is REPORTED in the object (`evaluateFailed`), never thrown.
 */
async function phoneDisclosureSnapshot(page, groupId) {
  try {
    return await page.evaluate((id) => {
      const sectionOf = (node) => {
        const section = node.closest('section, [id^="home-"], [id^="status-"], [id^="agents-"]');
        return section ? { id: section.id || '', cls: String(section.className || '').slice(0, 60) } : null;
      };
      const api = globalThis.CTMProgramCollapse;
      const status = document.getElementById('status-content');
      return {
        clickedGroupId: id == null ? null : String(id),
        groups: Array.from(document.querySelectorAll('details.phone-group')).map((d) => ({
          id: d.getAttribute('data-group-id'),
          open: d.open === true,
          connected: d.isConnected === true,
          inStatusContent: !!d.closest('#status-content'),
          section: sectionOf(d),
        })),
        store: api && typeof api.groupExpandedMap === 'function' ? api.groupExpandedMap() : null,
        visibilityState: document.visibilityState,
        hasFocus: document.hasFocus(),
        statusText: status ? String(status.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200) : null,
      };
    }, groupId);
  } catch (err) {
    // REPORT: a diagnostic that cannot read the page says so instead of throwing a second failure.
    return { evaluateFailed: `evaluate failed: ${String((err && err.message) || err)}` };
  }
}

/** ONE line, JSON-encoded, bounded (a failure message has to stay readable in a TAP record). */
async function phoneDisclosureReport(kind, page, groupId, extra) {
  const snapshot = await phoneDisclosureSnapshot(page, groupId);
  return JSON.stringify(Object.assign({ kind }, extra, snapshot)).slice(0, 2900);
}

/**
 * The phone's groups default COLLAPSED, so a member row's own controls
 * live inside a `<details class="phone-group">` that has no layout until it is opened. This opens the
 * group the given control sits in the way a user does -- a real click on that head's own `<summary>` --
 * and waits, bounded by the caller's hang guard, for the disclosure to report itself open. A control
 * outside any group (or in one already open) needs nothing and is left alone.
 */
async function expandPhoneGroupHolding(page, controlSelector, hangGuardMs) {
  // The phone repaints on every data frame, so the group is addressed as a LOCATOR (re-resolved on each
  // actionability retry) and never as an ElementHandle, which a re-render would leave detached. The
  // `:has()` argument must be the caller's control selector ALONE: `:has(#status-content …)` would read
  // as "a `#status-content` inside the group" and can never match, which is exactly how the first
  // version of this helper silently expanded nothing.
  const group = page.locator(`#status-content details.phone-group:has(${controlSelector})`).first();
  let held = true;
  try {
    await group.waitFor({ state: 'attached', timeout: hangGuardMs });
  } catch {
    held = false; // expected: the control is not inside a user group, so there is nothing to expand
  }
  if (!held) return `no phone group holds ${controlSelector} (nothing to expand)`;
  const groupId = await group.getAttribute('data-group-id');
  // From here on the group is addressed by ITS OWN id, never by `.first()` again. The phone reorders
  // Pinned groups on repaint, so re-resolving `group` for the click picked whichever group was first
  // by then: an under-load deflake run records the store holding exactly the OTHER Pinned
  // group, open, while `groupId` stayed shut -- the click opened a different group than the one read.
  const pinned = page.locator(`#status-content details.phone-group[data-group-id=${JSON.stringify(groupId)}]`);
  const alreadyOpen = await pinned.evaluate((det) => det.open === true);
  if (alreadyOpen) return `phone group ${groupId} was already open`;
  // A real click on the head's own `<summary>` -- the gesture the page's capturing `toggle` listener
  // records (public/m/program-collapse.js), so the disclosure survives the next repaint.
  await pinned.locator('summary').first().click({ timeout: hangGuardMs });
  try {
    await page.waitForFunction((id) => {
      const det = Array.from(document.querySelectorAll('#status-content details.phone-group'))
        .find((d) => d.getAttribute('data-group-id') === id);
      return !!det && det.open === true;
    }, groupId, { timeout: hangGuardMs });
  } catch (err) {
    // REPORT: the same timeout, plus what the phone looked like at the moment it expired.
    throw new Error(`phone group ${groupId} never reported open: ${(err && err.message) || err}; state=${await phoneDisclosureReport('group-never-reported-open', page, groupId)}`);
  }
  return `opened phone group ${groupId} through its own summary`;
}

module.exports = {
  expandPhoneGroupHolding,
  phoneDisclosureReport,
  phoneDisclosureSnapshot,
};
