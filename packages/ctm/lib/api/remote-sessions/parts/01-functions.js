'use strict';
const S = require('../state');
// The one list of CTM-authored submission sources, so the wait-resolution gate
// (lib/terminal-input-prepared.js) can tell an automated submission from the owner's own keystrokes.
const { AUTOMATED_SOURCES } = require('../../../automated-submission-index');
// The session-type reads ask the shared family predicate instead of spelling the
// brand literal themselves. The type values written on this path are unchanged.
const { familyEquals } = require('@memda/shared/brand-family');
// The three screen input envelopes.
// Their handler bodies live in their own part (lib/api/remote-screen-input.js); this module only
// registers them, the way it registers every other relay handler below (only the `_deps.`
// prefix moves). `relayHandlers(req)` returns all three `{screenKeys, screenText, screenClick}` in one
// object so the frozen `handleRemoteApi` body does not grow (the spread rides on the `handlers: {`
// line) and carries no comment of its own; `req` is the same request every sibling handler closes over.
const screenInput = require('../../remote-screen-input');



// The phone composer
// writes the attachment's absolute host path into the prompt TEXT
// (`[Image #N: "<path>"]`, public/m/app.js mobileAttachmentReference) and delivers it through this
// module's sendSessionMessage. That text is the only durable record of the attachment — Codex and
// Claude persist the prompt, not CTM's attachment list — so without a manifest written here the
// hub renders a permanent "Restoring image…" card for a box session (root cause).
//
// Fired after delivery succeeds and never awaited by the reply; a failure costs only the
// thumbnail and is reported once as an `[img-refs]` line, never as an unhandled rejection.
//
// Both call sites guard on the injected `dbModule` (always present in production — see
// server/init/13.js `dbModule: S.dbModule`) because the send-path tests lift this handler into a
// bare vm sandbox that supplies only the delivery seam, and a free identifier would throw there.
async function _recordPhonePromptImageRefs(sessionId, text, submittedAt) {
  try {
    const images = await S.extractHostImagePathRefs(text, { imagesDir: S._deps.dbModule.DEFAULT_IMAGES_DIR });
    if (!images.length) return;
    await S._deps.dbModule.recordSessionImageRefs({ sessionId, submittedAt, promptText: text, images });
  } catch (error) {
    // REPORT: the delivery result is already decided by the time this runs.
    console.warn(`[img-refs] phone-send session=${String(sessionId || '').slice(0, 8)} error=${(error && (error.code || error.message)) || 'unknown'}`);
  }
}

function configure(deps = {}) {
  S._deps = deps;
  S.handleInput = deps.handleInput;
}

// The trust-boundary predicate the provenance verify passes as `trustedHop`.
// Authority follows the SAME boundary as presence: a hop counts only if this machine trusts it
// `always`, or it is one of this hub's own boxes (lib/owner-presence-link.js#presenceRecipient — the
// ONE admitted-recipient filter). A relay member outside that boundary makes the whole chain
// `untrusted`, so `chain_verified = 1` can only ever come from inside the boundary. `presenceRecipient`
// already fails closed internally; this wrapper also absorbs a missing link module, so the predicate
// never throws (a throw would be swallowed by verifyOriginChain as "untrusted" anyway).
function _trustedHop(id) {
  try { return require('../../../owner-presence-link').presenceRecipient(id) === true; }
  catch { return false; /* expected: no link registry -> an unknown hop is untrusted (fail closed) */ }
}


// The BOX
// records ONE provenance row for a phone-forwarded prompt, honouring the coordinator's `body.originStamp`
// against the machine-principal link the forward arrived on (lib/prompt-origin-stamp.js
// #honourOriginStamp -- never the frame body). OBSERVATION ONLY: the phone's answer is already decided
// and this runs after it, so a writer fault is swallowed and can never change or delay delivery (the
// same REPORT disposition lib/root-prompt-flow.js#recordDeliveredProvenance uses). A frame with no
// stamp (a local phone action, or an old coordinator) records nothing here.
function _recordPhoneForwardProvenance({ req, sessionId, text, body, message }) {
  try {
    const stamp = body && typeof body === 'object' ? body.originStamp : null;
    if (stamp === null || stamp === undefined) return;
    let textSha256 = null;
    try { textSha256 = require('@memda/shared/agent-memory-source').sourceTextSha256(text); }
    catch { textSha256 = null; /* expected: no hash -> the row carries a NULL text_sha256, never a guess */ }
    let selfInstanceId = null;
    try { selfInstanceId = require('../../../instance-identity-access').getCachedInstanceId() || null; }
    catch { selfInstanceId = null; /* expected: no machine identity -> the local surface is not named */ }
    // Verify the coordinator's per-hop chain before the row is
    // written. A failed verify never blocks or delays the phone's delivery -- the row keeps
    // today's verdict and only chain_verified/verify_code differ.
    //
    // The bound submission id is the ORIGIN-SIGNED PUBLIC command id -- the wire id
    // lib/phone-owner-route.js#_phoneOriginStamp signs over -- NOT the box-local
    // `remote-v2:<sha256>` receipt id, which no origin can know (the coordinator mints it from its own
    // private namespace; lib/remote-command-runtime.js#inputGuard refuses it as a wire id outright).
    // Comparing the phone's public id against the receipt id answered `binding` on EVERY phone forward,
    // so this lane could never verify; lib/root-prompt-flow.js already does it this way
    // (`submissionId: committed.metadata.commandId` to verify, `committed.metadata.receiptId` to
    // record), and the two owner lanes now compare like with like. The public id arrives threaded on
    // the dispatched message (`message.publicCommandId`, set by lib/remote-command-runtime.js from the
    // coordinator's dispatch argument) -- no main-db read happens on this HTTP request path. The
    // RECORDED row keeps `message.id` below, because the receipt id is the id the ledger row and the
    // owner-authority join both carry.
    let chainVerified = 0;
    let verifyCode = null;
    if (Array.isArray(stamp.sigs) && stamp.sigs.length && require('../../../env-flags').provenanceSignEnabled()) {
      const sign = require('../../../prompt-origin-sign');
      const publicCommandId = message && message.publicCommandId ? String(message.publicCommandId) : '';
      const verdict = sign.verifyOriginChain(stamp, {
        targetSessionId: sessionId,
        textSha256,
        submissionId: publicCommandId || null,
        memberKeyOf: sign.pinnedMemberKeyOf(),
        deliveringPeerId: req && req.ctmAuth && typeof req.ctmAuth.peerInstanceId === 'string' ? req.ctmAuth.peerInstanceId : null,
        trustedHop: _trustedHop, // Every hop must be inside the trust boundary
      });
      if (verdict && verdict.ok === true) chainVerified = 1;
      else verifyCode = String((verdict && verdict.code) || 'malformed');
    }
    const pending = require('../../../agent-memory-bootstrap').recordPromptProvenance({
      ctmSessionId: sessionId,
      submissionId: message && message.id ? String(message.id) : null,
      textSha256,
      deliveryPath: 'phone-forward',
      transportKind: 'http',
      // The door verdict on THIS machine is classifyDoor(http, req.ctmAuth) -- today's verdict.
      auth: req && req.ctmAuth,
      stamp,
      queued: false,
      chainVerified,
      verifyCode,
      selfInstanceId,
      deviceId: (message && message.device_id) || (req && req.ctmAuth && req.ctmAuth.deviceId) || null,
    });
    if (pending && typeof pending.then === 'function') pending.then(null, () => {});
  } catch {
    /* expected: provenance is observation only -- a writer fault never changes the phone's delivery */
  }
}

