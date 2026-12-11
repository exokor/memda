'use strict';

const fs = require('fs');
const path = require('path');
const pushStore = require('./mobile-push-store');
const { runOutsideRequestZone } = require('./main-db-census');
// `ownerRouteTargets` reorders the per-subscription send loop so the owner's active surface is served
// first (`pushDecision` may defer a low/normal push). Owner-route is pure, so this module
// owns every impure edge: which presence view to read, and the deferred-push queue below.
const flags = require('./env-flags');
const { ownerRouteTargets, pushDecision, DELAYED_PUSH_MS } = require('./owner-route');
// A notification titles the machine
// through the ONE label policy, so a caller that passes an id in `machineName` is still shown a name.
const { ownerNameOf, THIS } = require('./machine-owner-label');

const CATEGORY_SEVERITY = Object.freeze({
  waiting: 'high',
  approval: 'high',
  crashed: 'high',
  finished: 'medium',
  memda: 'low',
  memda_repair: 'high',
  test: 'low',
  // A landing code red — main is red
  // past the cap and the queue made no automatic change. High: it must wake a phone in quiet hours.
  landing_code_red: 'high',
  // A connection method
  // (today the relay/phone-access path) moved into a BROKEN state. High for the same reason: the
  // owner's phone may be unreachable for hours, and a quiet-hours suppression would hide it.
  connection_broken: 'high',
  // An agent needed
  // the screenshot/browser tool and hit a gap (lib/local-browser/need-notify.js). MEDIUM on purpose —
  // Not a quiet-hours waker: the notification is held overnight rather than buzzed.
  tool_unavailable: 'medium',
  // CTM came back up and
  // found declared work (a restart-inhibitor hold) whose HOLDER DIED while CTM was down — a restart or
  // a reboot interrupted it. High, like `crashed`: it is the class quiet hours never suppress. A lost
  // hold is not a curiosity the owner should meet at breakfast, and the number is the whole message.
  restart_interrupted: 'high',
  // A "restart when
  // idle" intent whose deadline passed before the box went idle. HIGH, like `crashed` and
  // `restart_interrupted`: the owner asked for this restart and it still has not happened — a stale
  // wait is exactly what quiet hours must not hide until breakfast. The body names the blockers (never
  // a private reason — those stay in `privatePreview`).
  restart_intent_expired: 'high',
  // A filesystem holding $HOME or
  // a scanned repo fell below the free-space alarm threshold. High for the same reason as `crashed`:
  // a full disk stops every agent on the box, and this is the one push that must reach the owner
  // before it does — quiet hours must not hold it until breakfast.
  disk_low: 'high',
  // A desktop browser is
  // asking to be paired as the owner and presence could not approve it (no enrolled key yet). High,
  // like `approval`: the owner must act on their phone before the page's 10-minute pairing TTL runs
  // out, and quiet hours must not hold the one notice that a pairing is waiting. The category name is
  // the spec's own `kind` string, hyphen and all.
  'desktop-pairing': 'high',
});

// How often the
// dispatcher re-reads the deliverable-subscription count. The count is served from a CACHE (see
// `subscriptionCount`) because the read is a synchronous main-DB query the request-zone census guard
// refuses inside any request — the frame builder and the status read both run there. One minute is the
// bound on how stale a count may be; `refreshSubscriptionCount()` is the only writer. Refresh-on-subscribe
// is deliberately NOT wired: a subscribe handler runs inside the request zone (AsyncLocalStorage carries
// into its `setImmediate`), so a read there is exactly the in-request main-DB read the census guard refuses — the
// 60 s tick plus the boot fill are the whole of it.
const SUBSCRIPTION_COUNT_REFRESH_MS = 60000;

function loadWebPush() {
  return require('web-push');
}

// The DEFAULT presence view — the process owner-presence runtime, or null when
// the CTM_OWNER_PRESENCE kill switch is off (then no routing and no deferral change anything).
// Read lazily so this module never forces the presence runtime's module graph at load.
function defaultPresenceView() {
  const runtime = require('./owner-presence-runtime');
  return runtime.enabled() ? runtime.view() : null;
}

// The DEFERRED-push queue. One low/normal phone push deferred while the owner is on a
// desktop waits here until `flushDeferredPushes` re-checks it after DELAYED_PUSH_MS. NO timer is
// created: the re-check rides idle-notify's own check loop (lib/idle-notify.js), which calls
// flushDeferredPushes on every idle-prober pass — the same "ride an existing tick" rule the presence
// link follows. A module-level queue, not per-instance: CTM builds exactly ONE dispatcher at boot
// (server/init/05.js), and a deferred item must be reachable from whichever instance flushes it.
const _deferredPushes = [];

// The queue's ACCOUNTING. Every entry that leaves `_deferredPushes` without a
// send is counted here with its reason, so no code path can silently drop a push that presence merely
// deferred. `skipped` is keyed by the sentinel's own reason (`waiting-resolved` for the wait rule);
// `failed` is a delivery that threw (REPORTed, never rethrown into the tick).
const _deferredStats = { sent: 0, failed: 0, skipped: Object.create(null) };

