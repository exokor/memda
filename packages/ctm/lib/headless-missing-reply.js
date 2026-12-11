'use strict';

// A resume of a pool-hosted session could hang for the full hard ceiling while the agent was
// demonstrably alive: the viewport read never classified, so no readiness evidence was ever
// gathered and the resume re-reported no output until the ceiling fired.
//
// Cause: a headless request can be ACCEPTED and then never answered. `postHeadlessMessage()`
// returns true when a host adapter exists and the pool socket write succeeds — the ROUTE is
// live — but `workers/session-host-pool-process.js handleHeadlessMessage()` returned early with
// NO REPLY whenever it had no per-session `state` for that sessionId (only composer-probe,
// mirrors-report and trim-mirrors were handled). The caller
// (`server.js _getHeadlessViewportRead`) then timed out at 900 ms, `resolveQuietDeadline` recorded
// an unreadable mirror and re-armed with no cap, so the viewport was never classified and no
// readiness evidence was ever gathered. Same class as the retained-corpse bug
// (lib/hosted-adapter-liveness.js): route existence read as the ability to serve.
//
// The invariant this file exists to keep: A REQUEST THAT CARRIES A requestId AND IS ACCEPTED MUST
// BE ANSWERED — with `missing: true` when there is nothing to read. "No reply" is the one outcome
// a bounded caller cannot distinguish from a hung host, so it must never be reachable.
//
// Pure and shared so the router's not-routed path and the pool's no-state path answer IDENTICALLY
// and cannot drift apart the way they already had.

function headlessMissingReplies(message) {
  const msg = message && typeof message === 'object' ? message : {};
  const base = { sessionId: msg.sessionId, requestId: msg.requestId };
  switch (msg.type) {
    case 'serialize':
      return [{ type: 'serialized', ...base, data: '', cols: 0, rows: 0, fp: '', missing: true }];
    // 'serialize-bootstrap' shares its body with 'serialize' in handleMessage
    // (lib/headless-term-service.js:1796-1804), so it must share the REPLY TYPE too. The bootstrap
    // gate listens only for `type === 'serialized'` with its own requestId (server.js:40730) and
    // clears the moment `bootstrap` is absent (server.js:40746-40749, reason 'serialize-invalid').
    // The generic default answer below produced 'serialize-bootstrap-result', which the gate ignored
    // -- an honest "missing" was indistinguishable from a hung host, and the cold client waited out
    // the 3 s deadline (reason 'deadline', phase 'serializing').
    case 'serialize-bootstrap':
      return [{ type: 'serialized', ...base, data: '', cols: 0, rows: 0, fp: '', bootstrap: null, missing: true }];
    // 'recheck' is answered with 'feed-result' on BOTH normal branches (lib/headless-term-service.js:1506-1510
    // for a session with no mirror, :1532-1544 for a live one) -- server.js keys the pending approval
    // entry on that type, so the generic 'recheck-result' left the caller waiting for a reply it never got.
    case 'recheck':
      return [{
        type: 'feed-result', ...base, hasApproval: false, providerId: null, text: null,
        rawDetected: false, rawText: null, debugLines: [], missing: true,
      }];
    // The bootstrap handshake's two post-serialize ops answer 'terminal-bootstrap-activated' /
    // 'terminal-bootstrap-flushed', keyed by clientId + socketGeneration + requestId
    // (lib/headless-term-service.js:1956-1960, :1969-1973). server.js clears its gate only when it can
    // find the client by those three fields, and an `accepted: false` is what turns "there is no host
    // state to activate/flush" into an immediate failure instead of the gate's phase deadline
    // (server.js:31247-31260 activated, :31300-31346 flushed).
    case 'terminal-bootstrap-ack':
      return [{
        type: 'terminal-bootstrap-activated', ...base,
        clientId: String(msg.clientId || ''), socketGeneration: Number(msg.socketGeneration || 0),
        accepted: false, missing: true,
      }];
    case 'terminal-bootstrap-flush':
      return [{
        type: 'terminal-bootstrap-flushed', ...base,
        clientId: String(msg.clientId || ''), socketGeneration: Number(msg.socketGeneration || 0),
        accepted: false, throughSeq: 0, missing: true,
      }];
    // The archive-quiesce barrier and the painted-row drop both always post their own reply type
    // (lib/headless-term-service.js:2173, :2180) -- the caller matches on (type, sessionId, requestId).
    case 'flush-archive':
      return [{ type: 'archive-flushed', ...base, missing: true }];
    case 'drop-painted':
      return [{ type: 'painted-dropped', ...base, missing: true }];
    case 'getViewportText':
      return [{ type: 'viewport-text', ...base, text: '', missing: true, cols: 0, rows: 0 }];
    case 'getText':
      return [{ type: 'text', ...base, text: '', missing: true }];
    case 'getRows':
      return [{ type: 'rows', ...base, rows: [], missing: true }];
    // The styled-viewport sibling of `getRows`. Without this arm the request fell to
    // the generic `default:` reply (`getScreen-result`), which the reader's `type === 'screen'` listener
    // does not match -- i.e. the caller waited out its whole 1 s bound, the exact "accepted and never
    // answered" shape this file exists to make unreachable.
    case 'getScreen':
      return [{ type: 'screen', ...base, screen: null, missing: true }];
    case 'fingerprint':
      return [{ type: 'fingerprinted', ...base, fp: '', cols: 0, rows: 0, scrollbackLen: 0, missing: true }];
    case 'mirror-status':
      return [{ type: 'mirror-status-result', ...base, known: false, mirrorScrollbackRows: 0 }];
    case 'painted-read':
      return [{ type: 'painted-read-result', ...base, known: false, epoch: 0, top: 0, pinned: 0, floor: 0, revision: 0, revisedFrom: null, breaks: [], from: 0, rows: [], paintedAfter: null }];
    case 'composer-probe':
      return [{
        type: 'composer-probe-result', ...base,
        known: false, composerActive: false, composerTokens: [], bufferTokens: [],
        missing: true, timedOut: false, mutationSeq: 0, feedAgeMs: -1,
        dialog: { active: false, kind: '' },
      }];
    case 'keyframe-req': {
      const shared = {
        sessionId: msg.sessionId,
        clientId: String(msg.clientId || ''),
        socketGeneration: Number(msg.socketGeneration || 0),
        requestToken: String(msg.requestToken || '').slice(0, 128),
      };
      const out = [{ type: 'keyframe-route-status', ...shared, route: 'hosted-missing' }];
      out.push({
        type: 'keyframe-request-status', ...shared,
        disposition: 'rejected', reason: 'host-missing',
      });
      return out;
    }
    default:
      // A request carrying a requestId that this table does not know is exactly how the incident
      // happened: silence. Answer it generically so the caller's bounded wait always resolves.
      return msg.requestId
        ? [{ type: `${String(msg.type || 'unknown')}-result`, ...base, missing: true, unsupported: true }]
        : [];
  }
}

module.exports = { headlessMissingReplies };