// The provenance row for the deliveries that arrive through the ONE internal
// submission path with an explicit `options.deliveryPath` — the queue-autosend drain ('queue'), a
// program-event / session-ask delivery ('program-event'/'session-ask'). A caller that passes no
// deliveryPath records NOTHING here (the phone forward records at its own call site, which is the only
// other door into this path), so no delivery is ever recorded twice. OBSERVATION ONLY: the delivery is
// already committed when this runs, so a writer fault is swallowed and can never change or delay it.
function _recordSubmissionProvenance({ req, sessionId, text, options, messageId }) {
  try {
    let textSha256 = null;
    try { textSha256 = require('@memda/shared/agent-memory-source').sourceTextSha256(text); }
    catch { textSha256 = null; /* expected: no hash -> the row carries a NULL text_sha256, never a guess */ }
    let selfInstanceId = null;
    try { selfInstanceId = require('../../../instance-identity-access').getCachedInstanceId() || null; }
    catch { selfInstanceId = null; /* expected: no machine identity -> the local surface is not named */ }
    // The queue/program-event re-drive thread carries the enqueuer's stamp, so the
    // chain is verified here too. A failed verify never blocks the re-drive: the row keeps today's
    // verdict and only chain_verified/verify_code differ.
    const queuedStamp = options.originStamp === undefined ? null : options.originStamp;
    let chainVerified = 0;
    let verifyCode = null;
    if (queuedStamp && Array.isArray(queuedStamp.sigs) && queuedStamp.sigs.length
      && require('../../../env-flags').provenanceSignEnabled()) {
      const sign = require('../../../prompt-origin-sign');
      const verdict = sign.verifyOriginChain(queuedStamp, {
        targetSessionId: sessionId,
        textSha256,
        submissionId: messageId ? String(messageId) : null,
        memberKeyOf: sign.pinnedMemberKeyOf(),
        deliveringPeerId: req && req.ctmAuth && typeof req.ctmAuth.peerInstanceId === 'string' ? req.ctmAuth.peerInstanceId : null,
        trustedHop: _trustedHop, // Every hop must be inside the trust boundary
      });
      if (verdict && verdict.ok === true) chainVerified = 1;
      else verifyCode = String((verdict && verdict.code) || 'malformed');
    }
    const pending = require('../../../agent-memory-bootstrap').recordPromptProvenance({
      ctmSessionId: sessionId,
      submissionId: messageId ? String(messageId) : null,
      textSha256,
      deliveryPath: options.deliveryPath,
      // These internal callers are neither a ws socket nor the runtime HTTP door, so the lexical
      // transport is the in-process door: classifyDoor answers application/runtime_api (the local
      // door verdict is never guessed), and only a machine-principal-relayed stamp can name an owner
      // surface (the W3C `stamp` lane in lib/prompt-origin-stamp.js#honourOriginStamp).
      transportKind: 'ws',
      auth: req && req.ctmAuth,
      stamp: queuedStamp,
      queued: options.queued === true,
      chainVerified,
      verifyCode,
      selfInstanceId,
      deviceId: String(options.deviceId || (req && req.ctmAuth && req.ctmAuth.deviceId) || '') || null,
    });
    if (pending && typeof pending.then === 'function') pending.then(null, () => {});
  } catch {
    /* expected: provenance is observation only -- a writer fault never changes this submission's delivery */
  }
}

// A read for a session this hub lists as a MIRROR but whose owner it could not resolve (no
// forwarding target, or a catalog fault) must NOT fall through to this machine's own read — that read
// holds no row for the box's command and answers an empty 200, which the client reads as "absent" and
// resends. Answer the honest 503 instead. No local-Map check is needed beside it:
// `isKnownMirrorSession` reads the ONE ownership resolver, and lib/remote-machine-catalog.js
// `getMirrorSessionMachine` already lets a LOCAL id win (it returns null for it), so a true answer
// here already excludes a local session.
function _answerOwnerUnknownMirror(res, sessionId) {
  if (!sessionId || S._deps.phoneOwnerRoute?.isKnownMirrorSession?.(sessionId) !== true) return false;
  S._deps._sendRemoteJson(res, 503, {
    ok: false, code: 'owner_unknown', error: 'owner_unknown', retryable: true, session_id: sessionId,
  });
  return true;
}

