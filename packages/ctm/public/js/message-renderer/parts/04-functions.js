// @split-browser-generated v2 wrapper
(function (C) {
'use strict';
const S = C.S, P = C.parts;
/* @split-statement s0246 */

  // Append the message body and (if needed) a Show-more button to the host.
  // The body uses the same 1500-char / 30-line threshold as Review so the
  // two views feel identical for long messages — closes the 3000-char hard
  // truncate gap that Conversation previously had.
  function _appendTextWithExpand(host, text, message, opts) {
    opts = opts || {};
    const displayText = P.browserPart1._messageTextForDisplay(text);
    const attachmentMessage = Object.assign({}, message || {}, { text: text || '' });
    const attachmentHtml = S.MR.renderImageAttachmentsHtml(attachmentMessage);
    const needsCollapse = displayText.length > 1500 || displayText.split('\n').length > 30;
    // formatMsgText already runs DOMPurify; we re-sanitize at the assignment
    // site to match Review's defense-in-depth pattern. No untrusted HTML
    // ever reaches innerHTML without sanitization.
    const rendered = displayText ? S.MR.formatMsgText(displayText) : (opts.emptyHtml || '');
    const safe = (typeof DOMPurify !== 'undefined')
      ? DOMPurify.sanitize(rendered)
      : rendered;
    const body = document.createElement('div');
    body.className = 'msg-text' + (needsCollapse ? ' collapsed' : '');
    body.innerHTML = safe;
    if (!P.browserPart1._hasMeaningfulMarkdownContent(body) && !attachmentHtml) return false;
    host.appendChild(body);
    if (attachmentHtml) {
      const template = document.createElement('template');
      template.innerHTML = (typeof DOMPurify !== 'undefined')
        ? DOMPurify.sanitize(attachmentHtml, { ADD_ATTR: S._IMAGE_ATTACHMENT_SAFE_ATTRS })
        : attachmentHtml;
      while (template.content.firstChild) host.appendChild(template.content.firstChild);
      if (typeof queueMicrotask === 'function') {
        queueMicrotask(() => { void S.MR.probeImageAttachments(host); });
      } else {
        setTimeout(() => { void S.MR.probeImageAttachments(host); }, 0);
      }
    }
    if (needsCollapse) {
      // The DOM path stamps the same identity the string path does (init/03.js), so a
      // Conversation card and its Review twin key the disclosure store identically. Guarded: the
      // renderer is loaded before the core modules on the desktop page.
      if (typeof DisclosureState !== 'undefined' && DisclosureState) {
        const disclosureKey = DisclosureState.recordIdentity(attachmentMessage);
        const disclosureAlias = DisclosureState.recordAlias(attachmentMessage, displayText);
        if (disclosureKey) body.setAttribute('data-disclosure-key', disclosureKey);
        if (disclosureAlias) body.setAttribute('data-disclosure-alias', disclosureAlias);
        if (disclosureKey || disclosureAlias) body.setAttribute('data-disclosure-kind', 'msg');
      }
      const btn = document.createElement('button');
      btn.className = 'msg-expand visible';
      btn.textContent = 'Show more';
      // toggleMsgExpand is a global from index.html that flips the
      // `.collapsed` class on its previousElementSibling.
      btn.setAttribute('onclick', 'toggleMsgExpand(this)');
      host.appendChild(btn);
    }
    return true;
  }/* @split-end s0246 */
C.parts.browserPart4 = { _appendTextWithExpand };

})(globalThis.__MessageRendererCore);
