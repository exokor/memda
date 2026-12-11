// @ts-check
// Cross-box document review: the phone shell routes EVERY review request to the box
// that owns the session, exactly like the desktop shell — no phone-only, no desktop-only behavior. One mirror
// session (meta.machine 'box-1') and one hub-local session share the standup list; every /api/reviews* URL is
// intercepted and inspected, and the outgoing remote action is read the way mobile-question-flow.spec.js does.
// Setup mirrors mobile-status-parity.spec.js (390x844, mocked auth/standup/remote, WS + SW disabled).

const { test, expect } = require('@playwright/test');
const { getBaseURL, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

const MIRROR_ID = 'mirror-box-1';
const LOCAL_ID = 'hub-local';
const BOX = 'box-1';
const BOX_NAME = 'Box One';
const DOC_PATH = 'docs/guide.md';

async function json(route, body, status = 200) {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

function card(id, overrides = {}) {
  return {
    id,
    title: `${id} title`,
    agent: 'claude',
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    project: `/Users/example-test/ws/project/${id}`,
    branch: id,
    lane: 'ready_review',
    status: 'idle',
    actionKind: '',
    actionLabel: 'Review',
    goal: 'cross-box review',
    evidence: ['idle'],
    lastActivity: new Date().toISOString(),
    ...overrides,
  };
}

// Six boxes (this machine + five mirrored), three cards each, so the phone's box-filter chip row is
// wider than a 390 px viewport.
function boxFilterOverflowCards() {
  const boxes = [
    ['', 'This Mac'],
    ['alpha-01', 'Alpha 01'],
    ['bravo-02', 'Bravo 02'],
    ['charlie-03', 'Charlie 03'],
    ['delta-04', 'Delta 04'],
    ['echo-05', 'Echo 05'],
  ];
  return boxes.flatMap(([machine, name], boxIndex) => [0, 1, 2].map((n) => card(`box-${boxIndex}-${n}`, {
    title: `fixture session ${n}`,
    lane: 'running',
    status: 'running',
    actionLabel: 'Open',
    ...(machine ? { meta: { machine, machineName: name, machineHealth: 'reachable' } } : {}),
  })));
}

// The document-review shape the phone's own spec (mobile-pwa.spec.js) feeds the same two routes.
function documentFixture() {
  return {
    document: {
      path: `/Users/example-test/ws/project/repo/${DOC_PATH}`,
      relativePath: DOC_PATH,
      projectRoot: '/Users/example-test/ws/project/repo',
      line: 3,
      hash: 'doc-hash',
      lines: [
        { number: 1, text: '# Guide' },
        { number: 2, text: '' },
        { number: 3, text: 'Target paragraph for the phone viewer.' },
      ],
    },
    review: { id: 711, review_type: 'doc', artifact_path: `/Users/example-test/ws/project/repo/${DOC_PATH}`, project_path: '/Users/example-test/ws/project/repo', comments: [] },
  };
}

function diffFile() {
  return {
    path: 'src/app.js',
    language: 'javascript',
    additions: 1,
    deletions: 1,
    hunks: [{
      oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, header: 'function main() {',
      lines: [
        { type: 'ctx', oldNum: 1, newNum: 1, content: 'function main() {' },
        { type: 'add', oldNum: null, newNum: 2, content: '  return value ?? null;' },
      ],
    }],
  };
}

// Boots the phone shell with the two sessions and records every review URL + every remote action body.
async function boot(page, options = {}) {
  const reviews = [];
  const remote = { payloads: [] };
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    window.__CTM_MOBILE_TEST_DISABLE_SW = true;
    window.__CTM_MOBILE_TEST_DISABLE_WS = true;
  });
  await page.route('**/api/**', (route) => json(route, {}));
  // stepUpFresh: this spec is about the wire machine, not about the passkey step-up gate.
  const auth = { authenticated: true, isLoopback: false, deviceId: 'device_phone', tokenLabel: 'Owner iPhone', scopes: ['read', 'respond', 'create'], stepUpFresh: true, source: 'device-token' };
  const manifest = { ok: true, instanceId: 'ctm_test', identity: { instanceId: 'ctm_test' } };
  await page.route('**/api/auth/me', (route) => json(route, { auth }));
  await page.route('**/api/instance/manifest', (route) => json(route, manifest));
  // The phone's private scope proves itself with ONE atomic /api/auth/identity read.
  await page.route('**/api/auth/identity', (route) => json(route, { ok: true, auth, manifest }));
  await page.route('**/api/auth/ws-ticket', (route) => json(route, { ok: true, ticket: 'ticket-phone', expiresAt: Date.now() + 30_000 }));
  // The two-session list this file's own cases use; a caller may hand `boot` its own list instead
  // (the box-filter chip-row case below needs six boxes).
  const standupSessions = options.standupSessions || [
    card(MIRROR_ID, { meta: { machine: BOX, machineName: BOX_NAME, machineHealth: 'reachable' } }),
    card(LOCAL_ID),
  ];
  await page.route('**/api/sessions/standup**', (route) => json(route, {
    generatedAt: new Date().toISOString(),
    counts: { total: standupSessions.length },
    lanes: [],
    sessions: standupSessions,
  }));
  await page.route('**/api/session/messages**', (route) => json(route, [
    { role: 'assistant', text: `Inspect ${DOC_PATH}:3 from the phone.`, timestamp: new Date().toISOString() },
  ]));
  await page.route('**/api/session/prompts**', (route) => json(route, { sessionId: MIRROR_ID, source: 'test', prompts: [], count: 0, cacheAvailable: true, cacheFresh: true, stale: false }));
  await page.route('**/api/projects', (route) => json(route, []));
  // The More → Review browse's Computer picker lists every registered row, so the hub's
  // registry is stubbed with a reachable box and one the hub cannot reach (kept, but disabled).
  await page.route('**/api/machines', (route) => json(route, {
    machines: [
      { instanceId: BOX, displayName: BOX_NAME, health: 'reachable' },
      { instanceId: 'box-2', displayName: 'Box Two', health: 'unreachable' },
    ],
    self: { instanceId: 'ctm_test' },
  }));
  await page.route('**/api/remote/status', (route) => json(route, { ok: true, connected: false, configured: true, instance: { id: 'ctm_test', relay_account_id: 'acct_test' } }));
  await page.route('**/api/remote/submissions', (route) => json(route, { ok: true, submissions: [] }));
  await page.route('**/api/remote/messages', async (route) => {
    const payload = JSON.parse(route.request().postData() || '{}');
    remote.payloads.push(payload);
    return json(route, { ok: true, echo: payload, result: { ok: true, delivered: true } });
  });
  // Registered last, so it wins over the catch-all for every review route.
  await page.route('**/api/reviews**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    reviews.push({ method: request.method(), pathname: url.pathname, machine: url.searchParams.get('machine'), url: url.toString() });
    const machine = url.searchParams.get('machine');
    // The More → Review browse's own two requests — the box's project list and the
    // document list of that box's first project — plus the "does not answer" case (a named 503).
    if (url.pathname === '/api/reviews/tracked-projects') {
      if (machine && options.boxUnreachable) {
        return json(route, { code: 'machine_unreachable', machineName: BOX_NAME, message: `${BOX_NAME} is unreachable. Retry when ready.` }, 503);
      }
      return json(route, {
        projects: machine
          ? [{ name: 'Box Project', path: '/box/repo' }]
          : [{ name: 'Hub Project', path: '/Users/example-test/ws/project/hub' }],
      });
    }
    if (url.pathname === '/api/reviews/documents') {
      return json(route, { documents: [{ name: 'Box doc', path: 'docs/box.md' }] });
    }
    if (url.pathname === '/api/reviews/document') {
      if (options.documentRefusal) {
        return json(route, { code: 'machine_unreachable', machineName: BOX_NAME, message: `${BOX_NAME} is unreachable. Retry when ready.` }, 503);
      }
      const fixture = documentFixture();
      return json(route, { document: fixture.document, review: fixture.review });
    }
    if (url.pathname === '/api/reviews/document-review') return json(route, { id: 711, review: documentFixture().review, document: documentFixture().document });
    if (/\/comments$/.test(url.pathname)) return json(route, { id: 9001 });
    if (/\/compose$/.test(url.pathname)) return json(route, { prompt: 'Please fold these comments in.' });
    if (url.pathname === '/api/reviews/base-info') return json(route, { defaultBase: '--vs-main' });
    if (url.pathname === '/api/reviews/diff') return json(route, { files: [diffFile()] });
    if (url.pathname === '/api/reviews' && request.method() === 'POST') return json(route, { id: 900 });
    return json(route, {});
  });
  await page.goto(`${getBaseURL()}${options.hash || '/m/'}`, { waitUntil: 'domcontentloaded' });
  await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__?.privateStateSnapshot?.().ready === true)).toBe(true);
  // A doc link leaves `#review&…` in the URL, so re-entering the shell is a plain goto, not the app's own
  // back button (which the gesture history and the pending hash would re-open). Routes stay installed.
  const reload = async () => {
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__?.privateStateSnapshot?.().ready === true)).toBe(true);
  };
  return { reviews, remote, reload };
}

