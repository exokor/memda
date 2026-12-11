(function attachMobileCommandOutcomePolicy(root) {
  'use strict';

  const MAX_BODY_BYTES = 256 * 1024;
  const MAX_BODY_DEPTH = 64;
  // The phone's outcome vocabulary lives in public/m/send-outcome.js now; this
  // module is the outbox's queue/identity policy and delegates the failure classification to that one
  // state machine. Loaded before this file by public/m/index.html; Node tests read it through require.
  const SendOutcome = root.CTMSendOutcome
    || (typeof require === 'function' ? require('./send-outcome') : null);

  function validId(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= 160
      && !/[\x00-\x1f\x7f]/u.test(value) && value.trim() === value
      && validUnicode(value);
  }

  function validUnicode(value) {
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = value.charCodeAt(i + 1);
        if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
        i += 1;
      } else if (code >= 0xdc00 && code <= 0xdfff) return false;
    }
    return true;
  }

  function createId(cryptoSource = root.crypto) {
    if (typeof cryptoSource?.randomUUID === 'function') return `phone_${cryptoSource.randomUUID()}`;
    if (typeof cryptoSource?.getRandomValues !== 'function') throw new Error('secure_command_id_unavailable');
    const bytes = new Uint8Array(16);
    cryptoSource.getRandomValues(bytes);
    return `phone_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
  }

  // One approval intent is (session, approval request, decision). A session-only key made a
  // later request for the same session share the older attempted row's local identity, allowing
  // distinct approval requests to collapse into one during a queue merge.
  function approvalActionKey(sessionId, approvalId, decision) {
    const raw = String(decision || '').trim().toLowerCase();
    const clean = ['deny', 'reject', 'no'].includes(raw) ? 'deny' : ['allow', 'approve', 'yes'].includes(raw) ? 'allow' : raw;
    return JSON.stringify(['approval.respond', String(sessionId || ''), String(approvalId || ''), clean]);
  }

  // The fixed review sentence is deleted (it appears nowhere under public/ or lib/).
  // Callers read the row's OWN reason sentence from the state machine; the name stays for its call sites.
  function outboxReviewStatus(entry) {
    return String(SendOutcome.statusLine(entry) || entry?.lastError || '').trim();
  }

  function cloneStrict(value) {
    const ancestors = new Set();
    const memo = new WeakMap();
    const parts = [];
    let byteCount = 0;
    function append(token, size) {
      if (byteCount + size > MAX_BODY_BYTES) throw new Error('command_body_too_large');
      parts.push(token);
      byteCount += size;
    }
    function stringSize(value, remaining) {
      if (value.length > remaining - 2) throw new Error('command_body_too_large');
      let size = 2;
      for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        if (code === 0x22 || code === 0x5c) size += 2;
        else if (code < 0x20) size += code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 2 : 6;
        else if (code >= 0xd800 && code <= 0xdbff) {
          const next = value.charCodeAt(index + 1);
          if (next >= 0xdc00 && next <= 0xdfff) { size += 4; index += 1; }
          else size += 6;
        } else if (code >= 0xdc00 && code <= 0xdfff) size += 6;
        else if (code <= 0x7f) size += 1;
        else if (code <= 0x7ff) size += 2;
        else size += 3;
        if (size > remaining) throw new Error('command_body_too_large');
      }
      return size;
    }
    function visit(input, depth) {
      if (depth > MAX_BODY_DEPTH) throw new Error('command_body_too_deep');
      if (input === null) { append('null', 4); return null; }
      if (typeof input === 'boolean') { const token = input ? 'true' : 'false'; append(token, token.length); return input; }
      if (typeof input === 'string') { const size = stringSize(input, MAX_BODY_BYTES - byteCount); append(JSON.stringify(input), size); return input; }
      if (typeof input === 'number') {
        if (!Number.isFinite(input)) throw new Error('command_body_invalid_number');
        const token = JSON.stringify(input);
        append(token, token.length);
        return input;
      }
      if (!input || typeof input !== 'object') throw new Error('command_body_not_json');
      if (ancestors.has(input)) throw new Error('command_body_cycle');
      const cached = memo.get(input);
      if (cached) {
        if (depth + cached.height - 1 > MAX_BODY_DEPTH) throw new Error('command_body_too_deep');
        append(cached.canonical, cached.bytes);
        return cached.value;
      }
      const prototype = Object.getPrototypeOf(input);
      const startByteCount = byteCount;
      const startPartCount = parts.length;
      if (Array.isArray(input)) {
        if (prototype !== Array.prototype) throw new Error('command_body_host_object');
        if (input.length > Math.floor((MAX_BODY_BYTES - byteCount - 2) / 2)) throw new Error('command_body_too_large');
        ancestors.add(input);
        const keys = Reflect.ownKeys(input);
        const indexKeys = keys.filter((key) => key !== 'length');
        if (keys.some((key) => typeof key !== 'string') || indexKeys.some((key) => {
          if (!/^(0|[1-9]\d*)$/u.test(key)) return true;
          const index = Number(key);
          return !Number.isSafeInteger(index) || index >= 0xffffffff || String(index) !== key || index >= input.length;
        }) || indexKeys.length > input.length || keys.length !== indexKeys.length + 1) {
          throw new Error('command_body_host_object');
        }
        if (indexKeys.length !== input.length) throw new Error('command_body_sparse_or_accessor');
        append('[', 1);
        const output = [];
        let childHeight = 0;
        for (let index = 0; index < input.length; index += 1) {
          const descriptor = Object.getOwnPropertyDescriptor(input, String(index));
          if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new Error('command_body_sparse_or_accessor');
          if (index) append(',', 1);
          output.push(visit(descriptor.value, depth + 1));
          childHeight = Math.max(childHeight, descriptor.value && typeof descriptor.value === 'object'
            ? memo.get(descriptor.value)?.height || 1 : 1);
        }
        append(']', 1);
        ancestors.delete(input);
        Object.freeze(output);
        const result = { value: output, height: childHeight + 1, bytes: byteCount - startByteCount, canonical: parts.slice(startPartCount).join('') };
        memo.set(input, result);
        return output;
      }
      if (prototype !== Object.prototype && prototype !== null) throw new Error('command_body_host_object');
      ancestors.add(input);
      const output = {};
      const keys = Reflect.ownKeys(input);
      if (keys.length && 2 + keys.length * 4 + keys.length - 1 > MAX_BODY_BYTES - byteCount) throw new Error('command_body_too_large');
      if (keys.some((key) => typeof key !== 'string')) throw new Error('command_body_host_object');
      append('{', 1);
      let field = 0;
      let childHeight = 0;
      for (const key of keys.sort()) {
        if (field) append(',', 1);
        const keySize = stringSize(key, MAX_BODY_BYTES - byteCount);
        append(JSON.stringify(key), keySize);
        append(':', 1);
        const descriptor = Object.getOwnPropertyDescriptor(input, key);
        if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) throw new Error('command_body_accessor');
        Object.defineProperty(output, key, {
          value: visit(descriptor.value, depth + 1), enumerable: true, writable: false, configurable: false,
        });
        childHeight = Math.max(childHeight, descriptor.value && typeof descriptor.value === 'object'
          ? memo.get(descriptor.value)?.height || 1 : 1);
        field += 1;
      }
      append('}', 1);
      ancestors.delete(input);
      Object.freeze(output);
      const result = { value: output, height: childHeight + 1, bytes: byteCount - startByteCount, canonical: parts.slice(startPartCount).join('') };
      memo.set(input, result);
      return output;
    }
    const cloned = visit(value, 0);
    return { body: cloned, canonical: parts.join('') };
  }

  function capture(command) {
    if (!command || !validId(command.id) || typeof command.type !== 'string' || !command.type) {
      throw new Error('invalid_command_identity');
    }
    const captured = cloneStrict(command.body);
    const tuple = { id: command.id, type: command.type, body: captured.body };
    return Object.freeze({ tuple: Object.freeze(tuple), canonical: JSON.stringify([tuple.id, tuple.type, captured.canonical]) });
  }

  function same(left, right) {
    try { return capture(left).canonical === capture(right).canonical; } catch { return false; }
  }

  // The regex classification and its default park are gone. The ONE state machine decides;
  // this maps its decision to the names the app's own callers already read.
  function classifyFailure(entry, error) {
    const payload = error?.payload && typeof error.payload === 'object' ? error.payload : {};
    const decision = SendOutcome.settle(entry, payload, {
      status: Number(error?.status || 0),
      transportError: !(error?.status || error?.code || (payload && Object.keys(payload).length)),
      now: Date.now(),
    });
    if (decision.next === 'delete') return 'delivered';
    if (decision.next === 'requeue_new_id') return 'known_no_effect_new_id';
    if (decision.next === 'retry_same') return 'retry_same';
    if (decision.next === 'reconciling') return 'reconciling';
    return 'not_delivered';
  }

  // Only a row that is still in flight is auto-retried; the two terminal states (and any legacy
  // review state a caller still holds) are not.
  const AUTO_RETRY_STATUSES = new Set(['queued', 'sending', 'retrying', 'reconciling']);
  function automaticRetryAllowed(entry) {
    return !!entry && AUTO_RETRY_STATUSES.has(String(entry.status || ''));
  }

  const MACHINE_NAME_MAX = 200;
  const SESSION_FAILURE_NOT_FOUND = 'session_not_found';
  const SESSION_FAILURE_NOT_LIVE = 'session_not_live';
  const SESSION_FAILURE_RESTARTING = 'machine_restarting';
  const SESSION_FAILURE_UNREACHABLE = 'machine_unreachable';

  /** The refusal code a phone send/approval failed with, across the nested server envelopes.
   *
   * A supplied code wins (the app already derives one); otherwise the same key order the app's
   * responseErrorCode reads — payload, payload.result, payload.result.result, then the Error itself.
   */
  function sessionFailureCode(error, code) {
    const supplied = typeof code === 'string' ? code.trim() : '';
    if (supplied) return supplied.toLowerCase();
    const payload = isRecord(error?.payload) ? error.payload : {};
    const result = isRecord(payload.result) ? payload.result : {};
    const details = isRecord(result.result) ? result.result : {};
    const candidates = [payload.error, payload.code, result.error, result.code, details.error, details.code, error?.code, error?.message];
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim()) return candidate.trim().toLowerCase();
    }
    return '';
  }

  /** The scope a server refusal named.
   *
   * Makes every `insufficient_scope` refusal carry `required_scope` (lib/remote-relay-protocol.js)
   * so the phone can generate the remedy instead of hard-coding it. The field rides the same nested
   * envelopes the failure code does — top-level, payload, payload.result, payload.result.result — and
   * anything that is not a non-empty string is no scope at all.
   */
  function requiredScope(error) {
    for (const envelope of [error?.payload, error?.payload?.result, error?.payload?.result?.result]) {
      if (!isRecord(envelope)) continue;
      const raw = envelope.required_scope === undefined ? envelope.requiredScope : envelope.required_scope;
      if (typeof raw !== 'string') continue;
      const scope = raw.trim().toLowerCase();
      if (scope) return scope;
    }
    return '';
  }

  /** The machine that refused, as the server names it. A non-string or empty name is no name at all. */
  function sessionFailureMachineName(error) {
    for (const envelope of [error?.payload, error?.payload?.result, error?.payload?.result?.result]) {
      if (!isRecord(envelope)) continue;
      const raw = envelope.machine_name === undefined ? envelope.machineName : envelope.machine_name;
      if (typeof raw !== 'string') continue;
      const name = raw.trim().slice(0, MACHINE_NAME_MAX);
      if (name) return name;
    }
    return '';
  }

  /** The ONE plain-text sentence a
   * phone reply or approval shows for a session/machine refusal, or '' for any other code.
   *
   * A missing id is unresolved availability — never "deleted" — and a restart is claimed ONLY for an
   * explicit machine_restarting. No sentence claims the owner is a Mac: the session may live on a
   * Linux box. Nothing here is markup: the callers render the string as text.
   */
  function sessionFailureMessage(error, code) {
    const reason = sessionFailureCode(error, code);
    if (reason === SESSION_FAILURE_NOT_FOUND) return 'CTM could not find this session right now. Refresh the session list before trying again.';
    if (reason === SESSION_FAILURE_NOT_LIVE) return 'This session is not running. Open a live terminal session before sending.';
    if (reason !== SESSION_FAILURE_RESTARTING && reason !== SESSION_FAILURE_UNREACHABLE) return '';
    const machine = sessionFailureMachineName(error);
    if (reason === SESSION_FAILURE_RESTARTING) {
      return `${machine || 'The machine'} is restarting. Wait for it to reconnect, then check delivery before trying again.`;
    }
    return `Cannot reach ${machine || 'the machine'}. Check the connection, then check delivery before trying again.`;
  }

  function isRecord(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  }

  function boundedString(value, maxLength = 8192) {
    return typeof value === 'string' ? value.slice(0, maxLength) : '';
  }

  function inactiveEntry(raw, message) {
    let body = {};
    try {
      if (!isRecord(raw?.body)) throw new Error('invalid_body');
      body = cloneStrict(raw.body).body;
    } catch {
      const draft = boundedString(raw?.text || (isRecord(raw?.body) ? raw.body.text || raw.body.message : ''));
      if (draft) body = { text: draft };
    }
    const text = boundedString(raw?.text || body.text || body.message);
    const rawSession = typeof raw?.sessionId === 'string' ? raw.sessionId : body.session_id || body.sessionId || '';
    return {
      id: raw?.id,
      type: typeof raw?.type === 'string' ? raw.type : '',
      body,
      sessionId: boundedString(rawSession, 256),
      text,
      attachments: [],
      actionKind: boundedString(raw?.actionKind || raw?.action_kind, 128),
      actionKey: boundedString(raw?.actionKey || raw?.action_key, 512),
      enqueuedAt: Number.isFinite(Number(raw?.enqueuedAt || raw?.createdAt)) ? Number(raw?.enqueuedAt || raw?.createdAt) : Date.now(),
      attempts: Math.max(0, Number(raw?.attempts || 0) || 0),
      nextAttemptAt: 0,
      status: 'invalid',
      lastError: message,
    };
  }

  function normalizeEntry(raw, options) {
    if (!raw || typeof raw !== 'object') return null;
    raw = SendOutcome.migrateStoredEntry(raw); // A stored review state loads as a real one
    if (raw.status === 'invalid') return inactiveEntry(raw, boundedString(raw.lastError, 512) || 'This saved queue record is invalid and cannot be sent.');
    if (!validId(raw.id)) return inactiveEntry(raw, 'This saved queue record has no valid command identity and cannot be sent automatically.');
    const type = String(raw.type || ''), body = raw.body;
    if (!options.types.has(type)) return inactiveEntry(raw, 'This saved queue record has an unsupported command type and cannot be sent.');
    if (!isRecord(body)) return inactiveEntry(raw, 'This saved queue record has an invalid body and cannot be sent.');
    let bodySessionId = '';
    try { bodySessionId = body.session_id ?? body.sessionId ?? ''; }
    catch { return inactiveEntry(raw, 'This saved queue record has an invalid body and cannot be sent.'); }
    if (typeof bodySessionId !== 'string' || !bodySessionId.trim()) return inactiveEntry(raw, 'This saved queue record has no valid session target and cannot be sent.');
    const sessionId = raw.sessionId === undefined ? bodySessionId : raw.sessionId;
    if (typeof sessionId !== 'string' || sessionId !== bodySessionId) return inactiveEntry(raw, 'This saved queue record has conflicting session targets and cannot be sent.');
    const attempted = Math.max(0, Number(raw.attempts || 0) || 0) > 0 || ['sending', 'retrying', 'reconciling', 'not_delivered'].includes(String(raw.status || ''));
    let pinned = null;
    if (raw.command !== undefined) {
      try {
        pinned = capture(raw.command).tuple;
        if (!options.types.has(pinned.type) || pinned.id !== raw.id || pinned.type !== type || !isRecord(pinned.body)) {
          return inactiveEntry(raw, 'The saved immutable command conflicts with its queue identity.');
        }
        const pinnedSession = pinned.body.session_id ?? pinned.body.sessionId;
        if (typeof pinnedSession !== 'string' || pinnedSession !== bodySessionId || !same(pinned, { id: raw.id, type, body })) {
          return inactiveEntry(raw, 'The saved immutable command conflicts with its body or session target.');
        }
      } catch {
        return inactiveEntry(raw, 'The saved immutable command record is invalid and cannot be sent.');
      }
    }
    const attachments = Array.isArray(raw.attachments) ? raw.attachments : (Array.isArray(body.attachments) ? body.attachments : []);
    const cleanAttachments = attachments.map((attachment) => {
      if (!attachment || typeof attachment !== 'object') return null;
      const path = String(attachment.path || attachment.url || '').trim();
      const filename = String(attachment.filename || attachment.originalName || 'attachment').trim().slice(0, 240);
      if (!path && !filename) return null;
      return { kind: attachment.kind === 'image' ? 'image' : 'file', filename, path,
        url: String(attachment.url || '').trim(), mimeType: String(attachment.mimeType || '').trim(),
        size: Math.max(0, Number(attachment.size || attachment.uploadSize || 0) || 0) };
    }).filter(Boolean).slice(0, 12);
    const now = Date.now();
    let text = String(raw.text || body.text || body.message || '').trim(), normalizedBody = { session_id: sessionId };
    if (!text && pinned) text = String(pinned.body.text || pinned.body.message || '').trim();
    let actionKind = String(raw.actionKind || raw.action_kind || '').trim();
    let actionKey = String(raw.actionKey || raw.action_key || body.action_key || '').trim();
    if (options.messageTypes.has(type)) {
      if (!text) return null;
      normalizedBody = { session_id: sessionId, text };
    }
    if (type === 'memda.send_message') {
      if (cleanAttachments.length) normalizedBody.attachments = cleanAttachments;
      const modelId = String(body.model_id || body.model || raw.model_id || raw.model || '').trim();
      const modelProvider = options.providerKey(body.model_provider || body.provider || raw.model_provider || raw.provider || '');
      const registryId = String(body.model_registry_id || body.modelRegistryId || raw.model_registry_id || raw.modelRegistryId || '').trim();
      const providerId = String(body.model_provider_id || body.modelProviderId || body.provider_id || raw.model_provider_id || raw.modelProviderId || raw.provider_id || '').trim();
      const routeMode = String(body.model_route_mode || body.modelRouteMode || raw.model_route_mode || raw.modelRouteMode || '').trim();
      if (modelId) Object.assign(normalizedBody, { model_id: modelId, model: modelId, model_provider: modelProvider,
        provider: modelProvider, model_registry_id: registryId, model_provider_id: providerId,
        ...(routeMode ? { model_route_mode: routeMode } : {}), modelPinned: true, allowProviderFallback: false });
    }
    if (type === 'session.select_choice') {
      const submit = body.submit === true || String(body.action || '').toLowerCase() === 'submit';
      const value = String(body.value ?? body.index ?? raw.value ?? raw.index ?? '').trim();
      const label = String(body.label || raw.label || '').trim();
      const fingerprint = String(body.fingerprint || raw.fingerprint || '').trim();
      const generation = Number(body.generation || raw.generation || 0);
      // A nav request carries neither value nor label — one arrow keystroke on the Mac.
      const nav = body.nav === 'prev' ? 'prev' : body.nav === 'next' ? 'next' : '';
      // The structured question form posts `{request_id, answers}` and nothing else —
      // the same field-carried-unless-normalised bug class as `nav` above. Both must survive the
      // queue or the phone's `Submit answers` reaches the server as an empty body.
      const requestId = String(body.request_id ?? raw.request_id ?? '').trim();
      const rawAnswers = body.answers ?? raw.answers;
      const answers = isRecord(rawAnswers) ? rawAnswers : null;
      if (!submit && !nav && !value && !label && !requestId) return null;
      if (requestId && !answers) return null;
      normalizedBody = { session_id: sessionId };
      if (submit) normalizedBody.submit = true;
      else if (requestId) { normalizedBody.request_id = requestId; normalizedBody.answers = answers; }
      else {
        if (nav) normalizedBody.nav = nav;
        if (value) normalizedBody.value = value;
        if (label) normalizedBody.label = label;
        const answerText = String(body.text ?? '').trim();
        if (answerText) normalizedBody.text = answerText;
      }
      if (fingerprint) normalizedBody.fingerprint = fingerprint;
      if (Number.isInteger(generation) && generation > 0) normalizedBody.generation = generation;
      if (!actionKey) actionKey = [sessionId, fingerprint || `${value}:${label}`, submit ? 'submit' : requestId ? 'form' : nav || 'choice'].join(':');
      actionKind = 'terminal-choice';
      text = text || (submit ? 'Submit terminal selection'
        : nav ? `Go to ${nav === 'prev' ? 'previous' : 'next'} question`
        : `Select terminal option${value ? ` ${value}` : ''}${label ? `: ${label}` : ''}`);
    }
    if (type === 'approval.respond') {
      const decision = String(body.decision || body.action || raw.decision || '').trim().toLowerCase();
      const approvalId = String(body.approval_id || body.approvalId || raw.approval_id || raw.approvalId || '').trim();
      if (!approvalId) return null;
      const deny = ['deny', 'reject', 'no'].includes(decision), allow = ['allow', 'approve', 'yes'].includes(decision);
      if (!deny && !allow) return null;
      const cleanDecision = deny ? 'deny' : 'allow';
      normalizedBody = { session_id: sessionId, approval_id: approvalId, decision: cleanDecision };
      // A stored legacy key (`session:approval:allow`) is replaced from the saved body so a replay
      // finds the attempted row by identity instead of minting a second command id.
      actionKey = approvalActionKey(sessionId, approvalId, cleanDecision);
      actionKind = 'approval';
      text = text || (cleanDecision === 'deny' ? 'Deny exact approval' : 'Approve exact approval');
    }
    if (type === 'session.cancel_stream' || type === 'session.submit_input') {
      normalizedBody = { session_id: sessionId };
      if (!actionKey) actionKey = `${sessionId}:${type === 'session.cancel_stream' ? 'cancel-stream' : 'submit-current-input'}`;
      actionKind = type === 'session.cancel_stream' ? 'control' : 'submit-input';
      text = text || (type === 'session.cancel_stream' ? 'Stop session run' : 'Submit current terminal input');
    }
    if (!text) return attempted ? inactiveEntry(raw, 'This attempted queue record has no displayable draft and cannot be sent.') : null;
    const entry = { id: raw.id, type, body: normalizedBody, sessionId, text, attachments: cleanAttachments, actionKind, actionKey,
      enqueuedAt: Number(raw.enqueuedAt || raw.createdAt || now) || now, attempts: Math.max(0, Number(raw.attempts || 0) || 0),
      nextAttemptAt: Math.max(0, Number(raw.nextAttemptAt || 0) || 0), status: String(raw.status || 'queued'), lastError: String(raw.lastError || '') };
    // Carry the outcome send-outcome.js wrote back over the reload, BEFORE the
    // pinned/attempted branches below — those deliberately overwrite the fields they own.
    SendOutcome.carryOutcomeFields(raw, entry);
    if (pinned) {
      entry.command = pinned;
      entry.type = pinned.type;
      entry.body = pinned.body;
    } else if (attempted) {
      try { entry.body = cloneStrict(body).body; }
      catch { return inactiveEntry(raw, 'This attempted queue body is not valid bounded JSON and cannot be sent.'); }
      // No frozen command — nothing was ever sent, so this is an honest not_delivered.
      entry.status = 'not_delivered';
      entry.reason = 'not_dispatched';
      entry.effect = 'unknown';
      entry.action = 'resend';
      entry.lastError = SendOutcome.SAVED_UNCONFIRMED_SENTENCE;
      // The terminal state — like apply()'s not_delivered branch, no reconcile progress and no
      // busy-requeue flag survives a reload of a row that was never dispatched.
      entry.reconcileStartedAt = 0; entry.reconcileStep = 0; entry.autoRequeued = false; entry.message = ''; // like notDispatched(): the sentence is the row's own
    } else {
      entry.command = capture({ id: entry.id, type, body: normalizedBody }).tuple;
    }
    if (raw.manualCheck) {
      // An interrupted manual check replays against the original id — reconcile, never park.
      entry.status = 'reconciling';
      entry.lastError = '';
    }
    if (options.privateContinuityKey !== undefined) {
      const expected = options.privateContinuityKey;
      const stored = raw.privateContinuityKey;
      if (typeof stored === 'string' && /^[a-f0-9]{64}$/.test(stored)) entry.privateContinuityKey = stored;
      if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected) || stored !== expected) {
        // A different sign-in reconciles against the original id (the server namespace-checks it
        // and answers 409 remote_command_conflict if it truly belongs to another one).
        entry.status = 'reconciling';
        entry.lastError = '';
      }
    }
    return entry;
  }

  function mergeEntries(primary, secondary, normalize) {
    const byId = new Map(), byAction = new Map(), invalid = [], invalidIds = new Set();
    // A duplicate whose two copies disagree is not a review state — keep the copy with a frozen
    // command and reconcile it (one same-id replay settles it from the server's stamped result).
    const conflicting = (entry) => { entry.status = 'reconciling'; entry.lastError = ''; };
    const pendingDraft = (item) => !item.attempts && !['reconciling', 'not_delivered'].includes(item.status);
    const add = (raw) => {
      const entry = normalize(raw);
      if (!entry) return;
      if (entry.status === 'invalid' || !validId(entry.id)) {
        invalid.push(entry);
        if (validId(entry.id)) {
          invalidIds.add(entry.id);
          const existing = byId.get(entry.id);
          if (existing) conflicting(existing);
        }
        return;
      }
      if (invalidIds.has(entry.id)) conflicting(entry);
      const actionKey = String(entry.actionKey || '').trim(), current = byId.get(entry.id);
      if (current) {
        if (!same(current.command, entry.command)) {
          conflicting(current);
        } else {
          const prior = { ...current }, attempted = (item) => item.attempts > 0 || ['sending', 'retrying', 'reconciling', 'not_delivered'].includes(item.status);
          if (Number(entry.enqueuedAt || 0) >= Number(current.enqueuedAt || 0)) Object.assign(current, entry);
          if (attempted(prior) || attempted(entry)) {
            current.attempts = Math.max(prior.attempts, entry.attempts);
            current.nextAttemptAt = Math.max(prior.nextAttemptAt, entry.nextAttemptAt);
            current.manualCheck = prior.manualCheck || entry.manualCheck;
            if (['reconciling', 'not_delivered'].includes(prior.status) || ['reconciling', 'not_delivered'].includes(entry.status)) {
              current.status = ['reconciling', 'not_delivered'].includes(prior.status) ? prior.status : entry.status;
              current.lastError = ['reconciling', 'not_delivered'].includes(prior.status) ? prior.lastError : entry.lastError;
            }
          }
        }
        return;
      }
      if (actionKey && pendingDraft(entry)) {
        const pending = byAction.get(actionKey);
        if (pending && pendingDraft(pending)) {
          const newer = Number(entry.enqueuedAt || 0) >= Number(pending.enqueuedAt || 0) ? entry : pending;
          byId.delete(pending.id);
          byId.set(newer.id, newer);
          byAction.set(actionKey, newer);
          return;
        }
      }
      byId.set(entry.id, entry);
      if (actionKey && pendingDraft(entry)) byAction.set(actionKey, entry);
    };
    (Array.isArray(primary) ? primary : []).forEach(add);
    (Array.isArray(secondary) ? secondary : []).forEach(add);
    return [...Array.from(new Set(byId.values())).sort((a, b) => Number(a.enqueuedAt || 0) - Number(b.enqueuedAt || 0)), ...invalid];
  }

  root.CTMMobileCommandOutcomePolicy = Object.freeze({
    MAX_BODY_BYTES, MAX_BODY_DEPTH, validId, createId, approvalActionKey, outboxReviewStatus, capture, same, classifyFailure, automaticRetryAllowed, sessionFailureMessage, requiredScope, normalizeEntry, mergeEntries,
  });
  if (typeof module !== 'undefined' && module.exports) module.exports = root.CTMMobileCommandOutcomePolicy;
})(typeof window !== 'undefined' ? window : globalThis);
