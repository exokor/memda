// @ts-check
const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

function makeFeedback(overrides = {}) {
  return {
    id: 'fb-1',
    source: 'test',
    surface: 'session',
    type: 'bug',
    status: 'needs_clarification',
    severity: 'medium',
    title: '',
    description_text: '',
    description_html: '',
    ctm_session_id: 'session-ui',
    agent_session_id: 'agent-ui',
    project_path: '/repo/tools',
    git_branch: 'main',
    model_provider: 'openai',
    model_id: 'gpt-5.5',
    consent_level: 'maintainer_report',
    actionable_score: 0.25,
    triage_summary: 'Needs clarification (25%). What happened, and what were you trying to do?',
    triage_result: {
      actionable: false,
      score: 0.25,
      missing: ['What happened, and what were you trying to do?'],
      evidence: { context_items: 2, included_context_items: 2, estimated_tokens: 94 },
    },
    clarification_questions: [
      'What happened, and what were you trying to do?',
      'What did you expect to happen, and what happened instead?',
      'What steps reliably reproduce it?',
    ],
    attachments: [],
    context_items: [
      {
        id: 'ctx-1',
        kind: 'session_metadata',
        label: 'Session metadata',
        include_state: 'included',
        sensitivity: 'low',
        token_estimate: 43,
      },
      {
        id: 'ctx-2',
        kind: 'agent_sessions',
        label: 'Linked agent sessions',
        include_state: 'included',
        sensitivity: 'medium',
        token_estimate: 51,
      },
    ],
    memda_status: '',
    ...overrides,
  };
}

function jsonResponse(payload, status = 200) {
  return {
    status,
    contentType: 'application/json',
    body: JSON.stringify(payload),
  };
}