const row = (page, id) => page.locator(`#status-content article[data-open-session="${id}"], .session-row[data-open-session="${id}"]`).first();

// Opens a session's detail view, switches its timeline to the raw log, and returns its doc link.
// The layout control is the `#detail-timeline-toggle` group — tap its `Full log` segment.
async function openDocLink(page, id) {
  await row(page, id).click();
  await expect(page.locator('#detail-view')).toHaveClass(/active/);
  await page.locator('#detail-timeline-toggle [data-timeline-mode="normal"]').click();
  const link = page.locator(`#detail-messages .ctm-doc-review-link[data-ctm-doc-path="${DOC_PATH}"]`);
  await expect(link).toBeVisible();
  return link;
}

const documentRequests = (reviews) => reviews.filter((r) => r.pathname === '/api/reviews/document');
const trackedRequests = (reviews) => reviews.filter((r) => r.pathname === '/api/reviews/tracked-projects');
const documentListRequests = (reviews) => reviews.filter((r) => r.pathname === '/api/reviews/documents');
const documentReviewRequests = (reviews) => reviews.filter((r) => r.pathname === '/api/reviews/document-review');

test.describe('Mobile cross-box review (phone = desktop routing)', () => {
  // Contract: the "Filter active sessions" box and the chip row must stay inside the viewport, and a
  // horizontal swipe on the chip row must scroll it, so every box chip is reachable. If `.home-search`
  // is a grid with no column, its implicit `auto` track grows to the min-content width of its widest
  // item, and `.box-filter-chips` (display:flex; overflow-x:auto) holds nowrap chips — the row is then
  // never narrower than its own content and never scrolls. The acceptance cases pin the layout.
  test('phone box filter: the chip row scrolls inside the viewport instead of widening the search box', async ({ page }) => {
    await boot(page, { standupSessions: boxFilterOverflowCards() });
    const chips = page.locator('#home-box-filter .box-filter-chips');
    await expect(chips).toBeVisible();
    // The search box stays inside the phone's 16 px gutter.
    const searchRight = await page.locator('#home-search-input').evaluate((el) => el.getBoundingClientRect().right);
    expect(searchRight).toBeLessThanOrEqual(390 - 16 + 1);
    // The row is at most the viewport wide, and its content overflows it.
    const dims = await chips.evaluate((el) => ({ clientWidth: el.clientWidth, scrollWidth: el.scrollWidth }));
    expect(dims.clientWidth).toBeLessThanOrEqual(390);
    expect(dims.scrollWidth).toBeGreaterThan(dims.clientWidth);
    // Nothing widens the document past the viewport.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    // Scrolling the row to its end brings the LAST chip fully into view.
    const scrolled = await chips.evaluate((el) => {
      el.scrollLeft = el.scrollWidth;
      const last = el.lastElementChild.getBoundingClientRect();
      return { scrollLeft: el.scrollLeft, lastRight: last.right, rowRight: el.getBoundingClientRect().right };
    });
    expect(scrolled.scrollLeft).toBeGreaterThan(0);
    expect(scrolled.lastRight).toBeLessThanOrEqual(scrolled.rowRight + 1);
  });

  test('a mirror session doc link asks the owning box; a hub-local one never carries machine', async ({ page }) => {
    const { reviews, reload } = await boot(page);

    const mirrorLink = await openDocLink(page, MIRROR_ID);
    // The producer (document-review-links.js) stamps the box on the anchor; the phone's router forwards it.
    await expect(mirrorLink).toHaveAttribute('data-ctm-doc-machine', BOX);
    await mirrorLink.click();
    await expect.poll(() => documentRequests(reviews).length).toBe(1);
    expect(documentRequests(reviews)[0].machine).toBe(BOX);
    await expect(page.locator('#detail-messages .mobile-doc-viewer')).toBeVisible();

    // Back to the list, then the hub-local session: the same tap must ask the hub, with no machine at all.
    await reload();
    const localLink = await openDocLink(page, LOCAL_ID);
    await expect(localLink).not.toHaveAttribute('data-ctm-doc-machine', BOX);
    await localLink.click();
    await expect.poll(() => documentRequests(reviews).length).toBe(2);
    expect(documentRequests(reviews)[1].machine).toBe(null);
    expect(documentRequests(reviews)[1].url).not.toContain('machine=');
  });

  test('comment save, compose and Send back for a box review all carry machine=box-1', async ({ page }) => {
    const { reviews, remote } = await boot(page);

    // More → Review is the review flow's only phone entry today; the seam calls the same openReview.
    // The seam derives machine=box-1 from the loaded session row, so wait for that row first (the private
    // scope can be ready before the standup list lands — one identity read).
    await expect(row(page, MIRROR_ID)).toBeVisible();
    await page.evaluate(async ({ sessionId }) => {
      await window.__CTM_MOBILE_TEST__.openReview({ type: 'code', project: '/box/repo', sessionId });
    }, { sessionId: MIRROR_ID });
    await expect(page.locator('#review-view')).toHaveClass(/active/);
    const toolbar = page.locator('#review-body [data-rv-comment-scope="file"]');
    await expect(toolbar).toBeVisible();

    // Comment save: the record is created first (POST /api/reviews), then the comment is posted.
    await toolbar.click();
    await page.locator('#rv-comment-text').fill('Needs a null check.');
    await page.locator('#rv-comment-save').click();
    await expect.poll(() => reviews.some((r) => r.pathname === '/api/reviews/900/comments')).toBe(true);

    // Send back (Approve) → GET .../compose, then the session.send_message remote action.
    const approve = page.locator('#review-approve');
    await expect(approve).toBeVisible();
    await approve.click();
    await expect.poll(() => reviews.some((r) => r.pathname === '/api/reviews/900/compose')).toBe(true);
    await expect.poll(() => remote.payloads.length).toBeGreaterThan(0);

    const paths = reviews.map((r) => r.pathname);
    expect(paths).toContain('/api/reviews/base-info');
    expect(paths).toContain('/api/reviews/diff');
    expect(paths).toContain('/api/reviews');
    expect(paths).toContain('/api/reviews/900/comments');
    expect(paths).toContain('/api/reviews/900/compose');
    // Every review request this flow made named the owning box — none fell back to the hub.
    expect(reviews.filter((r) => r.machine !== BOX)).toEqual([]);

    // Send back is the existing remote action, addressed to the mirror session, and it carries the COMPOSED
    // review (verdict head + the box's compose prompt) — not a display label. sendReviewBack used to pass
    // `text: 'Review sent'`, which the outbox policy prefers over body.text (command-outcome-policy.js:278),
    // so the agent received the literal words "Review sent".
    const action = remote.payloads[0].message;
    expect(action.type).toBe('session.send_message');
    expect(action.body.session_id).toBe(MIRROR_ID);
    expect(action.body.text).toContain('Please fold these comments in.');
    expect(action.body.text).not.toBe('Review sent');
  });

  test('a 503 machine_unreachable on the document review names the box in the viewer and the toast', async ({ page }) => {
    await boot(page, { documentRefusal: true });
    const mirrorLink = await openDocLink(page, MIRROR_ID);
    await mirrorLink.click();
    const alert = page.locator('#detail-messages .mobile-doc-state.error[role="alert"]');
    await expect(alert).toContainText(`${BOX_NAME} is unreachable.`);
  });

  test('a #review&type=doc deep link that names the box round-trips machine=box-1', async ({ page }) => {
    const { reviews } = await boot(page, { hash: `/m/#review&type=doc&path=${DOC_PATH}&line=3&machine=${BOX}` });
    await expect.poll(() => documentRequests(reviews).length).toBe(1);
    expect(documentRequests(reviews)[0].machine).toBe(BOX);
  });

  // The phone has no global Computers filter, so More → Review carries its own
  // Computer picker — default this phone's hub, and a box routes the whole browse to that box.
  test('the Review browse Computer picker routes the box list, its documents and a doc open to that box', async ({ page }) => {
    const { reviews } = await boot(page);
    await page.locator('[data-tab="more"]').click();
    await page.locator('#more-review-btn').click();

    // Default row: this phone's hub, so the request carries no machine at all.
    await expect(page.locator('[data-review-project]')).toContainText('Hub Project');
    await expect.poll(() => trackedRequests(reviews).length).toBe(1);
    expect(trackedRequests(reviews)[0].machine).toBe(null);
    expect(trackedRequests(reviews)[0].url).not.toContain('machine=');

    // Every registry row is listed; the one the hub cannot reach stays listed but disabled.
    const picker = page.locator('#more-review-computer');
    await expect(picker.locator('option')).toHaveCount(3);
    await expect(picker.locator('option[value="box-2"]')).toHaveAttribute('disabled', '');

    await picker.selectOption(BOX);
    await expect(page.locator('[data-review-project]')).toContainText('Box Project');
    await expect.poll(() => trackedRequests(reviews).length).toBe(2);
    expect(trackedRequests(reviews)[1].machine).toBe(BOX);
    // The document list of the box's first project is the box's document list too (the hub's own
    // earlier list — /Users/example-test/ws/project/hub — carried no machine).
    await expect.poll(() => documentListRequests(reviews).length).toBe(2);
    expect(documentListRequests(reviews)[0].machine).toBe(null);
    expect(documentListRequests(reviews)[1].machine).toBe(BOX);
    expect(documentListRequests(reviews)[1].url).toContain('project=%2Fbox%2Frepo');

    // Opening that document keeps the computer the list came from (the phone's doc review is a POST).
    await page.locator('[data-review-doc]').first().click();
    await expect(page.locator('#review-view')).toHaveClass(/active/);
    await expect.poll(() => documentReviewRequests(reviews).length).toBe(1);
    expect(documentReviewRequests(reviews)[0].machine).toBe(BOX);
    expect(documentReviewRequests(reviews)[0].method).toBe('POST');
    expect(documentReviewRequests(reviews)[0].url).toContain('machine=' + BOX);
    // No review request of the box's browse fell back to the hub.
    const machineRequests = reviews.filter((r) => r.machine);
    expect(machineRequests.length).toBeGreaterThanOrEqual(3);
    expect(machineRequests.every((r) => r.machine === BOX)).toBe(true);
  });

  // A box that does not answer is named in the browse — never an empty list — and the picker
  // stays live so the phone can switch back to its own hub.
  test('a box that does not answer is named in the Review browse, never an empty list', async ({ page }) => {
    const { reviews } = await boot(page, { boxUnreachable: true });
    await page.locator('[data-tab="more"]').click();
    await page.locator('#more-review-btn').click();
    await expect(page.locator('[data-review-project]')).toContainText('Hub Project');

    await page.locator('#more-review-computer').selectOption(BOX);
    const alert = page.locator('#more-content p[role="alert"]');
    await expect(alert).toContainText(`${BOX_NAME} is unreachable — its review projects can't be listed right now.`);
    await expect(page.locator('#more-content')).not.toContainText('No projects tracked for review.');
    await expect.poll(() => trackedRequests(reviews).length).toBe(2);
    expect(trackedRequests(reviews)[1].machine).toBe(BOX);

    await page.locator('#more-review-computer').selectOption('');
    await expect(page.locator('[data-review-project]')).toContainText('Hub Project');
  });
});

