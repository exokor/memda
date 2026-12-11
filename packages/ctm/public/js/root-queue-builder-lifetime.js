'use strict';

(function exposeRootQueueBuilderLifetime(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMRootQueueBuilderLifetime = api;
})(typeof window !== 'undefined' ? window : globalThis, function createApi() {
  function createRootQueueBuilderLifetime(options = {}) {
    const getAccess = options.getAccess;
    const sessions = options.sessions;
    const getView = options.getView;
    const getToken = options.getToken;
    const setTimeoutFn = options.setTimeout || setTimeout;
    const clearTimeoutFn = options.clearTimeout || clearTimeout;
    const identities = new WeakMap();
    const responseControllers = new WeakMap();
    const leaseRegistries = new WeakMap();
    const cleanupFailures = [];
    let droppedCleanupFailures = 0;
    // Exactly ONE replacement gesture per session at a time. Both the
    // row's ↻ and the tray's recovery reach resendItem, and a double click runs it twice
    // before either await returns. The second run must be refused HERE -- before the
    // async verify and before the ID deletion below -- because sendQueueFromPanel's
    // _qpManualSendInFlight is only consulted after the old identity is already gone, so
    // it cannot stop the second gesture from minting a second replacement. A lock whose
    // owner has retired or gone stale is reclaimed instead of blocking forever.
    let resendGesture = null;
    // One in-flight resolveImageUpload call per session. While a queue image
    // upload is being resolved the item's owner must not be retired by a draft revalidate,
    // so the count is held from the moment ownership is granted until that call's own
    // `finally` releases it (and tells the page the reload may proceed).
    const uploadCounts = new Map(); // sessionId -> in-flight resolveImageUpload calls

    function uploadsInFlight(id) { return uploadCounts.get(id) || 0; }

    function rememberCleanupFailure(phase) {
      if (cleanupFailures.length < 8) cleanupFailures.push(phase);
      else droppedCleanupFailures = Math.min(9999, droppedCleanupFailures + 1);
    }

    function reportCleanupFailure(phase) {
      rememberCleanupFailure(phase);
      try { options.onCleanupError?.(phase); }
      catch (error) { rememberCleanupFailure('cleanup-reporter'); }
    }

    function runSignalCleanup(context, cleanup, phase) {
      if (!cleanup || !context.signalCleanups.delete(cleanup)) return false;
      try { cleanup(); }
      catch (error) { reportCleanupFailure(phase); }
      return true;
    }

    function cleanupDiagnostics() {
      return Object.freeze({ phases: Object.freeze(cleanupFailures.slice()), dropped: droppedCleanupFailures });
    }

    function track(context) {
      let registry = leaseRegistries.get(context.lease);
      if (!registry) {
        registry = { contexts: new Set(), owners: new Map(), retiredIdentities: new Set(), disposerRegistered: false };
        leaseRegistries.set(context.lease, registry);
      }
      registry.contexts.add(context);
      const owner = registry.owners.get(context.identity);
      if (!owner || context.seq >= owner.seq) {
        registry.owners.set(context.identity, { id: context.id, identity: context.identity, seq: context.seq });
      }
      if (registry.disposerRegistered) return true;
      const registered = context.access.registerDisposer(context.lease, () => {
        for (const active of [...registry.contexts]) retire(active, false);
        for (const owner of registry.owners.values()) notifyRetired(registry, owner);
      });
      if (registered !== true) {
        registry.contexts.delete(context);
        return false;
      }
      registry.disposerRegistered = true;
      return true;
    }

    function notifyRetired(registry, owner) {
      if (!owner || registry.retiredIdentities.has(owner.identity)) return;
      registry.retiredIdentities.add(owner.identity);
      try { options.onRetire?.(owner); }
      catch (error) { reportCleanupFailure('retirement-callback'); }
    }

    function cleanupOwnedResources(context, retiring = false) {
      for (const controller of context.requests) {
        try { controller.abort(); }
        catch (error) { reportCleanupFailure('request-abort'); }
      }
      for (const [response, record] of [...context.responses]) {
        if (responseControllers.get(response) === record) responseControllers.delete(response);
        context.responses.delete(response);
        context.requests.delete(record.controller);
        runSignalCleanup(context, record.cleanupSignal, 'response-signal-cleanup');
      }
      context.requests.clear();
      for (const cleanup of [...context.signalCleanups]) runSignalCleanup(context, cleanup, 'signal-cleanup');
      if (retiring) {
        for (const cleanup of [...context.retireCleanups]) {
          context.retireCleanups.delete(cleanup);
          try { cleanup(); }
          catch (error) { reportCleanupFailure('retirement-resource-cleanup'); }
        }
      }
      context.retireCleanups.clear();
      for (const record of context.timers.values()) {
        try { clearTimeoutFn(record.handle); }
        catch (error) { reportCleanupFailure('timer-clear'); }
        try { record.cancel?.(); }
        catch (error) { reportCleanupFailure('timer-cancel'); }
      }
      context.timers.clear();
    }

    function identityFor(lease, session) {
      let bySession = identities.get(lease);
      if (!bySession) identities.set(lease, bySession = new WeakMap());
      let identity = bySession.get(session);
      if (!identity) bySession.set(session, identity = Object.freeze({}));
      return identity;
    }

    function ownerCurrent(context) {
      if (!context || context.finished || context.retired || context.stale) return false;
      try {
        if (typeof getAccess !== 'function' || getAccess() !== context.access
          || context.access.isCurrent(context.lease) !== true
          || !sessions || sessions.get(context.id) !== context.session) {
          context.stale = true;
          retire(context);
          return false;
        }
        return true;
      } catch (_) {
        context.stale = true;
        retire(context);
        return false;
      }
    }

    function current(context) {
      if (!ownerCurrent(context)) return false;
      try {
        if (context.viewScoped) {
          const view = getView?.();
          if (!view || view.sessionId !== context.id || view.seq !== context.seq) {
            context.stale = true;
            retire(context);
            return false;
          }
        }
        return true;
      } catch (_) {
        context.stale = true;
        retire(context);
        return false;
      }
    }

    function retire(context, notify = true) {
      if (!context || context.retired) return;
      context.retired = true;
      const registry = leaseRegistries.get(context.lease);
      registry?.contexts.delete(context);
      cleanupOwnedResources(context, true);
      const ownerLost = getAccess?.() !== context.access || context.access.isCurrent(context.lease) !== true
        || sessions?.get(context.id) !== context.session;
      if (ownerLost && notify && registry) notifyRetired(registry, registry.owners.get(context.identity));
      context.items = null;
      context.session = null;
      context.token = '';
    }

    function capture(id, seq, { viewScoped = true } = {}) {
      const access = typeof getAccess === 'function' ? getAccess() : null;
      if (!access || access !== options.window?.CTMRootPrivateAccess
        || typeof access.capture !== 'function' || typeof access.isCurrent !== 'function'
        || typeof access.verifyCurrent !== 'function' || typeof access.registerDisposer !== 'function'
        || !sessions || typeof id !== 'string' || !id) return null;
      const session = sessions.get(id);
      const lease = access.capture();
      if (!session || !lease || access.isCurrent(lease) !== true) return null;
      const context = {
        access, lease, id, seq, session, token: String(typeof getToken === 'function' ? getToken() || '' : ''),
        identity: identityFor(lease, session), viewScoped, requests: new Set(), signalCleanups: new Set(),
        retireCleanups: new Set(),
        timers: new Map(), responses: new Map(), finished: false, retired: false, stale: false,
      };
      if (!current(context) || !track(context)) {
        retire(context);
        return null;
      }
      return context;
    }

    function background(context) {
      if (!current(context)) return null;
      const next = { ...context, viewScoped: false, requests: new Set(), signalCleanups: new Set(), retireCleanups: new Set(),
        timers: new Map(), responses: new Map(), finished: false, retired: false, stale: false };
      if (!track(next)) {
        retire(next);
        return null;
      }
      return next;
    }

    function captureAction(id, seq, onCapture) {
      const view = capture(id, seq);
      if (!view) return null;
      try {
        onCapture?.(view);
        const action = background(view);
        if (!action) { finish(view); return null; }
        return { view, action };
      } catch (_) {
        finish(view);
        return null;
      }
    }

    function fork(context) {
      if (!current(context)) return null;
      const next = { ...context, requests: new Set(), signalCleanups: new Set(), retireCleanups: new Set(),
        timers: new Map(), responses: new Map(), finished: false, retired: false, stale: false };
      if (!track(next)) {
        retire(next);
        return null;
      }
      return next;
    }

    function finish(context) {
      if (!context || context.finished || context.retired) return false;
      context.finished = true;
      const finished = leaseRegistries.get(context.lease)?.contexts.delete(context) || false;
      cleanupOwnedResources(context);
      context.items = null;
      context.session = null;
      context.token = '';
      return finished;
    }

    async function addSelectedPromptToQp(dependencies = {}) {
      if (dependencies.isLoading?.() === true) {
        dependencies.onLoading?.();
        return false;
      }
      const picker = dependencies.getPicker?.();
      const selectedValue = picker?.value;
      const promptId = parseInt(selectedValue, 10);
      if (!picker || !promptId) return false;
      const view = getView?.();
      const items = dependencies.getItems?.();
      if (!view || !Array.isArray(items)) return false;
      const owner = capture(view.sessionId, view.seq);
      if (!owner) return false;
      owner.items = items;
      const stillOriginalView = () => current(owner)
        && dependencies.getItems?.() === items
        && dependencies.getPicker?.() === picker;
      try {
        if (!await verify(owner)) return false;
        const response = await request(owner, dependencies.fetch,
          `/api/prompts/${promptId}?token=${encodeURIComponent(owner.token)}`);
        if (!response || !await verify(owner)
          || dependencies.getItems?.() !== items || dependencies.getPicker?.() !== picker) return false;
        if (!response.ok) {
          release(owner, response);
          throw new Error(`Prompt request failed (${Number(response.status) || 0})`);
        }
        const prompt = await json(owner, response);
        if (!prompt || typeof prompt !== 'object' || !await verify(owner)
          || dependencies.getItems?.() !== items || dependencies.getPicker?.() !== picker) return false;
        const item = dependencies.ensureItemMetadata({
          id: dependencies.createItemId(),
          type: 'prompt',
          promptId,
          title: prompt.title || 'Untitled',
          text: dependencies.promptContentToText(prompt),
          status: 'pending',
          statusUpdatedAt: Date.now(),
          images: (prompt.images || []).map(img => ({
            id: img.id, filename: img.filename, path: img.file_path,
            url: dependencies.imageUrl(img),
          })),
        });
        if (!stillOriginalView()) return false;
        items.push(item);
        dependencies.render();
        if (!stillOriginalView()) return false;
        await dependencies.save(owner);
        if (!stillOriginalView()) return false;
        if (picker.value === selectedValue) picker.value = '';
        return true;
      } catch (error) {
        if (await verify(owner)) {
          try { dependencies.reportError?.(); }
          catch (reportError) { reportCleanupFailure('picker-error-report'); }
        }
        return false;
      } finally {
        finish(owner);
      }
    }

    async function verify(context) {
      if (!current(context)) return false;
      let verified = false;
      try { verified = await context.access.verifyCurrent(context.lease); }
      catch (_) { verified = false; }
      if (verified !== true) {
        context.stale = true;
        retire(context);
        return false;
      }
      return current(context);
    }

    async function request(context, fetchFn, url, requestOptions = {}) {
      if (typeof fetchFn !== 'function' || !await verify(context) || !current(context)) return null;
      const Controller = Object.prototype.hasOwnProperty.call(options, 'AbortController')
        ? options.AbortController : globalThis.AbortController;
      const controller = typeof Controller === 'function' ? new Controller() : null;
      if (controller) context.requests.add(controller);
      let retained = false;
      let cleanupSignal = null;
      try {
        if (!current(context)) return null;
        const init = { ...requestOptions };
        if (!current(context)) return null;
        if (controller) {
          const signal = init.signal;
          const Signal = options.AbortSignal || globalThis.AbortSignal;
          if (signal && Signal?.any) init.signal = Signal.any([signal, controller.signal]);
          else {
            if (signal) {
              const abort = () => controller.abort();
              if (signal.aborted) abort();
              else {
                signal.addEventListener('abort', abort, { once: true });
                cleanupSignal = () => signal.removeEventListener('abort', abort);
                context.signalCleanups.add(cleanupSignal);
              }
            }
            init.signal = controller.signal;
          }
        }
        if (!current(context)) return null;
        const response = await fetchFn(url, init);
        if (!await verify(context) || !current(context)) return null;
        if (controller && response && typeof response === 'object') {
          const record = { controller, cleanupSignal, context };
          responseControllers.set(response, record);
          context.responses.set(response, record);
          retained = true;
        }
        return response;
      } finally {
        if (controller && !retained) {
          if (!current(context) && !controller.signal.aborted) {
            try { controller.abort(); }
            catch (error) { reportCleanupFailure('request-abort'); }
          }
          context.requests.delete(controller);
          runSignalCleanup(context, cleanupSignal, 'request-signal-cleanup');
        }
      }
    }

    function release(context, response) {
      const record = response && responseControllers.get(response);
      if (!record || record.context !== context) {
        const local = context?.responses?.get(response);
        if (local) {
          context.responses.delete(response);
          context.requests.delete(local.controller);
          runSignalCleanup(context, local.cleanupSignal, 'response-signal-cleanup');
        }
        return false;
      }
      responseControllers.delete(response);
      context.responses.delete(response);
      context.requests.delete(record.controller);
      runSignalCleanup(context, record.cleanupSignal, 'response-signal-cleanup');
      return true;
    }

    async function json(context, response, fallback) {
      if (!response) return null;
      try {
        if (!await verify(context) || !current(context)) return null;
        let data;
        try { data = await response.json(); }
        catch (error) {
          if (fallback !== undefined) data = fallback;
          else throw error;
        }
        if (!await verify(context) || !current(context)) return null;
        return data;
      } finally {
        release(context, response);
      }
    }

    async function advanceAcceptedQueue(context, dependencies = {}) {
      const currentOwner = () => current(context) && dependencies.isViewCurrent?.(context) === true;
      const publish = callback => {
        if (!currentOwner()) return false;
        callback?.(context);
        return currentOwner();
      };
      if (!await verify(context) || !currentOwner()) return false;
      const button = dependencies.getButton?.();
      if (button && dependencies.getButton?.() === button) {
        button.disabled = true;
        button.textContent = 'Checking...';
      }
      try {
        const response = await request(context, dependencies.fetch,
          `/api/queues/${encodeURIComponent(context.id)}/next`, {
            method: 'POST', headers: { Authorization: `Bearer ${context.token}` },
          });
        if (!response || !await verify(context) || !currentOwner()) return false;
        if (response.status === 404) {
          release(context, response);
          const synced = await dependencies.sync?.(context);
          if (!await verify(context) || !currentOwner()) return false;
          if (synced) return publish(() => dependencies.toast?.('Queue state refreshed from CTM.', { type: 'info', duration: 1800 }));
          const count = dependencies.reset?.(context) || 0;
          if (!await verify(context) || !currentOwner()) return false;
          return publish(() => dependencies.toast?.(count > 0
            ? 'The accepted queue state was stale. Restored ' + count + ' item' + (count === 1 ? '' : 's') + ' to pending; click Send Next to send again.'
            : 'No durable CTM queue was found for these accepted items. Edit or re-send an item to create a fresh queue.', { type: 'warning' }));
        }
        if (!response.ok) {
          release(context, response);
          throw new Error('Failed to advance queue');
        }
        const data = await json(context, response);
        if (!data || !await verify(context) || !currentOwner() || data.sessionId !== context.id) return false;
        return publish(() => {
          const applied = dependencies.applySnapshot?.(data);
          if (!currentOwner()) return;
          if (applied) {
            dependencies.renderQueueBar?.();
            if (!currentOwner()) return;
            dependencies.handleQueueState?.(data);
          }
          if (!currentOwner()) return;
          if (!dependencies.syncItems?.(data)) dependencies.renderItems?.();
          if (!currentOwner()) return;
          const waiting = data.waitingMessage || data.waitingReason || data.waitingCode;
          dependencies.toast?.(waiting ? String(waiting) : 'Queue advanced', { type: 'info' });
        });
      } catch (_) {
        if (await verify(context) && currentOwner()) dependencies.toast?.('Failed to advance queue: Failed to advance queue', { type: 'error' });
        return false;
      } finally {
        if (currentOwner() && dependencies.getButton?.() === button) {
          if (button) { button.disabled = false; button.textContent = 'Send Next'; }
          dependencies.onFinally?.(context);
        }
      }
    }

    function showManualSendNotice(context, dependencies = {}) {
      if (!current(context)) return false;
      const timerOwner = fork(context);
      if (!timerOwner) return false;
      const notice = { context, timerOwner };
      dependencies.setNotice?.(notice);
      dependencies.setUntil?.(Date.now() + 3000);
      dependencies.render?.();
      return schedule(timerOwner, 'manual-in-flight-notice', owner => {
        try {
          if (dependencies.getNotice?.() !== notice || !current(owner)
            || dependencies.getSession?.() !== context.id) return;
          dependencies.setNotice?.(null);
          dependencies.setUntil?.(0);
          dependencies.render?.();
        } finally { finish(owner); }
      }, 3000);
    }

    async function resendItem(index, dependencies = {}) {
      const sessionId = dependencies.getSessionId?.();
      const captured = captureAction(sessionId, dependencies.getSeq?.(), context => {
        context.items = dependencies.getItems?.();
        context.mode = dependencies.getMode?.();
        context.button = dependencies.getButton?.();
        context.loadingAtClick = dependencies.isLoading?.();
        context.visibleSessionAtClick = dependencies.getVisibleSession?.();
      });
      if (!captured) return false;
      const { view, action } = captured;
      if (resendGesture && resendGesture.sessionId === sessionId && current(resendGesture.action)) {
        finish(action);
        finish(view);
        return false;
      }
      const gesture = { sessionId, action };
      resendGesture = gesture;
      try {
        if (!await verify(action) || !current(action) || action.loadingAtClick === true
          || action.visibleSessionAtClick !== sessionId || !Array.isArray(action.items)
          || !Number.isInteger(index) || index < 0 || index >= action.items.length) return false;
        const item = action.items[index];
        if (!item) return false;
        dependencies.setPending?.(item);
        delete item.lastAttempt;
        delete item._submissionClientMessageId;
        item._forceResend = true;
        dependencies.save?.(action);
        if (current(action) && dependencies.getVisibleSession?.() === sessionId) dependencies.render?.();
        await dependencies.send?.(action, view);
        return true;
      } catch (_) {
        if (current(action) && dependencies.getVisibleSession?.() === sessionId) dependencies.onError?.();
        return false;
      } finally {
        if (resendGesture === gesture) resendGesture = null;
        finish(action);
        finish(view);
      }
    }

    function schedule(context, slot, callback, delay, onCancel) {
      if (!current(context) || typeof callback !== 'function') return false;
      const previous = context.timers.get(slot);
      if (previous) {
        clearTimeoutFn(previous.handle);
        previous.cancel?.();
      }
      const record = { handle: null, cancel: onCancel };
      context.timers.set(slot, record);
      record.handle = setTimeoutFn(() => {
        if (context.timers.get(slot) !== record) return;
        context.timers.delete(slot);
        if (current(context)) callback(context);
      }, delay);
      return true;
    }

    async function resolveImageUpload(id, seq, image, blob, filename, imageContext, dependencies = {}) {
      const owner = capture(id, seq);
      if (!owner) return false;
      const capturedCollection = dependencies.getCollection?.(image);
      const controller = dependencies.getController?.(image);
      const originalRequestId = image?.requestId;
      const originalObjectUrl = image?.objectUrl || '';
      let originalUrlReleased = false;
      let keepOwnerForCleanup = false;
      // The queue builder has exactly one legitimate draft-internal relocation of
      // a held upload: "+ Add during image upload" turns a PENDING INLINE image
      // into the image of a queue ITEM by splicing the very same object out of
      // the inline collection into the item it creates. Ownership follows that
      // object across that transition — and nothing else: the captured owner
      // (root lease, session object and view sequence) must still be current, the
      // relocation must be inline -> item for the IDENTICAL object (never a
      // same-clientId replacement), the inline collection must no longer hold it,
      // and once the pending image is bound to its item any further collection
      // change is a different queue target and grants nothing.
      const initiallyInline = dependencies.isInline?.(image) === true;
      let ownedCollection = Array.isArray(capturedCollection) && capturedCollection.includes(image)
        ? capturedCollection : null;
      let boundItemCollection = null;
      const currentCollection = () => {
        if (!current(owner)) return null;
        const live = dependencies.getCollection?.(image);
        if (!Array.isArray(live) || !live.includes(image)) return null;
        if (live === ownedCollection) return live;
        if (boundItemCollection || !initiallyInline || dependencies.isInline?.(image) === true
          || !ownedCollection || ownedCollection.includes(image)) return null;
        boundItemCollection = live;
        ownedCollection = live;
        return live;
      };
      const releaseOriginalUrl = () => {
        if (!originalObjectUrl || originalUrlReleased) return false;
        originalUrlReleased = true;
        try { dependencies.releaseObjectUrl?.(image, originalObjectUrl); }
        catch (error) { reportCleanupFailure('image-object-url-cleanup'); }
        return true;
      };
      const ownsImage = () => currentCollection() !== null;
      const authorized = async () => {
        if (!await verify(owner)) return false;
        if (ownsImage()) return true;
        releaseOriginalUrl();
        return false;
      };

      if (!ownedCollection) {
        releaseOriginalUrl();
        finish(owner);
        return false;
      }
      owner.retireCleanups.add(releaseOriginalUrl);
      if (controller && typeof controller.abort === 'function') owner.requests.add(controller);

      uploadCounts.set(id, uploadsInFlight(id) + 1);
      try {
        if (!await authorized()) return false;
        if (dependencies.isInline?.(image) !== true) {
          dependencies.save?.(owner);
          if (!ownsImage()) return false;
        }
        if (!await authorized()) return false;

        const uploaded = await dependencies.upload?.(blob, filename, controller?.signal, {
          owner,
          requestId: originalRequestId,
          onChange: async uploadState => {
            if (!await authorized()) return false;
            image.requestId = uploadState.requestId || image.requestId;
            image.progress = Number.isFinite(uploadState.progress) ? uploadState.progress : image.progress;
            image.error = uploadState.reason || '';
            if (uploadState.status === 'failed' || uploadState.status === 'canceled') image.status = 'failed';
            else image.status = 'uploading';
            dependencies.refresh?.(imageContext, owner);
            return ownsImage();
          },
        });
        if (!await authorized()) return false;
        if (!uploaded) return false;
        const readyCollection = currentCollection();
        if (!readyCollection) { releaseOriginalUrl(); return false; }
        dependencies.markReady?.(readyCollection, image.clientId, uploaded);
        if (!ownsImage()) return false;
        image.progress = 1;
        if (image._uploadBlob === blob) delete image._uploadBlob;
        if (image._uploadFilename === filename) delete image._uploadFilename;
        if (image._uploadAbortController === controller) delete image._uploadAbortController;
        if (!await authorized()) return false;
        dependencies.refresh?.(imageContext, owner);
        if (!ownsImage()) return false;
        if (imageContext === 'edit') {
          dependencies.flushEdit?.();
          if (!ownsImage()) return false;
        }
        dependencies.save?.(owner);
        if (!ownsImage()) return false;
        if (originalObjectUrl && image.objectUrl === originalObjectUrl) {
          const scheduled = schedule(owner, 'queue-image-object-url-cleanup', () => {
            try { releaseOriginalUrl(); }
            finally { finish(owner); }
          }, 1000, () => {
            try { releaseOriginalUrl(); }
            finally { finish(owner); }
          });
          if (scheduled) keepOwnerForCleanup = true;
          else releaseOriginalUrl();
        }
        return true;
      } catch (error) {
        if (!await authorized()) return false;
        const failedCollection = currentCollection();
        if (!failedCollection) { releaseOriginalUrl(); return false; }
        const message = error && error.name === 'AbortError'
          ? 'Image upload was cancelled'
          : (error && error.message ? error.message : String(error || 'Attachment upload failed'));
        dependencies.markFailed?.(failedCollection, image.clientId, message);
        if (!ownsImage()) return false;
        image.progress = 0;
        dependencies.refresh?.(imageContext, owner);
        if (!ownsImage()) return false;
        if (dependencies.isInline?.(image) !== true) {
          dependencies.save?.(owner);
          if (!ownsImage()) return false;
        }
        if (error?.name !== 'AbortError') {
          dependencies.toast?.('Image upload failed: ' + message, { type: 'error' });
          if (!ownsImage()) return false;
        }
        return false;
      } finally {
        if (controller) owner.requests.delete(controller);
        if (!keepOwnerForCleanup) finish(owner);
        const left = uploadsInFlight(id) - 1;
        if (left > 0) uploadCounts.set(id, left); else uploadCounts.delete(id);
        try { dependencies.settled?.(); }
        catch (error) { reportCleanupFailure('image-upload-settled'); }
      }
    }

    function clear(context, slot) {
      const record = context?.timers.get(slot);
      if (!record) return false;
      context.timers.delete(slot);
      clearTimeoutFn(record.handle);
      record.cancel?.();
      return true;
    }

    function delay(context, slot, duration) {
      if (!current(context)) return Promise.resolve(false);
      return new Promise(resolve => {
        const previous = context.timers.get(slot);
        if (previous) {
          clearTimeoutFn(previous.handle);
          previous.cancel?.();
        }
        const record = { handle: null, cancel: () => resolve(false) };
        context.timers.set(slot, record);
        record.handle = setTimeoutFn(() => {
          if (context.timers.get(slot) !== record) return;
          context.timers.delete(slot);
          resolve(current(context));
        }, duration);
      });
    }

    async function fetchJsonWithRetry(context, fetchFn, url, retryOptions = {}) {
      const retries = Math.max(0, Number(retryOptions.retries ?? 3));
      const delays = Array.isArray(retryOptions.backoffMs) ? retryOptions.backoffMs : [1000, 2000, 4000];
      const retryOn = retryOptions.retryOn || (status => status === 0 || status >= 500);
      let lastError;
      for (let attempt = 0; attempt <= retries; attempt += 1) {
        let response;
        try {
          const signal = retryOptions.timeoutMs > 0 && globalThis.AbortSignal?.timeout
            ? globalThis.AbortSignal.timeout(retryOptions.timeoutMs) : undefined;
          response = await request(context, fetchFn, url, { ...(signal ? { signal } : {}) });
        } catch (error) {
          if (!current(context)) return null;
          lastError = error;
        }
        if (!response && !lastError) return null;
        if (response?.ok) return json(context, response);
        if (response) {
          release(context, response);
          lastError = Object.assign(new Error(`Request failed (${response.status})`), { status: response.status });
        }
        const status = Number(lastError?.status) || 0;
        if (attempt >= retries || retryOn(status) !== true) throw lastError;
        const wait = delays[attempt] ?? delays[delays.length - 1] ?? 0;
        retryOptions.onRetry?.(attempt + 1, wait);
        if (!await delay(context, `retry-${attempt}`, wait)) return null;
        lastError = null;
      }
      throw lastError || new Error('Request failed');
    }

    async function putDraft(context, fetchFn, payload, retryAfterMs, onRetry) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const response = await request(context, fetchFn,
          `/api/queue-draft/${encodeURIComponent(context.id)}?token=${encodeURIComponent(context.token)}`, {
            method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
          });
        if (!response) return false;
        release(context, response);
        if (response.ok) return true;
        if (response.status === 503 && attempt === 0) {
          if (!await verify(context)) return false;
          onRetry?.();
          if (!await delay(context, 'save-retry', retryAfterMs(response))) return false;
          continue;
        }
        throw new Error(`Queue draft save failed (${response.status})`);
      }
      return false;
    }

    async function save(context, payload, maps, callbacks = {}) {
      if (!ownerCurrent(context)) return false;
      const id = context.id;
      const signature = JSON.stringify({ items: payload.items, mode: payload.mode });
      const saved = maps.signatures.get(id);
      if (saved?.identity === context.identity && saved.signature === signature) return true;
      maps.signatures.set(id, { identity: context.identity, signature });
      const count = maps.pending.get(id);
      maps.pending.set(id, { identity: context.identity, count: (count?.identity === context.identity ? count.count : 0) + 1 });
      const prior = maps.chains.get(id);
      const previous = prior?.identity === context.identity ? prior.promise : Promise.resolve();
      const next = previous.catch(async error => {
        if (await verify(context)) callbacks.onError?.('prior', error, context);
      }).then(async () => {
        if (!await verify(context)) return false;
        if (!await callbacks.put(context, payload)) return false;
        if (!await verify(context)) return false;
        callbacks.onSuccess?.(context, payload);
        return true;
      }).catch(async error => {
        if (!await verify(context)) return false;
        const latest = maps.signatures.get(id);
        if (latest?.identity === context.identity && latest.signature === signature) maps.signatures.delete(id);
        callbacks.onError?.('save', error, context);
        return false;
      }).finally(async () => {
        if (!await verify(context)) return;
        const pending = maps.pending.get(id);
        let remaining = 0;
        if (pending?.identity === context.identity) {
          if (pending.count > 1) {
            remaining = pending.count - 1;
            maps.pending.set(id, { identity: context.identity, count: remaining });
          }
          else maps.pending.delete(id);
        }
        if (remaining === 0 && maps.deferred.get(id) === context.identity && !callbacks.shouldDefer?.()) {
          maps.deferred.delete(id);
          callbacks.onDeferred?.(context);
        }
      });
      maps.chains.set(id, { identity: context.identity, promise: next });
      return next;
    }

    function pendingFor(id, maps) {
      const access = getAccess?.();
      const lease = access?.capture?.();
      const session = sessions?.get(id);
      const identity = lease && session && access === options.window?.CTMRootPrivateAccess
        && access.isCurrent(lease) === true ? identityFor(lease, session) : null;
      const record = maps.pending.get(id);
      return identity && record?.identity === identity ? record.count : 0;
    }

    function defer(context, map) {
      if (!current(context)) return false;
      map.set(context.id, context.identity);
      return true;
    }

    function hasDeferred(context, map) {
      return current(context) && map.get(context.id) === context.identity;
    }

    function takeDeferred(context, map) {
      if (!hasDeferred(context, map)) return false;
      map.delete(context.id);
      return true;
    }

    return Object.freeze({ capture, background, captureAction, fork, current, ownerCurrent, verify, request, release, json, advanceAcceptedQueue, showManualSendNotice, resendItem, fetchJsonWithRetry,
      addSelectedPromptToQp,
      putDraft, save, pendingFor, defer, hasDeferred, takeDeferred, schedule, clear, delay, finish, retire,
      cleanupDiagnostics, resolveImageUpload, uploadsInFlight });
  }

  return Object.freeze({ createRootQueueBuilderLifetime });
});
