// The Conv composer's send-side vocabulary and its durable draft store, split out of
// public/js/terminal/conv-composer.js so `attachConvComposer` stays within its function-size ceiling.
//
// public/index.html loads this file BEFORE conv-composer.js, which resolves it as the browser global
// `window.CtmConvComposerSend`; under Node (the test harness) conv-composer.js requires it directly,
// so the module works with no page. Nothing here touches the DOM: `rowRef` and the classifier are
// pure, and the draft store reads only `localStorage` plus the bound-item map it is handed.

(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory();
  } else {
    root.CtmConvComposerSend = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // The shared composer-image token grammar (public/js/composer-image-tokens.js): label format,
  // numbering, caret insertion, atomic delete, token<->image reconciliation, the detached pool and
  // the ordered send list. The page loads it as `window.CtmComposerImageTokens` before this file;
  // under Node (the test harness) it is required directly, so the module works with no page.
  const CtmTokens = (typeof window !== 'undefined' && window.CtmComposerImageTokens)
    || (typeof CtmComposerImageTokens !== 'undefined' ? CtmComposerImageTokens : null)
    || (typeof require === 'function' ? (function () {
      // expected: only reachable under Node; a missing module degrades to no inline tokens, never a throw.
      try { return require('../composer-image-tokens.js'); } catch (error) { return null; }
    })() : null);

  // The ONLY fields a durable row or a saved draft stores — the ready-item ref shape, nothing else. A
  // shelf item's `localId`/`file`/`previewUrl`/`status`/`error` are useless to a later drain.
  // `origin:'viewer'` marks a ref whose bytes live on THIS machine, so the drain copies it.
  const ROW_ATTACHMENT_FIELDS = ['id', 'filename', 'path', 'url', 'mimeType', 'kind', 'label'];
  function rowRef(item, remote) {
    const ref = {};
    ROW_ATTACHMENT_FIELDS.forEach((field) => { if (item[field] !== undefined) ref[field] = item[field]; });
    if (remote) ref.origin = 'viewer';
    return ref;
  }

  // ---------------------------------------------------------------------------------------------
  // The ONE total classifier from a submission outcome to {kind, reason}. `ack` is a durable acceptance
  // `waiting` keeps the row and re-sends it, `failed` is the one impossible send (an ended session, or a
  // refusal the server marked non-retryable). `needs_attention` is NEVER read as accepted — the old
  // `refusedRecord` did exactly that and dropped the prompt.
  // ---------------------------------------------------------------------------------------------
  const ENDED_SENTENCE = 'This session has ended — nothing was sent.';
  const WAITING_REASONS = new Set([
    'transport_unavailable', 'machine_unreachable', 'machine_restarting',
    'session_input_in_flight', 'session_busy', 'lead_model_switching', 'restore_deferred',
    // lib/root-prompt-flow.js PREFLIGHT_RETRYABLE: nothing was written, so the job is re-driven.
    'provider_not_ready', 'session_resume_not_ready', 'command_deferred_until_idle', 'dsh_turn_in_flight',
    // `window.submitPrompt` is the private-state runtime's wrapper
    // (public/js/root-private-state-runtime.js `submitPrompt`), and it checks the live private-state
    // LEASE before it reaches any transport — so a cut socket / dropped connection surfaces as
    // `{status:'needs_attention', reason:'private_state_paused'}` first, never as transport_unavailable.
    // That is the same "not connectable" state: the lease re-prepares when the connection returns, so
    // the prompt is kept and re-driven, never turned into the red impossible-send line.
    'private_state_paused',
  ]);
  // lib/relay-submit-outcome.js RELAY_SUBMIT_REASONS: every relayed-submit exit is retryable.
  const RELAY_REASON_RE = /^relay_/;

  function classifySubmitOutcome(record) {
    if (!record || typeof record !== 'object') return { kind: 'failed', reason: 'send_failed' };
    const status = String(record.status || '');
    const reason = String(record.reason || record.code || record.error || '');
    if (status === 'sent') return { kind: 'ack', reason: '' };
    if (reason === 'session_not_live') {
      // The session is only impossible when it is NOT coming back. restore_deferred /
      // activate_required means it will be revived, so the row stays waiting.
      return record.restore_deferred === true || record.activate_required === true
        ? { kind: 'waiting', reason }
        : { kind: 'failed', reason };
    }
    if (WAITING_REASONS.has(reason) || RELAY_REASON_RE.test(reason)) return { kind: 'waiting', reason };
    if (record.retryable === true) return { kind: 'waiting', reason: reason || status || 'retryable' };
    return { kind: 'failed', reason: reason || status || 'send_failed' };
  }

  // The per-session draft. The stored string is either the bare textarea text (a draft with no images,
  // and every draft written before images were inline) or the JSON object `{ text, images }`, where
  // `images` holds the ref of each READY item whose label is in the text. Every storage access is
  // wrapped; a storage failure keeps the in-memory draft and logs once. `deps.images` is the module's
  // id -> attached-item map, read only to serialize a draft's ready refs.
  function createDraftStore(deps) {
    const boundItems = (deps && deps.images) || new Map();
    // The draft key. One string per session; removed only when a send is accepted.
    const DRAFT_KEY_PREFIX = 'ctm.convComposerDraft.';
    const DRAFT_DEBOUNCE_MS = 300;
    const draftTimers = new Map();
    let draftWarned = false;

    function draftKey(sessionId) {
      return DRAFT_KEY_PREFIX + sessionId;
    }

    function readDraft(sessionId) {
      if (typeof localStorage === 'undefined') return '';
      try {
        const stored = localStorage.getItem(draftKey(sessionId));
        return typeof stored === 'string' ? stored : '';
      } catch (error) {
        if (!draftWarned) { draftWarned = true; console.warn('[conv-composer] draft storage unavailable:', error && error.message ? error.message : error); }
        return '';
      }
    }

    function writeDraft(sessionId, text) {
      if (typeof localStorage === 'undefined') return;
      const prior = draftTimers.get(sessionId);
      if (prior) clearTimeout(prior);
      draftTimers.set(sessionId, setTimeout(() => {
        draftTimers.delete(sessionId);
        try {
          if (text) localStorage.setItem(draftKey(sessionId), text);
          else localStorage.removeItem(draftKey(sessionId));
        } catch (error) {
          if (!draftWarned) { draftWarned = true; console.warn('[conv-composer] draft storage unavailable:', error && error.message ? error.message : error); }
        }
      }, DRAFT_DEBOUNCE_MS));
    }

    function clearDraft(sessionId) {
      const prior = draftTimers.get(sessionId);
      if (prior) { clearTimeout(prior); draftTimers.delete(sessionId); }
      if (typeof localStorage === 'undefined') return;
      try { localStorage.removeItem(draftKey(sessionId)); }
      catch (error) {
        if (!draftWarned) { draftWarned = true; console.warn('[conv-composer] draft storage unavailable:', error && error.message ? error.message : error); }
      }
    }

    // Persist the composer as the object form: the text as typed plus the ref of every READY item whose
    // label it still contains, in text order. With no such item the value stays the bare string.
    function writeComposerDraft(entry) {
      const id = entry && entry.sessionId;
      const composer = entry && entry.composer;
      if (!id || !composer || !composer.input) return;
      const value = String(composer.input.value || '');
      const items = boundItems.get(id) || [];
      const ready = CtmTokens ? CtmTokens.orderedItems(value, items.filter((item) => item.status === 'ready')) : [];
      if (!ready.length) { writeDraft(id, value); return; }
      writeDraft(id, JSON.stringify({ text: value, images: ready.map((item) => rowRef(item, false)) }));
    }

    return { readDraft, writeDraft, clearDraft, writeComposerDraft };
  }

  return {
    CtmTokens: CtmTokens, rowRef: rowRef, ENDED_SENTENCE: ENDED_SENTENCE,
    classifySubmitOutcome: classifySubmitOutcome, createDraftStore: createDraftStore,
  };
});