/* ================================================================================================
 * The machine chip row keeps its SCROLLER NODE across repaints, so a swipe is never thrown away under
 * the finger. These cases drive CTMBoxFilter.render directly on the phone page (public/m/app.js is
 * line-frozen and needs no edit) and reuse boot()'s six-box, 390 px setup, whose row is wider than the
 * viewport. The page's own `esc` is not a global, so each evaluate builds its own escaper.
 * ============================================================================================== */
test.describe('Mobile box filter — the chip row keeps its node across repaints', () => {
  const extraCardFor = (machine, name, id) => card(id, {
    title: 'extra card', lane: 'running', status: 'running', actionLabel: 'Open',
    meta: { machine, machineName: name, machineHealth: 'reachable' },
  });

  // One more card for an EXISTING box. Same scroller node, same chip nodes (the count is
  // patched in place, nothing is rebuilt), and scrollLeft untouched.
  test('one more card for an existing box patches the same row and chip nodes, keeping scrollLeft', async ({ page }) => {
    await boot(page, { standupSessions: boxFilterOverflowCards() });
    const cards = boxFilterOverflowCards();
    const extra = extraCardFor('alpha-01', 'Alpha 01', 'ac1b-extra');
    const result = await page.evaluate(({ cards, extra }) => {
      const host = document.getElementById('home-box-filter');
      const api = window.CTMBoxFilter;
      const localEsc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      // Normalise the row to THIS list (the app's own draw also carries the /api/machines away chips).
      api.render(host, cards, localEsc, () => {}, []);
      const row = host.querySelector('.box-filter-chips');
      row.scrollLeft = 200;
      const chips = Array.from(row.children);
      api.render(host, cards.concat([extra]), localEsc, () => {}, []);
      const row2 = host.querySelector('.box-filter-chips');
      const chips2 = Array.from(row2.children);
      return {
        sameRow: row2 === row,
        sameChips: chips2.length === chips.length && chips2.every((chip, i) => chip === chips[i]),
        scrollLeft: row2.scrollLeft,
        boxCount: row2.querySelector('[data-box-filter="alpha-01"] .box-filter-chip-count').textContent,
        total: row2.firstElementChild.querySelector('.box-filter-chip-count').textContent,
      };
    }, { cards, extra });
    expect(result.sameRow).toBe(true);
    expect(result.sameChips).toBe(true);
    expect(result.scrollLeft).toBe(200);
    expect(result.boxCount).toBe('4'); // Alpha 01 went from 3 cards to 4
    expect(result.total).toBe('19');   // "All boxes" from 18 to 19
  });

  // A NEW box rebuilds the chips INSIDE the same scroller; dropping boxes clamps
  // scrollLeft to the new maximum; one box left hides and clears the host; growing back redraws.
  test('a new box rebuilds the chips in the same row, and a one-box list hides and clears the host', async ({ page }) => {
    await boot(page, { standupSessions: boxFilterOverflowCards() });
    const cards = boxFilterOverflowCards();
    const newBox = extraCardFor('foxtrot-06', 'Foxtrot 06', 'ac1c-new');
    const result = await page.evaluate(({ cards, newBox }) => {
      const host = document.getElementById('home-box-filter');
      const api = window.CTMBoxFilter;
      const localEsc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      api.render(host, cards, localEsc, () => {}, []);
      const row = host.querySelector('.box-filter-chips');
      row.scrollLeft = 200;
      const firstBefore = row.firstElementChild;
      const lengthBefore = row.children.length;
      // (i) a NEW box appears -> rebuild inside the SAME row, position kept.
      api.render(host, cards.concat([newBox]), localEsc, () => {}, []);
      const grown = host.querySelector('.box-filter-chips');
      const grew = {
        sameRow: grown === row,
        rebuilt: grown.children.length === lengthBefore + 1 && grown.firstElementChild !== firstBefore,
        hasNewBox: !!grown.querySelector('[data-box-filter="foxtrot-06"]'),
        scrollLeft: grown.scrollLeft,
      };
      // (ii) scroll to the end, then DROP boxes: same row, scrollLeft clamps to the new maximum.
      grown.scrollLeft = 100000;
      const maxBefore = grown.scrollLeft;
      api.render(host, cards.slice(0, 9), localEsc, () => {}, []); // self + Alpha 01 + Bravo 02
      const shrunk = host.querySelector('.box-filter-chips');
      const shrink = {
        sameRow: shrunk === grown,
        maxBefore,
        maxNow: shrunk.scrollWidth - shrunk.clientWidth,
        scrollLeft: shrunk.scrollLeft,
        chips: shrunk.children.length,
      };
      // (iii) one box left -> the control hides and the host is cleared.
      const hiddenOptions = api.render(host, cards.slice(0, 3), localEsc, () => {}, []);
      const hidden = { hidden: host.hidden, cleared: host.innerHTML === '', hasRow: !!host.querySelector('.box-filter-chips') };
      // (iv) growing back redraws the control.
      api.render(host, cards, localEsc, () => {}, []);
      const back = { hidden: host.hidden, hasRow: !!host.querySelector('.box-filter-chips') };
      return { grew, shrink, hidden, back, hiddenOptionCount: hiddenOptions.length };
    }, { cards, newBox });
    // (i) same row, chips rebuilt, the new box is a real chip, scrollLeft kept
    expect(result.grew.sameRow).toBe(true);
    expect(result.grew.rebuilt).toBe(true);
    expect(result.grew.hasNewBox).toBe(true);
    expect(result.grew.scrollLeft).toBe(200);
    // (ii) same row; scrollLeft clamped to the new maximum (never beyond it)
    expect(result.shrink.sameRow).toBe(true);
    expect(result.shrink.scrollLeft).toBeLessThanOrEqual(result.shrink.maxBefore);
    expect(Math.abs(result.shrink.scrollLeft - result.shrink.maxNow)).toBeLessThanOrEqual(1);
    expect(result.shrink.chips).toBe(4);
    // (iii) one box: hidden, cleared, no scroller left
    expect(result.hiddenOptionCount).toBe(1);
    expect(result.hidden.hidden).toBe(true);
    expect(result.hidden.cleared).toBe(true);
    expect(result.hidden.hasRow).toBe(false);
    // (iv) growing back redraws
    expect(result.back.hidden).toBe(false);
    expect(result.back.hasRow).toBe(true);
  });

  // Meta: 50 consecutive repaints alternating identical and count-changed cards must touch
  // no host markup at all — one row node, one set of chip nodes, scrollLeft 200 throughout. The host's
  // own innerHTML writes are counted by wrapping the instance setter (delegating to Element.prototype's).
  test('meta: 50 alternating repaints make ZERO host writes and keep one row at scrollLeft 200', async ({ page }) => {
    await boot(page, { standupSessions: boxFilterOverflowCards() });
    const cards = boxFilterOverflowCards();
    const extra = extraCardFor('alpha-01', 'Alpha 01', 'ac1d-meta-extra');
    const result = await page.evaluate(({ cards, extra }) => {
      const host = document.getElementById('home-box-filter');
      const api = window.CTMBoxFilter;
      const localEsc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      api.render(host, cards, localEsc, () => {}, []); // the first draw (may write once)
      const row = host.querySelector('.box-filter-chips');
      const chips = Array.from(row.children);
      row.scrollLeft = 200;
      const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
      let writes = 0;
      Object.defineProperty(host, 'innerHTML', {
        configurable: true,
        get() { return descriptor.get.call(this); },
        set(value) { writes += 1; descriptor.set.call(this, value); },
      });
      const changed = cards.concat([extra]);
      for (let i = 0; i < 50; i += 1) api.render(host, i % 2 === 0 ? cards : changed, localEsc, () => {}, []);
      const row2 = host.querySelector('.box-filter-chips');
      const chips2 = Array.from(row2.children);
      return {
        writes,
        sameRow: row2 === row,
        sameChips: chips2.length === chips.length && chips2.every((chip, i) => chip === chips[i]),
        scrollLeft: row2.scrollLeft,
        count: row2.querySelector('[data-box-filter="alpha-01"] .box-filter-chip-count').textContent,
      };
    }, { cards, extra });
    expect(result.writes).toBe(0);
    expect(result.sameRow).toBe(true);
    expect(result.sameChips).toBe(true);
    expect(result.scrollLeft).toBe(200);
    expect(result.count).toBe('4'); // the last draw (i = 49, odd) carried the extra card
  });

  // The reported symptom through the REAL renderStatus path. Hold the row, scroll it to 200, then
  // drive 3 real Status repaints — a real tab switch (Agents -> Status) and a standup refresh whose
  // payload changes one box's count — and assert the held row, its scrollLeft and the new count after each.
  test('3 real Status repaints keep the held row at scrollLeft 200 and show the changed count', async ({ page }) => {
    let standupSessions = boxFilterOverflowCards();
    await boot(page, { standupSessions });
    // A mutable standup payload, registered AFTER boot so this route wins (Playwright matches the last
    // registered route first). refresh() then reads whatever this list holds at the time.
    await page.route('**/api/sessions/standup**', (route) => json(route, {
      generatedAt: new Date().toISOString(),
      counts: { total: standupSessions.length },
      lanes: [],
      sessions: standupSessions,
    }));
    await expect(page.locator('#home-box-filter .box-filter-chips')).toBeVisible();
    const row = await page.evaluateHandle(() => document.querySelector('#home-box-filter .box-filter-chips'));
    await page.evaluate((el) => { el.scrollLeft = 200; }, row);
    const snapshot = () => page.evaluate((el) => {
      const live = document.querySelector('#home-box-filter .box-filter-chips');
      return {
        same: el === live,
        scrollLeft: live.scrollLeft,
        count: live.querySelector('[data-box-filter="alpha-01"] .box-filter-chip-count').textContent,
      };
    }, row);

    // Repaint 1 + 2: real app renders via the phone's own tab control.
    await page.locator('[data-tab="agents"]').click();
    await page.locator('[data-tab="status"]').click();
    let state = await snapshot();
    expect(state.same).toBe(true);
    expect(state.scrollLeft).toBe(200);
    expect(state.count).toBe('3');

    // Repaint 3: a standup refresh whose payload adds a card to Alpha 01 (3 -> 4).
    standupSessions = standupSessions.concat([extraCardFor('alpha-01', 'Alpha 01', 'ac1d-refresh-extra')]);
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.refresh());
    await expect.poll(() => page.evaluate(() => document.querySelector('#home-box-filter [data-box-filter="alpha-01"] .box-filter-chip-count')?.textContent)).toBe('4');
    state = await snapshot();
    expect(state.same).toBe(true);
    expect(state.scrollLeft).toBe(200);
    expect(state.count).toBe('4');
  });
});
