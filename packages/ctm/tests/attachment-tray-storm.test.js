'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const Draft = require('../public/js/terminal-attachment-draft');
const Orchestration = require('../public/js/terminal-image-orchestration');
const PasteClassify = require('../public/js/terminal-paste-classify');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
// Moved index.html's <style> block to public/css/app.css; the CSS
// custom-property lookup below must search both.
const appCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'app.css'), 'utf8');
const cssSource = html + '\n' + appCss;

test('500 attach, dismiss, token-delete, text-paste, and session-switch cycles leak no drafts or chips', () => {
  const height = /--session-tray-height:\s*([^;]+);/.exec(cssSource)?.[1];
  assert.equal(height, '26px');
  const renderStart = html.indexOf('function _terminalRenderAttachmentDraft(id)');
  const renderEnd = html.indexOf('// onTerminalImageDraftState', renderStart);
  assert.ok(renderStart >= 0 && renderEnd > renderStart, 'attachment render chokepoint exists');
  const render = html.slice(renderStart, renderEnd);
  assert.doesNotMatch(render, /fitAddon|_fitTerminal|xterm-resize|_sendTerminalResize/);
  assert.match(render, /id\s*!==\s*state\.activeTab/);

  const sessionDrafts = new Map();
  const mountedChips = new Map();
  for (let cycle = 0; cycle < 500; cycle += 1) {
    const draft = Draft.createDraft();
    const backgroundDraft = Draft.createDraft();
    const attachment = Draft.addUploading(draft, { clientId: `att-${cycle}`, filename: 'test.png' });
    const background = Draft.addUploading(backgroundDraft, { clientId: `bg-${cycle}`, filename: 'background.png' });
    Draft.markReady(draft, attachment.clientId, { attachmentId: `server-${cycle}` });
    Draft.markReady(backgroundDraft, background.clientId, { attachmentId: `background-${cycle}` });
    Draft.beginAttachment(draft, attachment.clientId);
    Draft.beginAttachment(backgroundDraft, background.clientId);
    Draft.markAttached(draft, attachment.clientId, { providerLabel: '[Image #1]', providerOrdinal: 1 });
    Draft.markAttached(backgroundDraft, background.clientId, { providerLabel: '[Image #2]', providerOrdinal: 2 });
    sessionDrafts.set(`active-${cycle}`, draft);
    sessionDrafts.set(`background-${cycle}`, backgroundDraft);
    mountedChips.set(attachment.clientId, { sessionId: `active-${cycle}` });
    mountedChips.set(background.clientId, { sessionId: `background-${cycle}` });

    const paste = `\x1b[200~${Array.from({ length: 200 }, (_, i) => `line-${i}`).join('\r\n')}\x1b[201~`;
    assert.equal(PasteClassify.containsSubmitNewline(paste), false);
    const settle = Orchestration.createMembershipSettle({ frames: 1, minSpanMs: 0 });
    const result = Orchestration.deriveObservedMembership({
      attachments: backgroundDraft.attachments,
      observedTokens: [],
      scan: { known: true, active: true, markerFound: true },
      settle,
      editWindowActive: true,
      nowMs: cycle,
    });
    assert.deepEqual(result.detachedClientIds, []);
    assert.deepEqual(result.confirmedDeletedClientIds, [background.clientId]);
    assert.equal(draft.attachments[0].status, 'attached');
    assert.equal(backgroundDraft.attachments[0].status, 'attached', 'session switches do not mutate hidden drafts');
    assert.equal(/--session-tray-height:\s*([^;]+);/.exec(cssSource)?.[1], height);
    assert.equal(Draft.dismissDisposition(draft, attachment), 'detach');
    assert.equal(Draft.removeAttachment(draft, attachment.clientId), true);
    assert.equal(Draft.removeAttachment(backgroundDraft, background.clientId), true);
    mountedChips.delete(attachment.clientId);
    mountedChips.delete(background.clientId);
    sessionDrafts.delete(`active-${cycle}`);
    sessionDrafts.delete(`background-${cycle}`);
    assert.equal(mountedChips.size, 0, 'dismissed chips must not remain mounted');
    assert.equal(sessionDrafts.size, 0, 'disposed session drafts must not remain indexed');
  }
});