/**
 * Re-check every deferred push whose DELAYED_PUSH_MS window has elapsed and send
 * it iff the item is still unseen. Driving this from an EXISTING tick (never a new timer) is what
 * keeps a per-item `setTimeout` — a stabilization-lint "recovery timer surface" — out of the tree.
 *
 * An OVERDUE entry is NOT discarded — it is evaluated exactly like a due one, so a
 * machine that was quiet past the window still delivers rather than loses the push. The only way an
 * entry leaves the queue without a send is the sentinel proving it seen (a resolved wait, or — if one
 * is ever wired — the owner having looked); `deferredPushStats().skipped` counts that by reason.
 *
 * @param {{now?:number, isUnseen?:(entry:object)=>boolean|string}} [options]
 *   `isUnseen(entry)` is the "still current and unresolved" sentinel: it returns `true` when
 *   the push is still unseen, or a non-empty reason string (`'waiting-resolved'`) when it is seen.
 *   Any other value (including a throw) is treated as UNSEEN, because presence may only reorder or
 *   defer, never drop. lib/idle-notify.js supplies the real sentinel.
 * @returns {Promise<{checked:number, sent:number, skipped:number, skippedReasons:object, pending:number}>}
 */
async function flushDeferredPushes(options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const isUnseen = typeof options.isUnseen === 'function' ? options.isUnseen : () => true;
  const due = [];
  for (let index = _deferredPushes.length - 1; index >= 0; index -= 1) {
    if (_deferredPushes[index].dueAt <= now) due.push(_deferredPushes.splice(index, 1)[0]);
    // Not yet due: leave it in the queue (there is no expiry path).
  }
  due.reverse(); // send oldest-first, matching arrival order
  let sent = 0;
  let skipped = 0;
  const skippedReasons = Object.create(null);
  for (const entry of due) {
    let verdict = true;
    try {
      verdict = isUnseen(entry);
    } catch {
      // HANDLE: a broken sentinel must never DROP an unseen push — it is delivered.
      verdict = true;
    }
    if (verdict !== true) {
      const reason = typeof verdict === 'string' && verdict ? verdict : 'seen';
      skipped += 1;
      skippedReasons[reason] = (skippedReasons[reason] || 0) + 1;
      _deferredStats.skipped[reason] = (_deferredStats.skipped[reason] || 0) + 1;
      continue;
    }
    try {
      const db = entry.dispatcher._getDb();
      if (!db) { _deferredStats.failed += 1; continue; } // REPORT: no db to deliver through (never silent — counted)
      await entry.dispatcher._deliver(db, entry.notification, entry.targets, now);
      sent += 1;
      _deferredStats.sent += 1;
    } catch (error) {
      _deferredStats.failed += 1;
      // REPORT: a deferred delivery that throws is dropped from the queue but never rethrown into
      // the tick that drove the re-check — presence must not break the prober.
      if (entry.dispatcher._logger?.warn) {
        entry.dispatcher._logger.warn(`[mobile-push] deferred delivery failed: ${error && error.message || error}`);
      }
    }
  }
  return { checked: due.length, sent, skipped, skippedReasons, pending: _deferredPushes.length };
}

/** Pending deferred-push count (tests + telemetry). */
function deferredPushCount() {
  return _deferredPushes.length;
}

/** Deferred-push stats: pending count + lifetime sent/failed/skipped-by-reason. */
function deferredPushStats() {
  return {
    pending: _deferredPushes.length,
    sent: _deferredStats.sent,
    failed: _deferredStats.failed,
    skipped: { ..._deferredStats.skipped },
  };
}

/** Test-only: drop every pending deferred push and reset the counters (no sends). */
function _resetDeferredForTest() {
  _deferredPushes.length = 0;
  _deferredStats.sent = 0;
  _deferredStats.failed = 0;
  _deferredStats.skipped = Object.create(null);
}

function ensureVapidKeys(configDir, options = {}) {
  const webPush = options.webPush || loadWebPush();
  const fsImpl = options.fs || fs;
  const filePath = options.filePath || path.join(configDir, 'vapid.json');
  try {
    const existing = JSON.parse(fsImpl.readFileSync(filePath, 'utf8'));
    if (existing?.publicKey && existing?.privateKey) {
      try { fsImpl.chmodSync(filePath, 0o600); } catch {}
      return { ...existing, filePath };
    }
  } catch {}
  const keys = webPush.generateVAPIDKeys();
  fsImpl.mkdirSync(path.dirname(filePath), { recursive: true });
  fsImpl.writeFileSync(filePath, JSON.stringify(keys, null, 2), { mode: 0o600 });
  try { fsImpl.chmodSync(filePath, 0o600); } catch {}
  return { ...keys, filePath };
}

function sanitizePreview(value, maxLen = 64) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function deepLinkFor(notification) {
  if (notification.deepLink) return String(notification.deepLink);
  if (notification.taskId) return `/m/#memda/task/${encodeURIComponent(notification.taskId)}`;
  if (notification.sessionId) return `/m/#agent/${encodeURIComponent(notification.sessionId)}`;
  return '/m/';
}

