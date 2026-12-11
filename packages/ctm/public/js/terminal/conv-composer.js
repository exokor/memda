'use strict';

// The Conv view composer.
//
// This module is the conv-only composer LIFTED OUT of public/js/terminal/conv-only-session.js
// (`_convOnlySubmit`, `_convOnlyAfterSubmit`, the image attach/upload helpers and
// `_ensureConvOnlyComposer`'s body), so there is ONE desktop composer implementation for conv-only
// (dsh), Claude and Codex instead of two. conv-only-session.js keeps only its own mount condition and
// session shape, and calls CTMConvComposer.ensure(id, container, {...}) — its behaviour is unchanged
// apart from the press lock and the client-message id it now gets for free.
//
// One id per press, lock until settled. On Send/Enter, a press while the composer is pending is
// ignored. Otherwise one `clientMessageId = 'conv_' + crypto.randomUUID()` is minted OUTSIDE the await
// (a retransmit of the same record reuses it — public/js/prompt-submission-client.js), `pending` is set,
// the primary button is disabled, the input is cleared, and `window.submitPrompt` is awaited. A refusal
// (`record.ok === false` or `status === 'failed'`) or a throw restores the exact text and keeps the
// images attached for a retry. `pending` is cleared in `finally`.
//
// One send call: `window.submitPrompt(sessionId, wireText, { source, attachments, clientMessageId })`.
// No new WS frame, no new route, no /api/remote/messages client.
//
// Loaded by public/index.html BEFORE conv-only-session.js, which is its only caller today ( adds the
// Claude/Codex mount and the `sync`/`setVisible` call sites).

