(function initMobileFileLinkRouter(root, factory) {
  root.CTMMobileFileLinks = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildMobileFileLinkRouter(root) {
  'use strict';

  function bind(anchor, context, openMobileDocumentReference) {
    if (!anchor || anchor.dataset.ctmMobileDocBound === '1') return;
    anchor.dataset.ctmMobileDocBound = '1';
    anchor.addEventListener('click', (event) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey
        || event.shiftKey || event.altKey || anchor.target === '_blank') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const rawPath = anchor.dataset.ctmDocPath || anchor.textContent || '';
      const rawLine = Number(anchor.dataset.ctmDocLine || 1) || 1;
      const rawCol = Number(anchor.dataset.ctmDocCol || 0) || null;
      const rawFragment = anchor.dataset.ctmDocFragment || '';
      const rawReference = rawPath + ':' + rawLine
        + (rawCol ? ':' + rawCol : '') + (rawFragment ? '#' + rawFragment : '');
      const refCtx = {
        line: rawLine,
        col: rawCol,
        fragment: rawFragment,
        cwd: anchor.dataset.ctmDocCwd || context.cwd || '',
        sessionId: anchor.dataset.ctmDocSessionId || context.sessionId || '',
        // The box that owns this reference — '' is this hub, exactly as on desktop.
        machine: anchor.dataset.ctmDocMachine || context.machine || '',
      };
      const fileContextMenu = root.FileContextMenu;
      if (fileContextMenu && typeof fileContextMenu.classifyFile === 'function'
        && fileContextMenu.classifyFile(rawPath) !== 'doc') {
        if (root.CTMDocLinks && typeof root.CTMDocLinks.openReference === 'function') {
          root.CTMDocLinks.openReference(rawReference, refCtx);
          return;
        }
      }
      Promise.resolve(openMobileDocumentReference(rawPath, refCtx)).catch((error) => {
        console.warn('[mobile] opening a document reference failed:', error && error.message ? error.message : error);
      });
    }, { capture: true });
  }

  return { bind };
});