function normalizeNotification(input = {}, now = Date.now()) {
  const category = String(input.category || '').trim();
  if (!CATEGORY_SEVERITY[category]) throw new Error('notification_category_invalid');
  const sessionId = input.sessionId ? String(input.sessionId) : '';
  const taskId = input.taskId ? String(input.taskId) : '';
  const createdAt = Number(input.createdAt || now);
  const stateKey = String(input.stateKey || input.state || input.reason || createdAt);
  const id = String(input.id || `${category}:${sessionId || taskId || 'global'}:${stateKey}`);
  return {
    id,
    category,
    source: String(input.source || 'ctm'),
    sessionId,
    taskId,
    severity: input.severity || CATEGORY_SEVERITY[category],
    createdAt,
    deepLink: deepLinkFor({ ...input, sessionId, taskId }),
    privatePreview: sanitizePreview(input.privatePreview || input.preview || ''),
    runtimeMs: Number(input.runtimeMs || 0),
    // How many declared holds the push announces. A COUNT, never a reason — the reasons
    // ride `privatePreview` alone, which only a preview-enabled device renders. 0 for every other
    // category, which reports no count.
    count: Number.isSafeInteger(Number(input.count)) && Number(input.count) > 0 ? Number(input.count) : 0,
    // The exact per-code words a caller (lib/local-browser/need-notify.js) supplies — the
    // table substitutes <machine>/hub/title, so the category cannot own a static sentence. Empty
    // for every other category, where `titleFor`/`genericBodyFor` keep their own copy.
    title: String(input.title || ''),
    body: String(input.body || ''),
    // The waiting fingerprint this push announces, when the caller has one
    // (lib/idle-notify.js's waiting-input push carries the per-prompt fingerprint). It is carried
    // through untouched so the deferred re-check can tell "the wait I announced is still current"
    // from "that wait resolved and a new one was raised". Empty for every non-waiting category.
    fingerprint: String(input.fingerprint || ''),
    // The OWNER's next action for a waiting push, when the caller has the rule's verdict
    // (lib/idle-notify.js). It is a fixed, non-private imperative ("Approve or deny: …"), so it may
    // ride the generic body below; empty for every caller that supplies none, which keeps the
    // category's own sentence.
    action: String(input.action || ''),
  };
}

function titleFor(notification) {
  switch (notification.category) {
    case 'waiting': return 'CTM agent waiting';
    case 'approval': return 'CTM approval needed';
    case 'crashed': return 'CTM agent crashed';
    case 'finished': return 'CTM agent finished';
    case 'memda': return 'Memda update';
    case 'memda_repair': return 'Memda needs repair';
    case 'test': return 'CTM notifications enabled';
    case 'landing_code_red': return 'CTM landing: CODE RED';
    // The relay/phone-access path is broken; the body names which method and why (the
    // generic body is the quiet-hours form, where no preview is shown).
    case 'connection_broken': return 'CTM: phone access is down';
    // The caller's per-code words. The generic body below is only a
    // fallback for a caller that supplied none.
    case 'tool_unavailable': return notification.title || 'CTM: tool unavailable';
    // The category owns these words, never the caller. The only per-event detail is the
    // count, and it belongs in the body — a reason is private and never reaches a title.
    case 'restart_interrupted': return 'Restart interrupted declared work';
    // The owner's scheduled restart is still waiting. The category owns the title; the
    // caller's per-event body (which blockers, how long) rides `notification.body` below.
    case 'restart_intent_expired': return 'Restart still waiting';
    // The title is the category's own fixed sentence, never the caller's — the machine
    // label and the code are the per-event detail and belong in the body (below).
    case 'desktop-pairing': return 'A browser wants to act as you';
    default: return 'CTM update';
  }
}

/**
 * The count-only body for `restart_interrupted` — the quiet-hours form of the notice.
 * The reasons stay in `privatePreview`, so this function must never name one.
 */
function restartInterruptedBody(count) {
  const n = Number(count);
  if (!Number.isSafeInteger(n) || n <= 0) return 'Declared work was interrupted by a restart or reboot. Open CTM for details.';
  return n === 1
    ? '1 declared hold was interrupted by a restart or reboot. Open CTM for details.'
    : `${n} declared holds were interrupted by a restart or reboot. Open CTM for details.`;
}

function genericBodyFor(notification) {
  switch (notification.category) {
    case 'waiting': return notification.action || 'An agent is waiting for your response.';
    case 'approval': return 'An agent needs an approval decision.';
    case 'crashed': return 'An agent stopped unexpectedly.';
    case 'finished': return 'An agent finished a long-running task.';
    case 'memda': return 'Memda has an update for you.';
    case 'memda_repair': return 'Memda needs attention. CTM will keep checking; open CTM for repair details.';
    case 'test': return 'Push delivery is working for this device.';
    case 'landing_code_red': return 'Main is red past the code-red cap. Open CTM and run land status.';
    case 'connection_broken': return 'Phone access is down. Open CTM on the Mac for connection details.';
    // The caller's per-code body, already ≤140 chars.
    case 'tool_unavailable': return notification.body || 'An agent needed a tool that is unavailable. Open CTM for the cause and the one fix step.';
    // The count, and nothing private.
    case 'restart_interrupted': return restartInterruptedBody(notification.count);
    // The caller's per-event body ("Restart still waiting on <labels> after <duration>"),
    // already ≤140 chars; this generic form is the quiet-hours fallback for a caller that supplied none.
    case 'restart_intent_expired': return notification.body || 'A scheduled restart is still waiting for the box to go idle. Open CTM for details.';
    // The caller's `<machine_label> · code <code>` body — the owner needs BOTH to match
    // the page on screen, and neither is private (no session content crosses it). The fallback is only
    // for a caller that supplied none.
    case 'desktop-pairing': return notification.body || 'A browser wants to act as you. Open CTM to approve or deny.';
    default: return 'Open CTM on your phone for details.';
  }
}

