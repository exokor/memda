'use strict';

(function exposePrivateTerminalChoiceActions(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMMobilePrivateTerminalChoiceActions = api;
})(typeof globalThis === 'object' ? globalThis : this, function createModule() {
  function createPrivateTerminalChoiceActions(dependencies = {}) {
    const currentChoice = () => dependencies.getCurrentChoice?.() || null;
    const currentOperation = () => dependencies.getChoiceOperation?.() || null;
    const signature = (choice) => choice && ({
      sessionId: String(choice.sessionId || ''),
      fingerprint: String(choice.fingerprint || ''),
      generation: Math.max(0, Number(choice.generation || 0)),
      actionKey: String(choice.actionKey || ''),
    });
    // A checkbox row carries its OWN action key (`<menuKey>:<value>`), so taps on different rows
    // queue independently. It is still scoped to the menu: it must equal the menu key or extend it.
    const actionKeyInScope = (menuKey, requested) => {
      if (!requested) return true;
      const menu = String(menuKey || '');
      return requested === menu || (!!menu && requested.startsWith(`${menu}:`));
    };
    // The structured form's own de-dup key is `<sessionId>:form:<requestId>`, so a
    // double tap on `Submit answers` collapses to one queued command. It is a peer of the menu key
    // not a child of it, so it is accepted here by the requestId the caller carries — `submitAnswers`
    // stamps it, and the fingerprint check above already pins the request to the live tail (for a
    // form frame the fingerprint IS the requestId).
    const formActionKey = (sessionId, requestId) => `${String(sessionId || '')}:form:${String(requestId || '')}`;
    const matchesRequest = (choice, request) => {
      if (!choice) return false;
      if (request.fingerprint && String(request.fingerprint) !== choice.fingerprint) return false;
      const generationSupplied = Object.hasOwn(request, 'generation') && request.generation !== undefined;
      if (generationSupplied && Number(request.generation) !== choice.generation) return false;
      const requested = String(request.actionKey || '');
      if (!requested) return true;
      if (request.requestId && requested === formActionKey(choice.sessionId, request.requestId)) return true;
      return actionKeyInScope(choice.actionKey, requested);
    };
    const originCurrent = (origin, choice, operation) => Boolean(origin
      && dependencies.originCurrent?.(origin) === true
      && dependencies.getChoiceOperation?.() === operation
      && JSON.stringify(signature(currentChoice())) === JSON.stringify(signature(choice)));

    async function send(request, buildBody, buildLabel) {
      const choice = currentChoice();
      if (!matchesRequest(choice, request)) return { handled: true, queued: false, consumed: false };
      const origin = request.origin || dependencies.captureOrigin?.(choice);
      if (!origin || !dependencies.originCurrent?.(origin)) return { handled: true, queued: false, consumed: false };
      // The per-request key (a checkbox row's `<menuKey>:<value>`) is what de-duplicates and
      // serializes the outbox, so two different rows queue side by side while a repeat of the same
      // row is refused by markStarted. Single-select / submit / nav pass the menu key unchanged.
      const key = String(request.actionKey || '').trim() || choice.actionKey;
      if (!key || dependencies.markStarted?.(key) !== true) return { handled: true, queued: false, consumed: false };
      const operation = currentOperation();
      const body = Object.freeze(buildBody(choice, request));
      const statusCurrent = () => originCurrent(origin, choice, operation)
        && (typeof request.isCurrent !== 'function' || request.isCurrent() === true);
      try {
        if (!statusCurrent()) return { handled: true, queued: false, consumed: false };
        const entry = await dependencies.enqueueRemoteAction('session.select_choice', body, {
          actionKey: key,
          text: buildLabel(choice, request),
          isStatusCurrent: statusCurrent,
        });
        if (!statusCurrent()) return { handled: true, queued: true, consumed: false };
        dependencies.onQueued?.(entry, choice, request);
        return { handled: true, queued: true, consumed: true };
      } catch (error) {
        if (statusCurrent()) dependencies.onError?.(error, choice, request);
        if (!statusCurrent()) return { handled: true, queued: false, consumed: false };
        throw error;
      } finally {
        if (statusCurrent()) dependencies.onFinally?.(choice, request);
      }
    }

    function submitChoice(request = {}) {
      const value = String(request.value || '').trim();
      if (!value) return Promise.resolve({ handled: true, queued: false, consumed: false });
      return send(request, (choice) => ({
        session_id: choice.sessionId,
        value,
        label: String(request.label || ''),
        fingerprint: choice.fingerprint,
        ...(choice.generation > 0 ? { generation: choice.generation } : {}),
      }), (choice) => `Select terminal option ${value}${request.label ? `: ${request.label}` : ''}`);
    }

    function submitForm(request = {}) {
      return send(request, (choice) => ({
        session_id: choice.sessionId,
        submit: true,
        fingerprint: choice.fingerprint,
        ...(choice.generation > 0 ? { generation: choice.generation } : {}),
      }), () => 'Submit terminal selection');
    }

    // The structured question form's answer. Unlike the option taps this is not
    // scoped to the parsed menu — it is scoped to the live question park by its requestId. The body
    // carries no value/label/submit/nav; the server delivers it into the park and answers the hook.
    function submitAnswers(request = {}) {
      const requestId = String(request.requestId || '').trim();
      const answers = request.answers;
      if (!requestId || !answers || typeof answers !== 'object' || Array.isArray(answers)) {
        return Promise.resolve({ handled: true, queued: false, consumed: false });
      }
      const choice = currentChoice();
      const key = formActionKey(choice?.sessionId, requestId);
      return send({ ...request, actionKey: key }, (current) => ({
        session_id: current.sessionId,
        request_id: requestId,
        answers,
        ...(current.generation > 0 ? { generation: current.generation } : {}),
      }), () => 'Submit question answers');
    }

    // One arrow keystroke on the Mac. Requires the menu's flow (the server refuses otherwise).
    function submitNav(request = {}) {
      const direction = request.direction === 'next' ? 'next' : request.direction === 'prev' ? 'prev' : '';
      if (!direction) return Promise.resolve({ handled: true, queued: false, consumed: false });
      return send(request, (choice) => ({
        session_id: choice.sessionId,
        nav: direction,
        fingerprint: choice.fingerprint,
        ...(choice.generation > 0 ? { generation: choice.generation } : {}),
      }), () => `Go to ${direction === 'prev' ? 'previous' : 'next'} question`);
    }

    function sendFreeText(request = {}) {
      const pending = request.pending;
      if (!pending) return Promise.resolve(null);
      if ((typeof dependencies.getPendingAnswer === 'function' && dependencies.getPendingAnswer() !== pending)
        || !pending.origin) return Promise.resolve({ handled: true, queued: false, consumed: false });
      const choice = currentChoice();
      if (!choice || pending.fingerprint !== choice.fingerprint || pending.generation !== choice.generation
        || pending.actionKey !== choice.actionKey) {
        return Promise.resolve({ handled: true, queued: false, consumed: false });
      }
      const text = String(request.text || '');
      return send({ ...request, origin: pending.origin, fingerprint: pending.fingerprint, generation: pending.generation, actionKey: pending.actionKey,
        isCurrent: () => typeof dependencies.getPendingAnswer !== 'function' || dependencies.getPendingAnswer() === pending }, (current) => ({
        session_id: current.sessionId,
        value: String(pending.value || ''),
        label: String(pending.label || ''),
        fingerprint: current.fingerprint,
        ...(current.generation > 0 ? { generation: current.generation } : {}),
        text,
      }), () => `Answer terminal question: ${text}`);
    }

    return Object.freeze({ submitChoice, submitForm, submitNav, submitAnswers, sendFreeText });
  }

  return Object.freeze({ createPrivateTerminalChoiceActions });
});
