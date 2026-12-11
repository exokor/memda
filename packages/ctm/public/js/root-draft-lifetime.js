(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RootDraftLifetime = factory();
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  function createRootDraftLifetime(options = {}) {
    const access = options.access;
    const sessions = options.sessions;
    // The Draft module is the single acceptance primitive for server-derived data; the
    // lifetime owns only the reservation's OWNERSHIP (context, bounded evidence, controller).
    const DraftApi = options.Draft || null;
    const timers = new WeakMap();
    const requests = new WeakMap();
    const contexts = new WeakMap();
    const imageUploads = new WeakMap();
    const unmatchedPublications = new WeakMap();
    // Bounded like every other retained-evidence store here: newest version per durable attachment
    // id, oldest entry evicted past the cap. A session has at most a handful of drafts in flight.
    const UNMATCHED_PUBLICATION_LIMIT = 16;
    const activeById = new Map();

    // Same rule as Draft.stateVersionOf (a lifecycle integer is never coerced from a
    // string/NaN). Kept local so wire validation does not depend on the Draft module loading.
    function lifecycleVersion(value) {
      return typeof value === 'number' && Number.isInteger(value) && value >= 0
        && value <= Number.MAX_SAFE_INTEGER ? value : null;
    }

    function isCanonicalState(state) {
      return !!DraftApi
        ? (Object.prototype.hasOwnProperty.call(DraftApi.SERVER_STATE_PROJECTION || {}, state) || state === 'submitted')
        : true;
    }

    // Same non-coerced positive-safe-integer rule as Draft.isHintSequence.
    function isHintSequence(value) {
      return typeof value === 'number' && Number.isInteger(value) && value > 0
        && value <= Number.MAX_SAFE_INTEGER;
    }

    // The verified private continuity key, supplied by the caller (the runtime glue derives
    // it from the serving instance id + session id) so proof persistence does not depend on the
    // lifetime knowing anything about identity.
    function continuityKeyFor(id) {
      return typeof options.continuityKey === 'function' ? String(options.continuityKey(id) || '') : '';
    }

    function uploadsOf(context) {
      let map = imageUploads.get(context);
      if (!map) { map = new Map(); imageUploads.set(context, map); }
      return map;
    }

    function disposeImageUpload(reservation) {
      if (!reservation || reservation.disposed) return;
      reservation.disposed = true;
      reservation.snapshot = null;
      reservation.hint = null;
      const map = imageUploads.get(reservation.context);
      if (map && map.get(reservation.clientId) === reservation) map.delete(reservation.clientId);
    }

    function current(context) {
      try {
        return Boolean(context && !context.retired && access &&
          typeof access.isCurrent === 'function' && access.isCurrent(context.lease) === true &&
          sessions && sessions.get(context.id) === context.session &&
          context.session._terminalAttachmentDraft === context.draft);
      } catch (_) { return false; }
    }

    function dispose(context) {
      if (!context || context.retired) return;
      context.retired = true;
      if (activeById.get(context.id) === context) activeById.delete(context.id);
      const ownedTimers = timers.get(context);
      if (ownedTimers) {
        const records = [...ownedTimers.values()];
        ownedTimers.clear();
        for (const record of records) {
          if (record.handle !== null) options.clearTimeout(record.handle);
        }
      }
      const ownedRequests = requests.get(context);
      if (ownedRequests) {
        const controllers = [...ownedRequests];
        ownedRequests.clear();
        for (const controller of controllers) controller.abort();
      }
      // Retiring/replacing an owner discards all retained early evidence and clears the
      // persisted write proof BEFORE the draft becomes unreachable (an in-app
      // retirement is revocation; a fresh authorized reload is a different context).
      const uploads = imageUploads.get(context);
      if (uploads) {
        for (const reservation of [...uploads.values()]) disposeImageUpload(reservation);
        uploads.clear();
      }
      // Same rule for a publication retained for an attachment this context had no row for: an
      // in-app retirement is revocation, not a licence to keep applying server truth to a dead
      // draft (the map is keyed by the context, so this also drops the last reference early).
      const retainedUnmatched = unmatchedPublications.get(context);
      if (retainedUnmatched) retainedUnmatched.clear();
      const attachments = context.draft && Array.isArray(context.draft.attachments)
        ? context.draft.attachments : [];
      for (const attachment of attachments) {
        if (!attachment) continue;
        delete attachment.verifiedProviderWrite;
        attachment._providerWriteObserved = false;
      }
    }

    function bind(id, session, draft, lease) {
      if (!draft || typeof draft !== 'object' || !access || !sessions ||
          typeof access.isCurrent !== 'function' || typeof access.registerDisposer !== 'function' ||
          access.isCurrent(lease) !== true || sessions.get(id) !== session ||
          session._terminalAttachmentDraft !== draft) return null;
      const prior = contexts.get(draft);
      if (prior) return current(prior) ? prior : null;
      const active = activeById.get(id);
      if (active) {
        if (current(active)) return null;
        dispose(active);
      }
      const context = { id, session, draft, lease, retired: false };
      timers.set(context, new Map());
      requests.set(context, new Set());
      if (access.registerDisposer(lease, () => dispose(context)) !== true) {
        dispose(context);
        return null;
      }
      contexts.set(draft, context);
      activeById.set(id, context);
      return context;
    }

    function capture(id, session, draft) {
      if (!access || typeof access.capture !== 'function' || !sessions || sessions.get(id) !== session) return null;
      const lease = access.capture();
      if (!lease || access.isCurrent(lease) !== true) return null;
      const context = contexts.get(draft);
      return context && context.lease === lease && current(context) ? context : null;
    }

    function createDraft(id, session, create) {
      if (!access || typeof access.capture !== 'function' || !sessions || sessions.get(id) !== session ||
          typeof create !== 'function') return null;
      const lease = access.capture();
      if (!lease || access.isCurrent(lease) !== true || sessions.get(id) !== session) return null;
      const draft = create();
      if (!draft || typeof draft !== 'object' || sessions.get(id) !== session) return null;
      session._terminalAttachmentDraft = draft;
      return bind(id, session, draft, lease);
    }

    function request(context, start) {
      if (!current(context) || typeof start !== 'function') return Promise.resolve(null);
      const controller = new AbortController();
      registerRequest(context, controller);
      let operation;
      try { operation = start(controller.signal); }
      catch (error) { operation = Promise.reject(error); }
      return Promise.resolve(operation).finally(() => releaseRequest(context, controller));
    }

    // An upload controller is registered BEFORE dispatch and released in `finally`, so
    // owner retirement/replacement aborts the SAME controller explicit cancellation uses.
    function registerRequest(context, controller) {
      const owned = context && requests.get(context);
      if (!current(context) || !owned || !controller || typeof controller.abort !== 'function') return false;
      owned.add(controller);
      return true;
    }

    function releaseRequest(context, controller) {
      const owned = context && requests.get(context);
      if (!owned || !controller) return;
      owned.delete(controller);
    }

    // Reserve the upload by its existing clientId BEFORE dispatch. A reservation
    // is pure ownership -- no publication is visible through it until finishImageUpload verifies
    // the durable ID. Unknown request IDs allocate nothing (lookups never create).
    function reserveImageUpload(context, attachment) {
      if (!current(context) || !attachment || !attachment.clientId) return null;
      // A reservation is only ever made for an attachment that is really in the
      // CAPTURED context's draft -- membership in some retired array is not ownership.
      const attachments = context.draft && Array.isArray(context.draft.attachments)
        ? context.draft.attachments : [];
      if (!attachments.includes(attachment)) return null;
      const map = uploadsOf(context);
      const clientId = String(attachment.clientId);
      const existing = map.get(clientId);
      if (existing && !existing.disposed && existing.attachment === attachment) return existing;
      if (existing) disposeImageUpload(existing);
      const reservation = {
        context, clientId, attachment, snapshot: null, hint: null, verified: false, disposed: false,
      };
      // Self-contained disposal handle: the attachment holds only the reservation, so every
      // removal path (cancel, dismiss, submit-guard discard, session teardown) can drop the
      // retained evidence without reaching back through the context.
      reservation.dispose = function disposeReservation() { disposeImageUpload(reservation); };
      map.set(clientId, reservation);
      return reservation;
    }

    function imageUploadReservation(context, clientId) {
      if (!current(context) || !clientId) return null;
      const reservation = uploadsOf(context).get(String(clientId));
      if (reservation && !context.draft.attachments.includes(reservation.attachment)) disposeImageUpload(reservation);
      return reservation && !reservation.disposed ? reservation : null;
    }

    // Read-only observability for the bounded-work contract ("retained count remains 0").
    // Never allocates: an unknown/retired context reports 0.
    function imageUploadCount(context) {
      if (!current(context)) return 0;
      const map = imageUploads.get(context);
      return map ? map.size : 0;
    }

    // Match the hint to ITS snapshot's attempt and keep the MAXIMUM sequence with
    // that sequence's wait diagnostic (a reordered lower sequence must not lower the watermark, or
    // a later medium sequence would overwrite the newest reason). `true` OR-merges for the exact
    // attempt only.
    function _retainedHint(current, hint, version, attemptId) {
      if (!hint || typeof hint !== 'object') return current;
      if (lifecycleVersion(hint.stateVersion) !== version) return current;
      if (String(hint.deliveryAttemptId || '') !== String(attemptId || '')) return current;
      if (!isHintSequence(hint.hintSequence)) return current;
      if (!current) return { ...hint };
      const next = { ...current };
      const currentSequence = isHintSequence(current.hintSequence) ? current.hintSequence : 0;
      if (hint.hintSequence > currentSequence) {
        next.hintSequence = hint.hintSequence;
        next.waitReason = hint.waitReason;
      }
      if (hint.providerWriteObserved === true) next.providerWriteObserved = true;
      return next;
    }

    // Bounded retention: at most the highest complete canonical snapshot plus one
    // ordered hint per active reservation. Never rendered, never used to release input.
    function retainImagePublication(context, reservation, snapshot, hint) {
      if (!current(context) || !reservation || reservation.disposed || reservation.context !== context) return false;
      if (!context.draft.attachments.includes(reservation.attachment)
        || imageUploads.get(context)?.get(reservation.clientId) !== reservation) return false;
      if (!snapshot || typeof snapshot !== 'object') return false;
      if (String(snapshot.clientRequestId || '') !== reservation.clientId) return false;
      if (!DraftApi || !DraftApi.validateServerSnapshot(snapshot, {
        sessionId: context.id, clientRequestId: reservation.clientId,
        attachmentId: String(reservation.attachment.attachmentId || ''),
        ownerHostId: String(reservation.attachment.ownerHostId || ''),
      }).ok) return false;
      const version = lifecycleVersion(snapshot.stateVersion);
      if (version === null || !isCanonicalState(String(snapshot.state || ''))) return false;
      const attemptId = String(snapshot.deliveryAttemptId || '');
      const retained = reservation.snapshot;
      const retainedVersion = retained ? lifecycleVersion(retained.stateVersion) : null;
      if (!retained || retainedVersion === null || version > retainedVersion) {
        const copy = {};
        for (const key of Object.keys(snapshot)) {
          if (key === 'hint' || key === 'type' || key === 'timestamp') continue;
          copy[key] = snapshot[key];
        }
        reservation.snapshot = copy;
        reservation.conflict = null;
        reservation.hint = _retainedHint(null, hint, version, attemptId);
        return true;
      }
      if (version === retainedVersion) {
        if (!DraftApi.canonicalSnapshotsEqual(retained, snapshot)) {
          reservation.conflict = { stateVersion: version };
          return false;
        }
        reservation.hint = _retainedHint(reservation.hint, hint, version, attemptId);
      }
      return true;
    }

    function unmatchedPublicationsOf(context) {
      let map = unmatchedPublications.get(context);
      if (!map) { map = new Map(); unmatchedPublications.set(context, map); }
      return map;
    }

    // A client that has never seen this draft before -- the normal shape after a page reload, or a
    // second tab opened on a session with a durable draft -- learns its rows from the restore LIST,
    // but the server starts publishing the moment the row commits. A publication that arrives
    // before that list has been applied therefore has NO row to join (`onTerminalImageDraftState`'s
    // correlation finds nothing), and dropping it there left the restored chip frozen on the list's
    // OLDER state -- typically `delivery_pending` -> 'attaching' -- while the terminal publication
    // had in fact already arrived, so the chip showed "Attached ✓" (from the local client hint) over
    // `data-status="attaching"` forever. Retain it instead, fenced by the CAPTURED context (session)
    // and the publication's own durable attachment id, and consume it exactly once from the restore
    // that creates the row.
    //
    // The list stays the EXISTENCE authority: an attachment the server never lists never gains a
    // row, so a retained publication can never resurrect a chip the user dismissed or one that was
    // retired by a submitted snapshot. Identity is validated here with what is honestly known
    // without a row (session + durable id); the restore re-validates the full identity (owner,
    // and for a local row its request id) before adopting.
    function retainUnmatchedPublication(context, snapshot, hint) {
      if (!current(context) || !snapshot || typeof snapshot !== 'object') return false;
      const version = lifecycleVersion(snapshot.stateVersion);
      if (version === null || !isCanonicalState(String(snapshot.state || ''))) return false;
      const attachmentId = String(snapshot.attachmentId || '');
      if (!attachmentId) return false;
      if (!DraftApi || !DraftApi.validateServerSnapshot(snapshot, {
        sessionId: context.id, attachmentId, ownerHostId: String(snapshot.ownerHostId || ''),
      }).ok) return false;
      const map = unmatchedPublicationsOf(context);
      const retained = map.get(attachmentId);
      if (retained && version < retained.version) return true;
      if (retained && version === retained.version
        && DraftApi.canonicalSnapshotsEqual(retained.snapshot, snapshot)) return true;
      const copy = {};
      for (const key of Object.keys(snapshot)) {
        if (key === 'hint' || key === 'type' || key === 'timestamp') continue;
        copy[key] = snapshot[key];
      }
      map.delete(attachmentId);
      map.set(attachmentId, {
        snapshot: copy,
        hint: _retainedHint(null, hint, version, String(snapshot.deliveryAttemptId || '')),
        version,
      });
      while (map.size > UNMATCHED_PUBLICATION_LIMIT) {
        const oldest = map.keys().next();
        if (oldest.done) break;
        map.delete(oldest.value);
      }
      return true;
    }

    // Read-only observability for the bounded-work contract: never allocates, reports 0 for an
    // unknown/retired context.
    function unmatchedPublicationCount(context) {
      if (!current(context)) return 0;
      const map = unmatchedPublications.get(context);
      return map ? map.size : 0;
    }

    // The consuming half, called from `mergeServerSnapshot` once the restore list has given the
    // attachment a row: the retained publication is newer server truth for that durable id, so it
    // is ADOPTED (never a local transition) under the restore's own identity envelope. Consumed
    // exactly once -- the entry is dropped whether or not it was newer than the list row -- so a
    // later restore cannot replay it. Returns whether the row changed.
    function applyUnmatchedPublication(context, attachment, identity) {
      if (!current(context) || !attachment) return false;
      const attachmentId = String(attachment.attachmentId || '');
      if (!attachmentId) return false;
      const map = unmatchedPublications.get(context);
      const retained = map && map.get(attachmentId);
      if (!retained) return false;
      map.delete(attachmentId);
      const rowVersion = DraftApi && typeof DraftApi.stateVersionOf === 'function'
        ? DraftApi.stateVersionOf(attachment.stateVersion) : null;
      if (rowVersion !== null && retained.version <= rowVersion) return false;
      return DraftApi.adoptServerSnapshot(context.draft, attachment.clientId, retained.snapshot,
        retained.hint, { ...identity, attachmentId }) === true;
    }

    // Choose the newest VALID canonical snapshot among the verified
    // HTTP metadata, the retained publication and the already-adopted watermark; bind the verified
    // durable ID and adopt atomically. Outcomes (callers never guess whether a rejection is the
    // legacy path):
    //   { outcome: 'adopted' }   - the row now reflects the newest valid snapshot
    //   { outcome: 'unchanged' } - the row already holds that version (or newer): keep local state
    //   { outcome: 'legacy' }    - no versioned publication exists at all: run the caller's old
    //                              local ready transition
    //   { outcome: 'rejected' }  - an owned, versioned publication was refused (invalid/conflict/
    //                              identity mismatch/retired attachment): never markReady
    function finishImageUpload(context, reservation, verifiedUploadMetadata) {
      if (!current(context) || !reservation || reservation.disposed || reservation.context !== context) {
        return { outcome: 'rejected', changed: false, reason: 'no-reservation-scope' };
      }
      const verifiedId = String((verifiedUploadMetadata && verifiedUploadMetadata.attachmentId) || '');
      if (!verifiedId) return { outcome: 'rejected', changed: false, reason: 'missing-verified-id' };
      const draft = context.draft;
      const attachments = draft && Array.isArray(draft.attachments) ? draft.attachments : [];
      const attachment = attachments.includes(reservation.attachment) ? reservation.attachment : null;
      if (!attachment) {
        disposeImageUpload(reservation);
        return { outcome: 'rejected', changed: false, reason: 'attachment-retired' };
      }
      const identity = {
        sessionId: context.id,
        clientRequestId: reservation.clientId,
        attachmentId: verifiedId,
        ownerHostId: String(attachment.ownerHostId || ''),
        continuityKey: continuityKeyFor(context.id),
      };
      if (attachment.attachmentId && String(attachment.attachmentId) !== verifiedId) {
        // The server bound a different durable ID to this request: the retained evidence is not
        // ours (owner/request mismatch), so it is discarded rather than guessed, and no local
        // ready transition may run over the row.
        reservation.snapshot = null;
        reservation.hint = null;
        disposeImageUpload(reservation);
        attachment._serverIdentityMismatch = verifiedId;
        return { outcome: 'rejected', changed: false, reason: 'verified-id-mismatch' };
      }
      reservation.verified = true;
      const candidates = [];
      const httpPayload = verifiedUploadMetadata || {};
      const hasHttpVersion = Object.prototype.hasOwnProperty.call(httpPayload, 'stateVersion');
      const publications = [{ source: 'http', snapshot: httpPayload, hint: null }];
      if (reservation.snapshot) publications.push({ source: 'retained', snapshot: reservation.snapshot, hint: reservation.hint });
      for (const publication of publications) {
        if (!Object.prototype.hasOwnProperty.call(publication.snapshot, 'stateVersion')) continue;
        const validation = DraftApi && typeof DraftApi.validateServerSnapshot === 'function'
          ? DraftApi.validateServerSnapshot(publication.snapshot, identity) : { ok: false };
        if (validation.ok) candidates.push({ ...publication, version: validation.version });
      }
      const watermark = lifecycleVersion(attachment.stateVersion);
      let result = { outcome: 'legacy', changed: false };
      if (candidates.length) {
        candidates.sort((a, b) => b.version - a.version);
        const winner = candidates[0];
        const peers = candidates.filter(candidate => candidate.version === winner.version);
        if (reservation.conflict?.stateVersion === winner.version
          || peers.some(candidate => !DraftApi.canonicalSnapshotsEqual(candidate.snapshot, winner.snapshot))) {
          disposeImageUpload(reservation);
          return { outcome: 'rejected', changed: false, reason: 'publication-conflict' };
        }
        let mergedHint = null;
        for (const peer of peers) mergedHint = _retainedHint(mergedHint, peer.hint,
          winner.version, winner.snapshot.deliveryAttemptId);
        // Adoption validates identity and canonical equality even at the existing watermark.
        // It also accepts an equal-version ordered hint without re-projecting canonical state.
        const changed = DraftApi.adoptServerSnapshot(draft, attachment.clientId,
          winner.snapshot, mergedHint, identity);
        const refused = attachment._serverSnapshotInvalid || attachment._serverSnapshotConflict || attachment._serverIdentityMismatch;
        result = refused
          ? { outcome: 'rejected', changed: false, reason: 'publication-refused', source: winner.source }
          : { outcome: changed ? 'adopted' : 'unchanged', changed, source: winner.source };
        // A stale HTTP receipt has no authority over the newer display preview. Retained/list
        // raw previews are decorated by the caller's current verified token, never an old body.
        if (!refused && winner.source === 'http' && winner.version >= (watermark === null ? -1 : watermark)) {
          attachment.previewUrl = httpPayload.displayPreviewUrl || httpPayload.previewUrl;
        }
      } else if (hasHttpVersion || reservation.snapshot) {
        result = { outcome: 'rejected', changed: false, reason: 'invalid-publication' };
      } else if (watermark !== null) {
        result = { outcome: 'rejected', changed: false, reason: 'unversioned-publication' };
      }
      disposeImageUpload(reservation);
      return result;
    }

    function resetImageHints() {
      for (const context of activeById.values()) {
        if (!current(context)) continue;
        for (const attachment of context.draft.attachments || []) delete attachment._hintSequence;
        for (const reservation of imageUploads.get(context)?.values() || []) reservation.hint = null;
      }
    }

    function attachmentCurrent(context, id, draft, attachment) {
      return !context || (current(context) && context.id === id && context.draft === draft &&
        (!attachment || context.draft.attachments.includes(attachment)));
    }

    async function fetchWithRetry(fetchFn, url, requestOptions, retryOptions = {}) {
      const attempts = Math.max(1, Number(retryOptions.attempts || 3));
      const isCurrent = typeof retryOptions.isCurrent === 'function' ? retryOptions.isCurrent : () => true;
      let lastError = null;
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        if (isCurrent() !== true) return null;
        try {
          const response = await fetchFn(url, requestOptions);
          if (isCurrent() !== true) return null;
          if (response.ok || response.status < 500 || attempt === attempts) return response;
          lastError = new Error('HTTP ' + response.status);
        } catch (error) {
          if (requestOptions?.signal?.aborted || error?.name === 'AbortError') throw error;
          if (isCurrent() !== true) return null;
          lastError = error;
          if (attempt === attempts) throw error;
        }
        if (isCurrent() !== true) return null;
        await new Promise(resolve => (options.setTimeout || setTimeout)(resolve,
          Math.min(1000, 150 * Math.pow(2, attempt - 1))));
        if (isCurrent() !== true) return null;
      }
      throw lastError || new Error('Request failed');
    }

    // A DELETE is owned by its captured root. Aborting it does not undo server-side work.
    async function deleteServerDraft({ id, attachment, options = {}, context, token, retry, isCurrent }) {
      const live = () => Boolean(context) && contexts.get(context.draft) === context
        && current(context) && context.id === id && (typeof isCurrent !== 'function' || isCurrent() === true);
      if (!live()) return false;
      const clientId = String(attachment?.clientId || '');
      const attachmentId = String(attachment?.attachmentId || '');
      const etag = String(attachment?.etag || '');
      const base = '/api/sessions/' + encodeURIComponent(id) + '/image-drafts';
      const requestToken = encodeURIComponent(String(token || ''));
      let url;
      let headers;
      if (!attachmentId) {
        if (!options.cancelRequest || !clientId) return true;
        url = base + '?request_id=' + encodeURIComponent(clientId) + '&purge=1&token=' + requestToken;
      } else {
        url = base + '/' + encodeURIComponent(attachmentId) + '?token=' + requestToken
          + (options.purge === true ? '&purge=1' : '');
        headers = etag ? { 'If-Match': etag } : {};
      }
      if (typeof retry !== 'function') return false;
      try {
        const result = await request(context, async signal => {
          if (!live()) return false;
          const response = await retry(url, { method: 'DELETE', ...(headers ? { headers } : {}), signal },
            { attempts: 3, isCurrent: live });
          if (!response || !live()) return false;
          if (!response.ok && response.status !== 404) throw new Error('HTTP ' + response.status);
          if (!attachmentId && response.status !== 404) {
            const acknowledgement = await response.json();
            return live() && acknowledgement?.dispatchCancelled === true;
          }
          return true;
        });
        return result === true && live();
      } catch (error) {
        if (!live()) return false;
        throw error;
      }
    }

    async function completeDelivery({ id, attachment, attemptId, outcome, reason, providerOrdinal, diagnostics,
      context, token, getToken, fetchFn, retry }) {
      const isCurrent = () => attachmentCurrent(context, id, context && context.draft, attachment);
      const url = '/api/sessions/' + encodeURIComponent(id) + '/image-drafts/' +
        encodeURIComponent(attachment.attachmentId) + '/delivery?token=' + encodeURIComponent(token);
      const requestOptions = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'If-Match': attachment.etag },
        body: JSON.stringify({
          attemptId, outcome, reason: reason || '',
          ...(Number.isInteger(providerOrdinal) && providerOrdinal > 0 ? { providerOrdinal } : {}),
          ...(diagnostics || {}),
        }),
      };
      const consume = async signal => {
        if (!isCurrent()) return null;
        const response = await retry(url, { ...requestOptions, ...(signal ? { signal } : {}) }, {
          attempts: 3, ...(context ? { isCurrent } : {}),
        });
        if (!response || !isCurrent()) return null;
        const data = await response.json().catch(() => ({}));
        if (!isCurrent()) return null;
        if (!response.ok) throw new Error(data.error || 'Could not confirm image delivery');
        return data;
      };
      const data = context ? await request(context, consume) : await consume(null);
      if (!isCurrent() || !data) return null;
      const previewToken = context ? token : (typeof getToken === 'function' ? getToken() : token);
      return {
        ...data,
        previewUrl: data.previewUrl
          ? data.previewUrl + (data.previewUrl.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(previewToken)
          : attachment.previewUrl,
      };
    }

    async function readDraftImage({ id, attachmentId, context, token, getToken, fetchFn }) {
      const isCurrent = () => !context || (current(context) && context.id === id);
      const url = '/api/sessions/' + encodeURIComponent(id) + '/image-drafts?token=' + encodeURIComponent(token);
      const consume = async signal => {
        if (!isCurrent()) return null;
        const response = signal ? await fetchFn(url, { signal }) : await fetchFn(url);
        if (!isCurrent() || !response.ok) return null;
        const data = await response.json().catch(() => ({}));
        if (!isCurrent()) return null;
        const item = (data.images || []).find(candidate => candidate && candidate.attachmentId === attachmentId);
        if (!item || !isCurrent()) return null;
        const previewToken = context ? token : (typeof getToken === 'function' ? getToken() : token);
        return {
          ...item,
          previewUrl: item.previewUrl
            ? item.previewUrl + (item.previewUrl.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(previewToken)
            : '',
        };
      };
      return context ? request(context, consume) : consume(null);
    }

    function schedule(context, slot, callback, delay) {
      if (!current(context) || typeof callback !== 'function') return false;
      const owned = timers.get(context);
      const previous = owned.get(slot);
      if (previous && previous.handle !== null) options.clearTimeout(previous.handle);
      const record = { handle: null };
      owned.set(slot, record);
      record.handle = options.setTimeout(() => {
        if (owned.get(slot) !== record) return;
        owned.delete(slot);
        if (current(context)) callback(context);
      }, delay);
      return true;
    }

    function clear(context, slot) {
      const owned = context && timers.get(context);
      const record = owned && owned.get(slot);
      if (!record) return false;
      owned.delete(slot);
      if (record.handle !== null) options.clearTimeout(record.handle);
      return true;
    }

    function mergeServerSnapshot(context, items, token, Draft) {
      if (!current(context) || !Draft) return null;
      const draft = context.draft;
      // Display-only decoration: the raw server URL is what adoption compares
      // (`canonicalPreviewUrl`); the token-decorated value is local display metadata.
      const previewUrlFor = item => (item.previewUrl
        ? item.previewUrl + (item.previewUrl.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(token)
        : '');
      const byServerId = new Map(draft.attachments
        .filter(item => item && item.attachmentId)
        .map(item => [item.attachmentId, item]));
      const attachAfterRestore = [];
      for (const item of (items || [])) {
        if (!current(context)) return null;
        const serverId = String(item.attachmentId || '');
        const requestId = String(item.clientRequestId || '');
        const version = typeof Draft.stateVersionOf === 'function' ? Draft.stateVersionOf(item.stateVersion) : null;
        if (version === null && Object.prototype.hasOwnProperty.call(item, 'stateVersion')) continue;
        // An attachment retired by a submitted snapshot is never resurrected by a
        // list/WS restore, and a publication that belongs to a local request is joined to that
        // request instead of being re-created as a second `server_` chip.
        if (serverId && typeof Draft.isRetiredSubmitted === 'function' && Draft.isRetiredSubmitted(draft, serverId)) {
          continue;
        }
        let existing = byServerId.get(serverId) || null;
        if (!existing && requestId) {
          existing = draft.attachments.find(row => row && row.clientId === requestId) || null;
        }
        if (version !== null) {
          const pendingUpload = existing && imageUploadReservation(context, existing.clientId);
          if (pendingUpload && pendingUpload.attachment === existing && !pendingUpload.verified) {
            retainImagePublication(context, pendingUpload, item, item.hint);
            continue;
          }
          // Trusted authority only: the session comes from the captured
          // context, the attachment id from the row being adopted. A row that came from a LOCAL
          // upload additionally pins its own request id/owner; a `server_` row synthesized from
          // this very list has no local request to compare against.
          const localRequest = existing && !String(existing.clientId || '').startsWith('server_');
          const identity = {
            attachmentId: String((existing && existing.attachmentId) || serverId),
            sessionId: context.id,
            ownerHostId: String(existing && existing.ownerHostId || item.ownerHostId || ''),
            ...(localRequest ? { clientRequestId: String(existing.clientId) } : {}),
            continuityKey: continuityKeyFor(context.id),
          };
          if (!Draft.validateServerSnapshot(item, identity).ok) continue;
          if (existing) {
            Draft.adoptServerSnapshot(draft, existing.clientId, item, null, identity);
            if (existing._serverSnapshotInvalid || existing._serverSnapshotConflict
              || existing._serverIdentityMismatch || existing._serverSnapshotStale !== undefined) continue;
            // A publication that arrived before this restore gave the attachment a row is
            // NEWER server truth for the same durable id, so it is adopted before the row is
            // decorated/published rather than being lost to the ordering.
            applyUnmatchedPublication(context, existing, identity);
            const rawPreview = existing.canonicalPreviewUrl;
            if (typeof rawPreview === 'string') existing.previewUrl = previewUrlFor({ previewUrl: rawPreview });
            Draft.reactivateWriteProof(existing, { ...identity, deliveryAttemptId: String(existing.deliveryAttemptId || '') });
            if (existing.status === 'ready' && item.state === 'ready') attachAfterRestore.push(existing);
          } else {
            const added = Draft.addUploading(draft, {
              clientId: 'server_' + serverId, ownerHostId: item.ownerHostId,
              providerOrder: Number(item.ordinal || 0), createdAt: Date.parse(item.createdAt || '') || Date.now(),
            });
            if (!Draft.adoptServerSnapshot(draft, added.clientId, item, null, identity)) {
              Draft.removeAttachment(draft, added.clientId);
              continue;
            }
            // The restore is the ONLY writer of a `server_` row, and the row now exists: this is
            // where a publication retained while it was missing is consumed.
            applyUnmatchedPublication(context, added, identity);
            added.previewUrl = previewUrlFor({ previewUrl: added.canonicalPreviewUrl });
            byServerId.set(serverId, added);
            if (added.status === 'ready' && item.state === 'ready') attachAfterRestore.push(added);
          }
          continue;
        }
        // Legacy unversioned list row: unchanged local transitions.
        const existingLegacy = byServerId.get(serverId) || null;
        const metadata = {
          ...item,
          previewUrl: previewUrlFor(item),
          ...(item.deliveryConfirmed && Number(item.ordinal) > 0 ? {
            providerOrdinal: Number(item.ordinal),
            providerLabel: '[Image #' + Number(item.ordinal) + ']',
            label: '[Image #' + Number(item.ordinal) + ']',
          } : {}),
        };
        // A hydration snapshot may arrive after WS has advanced the same row. Only a
        // still-ready local row can accept its older server metadata.
        if (existingLegacy && existingLegacy.status === 'ready') {
          Object.assign(existingLegacy, metadata);
          if (item.state === 'ready') existingLegacy.status = 'ready';
          else if (item.state === 'attached') existingLegacy.status = 'attached';
          else if (item.state === 'unconfirmed' || item.state === 'delivery_pending') {
            existingLegacy.status = 'unconfirmed';
            existingLegacy.error = null;
            existingLegacy._unconfirmedBaseline = null;
          } else if (item.state === 'frozen') {
            existingLegacy.status = 'indeterminate';
            existingLegacy.error = item.stateReason || 'Image submission was interrupted';
          } else {
            existingLegacy.status = 'failed';
            existingLegacy.error = item.stateReason || 'Image delivery was interrupted. Retry or remove it.';
          }
          if (item.state === 'ready') attachAfterRestore.push(existingLegacy);
        } else if (!existingLegacy) {
          const added = Draft.addUploading(context.draft, {
            clientId: 'server_' + item.attachmentId, ownerHostId: item.ownerHostId,
            providerOrder: Number(item.ordinal || 0), createdAt: Date.parse(item.createdAt || '') || Date.now(),
          });
          Draft.markReady(context.draft, added.clientId, metadata);
          if (item.state === 'attached') Draft.markAttached(context.draft, added.clientId, metadata);
          else if (item.state === 'ready') attachAfterRestore.push(added);
          else if (item.state === 'unconfirmed' || item.state === 'delivery_pending') {
            Draft.beginAttachment(context.draft, added.clientId);
            Draft.markUnconfirmed(context.draft, added.clientId, metadata);
          } else Draft.markFailed(context.draft, added.clientId,
            item.stateReason || 'Image delivery was interrupted. Retry or remove it.');
        }
      }
      return current(context) ? attachAfterRestore : null;
    }

    return Object.freeze({ capture, createDraft, current, attachmentCurrent, retire: dispose, request,
      fetchWithRetry, completeDelivery, readDraftImage, schedule, clear, mergeServerSnapshot, deleteServerDraft,
      registerRequest, releaseRequest, reserveImageUpload, imageUploadReservation,
      retainImagePublication, finishImageUpload, resetImageHints, disposeImageUpload, imageUploadCount,
      retainUnmatchedPublication, applyUnmatchedPublication, unmatchedPublicationCount });
  }

  return Object.freeze({ createRootDraftLifetime });
});