function urgencyFor(notification) {
  if (notification.severity === 'high') return 'high';
  if (notification.severity === 'medium') return 'normal';
  return 'low';
}

function payloadFor(notification, settings = {}) {
  const includePreview = !!settings.include_preview && !!notification.privatePreview;
  const title = titleFor(notification);
  const body = includePreview ? notification.privatePreview : genericBodyFor(notification);
  const appBadge = notification.severity === 'high' ? 1 : 0;
  return {
    id: notification.id,
    category: notification.category,
    severity: notification.severity,
    title,
    body,
    tag: notification.id,
    renotify: notification.severity === 'high',
    timestamp: notification.createdAt,
    web_push: 8030,
    notification: {
      title,
      body,
      navigate: notification.deepLink,
      app_badge: appBadge,
    },
    badgeCount: appBadge,
    data: {
      deepLink: notification.deepLink,
      sessionId: notification.sessionId || '',
      taskId: notification.taskId || '',
      category: notification.category,
    },
  };
}

// The routing identity of a subscription target: `ownerRouteTargets` reorders by
// (machine, channel, surfaceId), and a subscription has no machine — the phone bell is a push on
// whichever machine runs this dispatcher. The id is unique per target so the reordered list maps
// back 1:1.
function routeSurfaceIdOf(target, index) {
  const id = target && (target.subscriptionId || target.deviceId || target.id || target.endpoint);
  return id == null ? `sub-${index}` : String(id);
}

function routeTargetsFor(targets) {
  return targets.map((target, index) => ({
    machine: '',
    surfaceId: routeSurfaceIdOf(target, index),
    channel: 'push',
  }));
}

// Apply the routed ORDER (which may include an added card/desktop target this module cannot deliver —
// filtered out here) back onto the real subscription objects. Every input target is preserved.
function orderTargetsByRoute(targets, routed) {
  if (!Array.isArray(routed) || !routed.length) return targets;
  const bySurfaceId = new Map();
  targets.forEach((target, index) => bySurfaceId.set(routeSurfaceIdOf(target, index), target));
  const ordered = [];
  const seen = new Set();
  for (const row of routed) {
    if (row.channel !== 'push') continue;
    const target = bySurfaceId.get(row.surfaceId);
    if (target && !seen.has(target)) { ordered.push(target); seen.add(target); }
  }
  for (const target of targets) if (!seen.has(target)) ordered.push(target);
  return ordered;
}

class MobileNotificationDispatcher {
  constructor(options = {}) {
    this._db = options.db;
    this._configDir = options.configDir || require('./data-dir').getDataDir();
    this._webPush = options.webPush || loadWebPush();
    this._subject = options.subject || process.env.CTM_VAPID_SUBJECT || 'mailto:ctm@example.invalid';
    this._logger = options.logger || console;
    this._now = options.now || (() => Date.now());
    // Where the owner is. A function returning the presence view or a
    // literal view object; a test drives every case without the presence runtime.
    this._presenceView = typeof options.presenceView === 'function'
      ? options.presenceView
      : (options.presenceView !== undefined ? () => options.presenceView : defaultPresenceView);
    this._keys = null;
    // The subscription-count CACHE (`{count, at}`) and the timer that keeps it
    // fresh. `null` cache = never filled, which every reader renders as "unknown" (the field is
    // omitted), never as 0 — a fabricated 0 said "Phone alerts are off" while they were on.
    this._subCount = null;
    this._subCountTimer = null;
  }

  _getDb() {
    return typeof this._db === 'function' ? this._db() : this._db;
  }

  _ensureSender() {
    if (!this._keys) {
      this._keys = ensureVapidKeys(this._configDir, { webPush: this._webPush });
      if (typeof this._webPush.setVapidDetails === 'function') {
        this._webPush.setVapidDetails(this._subject, this._keys.publicKey, this._keys.privateKey);
      }
    }
    return this._keys;
  }

  getVapidPublicKey() {
    return this._ensureSender().publicKey;
  }

  // Push delivery is work a request may START (a login tab, a session state change) but never needs
  // to answer, so it runs OUTSIDE the request zone: AsyncLocalStorage would otherwise carry the zone
  // into the store reads below and the census guard refuses them.
  // No response is built from its result.
  dispatch(input, options = {}) {
    return runOutsideRequestZone(() => this._dispatchOutsideZone(input, options));
  }

  async _dispatchOutsideZone(input, options = {}) {
    const db = this._getDb();
    if (!db) throw new Error('push_db_required');
    pushStore.ensureMobilePushSchema(db);
    this._ensureSender();
    const at = this._now();
    const notification = normalizeNotification(input, at);
    if (!options.force && !await pushStore.claimNotification(db, notification, at)) {
      return { ok: true, skipped: 'dedupe', attempted: 0, sent: 0, failed: 0 };
    }
    try { await pushStore.cleanupOldDedupe(db, at); } catch {}

    let targets = pushStore.listDeliverableSubscriptions(db, { atMs: at });
    if (options.deviceId) targets = targets.filter((target) => target.deviceId === options.deviceId);

    // ORDER the subscriptions so the owner's active surface is served
    // first. `ownerRouteTargets` never drops a target — every subscription resolved below is still
    // sent to; only the order changes (the active phone first; when a web/tablet surface is active,
    // the phone pushes go last, kept).
    const presenceView = this._presenceView();
    const routeKind = notification.category === 'approval' ? 'approval' : 'notification';
    targets = orderTargetsByRoute(targets, ownerRouteTargets({
      kind: routeKind,
      severity: notification.severity,
      presenceView,
      currentTargets: routeTargetsFor(targets),
    }));

    // While the owner is actively on a web/tablet surface, a low/normal phone
    // push is not sent now; it is parked and re-checked after DELAYED_PUSH_MS (flushDeferredPushes).
    const decision = pushDecision({
      kind: routeKind,
      severity: notification.severity,
      presenceView,
      flagOn: flags.presencePushSuppressEnabled(),
    });
    if (!decision.sendNow) {
      _deferredPushes.push({ dispatcher: this, notification, targets, at, dueAt: at + decision.deferMs });
      return {
        ok: true, deferred: true, deferMs: decision.deferMs, reason: decision.reason,
        attempted: 0, sent: 0, failed: 0, skipped: 0, failures: [],
      };
    }
    return this._deliver(db, notification, targets, at);
  }

