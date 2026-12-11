(function exposePrivateModelLifetime(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CtmPrivateModelLifetime = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createApi() {
  'use strict';

  function paused() {
    return { ok: false, status: 0, body: { code: 'private_state_paused' }, privatePaused: true };
  }

  function createPrivateModelLifetime(options = {}) {
    const owners = new Map();
    // The read coordinator's invalidation generation — global, so the exported facade can
    // invalidate every captured owner — paired with a per-context `readRevision` so an explicit
    // Refresh of ONE session invalidates only that owner's reads (see `read`/`bumpReads` below).
    let readGeneration = 0;
    // The monotonic operation TAG counter behind `entry.latestOperation` (see `read` below).
    let operationSeq = 0;

    // ---- the canonical owner descriptor ----
    // It comes ONLY from the injected shared presenter (`getModelAuthority(subject)`), never from
    // `model_state`, a generic terminal generation, a raw provider id or health.current:
    //   { kind: 'legacy' }    — no typed authority at all (an omitted key): a descriptor of its own.
    //   { kind: 'unknown' }   — a PRESENT authority whose owner is null, malformed or foreign to this
    //                           slot/agent: read-only, and never a secret reuse of a known owner.
    //   { kind: 'known', id } — the detached canonical four-tuple whose CTM id and agent agree with
    //                           the actual session slot and with host.agentOf. Generation 0 is valid.
    // An ABSENT session row is none of these: it keeps whatever the context already holds.
    const OWNER_KEYS = ['ctmSessionId', 'agentType', 'providerSessionId', 'processGeneration'];

    // Bounded tuple identity, compared field by field — never an ambiguous delimiter join — plus the
    // agent the descriptor was resolved for, so a bare agent swap on the slot is a different owner
    // even where the producer carries no typed authority at all.
    function sameDescriptor(left, right) {
      if (!left || !right || left.kind !== right.kind || left.agent !== right.agent) return false;
      if (left.kind !== 'known') return true;
      for (const key of OWNER_KEYS) if (left.id[key] !== right.id[key]) return false;
      return true;
    }

    function ownerDescriptorOf(session, sessionId, agent) {
      let authority = null;
      if (session && typeof options.getModelAuthority === 'function') {
        try { authority = options.getModelAuthority(session); } catch (_) { authority = null; }
      }
      if (!authority) return { kind: 'legacy', agent };
      const owner = authority.owner;
      if (!owner || owner.ctmSessionId !== String(sessionId) || owner.agentType !== agent) return { kind: 'unknown', agent };
      const id = {};
      for (const key of OWNER_KEYS) id[key] = owner[key];
      return { kind: 'known', agent, id };
    }

    function current(context) {
      if (!context || context.disposed || !context.access || typeof context.access.isCurrent !== 'function') {
        return false;
      }
      if (context.hostVersion !== options.getHostVersion() || context.access.isCurrent(context.lease) !== true) return false;
      try {
        const session = context.host.session(context.sessionId);
        if (!session) {
          // A refresh can temporarily omit the session row; retain the captured descriptor until its
          // row returns or the private lease/view retires. A present replacement remains stale.
          return true;
        }
        // Re-read the row's OWN agent: a bare agent swap on the slot is a different owner even when
        // the producer carries no typed authority at all (the descriptor's agent is the captured one).
        const agent = context.host.agentOf(session);
        if (agent === context.agent && sameDescriptor(context.descriptor, ownerDescriptorOf(session, context.sessionId, agent))) {
          return true;
        }
        // A PRESENT owner/agent mismatch has now been OBSERVED, so the retirement is IRREVERSIBLE: the
        // slot's captured context — views, caches, operations, requests and disposers — is retired
        // BEFORE this false, so a later return of the original tuple (A -> B -> A) cannot revive it;
        // only a new `capture` may serve that slot again. `retire` marks `disposed` first, so a
        // reentrant observation is a no-op and the cleanup — disposers included — runs exactly once.
        // A genuinely ABSENT row and a health-only same-owner update never reach this path.
        retire(context, 'replaced');
        return false;
      } catch (_) { return false; }
    }

    function disposeView(view, reason, close) {
      if (!view || view.disposed) return;
      view.disposed = true;
      view.context.views.delete(view);
      const controllers = [...view.requests];
      view.requests.clear();
      for (const controller of controllers) {
        view.context.requests.delete(controller);
        try { controller.abort(); } catch (error) { options.onDisposeError?.(error); }
      }
      const closeHandle = view.closeHandle;
      view.closeHandle = null;
      if (close && closeHandle) {
        try { closeHandle(reason || 'replaced'); }
        catch (error) { options.onDisposeError?.(error); }
      }
    }

    function retire(context, reason = 'replaced') {
      if (!context || context.disposed) return;
      context.disposed = true;
      // Keyed by the ACTUAL CTM slot: a replacement retires the slot's context in place, so neither
      // an obsolete tuple nor an obsolete agent key can accumulate here.
      const ownerKey = String(context.sessionId);
      if (owners.get(ownerKey) === context) owners.delete(ownerKey);
      const controllers = [...context.requests];
      context.requests.clear();
      const views = [...context.views];
      context.views.clear();
      for (const view of views) {
        if (view.disposed) continue;
        view.disposed = true;
        const closeHandle = view.closeHandle;
        view.closeHandle = null;
        const controllers = [...view.requests];
        view.requests.clear();
        for (const controller of controllers) {
          context.requests.delete(controller);
          try { controller.abort(); } catch (error) { options.onDisposeError?.(error); }
        }
        if (closeHandle) {
          try { closeHandle(reason); }
          catch (error) { options.onDisposeError?.(error); }
        }
      }
      const disposers = [...context.disposers];
      context.disposers.clear();
      for (const controller of controllers) {
        try { controller.abort(); } catch (error) { options.onDisposeError?.(error); }
      }
      for (const dispose of disposers) {
        try { dispose(reason); } catch (error) { options.onDisposeError?.(error); }
      }
    }

    function capture(sessionId, requestedAgent, suppliedHost) {
      const host = suppliedHost || (typeof options.getHost === 'function' ? options.getHost() : null);
      const hostAccess = host && (typeof host.getPrivateAccess === 'function' ? host.getPrivateAccess() : host.privateAccess);
      const access = hostAccess || (typeof options.getAccess === 'function' ? options.getAccess() : null);
      if (!host || !access || typeof access.capture !== 'function' ||
          typeof access.isCurrent !== 'function' || typeof access.verifyCurrent !== 'function' ||
          typeof access.registerDisposer !== 'function' || typeof host.session !== 'function' ||
          typeof host.agentOf !== 'function' || typeof host.repopulate !== 'function') return null;
      const session = host.session(sessionId);
      const agent = session && host.agentOf(session);
      // OpenCode joins the owner-scoped contexts: its Lead tab is a real private read/write
      // surface (the options GET and the launch-model POST). A tab before its first prompt carries no
      // owner tuple, which the descriptor below already models as one of its stable non-'known' kinds.
      if (!session || (requestedAgent && requestedAgent !== agent)
          || (agent !== 'claude' && agent !== 'codex' && agent !== 'opencode' && agent !== 'dsh')) return null;
      const lease = access.capture();
      if (!lease || access.isCurrent(lease) !== true) return null;
      const hostVersion = options.getHostVersion();
      const descriptor = ownerDescriptorOf(session, sessionId, agent);
      const ownerKey = String(sessionId);
      const previous = owners.get(ownerKey);
      // current(previous) is exactly the descriptor agreement: same slot, same agent, same holder
      // generation — a health-only partial/restored update is the SAME owner and keeps its context,
      // view, caches, operations and disposers; a present replacement tuple (or a legacy/unknown
      // transition) is a different owner and retires them before the new one is installed.
      if (previous && previous.access === access && previous.lease === lease &&
          previous.hostVersion === hostVersion && current(previous)) return previous;
      if (previous) retire(previous, 'replaced');
      const fetchImpl = typeof host.fetch === 'function' ? host.fetch
        : (typeof options.getFetch === 'function' ? options.getFetch() : null);
      const context = {
        sessionId: String(sessionId), agent, descriptor, access, lease, host, hostVersion,
        readRevision: 0,
        requestFn: typeof host.request === 'function' ? host.request : null,
        fetchImpl,
        token: String(host.state && host.state.token || ''),
        clientId: String(host.state && host.state._clientId || ''),
        caches: Object.create(null), requests: new Set(), views: new Set(), disposers: new Set(), disposed: false,
      };
      if (access.registerDisposer(lease, () => retire(context, 'private-state-paused')) !== true) {
        context.disposed = true;
        return null;
      }
      owners.set(ownerKey, context);
      return context;
    }

    async function verify(context) {
      if (!current(context)) return false;
      try {
        const scopeCurrent = await context.access.verifyCurrent(context.lease) === true;
        const contextCurrent = current(context);
        return scopeCurrent && contextCurrent;
      } catch (_) { return false; }
    }

    function cache(context, name) {
      if (!current(context)) return null;
      return context.caches[name] || (context.caches[name] = Object.create(null));
    }

    // `sendAllowed` (optional) is the conditional-Apply predicate: a synchronous, total closure
    // that only ever REMOVES permission to send. `beforeSend()` exposes the combined obligation — the
    // ordinary operation currentness AND that captured predicate — so a host adapter (the phone) can
    // compose it into its own step-up dependency without re-deriving either half.
    function operation(context, signal, view, viewToken, reusePreflight = false, sendAllowed = null) {
      let preflightAvailable = reusePreflight;
      let verifiedAfterPreflight = false;
      return {
        lease: context.lease,
        sessionId: context.sessionId,
        agent: context.agent,
        signal,
        token: context.token,
        fetchImpl: context.fetchImpl,
        isCurrent: () => current(context) && (!view || viewCurrent(view, viewToken)),
        beforeSend: () => current(context) && (!view || viewCurrent(view, viewToken))
          && (sendAllowed == null || sendAllowed() === true),
        hasFreshVerification: () => verifiedAfterPreflight,
        verifyCurrent: async () => {
          if (preflightAvailable) {
            preflightAvailable = false;
            // run() already awaited the genuine lease verifier immediately before invoking work;
            // reuse that proof once for the first physical request, then verify freshly after body.
            return current(context) && (!view || viewCurrent(view, viewToken));
          }
          const verified = await verify(context) && (!view || viewCurrent(view, viewToken));
          if (verified) verifiedAfterPreflight = true;
          return verified;
        },
      };
    }

    // `policy.beforeSend` (optional) is the captured conditional-Apply predicate. It is synchronous and
    // only removes send permission: a supplied non-function, a throw and any non-literal-true answer all
    // FAIL CLOSED. An omitted predicate preserves every existing request exactly.
    async function request(context, method, path, body, view, viewToken, policy) {
      const sendAllowed = sendPredicate(policy);
      const ownsOperation = () => current(context) && (!view || viewCurrent(view, viewToken));
      if (view && view.context !== context) return paused();
      if (!await verify(context) || !ownsOperation()) return paused();
      const controller = new AbortController();
      context.requests.add(controller);
      if (view) view.requests.add(controller);
      try {
        let result;
        if (context.requestFn) {
          // The exact snapshot is re-proved once more after the awaited verifier above, before the host
          // adapter is handed the operation (which carries the same predicate for its own boundaries).
          if (!sendAllowed()) return staleRefusal();
          result = await context.requestFn(method, path, body,
            operation(context, controller.signal, view, viewToken, false, sendAllowed));
        } else {
          if (typeof context.fetchImpl !== 'function') throw new Error('model transport unavailable');
          const url = path + (path.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(context.token);
          const init = { method, headers: {}, signal: controller.signal };
          if (context.clientId) init.headers['X-CTM-Client-Id'] = context.clientId;
          if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
          // Serialized RequestInit is built FIRST; the last synchronous gate runs immediately before the
          // dispatch with NO await in between, so a snapshot that died during the awaited verifier (or
          // during any earlier boundary) can never reach the wire.
          if (!ownsOperation()) return paused();
          if (!sendAllowed()) return staleRefusal();
          const response = await context.fetchImpl(url, init);
          if (!current(context)) return paused();
          const payload = await response.json().catch(() => ({}));
          if (!current(context)) return paused();
          result = { ok: response.ok, status: response.status, body: payload || {} };
        }
        return await verify(context) && ownsOperation() ? result : paused();
      } catch (error) {
        if (!ownsOperation() || controller.signal.aborted) return paused();
        throw error;
      } finally {
        context.requests.delete(controller);
        if (view) view.requests.delete(controller);
      }
    }

    async function run(context, work, view, viewToken) {
      const ownsOperation = () => current(context) && (!view || viewCurrent(view, viewToken));
      if (view && view.context !== context) return paused();
      if (!await verify(context) || !ownsOperation() || typeof work !== 'function') return paused();
      const controller = new AbortController();
      context.requests.add(controller);
      if (view) view.requests.add(controller);
      try {
        const operationContext = operation(context, controller.signal, view, viewToken, true);
        const result = await work(operationContext);
        const verified = operationContext.hasFreshVerification()
          ? operationContext.isCurrent()
          : await verify(context);
        const owned = ownsOperation();
        return verified && owned ? result : paused();
      } catch (error) {
        if (!ownsOperation() || controller.signal.aborted || !await verify(context) || !ownsOperation()) return paused();
        throw error;
      } finally {
        context.requests.delete(controller);
        if (view) view.requests.delete(controller);
      }
    }

    function createView(context) {
      if (!current(context)) return null;
      const view = { context, disposed: false, closeHandle: null, requests: new Set(), targetKey: '', targetVersion: 0 };
      context.views.add(view);
      return view;
    }

    function viewCurrent(view, viewToken) {
      return Boolean(view && !view.disposed && current(view.context)
        && (viewToken == null || view.targetVersion === viewToken));
    }

    function setViewTarget(view, targetKey) {
      if (!viewCurrent(view)) return null;
      const next = String(targetKey || '');
      if (view.targetKey !== next) {
        view.targetKey = next;
        view.targetVersion += 1;
      }
      return view.targetVersion;
    }

    function viewTarget(view) { return view && !view.disposed ? view.targetKey : null; }
    function viewToken(view) { return view && !view.disposed ? view.targetVersion : null; }

    function bindHandle(view, handle) {
      if (!viewCurrent(view) || !handle || typeof handle.close !== 'function') return false;
      view.closeHandle = reason => handle.close(reason);
      return true;
    }

    function registerDisposer(context, dispose) {
      if (!current(context) || typeof dispose !== 'function') return false;
      context.disposers.add(dispose);
      return true;
    }

    function configurationChanged() {
      for (const context of [...owners.values()]) retire(context, 'replaced');
    }

    // ---- The generation-scoped read coordinator ----
    // One entry per (context, read name), held in the context's OWN cache map: this module keeps no
    // session index, owner resolver, network client or queue of its own. `read()` is synchronous —
    // it serves a snapshot the caller may paint, hands back the in-flight operation, or starts a new
    // one — and every settlement proves the captured entry, the operation identity, the captured
    // generation/revision and the genuine private context/view BEFORE it may publish a value, an
    // error or a per-view failure mark. Each settlement resolves with a RECEIPT ({owned:true,...} for
    // a publish, {owned:false,reason} for an ignored operation), which is what lets a caller decide
    // whether that settlement may notify its view. A bump advances the generation (or one owner's
    // revision) AND detaches the pending ownership immediately, so a read that never settles cannot
    // block the next generation; its late settlement then finds the entry's operation moved on and is
    // ignored outright (no value, no error, no failed-view mark, no cleanup into the successor).
    function readEntry(context, name) {
      return context.caches[name] || (context.caches[name] = Object.create(null));
    }

    function detachReads(context) {
      for (const name of Object.keys(context.caches)) {
        const entry = context.caches[name];
        if (entry && entry.operation) { entry.operation = null; entry.promise = null; }
      }
    }

    // The global facade bump invalidates BOTH reads of EVERY captured owner (no owner is retired, no
    // owner map is kept). A context-scoped bump — an explicit Refresh of one session — invalidates
    // only that owner's two reads, so it never disturbs another session's pending reads.
    function bumpReads(scope) {
      if (scope) {
        // A scope that is no longer this slot's live context changes nothing (never widens to global).
        if (owners.get(String(scope.sessionId)) !== scope) return;
        scope.readRevision += 1;
        detachReads(scope);
        return;
      }
      readGeneration += 1;
      for (const context of owners.values()) detachReads(context);
    }

    // spec = { name, view, viewToken, shared, start, ctl, notificationKey }.
    // `start()` -> Promise<{ value } | { error, code } | null>; null means "nothing to publish" (a
    // superseded read). `shared` serves every view of the same context once accepted (the routed
    // catalog); a non-shared read belongs to the view that asked (the small native snapshot).
    // `ctl` (optional) is the renderer's own controller: the ONE coalesced notification for this
    // operation calls `ctl.reload()` once its accepted answer is still legitimate at use time.
    // `notificationKey` (optional) is the caller's stable private consumer-role key for that
    // notification ('lead'/'delegate'; 'default' when absent).
    //
    // Three identities are kept apart because they are different facts: the ACCEPTED snapshot
    // (value + generation/revision + the view it was accepted for — a cached paint may serve another
    // view of the same owner while that view's own read is held), the PENDING operation (identity +
    // generation/revision + the view that started it: a shared pending is joinable only while its
    // originating view is still current, so a new view never waits on a dead view's walk), and the
    // per-view FAILURE mark (honored even with no cached value, which is what bounds a cold failure
    // to one attempt per view+generation).
    function read(context, spec) {
      const view = spec && spec.view;
      const idle = { value: null, fresh: false, pending: null, error: '', errorCode: '', isCurrent: () => false };
      if (!context || !current(context) || (view && !viewCurrent(view, spec.viewToken)) ||
          typeof (spec && spec.start) !== 'function') return idle;
      const name = String(spec.name);
      const entry = readEntry(context, name);
      const gen = readGeneration;
      const rev = context.readRevision;
      // The OWNERSHIP predicate EVERY object this coordinator hands out carries — the outer read
      // result, the settled receipt and every consumer envelope alike. It pins the exact cache entry,
      // that entry's LATEST operation TAG (a stamp an operation keeps after `release()` clears its
      // pointer, so a *later* operation falsifies an earlier object immediately, before it even
      // settles — B starting breaks A), the captured global generation and context revision, the
      // genuine private context and the applicable live view/token. It deliberately says nothing about
      // FRESHNESS: an owned cold error and an intentionally retained stale snapshot are both legitimate
      // (consumable) results, and the separate accepted-snapshot check is `readFresh` below.
      const legit = tag => () => context.caches[name] === entry && tag != null &&
        entry.latestOperation === tag && gen === readGeneration && rev === context.readRevision &&
        current(context) && (!view || viewCurrent(view, spec.viewToken));
      const warm = entry.value != null ? entry.value : null;
      if (warm && entry.gen === gen && entry.rev === rev && (!!spec.shared || entry.view === view)) {
        return { value: warm, fresh: true, pending: null, error: '', errorCode: '', isCurrent: legit(entry.latestOperation) };
      }
      const joinsPending = !!entry.operation && entry.pendingGen === gen && entry.pendingRev === rev &&
        (spec.shared ? (entry.pendingView === view || viewCurrent(entry.pendingView)) : entry.pendingView === view);
      if (joinsPending) {
        notifyOnce(entry.promise, view, spec.viewToken, spec.ctl, spec.notificationKey);
        return { value: warm, fresh: false, pending: entry.promise, error: '', errorCode: '', isCurrent: legit(entry.latestOperation) };
      }
      if (entry.failGen === gen && entry.failRev === rev && entry.failView === view) {
        return { value: warm, fresh: false, pending: null, error: entry.error || '', errorCode: entry.errorCode || '', isCurrent: legit(entry.latestOperation) };
      }
      const tag = { id: operationSeq += 1 };
      let operation = null;
      const unowned = reason => ({ owned: false, reason, isCurrent: () => false });
      const settle = result => {
        // The captured entry, the operation identity, the captured generation/revision, then the
        // genuine private context and view: an operation that lost any of them publishes nothing,
        // marks nothing and cleans up nothing of its successor, and reports itself UNOWNED (so a
        // late success/error/null/finally can never repaint, reload or re-notify another operation's
        // view, and an ignored receipt's isCurrent() is always false).
        if (context.caches[name] !== entry || entry.operation !== operation ||
            gen !== readGeneration || rev !== context.readRevision) return unowned('superseded');
        if (!current(context)) return unowned('context');
        if (view && !viewCurrent(view, spec.viewToken)) return unowned('view');
        entry.latestOperation = tag;
        if (result && result.value != null) {
          entry.value = result.value;
          entry.gen = gen;
          entry.rev = rev;
          entry.view = view;
          entry.shared = !!spec.shared;
          entry.error = '';
          entry.errorCode = '';
          entry.failGen = null;
          entry.failRev = null;
          entry.failView = null;
          return { owned: true, value: result.value, isCurrent: legit(tag) };
        }
        entry.failGen = gen;
        entry.failRev = rev;
        entry.failView = view;
        entry.error = String((result && result.error) || 'unavailable');
        entry.errorCode = String((result && result.code) || '');
        return { owned: true, error: entry.error, code: entry.errorCode, isCurrent: legit(tag) };
      };
      operation = Promise.resolve().then(spec.start).then(
        result => settle(result),
        // The walk's HTTP error carries the parsed Memda body on err.payload, so the footer can
        // branch on the structured code instead of reading the message.
        error => settle({
          error: String((error && error.message) || error),
          code: (error && error.payload && error.payload.code) || (error && error.code),
        }));
      const release = () => {
        if (context.caches[name] === entry && entry.operation === operation) { entry.operation = null; entry.promise = null; }
      };
      operation.then(release, release);
      // The operation TAG is the identity that outlives `release()`: a pending pointer is cleared,
      // this stamp is not, so every object already handed out keeps being judged against its own
      // operation (and the generation/revision it captured) at use time.
      entry.latestOperation = tag;
      entry.operation = operation;
      entry.promise = operation;
      entry.pendingGen = gen;
      entry.pendingRev = rev;
      entry.pendingView = view;
      notifyOnce(operation, view, spec.viewToken, spec.ctl, spec.notificationKey);
      return { value: warm, fresh: false, pending: operation, error: '', errorCode: '', isCurrent: legit(tag) };
    }

    // The freshness seam (root/controller handoff, e.g. a lead Apply gate): true only when
    // the caller's view is genuinely current AND the accepted snapshot belongs to the current
    // generation/revision — and, for a view-scoped read, to this caller's own view. A warm re-paint
    // of a previous view's snapshot, or any read of a disposed view, is deliberately never fresh.
    function readFresh(context, name, view) {
      if (!context || !current(context) || !viewCurrent(view)) return false;
      const entry = context.caches[String(name)];
      if (!entry || entry.value == null) return false;
      if (entry.gen !== readGeneration || entry.rev !== context.readRevision) return false;
      return !!entry.shared || entry.view === view;
    }

    // The coalesced notification per read OPERATION, per LIVE VIEW and per logical CONSUMER ROLE:
    // `ctl.reload()` runs at most once for each (receipt, view, role) — so Lead and Delegate, which
    // share this owner's one view but hold DIFFERENT renderer controllers, each get their own single
    // repaint, while repeated readers of the same role coalesce into one. The pair key is the live view
    // object (never the ctl: both renderers build a fresh ctl object on every load, so ctl identity is
    // not a logical key) and the role key is the caller's stable private `spec.notificationKey`
    // ('lead'/'delegate', or 'default' for a direct caller). Only a settlement that is still legitimate
    // AT USE TIME (`receipt.isCurrent()`, re-proved against the captured operation tag,
    // generation/revision, private context and view) may mark or notify, so a late success/error/null
    // whose ownership was lost never repaints a view and never queues a reload. Weak receipt -> view ->
    // Set(role) bookkeeping keeps this free of any session index, and nothing needs ageing out.
    const notifications = new WeakMap();
    function notifyOnce(pending, view, viewToken, ctl, notificationKey) {
      if (!pending || !ctl || typeof ctl.reload !== 'function') return;
      pending.then(receipt => {
        if (!receipt || typeof receipt.isCurrent !== 'function' || !receipt.isCurrent()) return;
        if (!viewCurrent(view, viewToken)) return;
        let byView = notifications.get(receipt);
        if (!byView) { byView = new WeakMap(); notifications.set(receipt, byView); }
        let roles = byView.get(view);
        if (!roles) { roles = new Set(); byView.set(view, roles); }
        const role = typeof notificationKey === 'string' && notificationKey ? notificationKey : 'default';
        if (roles.has(role)) return;
        roles.add(role);
        try { ctl.reload(); } catch (error) { options.onDisposeError?.(error); }
      }, () => {});
    }

    // The INERT answer of a read whose operation lost ownership: no value, no error and never the
    // captured warm data. Callers must treat it as "nothing may be built or updated" — it is NOT a
    // current failure, and it is never a licence to fall back to a retained snapshot.
    const INERT = Object.freeze({ privatePaused: true });

    // The PRIVATE consumer envelope — the only shape `consume`/`settled` hand back for data. It carries
    // the bounded value/error/code AND the use-time predicate of the exact operation that produced it
    // (the outer read's own `isCurrent` for a warm paint, that settlement's own `isCurrent` for an
    // awaited one — never a predicate reconstructed from a later cache read). It is coordinator-private
    // bookkeeping, not a public model authority object.
    function envelope(value, error, code, isCurrent) {
      return {
        value: value == null ? null : value,
        error: error || '',
        code: code || '',
        isCurrent: typeof isCurrent === 'function' ? isCurrent : () => false,
      };
    }

    // The USE-TIME recheck a consumer runs immediately before it writes any local state (cache, prefs,
    // options, rows): INERT, a missing predicate and a predicate that has since gone false are all
    // "not consumable", so an operation superseded after settlement can never be built from.
    function consumed(item) {
      return !!item && item.privatePaused !== true &&
        typeof item.isCurrent === 'function' && item.isCurrent() === true;
    }

    // Consume ONE read for the caller's own view: the coordinator's `read()`, the ONE coalesced
    // notification for this operation, and the settled answer as a private envelope — the accepted (or
    // retained, distinctly stale) snapshot, INERT (see above), or this view's own genuine CURRENT
    // failure with `value: null` plus its bounded error (never a throw, so a caller can keep rendering
    // its own current prefs/catalog). `spec.ctl` is the renderer's own controller: with one, a retained
    // snapshot may paint at once while the fresh read is held (the coordinator reloads it when the
    // answer lands); a direct caller without one awaits its own read.
    function consume(context, spec) {
      const outer = read(context, spec);
      if (outer.value != null && ((spec && spec.ctl) || !outer.pending)) return envelope(outer.value, '', '', outer.isCurrent);
      if (!outer.pending) return envelope(outer.value, outer.error, outer.errorCode, outer.isCurrent);
      return outer.pending.then(receipt => {
        if (!receipt || !receipt.owned) return INERT;
        if (receipt.value != null) return envelope(receipt.value, '', '', receipt.isCurrent);
        // This view's own CURRENT failure: a retained same-owner snapshot may still paint (marked
        // stale), otherwise the bounded error is the answer — neither is a lost ownership.
        return outer.value != null ? envelope(outer.value, '', '', receipt.isCurrent)
          : envelope(null, receipt.error || 'unavailable', receipt.code, receipt.isCurrent);
      });
    }

    // The aggregate answer of one read for a caller that must not await it into a thrown failure: the
    // same private envelope contract as `consume`, without the warm-paint ctl option.
    function settled(read) {
      if (!read || !read.pending) {
        const value = read ? read.value : null;
        return Promise.resolve(envelope(value, value ? '' : ((read && read.error) || 'unavailable'), read && read.errorCode, read && read.isCurrent));
      }
      return read.pending.then(receipt => {
        if (!receipt || !receipt.owned) return INERT;
        if (receipt.value != null) return envelope(receipt.value, '', '', receipt.isCurrent);
        return read.value != null ? envelope(read.value, '', '', receipt.isCurrent)
          : envelope(null, receipt.error || 'unavailable', receipt.code, receipt.isCurrent);
      });
    }

    // ---- The conditional Lead-Apply snapshot ----
    // A Lead Apply may submit ONLY the exact options snapshot ITS OWN view read: the four public owner
    // fields plus the intent revision, detached and frozen ONCE at acceptance. These helpers own the
    // validation, the detachment, the currentness and the options-only invalidation; they never resolve
    // an owner of their own (the descriptor above stays the single owner source) and never hand out a
    // send permission — `current` can only REMOVE one.
    const ACTION_OWNER_TEXT_LIMIT = 256;
    const ACTION_STALE_CODE = 'model_action_snapshot_stale';
    // The ONE sentence the Lead action shows for a reviewed snapshot that is no longer usable — stale
    // locally, or refused by the server's own owner/revision/effort compare-and-set.
    const ACTION_STALE_GUIDANCE = 'Models changed. Refresh and review before applying.';
    const ACTION_CONFLICT_CODES = ['model_owner_changed', 'model_revision_changed', 'model_effort_changed'];

    function utf8BytesOf(text) {
      let bytes = 0;
      // Code-POINT iteration (the shared presenter's own bounded-text rule): a valid pair counts as one
      // four-byte character and an UNPAIRED surrogate counts as three, so a high surrogate followed by
      // a multibyte non-low-surrogate character can never swallow that character's bytes.
      for (const char of text) {
        const point = char.codePointAt(0);
        bytes += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
      }
      return bytes;
    }

    function actionRevision(value) { return Number.isSafeInteger(value) && value >= 0; }

    function actionOwnerText(value) {
      return typeof value === 'string' && value.length > 0 && value === value.trim()
        && utf8BytesOf(value) <= ACTION_OWNER_TEXT_LIMIT;
    }

    // A bare `Object.prototype` as ANY realm presents it: a null-rooted prototype carrying its OWN
    // `constructor` DATA descriptor whose function is the native `Object` intrinsic. The descriptor is
    // read directly — never through `prototype.constructor`, which a caller could turn into a getter —
    // and the intrinsic is identified by its native source text, so this realm's `Object.prototype`,
    // another realm's (a VM fixture, a worker reply) and a `JSON.parse`d body all qualify, while a
    // hand-rolled null-rooted prototype (`Object.create(Object.create(null))`, with or without forged
    // fields) does not. Nothing is re-serialized and no `prototype === Object.prototype` realm shortcut
    // is used.
    const NATIVE_OBJECT_SOURCE = /^\s*function Object\(\)\s*\{\s*\[native code\]\s*\}\s*$/;
    const functionSourceOf = Function.prototype.toString;

    function bareObjectPrototype(prototype) {
      let descriptor = null;
      try {
        if (Object.getPrototypeOf(prototype) !== null) return false;
        descriptor = Object.getOwnPropertyDescriptor(prototype, 'constructor');
      } catch (_) { return false; }
      if (!descriptor || !('value' in descriptor) || typeof descriptor.value !== 'function') return false;
      try { return NATIVE_OBJECT_SOURCE.test(functionSourceOf.call(descriptor.value)); } catch (_) { return false; }
    }

    // A JSON-shaped record as it arrives across realms: an object that is EITHER a genuine
    // null-prototype record (`Object.create(null)`) OR a record on a bare `Object.prototype` — never a
    // `Date`, a `Map`, an array, a class instance, or a record on any custom prototype (including a
    // custom prototype that is itself null-rooted).
    function plainRecord(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== null && !bareObjectPrototype(prototype)) return null;
      return value;
    }

    // EXACTLY the four public tuple keys, no extras, no arrays and no coercion: a malformed or widened
    // tuple is never silently trimmed into an accepted owner.
    function actionOwnerTuple(owner) {
      if (!plainRecord(owner)) return null;
      if (Object.keys(owner).length !== OWNER_KEYS.length) return null;
      for (const key of OWNER_KEYS) if (!Object.prototype.hasOwnProperty.call(owner, key)) return null;
      if (owner.agentType !== 'claude' && owner.agentType !== 'codex' && owner.agentType !== 'dsh') return null;
      if (!actionOwnerText(owner.ctmSessionId) || !actionOwnerText(owner.providerSessionId)) return null;
      if (!actionRevision(owner.processGeneration)) return null;
      return {
        ctmSessionId: owner.ctmSessionId, agentType: owner.agentType,
        providerSessionId: owner.providerSessionId, processGeneration: owner.processGeneration,
      };
    }

    // A typed-KNOWN local descriptor must agree field by field with the server tuple; a PRESENT typed
    // unknown/foreign one refuses outright and can never borrow the legacy latitude. Only an OMITTED
    // authority may accept this view's freshly validated server tuple (the server still runs the CAS).
    function actionOwnerAgrees(descriptor, owner) {
      if (!descriptor) return false;
      if (descriptor.kind === 'legacy') return true;
      if (descriptor.kind !== 'known') return false;
      for (const key of OWNER_KEYS) if (descriptor.id[key] !== owner[key]) return false;
      return true;
    }

    // `optionsEnvelope` is the coordinator's own private envelope (see `envelope`/`consume`): an
    // ACCEPTED read for THIS view, whose own use-time predicate is still true. Warm ownership alone is
    // never enough — a retained snapshot of another view (or of an older operation) yields null.
    function actionSnapshot(context, view, optionsEnvelope) {
      if (!context || !view || view.context !== context) return null;
      if (!current(context) || !viewCurrent(view)) return null;
      if (!optionsEnvelope || typeof optionsEnvelope.isCurrent !== 'function' || optionsEnvelope.isCurrent() !== true) return null;
      if (!readFresh(context, 'leadOptions', view)) return null;
      const options = optionsEnvelope.value;
      if (!options || typeof options !== 'object' || Array.isArray(options)) return null;
      if (options.action_state !== 'ready') return null;
      const owner = actionOwnerTuple(options.expected_owner);
      if (!owner) return null;
      if (owner.ctmSessionId !== context.sessionId || owner.agentType !== context.agent) return null;
      if (!actionOwnerAgrees(context.descriptor, owner)) return null;
      const revision = options.intent_revision;
      if (!actionRevision(revision)) return null;
      // The agreed pair is exact: revision 0 carries a literal `null` (a missing or `undefined` intent
      // is not the same statement), and a positive revision carries a plain cross-realm-compatible
      // record whose OWN revision equals the envelope's. The full nine-field semantic validation stays
      // the server's job — this snapshot only proves the pair is the one the envelope published.
      if (!Object.prototype.hasOwnProperty.call(options, 'intent')) return null;
      const intent = options.intent;
      if (revision === 0) { if (intent !== null) return null; }
      else if (!plainRecord(intent) || !Object.prototype.hasOwnProperty.call(intent, 'revision')
        || intent.revision !== revision) return null;
      const entry = context.caches.leadOptions;
      if (!entry || entry.latestOperation == null) return null;
      return Object.freeze({
        owner: Object.freeze(owner), intentRevision: revision,
        context, view, entry, tag: entry.latestOperation, predicate: optionsEnvelope.isCurrent,
      });
    }

    function actionCurrent(snapshot) {
      if (!snapshot || !snapshot.context || !snapshot.view) return false;
      const context = snapshot.context;
      if (context.caches.leadOptions !== snapshot.entry) return false;
      if (snapshot.tag == null || snapshot.entry.latestOperation !== snapshot.tag) return false;
      if (!current(context) || !viewCurrent(snapshot.view) || !readFresh(context, 'leadOptions', snapshot.view)) return false;
      try { return snapshot.predicate() === true; } catch (_) { return false; }
    }

    async function actionVerify(snapshot) {
      if (!snapshot || !snapshot.context) return false;
      if (!await verify(snapshot.context)) return false;
      return actionCurrent(snapshot);
    }

    // OPTIONS-ONLY invalidation, and only while this exact snapshot still owns the local state: the
    // exact cache entry, its latest operation TAG, the genuine private context and the live view. A late
    // answer from a superseded owner (or a disposed view) refuses, so a successor is never disturbed. A
    // global freshness BUMP does not by itself refuse — entry+tag/context/view still have to be exact.
    // The replacement entry keeps ONLY the accepted paint value, so every identity predicate minted for
    // the old entry fails immediately and the next read starts a genuinely new operation. The routed
    // catalog and every other context are untouched.
    function actionInvalidate(snapshot) {
      if (!snapshot || !snapshot.context || !snapshot.view || snapshot.view.context !== snapshot.context) return false;
      const context = snapshot.context;
      if (context.caches.leadOptions !== snapshot.entry) return false;
      if (snapshot.tag == null || snapshot.entry.latestOperation !== snapshot.tag) return false;
      if (!current(context) || !viewCurrent(snapshot.view)) return false;
      const paint = snapshot.entry.value == null ? null : snapshot.entry.value;
      context.caches.leadOptions = { value: paint };
      return true;
    }

    // The bounded LOCAL refusal of a conditional Apply (never a privacy pause, never a fabricated
    // server status, never an auth invalidation): the private lease is still current and the caller
    // simply lost the exact reviewed snapshot it captured.
    function staleRefusal() { return { ok: false, status: 0, body: { code: ACTION_STALE_CODE } }; }

    // The conditional-Apply send predicate: the policy object's `beforeSend` PRESENCE is what counts —
    // an absent property is the identity, so every existing caller is unchanged, while an own property
    // holding `undefined`, `null`, a string, `false`, a non-function, a throw, a promise or any other
    // non-literal-true answer fails closed. It is synchronous and total — callers never need their own
    // try/catch.
    function sendPredicate(policy) {
      const suppliedPolicy = policy != null && typeof policy === 'object' ? policy : null;
      if (!suppliedPolicy || !Object.prototype.hasOwnProperty.call(suppliedPolicy, 'beforeSend')) return () => true;
      const supplied = suppliedPolicy.beforeSend;
      if (typeof supplied !== 'function') return () => false;
      return () => {
        try { return supplied() === true; } catch (_) { return false; }
      };
    }

    const actions = Object.freeze({
      snapshot: actionSnapshot, current: actionCurrent, verify: actionVerify, invalidate: actionInvalidate,
      code: ACTION_STALE_CODE, guidance: ACTION_STALE_GUIDANCE,
      conflict: code => ACTION_CONFLICT_CODES.indexOf(String(code || '')) >= 0,
    });

    return Object.freeze({
      capture, current, verify, cache, request, run, operation, createView, viewCurrent,
      setViewTarget, viewTarget, viewToken,
      disposeView, bindHandle, registerDisposer, retire, configurationChanged,
      active: () => [...owners.values()].filter(current),
      actions,
      reads: Object.freeze({
        read, fresh: readFresh, bump: bumpReads, generation: () => readGeneration, consume, settled, consumed,
      }),
    });
  }

  return Object.freeze({ createPrivateModelLifetime });
});