async function handleRemoteApi(req, res, url) {
  const db = S._deps.dbModule.getDb();

  try {
    if (url.pathname === '/api/remote/status' && req.method === 'GET') {
      S._deps._sendRemoteJson(res, 200, await S._deps._remoteRelayStatusPayload(req));
      return true;
    }

    if (url.pathname === '/api/remote/registry' && req.method === 'GET') {
      S._deps._sendRemoteJson(res, 200, { ok: true, registry: S._deps.remoteRelayProtocol.publicRegistry() });
      return true;
    }

    if (url.pathname === '/api/remote/audit' && req.method === 'GET') {
      const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit') || 100)));
      S._deps._sendRemoteJson(res, 200, { ok: true, audit: S._deps.remoteRelayStore.listAudit(db, { limit }) });
      return true;
    }
    if (url.pathname === '/api/remote/submissions' && req.method === 'GET') {
      // A read for a BOX-owned
      // session is answered by the box that ran the command — the anchor holds no row for it. No
      // `session_id` (or a local/unknown one) returns null and this machine's own read runs below.
      const routedRead = S._deps.phoneOwnerRoute
        ? await S._deps.phoneOwnerRoute.routeSubmissionsRead(url, { req })
        : null;
      if (routedRead) { S._deps._sendRemoteJson(res, routedRead.status, routedRead.payload); return true; }
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') || 50)));
      const sessionId = String(url.searchParams.get('session_id') || url.searchParams.get('sessionId') || '').trim();
      const sinceMs = Math.max(0, Number(url.searchParams.get('since_ms') || url.searchParams.get('sinceMs') || 0) || 0);
      if (_answerOwnerUnknownMirror(res, sessionId)) return true;
      const originalSessionSnapshots = new Map(S._deps.sessions);
      await S._deps._remoteCommandRuntime.handleSubmissionsGet({
        req, url, sessionId, sinceMs, limit,
        sendJson: (code, payload) => S._deps._sendRemoteJson(res, code, payload),
        formatSubmission: S._deps._remoteSubmissionPublic,
        isRequestCurrent: () => req.aborted !== true && req.destroyed !== true
          && res.destroyed !== true && res.writableEnded !== true,
        healBeforeReply: async (submissions, originalScope) => {
          const healingScope = Object.freeze({ ...originalScope, sessionSnapshots: originalSessionSnapshots });
          try {
            return await S._deps._mainDbCensus.runOutsideRequestZone(() => S._deps._healRemoteSubmissionRows(submissions, healingScope));
          } catch (error) {
            console.warn(`[remote-submissions] heal failed: ${error.message}`);
            return submissions;
          }
        },
      });
      return true;
    }

    if (url.pathname === '/api/remote/pairing-claims' && req.method === 'POST') {
      const body = await S._deps.readMobileJsonBody(req, 64 * 1024);
      const status = await S._deps.remoteRelayStore.buildRemoteStatus(db);
      if (!S._deps._remoteHostedPairingReady(status)) {
        S._deps._sendRemoteJson(res, 400, {
          ok: false,
          error: 'hosted_pairing_unavailable',
          message: 'Hosted Memda Relay pairing is not connected yet.',
        });
        return true;
      }
      const origin = body.origin || S._deps.requestOrigin(req);
      const label = String(body.label || 'Owner iPhone').trim() || 'Owner iPhone';
      const scopes = body.scopes || ['read', 'respond'];
      const claim = await S._deps.mobileAuthStore.createDeviceClaim(db, {
        label,
        scopes,
        origin,
        createdBy: req.ctmAuth?.deviceId || 'memda-remote-setup',
      });
      const hostedPairUrl = new URL(`/pair/${encodeURIComponent(claim.id)}`, status.instance.mobile_url);
      hostedPairUrl.searchParams.set('secret', claim.secret);
      hostedPairUrl.searchParams.set('instance', status.instance.id);
      const hostedPairUrlText = hostedPairUrl.toString();
      const qrDataUrl = await S._deps.QRCode.toDataURL(hostedPairUrlText, { margin: 1, scale: 5 });
      await S._deps.remoteRelayStore.insertAudit(db, {
        accountId: status.instance.relay_account_id,
        instanceId: status.instance.id,
        action: 'pairing_claim_create',
        risk: 'medium',
        result: 'allow',
        metadata: {
          claim_id: claim.id,
          scopes: claim.scopes,
          hosted_pairing_available: false,
        },
      });
      S._deps._sendRemoteJson(res, 200, {
        ok: true,
        claim: {
          ...claim,
          qr_data_url: qrDataUrl,
          local_pair_url: claim.claimUrl,
          hosted_pair_url: hostedPairUrlText,
          pairing_url: hostedPairUrlText,
        },
        relay: status.relay,
      }, { 'Cache-Control': 'no-store, no-transform' }); // BREACH: never compress a pairing secret
      return true;
    }

    const revokeMatch = url.pathname.match(/^\/api\/remote\/devices\/([^/]+)\/revoke$/);
    if (revokeMatch && req.method === 'POST') {
      const deviceId = decodeURIComponent(revokeMatch[1]);
      await S._deps.mobileAuthStore.revokeDeviceToken(db, deviceId);
      S._deps.closeWsForDeviceIds([deviceId]);
      await S._deps.remoteRelayStore.insertAudit(db, {
        deviceId,
        action: 'device_revoke',
        risk: 'medium',
        result: 'allow',
      });
      S._deps._sendRemoteJson(res, 200, { ok: true });
      return true;
    }
    if (url.pathname === '/api/remote/messages' && req.method === 'POST') {
      let body;
      try {
        body = await S._deps.readMobileJsonBody(req, 256 * 1024);
      } catch {
        S._deps._sendRemoteJson(res, 400, { ok: false, error: 'invalid_remote_command', code: 'invalid_remote_command' });
        return true;
      }
      const rawMessage = body?.message || body;
      const preflight = await S._deps._remoteCommandRuntime.freshHttpContext(req, url);
      if (!preflight.ok) {
        S._deps._sendRemoteJson(res, preflight.status, { ok: false, error: preflight.code, code: preflight.code });
        return true;
      }
      const status = {
        instance: S._deps._remoteRelayBootInstance ? {
          ...S._deps._remoteRelayBootInstance,
          relay_account_id: String(S._deps._remoteRelayBootInstance.relay_account_id || require('../../../env-flags').strFlag('MEMDA_RELAY_ACCOUNT_ID', '') || ''),
        } : null,
      };
      const bound = S._deps.remoteRelayProtocol.bindTrustedEnvelope(rawMessage, {
        accountId: status.instance?.relay_account_id || 'local',
        instanceId: status.instance?.id,
        deviceId: preflight.auth?.deviceId || '',
      });
      if (!bound.ok) {
        const unavailable = bound.error === 'trusted_target_unavailable';
        S._deps._sendRemoteJson(res, unavailable ? 503 : 400, bound);
        return true;
      }
      const message = S._deps.remoteRelayProtocol.normalizeEnvelope(bound.message);
      const guard = S._deps._remoteCommandRuntime.inputGuard(message);
      if (guard) { S._deps._sendRemoteJson(res, guard.status, guard.payload); return true; }
      const initialEnvelope = S._deps.remoteRelayProtocol.authorizeRemoteEnvelope(message, preflight.auth);
      if (!initialEnvelope.ok) {
        const code = String(initialEnvelope.code || initialEnvelope.error || 'unauthorized');
        const statusCode = Number(initialEnvelope.status) || (code === 'unauthorized' ? 401 : 400);
        S._deps._sendRemoteJson(res, statusCode, { ok: false, error: code, code, ...(initialEnvelope.required_scope ? { required_scope: initialEnvelope.required_scope } : {}) }); // A refused envelope names the missing scope; inline, not a module helper, because this function is lifted verbatim into a bare vm (tests/phone-owner-route.test.js) that resolves none.
        return true;
      }
      // The ONE owner-routing
      // choke point. The phone's device scope, step-up and per-type `enabled` were authorized just
      // above; if the session belongs to a BOX, the SAME envelope (id unchanged) is forwarded to the
      // box's own POST /api/remote/messages and the box's answer is the phone's answer. That runs
      // BEFORE `_remoteCommandRuntime.execute`, so the anchor writes no receipt for a routed command —
      // the box's receipt is authoritative. A local or unknown id returns null and the local pipeline
      // below is byte-identical to today.
      const routed = S._deps.phoneOwnerRoute
        ? await S._deps.phoneOwnerRoute.routePhoneMessage(initialEnvelope.message || message, { req })
        : null;
      if (routed) { S._deps._sendRemoteJson(res, routed.status, routed.payload); return true; }
      const result = await S._deps._remoteCommandRuntime.execute({
        namespace: preflight.namespace,
        message,
        auth: preflight.auth,
        trustedTransport: {
          account_id: message.account_id,
          instance_id: message.instance_id,
          device_id: message.device_id,
          created_at: message.created_at || '',
        },
        authorize: async () => {
          const current = await S._deps._remoteCommandRuntime.freshHttpContext(req, url, preflight.namespace);
          if (!current.ok) return current;
          const envelope = S._deps.remoteRelayProtocol.authorizeRemoteEnvelope(message, current.auth);
          if (!envelope.ok) {
            const code = String(envelope.code || envelope.error || 'unauthorized');
            const statusCode = Number(envelope.status) || (code === 'unauthorized' ? 401 : 400);
            return { ok: false, code, status: statusCode };
          }
          return { ok: true };
        },
        handlers: { ...screenInput.relayHandlers(req),
          instanceStatus: () => S._deps._remoteRelayStatusPayload(req),
          listSessions: () => ({
            ok: true,
            sessions: Array.from(S._deps.sessions.values()).map(S._deps._remoteSessionSummary).filter(Boolean),
          }),
          getSession: (sessionId) => {
            const session = S._deps.sessions.get(sessionId);
            return session ? { ok: true, session: S._deps._remoteSessionSummary(session) } : { ok: false, error: 'session_not_found' };
          },
          memdaStatus: async () => {
            try {
              const upstream = await S._deps.memdaClient.requestJson('/api/memda/status');
              return { ok: upstream.status < 400, status: upstream.json?.data || upstream.json || null };
            } catch (err) {
              return { ok: false, error: err.message || 'memda_unavailable' };
            }
          },
          activateSession: async (sessionId, body = {}, message = {}) => {
            return S._deps._activateDeferredSession(req, sessionId, body, message);
          },
          sendSessionMessage: async (sessionId, text, body = {}, message = {}) => {
            // The transcript row the manifest must join against is stamped a beat AFTER
            // this instant (observed gap 1.0 s), so capture it before delivery starts.
            const submittedAt = Date.now();
            const session = S._deps.sessions.get(sessionId);
            if (!session) return { ok: false, error: 'session_not_found' };
            if (!text.trim()) return { ok: false, error: 'message_required' };
            // A LIVE DeepSeek Harness (ACP) session is a child on pipes with no ptyProcess,
            // so _isLiveTerminalSession below can never admit it -- the phone's reply used to be
            // refused `session_not_live` here. It is driven by the SAME prompt lane the desktop
            // uses (dshPromptLane.wrapDeliver -> deliverAcp), injected as deliverAcpSubmission; the
            // phone's message id is the receipt id, so the lane's own storeStatus
            // (_storeRemoteSubmissionStatus) updates the very row the phone polls for
            // received/delivered/failed. Attachments ride body.attachments exactly as the envelope defines
            // them. Anything that is not live (no _acpProcess, or exited) falls through to the
            // existing refusal below, which is what a deferred dsh placeholder needs.
            if (S._deps.isAcpSession(session) && session._acpProcess && session.status !== 'exited' && session.status !== 'closed') {
              const acpMessageId = String(message.id || '').trim();
              if (acpMessageId) await S._deps._createRemoteSubmissionRecord(sessionId, text, {
                messageId: acpMessageId,
                deviceId: message.device_id || req.ctmAuth?.deviceId || '',
                messageType: message.type || 'session.send_message',
                source: 'mobile',
              });
              const acpDelivered = await S._deps.deliverAcpSubmission({
                sessionId, text, parentReceiptId: acpMessageId, source: 'mobile', attachments: body.attachments,
              });
              if (acpDelivered && acpDelivered.ok === true) {
                S._deps.emitHumanSubmit(sessionId);
                if (S._deps.dbModule) _recordPhonePromptImageRefs(sessionId, text, submittedAt); // Not awaited
                _recordPhoneForwardProvenance({ req, sessionId, text, body, message }); // Observation only, never awaited
              }
              return acpDelivered;
            }
            if (!S._deps._isLiveTerminalSession(session)) {
              // A deferred placeholder (post-restart, no PTY yet) can be revived from the
              // phone. Tell the client so it offers Activate instead of retrying forever.
              if (session._restoreDeferred) {
                return {
                  ok: false,
                  error: 'session_not_live',
                  restore_deferred: true,
                  activate_required: true,
                  message: 'This session is asleep on your Mac. Activate it to send.',
                };
              }
              return {
                ok: false,
                error: 'session_not_live',
                message: 'This session is not accepting terminal input.',
              };
            }
            const delivered = await _sendRemoteTerminalSubmission(req, sessionId, text, { message, messageId: message.id, deviceId: message.device_id || req.ctmAuth?.deviceId || '', messageType: message.type || 'session.send_message', body });
            if (delivered && delivered.ok === true) {
              S._deps.emitHumanSubmit(sessionId); // Once per accepted phone message
              if (S._deps.dbModule) _recordPhonePromptImageRefs(sessionId, text, submittedAt); // Not awaited
              _recordPhoneForwardProvenance({ req, sessionId, text, body, message }); // Observation only, never awaited
            }
            return delivered;
          },
          respondApproval: async (sessionId, decision, body = {}, message = {}) => {
            return S._deps._respondToRemoteApproval(req, sessionId, decision, body, message);
          },
          selectChoice: async (sessionId, body = {}, message = {}) => {
            return body.generation != null
              ? S._deps._selectResumePromptChoice(req, sessionId, body, message)
              : S._deps._selectRemoteTerminalChoice(req, sessionId, body, message);
          },
          submitSessionInput: async (sessionId, body = {}, message = {}) => {
            const session = S._deps.sessions.get(sessionId);
            if (!session) return { ok: false, error: 'session_not_found' };
            const runtimeInput = S._deps._runtimeInputBaseForSession(sessionId, session, {
              inputId: message.id ? `remote:${message.id}` : '',
              message,
              messageId: message.id,
              deviceId: message.device_id || req.ctmAuth?.deviceId || '',
              messageType: message.type || 'session.submit_input',
              mode: 'inline',
              source: 'mobile',
              text: '',
              action: 'session.submit_input',
              appendUserInputEvent: false,
              metadata: { key: 'enter' },
            });
            S._deps._recordRuntimeInputAcceptedForSession(sessionId, session, runtimeInput);
            if (!S._deps._isLiveTerminalSession(session)) {
              S._deps._recordRuntimeInputResultForSession(sessionId, session, runtimeInput, 'rejected', 'session_not_live');
              return { ok: false, error: 'session_not_live', message: 'This session is not accepting terminal control input.' };
            }
            // A line-editor TUI (Claude Code / Codex) swallows an Enter that
            // arrives before it has committed the composer's current contents,
            // leaving the reply stuck in the composer — the exact failure the
            // full phone-send path avoids by waiting for the terminal to settle
            // before pressing Enter. This Submit-current-input button used to
            // fire a bare \r instantly, so a tap could no-op and the agent kept
            // waiting. Wait for render settle first, then press Enter, and
            // report whether the terminal actually advanced instead of blindly
            // claiming success.
            const beforeEnterMarker = S._deps._snapshotOutputMarker(session);
            await S._deps._waitForTerminalRenderSettle(session, {
              minMs: S._deps.REMOTE_TERMINAL_SUBMIT_DELAY_MS,
              maxMs: S._deps.REMOTE_TERMINAL_SUBMIT_SETTLE_MAX_MS,
              quietMs: S._deps.REMOTE_TERMINAL_SUBMIT_SETTLE_QUIET_MS,
            });
            const live = S._deps.sessions.get(sessionId);
            if (!S._deps._isLiveTerminalSession(live)) {
              S._deps._recordRuntimeInputResultForSession(sessionId, live || session, runtimeInput, 'rejected', 'session_not_live_before_enter');
              return { ok: false, error: 'session_not_live', message: 'The session stopped before CTM could press Enter.' };
            }
            const composerRows = await S._deps._getHeadlessRows(sessionId, 900); // an unreadable screen is not proof the composer is empty
            if (Array.isArray(composerRows) && S._deps.terminalComposerState(composerRows).empty) {
              S._deps._recordRuntimeInputResultForSession(sessionId, live, runtimeInput, 'rejected', 'composer_empty');
              return { ok: false, error: 'composer_empty', message: 'There is nothing typed in the terminal to submit.' };
            }
            S.handleInput({ auth: req.ctmAuth }, { id: sessionId, data: '\r' }, { authenticatedRemote: true });
            // Give the agent a beat to accept (clear the composer / start a turn),
            // then check whether the terminal output advanced past the Enter.
            await S._deps._waitForTerminalRenderSettle(S._deps.sessions.get(sessionId), {
              minMs: S._deps.REMOTE_TERMINAL_SUBMIT_DELAY_MS,
              maxMs: S._deps.REMOTE_TERMINAL_SUBMIT_SETTLE_MAX_MS,
              quietMs: S._deps.REMOTE_TERMINAL_SUBMIT_SETTLE_QUIET_MS,
            });
            const advanced = S._deps.remoteSubmissionObserver.terminalSubmissionAcceptedByMarker({
              beforeEnterMarker,
              markerNow: S._deps._snapshotOutputMarker(S._deps.sessions.get(sessionId)),
            }).accepted;
            S._deps.recordSessionDiagnostic(sessionId, 'remote-submit-current-input', {
              source: 'remote-api',
              message_id: message.id || '',
              device_id: message.device_id || req.ctmAuth?.deviceId || '',
              advanced,
            });
            S._deps._recordRuntimeInputResultForSession(sessionId, S._deps.sessions.get(sessionId) || session, runtimeInput, advanced ? 'delivered' : 'deferred', advanced ? 'enter_advanced' : 'enter_no_advance');
            return { ok: true, delivered: true, submitted: advanced, key: 'enter' };
          },
          cancelSessionStream: (sessionId, body = {}, message = {}) => {
            const session = S._deps.sessions.get(sessionId);
            if (!session) return { ok: false, error: 'session_not_found' };
            if (familyEquals(session.type, 'memda')) {
              return S._deps._cancelMemdaSessionTurn(sessionId, 'remote-api');
            }
            if (!S._deps._isLiveTerminalSession(session)) {
              return {
                ok: false,
                error: 'session_not_live',
                message: 'This session is not accepting terminal control input.',
              };
            }
            const interrupt = S._deps._injectSessionInterrupt(session, 'remote');
            if (!interrupt.ok) return { ok: false, error: interrupt.reason };
            // Mirror the sibling remote-approval-deny diagnostic (this handler writes
            // the exact same turn-aborting escape byte, just from a different phone
            // action) so "who sent the escape" is attributable from this call site too.
            S._deps.recordSessionDiagnostic(sessionId, 'remote-cancel-stream', {
              source: 'remote-api',
              messageId: message.id || '',
              key: 'escape',
            });
            return { ok: true, delivered: true, key: 'escape' };
          },
          navigatePromptHistory: (sessionId, direction) => {
            const session = S._deps.sessions.get(sessionId);
            if (!session) return { ok: false, error: 'session_not_found' };
            if (!session.ptyProcess || session.status === 'exited' || session.status === 'closed') {
              return {
                ok: false,
                error: 'session_not_live',
                message: 'This session is not accepting terminal control input.',
              };
            }
            const data = direction === 'previous' ? '\x1b[A' : '\x1b[B';
            S.handleInput({ auth: req.ctmAuth }, { id: sessionId, data }, { authenticatedRemote: true });
            return { ok: true, delivered: true, direction, key: direction === 'previous' ? 'arrow_up' : 'arrow_down' };
          },
          sendMemdaMessage: async (sessionId, text, body = {}, message = {}) => {
            const submission = await S._deps._createRemoteSubmissionRecord(sessionId, text, {
              message,
              messageId: message.id,
              deviceId: message.device_id || req.ctmAuth?.deviceId || '',
              messageType: message.type || 'memda.send_message',
            });
            const runtimeInput = S._deps._runtimeInputBaseForSession(sessionId, S._deps.sessions.get(sessionId), {
              inputId: message.id ? `remote:${message.id}` : '',
              message,
              messageId: message.id,
              deviceId: message.device_id || req.ctmAuth?.deviceId || '',
              messageType: message.type || 'memda.send_message',
              adapter: 'memda',
              mode: 'inline',
              source: 'mobile',
              text,
              attachments: Array.isArray(body.attachments) ? body.attachments : [],
              action: 'memda.send_message',
              metadata: { transport: 'remote-memda' },
            });
            S._deps._recordRuntimeInputAcceptedForSession(sessionId, S._deps.sessions.get(sessionId), runtimeInput);
            const session = S._deps.sessions.get(sessionId);
            if (!session && S._deps._isMemdaChatThreadId(sessionId)) {
              const result = await S._deps._sendRemoteMemdaThreadMessage(sessionId, text, body);
              S._deps._recordRuntimeInputResultForSession(
                sessionId,
                null,
                runtimeInput,
                result.ok ? 'delivered' : 'rejected',
                result.ok ? 'memda_default_chat_delivered' : (result.error || 'memda_chat_failed')
              );
              if (submission) {
                S._deps._storeRemoteSubmissionStatus(sessionId, message.id, result.ok ? 'durable_user_message_seen' : 'failed', {
                  reason: result.ok ? 'memda_default_chat_delivered' : (result.error || 'memda_chat_failed'),
                  message: result.ok ? 'Memda accepted this phone reply.' : (result.message || result.error || 'Memda could not accept this phone reply.'),
                  source: 'memda',
                });
              }
              return submission ? { ...result, submission_id: message.id, submission_status: result.ok ? 'durable_user_message_seen' : 'failed' } : result;
            }
            if (!session) {
              if (submission) S._deps._storeRemoteSubmissionStatus(sessionId, message.id, 'failed', { reason: 'session_not_found', message: 'Session was not found.', source: 'remote-api' });
              S._deps._recordRuntimeInputResultForSession(sessionId, null, runtimeInput, 'rejected', 'session_not_found');
              return { ok: false, error: 'session_not_found', submission_id: message.id || undefined, submission_status: submission ? 'failed' : undefined };
            }
            if (!familyEquals(session.type, 'memda')) {
              if (submission) S._deps._storeRemoteSubmissionStatus(sessionId, message.id, 'failed', { reason: 'not_memda_session', message: 'This is not a Memda session.', source: 'remote-api' });
              S._deps._recordRuntimeInputResultForSession(sessionId, session, runtimeInput, 'rejected', 'not_memda_session');
              return { ok: false, error: 'not_memda_session', submission_id: message.id || undefined, submission_status: submission ? 'failed' : undefined };
            }
            if (!text.trim()) {
              if (submission) S._deps._storeRemoteSubmissionStatus(sessionId, message.id, 'failed', { reason: 'message_required', message: 'Message text is required.', source: 'remote-api' });
              S._deps._recordRuntimeInputResultForSession(sessionId, session, runtimeInput, 'rejected', 'message_required');
              return { ok: false, error: 'message_required', submission_id: message.id || undefined, submission_status: submission ? 'failed' : undefined };
            }
            const attachments = Array.isArray(body.attachments) ? body.attachments : [];
            const explicitModel = body.model_id || body.model || '';
            const explicitProvider = body.model_provider || body.provider || '';
            await S._deps.handleMemdaMessage({ auth: req.ctmAuth }, {
              id: sessionId,
              text,
              attachments,
              echoUser: true,
              displayText: text,
              model: explicitModel || session.model_id || '',
              provider: explicitProvider || session.model_provider || '',
              model_registry_id: body.model_registry_id || body.modelRegistryId || session.model_registry_id || '',
              model_provider_id: body.model_provider_id || body.modelProviderId || session.model_provider_id || '',
              modelPinned: body.modelPinned === true || body.model_pinned === true || !!explicitModel || !!session.model_pinned,
              allowProviderFallback: explicitModel ? false : !session.model_pinned,
              runtimeInputId: runtimeInput.inputId,
              messageId: message.id || '',
              source: 'remote-api',
            });
            if (submission) {
              S._deps._storeRemoteSubmissionStatus(sessionId, message.id, 'durable_user_message_seen', {
                reason: 'memda_session_delivered',
                message: 'Memda accepted this phone reply.',
                source: 'memda',
              });
            }
            return { ok: true, delivered: true, submission_id: message.id || undefined, submission_status: submission ? 'durable_user_message_seen' : undefined };
          },
          setMemdaModel: async (sessionId, body = {}) => {
            const session = S._deps.sessions.get(sessionId);
            if (!session) return { ok: false, error: 'session_not_found' };
            if (!S._deps._isMemdaModelConfigurableSession(session)) return { ok: false, error: 'not_memda_session' };
            const pref = await S._deps._persistMemdaSessionModelPreference(session, {
              model_id: body.model_id || body.model || '',
              model_provider: body.model_provider || body.provider || '',
              model_registry_id: body.model_registry_id || body.modelRegistryId || '',
              model_provider_id: body.model_provider_id || body.provider_id || '',
              scope: body.scope || 'session',
              source: 'phone',
              pinned: body.pinned !== false,
            });
            const selection = S._deps._memdaModelSelectionForActiveSession(session);
            return {
              ok: true,
              delivered: true,
              model_id: selection.model_id || null,
              model_provider: selection.model_provider || null,
              model_registry_id: selection.model_registry_id || '',
              model_provider_id: selection.model_provider_id || '',
              model_pinned: !!selection.model_pinned,
              cleared: !pref,
            };
          },
        },
      });
      S._deps._sendRemoteJson(res, S._deps._remoteCommandRuntime.httpStatus(result), result);
      return true;
    }
  } catch (err) {
    // A write-lock-busy error (a cold-start boot storm saturating the db-owner worker)
    // must surface as a retryable 503, never the raw "SQLite write lock busy … <lock path>"
    // string — that leaked to the phone as a red error banner after a restart.
    const busy = S._deps._writeLockBusyApiError(err);
    if (busy) {
      S._deps._sendRemoteJson(res, busy.status, { ok: false, ...busy.body });
    } else if (url.pathname === '/api/remote/messages' || url.pathname === '/api/remote/submissions') {
      S._deps._sendRemoteJson(res, 503, {
        ok: false,
        error: 'remote_command_auth_unavailable',
        code: 'remote_command_auth_unavailable',
      });
    } else {
      S._deps._sendRemoteJson(res, 400, {
        ok: false,
        error: err && err.message ? err.message : 'remote_api_error',
      });
    }
    return true;
  }

  return false;
}