  /**
   * The per-subscription send loop, split out so a DEFERRED push can be delivered
   * later by `flushDeferredPushes` through the exact same code path. Severity, quiet hours and the
   * `finished` minimum-runtime rule are unchanged from before; only the ORDER of `targets`
   * (computed by the caller) reflects presence.
   */
  async _deliver(db, notification, targets, at) {
    const result = { ok: true, attempted: 0, sent: 0, failed: 0, skipped: 0, failures: [] };
    const sends = [];
    for (const target of targets) {
      const settings = target.settings || pushStore.getPushSettings(db, target.deviceId);
      if (notification.category === 'finished' && notification.runtimeMs < settings.finished_min_runtime_ms) {
        result.skipped += 1;
        continue;
      }
      const quiet = pushStore.isQuietNow(settings, new Date(at));
      if (quiet && (notification.severity !== 'high' || settings.quiet_suppresses_high)) {
        result.skipped += 1;
        continue;
      }
      const payload = payloadFor(notification, settings);
      result.attempted += 1;
      sends.push((async () => {
        try {
          await this._webPush.sendNotification(target.subscription, JSON.stringify(payload), {
            TTL: notification.severity === 'high' ? 60 : 300,
            urgency: urgencyFor(notification),
          });
          return { ok: true, target };
        } catch (err) {
          return { ok: false, target, err };
        }
      })());
    }
    const outcomes = await Promise.allSettled(sends);
    for (const outcome of outcomes) {
      const delivery = outcome.status === 'fulfilled' ? outcome.value : { ok: false, err: outcome.reason, target: null };
      const target = delivery.target || {};
      if (delivery.ok) {
        await pushStore.recordPushSuccess(db, target.id, at);
        result.sent += 1;
      } else {
        const err = delivery.err || {};
        if (target.id) await pushStore.recordPushFailure(db, target.id, err, at);
        result.failed += 1;
        result.failures.push({ id: target.id || '', statusCode: err?.statusCode || err?.status || 0 });
        if (this._logger?.warn) {
          this._logger.warn(`[mobile-push] delivery failed sub=${target.id || 'unknown'} status=${err?.statusCode || err?.status || 'unknown'}`);
        }
      }
    }
    return result;
  }

  notifyWaitingInput(event = {}) {
    const createdAt = event.createdAt || this._now();
    return this.dispatch({
      category: 'waiting',
      source: event.source || 'session-state-bus',
      sessionId: event.sessionId || event.id,
      severity: event.severity || 'high',
      createdAt,
      stateKey: event.stateKey || `waiting:${createdAt}`,
      privatePreview: event.privatePreview || '',
      // The waiting fingerprint round-trips so a deferred push can be re-checked
      // against the wait still being current (lib/idle-notify.js supplies it; empty is fine).
      fingerprint: event.fingerprint || '',
      // The rule's own `action`, so the lock-screen body says what to do.
      action: event.action || '',
    });
  }

  notifyApproval(event = {}) {
    const createdAt = event.createdAt || this._now();
    return this.dispatch({
      category: 'approval',
      source: event.source || 'approval-agent',
      sessionId: event.sessionId || event.id,
      severity: 'high',
      createdAt,
      stateKey: event.stateKey || `approval:${createdAt}`,
    });
  }

  /**
   * The CACHED deliverable-subscription count — what
   * `refreshSubscriptionCount()` last read — or `null` before the first fill. This method NEVER touches
   * the DB: it is called per request (the owner-ask frame builder and the status read) and a synchronous
   * main-DB query there is exactly the fault the census guard refuses. A `null` means UNKNOWN, and every
   * reader OMITS the push field rather than reporting a fabricated 0.
   *
   * @returns {number|null} how many devices this machine can push to, as last read — or null if never read
   */
  subscriptionCount() {
    return this._subCount ? this._subCount.count : null;
  }