test.describe('Feedback composer', () => {
  test('auto-reviews feedback and explains the maintainer destination', async ({ page }) => {
    let draft = makeFeedback();
    let triageCalls = 0;
    /** @type {any} */
    let submitPayload = null;

    await page.route('**/api/feedback/**', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const pathname = url.pathname;
      const body = request.postDataJSON?.() || {};

      if (pathname === '/api/feedback/drafts' && request.method() === 'POST') {
        draft = makeFeedback({
          ...draft,
          ...body,
          status: 'needs_clarification',
          triage_summary: 'Needs clarification (25%). What happened, and what were you trying to do?',
        });
        await route.fulfill(jsonResponse({ ok: true, feedback: draft }, 201));
        return;
      }

      if (pathname === '/api/feedback/fb-1' && request.method() === 'PUT') {
        draft = makeFeedback({ ...draft, ...body });
        await route.fulfill(jsonResponse({ ok: true, feedback: draft }));
        return;
      }

      if (pathname === '/api/feedback/fb-1/triage' && request.method() === 'POST') {
        triageCalls += 1;
        draft = makeFeedback({
          ...draft,
          ...body,
          status: 'evidence_ready',
          actionable_score: 0.82,
          triage_summary: 'Actionable (82%). Evidence bundle is ready for review.',
          triage_result: {
            actionable: true,
            score: 0.82,
            missing: [],
            evidence: { context_items: 2, included_context_items: 2, estimated_tokens: 94 },
          },
          clarification_questions: [],
        });
        await route.fulfill(jsonResponse({ ok: true, feedback: draft, triage: draft.triage_result }));
        return;
      }

      if (pathname === '/api/feedback/fb-1/context-items' && request.method() === 'POST') {
        const nextStates = new Map((body.items || []).map((item) => [item.id, item.include_state]));
        draft = makeFeedback({
          ...draft,
          context_items: draft.context_items.map((item) => ({
            ...item,
            include_state: nextStates.get(item.id) || item.include_state,
          })),
        });
        await route.fulfill(jsonResponse({ ok: true, feedback: draft, evidence_manifest: {} }));
        return;
      }

      if (pathname === '/api/feedback/fb-1/submit' && request.method() === 'POST') {
        submitPayload = body;
        draft = makeFeedback({ ...draft, ...body, status: 'submitted' });
        await route.fulfill(jsonResponse({
          ok: true,
          feedback: draft,
          remote: { ok: true, feedback_id: 'fb-1' },
          memda: { ok: false, skipped: true, reason: 'maintainer_report' },
        }));
        return;
      }

      await route.fulfill(jsonResponse({ ok: false, error: 'unexpected feedback route ' + pathname }, 404));
    });

    await openCTM(page);
    await page.evaluate(() => {
      const container = document.createElement('div');
      container.id = 'term-session-ui';
      document.getElementById('terminal-area').appendChild(container);
      window._ctmState.sessions.set('session-ui', {
        meta: {
          id: 'session-ui',
          label: 'Session UI',
          cwd: '/repo/tools',
          branch: 'main',
          model_provider: 'openai',
          model_id: 'gpt-5.5',
        },
        container,
      });
      window._ctmState.activeTab = 'session-ui';
      window.Feedback.open({ sessionId: 'session-ui', source: 'test', surface: 'session' });
    });

    const modal = page.locator('#feedback-modal.active');
    await expect(modal).toBeVisible();
    await expect(modal).not.toContainText('Check actionability');
    await expect(modal.locator('#feedback-consent')).toHaveValue('maintainer_report');
    await expect(modal.locator('#feedback-submit-btn')).toHaveText('Send feedback');
    await expect(modal).toContainText('Sent to CTM maintainers through Fly.io telemetry.');
    await expect(modal).toContainText('Maintainers can retrieve this report with the telemetry skill.');

    const positions = await page.evaluate(() => {
      const review = document.querySelector('.feedback-review-section').getBoundingClientRect();
      const linked = document.querySelector('.feedback-side-details summary').getBoundingClientRect();
      return { reviewTop: review.top, linkedTop: linked.top };
    });
    expect(positions.reviewTop).toBeLessThan(positions.linkedTop);

    await page.locator('#feedback-editor').click();
    await page.keyboard.type('When I submit feedback, I expect the destination to be obvious, but the old copy made it unclear.');
    await expect.poll(() => triageCalls).toBeGreaterThan(0);
    await expect(modal.locator('#feedback-review-state')).toHaveText('ready with evidence');
    await expect(modal.locator('.feedback-review-section')).toContainText('Actionable (82%). Evidence bundle is ready for review.');

    await modal.locator('#feedback-submit-btn').click();
    await expect.poll(() => submitPayload).not.toBeNull();
    expect(submitPayload.send_to_remote).toBe(true);
    expect(submitPayload.send_to_memda).toBe(false);
    expect(submitPayload.consent_level).toBe('maintainer_report');
  });

  test('surfaces remote upload errors after the local feedback save succeeds', async ({ page }) => {
    let draft = makeFeedback({
      status: 'evidence_ready',
      actionable_score: 0.88,
      triage_summary: 'Actionable (88%). Ready to submit.',
      triage_result: {
        actionable: true,
        score: 0.88,
        missing: [],
        evidence: { context_items: 2, included_context_items: 2, estimated_tokens: 94 },
      },
      clarification_questions: [],
    });

    await page.route('**/api/feedback/**', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const pathname = url.pathname;
      const body = request.postDataJSON?.() || {};

      if (pathname === '/api/feedback/drafts' && request.method() === 'POST') {
        draft = makeFeedback({ ...draft, ...body });
        await route.fulfill(jsonResponse({ ok: true, feedback: draft }, 201));
        return;
      }

      if (pathname === '/api/feedback/fb-1' && request.method() === 'PUT') {
        draft = makeFeedback({ ...draft, ...body });
        await route.fulfill(jsonResponse({ ok: true, feedback: draft }));
        return;
      }

      if (pathname === '/api/feedback/fb-1/triage' && request.method() === 'POST') {
        draft = makeFeedback({ ...draft, ...body });
        await route.fulfill(jsonResponse({ ok: true, feedback: draft, triage: draft.triage_result }));
        return;
      }

      if (pathname === '/api/feedback/fb-1/context-items' && request.method() === 'POST') {
        await route.fulfill(jsonResponse({ ok: true, feedback: draft, evidence_manifest: {} }));
        return;
      }

      if (pathname === '/api/feedback/fb-1/submit' && request.method() === 'POST') {
        draft = makeFeedback({ ...draft, ...body, status: 'submitted', remote_status: 'failed' });
        await route.fulfill(jsonResponse({
          ok: true,
          feedback: draft,
          remote: { ok: false, status: 401, error: 'Unauthorized' },
          memda: { ok: false, skipped: true, reason: 'maintainer_report' },
        }));
        return;
      }

      await route.fulfill(jsonResponse({ ok: false, error: 'unexpected feedback route ' + pathname }, 404));
    });

    await openCTM(page);
    await page.evaluate(() => {
      window._ctmState.activeTab = '';
      window.Feedback.open({ source: 'test', surface: 'global' });
    });

    const modal = page.locator('#feedback-modal.active');
    await expect(modal).toBeVisible();
    await modal.locator('#feedback-editor').click();
    await page.keyboard.type('Remote feedback upload returns a 401, but local persistence should still be clear.');
    await modal.locator('#feedback-submit-btn').click();

    await expect(page.locator('#toast-container .toast-msg')).toContainText(
      'Feedback saved locally; remote send failed: Unauthorized',
    );
  });

  test('uses one primary save path when the quality check asks for more detail', async ({ page }) => {
    let draft = makeFeedback({
      title: 'Clarification needed',
      description_text: 'The feedback form is confusing.',
      description_html: 'The feedback form is confusing.',
    });
    /** @type {any} */
    let submitPayload = null;

    await page.route('**/api/feedback/**', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const pathname = url.pathname;
      const body = request.postDataJSON?.() || {};

      if (pathname === '/api/feedback/drafts' && request.method() === 'POST') {
        draft = makeFeedback({ ...draft, ...body });
        await route.fulfill(jsonResponse({ ok: true, feedback: draft }, 201));
        return;
      }

      if (pathname === '/api/feedback/fb-1' && request.method() === 'PUT') {
        draft = makeFeedback({ ...draft, ...body });
        await route.fulfill(jsonResponse({ ok: true, feedback: draft }));
        return;
      }

      if (pathname === '/api/feedback/fb-1/context-items' && request.method() === 'POST') {
        await route.fulfill(jsonResponse({ ok: true, feedback: draft, evidence_manifest: {} }));
        return;
      }

      if (pathname === '/api/feedback/fb-1/triage' && request.method() === 'POST') {
        draft = makeFeedback({
          ...draft,
          ...body,
          description_html: '',
          status: 'evidence_ready',
          actionable_score: 0.7,
          triage_summary: 'Actionable (70%). This has enough detail to investigate.',
          triage_result: {
            actionable: true,
            score: 0.7,
            missing: [],
            evidence: { context_items: 2, included_context_items: 2, estimated_tokens: 94 },
          },
          clarification_questions: [],
        });
        await route.fulfill(jsonResponse({ ok: true, feedback: draft, triage: draft.triage_result }));
        return;
      }

      if (pathname === '/api/feedback/fb-1/submit' && request.method() === 'POST') {
        submitPayload = body;
        draft = makeFeedback({ ...draft, ...body, status: 'submitted' });
        await route.fulfill(jsonResponse({
          ok: true,
          feedback: draft,
          remote: { ok: true, feedback_id: 'fb-1' },
          memda: { ok: false, skipped: true, reason: 'maintainer_report' },
        }));
        return;
      }

      await route.fulfill(jsonResponse({ ok: false, error: 'unexpected feedback route ' + pathname }, 404));
    });

    await openCTM(page);
    await page.evaluate(() => {
      window._ctmState.activeTab = '';
      window.Feedback.open({ source: 'test', surface: 'global' });
    });

    const modal = page.locator('#feedback-modal.active');
    await expect(modal).toBeVisible();
    await expect(modal.locator('.feedback-review-heading h3')).toHaveText('Quality check');
    await expect(modal.locator('#feedback-review-state')).toHaveText('needs more info');
    await expect(modal).toContainText('Add a bit more context in the description so this is easier to act on.');
    await expect(modal).toContainText('Helpful details to include');
    await expect(modal).toContainText('What happened, and what were you trying to do?');
    await expect(modal.locator('#feedback-chat-input')).toHaveCount(0);
    await expect(modal.locator('#feedback-clarify-btn')).toHaveCount(0);
    await expect(modal).not.toContainText('Send detail');
    await expect(modal).not.toContainText('Reply to review');

    const footerPositions = await page.evaluate(() => {
      const save = document.querySelector('#feedback-submit-btn').getBoundingClientRect();
      const note = document.querySelector('#feedback-submit-note').getBoundingClientRect();
      return {
        saveTop: save.top,
        noteTop: note.top,
        noteLeft: note.left,
        saveRight: save.right,
      };
    });
    expect(Math.abs(footerPositions.saveTop - footerPositions.noteTop)).toBeLessThan(24);
    expect(footerPositions.noteLeft).toBeGreaterThan(footerPositions.saveRight);

    await modal.locator('#feedback-editor').click();
    await page.keyboard.type('\nIt happens after clicking Send. I expected the modal to close, but nothing changed.');
    await modal.locator('#feedback-submit-btn').click();
    await expect.poll(() => submitPayload).not.toBeNull();
    expect(submitPayload.description_text).toContain('I expected the modal to close');
    expect(submitPayload.send_to_remote).toBe(true);
    expect(submitPayload.send_to_memda).toBe(false);
  });
});
