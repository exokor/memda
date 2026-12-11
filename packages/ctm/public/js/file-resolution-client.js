(function initFileResolutionClient(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CTMFileResolutionClient = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildFileResolutionClient() {
  'use strict';

  function referenceUrl(route, project, filePath, sessionId, machine) {
    let url = route + '?project=' + encodeURIComponent(project) +
      '&path=' + encodeURIComponent(filePath);
    if (sessionId) url += '&sessionId=' + encodeURIComponent(sessionId);
    // (cross-box review): a non-empty machine routes the request to that box. Appended
    // only when set, so the hub-local URL is byte-identical to before.
    if (machine) url += '&machine=' + encodeURIComponent(machine);
    return url;
  }

  function buildHtmlPreviewUrl(project, filePath, sessionId, machine) {
    return referenceUrl('/api/reviews/file-preview', project, filePath, sessionId, machine);
  }

  function buildRawTextUrl(project, filePath, sessionId, machine) {
    return referenceUrl('/api/reviews/file-raw', project, filePath, sessionId, machine);
  }

  function buildFileResolveUrl(project, filePath, sessionId, machine) {
    return referenceUrl('/api/reviews/file-resolve', project, filePath, sessionId, machine);
  }

  function classifyResolveResponse(status, body) {
    const data = body && typeof body === 'object' ? body : {};
    if (status >= 200 && status < 300 && data.resolved) {
      return { kind: 'resolved', resolved: data.resolved, capabilities: data.capabilities || {} };
    }
    const message = data.error || data.message || data.reason || 'File resolution failed';
    if (status === 409) return { kind: 'ambiguous', message, candidates: Array.isArray(data.candidates) ? data.candidates : [] };
    if (status === 403) return { kind: 'denied', message };
    if (status === 404) return { kind: 'not-found', message };
    if (status === 503) return { kind: 'incomplete', message, retryable: data.retryable !== false };
    return { kind: 'error', message };
  }

  // A lone modifier press is not "typing elsewhere" — it must not dismiss the panel.
  const LONE_MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock']);

  function create(opts) {
    const options = opts || {};
    const counts = Object.create(null);
    let last = null;
    // At most one panel is open; opening a new one dismisses the open one first.
    let activeDismiss = null;

    function loadedAssetEpoch() {
      const script = Array.from(document.scripts).find((item) => /\/file-resolution-client\.js(?:\?|$)/.test(item.src || ''));
      if (!script) return '';
      return new URL(script.src, window.location.href).searchParams.get('v') || '';
    }

    function record(outcome, startedAt, resolved) {
      const key = String(outcome || 'error');
      counts[key] = Math.min(1000000, (counts[key] || 0) + 1);
      const now = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
      last = {
        outcome: key,
        latencyMs: Math.max(0, Math.round(now - startedAt)),
        matchKind: resolved && resolved.matchKind || '',
        assetEpoch: loadedAssetEpoch(),
      };
      window.dispatchEvent(new CustomEvent('ctm:file-link-outcome', { detail: last }));
    }

    function diagnostics() {
      return {
        counts: Object.assign({}, counts),
        last: last ? Object.assign({}, last) : null,
      };
    }

    function dialogFor(outcome) {
      return new Promise((resolve) => {
        // One panel at a time. Dismiss the open one (exactly a Close) before building.
        if (activeDismiss) activeDismiss();
        const dialog = document.createElement('dialog');
        dialog.className = 'ctm-file-menu ctm-file-resolution-dialog';
        // A non-modal dialog sits at its static position, and the phone shell does not load
        // reviews.css, so the top-left placement the user already sees is set inline.
        dialog.style.cssText = 'position:fixed;top:12px;left:12px;right:auto;bottom:auto;margin:0;'
          + 'z-index:100050;max-width:min(420px, calc(100vw - 24px))';
        const heading = document.createElement('strong');
        heading.textContent = outcome.kind === 'ambiguous' ? 'Choose the file'
          : outcome.kind === 'incomplete' ? 'File search incomplete' : 'Link details';
        dialog.appendChild(heading);
        const message = document.createElement('p');
        message.textContent = outcome.message || 'File resolution failed';
        dialog.appendChild(message);

        let done = false;
        // Finish runs once; it removes both document listeners, clears activeDismiss if it
        // is its own, closes and removes the dialog, then resolves.
        const finish = (value) => {
          if (done) return;
          done = true;
          document.removeEventListener('pointerdown', onPointerDown, true);
          document.removeEventListener('keydown', onKeyDown, true);
          if (activeDismiss === dismiss) activeDismiss = null;
          if (dialog.open && typeof dialog.close === 'function') dialog.close();
          dialog.remove();
          resolve(value);
        };
        const dismiss = () => finish(null);
        // A press outside is a Close and is never swallowed — the press still reaches target.
        function onPointerDown(event) {
          if (!dialog.contains(event.target)) finish(null);
        }
        // Escape closes and is consumed; any other non-modifier key outside is a Close
        // that is not consumed, so the keystroke still lands where the user was typing.
        function onKeyDown(event) {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            finish(null);
            return;
          }
          if (event.isComposing) return;
          if (LONE_MODIFIER_KEYS.has(event.key)) return;
          if (!dialog.contains(event.target)) finish(null);
        }
        if (outcome.kind === 'ambiguous') {
          for (const candidate of (outcome.candidates || []).slice(0, 20)) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'ctm-file-menu-item';
            const name = candidate.relativePath || candidate.path || 'Candidate';
            const candidateRoot = candidate.projectRoot || candidate.root || '';
            button.textContent = candidateRoot ? name + ' — ' + candidateRoot : name;
            button.addEventListener('click', () => finish({ candidate }));
            dialog.appendChild(button);
          }
        }
        if (outcome.kind === 'incomplete' && outcome.retryable) {
          const retry = document.createElement('button');
          retry.type = 'button';
          retry.className = 'ctm-file-menu-item primary';
          retry.textContent = 'Retry';
          retry.addEventListener('click', () => finish({ retry: true }));
          dialog.appendChild(retry);
        }
        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'ctm-file-menu-item';
        close.textContent = 'Close';
        close.addEventListener('click', () => finish(null));
        dialog.appendChild(close);
        dialog.addEventListener('cancel', (event) => { event.preventDefault(); finish(null); });
        document.body.appendChild(dialog);
        // Non-modal — the page stays interactive. Record who had focus, then give it back.
        const prev = document.activeElement;
        if (typeof dialog.show === 'function') dialog.show();
        else dialog.setAttribute('open', '');
        if (dialog.contains(document.activeElement)) {
          const inside = document.activeElement;
          if (prev && typeof Element !== 'undefined' && prev instanceof Element
            && prev !== document.body && prev.isConnected) {
            prev.focus({ preventScroll: true });
          } else if (inside && typeof inside.blur === 'function') {
            inside.blur();
          }
        }
        activeDismiss = dismiss;
        document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('keydown', onKeyDown, true);
      });
    }

    async function resolveCanonical(filePath, context) {
      const project = String(context && context.cwd || '');
      if (!project) {
        throw Object.assign(new Error('Cannot resolve this file because its session folder is unavailable'), { kind: 'missing-context' });
      }
      for (let attempt = 0; attempt < 3; attempt++) {
        const startedAt = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
        let response;
        try {
          response = await fetch(buildFileResolveUrl(project, filePath, context && context.sessionId, context && context.machine), {
            headers: { 'Authorization': 'Bearer ' + (typeof options.token === 'function' ? options.token() : '') },
          });
        } catch (error) {
          record('network-error', startedAt);
          throw Object.assign(new Error('The file resolver is unavailable'), { kind: 'error', cause: error });
        }
        let body = {};
        try { body = await response.json(); } catch (error) {
          record('error', startedAt);
          throw Object.assign(new Error('The file resolver returned an unreadable response'), { kind: 'error', cause: error });
        }
        const outcome = classifyResolveResponse(response.status, body);
        record(outcome.kind, startedAt, outcome.resolved);
        if (outcome.kind === 'resolved') return outcome;
        if (outcome.kind === 'ambiguous') {
          const choice = await dialogFor(outcome);
          if (choice && choice.candidate) {
            return { kind: 'resolved', resolved: choice.candidate, capabilities: body.capabilities || {} };
          }
          throw Object.assign(new Error('File selection canceled'), { kind: 'canceled' });
        }
        if (outcome.kind === 'incomplete' && outcome.retryable && attempt < 2) {
          const choice = await dialogFor(outcome);
          if (choice && choice.retry) continue;
          throw Object.assign(new Error('Retry canceled'), { kind: 'canceled' });
        }
        throw Object.assign(new Error(outcome.message), outcome);
      }
      throw Object.assign(new Error('File resolution retry limit reached'), { kind: 'incomplete' });
    }

    function reportFailure(error) {
      const kind = error && error.kind;
      if (kind === 'canceled') return;
      const prefix = kind === 'ambiguous' ? 'Choose a file before opening'
        : kind === 'incomplete' ? 'File search is incomplete; try again'
          : kind === 'denied' ? 'CTM cannot access this file'
            : kind === 'not-found' ? 'File not found' : 'Could not open file';
      const message = prefix + (error && error.message ? ': ' + error.message : '');
      if (typeof options.toast === 'function') {
        options.toast(message, 'error', 'file-resolution-' + (kind || 'error'));
      }
      dialogFor({ kind: kind || 'error', message: error && error.message || prefix });
    }

    return { resolveCanonical, reportFailure, diagnostics };
  }

  return {
    buildHtmlPreviewUrl,
    buildRawTextUrl,
    buildFileResolveUrl,
    classifyResolveResponse,
    create,
  };
});