  /**
   * Re-read the subscription count and cache it. THE only method that touches the
   * push store, so it must run OUTSIDE a request zone — `lib/main-db-census.js` refuses a synchronous
   * main-DB read inside one (production mode `throw`). Called by `start()` at boot, by the 60 s
   * `SUBSCRIPTION_COUNT_REFRESH_MS` timer, and by whoever mutates subscriptions (the push API's
   * subscribe/unsubscribe/prune paths).
   *
   * @returns {number|null} the count it cached, or null when the store was unreadable (the previous
   *   cache is then LEFT ALONE — a read fault is not evidence that there are no devices)
   */
  refreshSubscriptionCount() {
    const db = this._getDb();
    if (!db) return null;
    try {
      const count = pushStore.listDeliverableSubscriptions(db, { atMs: this._now() }).length;
      this._subCount = { count, at: this._now() };
      return count;
    } catch (error) {
      // REPORT: an unreadable push store leaves the cache as it was, and never a fabricated 0 (which
      // the frame would render as "phone alerts are off").
      if (this._logger?.warn) {
        this._logger.warn(`[mobile-push] subscription count failed: ${(error && error.message) || error}`);
      }
      return null;
    }
  }

  /**
   * Fill the cache NOW (boot runs outside any request zone) and keep it fresh on a
   * 60 s UNREF'D timer, so a process whose only remaining work is waiting on sockets still exits. The
   * timer is deliberately not re-created by a second `start()`; `stop()` clears it.
   *
   * @returns {number|null} the count this call read
   */
  start() {
    const count = this.refreshSubscriptionCount();
    if (!this._subCountTimer) {
      /* deadline-exempt: an unref'd periodic cache refresh, not a caller-budget wait */
      this._subCountTimer = setInterval(() => this.refreshSubscriptionCount(), SUBSCRIPTION_COUNT_REFRESH_MS);
      if (typeof this._subCountTimer.unref === 'function') this._subCountTimer.unref();
    }
    return count;
  }

  /** Stop the refresh timer — a stopped dispatcher holds no timer. */
  stop() {
    if (this._subCountTimer) clearInterval(this._subCountTimer);
    this._subCountTimer = null;
  }