(function attachConvComposer(root) {
  'use strict';

  const DEFAULT_CLASS_NAME = 'conv-composer';

  // Attach is a CAPABILITY, not a preference — the same sentence the phone shows for the
  // same verdict (public/m/app.js MOBILE_IMAGE_ATTACH_UNAVAILABLE; tests/mobile-attachment-uploader-contract.test.js
  // asserts the two are the same string).
  const CONV_ONLY_ATTACH_DISABLED_TITLE =
    'Images are unavailable: this DeepSeek Harness agent did not advertise image prompt support.';
  const CONV_ONLY_ATTACH_TITLE = 'Attach images';

  // The two one-line block reasons Send shows while a chip is not ready. Phone
  // parity — the phone's own composer blocks on the same states (public/m/app.js:12708).
  const UPLOADING_SENTENCE = 'Wait for the image to finish uploading.';
  const FAILED_IMAGE_SENTENCE = 'Remove or retry the failed image.';
  // The transient refusal line's lifetime.
  const ATTACH_NOTICE_MS = 4000;

  // The send-side vocabulary — the composer-image token grammar, the durable row ref and the ONE
  // submission-outcome classifier — lives in conv-composer-send.js (a page global, required under Node).
  const convSend = (typeof window !== 'undefined' && window.CtmConvComposerSend)
    || (typeof CtmConvComposerSend !== 'undefined' ? CtmConvComposerSend : null)
    || (typeof require === 'function' ? (function () {
      // expected: only reachable under Node; a missing module degrades to no vocab, never a throw.
      try { return require('./conv-composer-send.js'); } catch (error) { return null; }
    })() : null);

  const { CtmTokens, rowRef, ENDED_SENTENCE, classifySubmitOutcome, createDraftStore } = convSend;

  // ---------------------------------------------------------------------------------------------
  // (function-size ratchet): the queued-row UI and the read accessors it needs live in ONE
  // factory that closes over `state` and the module globals. Pure move — the five names below are the
  // surface the rest of the module calls.
  // ---------------------------------------------------------------------------------------------
  const {
    waitReasonLine, outboxFor, outboxAtCap, sessionEnded, renderOutboxRows,
  } = createOutboxRowUi();

  function createOutboxRowUi() {
    // One line of why a row is not out yet. Codes that reach here come from the server's own
    // relay vocabulary (lib/relay-submit-outcome.js RELAY_SUBMIT_MESSAGES) and from the transport.
    const WAIT_REASON_COPY = {
      transport_unavailable: 'Will send when the connection is back.',
      private_state_paused: 'Will send when the connection is back.',
      machine_unreachable: "Will send when the session's machine is reachable.",
      machine_restarting: "Will send when the session's machine is back.",
      relay_no_link: "Will send when the session's machine is reachable.",
      relay_link_closed: 'Will send when the connection to the machine is back.',
      relay_link_closed_unsent: 'Will send when the connection to the machine is back.',
      relay_link_closed_inflight: 'Will send when the connection to the machine is back.',
      relay_queue_full: "The session's machine is busy; this will send when it catches up.",
      relay_send_failed: 'Will send when the session can take it.',
      relay_route_expired: 'Will send when the session can take it.',
      relay_refused: "The session's machine refused it; will send when it can take it.",
      session_busy: 'Will send when the current turn ends.',
      session_input_in_flight: 'Will send when the current reply is delivered.',
      lead_model_switching: 'Will send when the model switch finishes.',
      restore_deferred: 'Will send when the session is revived.',
      provider_not_ready: 'Will send when the agent is ready.',
      session_resume_not_ready: 'Will send when the session finishes resuming.',
      command_deferred_until_idle: 'Will send when the session is idle.',
      dsh_turn_in_flight: 'Will send when the current turn ends.',
    };
    // The confirm loop's own card text, when it owns this row. prompt-outbox-confirm.js
    // `lineFor(row)` returns the one honest sentence for a sent prompt the hub is still confirming; a
    // row it does not own returns { text: '', action: null }.
    function confirmFor() {
      const candidate = typeof window !== 'undefined' ? window.CTMPromptOutboxConfirm : null;
      return candidate && typeof candidate.lineFor === 'function' ? candidate : null;
    }
    function lineForOutboxRow(row) {
      const confirm = confirmFor();
      if (!confirm) return { text: '', action: null };
      // expected: a confirm-loop fault falls back to the outbox's own wait copy
      try { return confirm.lineFor(row) || { text: '', action: null }; } catch (_) { return { text: '', action: null }; }
    }

    function waitReasonLine(row) {
      if (!row) return '';
      // An `unconfirmed` row is the CONFIRM loop's to explain (its text is lineFor(row).text,
      // preferred in buildOutboxRow below). "Will send…" would be a lie — the prompt has left the
      // outbox and may well be delivered; only the card, which speaks for this state, is honest.
      if (row.state === 'unconfirmed') return '';
      if (row.state === 'failed') {
        return row.stateReason === 'session_not_live' ? ENDED_SENTENCE
          : 'Not sent — ' + String(row.stateReason || 'the send was refused') + '.';
      }
      return WAIT_REASON_COPY[row.waitReason] || 'Will send when the session can take it.';
    }

    function outboxFor() {
      const candidate = typeof window !== 'undefined' ? window.CTMPromptOutbox : null;
      return candidate && typeof candidate.append === 'function' ? candidate : null;
    }
    function outboxPresentationFor(stateName) {
      const factory = typeof CTMPromptOutboxFactory !== 'undefined' ? CTMPromptOutboxFactory
        : (typeof window !== 'undefined' ? window.CTMPromptOutboxFactory : null);
      const map = factory && factory.OUTBOX_PRESENTATION;
      return (map && map[stateName]) || null;
    }
    function outboxRowsFor(sessionId) {
      const outbox = outboxFor();
      if (!outbox || typeof outbox.list !== 'function') return [];
      return outbox.list(sessionId).filter((row) => row.state !== 'acked' && row.state !== 'acked-pending-echo');
    }
    function outboxAtCap(sessionId) {
      const outbox = outboxFor();
      const factory = typeof CTMPromptOutboxFactory !== 'undefined' ? CTMPromptOutboxFactory
        : (typeof window !== 'undefined' ? window.CTMPromptOutboxFactory : null);
      const cap = (factory && factory.DEFAULTS && Number(factory.DEFAULTS.maxEntriesPerSession)) || 20;
      if (!outbox || typeof outbox.list !== 'function') return false;
      const rows = outbox.list(sessionId);
      if (rows.length < cap) return false;
      return !rows.some((row) => row.state === 'acked' || row.state === 'acked-pending-echo');
    }
    // The one impossible send — a session the client already knows is ended. The fold is the one
    // public/js/core/session-selectors.js `getSessionStatus` uses for its `exited` class, minus the
    // status row (which only ever REPORTS a verdict the meta already carries). A session with no
    // verdict is NOT dead: only a literal `exited` counts.
    function sessionEnded(sessionId) {
      const session = state.sessions.get(sessionId);
      if (!session) return false;
      if (session._exited === true) return true;
      const meta = session.meta || {};
      return meta.liveStatus === 'exited' || meta.status === 'exited';
    }

    // ---------------------------------------------------------------------------------------------
    // The queued prompt rows at the bottom of the Conv transcript. Styled inline, the
    // same one-node-per-row shape public/js/terminal/box-composer.js uses (no stylesheet growth).
    //
    // The queued row reads as the OWNER'S OWN TURN in the transcript (the phone's
    // `appendQueuedUserMessage`, public/m/app.js:6263, appends it as a `role: 'user'` event), with a
    // "Queued" chip shaped like the transcript's `.prompt-turn-badge` — NOT as an error. Every token
    // below is one public/css/app.css defines in BOTH themes (`:root` dark and `html[data-theme=light]`),
    // and there is deliberately no dark-only hex fallback: an undefined token used to fall back to a
    // dark colour and paint a dark row in the light theme.
    // ---------------------------------------------------------------------------------------------
    const ROW_CSS = 'flex:0 0 auto;border:1px solid var(--border);border-left:3px solid var(--accent);'
      + 'border-radius:6px;background:var(--conversation-prompt-bg);padding:8px 10px;margin:0 0 6px;'
      + 'font-size:13px;color:var(--fg)';
    const ROW_HEAD_CSS = 'display:flex;align-items:center;gap:8px;margin-bottom:4px';
    const ROW_WHO_CSS = 'font-size:12px;font-weight:600;color:var(--fg-muted)';
    const ROW_BADGE_CSS = 'display:inline-flex;align-items:center;padding:1px 7px;border-radius:999px;'
      + 'border:1px solid var(--conversation-chip-border);background:var(--conversation-chip-bg);'
      + 'color:var(--conversation-chip-fg);font-size:10.5px';
    const ROW_TEXT_CSS = 'white-space:pre-wrap;word-break:break-word;color:var(--fg)';
    const ROW_REASON_CSS = 'font-size:11px;color:var(--fg-dim);margin-top:4px';
    const ROW_ACTIONS_CSS = 'display:flex;gap:8px;margin-top:6px';
    const ROW_BUTTON_CSS = 'font-size:12px;padding:3px 8px;border-radius:4px;border:1px solid var(--border);'
      + 'background:var(--bg-lighter);color:var(--fg);cursor:pointer';

    function _rowButton(label, className, onClick) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = className;
      button.textContent = label;
      button.style.cssText = ROW_BUTTON_CSS;
      button.addEventListener('click', onClick);
      return button;
    }

    function buildOutboxRow(entry, row) {
      const el = document.createElement('div');
      el.className = 'conv-outbox-row';
      el.dataset.clientMessageId = row.clientMessageId;
      el.dataset.state = row.state;
      el.style.cssText = ROW_CSS;
      const head = document.createElement('div');
      head.className = 'conv-outbox-row-head';
      head.style.cssText = ROW_HEAD_CSS;
      const who = document.createElement('span');
      who.className = 'conv-outbox-row-who';
      who.style.cssText = ROW_WHO_CSS;
      who.textContent = 'You';
      const badge = document.createElement('span');
      badge.className = 'conv-outbox-row-badge';
      badge.style.cssText = ROW_BADGE_CSS;
      const presentation = outboxPresentationFor(row.state);
      badge.textContent = (presentation && presentation.badge) || row.state;
      head.appendChild(who);
      head.appendChild(badge);
      const body = document.createElement('div');
      body.className = 'conv-outbox-row-text';
      body.style.cssText = ROW_TEXT_CSS;
      body.textContent = String(row.text || '');
      const reason = document.createElement('div');
      reason.className = 'conv-outbox-row-reason';
      reason.style.cssText = ROW_REASON_CSS;
      // Prefer the confirm loop's own card text; fall back to the outbox's wait copy only when the
      // confirm loop does not own the row ('' for `unconfirmed`, so a confirm-less page shows no lie).
      const line = lineForOutboxRow(row);
      reason.textContent = line.text || waitReasonLine(row);
      const actions = document.createElement('div');
      actions.className = 'conv-outbox-row-actions';
      actions.style.cssText = ROW_ACTIONS_CSS;
      if (row.state === 'waiting') {
        actions.appendChild(_rowButton('Send now', 'conv-outbox-send-now', () => {
          scheduleRedrain();
          void drainSession(entry.sessionId).then(() => renderOutboxRows(entry));
        }));
      }
      if (line.action === 'send_again') {
        actions.appendChild(_rowButton('Send again', 'conv-outbox-send-again', () => sendAgainOutboxRow(entry, row)));
      }
      // An `unconfirmed` row shows Dismiss, never Cancel — Cancel restores the text and a follow-up
      // Send then mints a NEW id, which is exactly how a delivered prompt is sent twice. Dismiss drops
      // the row and leaves the composer untouched.
      actions.appendChild(row.state === 'unconfirmed'
        ? _rowButton('Dismiss', 'conv-outbox-dismiss', () => dismissOutboxRow(entry, row))
        : _rowButton('Cancel', 'conv-outbox-cancel', () => cancelOutboxRow(entry, row)));
      el.appendChild(head);
      el.appendChild(body);
      el.appendChild(reason);
      el.appendChild(actions);
      return el;
    }

    function cancelOutboxRow(entry, row) {
      const outbox = outboxFor();
      if (!outbox || typeof outbox.cancel !== 'function') return;
      const removed = outbox.cancel(entry.sessionId, row.clientMessageId);
      if (removed && entry.composer && !String(entry.composer.input.value || '')) {
        entry.composer.input.value = String(removed.text || '');
        if (entry.options.persistDraft) writeDraft(entry.sessionId, entry.composer.input.value);
      }
      renderOutboxRows(entry);
    }

    // Dismiss drops an `unconfirmed` row and deliberately does NOT restore the text — the prompt has
    // already left, so putting it back in the composer invites a new-id double-send.
    function dismissOutboxRow(entry, row) {
      const outbox = outboxFor();
      if (!outbox || typeof outbox.dismiss !== 'function') return;
      outbox.dismiss(entry.sessionId, row.clientMessageId);
      renderOutboxRows(entry);
    }

    // "Send again" delegates to the confirm loop's own resend rule (same id on absent_final, a new id
    // on owner_failed); the loop re-renders through the outbox change stream.
    function sendAgainOutboxRow(entry, row) {
      const confirm = confirmFor();
      if (!confirm || typeof confirm.sendAgain !== 'function') return;
      void Promise.resolve(confirm.sendAgain(entry.sessionId, row.clientMessageId))
        .then(() => renderOutboxRows(entry), () => renderOutboxRows(entry));
    }

    // Creates/removes the rows host lazily, so a session with no queued prompt keeps the exact DOM
    // Pinned (composer as the container's only child).
    function renderOutboxRows(entry) {
      if (!entry || !entry.composer) return;
      const rows = outboxRowsFor(entry.sessionId);
      const container = entry.composer.parentNode;
      let host = entry.rowsHost || null;
      // -2: the row's OWN reason line is the one place a queued prompt explains itself. The composer's
      // outcome line is the error line and is reserved for ended, the cap, storage-unavailable
      // and a non-retryable failure — a `waiting` prompt must never also land there.
      if (!rows.length) {
        if (host && typeof host.remove === 'function') host.remove();
        entry.rowsHost = null;
        return;
      }
      if (!host) {
        host = document.createElement('div');
        host.className = 'conv-outbox-rows';
        entry.rowsHost = host;
      }
      host.textContent = '';
      rows.forEach((row) => host.appendChild(buildOutboxRow(entry, row)));
      if (container && typeof container.insertBefore === 'function' && host.parentNode !== container) {
        container.insertBefore(host, entry.composer);
      } else if (container && host.nextSibling !== entry.composer && typeof container.insertBefore === 'function') {
        container.insertBefore(host, entry.composer);
      }
    }

    return {
      waitReasonLine: waitReasonLine, outboxFor: outboxFor, outboxAtCap: outboxAtCap,
      sessionEnded: sessionEnded, renderOutboxRows: renderOutboxRows,
    };
  }

  // The outbox cap (`maxEntriesPerSession`, 20). At the cap with nothing DELIVERED left to evict
  // a new Send refuses with one line and keeps the text — an undelivered row is never silently dropped.
  const OUTBOX_FULL_SENTENCE = 'Too many prompts are already queued for this session. Nothing was sent — your text is kept.';

  // sessionId → { className, composer, options, pending } — the mounted composer per session.
  const entries = new Map();

  // ---------------------------------------------------------------------------------------------
  // Capabilities + image attach/upload + submit-path helpers (function-size ratchet). conv-only-session.js
  // owns the capability resolution (`_sessionClientCapsFor`); this factory only consumes it, uploads through
  // the SAME shared client modules, and mints the one clientMessageId per press. Pure move — the names below
  // are the surface the rest of the module calls.
  // ---------------------------------------------------------------------------------------------
  const composerHelpers = createComposerHelpers();
  const {
    _convOnlyImages, _convOnlyCaps, _convOnlyAttachAllowed, _convOnlyAttachImages,
    _convOnlyAttachButton, _convOnlyRunning, _convOnlyAfterSubmit,
    _convOnlyRecordImageRefs, _convOnlyRowAttachments, _convOnlyUpdateAttachTitle,
    _convOnlyRevokePreview, _convOnlyNewLocalId,
    newClientMessageId, setPrimaryPending, restoreForRetry, renderShelf,
  } = composerHelpers;

  // The per-session inline-token state and the hooks the mount wires into the primitive: label
  // allocation, the atomic delete, reconcile/rebind and the draft round trip. It reads the bound-item
  // map and the shelf renderer out of `createComposerHelpers`, so both live in one factory each.
  const inlineGlue = createInlineGlue({
    images: _convOnlyImages,
    renderShelf: renderShelf,
    updateAttachTitle: _convOnlyUpdateAttachTitle,
    revokePreview: _convOnlyRevokePreview,
    newLocalId: _convOnlyNewLocalId,
  });

  function createComposerHelpers() {
    // id → the images uploaded for that session's NEXT prompt. Cleared once the prompt is accepted, so a
    // refused prompt keeps them for a retry.
    const _convOnlyImages = new Map();

    // ---------------------------------------------------------------------------------------------
    // Capabilities. conv-only-session.js owns the resolution (`_sessionClientCapsFor`), because the
    // session SHAPE is gated on it (public/index.html's `_sessionCliUnavailable`); this module only
    // consumes it, so the static capability table never has a second copy.
    // ---------------------------------------------------------------------------------------------
    function sessionClientCapsFor(id) {
      if (typeof _sessionClientCapsFor === 'function') {
        // expected: a session whose capability row cannot be built has no input capabilities, which is
        // the same verdict as an unknown session — the composer still mounts, only Attach hides.
        try { return _sessionClientCapsFor(id) || null; } catch (error) { return null; }
      }
      return null;
    }

    function _convOnlyCaps(id) {
      const caps = sessionClientCapsFor(id);
      return (caps && caps.input) || {};
    }

    // Phone parity (public/m/app.js:7803). Allowed unless the resolved caps say
    // `input.attachments === false`; a session with NO caps row at all (a plain shell) is refused. This is
    // deliberately NOT `=== true`: a mirror session whose caps row merely lacks the key is no longer
    // silently blocked.
    function _convOnlyAttachAllowed(id) {
      const caps = sessionClientCapsFor(id);
      if (!caps) return false;
      const input = caps.input || {};
      return input.attachments !== false;
    }

    // ---------------------------------------------------------------------------------------------
    // Image attach/upload (moved verbatim from conv-only-session.js).
    // ---------------------------------------------------------------------------------------------
    function _convOnlyImageExtension(type) {
      const t = String(type || '').toLowerCase();
      if (t === 'image/jpeg' || t === 'image/jpg') return '.jpg';
      if (t === 'image/webp') return '.webp';
      if (t === 'image/gif') return '.gif';
      return '.png';
    }

    // The desktop terminal composer's own upload, through the SAME two shared client modules it uses
    // (public/index.html `_terminalUploadPastedImage`): window.CTMImage.normalizeForProvider, then
    // window.CTMUploader against CTM's one upload store with the terminal path's `defer_row=1` row.
    // Neither the normalizer nor the uploader is re-implemented here, and the ref list this returns is
    // the shape lib/session-image-refs.js already resolves (`filename` is the served basename).
    async function _convOnlyUploadImage(file, ordinal) {
      const source = 'conv-image-' + Date.now() + '-' + ordinal + _convOnlyImageExtension(file && file.type);
      const normalized = window.CTMImage && typeof window.CTMImage.normalizeForProvider === 'function'
        ? await window.CTMImage.normalizeForProvider(file, { filename: source, useWorker: window.CTM_IMAGE_WORKER_NORMALIZE === true })
        : { blob: file, filename: source, mimeType: (file && file.type) || 'image/png' };
      const filename = normalized.filename || source;
      const data = await window.CTMUploader.upload({
        url: '/api/images/upload?prompt_id=0&defer_row=1&source=terminal-path&filename=' +
          encodeURIComponent(filename) + '&token=' + encodeURIComponent(state.token || ''),
        method: 'POST',
        headers: { 'Content-Type': normalized.mimeType || (file && file.type) || 'image/png' },
        body: normalized.blob || file,
      });
      if (!data || !data.filename) throw new Error((data && data.error) || 'Image upload failed');
      return {
        id: data.id || null,
        filename: data.filename,
        path: data.path || '',
        url: '/api/images/file/' + encodeURIComponent(data.filename),
        mimeType: normalized.mimeType || (file && file.type) || 'image/png',
        kind: 'image',
        status: 'ready',
      };
    }

    // The manifest the desktop composer writes when a prompt with images is accepted: the SAME route and
    // the same body (`_terminalRecordSessionImageRefs`, index.html). The join in lib/session-image-refs.js
    // matches a manifest to the user row that names its `[Image #N]` token within five minutes.
    async function _convOnlyRecordImageRefs(id, images, promptText) {
      const response = await fetch('/api/sessions/' + encodeURIComponent(id) + '/image-refs?token=' + encodeURIComponent(state.token || ''), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        keepalive: true,
        body: JSON.stringify({
          sessionId: id,
          submissionId: '',
          submittedAt: Date.now(),
          promptText: String(promptText || '').slice(0, 4096),
          images: images.map((att) => ({
            id: att.id || null, attachmentId: att.attachmentId || null, revision: null,
            label: att.label || '', filename: att.filename || '', path: att.path || '', url: att.url || '',
            confirmation: 'confirmed',
          })),
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.ok === false) throw new Error(data.error || 'Could not record session image references');
      return data;
    }

    // The composer's own Attach button — never the first `.subtle` button, which is the menu notice's
    // "Open Term" once that notice is shown.
    function _convOnlyAttachButton(composer) {
      if (!composer) return null;
      return composer.attachButton || composer.querySelector('.agent-ui-composer-attach');
    }

    function _convOnlyUpdateAttachTitle(id, composer) {
      const attach = _convOnlyAttachButton(composer);
      if (!attach) return;
      const count = (_convOnlyImages.get(id) || []).length;
      attach.title = count ? CONV_ONLY_ATTACH_TITLE + ' (' + count + ' attached)' : CONV_ONLY_ATTACH_TITLE;
      attach.setAttribute('aria-label', attach.title);
      // A touch device shows no tooltip, so the count is also visible on the button itself.
      attach.textContent = count ? 'Attach (' + count + ')' : 'Attach';
    }

    // ---------------------------------------------------------------------------------------------
    // The visible shelf. Each image is a chip — a thumbnail (the local object
    // URL while it uploads, the SERVED file once ready), a status, a failed reason with Retry, and a
    // remove ×. Nothing here reaches the network; the upload path above is unchanged.
    // ---------------------------------------------------------------------------------------------
    function _convOnlyNewLocalId() {
      if (typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function') return 'img_' + crypto.randomUUID();
      return 'img_' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
    }

    function _convOnlyPreviewUrl(file) {
      if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return '';
      // expected: a file the platform cannot turn into an object URL simply has no local thumbnail.
      try { return URL.createObjectURL(file); } catch (error) { return ''; }
    }

    // The object URL is revoked when the chip leaves (remove) or once the prompt is accepted (send).
    function _convOnlyRevokePreview(item) {
      if (!item) return;
      if (item.previewUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        // expected: revoking an already-released URL is a no-op, never a composer error.
        try { URL.revokeObjectURL(item.previewUrl); } catch (error) { /* expected: already revoked */ }
      }
      item.previewUrl = '';
    }

    function _convOnlyChipButton(label, className, ariaLabel, onClick) {
      const node = document.createElement('button');
      node.type = 'button';
      node.className = className;
      node.textContent = label;
      node.setAttribute('aria-label', ariaLabel);
      node.addEventListener('click', onClick);
      return node;
    }

    function _convOnlyBuildChip(id, composer, item) {
      const chip = document.createElement('div');
      chip.className = 'conv-composer-chip';
      chip.dataset.localId = item.localId || '';
      chip.dataset.status = item.status || 'uploading';
      chip.setAttribute('role', 'listitem');
      const number = inlineGlue.ordinalOf(item.label);
      const stateWord = item.status === 'uploading' ? 'uploading' : (item.status === 'ready' ? 'ready' : 'failed');
      chip.setAttribute('aria-label', 'Image #' + number + ', ' + stateWord);
      const thumb = document.createElement('img');
      thumb.className = 'conv-composer-chip-thumb';
      thumb.alt = '';
      thumb.src = (item.status === 'ready' && item.url) ? item.url : (item.previewUrl || item.url || '');
      chip.appendChild(thumb);
      const caption = document.createElement('span');
      caption.className = 'conv-composer-chip-label';
      caption.textContent = String(item.label || '');
      chip.appendChild(caption);
      const status = document.createElement('span');
      status.className = 'conv-composer-chip-status';
      status.textContent = item.status === 'uploading' ? 'Uploading…' : (item.status === 'ready' ? 'Ready' : 'Failed');
      chip.appendChild(status);
      if (item.status === 'failed') {
        const reason = document.createElement('span');
        reason.className = 'conv-composer-chip-error';
        reason.textContent = item.error || 'Upload failed';
        reason.title = reason.textContent;
        chip.appendChild(reason);
        chip.appendChild(_convOnlyChipButton('Retry', 'conv-composer-chip-retry', 'Retry uploading this image',
          () => { void _convOnlyRetryImage(id, composer, item); }));
      }
      chip.appendChild(_convOnlyChipButton('×', 'conv-composer-chip-remove', 'Remove Image #' + number,
        () => { _convOnlyRemoveImage(id, composer, item); }));
      return chip;
    }

    // Chips are ordered by first occurrence of their label in the text, never by attach order.
    function renderShelf(id, composer) {
      if (!composer || !composer.shelf || typeof document === 'undefined') return;
      const items = _convOnlyImages.get(id) || [];
      const text = composer.input ? String(composer.input.value || '') : '';
      const ordered = CtmTokens ? CtmTokens.orderedItems(text, items) : items;
      composer.shelf.textContent = '';
      ordered.forEach((item) => composer.shelf.appendChild(_convOnlyBuildChip(id, composer, item)));
      composer.shelf.hidden = ordered.length === 0;
    }

    function _convOnlyRemoveImage(id, composer, item) {
      const images = _convOnlyImages.get(id) || [];
      if (images.indexOf(item) < 0) return;
      const entry = entries.get(id);
      // The chip × deletes every occurrence of its label from the text; the reconcile then detaches the
      // item into the pool — keeping its preview, so an undo can bring the chip back — and re-renders
      // the shelf.
      if (CtmTokens && composer && composer.input) {
        const value = String(composer.input.value || '');
        const caret = isFinite(composer.input.selectionStart) ? Number(composer.input.selectionStart) : value.length;
        const removed = CtmTokens.removeLabel(value, item.label, caret);
        composer.input.value = removed.text;
        inlineGlue.setCaret(composer.input, removed.caret);
      }
      if (entry) {
        inlineGlue.reconcileNow(entry, 'deleteContentBackward');
        writeComposerDraft(entry);
      } else {
        images.splice(images.indexOf(item), 1);
        _convOnlyRevokePreview(item);
        renderShelf(id, composer);
        _convOnlyUpdateAttachTitle(id, composer);
      }
    }

    async function _convOnlyRetryImage(id, composer, item) {
      if (!item || item.status === 'uploading') return;
      item.status = 'uploading';
      item.error = '';
      renderShelf(id, composer);
      _convOnlyUpdateAttachTitle(id, composer);
      try {
        const uploaded = await _convOnlyUploadImage(item.file, 1);
        Object.assign(item, uploaded);
        item.status = 'ready';
        item.error = '';
      } catch (error) {
        // HANDLE: a retry that fails again lands back on the same failed chip with its reason.
        item.status = 'failed';
        item.error = (error && error.message) ? String(error.message) : String(error || 'Image upload failed');
        console.warn('[conv-composer] image upload failed:', item.error);
      }
      renderShelf(id, composer);
      _convOnlyUpdateAttachTitle(id, composer);
    }

    async function _convOnlyAttachImages(entry, files, sel) {
      const id = entry && entry.sessionId;
      const composer = entry && entry.composer;
      if (!id) return false;
      if (!_convOnlyAttachAllowed(id)) {
        // A capability refusal is SHOWN, never silently swallowed.
        showTransientOutcome(entry, CONV_ONLY_ATTACH_DISABLED_TITLE, ATTACH_NOTICE_MS);
        return false;
      }
      const incoming = Array.from(files || []).filter((file) => file && /^image\//i.test(String(file.type || '')));
      if (!incoming.length) return false;
      const images = _convOnlyImages.get(id) || [];
      _convOnlyImages.set(id, images);
      // Labels are allocated first (monotonic per draft), then inserted in ONE run at the caret.
      const labels = CtmTokens ? inlineGlue.allocateLabels(entry, incoming.length) : incoming.map(() => '');
      // The chip (with its local thumbnail) exists BEFORE the upload settles.
      const pending = incoming.map((file, index) => {
        const item = { localId: _convOnlyNewLocalId(), file, previewUrl: _convOnlyPreviewUrl(file), status: 'uploading', error: '', label: labels[index] };
        images.push(item);
        return item;
      });
      if (CtmTokens && composer && composer.input) {
        const value = String(composer.input.value || '');
        const start = sel && isFinite(sel.selectionStart) ? Number(sel.selectionStart) : value.length;
        const end = sel && isFinite(sel.selectionEnd) ? Number(sel.selectionEnd) : start;
        const inserted = CtmTokens.insertTokens(value, start, end, labels);
        composer.input.value = inserted.text;
        inlineGlue.setCaret(composer.input, inserted.caret);
      }
      renderShelf(id, composer);
      _convOnlyUpdateAttachTitle(id, composer);
      inlineGlue.announceAll(entry, pending, 'attached');
      writeComposerDraft(entry);
      for (let index = 0; index < pending.length; index += 1) {
        const item = pending[index];
        try {
          const uploaded = await _convOnlyUploadImage(item.file, index + 1);
          Object.assign(item, uploaded);
          item.status = 'ready';
          item.error = '';
        } catch (error) {
          // HANDLE: one unreadable/failed file never blocks the composer or the other files.
          item.status = 'failed';
          item.error = (error && error.message) ? String(error.message) : String(error || 'Image upload failed');
          console.warn('[conv-composer] image upload failed:', item.error);
          inlineGlue.announce(entry, 'Image #' + inlineGlue.ordinalOf(item.label) + ' upload failed');
        }
        renderShelf(id, composer);
      }
      _convOnlyUpdateAttachTitle(id, composer);
      writeComposerDraft(entry);
      return images.length > 0;
    }

    // ---------------------------------------------------------------------------------------------
    // Submit path (moved from conv-only-session.js).
    // ---------------------------------------------------------------------------------------------
    function _convOnlyRunning(composer) {
      return !!composer && composer.primaryButton.dataset.sendMode !== 'send';
    }

    // A durable row stores the ref shape only (see `rowRef`); `remote` marks a ref whose bytes live on
    // THIS machine, so the drain copies it to the owner before submit.
    function _convOnlyRowAttachments(images, remote) {
      return images.map((item) => rowRef(item, remote));
    }

    // At APPEND the shelf's sent images leave the shelf — their object URLs are
    // released and the shelf re-renders — whether the row is then sent or queued. Moved here from
    // the post-accept path so a queued prompt does not keep the owner's next-prompt shelf occupied.
    function _convOnlyAfterSubmit(id, composer, images) {
      if (!images.length) return;
      const shelf = _convOnlyImages.get(id) || [];
      images.forEach((item) => {
        _convOnlyRevokePreview(item);
        const at = shelf.indexOf(item);
        if (at >= 0) shelf.splice(at, 1);
      });
      if (!shelf.length) _convOnlyImages.delete(id);
      renderShelf(id, composer);
      _convOnlyUpdateAttachTitle(id, composer);
    }

    // `'conv_' + crypto.randomUUID()`, minted once per press. crypto.randomUUID needs a secure
    // context (localhost counts); a plain-HTTP LAN origin would throw here and lose the send entirely, so
    // the id degrades to a random string that keeps the same prefix and the same "one per press" rule.
    function newClientMessageId() {
      if (typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function') {
        return 'conv_' + crypto.randomUUID();
      }
      return 'conv_' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
    }

    function setPrimaryPending(entry, pending) {
      const primary = entry && entry.composer && entry.composer.primaryButton;
      if (!primary) return;
      // A blocking menu keeps Send disabled even while no submit is pending.
      primary.disabled = pending === true || entry.blocked === true;
    }

    function restoreForRetry(entry, value) {
      const composer = entry.composer;
      if (!composer) return;
      composer.input.value = value;
      composer.setRunningState(false, 'queue', false);
      _convOnlyUpdateAttachTitle(entry.sessionId, composer);
    }

    return {
      _convOnlyImages: _convOnlyImages, _convOnlyCaps: _convOnlyCaps,
      _convOnlyAttachAllowed: _convOnlyAttachAllowed, _convOnlyAttachImages: _convOnlyAttachImages,
      _convOnlyAttachButton: _convOnlyAttachButton, _convOnlyRunning: _convOnlyRunning,
      _convOnlyAfterSubmit: _convOnlyAfterSubmit, _convOnlyUpdateAttachTitle: _convOnlyUpdateAttachTitle,
      _convOnlyRevokePreview: _convOnlyRevokePreview, _convOnlyNewLocalId: _convOnlyNewLocalId,
      _convOnlyRecordImageRefs: _convOnlyRecordImageRefs, _convOnlyRowAttachments: _convOnlyRowAttachments,
      newClientMessageId: newClientMessageId, setPrimaryPending: setPrimaryPending,
      restoreForRetry: restoreForRetry, renderShelf: renderShelf,
    };
  }

  // ---------------------------------------------------------------------------------------------
  // A menu blocks Send, never typing. `_waitingForInput` + `SessionPhase.isBlockingWaitingReason`
  // is the server's own signal (public/js/session-phase.js); the composer reads it and never derives
  // "composer ready" from screen glyphs, never sends digits and never calls select_choice.
  //
  // The whole menu gate (blocked read, wait notice, outcome line) is built by one factory, so the
  // module's top level holds a handful of declarations instead of ~110 lines of notice DOM code
  // (function-size ratchet). Behaviour is unchanged.
  // ---------------------------------------------------------------------------------------------
  const { sessionBlocked, applyBlocked, showOutcome, clearOutcome, showEndedOutcome, showOutcomeText, showTransientOutcome } = createMenuGate();

  function createMenuGate() {
    function sessionBlocked(sessionId) {
      const session = state.sessions.get(sessionId);
      if (!session || session._waitingForInput !== true) return false;
      const phase = typeof SessionPhase !== 'undefined' ? SessionPhase : null;
      if (phase && typeof phase.isBlockingWaitingReason === 'function') {
        // expected: a reason the predicate cannot classify is simply not blocking; the next sync corrects.
        try { return phase.isBlockingWaitingReason(session._waitingReason) === true; } catch (error) { return false; }
      }
      return false;
    }

    // The label is the PROVIDER the owner reads ("Claude", "Codex"), derived from the session's agent type —
    // never its title (a session titled "Fix the cache bug" must not read "Fix the cache bug is waiting on
    // a choice"). The agent type comes from the client's own derivation (index.html's
    // `_clientAgentTypeForSession`) and the display table mirrors public/js/session-model-picker.js
    // AGENT_LABEL (claude → "Claude", codex → "Codex"). A session the client cannot classify falls back
    // to its own row label, then "The agent".
    const AGENT_DISPLAY_LABEL = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', opencode: 'OpenCode', dsh: 'DeepSeek Harness', memda: 'Memda', cursor: 'Cursor', shell: 'Shell' };

    function sessionLabelFor(sessionId) {
      const session = state.sessions.get(sessionId);
      let agentType = '';
      if (typeof _clientAgentTypeForSession === 'function') {
        // expected: a session the client cannot classify falls through to its own row label below.
        try { agentType = String(_clientAgentTypeForSession(session) || ''); } catch (error) { agentType = ''; }
      }
      if (AGENT_DISPLAY_LABEL[agentType]) return AGENT_DISPLAY_LABEL[agentType];
      const label = session && ((session.meta && session.meta.label) || session.label);
      const text = String(label == null ? '' : label).trim();
      return text || 'The agent';
    }

    // The two notice rows live above the textarea, created once per composer: the wait notice (with
    // an Open Term button) and the outcome line. Both stay in the DOM (hidden) so a toggle never
    // re-creates them.
    function noticeNodes(entry) {
      if (entry.waitingNotice && entry.outcomeLine) return { waiting: entry.waitingNotice, outcome: entry.outcomeLine };
      const composer = entry.composer;
      if (!composer || typeof document === 'undefined' || typeof document.createElement !== 'function') return null;
      const waiting = document.createElement('div');
      waiting.className = 'conv-composer-waiting';
      waiting.hidden = true;
      const waitingText = document.createElement('span');
      waitingText.className = 'conv-composer-waiting-text';
      const openTerm = document.createElement('button');
      openTerm.type = 'button';
      openTerm.className = 'agent-ui-button subtle conv-composer-open-term';
      openTerm.textContent = 'Open Term';
      openTerm.addEventListener('click', () => openTermFor(entry.sessionId));
      waiting.appendChild(waitingText);
      waiting.appendChild(openTerm);
      const outcome = document.createElement('div');
      outcome.className = 'conv-composer-outcome';
      outcome.hidden = true;
      composer.insertBefore(outcome, composer.firstChild);
      composer.insertBefore(waiting, composer.firstChild);
      entry.waitingNotice = waiting;
      entry.waitingText = waitingText;
      entry.outcomeLine = outcome;
      return { waiting, outcome };
    }

    function openTermFor(sessionId) {
      const fn = typeof setSessionView === 'function'
        ? setSessionView
        : (typeof window !== 'undefined' && typeof window.setSessionView === 'function' ? window.setSessionView : null);
      if (typeof fn === 'function') {
        // expected: a conv-only session has no terminal surface, so the click is a harmless no-op.
        try { fn(sessionId, 'terminal'); } catch (error) { /* expected: no terminal surface */ }
      }
    }

    // Re-read the blocking state, toggle the wait notice and keep Send disabled while blocked.
    function applyBlocked(entry) {
      const blocked = sessionBlocked(entry.sessionId);
      entry.blocked = blocked;
      const nodes = noticeNodes(entry);
      if (nodes) {
        nodes.waiting.hidden = !blocked;
        if (blocked && entry.waitingText) {
          entry.waitingText.textContent = sessionLabelFor(entry.sessionId)
            + ' is waiting on a choice in the terminal. Answer it in Term; your draft is kept.';
        }
      }
      setPrimaryPending(entry, entry.pending === true);
      return blocked;
    }

    // The composer's outcome line, rendered through the shared phone copy table.
    function showOutcome(entry, record) {
      const nodes = noticeNodes(entry);
      if (!nodes) return;
      const code = (record && (record.code || record.error)) || (record && record.reason) || 'send_failed';
      const message = record && record.message;
      const copy = typeof CTMSendRefusalCopy !== 'undefined' ? CTMSendRefusalCopy
        : (typeof window !== 'undefined' ? window.CTMSendRefusalCopy : null);
      nodes.outcome.textContent = copy && typeof copy.line === 'function'
        ? copy.line(code, { message })
        : (message ? String(message) : 'Not sent — ' + code + '.');
      nodes.outcome.hidden = false;
    }

    function clearOutcome(entry) {
      if (!entry.outcomeLine) return;
      entry.outcomeLine.textContent = '';
      entry.outcomeLine.hidden = true;
    }

    // The composer's status line mirrors the newest queued row's own sentence.
    function showOutcomeText(entry, text) {
      const nodes = noticeNodes(entry);
      if (!nodes) return;
      nodes.outcome.textContent = String(text || '');
      nodes.outcome.hidden = !text;
    }

    // The ONE reason line an ended session shows. The text stays in the composer above it.
    function showEndedOutcome(entry) {
      showOutcomeText(entry, ENDED_SENTENCE);
    }

    // A one-line notice that clears itself after `ms` (the attach capability refusal). A later
    // notice replaces an earlier one's timer, so a transient line never outlives a newer outcome.
    function showTransientOutcome(entry, text, ms) {
      if (entry.noticeTimer) { clearTimeout(entry.noticeTimer); entry.noticeTimer = null; }
      showOutcomeText(entry, text);
      entry.noticeTimer = setTimeout(() => { entry.noticeTimer = null; clearOutcome(entry); }, Number(ms) > 0 ? Number(ms) : ATTACH_NOTICE_MS);
    }

    return { sessionBlocked, applyBlocked, showOutcome, clearOutcome, showEndedOutcome, showOutcomeText, showTransientOutcome };
  }

  // The composer no longer copies
  // images to a session owned elsewhere — it writes REF objects (with `origin:'viewer'`) to the row
  // and the drain copies them to the owner at send time, retrying while the machine is unreachable.
  // `_convOnlyPrepareAttachments` (the old pre-append copy + its refusal toast) is gone.

  // The prompt is written to the durable outbox BEFORE any transport. The row holds the
  // text and the attachments; the input and the stored draft are cleared only once it is
  // durably held — never on a transport answer, so a refusal never loses the prompt.
  function _convOnlyOutboxAppend(entry, wireText, attachments, clientMessageId, waitingReason) {
    const outbox = outboxFor();
    if (!outbox) return null;
    const row = outbox.append(entry.sessionId, wireText, attachments, { clientMessageId });
    if (row && waitingReason && typeof outbox.markWaiting === 'function') {
      outbox.markWaiting(entry.sessionId, clientMessageId, waitingReason);
    }
    return row;
  }

  async function _convOnlySubmit(entry, text) {
    const id = entry.sessionId;
    const composer = entry.composer;
    // The press is ignored while a submit is in flight — the lock, not the session's running flag.
    if (entry.pending) return;
    // A blocking menu (approval/choice/plan/dialog) blocks Send AND Enter. Typing stays enabled;
    // the press is a no-op and the notice routes the owner to Term. The server gate is the backstop.
    if (entry.blocked === true || sessionBlocked(id)) { applyBlocked(entry); return; }
    const value = String(text || '').trim();
    if (!value || typeof window.submitPrompt !== 'function') return;
    // An ended session is the one impossible send. The text stays in the composer.
    if (sessionEnded(id)) {
      clearOutcome(entry);
      showEndedOutcome(entry);
      return;
    }
    // Take the lock SYNCHRONOUSLY, before the first await. The old lock sat after the async
    // prepare step, so two presses in one tick both reached the outbox and queued two rows.
    entry.pending = true;
    setPrimaryPending(entry, true);
    try {
      clearOutcome(entry);
      // Only items whose label is still in the text travel with the prompt, ordered by where the owner
      // put them. A bound item that is still uploading or has failed blocks Send with ONE visible line,
      // and the text and the chips stay put; a detached item is never sent. Phone parity
      // (public/m/app.js:12708).
      const shelfItems = _convOnlyImages.get(id) || [];
      const boundItems = CtmTokens ? CtmTokens.orderedItems(value, shelfItems) : shelfItems.slice();
      if (boundItems.some((item) => item.status === 'uploading')) { showOutcomeText(entry, UPLOADING_SENTENCE); return; }
      if (boundItems.some((item) => item.status === 'failed')) { showOutcomeText(entry, FAILED_IMAGE_SENTENCE); return; }
      // The cap refusal comes before any work — and before the input is cleared.
      if (outboxAtCap(id)) {
        showOutcome(entry, { code: 'outbox_full', message: OUTBOX_FULL_SENTENCE });
        return;
      }
      // The wire text is the textarea value as typed: every label already sits where the owner put it,
      // so nothing is prepended and nothing is renumbered.
      const images = boundItems.filter((item) => item.status === 'ready');
      const wireText = value;
      // Minted ONCE per press, outside the await, so a retransmit of this frame reuses it.
      const clientMessageId = newClientMessageId();
      // "recorded to the outbox first — synchronously, before the network call". Nothing
      // precedes the write now: the copy to a session owned elsewhere is the drain's job
      // so the row is appended in the same tick as the keypress for local AND remote sessions.
      const session = state.sessions.get(id);
      const remote = images.length > 0
        && typeof window._ctmSessionOwnedElsewhere === 'function'
        && window._ctmSessionOwnedElsewhere(session) === true;
      // Refs only — never file/previewUrl/localId/status/error. `origin:'viewer'` marks a
      // ref whose bytes live on THIS machine, so the drain copies it to the owner before submit.
      const attachments = _convOnlyRowAttachments(images, remote);
      // No queue capability (dsh: input.queue false): a second prompt waits for the turn to end
      const deferredReason = (entry.options.respectQueueCap && _convOnlyRunning(composer) && _convOnlyCaps(id).queue !== true)
        ? 'session_busy' : '';
      const row = _convOnlyOutboxAppend(entry, wireText, attachments, clientMessageId, deferredReason);
      if (!row) {
        // Storage is unavailable: the prompt must never be silently lost, so the text stays put.
        restoreForRetry(entry, value);
        showOutcome(entry, { code: 'outbox_unavailable', message: 'This browser cannot queue the prompt. Nothing was sent — your text is kept.' });
        return;
      }
      // The row owns the images now; the shelf clears whether the row is sent or queued, and the
      // per-draft counter and the detached pool go back to empty with the cleared composer.
      _convOnlyAfterSubmit(id, composer, images);
      composer.input.value = '';
      inlineGlue.resetSession(id);
      composer.setRunningState(true, 'queue', false);
      entry.lastClientMessageId = clientMessageId;
      // The durable row now owns the prompt, so the input and the stored draft are cleared.
      if (entry.options.persistDraft) clearDraft(id);
      renderOutboxRows(entry);
      if (!deferredReason) {
        const results = await drainSession(id);
        // The image manifest is posted by the drain's own acceptance hook, on whichever
        // drain accepts the row — never here (that would double-post it).
        if (!results.some((result) => result && result.sent === true)) {
          // The session has not taken the prompt (yet): this page is not running a turn, so the
          // optimistic Queue/Stop affordance is wrong. `sync()` re-applies the truth on the next frame.
          composer.setRunningState(false, 'queue', false);
        }
        if (results.some((result) => result && result.ok === false && result.waiting !== true)) {
          restoreFailedRow(entry);
        }
        renderOutboxRows(entry);
      } else {
        scheduleRedrain();
      }
    } catch (error) {
      // HANDLE: the prompt never left the client; give the text back and drop the running state.
      restoreForRetry(entry, value);
      console.warn('[conv-composer] submit failed:', error && error.message ? error.message : error);
    } finally {
      entry.pending = false;
      setPrimaryPending(entry, false);
    }
  }

  // A row the drain left `failed` (session_not_live without restore_deferred, or any other
  // non-retryable refusal) is the ONE impossible send. Its text goes back into the composer when the
  // composer is empty — never silently dropped — the row is retired so the text is not doubled, and the
  // one-line reason stays in the status line. A `restore_deferred`/`activate_required` answer never
  // lands here: classifySubmitOutcome keeps it `waiting`.
  function restoreFailedRow(entry) {
    const outbox = outboxFor();
    if (!outbox || typeof outbox.list !== 'function') return;
    const failed = outbox.list(entry.sessionId).filter((row) => row.state === 'failed');
    if (!failed.length) return;
    const row = failed[failed.length - 1];
    if (entry.composer && !String(entry.composer.input.value || '')) {
      entry.composer.input.value = String(row.text || '');
      if (entry.options.persistDraft) writeDraft(entry.sessionId, entry.composer.input.value);
    }
    if (typeof outbox.dismiss === 'function') outbox.dismiss(entry.sessionId, row.clientMessageId);
    showOutcomeText(entry, waitReasonLine({ state: 'failed', stateReason: row.stateReason }));
  }

  // Drain this session now (the row stays durable if the transport is not up).
  function drainSession(sessionId) {
    const outbox = outboxFor();
    if (!outbox || typeof outbox.drain !== 'function') return Promise.resolve([]);
    const controls = (typeof window !== 'undefined' && window.CTMPromptOutboxDrain
      && typeof window.CTMPromptOutboxDrain.controlsFor === 'function')
      ? window.CTMPromptOutboxDrain.controlsFor(sessionId)
      : null;
    if (!controls) return Promise.resolve([]);
    return Promise.resolve(outbox.drain(sessionId, controls)).catch(() => []);
  }

  function scheduleRedrain() {
    const drain = typeof window !== 'undefined' ? window.CTMPromptOutboxDrain : null;
    if (drain && typeof drain.scheduleRedrain === 'function') drain.scheduleRedrain();
  }


  // The per-session draft store (the send-side module), bound to this module's id -> attached-item map.
  const { readDraft, writeDraft, clearDraft, writeComposerDraft } =
    convSend.createDraftStore({ images: _convOnlyImages });

  // The inline-token glue: per-session `{ counter, pool }` beside `_convOnlyImages`, plus the hooks the
  // mount wires into the primitive. A label is allocated once per attach and never renumbered; the
  // counter and the detached pool go back to empty only when the composer is cleared after a send.
  function createInlineGlue(deps) {
    const counters = new Map();
    const pools = new Map();
    const poolFor = (id) => pools.get(id) || [];

    // The ordinal of a normalised label; 0 for an empty or unparseable one.
    function ordinalOf(label) {
      if (!CtmTokens) return 0;
      const found = CtmTokens.scanTokens(String(label == null ? '' : label));
      return found.length ? found[0].ordinal : 0;
    }

    function setCaret(input, caret) {
      if (!input) return;
      const pos = Number(caret);
      const at = isFinite(pos) && pos >= 0 ? pos : String(input.value == null ? '' : input.value).length;
      try { input.setSelectionRange(at, at); } catch (error) { /* expected: not selectable */ input.selectionStart = at; input.selectionEnd = at; }
    }

    // One polite live region per composer, created on first use.
    function announce(entry, text) {
      const composer = entry && entry.composer;
      if (!composer || typeof document === 'undefined') return;
      let node = typeof composer.querySelector === 'function' ? composer.querySelector('.conv-composer-live') : null;
      if (!node) {
        node = document.createElement('div');
        node.className = 'conv-composer-live';
        node.setAttribute('aria-live', 'polite');
        composer.appendChild(node);
      }
      node.textContent = String(text || '');
    }

    function announceAll(entry, items, verb) {
      if (items && items.length) announce(entry, items.map((item) => 'Image #' + ordinalOf(item.label) + ' ' + verb).join(', '));
    }

    // Allocate one label per incoming image: monotonic within the draft, never reused, gaps allowed.
    function allocateLabels(entry, count) {
      const text = entry.composer && entry.composer.input ? String(entry.composer.input.value || '') : '';
      let counter = counters.get(entry.sessionId) || 0;
      const labels = [];
      for (let i = 0; i < count; i += 1) {
        counter = CtmTokens.nextOrdinal(counter, text);
        labels.push(CtmTokens.formatLabel(counter));
      }
      counters.set(entry.sessionId, counter);
      return labels;
    }

    function resetSession(id) {
      poolFor(id).forEach((item) => deps.revokePreview(item));
      pools.delete(id);
      counters.delete(id);
    }

    // Rescan the live text and move items in and out of the detached pool. The reconcile is pure and
    // hands back copies, so each result is mapped onto the ORIGINAL item by localId — an upload in
    // flight keeps mutating the object the shelf holds.
    function reconcileNow(entry, inputType) {
      const id = entry && entry.sessionId;
      const composer = entry && entry.composer;
      if (!id || !composer || !composer.input) return;
      const items = deps.images.get(id) || [];
      const pool = poolFor(id);
      const result = CtmTokens.reconcile(String(composer.input.value || ''), items, pool, inputType);
      const index = new Map();
      items.concat(pool).forEach((item) => { if (item && item.localId) index.set(item.localId, item); });
      const revive = (copy) => index.get(copy.localId) || copy;
      result.evicted.forEach((copy) => deps.revokePreview(revive(copy)));
      pools.set(id, result.pool.map(revive));
      deps.images.set(id, result.items.map(revive));
      result.detached.forEach((copy) => announce(entry, 'Image #' + ordinalOf(revive(copy).label) + ' removed'));
      result.rebound.forEach((copy) => announce(entry, 'Image #' + ordinalOf(revive(copy).label) + ' restored'));
      deps.renderShelf(id, composer);
      deps.updateAttachTitle(id, composer);
    }

    // The `input` hook: rescan after every edit; the draft write follows in the primitive.
    function handleInput(entry, event) { reconcileNow(entry, event && event.inputType); }

    // The `keydown` hook: a Backspace/Delete with a collapsed caret at a token edge or inside it
    // removes the WHOLE token, then reconciles so the chip leaves the shelf in the same press.
    function handleKeyDown(entry, event) {
      if (!CtmTokens || !event || (event.key !== 'Backspace' && event.key !== 'Delete')) return;
      const input = entry && entry.composer && entry.composer.input;
      if (!input) return;
      const start = Number(input.selectionStart);
      const end = Number(input.selectionEnd);
      // A non-collapsed selection is the browser's own edit.
      if (!isFinite(start) || !isFinite(end) || start !== end) return;
      const value = String(input.value == null ? '' : input.value);
      const range = CtmTokens.atomicDeleteRange(value, start, event.key);
      if (!range) return;
      input.value = value.slice(0, range.start) + value.slice(range.end);
      setCaret(input, range.start);
      event.preventDefault();
      reconcileNow(entry, 'deleteContentBackward');
      writeComposerDraft(entry);
    }

    // Rebuild the composer from a stored draft. Each ref is rebound by label; a ref whose label is no
    // longer in the text is dropped, and — only for the object form — a token left with no ref is
    // stripped from the text. One notice reports the images that could not be restored.
    function restoreDraft(entry) {
      const id = entry && entry.sessionId;
      const composer = entry && entry.composer;
      if (!id || !composer || !composer.input || !CtmTokens) return;
      const raw = readDraft(id);
      if (!raw) return;
      let text = raw, refs = null;
      if (raw.charAt(0) === '{') {
        // expected: anything but the object form is a legacy bare-string draft, kept exactly as typed.
        try {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object' && typeof parsed.text === 'string') {
            text = parsed.text;
            refs = Array.isArray(parsed.images) ? parsed.images : [];
          }
        } catch (error) { text = raw; refs = null; }
      }
      const present = CtmTokens.scanTokens(text).map((token) => token.label);
      const labels = (refs || []).map((ref) => String((ref && ref.label) || ''));
      const items = (refs || []).filter((ref, i) => labels[i] && present.indexOf(labels[i]) >= 0)
        .map((ref) => Object.assign({}, ref, { localId: deps.newLocalId(), status: 'ready', error: '' }));
      let missing = (refs || []).length - items.length;
      if (refs) {
        const keep = new Set(items.map((item) => item.label));
        Array.from(new Set(present)).forEach((label) => {
          if (keep.has(label)) return;
          text = CtmTokens.removeLabel(text, label, text.length).text;
          missing += 1;
        });
      }
      composer.input.value = text;
      deps.images.set(id, items);
      let highest = 0;
      CtmTokens.scanTokens(text).forEach((token) => { if (token.ordinal > highest) highest = token.ordinal; });
      counters.set(id, highest);
      pools.delete(id);
      deps.renderShelf(id, composer);
      deps.updateAttachTitle(id, composer);
      if (items.length) announceAll(entry, items, 'restored');
      if (missing) showTransientOutcome(entry, missing + ' image(s) from the draft could not be restored.', ATTACH_NOTICE_MS);
    }

    return {
      ordinalOf, setCaret, announce, announceAll, allocateLabels, resetSession, reconcileNow,
      handleInput, handleKeyDown, restoreDraft,
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Mount
  // ---------------------------------------------------------------------------------------------
  function mountedComposer(container, className) {
    if (!container || typeof container.querySelector !== 'function') return null;
    return container.querySelector(':scope > .' + className);
  }

  function gateAttachButton(sessionId, composer) {
    const attach = _convOnlyAttachButton(composer);
    if (!attach) return;
    const allowed = _convOnlyAttachAllowed(sessionId);
    attach.hidden = !allowed;
    attach.title = allowed ? CONV_ONLY_ATTACH_TITLE : CONV_ONLY_ATTACH_DISABLED_TITLE;
    attach.setAttribute('aria-label', attach.title);
  }

  // ---------------------------------------------------------------------------------------------
  // The image manifest is posted when ANY drain ACCEPTS a row that carries
  // attachments — the composer's own first send, the row's Send now, and the reconnect drain run by
  // prompt-outbox-drain.js (which may accept a row with no composer mounted). The drain tells us
  // through its `onAccepted` hook; we post the manifest ONCE per clientMessageId, so a redrain or a
  // retransmit of the same row never posts it twice.
  //
  // installed lazily (and only once): conv-composer.js is loaded after prompt-outbox-drain.js in
  // index.html, but a node:vm harness may install the drain global later than this module runs.
  // ---------------------------------------------------------------------------------------------
  const recordedManifests = new Set();
  let acceptedListenerInstalled = false;

  function installAcceptedListener() {
    if (acceptedListenerInstalled) return;
    const drain = typeof window !== 'undefined' ? window.CTMPromptOutboxDrain : null;
    if (!drain || typeof drain.onAccepted !== 'function') return;
    acceptedListenerInstalled = true;
    drain.onAccepted((detail) => {
      if (!detail) return;
      const clientMessageId = String(detail.clientMessageId || '');
      if (clientMessageId) {
        if (recordedManifests.has(clientMessageId)) return;
        recordedManifests.add(clientMessageId);
      }
      const attachments = Array.isArray(detail.attachments) ? detail.attachments : [];
      if (!attachments.length) return;
      void _convOnlyRecordImageRefs(detail.sessionId, attachments, detail.text).catch((error) => {
        // REPORT: the prompt is already delivered; a manifest write only costs the reload thumbnail.
        console.warn('[conv-composer] session image ref recording failed:', error && error.message ? error.message : error);
      });
    });
  }

  /**
   * The existing or a new composer for this container. Idempotent per `className`: a repeat call
   * with the same className returns the same element and never appends a second one.
   */
  function ensure(sessionId, container, opts) {
    installAcceptedListener();
    if (!sessionId || !container) return null;
    const options = {
      className: DEFAULT_CLASS_NAME,
      persistDraft: true,
      respectQueueCap: false,
      ...(opts || {}),
    };
    const existing = entries.get(sessionId);
    const mounted = mountedComposer(container, options.className);
    if (existing && existing.className === options.className && existing.composer === mounted) return mounted;
    if (mounted) { register(sessionId, mounted, options); return mounted; }
    const primitives = typeof AgentUIPrimitives !== 'undefined' ? AgentUIPrimitives : null;
    if (!primitives || typeof primitives.createComposer !== 'function') return null;
    const entry = { sessionId, className: options.className, options, composer: null, pending: false, blocked: false, visible: false, waitingNotice: null, waitingText: null, outcomeLine: null };
    const composer = primitives.createComposer({
      className: options.className,
      placeholder: 'Message the agent…',
      accept: 'image/*',
      // The textarea starts empty and the stored draft is restored below, through the inline glue that
      // rebinds its images as well as its text.
      draft: '',
      onDraft: () => { if (options.persistDraft) writeComposerDraft(entry); },
      // Every edit rescans the tokens (detach/rebind); every Backspace/Delete at a token edge or inside
      // one deletes the whole token.
      onInput: (event) => { inlineGlue.handleInput(entry, event); },
      onKeyDown: (event) => { inlineGlue.handleKeyDown(entry, event); },
      // The Attach button opens the primitive's own hidden file input; the files go
      // through CTM's upload store (see _convOnlyUploadImage) and ride the next prompt's
      // `attachments`, exactly like the desktop composer's. The caret comes from the primitive so the
      // label lands where the owner was typing.
      onFiles: (files, sel) => { void _convOnlyAttachImages(entry, files, sel); },
      onSubmit: (_mode, text) => { void _convOnlySubmit(entry, text); },
      // Escape also calls onStop; only a running turn has anything to interrupt.
      onStop: () => { if (_convOnlyRunning(entry.composer) && typeof send === 'function') send({ type: 'interrupt-session', id: sessionId }); },
    });
    entry.composer = composer;
    gateAttachButton(sessionId, composer);
    container.appendChild(composer);
    // A stored draft is restored only after the composer is mounted and reachable from the entry.
    if (options.persistDraft) inlineGlue.restoreDraft(entry);
    entries.set(sessionId, entry);
    // The "/" skill picker
    // (public/js/terminal/conv-composer-slash.js) on this composer's textarea.
    if (window.CTMConvComposerSlash && typeof window.CTMConvComposerSlash.attach === 'function') {
      window.CTMConvComposerSlash.attach(composer, window.CTMConvComposerSlash.ctxForSession(sessionId));
    }
    watchOutbox(entry);
    renderOutboxRows(entry);
    return composer;
  }

  // Re-render this session's queued rows whenever the outbox changes (a send, an ack, a
  // Cancel). One subscription per mounted composer; a re-created composer replaces it.
  function watchOutbox(entry) {
    const outbox = outboxFor();
    if (!outbox || typeof outbox.onChange !== 'function') return;
    if (entry.unwatchOutbox) entry.unwatchOutbox();
    entry.unwatchOutbox = outbox.onChange((changedSessionId) => {
      if (String(changedSessionId) === String(entry.sessionId)) renderOutboxRows(entry);
    });
  }

  function register(sessionId, composer, options) {
    const existing = entries.get(sessionId);
    if (existing && existing.composer === composer) { existing.className = options.className; existing.options = options; return existing; }
    const entry = { sessionId, className: options.className, options, composer, pending: false, blocked: false, visible: false, waitingNotice: null, waitingText: null, outcomeLine: null };
    entries.set(sessionId, entry);
    watchOutbox(entry);
    renderOutboxRows(entry);
    return entry;
  }

  /**
   * + the Conv mount
   * called by stream-view.js's `setSessionView` with the pane and its `.conversation-view`.
   * - ALWAYS mounted: capabilities, `_convOnly` and a box composer in the pane no longer gate it
   *     (a Conv view always has exactly one composer). Capabilities only shape the controls.
   *   - a conv-only session keeps its own `conv-only-composer` class (one composer, not two);
   *   - `.conversation-view` takes the leftover height (flex), and a `ResizeObserver` keeps the
   *     history stuck to the bottom while it was already following the tail.
   * Idempotent: a second call returns the same node and never observes twice.
   */
  function mountForSession(sessionId, container, convView) {
    if (!sessionId || !container) return null;
    const session = state.sessions.get(sessionId);
    const convOnly = !!(session && session._convOnly);
    const composer = convOnly
      ? ensure(sessionId, container, { className: 'conv-only-composer', respectQueueCap: true })
      : ensure(sessionId, container);
    if (!composer || !convView) return composer;
    convView.style.flex = '1 1 auto';
    convView.style.minHeight = '0';
    convView.style.height = 'auto';
    if (typeof ResizeObserver === 'function' && !container._convComposerResizeObserver) {
      container._convComposerResizeObserver = new ResizeObserver(() => {
        if (convView.isConnected === false) {
          container._convComposerResizeObserver.disconnect();
          container._convComposerResizeObserver = null;
          return;
        }
        const nearBottom = typeof _conversationScrollNearBottom === 'function' ? _conversationScrollNearBottom(convView) : true;
        if (nearBottom) convView.scrollTop = convView.scrollHeight;
      });
      container._convComposerResizeObserver.observe(composer);
    }
    return composer;
  }

  /**
   * Re-reads session state and applies (a blocking menu disables Send and shows the wait notice)
   * and (running → Queue + Stop) to the mounted composer. Cheap and idempotent; the call sites are
   * onWaitingForInput (runtime-21.js), every `_waitingForInput = false` reset (index.html) and the
   * history render path (_refreshLatestPromptTurnStatus, stream-view.js).
   */
  function sync(sessionId) {
    const entry = entries.get(sessionId);
    if (!entry || !entry.composer) return;
    // A blocking menu disables Send and shows the wait notice; the label is refreshed after.
    applyBlocked(entry);
    if (typeof _conversationSessionIsRunning !== 'function') return;
    let running = false;
    // expected: the running predicate is a render-side signal; a session it cannot classify is simply
    // not running, and the next sync corrects it.
    try { running = _conversationSessionIsRunning(sessionId) === true; } catch (error) { running = false; }
    if (_convOnlyRunning(entry.composer) === running) return;
    entry.composer.setRunningState(running, 'queue', false);
  }

  /**
   * Shown in Conv, hidden in Term (never destroyed, so the draft survives any number of
   * toggles). `opts.focus` is true only for a user-initiated switch — page load and history
   * refresh never move focus.
   */
  function setVisible(sessionId, visible, opts) {
    const entry = entries.get(sessionId);
    if (!entry || !entry.composer) return;
    const composer = entry.composer;
    entry.visible = visible === true;
    if (composer.style) composer.style.display = visible ? '' : 'none';
    let focus = !!(opts && opts.focus) && visible;
    // Never steal focus from an editable element the owner is already in.
    if (focus && typeof isUserEditableFocusElement === 'function' && typeof document !== 'undefined'
        && isUserEditableFocusElement(document.activeElement)) focus = false;
    if (focus && typeof composer.input.focus === 'function') composer.input.focus();
  }

  // `classifySubmitOutcome` is public — the generic drain (public/js/prompt-outbox-drain.js)
  // classifies a `window.submitPrompt` result with the SAME table the composer uses, so the two can
  // never disagree about what is queued. The comment that used to pin this object to four keys is
  // superseded by the API list.
  const api = Object.freeze({ ensure, sync, setVisible, mountForSession, classifySubmitOutcome });
  root.CTMConvComposer = api;
  // Register the acceptance hook now (index.html loads the drain first, so a boot/reconnect
  // drain that accepts a row before any composer mounts still posts its manifest). A harness that
  // installs the drain global later gets it from `ensure`.
  installAcceptedListener();
  // The Node-only test seam: the two internals tests/mobile-attachment-uploader-contract.test.js
  // drives (`_convOnlyImages`, `_convOnlySubmit`) live inside this IIFE. They are reachable ONLY
  // through `module.exports`, never on the frozen browser global.
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Object.assign({}, api, { __test: { _convOnlyImages, _convOnlySubmit } });
  }
})(typeof window !== 'undefined' ? window : globalThis);