async function _sendRemoteTerminalSubmission(req, sessionId, text, options = {}) {
  S._deps._ownerRecovery.assertAdmission(sessionId);
  const captureTarget = session => S._deps.remoteTerminalTarget.captureRemoteTerminalTarget(sessionId, session, S._deps.sessions, S._deps._terminalProcessGeneration);
  const resolved = typeof S._deps.rootTerminalInputGateway === 'undefined'
    ? (() => {
      const session = S._deps.sessions.get(sessionId);
      return { ok: true, canonical: false, session, target: captureTarget(session),
        messageId: String(options.messageId || options.message_id || options.message?.id || '').trim(),
        messageType: options.messageType || options.message_type || options.message?.type || 'session.send_message',
        source: options.source };
    })()
    : S._deps.rootTerminalInputGateway.resolveSubmission(sessionId, options, captureTarget);
  if (!resolved.ok) return {
    ok: false, error: 'root_permit_invalid', reason: resolved.reason || 'root_permit_invalid', retryable: false,
  };
  const initialSession = resolved.session;
  const target = resolved.target;
  const canonicalRoot = resolved.canonical === true;
  const messageId = resolved.messageId,
    deviceId = String(options.deviceId || options.device_id || options.message?.device_id || req?.ctmAuth?.deviceId || '').trim(),
    messageType = resolved.messageType;
  const rootJobLifetime = canonicalRoot ? S._deps.rootDeliveryRuntime.getRootDeliveryJobLifetime(options.rootDeliveryPermit) : null;
  const rootJobCurrent = () => !canonicalRoot || (rootJobLifetime && S._deps.rootDeliveryRuntime.isRootDeliveryJobLifetimeCurrent(rootJobLifetime, sessionId, messageId)
    && rootJobLifetime.databaseHandle === S._deps.dbModule.getDb() && rootJobLifetime.instanceId === S._deps._instanceIdentityAccess.getCachedInstanceId()
    && rootJobLifetime.session === initialSession && S._deps.sessions.get(sessionId) === initialSession && target.isCurrent());
  if (canonicalRoot && !rootJobCurrent()) return { ok: false, error: 'root_permit_invalid', reason: 'root_permit_invalid', retryable: false };
  const storeStatus = (id, status, details) => S._deps._storeRemoteSubmissionStatus(sessionId, id, status, (options && options.originStamp !== undefined ? { ...details, originStamp: options.originStamp } : details), canonicalRoot ? rootJobLifetime : undefined); // This submission's own stamp rides every status write, so the row keeps naming the owner surface (lib/remote-submission-status.js carries it through; the queue drain reads row.result.originStamp). With no stamp the `details` object is passed through UNCHANGED (identity included)
  let beforeMarker = '', startedAt = Date.now();
  const submissionLabel = messageType === 'web.submit_prompt'
    ? 'prompt'
    : 'phone reply';
  const runtimeInput = S._deps._runtimeInputBaseForSession(sessionId, initialSession, {
    inputId: options.runtimeInputId || options.runtime_input_id || (messageId ? `remote:${messageId}` : ''),
    message: options.message,
    messageId,
    deviceId,
    messageType,
    mode: 'inline',
    source: options.source || 'mobile',
    text,
    attachments: Array.isArray(options.body && options.body.attachments) ? options.body.attachments : [],
    action: options.action || 'session.send_message',
    metadata: {
      transport: 'remote-terminal',
      messageType,
    },
  });
  const replacedResult = () => S._deps.remoteTerminalTarget.terminalTargetReplacedResult(
    messageId, options.source || 'remote-api', result => storeStatus(messageId, 'needs_attention', result));
  if (messageId && !options.remoteSubmissionPreRecorded) {
    const submission = await S._deps._createRemoteSubmissionRecord(sessionId, text, { messageId, deviceId, messageType, source: options.source || 'remote-api', originStamp: options.originStamp !== undefined ? options.originStamp : (options.body && typeof options.body === 'object' ? options.body.originStamp : undefined) }); // The frame's own stamp (a relay frame's, or a phone forward's `body.originStamp`) travels INSIDE the stored record, so the queue-autosend drain can name the surface the owner typed on. Folded onto this line: three test files run this body in a fixed-name vm sandbox, so a new module-level helper is not callable from here
    if (!rootJobCurrent()) return replacedResult();
    if (!S._deps.promptSubmissionContract.isConfirmedSubmissionRecord(submission, { messageId, sessionId, messageType, text }, S._deps.remoteRelayStore.remoteSubmissionConflict)) return Object.assign(S._deps.promptSubmissionContract.unconfirmedRecordResult(), { submission_id: messageId, submission_status: 'blocked' });
  }
  if (!rootJobCurrent() || (target.session && target.ptyProcess && !target.isCurrent())) return replacedResult();
  if (!options.runtimeInputPreRecorded) S._deps._recordRuntimeInputAcceptedForSession(sessionId, initialSession, runtimeInput);
  const blocker = S._deps._remoteTerminalSubmissionBlocker(sessionId, initialSession, Date.now(), { text });
  if (blocker) return refusalForSubmissionBlocker(blocker);
  if (!rootJobCurrent() || !target.isCurrent()) return replacedResult();
  // Resolve the images this submission asks CTM to place BEFORE any PTY write, so a prompt that names
  // a picture CTM cannot put in front of the agent is refused WHOLE -- nothing is typed -- instead of
  // arriving as a bare `[Image #N]` label the agent can never turn into a file. Reached through the one
  // composition site (server/init/14.js) and guarded, because three test files run this body in a
  // fixed-name vm sandbox whose dep table predates the seam; unguarded it would simply be absent and
  // every submission would take today's verbatim path.
  let imagePlan = null;
  if (typeof S._deps.submissionImagePlan === 'function') {
    const imaging = await resolveSubmissionImagePlan();
    if (imaging.replaced) return replacedResult();
    if (imaging.refusal) return imaging.refusal;
    imagePlan = imaging.plan || null;
  }
  // Acquire synchronously after the blocker so concurrent submits cannot interleave.
  const attempt = S._deps.remoteTerminalTarget.acquireRemoteTerminalAttempt(initialSession);
  if (!attempt) return replacedResult();
  try {
    if (!rootJobCurrent() || !target.isExecutionCurrent(attempt)) return replacedResult();
    beforeMarker = S._deps._snapshotOutputMarker(initialSession);
    const data = S._deps._remoteTerminalSubmissionText(text);
    const writePayload = S._deps._remoteTerminalSubmissionWritePayload(initialSession, data);
    const bracketedPaste = writePayload !== data;
    // Read viewport only after admission; failure is weak evidence, not a refusal.
    if (!rootJobCurrent() || !target.isExecutionCurrent(attempt)) return replacedResult();
    const preSubmitRead = await S._deps._getHeadlessViewportRead(sessionId, 700);
    if (!rootJobCurrent() || !target.isExecutionCurrent(attempt)) return replacedResult();
    const submittedWhileGenerating = preSubmitRead.ok
      && S._deps._providerActivelyGenerating(initialSession, S._deps.stripAnsi(String(preSubmitRead.text || '')));
    let beforeEnterMarker = '';
    const writeResult = await S._deps.promptSubmissionContract.executeTerminalWriteSequence({
      payload: writePayload,
      // With resolved images the plan's ordered pastes REPLACE the single text write (each already
      // bracketed-pasted, with its own settle gap); with none, `steps` is undefined and the executor
      // falls back to the one-step `payload` path, byte-identical to before this change.
      steps: imagePlan && Array.isArray(imagePlan.steps) && imagePlan.steps.length ? imagePlan.steps : undefined,
      // Normalize every admission refusal for the write-sequence contract.
      write: payload => canonicalRoot
        ? S._deps.rootTerminalInputGateway.writeRootInput({
          permit: options.rootDeliveryPermit,
          sessionId,
          payload,
          target,
          attempt,
          handleInput: S.handleInput,
        })
        : S._deps.remoteTerminalTarget.writeRemoteTerminalInput({
          handleInput: S.handleInput,
          request: { auth: req.ctmAuth },
          message: { id: sessionId, data: payload },
          isTerminalTargetCurrent: target.isCurrent,
          isTerminalAttemptCurrent: attempt.ownsInitialSession,
          // CTM's own submission sources (program-events / program-lane /
          // session-ask / landing-rewake) carry a newline, so without this they would clear the
          // owner's "Needs You" on every program update. An owner/phone/remote-api send passes ''.
          automatedSource: AUTOMATED_SOURCES.includes(options.source) ? options.source : '',
        }),
      onTextWritten: () => {
        if (!rootJobCurrent() || !target.isExecutionCurrent(attempt)) return;
        if (messageId) {
          storeStatus(messageId, 'typed_to_pty', {
            reason: 'text_written',
            message: 'CTM typed this prompt into the terminal.',
            source: options.source || 'remote-api',
          });
        }
        S._deps.recordSessionDiagnostic(sessionId, 'remote-terminal-submit-text', {
          chars: data.length,
          multiline: data.includes('\n'),
          bracketedPaste,
          enterDelayMs: S._deps.REMOTE_TERMINAL_SUBMIT_DELAY_MS,
        });
      },
      settle: async () => {
        if (!rootJobCurrent() || !target.isExecutionCurrent(attempt)) return;
        await S._deps._waitForTerminalRenderSettle(initialSession, {
          minMs: S._deps.REMOTE_TERMINAL_SUBMIT_DELAY_MS,
          maxMs: S._deps.REMOTE_TERMINAL_SUBMIT_SETTLE_MAX_MS,
          quietMs: S._deps.REMOTE_TERMINAL_SUBMIT_SETTLE_QUIET_MS,
        });
        return rootJobCurrent() && target.isExecutionCurrent(attempt);
      },
      isLive: () => rootJobCurrent() && target.isExecutionCurrent(attempt) && S._deps._isLiveTerminalSession(initialSession),
      onBeforeEnter: () => {
        if (rootJobCurrent() && target.isExecutionCurrent(attempt)) beforeEnterMarker = S._deps._snapshotOutputMarker(initialSession);
      },
    });
    const session = initialSession;
    if (!rootJobCurrent() || target.wasReplaced() || !target.isExecutionCurrent(attempt)) return replacedResult();
    if (!writeResult.ok) {
      // A refused text write is retryable only when the underlying blocker is transient.
      if (writeResult.error === 'terminal_input_refused') {
        const innerReason = String(writeResult.reason || 'pty_unavailable');
        const reason = `terminal_input_${innerReason}`;
        const retryable = !canonicalRoot && innerReason !== 'read_only' && innerReason !== 'owner_mismatch';
        // Text may already be present, so an Enter refusal cannot retry the whole prompt.
        if (writeResult.stage === 'enter') {
          const message = `The text reached the terminal, but CTM could not press Enter (${reason}).`;
          if (messageId) {
            storeStatus(messageId, 'needs_attention', {
              reason: 'enter_refused_after_text',
              retryable: false,
              message,
              source: options.source || 'remote-api',
            });
          }
          S._deps.recordSessionDiagnostic(sessionId, 'remote-terminal-submit-enter-refused', { reason });
          S._deps._recordRuntimeInputResultForSession(sessionId, session, runtimeInput, 'deferred', 'enter_refused_after_text');
          return {
            ok: false,
            error: 'enter_refused_after_text', input_effect: 'partial',
            reason,
            retryable: false,
            message,
            submission_id: messageId || undefined,
            submission_status: messageId ? 'needs_attention' : undefined,
          };
        }
        const message = `CTM could not type into this terminal (${reason}).`;
        const refusedStatus = canonicalRoot ? 'needs_attention' : 'blocked';
        if (messageId) {
          storeStatus(messageId, refusedStatus, {
            reason,
            retryable,
            message,
            source: options.source || 'remote-api',
          });
          if (!canonicalRoot) S._deps._markQueueAutosendDirty(sessionId, reason);
        }
        S._deps.recordSessionDiagnostic(sessionId, 'remote-terminal-submit-write-refused', { reason, retryable });
        S._deps._recordRuntimeInputResultForSession(sessionId, session, runtimeInput,
          canonicalRoot ? 'deferred' : 'rejected', reason);
        return {
          ok: false,
          error: 'terminal_input_refused', input_effect: 'partial',
          reason,
          retryable,
          message,
          submission_id: messageId || undefined, submission_status: messageId ? refusedStatus : undefined, server_autosend: !canonicalRoot && S._deps._queueAutosendReasonAllowed(reason), // Same server-ownership field as the blocker return -- true exactly when this refused write's reason was marked dirty for the autosend drain.
        };
      }
      if (messageId) {
        storeStatus(messageId, 'failed', {
          reason: 'session_not_live_before_enter',
          message: 'The text reached the terminal, but the session stopped before CTM could press Enter.',
          source: options.source || 'remote-api',
        });
      }
      S._deps.recordSessionDiagnostic(sessionId, 'remote-terminal-submit-enter-skipped', { reason: 'session_not_live' });
      S._deps._recordRuntimeInputResultForSession(sessionId, session, runtimeInput, 'rejected', 'session_not_live_before_enter');
      return {
        ok: false,
        error: 'session_not_live', input_effect: 'partial',
        message: 'The text reached the terminal, but the session stopped before CTM could press Enter.',
        submission_id: messageId || undefined,
        submission_status: messageId ? 'failed' : undefined,
      };
    }
    if (!rootJobCurrent() || !target.isExecutionCurrent(attempt)) return replacedResult();
    if (messageId) {
      storeStatus(messageId, 'observing', {
        reason: 'enter_sent',
        message: `CTM pressed Enter and is waiting for the agent to accept the ${submissionLabel}.`,
        source: options.source || 'remote-api',
      });
      if (!rootJobCurrent() || !target.isExecutionCurrent(attempt)) return replacedResult();
      // The observation
      // context, built by a named local and never as a module-level helper -- three test files run
      // this body in a fixed-name vm sandbox (see the note on the success return below), and no
      // module those sandboxes bind owns this object.
      const observationContext = () => ({
        sessionId, messageId, text: data, beforeMarker, beforeEnterMarker, startedAt,
        auth: canonicalRoot ? null : req.ctmAuth,
        rootJobLifetime: canonicalRoot ? rootJobLifetime : undefined,
        // The observation is
        // told which kind of submission it is, so the `remote-v2:` receipt-id fence in
        // `_remoteSubmissionObservationCurrent` (server/parts/13-remote-terminal.js) stops
        // silencing a NON-canonical send whose row is keyed by that id.
        canonicalRoot,
        // The viewport fingerprint, and the geometry its hash folds in, as they stood BEFORE
        // the text was typed (the pre-submit read already carried all three,
        // `lib/headless-term-service/parts/03-functions.js`), so the observer can ask the one honest
        // question a `/`-prefixed command needs: did the SCREEN change, at the SAME size, after
        // Enter while the text is no longer at the composer? Empty/zero when the read failed —
        // absence of evidence, never evidence, and never a resize read as a command being taken.
        beforeSubmitFingerprint: preSubmitRead.ok ? String(preSubmitRead.fp || '') : '',
        beforeSubmitCols: preSubmitRead.ok ? Number(preSubmitRead.cols) || 0 : 0,
        beforeSubmitRows: preSubmitRead.ok ? Number(preSubmitRead.rows) || 0 : 0,
        source: options.source || 'remote-api',
        submittedWhileGenerating,
        preSubmitReadOk: preSubmitRead.ok,
        preSubmitReadReason: preSubmitRead.reason || '',
      });
      S._deps._scheduleRemoteSubmissionObservation(observationContext());
    }
    if (!rootJobCurrent() || !target.isExecutionCurrent(attempt)) return replacedResult();
    if (!options.confirmDelivery) {
      S._deps._recordRuntimeInputResultForSession(sessionId, session, runtimeInput, 'delivered', 'enter_sent');
    }
    S._deps.recordSessionDiagnostic(sessionId, 'remote-terminal-submit-enter', { enterDelayMs: S._deps.REMOTE_TERMINAL_SUBMIT_DELAY_MS });
    if (typeof options.deliveryPath === 'string' && options.deliveryPath) _recordSubmissionProvenance({ req, sessionId, text, options, messageId }); // The ONE success return of the ONE internal submission path — observation only (the delivery above is already committed), guarded, and never a new module-level name (three test files run this body in a fixed-name vm sandbox)
    return {
      ok: true,
      delivered: true,
      submitted: true,
      submission_id: messageId || undefined,
      submission_status: messageId ? 'observing' : undefined,
    };
  } finally {
    attempt.release();
  }

  // Store the blocker refusal, resolve its runtime input, name it in a diagnostic + telemetry, and
  // return the refusal. Declared here, inside the submission body: three test files run this body in a
  // fixed-name vm sandbox, so a module-level helper would not be callable from them.
  function refusalForSubmissionBlocker(blocker) {
    if (messageId) {
      storeStatus(messageId, canonicalRoot ? 'needs_attention' : 'blocked', {
        reason: blocker.reason || blocker.error || 'blocked',
        message: blocker.message || `CTM could not deliver this ${submissionLabel}.`,
        retryable: blocker.retryable === true,
        source: options.source || 'remote-api',
      });
      if (!canonicalRoot) S._deps._markQueueAutosendDirty(sessionId, blocker.reason || blocker.error);
    }
    S._deps._recordRuntimeInputResultForSession(
      sessionId,
      initialSession,
      runtimeInput,
      canonicalRoot ? 'deferred' : S._deps._runtimeInputFailureResultForError(blocker.error),
      blocker.reason || blocker.error || 'blocked'
    );
    S._deps.recordSessionDiagnostic(sessionId, 'remote-terminal-submit-blocked', blocker);
    try {
      S._deps.telemetry.track('remote_terminal_submit_blocked', {
        session_id: String(sessionId || '').slice(0, 8),
        error: blocker.error || 'blocked',
        reason: blocker.reason || '',
      });
    } catch {}
    return messageId
      ? { ...blocker, retryable: canonicalRoot ? false : blocker.retryable === true,
        // server_autosend is the SERVER's own ownership decision, true only when this refusal was stored `blocked` AND marked dirty for the autosend drain, so the phone PARKS only on a row the server really re-drives.
        submission_id: messageId, submission_status: canonicalRoot ? 'needs_attention' : 'blocked', server_autosend: !canonicalRoot && S._deps._queueAutosendReasonAllowed(blocker.reason || blocker.error) }
      : blocker;
  }

  // Resolve this submission's image plan, or the refusal that ends it. `{ replaced: true }` means the
  // target moved on and the caller returns `replacedResult()`; `{ refusal }` is returned verbatim.
  async function resolveSubmissionImagePlan() {
    const planned = await S._deps.submissionImagePlan(
      initialSession,
      text,
      Array.isArray(options.body && options.body.attachments) ? options.body.attachments : []
    );
    if (!rootJobCurrent() || !target.isCurrent()) return { replaced: true };
    if (planned && planned.ok === false && planned.refusal) {
      const refusal = planned.refusal;
      // Same refusal shape and status-recording path as `_remoteTerminalSubmissionBlocker` above: the
      // row is stored, the autosend drain is marked dirty only for a non-canonical send, runtime input
      // is resolved, and a diagnostic + telemetry event name the failure.
      if (messageId) {
        storeStatus(messageId, canonicalRoot ? 'needs_attention' : 'blocked', {
          reason: refusal.reason || refusal.error || 'image_undeliverable',
          message: refusal.message,
          retryable: false,
          source: options.source || 'remote-api',
        });
        if (!canonicalRoot) S._deps._markQueueAutosendDirty(sessionId, refusal.reason || refusal.error || 'image_undeliverable');
      }
      S._deps._recordRuntimeInputResultForSession(
        sessionId,
        initialSession,
        runtimeInput,
        canonicalRoot ? 'deferred' : S._deps._runtimeInputFailureResultForError(refusal.error),
        refusal.reason || refusal.error || 'image_undeliverable'
      );
      S._deps.recordSessionDiagnostic(sessionId, 'remote-terminal-submit-image-undeliverable', refusal);
      if (S._deps.telemetry && typeof S._deps.telemetry.track === 'function') {
        // `telemetry.track` never throws (lib/ctm-telemetry-forward.js wraps the sink), so no new
        // silent-catch site is needed here.
        S._deps.telemetry.track('remote_terminal_submit_image_undeliverable', {
          session_id: String(sessionId || '').slice(0, 8),
          error: refusal.error || 'image_undeliverable',
          reason: refusal.reason || '',
        });
      }
      return {
        refusal: messageId
          ? { ...refusal, retryable: false, submission_id: messageId, submission_status: canonicalRoot ? 'needs_attention' : 'blocked', server_autosend: false }
          : refusal,
      };
    }
    if (planned && planned.ok !== false && planned.plan) return { plan: planned.plan };
    return {};
  }
}
exports._recordPhonePromptImageRefs = _recordPhonePromptImageRefs;
exports._recordPhoneForwardProvenance = _recordPhoneForwardProvenance;
exports.configure = configure;
exports.handleRemoteApi = handleRemoteApi;
exports._sendRemoteTerminalSubmission = _sendRemoteTerminalSubmission;