  /**
   * ONE push per owner ask,
   * whatever produced it and whatever stage it is at — a NEW ask of an owner-tier kind (the hub's
   * `notifyOwnerAskEvent`) or the unseen alarm (`reason:'unseen'`).
   *
   * Category `approval` on purpose: the existing high-severity class quiet hours never suppress. The
   * `stateKey` is `${kind}:${askId}` for a new ask and `unseen:${askId}` for the alarm, so the
   * dispatcher's own per-machine claim dedupes one ask to one notification however many frames carry it
   * — and, because a box and a hub on the SAME machine share this dispatcher, the same `unseen:<id>`
   * key means the box's own alarm and the hub's re-push are at most one push.
   *
   * `privatePreview` defaults to `<title> (#<shortRef>) on <machineName>`. The legacy access call
   * passes its own caller/tier/op sentence and its `access-ask` source, so its behaviour is byte-identical.
   *
   * @param {{kind?: string, askId?: string, shortRef?: string, title?: string, machineName?: string,
   *          sessionTitle?: string, reason?: 'new'|'unseen', sessionId?: string, source?: string,
   *          stateKey?: string, privatePreview?: string, deepLink?: string, createdAt?: number}} event
   */
  notifyOwnerAsk(event = {}) {
    const createdAt = Number(event.createdAt) || this._now();
    const kind = sanitizePreview(event.kind, 40) || 'ask';
    const askId = String(event.askId || '').trim();
    const reason = event.reason === 'unseen' ? 'unseen' : 'new';
    const shortRef = sanitizePreview(event.shortRef, 16);
    const title = sanitizePreview(event.title, 120);
    const machineName = sanitizePreview(ownerNameOf(event, { fallback: '' }), 80);
    const preview = String(event.privatePreview || '').trim()
      || `${title}${shortRef ? ` (#${shortRef})` : ''} on ${machineName}`;
    return this.dispatch({
      category: 'approval',
      source: event.source || `owner-ask-${kind}`,
      sessionId: event.sessionId || '',
      severity: 'high',
      createdAt,
      deepLink: event.deepLink || '/m/#status',
      stateKey: event.stateKey || `${reason === 'unseen' ? 'unseen' : kind}:${askId || createdAt}`,
      privatePreview: preview,
    });
  }

  /**
   * A NEW
   * hub-bridge access ask reached the hub's merged view. Before this, a new ask raised no phone push
   * at all — the in-page toast fires only when `document.hidden` — and the rule states plainly that an unseen notification is not effective.
   *
   * Now a thin call of `notifyOwnerAsk({kind:'access', reason:'new', …})`. It keeps its own
   * caller/tier/op sentence and its `access-ask` source (byte-identical to before) and the
   * `stateKey access:<ask id>` the dispatcher's claim dedupes on.
   *
   * @param {{askId?: string, machineName?: string, callerName?: string, tier?: string, op?: string,
   *          sessionTitle?: string, sessionId?: string, stateKey?: string, deepLink?: string,
   *          createdAt?: number}} event
   */
  notifyAccessAsk(event = {}) {
    const createdAt = event.createdAt || this._now();
    const askId = String(event.askId || '').trim();
    const callerName = sanitizePreview(event.callerName, 60) || 'A session';
    const tier = sanitizePreview(event.tier, 40) || 'access';
    const machineName = sanitizePreview(ownerNameOf(event, { fallback: THIS }), 80);
    const op = sanitizePreview(event.op, 120);
    const sessionTitle = sanitizePreview(event.sessionTitle, 60);
    const preview = [
      `${callerName} wants ${tier} on ${machineName}`,
      op ? `op: ${op}` : '',
      sessionTitle && sessionTitle !== callerName ? `from ${sessionTitle}` : '',
      'Approve it in the need-you inbox.',
    ].filter(Boolean).join(' — ');
    return this.notifyOwnerAsk({
      kind: 'access',
      reason: 'new',
      askId: askId || String(createdAt),
      machineName,
      sessionId: event.sessionId || '',
      createdAt,
      deepLink: event.deepLink,
      stateKey: event.stateKey || `access:${askId || createdAt}`,
      source: 'access-ask',
      privatePreview: preview,
    });
  }

  notifySessionCrashed(event = {}) {
    const createdAt = event.createdAt || this._now();
    return this.dispatch({
      category: 'crashed',
      source: 'session-events',
      sessionId: event.sessionId || event.id,
      severity: 'high',
      createdAt,
      stateKey: event.stateKey || `crashed:${createdAt}:${event.exitCode || ''}`,
    });
  }

  notifySessionFinished(event = {}) {
    const createdAt = event.createdAt || this._now();
    return this.dispatch({
      category: 'finished',
      source: 'session-events',
      sessionId: event.sessionId || event.id,
      severity: 'medium',
      createdAt,
      runtimeMs: Number(event.runtimeMs || 0),
      stateKey: event.stateKey || `finished:${createdAt}:${event.exitCode || 0}`,
    });
  }

  notifyMemdaRepairNeeded(event = {}) {
    const createdAt = event.createdAt || this._now();
    return this.dispatch({
      category: 'memda_repair',
      source: event.source || 'memda-repair',
      severity: 'high',
      createdAt,
      deepLink: '/m/#memda',
      stateKey: event.stateKey || `memda_repair:${event.incidentId || event.code || createdAt}`,
    });
  }

  sendTestToDevice(deviceId) {
    return this.dispatch({
      category: 'test',
      source: 'mobile-settings',
      severity: 'low',
      createdAt: this._now(),
      stateKey: `test:${this._now()}`,
    }, { force: true, deviceId });
  }

  /**
   * The landing code red.
   *
   * The caller (`lib/landing-fix-sessions.js createCodeRedNotifier`) owns the summary text and the
   * `stateKey` (`landing-code-red:<request id>`, so one code red is one notification however many ticks
   * run), and `LAND_CODE_RED_NOTIFY` is read there — one gate, so a flag-off test drives the real tick.
   * Severity is high from `CATEGORY_SEVERITY`, and it is passed explicitly too, because a high-severity
   * notice is the one class quiet hours do not suppress.
   *
   * @param {{id?: string, sessionId?: string, stateKey?: string, privatePreview?: string,
   *          createdAt?: number}} event
   */
  notifyLandingCodeRed(event = {}) {
    const createdAt = event.createdAt || this._now();
    return this.dispatch({
      category: 'landing_code_red',
      source: event.source || 'landing-queue',
      sessionId: event.sessionId || '',
      severity: 'high',
      createdAt,
      stateKey: event.stateKey || `landing-code-red:${event.id || createdAt}`,
      privatePreview: event.privatePreview || '',
    });
  }

  /**
   * A connection
   * method moved into a BROKEN state.
   *
   * The caller (`lib/connection-alerts.js`) owns the text and the `stateKey`
   * (`connection-broken:<method>:<since>`, so one broken edge is one notification however many
   * ticks run), and the category's severity is `high` — the one class quiet hours does not
   * suppress, because an unreachable phone is exactly what the owner must hear about.
   *
   * @param {{method?: string, sessionId?: string, stateKey?: string, privatePreview?: string,
   *          deepLink?: string, createdAt?: number}} event
   */
  notifyConnectionBroken(event = {}) {
    const createdAt = event.createdAt || this._now();
    return this.dispatch({
      category: 'connection_broken',
      source: event.source || 'connection-alerts',
      sessionId: event.sessionId || '',
      severity: 'high',
      createdAt,
      deepLink: event.deepLink || '/m/#more',
      stateKey: event.stateKey || `connection-broken:${event.method || 'unknown'}:${createdAt}`,
      privatePreview: event.privatePreview || '',
    });
  }

  /**
   * An agent NEEDED
   * the screenshot/browser tool and hit a gap.
   *
   * The caller (lib/local-browser/need-notify.js) owns the wording (the table, with <machine>, the
   * hub names and the requesting session's title already substituted and clamped to 140 chars) and its
   * own 12 h dedupe key; severity is `medium` from CATEGORY_SEVERITY — the "not a quiet-hours waker",
   * so it is held overnight rather than buzzed. The `stateKey` names the send instant, so the
   * dispatcher's own 7-day dedupe row never swallows a legitimate re-send after need-notify's window or
   * its `reportSuccess` clear. The tap opens CTM's root (`/m/`); there is no phone route for a machine.
   *
   * @param {{code?: string, title?: string, body?: string, sessionId?: string, source?: string,
   *          stateKey?: string, deepLink?: string, createdAt?: number}} event
   */
  notifyToolUnavailable(event = {}) {
    const createdAt = Number(event.createdAt || this._now()) || 0;
    const code = String(event.code || '').trim() || 'tool_unavailable';
    return this.dispatch({
      category: 'tool_unavailable',
      source: event.source || 'chrome-door',
      sessionId: event.sessionId || '',
      severity: 'medium',
      createdAt,
      deepLink: event.deepLink || '/m/',
      stateKey: event.stateKey || `tool-unavailable:${code}:${createdAt}`,
      title: event.title || '',
      body: event.body || '',
    });
  }

  /**
   * The phone fallback when a
   * desktop browser opens a pairing and no presence key is enrolled for its machine — the owner must
   * approve it from their phone.
   *
   * Fixes the strings: title `A browser wants to act as you`, body `<machine_label> · code
   * <code>`, deep link `/m/#desktop-pairing` (app.js opens the desktop-pairing card there). Both the
   * label and the code are non-private identifiers the owner compares against the page in front of them,
   * so the body rides `privatePreview` as well and a preview-enabled device renders the same sentence.
   *
   * The `stateKey` is `<pairing id>`, so the dispatcher's own dedupe row makes ONE push per pairing id
   * however many times a create is retried — the caller (lib/desktop-pairing-api.js#desktopPairingCreate)
   * also never calls this for an already-enrolled row.
   *
   * @param {{pairingId?: string, machineLabel?: string, code?: string, createdAt?: number}} event
   */
  notifyDesktopPairing(event = {}) {
    const createdAt = Number(event.createdAt || this._now()) || 0;
    const pairingId = String(event.pairingId || '').trim();
    const machineLabel = sanitizePreview(event.machineLabel, 80) || 'Desktop browser';
    const code = sanitizePreview(event.code, 20);
    const body = `${machineLabel} · code ${code}`;
    return this.dispatch({
      category: 'desktop-pairing',
      source: 'desktop-pairing',
      severity: 'high',
      createdAt,
      deepLink: '/m/#desktop-pairing',
      stateKey: `desktop-pairing:${pairingId || code || createdAt}`,
      title: 'A browser wants to act as you',
      body,
      privatePreview: body,
    });
  }
}

// The process's dispatcher instance. CTM builds exactly one at boot (server/init/05.js), and the
// landing code-red notifier — wired in lib/api/fleet.js, which has no `mobileNotifications` argument —
// must push through THAT instance: its `db` closure and config dir are the ones holding the device
// subscriptions, so a second instance would be a second (if luckier) writer of the same VAPID file and
// the same dedupe rows. The factory registers the first instance it creates and this reads it back,
// which keeps the wiring out of server/init/*.js. A process that never built one answers `null`, and
// the notifier then reports "no mobile dispatcher wired" instead of pushing nowhere silently.
let sharedDispatcher = null;

function createMobileNotificationDispatcher(options = {}) {
  const instance = new MobileNotificationDispatcher(options);
  // First instance wins: boot creates exactly one, and a later reader (lib/local-browser/need-notify.js's
  // default `notifyMobile`) must reach THAT instance's db/config dir, not a second one.
  if (!sharedDispatcher) sharedDispatcher = instance;
  return instance;
}

/** The process's dispatcher instance, or null in a process that never built one (`server/init/05.js`). */
function getSharedMobileNotificationDispatcher() {
  return sharedDispatcher;
}

// ── The "restart still waiting" owner notice ─────────────────────────────────────────
//
// The exact shape lib/restart-inhibitor-announce.js#defaultInhibitorNotice uses for its boot-time
// notice: a `[restart-intent] ...` console line (always) plus the process's EXISTING owner-facing
// phone channel, reached through the INJECTED `dispatch` transport. Never throws; a caller that
// injects nothing (a CLI, a bare unit test) keeps the console line alone.
//
// The push rides the `restart_intent_expired` category: high severity, which quiet hours never
// suppress. The blocker LABELS and the duration ride `body` (the caller builds the sentence); the
// raw reasons ride `privatePreview` alone, so a preview-less device renders only the labels.
function defaultRestartIntentExpiredNotice(payload = {}, { dispatch } = {}) {
  const intentId = String(payload.intentId || '');
  const blockers = Array.isArray(payload.blockers) ? payload.blockers.filter(Boolean) : [];
  const labels = blockers.map((blocker) => (blocker && blocker.label != null ? String(blocker.label) : '')).filter(Boolean);
  const line = `[restart-intent] ${intentId || 'intent'} still waiting after its deadline`
    + `${labels.length ? ` on ${labels.join(', ')}` : ''}`;
  try { console.error(line); } catch {
    /* expected: logging must never throw on the alert path */
  }
  if (typeof dispatch !== 'function') return;
  try {
    Promise.resolve(dispatch({
      category: 'restart_intent_expired',
      source: 'restart-intent',
      severity: 'high',
      // ONE notice per call: `stateKey` is the intent id, so a second call for the same intent dedupes
      // in the dispatcher rather than buzzing twice.
      stateKey: `restart-intent:${intentId || 'expired'}`,
      title: '',
      body: String(payload.body || ''),
      privatePreview: payload.body || line,
    })).catch(() => {
      /* expected: a push failure must never reach the helper/request caller */
    });
  } catch {
    /* expected: an injected transport that throws must never reach the caller */
  }
}

module.exports = {
  CATEGORY_SEVERITY,
  defaultRestartIntentExpiredNotice,
  MobileNotificationDispatcher,
  createMobileNotificationDispatcher,
  getSharedMobileNotificationDispatcher,
  ensureVapidKeys,
  normalizeNotification,
  payloadFor,
  sanitizePreview,
  // The deferred-push re-check, driven by idle-notify's prober AND the 30 s
  // `timer:memda-work-heartbeat` (server/init/08.js) — no new timer. Stats expose the accounting.
  flushDeferredPushes,
  deferredPushCount,
  deferredPushStats,
  _resetDeferredForTest,
};
