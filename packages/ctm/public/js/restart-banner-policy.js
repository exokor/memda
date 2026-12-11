(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.RestartBannerPolicy = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function short(x) {
    return String(x || '').slice(0, 7);
  }

  // The only value read off `restart_gate.ctm` for visibility: `true`, `'confirm'` or `false`.
  // Anything else (no gate yet, a gate with no `ctm`, an unrecognised value) is `undefined` = unknown,
  // which withholds the CTM restart prompt — never a prompt for an action the door may refuse.
  function ctmGateAllowed(gate) {
    const ctm = gate && typeof gate === 'object' ? gate.ctm : null;
    if (!ctm || typeof ctm !== 'object') return undefined;
    const allowed = ctm.allowed;
    return (allowed === true || allowed === false || allowed === 'confirm') ? allowed : undefined;
  }

  function buildSegments(facts) {
    const memda = facts.memda || null;
    const ctm = facts.ctm || {};
    const hostDead = facts.hostDead || null;
    const segments = [];
    const keys = [];

    if (memda && memda.schemaAhead === true) {
      segments.push(`Memda schema ahead of code (db ${memda.schemaVersion} > code ${memda.schemaTargetVersion})`);
      keys.push(`schema:${memda.schemaVersion}>${memda.schemaTargetVersion}`);
    }

    if (memda && memda.codeStale === true) {
      // Differing shas → the commit-pair text; equal (non-empty) shas → the code changed on
      // disk without a commit (the content hash caught an uncommitted edit). The fingerprint key
      // stays byte-identical either way so a dismissal still keys off the same sha pair.
      const sameSha = short(memda.bootSha) && short(memda.bootSha) === short(memda.headSha);
      segments.push(sameSha
        ? `Memda code changed on disk (${short(memda.bootSha)}, uncommitted)`
        : `Memda code ${short(memda.bootSha)} → ${short(memda.headSha)}`);
      keys.push(`code:${short(memda.bootSha)}>${short(memda.headSha)}`);
    }

    // The backend-restart
    // latch is a HISTORICAL fact — its writers set it and, by design, no later frame downgrades it, so
    // it outlives the restart it asked for and the tab keeps offering a restart the running backend no
    // longer needs. `ctm.liveBackendRestartRequired` is the RUNNING backend's own most recent answer
    // (state.appRuntime.latest.backendRestartRequired, refreshed on every hello / /api/app/version
    // frame): when it is a boolean it IS the truth, and the latch only decides while that answer is
    // unknown (a page that has not heard from a server yet). An unknown live answer keeps the previous
    // behavior exactly, so every existing facts shape renders as before.
    const liveBackend = ctm.liveBackendRestartRequired;
    const backendRestartRequired = typeof liveBackend === 'boolean'
      ? liveBackend
      : ctm.backendRestartRequired === true;

    // A banner is a PROMPT TO ACT, so the CTM
    // backend-restart segment is shown only for a restart the door would accept. `facts.gate` is
    // the read-only `restart_gate` fact the poll already carries; `allowed` is `true`, or
    // `'confirm'` when only live sessions block (the existing session confirm handles that case).
    // While the gate is unknown — the first poll has not come back, or the server predates the
    // gate — the segment is withheld rather than offering an action that may be refused (an
    // observed case). `false` hides it too: the control in the services panel / phone
    // More card carries the reason and the confirmed override instead.
    const gateCtm = ctmGateAllowed(facts.gate);
    if (backendRestartRequired) {
      if (gateCtm === true || gateCtm === 'confirm') {
        segments.push('CTM backend restart required');
        keys.push(`backend:${short(ctm.loadedBuildId)}>${short(ctm.latestBuildId)}`);
      }
    } else if (ctm.reloadRequired === true) {
      segments.push('New CTM interface installed — reload to use it');
      keys.push(`reload:${short(ctm.loadedBuildId)}>${short(ctm.latestBuildId)}`);
    }

    if (ctm.protocolIncompatible === true) {
      segments.push('Terminal protocol mismatch — reload required');
      keys.push('protocol:1');
    }

    // An
    // adopted host that died is a fact like any other -- one segment, one fingerprint, dismissed
    // by the same rule. While sessions are still lost the segment carries its OWN 'resume' action
    // (POST /api/sessions/resume-deferred); once the drain resumed them all (remaining === 0) the
    // segment is informational and carries no button.
    const advisoryCount = segments.length; // every pushed segment above is a restart/advisory fact
    let resumePending = false;
    if (hostDead && hostDead.hostId) {
      const total = Math.max(0, Number(hostDead.sessionCount) || 0);
      const remainingRaw = Number(hostDead.remaining);
      const remaining = Number.isFinite(remainingRaw) ? Math.max(0, remainingRaw) : total;
      keys.push(`host-dead:${String(hostDead.fingerprint || `${hostDead.hostId}|${hostDead.at || ''}`)}`);
      const sessions = (n) => `${n} session${n === 1 ? '' : 's'}`;
      if (remaining > 0) {
        segments.push(`${sessions(total)} lost with their host. Resume ${sessions(remaining)}`);
        resumePending = true;
      } else {
        segments.push(`${sessions(total)} lost with their host, ${total} resumed`);
      }
    }

    // One action group for every advisory fact: a split button whose
    // default "Restart" restarts CTM + Memda and whose menu offers "Restart CTM" /
    // "Restart Memda". After a CTM restart the server's stale-client advisory
    // (lib/stale-client-build-close.js) reloads protocol-compatible stale tabs, so the
    // former per-fact "Reload now" is subsumed. The ONE exception is the blocking protocol
    // mismatch: that tab never auto-reloads and a server restart cannot fix it (the tab's
    // own JS is the stale side), so it gets a plain 'reload' instead of the restart group.
    //
    // The host-death segment owns 'resume' only, so a banner whose only fact is a fully-drained
    // host death shows text with NO button (advisoryCount === 0).
    const blocking = ctm.protocolIncompatible === true;
    const actions = [];
    if (blocking) actions.push('reload');
    else if (advisoryCount > 0) actions.push('restart');
    if (resumePending) actions.push('resume');

    return { segments, keys, actions, blocking };
  }

  function restartBannerFingerprint(facts = {}) {
    const { keys } = buildSegments(facts || {});
    return keys.join('|');
  }

  function sha12(value) {
    const text = value == null ? '' : String(value).trim();
    return text ? text.slice(0, 12) : '';
  }

  // After a 200 the page waits for its own socket to come back; the wait is
  // time-bounded (3x the 30 s teardown deadline, lib/restart-teardown-deadline.js:8) so "waiting"
  // can never look the same as "silently stuck" — today's bug. Exported so both shells
  // use ONE number.
  const RESTART_RECONNECT_DEADLINE_MS = 90000;

  // Design rule: a SUCCESSFUL restart is a transient success TOAST, never the warning banner, and it
  // hides itself. 3500 ms is the repo's non-error toast default (public/js/core/02-toast.js; the phone
  // toast keeps its own 4000 ms timer in public/m/app.js).
  const RESTART_SUCCESS_AUTO_HIDE_MS = 3500;
  // Dismissal identity: the success notice is remembered PER BOOT under ONE web-storage key, written at
  // show time, so a reload or another tab never re-announces the same boot; the shells own the storage.
  const RESTART_OUTCOME_DISMISS_LS = 'ctm.restartOutcomeDismissed';

  // The one label for the confirmed override, shared by the gate line and the refusals.
  const RESTART_ANYWAY_LABEL = 'Restart anyway…';
  // The confirmed override for the services-panel
  // "Restart All" button while the gate refuses. It is the ONE source of these words, exactly as
  // RESTART_ANYWAY_LABEL is for the CTM row, so the button label can never disagree with the action it
  // performs — and restart-banner.js carries no copy of the string.
  const RESTART_ALL_ANYWAY_LABEL = 'Restart All anyway…';

  function fmtDefault(value) {
    return String(value == null ? '' : value);
  }

  function actionFormatter(formatTime) {
    return typeof formatTime === 'function' ? formatTime : fmtDefault;
  }

  // The ONE reader of a `restart_inhibited` blocker / 409 body — holder line,
  // "(interrupts: …)" label, `override_inhibitors=<ids>` waiver — shared by desktop and phone.
  function inhibitorHold(source, formatTime, options) {
    const opts = options || {};
    const prefix = opts.prefix || 'Restart';
    const verb = opts.verb || 'CTM';
    const fmt = actionFormatter(formatTime);
    const rows = (source && Array.isArray(source.inhibitors) ? source.inhibitors : []).filter(Boolean);
    const n = rows.length;
    const noun = n === 1 ? 'job' : 'jobs';
    const reasons = rows.map((row) => String((row && (row.reason || row.id)) || 'declared work').trim());
    const ids = rows.map((row) => String((row && row.id) || '').trim()).filter(Boolean);
    // One line per holder (reason, pid, and until = expires_at in local time), at most 3 then
    // "+N more", joined with the banner's own " · " so it rides the existing single-line control note.
    const holders = rows.slice(0, 3).map((row, i) => {
      const pid = row && row.holder && row.holder.pid != null ? row.holder.pid : '?';
      const until = row && row.expires_at ? `, until ${fmt(row.expires_at)}` : '';
      return `${reasons[i]} (pid ${pid}${until})`;
    });
    if (n > 3) holders.push(`+${n - 3} more`);
    const interrupted = reasons.length ? reasons.join(', ') : 'declared work';
    // Point 1: "the build the restart would boot when the gate exposes it" — the refusal names one only
    // through the boolean `build_change`; a gate that exposes nothing here adds nothing.
    const build = !!(source && (source.build_change === true || source.buildChange === true));
    // The waiver must name EVERY covering id, so it is built from the rows the refusal published.
    return {
      count: n,
      noun,
      interrupted,
      line: `${prefix} held by ${n} declared ${noun}${build ? ' (a restart would boot a different build)' : ''}: ${holders.join(' · ')}.`,
      action: {
        label: `${RESTART_ANYWAY_LABEL} (interrupts: ${interrupted})`,
        query: ids.length ? `override_inhibitors=${ids.map((id) => encodeURIComponent(id)).join(',')}` : '',
        confirm: `Restart ${verb} anyway? This interrupts ${n === 1 ? 'this' : 'these'} declared ${noun}: ${interrupted}.`,
      },
    };
  }

  /**
   * The reason the restart control is NOT a banner, said where the control lives.
   * `gate` is the read-only `restart_gate` fact; `formatTime` renders an ISO timestamp the way the
   * caller wants (the policy stays pure — it never reads a clock — so local-time formatting is the
   * caller's job).
   * Returns `null` when the gate does not refuse (`true`/`'confirm'`/unknown), so the caller keeps
   * its ordinary control, or `{ line, action, allLabel, allConfirm }` where `action` is
   * `{ label, query, confirm }` for the ONE confirmed override, or `action: null` when no override
   * makes sense. `allLabel`/`allConfirm` are the SAME override for the services-panel "Restart All"
   * button: it restarts Memda too, so its label and question name both services and its confirm
   * covers both steps. They ride beside `action` (never inside it) so a caller that deep-equals
   * `action` — the CTM row's own shape — is unaffected. This adds the `restart_inhibited`
   * blocker, whose line/label/query come from the holder rows the refusal published (`inhibitorHold`).
   */
  // The warning list is the SAME
  // blockers a refusal would have listed, rendered as ONE non-blocking line BESIDE the control — never
  // a gate. The gate's session blocker carries only a COUNT (lib/restart-gate.js#sessionsBlocker), so
  // sessions read as "<n> session(s)"; a declared hold names its reasons; a running backup names its own
  // run. Capped at 3 names with "+N more", the holder line's own rule.
  function restartInterruptNames(blockers, formatTime) {
    const fmt = actionFormatter(formatTime);
    const names = [];
    for (const b of Array.isArray(blockers) ? blockers : []) {
      if (!b || typeof b !== 'object') continue;
      if (b.code === 'backup_in_progress') {
        names.push(b.deadline_at ? `the daily backup (by ${fmt(b.deadline_at)})` : 'the daily backup');
      } else if (b.code === 'restart_inhibited') {
        for (const row of Array.isArray(b.inhibitors) ? b.inhibitors : []) {
          if (row) names.push(String(row.reason || row.id || 'declared work').trim());
        }
      } else if (b.code === 'active_sessions') {
        const n = Number(b.active_sessions) || 0;
        names.push(`${n} session${n === 1 ? '' : 's'}`);
      }
    }
    const shown = names.slice(0, 3);
    if (names.length > 3) shown.push(`+${names.length - 3} more`);
    return shown;
  }

  function describeRestartGate(gate, formatTime) {
    if (ctmGateAllowed(gate) !== false) return null;
    const blockers = gate && gate.ctm && Array.isArray(gate.ctm.blockers) ? gate.ctm.blockers : [];
    // The row carries ONE warning line naming what the press would interrupt; the control
    // itself stays the plain Restart (restart-banner.js / more.js), so the line can never read as a gate.
    const names = restartInterruptNames(blockers, formatTime);
    const line = names.length
      ? `Restart will interrupt: ${names.join(', ')}.`
      : 'Restart will interrupt running work.';
    const backup = blockers.find((b) => b && b.code === 'backup_in_progress');
    if (backup) {
      return {
        line,
        action: {
          label: RESTART_ANYWAY_LABEL,
          query: 'abandon_backup=true',
          confirm: 'This stops the running backup. Restart CTM now?',
        },
        allLabel: RESTART_ALL_ANYWAY_LABEL,
        allConfirm: 'This stops the running backup. Restart CTM and Memda now?',
      };
    }
    // A declared-work hold names the holders and offers the confirmed
    // `override_inhibitors=<ids>` waiver instead of a plain Restart — on the CTM row (`action`) and,
    // for the services-panel "Restart All", on its Memda step too (`allConfirm` says so).
    const inhibitor = blockers.find((b) => b && b.code === 'restart_inhibited');
    const hold = inhibitor ? inhibitorHold(inhibitor, formatTime) : null;
    if (hold && hold.count) {
      return {
        line,
        action: hold.action,
        allLabel: `${RESTART_ALL_ANYWAY_LABEL} (interrupts: ${hold.interrupted})`,
        allConfirm: `Restart CTM and Memda anyway? This interrupts ${hold.count === 1 ? 'this' : 'these'} declared ${hold.noun}: ${hold.interrupted}.`,
      };
    }
    return { line, action: null };
  }

  // The rows, keyed by the CASE the branch below selects — one entry per server outcome, so
  // the coverage test can iterate every key and never find a silent (null) case (an unknown
  // code falls to `unknown_code`, which is never silent).
  const RESTART_OUTCOME_TEXTS = {
    'ctm:restart_requester_required': {
      kind: 'refused', title: 'Restart refused — not run',
      body: 'This page did not say who asked for the restart. Reload the page and try again.',
      actions: [{ id: 'reload', label: 'Reload' }],
    },
    'ctm:internal_error': {      kind: 'failed', title: 'Restart failed — not run',
      body: 'CTM hit an internal error (HTTP 500). Nothing was restarted. Try again; if it repeats, check the restart log on this machine.',
      actions: [{ id: 'retry', label: 'Try again' }],
    },
    'ctm:unknown_code': {
      kind: 'failed', title: 'Restart failed — not run',
      body: 'CTM answered the request but the page did not recognise the answer. Nothing was restarted.',
      actions: [{ id: 'retry', label: 'Try again' }],
    },
    'ctm:no_answer': {
      kind: 'unknown', title: 'Restart status unknown',
      body: 'CTM did not answer. It may be restarting; this page will reconnect on its own.',
      actions: [],
    },
    'ctm:not_back': {
      kind: 'unknown', title: 'CTM is not back',
      body: 'The restart was accepted 90 s ago but CTM has not come back. It may still be starting, or it failed to start.',
      actions: [{ id: 'reload', label: 'Reload' }],
    },
    // Design rule: a successful restart is a NOTIFICATION, not a warning — `tone`/`autoHideMs`
    // make both shells announce it as a success toast; it never renders on the warning banner.
    'ctm:restarted': {
      kind: 'restarted', tone: 'success', title: 'Restarted', body: '',
      actions: [{ id: 'dismiss', label: 'Dismiss' }], autoHideMs: RESTART_SUCCESS_AUTO_HIDE_MS,
    },
    'ctm:restarted_slow': {
      kind: 'restarted', title: 'Restarted (slow)', body: '', actions: [{ id: 'dismiss', label: 'Dismiss' }],
    },
    // A restart onto the SAME
    // build is a SUCCESS (no new commit landed), not a "did not happen". `body` is filled by the branch.
    'ctm:restarted_same_build': {
      kind: 'restarted', tone: 'success', title: 'Restarted', body: '',
      actions: [{ id: 'dismiss', label: 'Dismiss' }], autoHideMs: RESTART_SUCCESS_AUTO_HIDE_MS,
    },
    // No receipt for THIS press, but the gate came from a NEW process boot -- the restart
    // happened (a launchd respawn writes no receipt). `body` names the gate's LIVE build, never the page's.
    'ctm:restarted_untracked': {
      kind: 'restarted', tone: 'success', title: 'Restarted', body: '',
      actions: [{ id: 'dismiss', label: 'Dismiss' }], autoHideMs: RESTART_SUCCESS_AUTO_HIDE_MS,
    },
    'ctm:failed_after_restart': {
      kind: 'failed', title: 'Restart failed', body: '', actions: [{ id: 'retry', label: 'Try again' }],
    },
    'ctm:rolled_back': {
      kind: 'failed', title: 'Restart rolled back', body: '', actions: [{ id: 'dismiss', label: 'Dismiss' }],
    },
    'ctm:did_not_happen': {
      kind: 'failed', title: 'Restart did not happen', body: '', actions: [{ id: 'retry', label: 'Try again' }],
    },
    'ctm:backup_in_progress': {
      kind: 'refused', title: 'Restart refused — not run', body: '',
      actions: [{ id: 'wait', label: 'Wait' }, { id: 'anyway', label: RESTART_ANYWAY_LABEL, query: 'abandon_backup=true' }],
    },
    // Declared-work holds — the branches below fill `body`/`actions` from the holder rows.
    'ctm:restart_inhibited': {
      kind: 'refused', title: 'Restart refused — not run', body: '',
      actions: [{ id: 'wait', label: 'Wait' }, { id: 'anyway', label: RESTART_ANYWAY_LABEL, query: 'override_inhibitors=' }],
    },
    // The interrupt-warning row keeps its `force` escape exactly as it was and gains ONE more
    // option beside it — "Restart when idle", a durable intent that waits for the sessions
    // instead of cutting them. The owner is never refused; the choice is simply wider.
    'ctm:sessions': {
      kind: 'refused', title: 'Restart not run', body: '',
      actions: [{ id: 'force', label: 'Force restart…' }, { id: 'when-idle', label: 'Restart when idle' }],
    },
    'memda:ctm_restart_required': {
      kind: 'refused', title: 'Memda restart refused — not run',
      body: "Memda's new code needs CTM restarted first.", actions: [{ id: 'restart-ctm', label: 'Restart CTM' }],
    },
    'memda:failed': {
      kind: 'failed', title: 'Memda restart failed', body: '', actions: [{ id: 'retry', label: 'Try again' }],
    },
    // A Memda restart held by declared work — its own holders and its own confirmed override.
    'memda:restart_inhibited': {
      kind: 'refused', title: 'Memda restart refused — not run', body: '',
      actions: [{ id: 'wait', label: 'Wait' }, { id: 'anyway', label: RESTART_ANYWAY_LABEL, query: 'override_inhibitors=' }],
    },
    'all:partial': { kind: 'partial', title: 'Partly restarted', body: '', actions: [] },
  };

  /** Deep-ish clone of one table row so a caller can never mutate the shared table. */
  function outcomeFromRow(key, overrides) {
    const row = RESTART_OUTCOME_TEXTS[key];
    const outcome = {
      case: key,
      kind: row.kind,
      title: row.title,
      body: row.body,
      actions: row.actions.map((a) => ({ ...a })),
    };
    // Design rule: carry `tone`/`autoHideMs` only when the row has them, so every other row
    // keeps today's shape; a caller override still wins (spread last), exactly as before.
    if (row.tone !== undefined) outcome.tone = row.tone;
    if (row.autoHideMs !== undefined) outcome.autoHideMs = row.autoHideMs;
    return { ...outcome, ...(overrides || {}) };
  }

  // The pending
  // "restart when idle" intent gets its OWN two rows — a durable state the owner waits on, not a finished
  // restart's verdict, so it is a SEPARATE table (the coverage test pins RESTART_OUTCOME_TEXTS to
  // exactly one row per server outcome code, and an intent is not a code). `text` is the ONE banner
  // line; `title`/`body` mirror the outcome rows' shape. No row offers `force` — the deadline ends
  // in a notice, never a cut.
  const RESTART_INTENT_TEXTS = {
    'ctm:intent': {
      kind: 'waiting', title: 'Restart when idle', body: '',
      actions: [{ id: 'cancel', label: 'Cancel' }, { id: 'restart-now', label: 'Restart now' }],
    },
    'ctm:intent_expired': {
      kind: 'expired', title: 'Restart still waiting', body: '',
      actions: [{ id: 'restart-now', label: 'Restart now' }, { id: 'dismiss', label: 'Dismiss' }],
    },
  };

  // Design rule: a dismissal sticks until new evidence (a new id). This is the id of the
  // expired intent the owner dismissed; the shells own the storage, the policy only compares ids.
  const RESTART_INTENT_DISMISS_LS = 'ctm.restartIntentDismissed';

  /** Deep-ish clone of one intent row so a caller can never mutate the shared table. */
  function intentFromRow(key, overrides) {
    const row = RESTART_INTENT_TEXTS[key];
    return {
      case: key,
      kind: row.kind,
      title: row.title,
      body: row.body,
      actions: row.actions.map((a) => ({ ...a })),
      ...(overrides || {}),
    };
  }

  // The blocker labels the intent is waiting on (last_blockers), in order; a private reason is never
  // used — `label` first, `id` only as a fallback. The FULL list: the line shows at most three, but the
  // count the line names is all of them (`describeRestartIntent`).
  function intentBlockerLabels(intent) {
    const rows = Array.isArray(intent && intent.last_blockers) ? intent.last_blockers : [];
    return rows.map((b) => String((b && (b.label || b.id)) || '').trim()).filter(Boolean);
  }

  /**
   * The pending "restart when idle" intent as the
   * banner's ONE line plus its actions, or null when the banner should draw nothing for it. The gate's
   * `intent` fact (or GET /api/restart/intent) is read DEFENSIVELY: a missing or partial object is fine.
   *
   *   waiting -> "Restart waiting for <n> session(s) to finish: <labels>" — `<n>` is the FULL blocker
   *              count; at most three labels are named (last_blockers, `label` or `id`). With no blockers,
   *              the deadline is named instead: "Restart waiting until <deadline>".
   *   expired -> "Restart still waiting after <duration>" — but null while the owner has already
   *              dismissed THIS id (a dismissal sticks until new evidence, i.e. a new id).
   *   anything else (failed/cancelled/done/unknown) -> null: nothing for the owner to act on.
   *
   * The policy stays clock-free and storage-free: the shell passes the formatters —
   * `formatDeadline(deadlineAt)` and `formatDuration(intent)` — and `options.dismissedIntentId`.
   * NEVER a `force` action — the deadline ends in a notice, not a cut.
   */
  function describeRestartIntent(intent, options) {
    const opts = options || {};
    if (!intent || typeof intent !== 'object') return null;
    const state = String(intent.state || '');
    const id = intent.id == null ? '' : String(intent.id);
    const scope = intent.scope == null ? null : String(intent.scope);
    const formatDeadline = typeof opts.formatDeadline === 'function' ? opts.formatDeadline : fmtDefault;
    const formatDuration = typeof opts.formatDuration === 'function' ? opts.formatDuration : () => '';
    if (state === 'expired') {
      if (id && id === String(opts.dismissedIntentId == null ? '' : opts.dismissedIntentId)) return null;
      const span = String(formatDuration(intent) || '');
      return intentFromRow('ctm:intent_expired', {
        id,
        scope,
        text: span ? `Restart still waiting after ${span}` : 'Restart still waiting',
        dismissKey: id,
      });
    }
    if (state !== 'waiting') return null;
    const labels = intentBlockerLabels(intent);
    const count = labels.length; // ALL blockers, not just the three named below
    const until = intent.deadline_at != null ? String(formatDeadline(intent.deadline_at) || '') : '';
    const text = count
      ? `Restart waiting for ${count} session${count === 1 ? '' : 's'} to finish: ${labels.slice(0, 3).join(', ')}`
      : `Restart waiting until ${until || 'the deadline'}`;
    return intentFromRow('ctm:intent', { id, scope, text, dismissKey: '' });
  }

  // Design rule: is this outcome already dismissed for THIS boot? True only for a non-empty
  // `dismissKey` equal to the caller's stored key; failure rows carry none, so they are never suppressed.
  function restartOutcomeDismissed(outcome, storedKey) {
    const key = outcome && outcome.dismissKey;
    return !!key && String(key) === String(storedKey == null ? '' : storedKey);
  }

  function isBlockedBody(body) {
    return !!(body && typeof body.error === 'string' && body.error.startsWith('Blocked:'));
  }

  function sessionsBody(body) {
    const count = Number(body && body.active_sessions) || 0;
    const noun = count === 1 ? 'session' : 'sessions';
    const labels = (Array.isArray(body && body.blocking_sessions) ? body.blocking_sessions : [])
      .map((s) => String((s && (s.label || s.id)) || '').trim()).filter(Boolean).slice(0, 3);
    return `${count} ${noun} would be interrupted${labels.length ? `: ${labels.join(', ')}` : ''}.`;
  }

  function backupBody(body, fmt) {
    const backup = (body && typeof body.backup === 'object' && body.backup) || {};
    const started = backup.started_at != null ? `started ${fmt(backup.started_at)}` : 'already running';
    const finishes = backup.deadline_at != null ? `finishes by ${fmt(backup.deadline_at)}` : 'finishes soon';
    return `The daily backup is running (${started}, ${finishes}). Restarting now would interrupt it.`;
  }

  function memdaMessage(body, fallback) {
    const text = body && typeof body.message === 'string' && body.message.trim() ? body.message.trim() : '';
    return text || fallback;
  }

  /**
   * Turn ONE restart answer (or the outcome of waiting/reconnecting after one) into the
   * exact words and actions both shells show. Branch keys are CODES only: `error`, the
   * `Blocked:` prefix contract, `code`, receipt `verdict`/`exit_cause`. Never `null`: an exit code
   * the policy does not know lands on `ctm:unknown_code` (never silent).
   *
   * input: { service: 'ctm'|'memda'|'all', status, body, error, receipt, phase, bootSha }
   *   phase: 'response' (default) | 'no_reconnect' (deadline hit) | 'after_reconnect'
   */
  function describeRestartOutcome(input, formatTime) {
    const req = input && typeof input === 'object' ? input : {};
    const fmt = actionFormatter(formatTime);
    const service = req.service === 'memda' || req.service === 'all' ? req.service : 'ctm';
    const phase = req.phase || 'response';
    const body = req.body && typeof req.body === 'object' ? req.body : null;

    if (phase === 'no_reconnect') {
      // At the 90 s deadline "did not happen" is said ONLY for a proven-unchanged boot
      // (both ids known and equal); a changed boot means the restart DID happen. With no press identity
      // (a legacy caller) the deadline keeps the "not back" row.
      const boot = req.boot && typeof req.boot === 'object' ? req.boot : null;
      const press = req.press && typeof req.press === 'object' ? req.press : null;
      const bootId = boot && boot.boot_id ? String(boot.boot_id) : '';
      if (bootId && press && bootId !== String(press.bootIdAtPress || '')) {
        return describeRestartOutcome({ ...req, phase: 'after_reconnect' }, fmt);
      }
      if (bootId && press && bootId === String(press.bootIdAtPress || '')) {
        return outcomeFromRow('ctm:did_not_happen', {
          body: `CTM is still running the same build ${boot.build || 'an unknown build'}; the restart did not take place.`,
        });
      }
      return outcomeFromRow('ctm:not_back', { ageMs: RESTART_RECONNECT_DEADLINE_MS });
    }

    // Resolution is judged on facts from the process that is NOW serving.
    // `receipt` counts only for THIS press (`press.restartId`); `boot` is the gate's `boot` fact; a
    // receipt is honoured at face value only when the caller names no press id (legacy callers).
    if (phase === 'after_reconnect') {
      const receipt = req.receipt && typeof req.receipt === 'object' ? req.receipt : null;
      const boot = req.boot && typeof req.boot === 'object' ? req.boot : null;
      const press = req.press && typeof req.press === 'object' ? req.press : null;
      const pressId = press ? String(press.restartId || '') : '';
      const receiptId = receipt ? String(receipt.restart_id || receipt.restartId || '') : '';
      const matched = !!(receipt && (!pressId || receiptId === pressId));
      const bootId = boot && boot.boot_id ? String(boot.boot_id) : '';
      const bootChanged = !!(bootId && press && bootId !== String(press.bootIdAtPress || ''));
      const receiptSha = sha12(receipt && (receipt.boot_sha || receipt.bootSha));
      if (matched && receipt.verdict === 'restarted') {
        // A restart onto the build it was already on is a SUCCESS, not a "did not happen".
        if (press && press.buildAtPress && receiptSha && receiptSha === sha12(press.buildAtPress)) {
          return outcomeFromRow('ctm:restarted_same_build', {
            body: `CTM restarted on the same build ${receiptSha} (no new code).`,
            dismissKey: `restarted:${receiptSha || 'unknown'}`,
          });
        }
        const slow = receipt.exit_cause === 'teardown-deadline' || receipt.exitCause === 'teardown-deadline';
        if (slow) {
          const step = receipt.step || receipt.last_stage || receipt.error_code || 'unknown';
          return outcomeFromRow('ctm:restarted_slow', {
            body: `CTM restarted, but the old process did not stop within 30 s and was force-stopped (at step ${String(step)}).`,
          });
        }
        // Design rule: keyed on the new boot — the same boot is announced once (even across
        // a reload or another tab), a later boot is announced again.
        return outcomeFromRow('ctm:restarted', {
          body: `CTM restarted on ${receiptSha || 'a new build'}.`,
          dismissKey: `restarted:${receiptSha || 'unknown'}`,
        });
      }
      if (matched && (receipt.verdict === 'failed' || receipt.verdict === 'rolled_back')) {
        if (receipt.verdict === 'rolled_back') {
          return outcomeFromRow('ctm:rolled_back', {
            body: `The new code failed to start, so CTM went back to the previous build ${receiptSha || 'unknown'}.`,
          });
        }
        const code = receipt.error_code || receipt.error || 'unknown error';
        return outcomeFromRow('ctm:failed_after_restart', {
          body: `CTM did not start correctly after the restart (${code}). It is running build ${receiptSha || 'unknown'}.`,
        });
      }
      // A NEW boot served this gate -- the restart happened even with no receipt for it (a
      // launchd respawn writes none). The live build comes from the gate's boot, never the page's.
      if (bootChanged) {
        return outcomeFromRow('ctm:restarted_untracked', {
          body: `CTM restarted; it is now running ${(boot && boot.build) || 'an unknown build'}.`,
          dismissKey: `restarted:${sha12(boot && boot.build) || 'unknown'}`,
        });
      }
      // "did not happen" is said only for an unchanged/unknown boot, and names the LIVE build.
      return outcomeFromRow('ctm:did_not_happen', {
        body: `CTM is still running the same build ${(boot && boot.build) || 'an unknown build'}; the restart did not take place.`,
      });
    }

    if (service === 'all' && req.memda && req.memda.ok === true && !isAccepted(req.status, body)) {
      const inner = describeRestartOutcome(
        { service: 'ctm', status: req.status, body, error: req.error, bootSha: req.bootSha }, fmt
      );
      return outcomeFromRow('all:partial', {
        body: `Memda restarted. CTM was not restarted: ${inner.body}`,
        actions: inner.actions,
        ctm: inner,
      });
    }

    if (service === 'memda') {
      const code = String((body && (body.code || body.error)) || '');
      if (code === 'ctm_restart_required') {
        const next = String((body && body.next) || '').trim();
        return outcomeFromRow('memda:ctm_restart_required', {
          body: `Memda's new code needs CTM restarted first.${next ? ` ${next}` : ''}`,
        });
      }
      if (code === 'restart_inhibited') {
        const hold = inhibitorHold(body, fmt, { prefix: 'Memda restart', verb: 'Memda' });
        if (hold.count) {
          return outcomeFromRow('memda:restart_inhibited', {
            body: hold.line,
            actions: [{ id: 'wait', label: 'Wait' }, { id: 'anyway', ...hold.action }],
          });
        }
      }
      return outcomeFromRow('memda:failed', {
        body: memdaMessage(body, `Failed to restart Memda (HTTP ${req.status || '?'}).`),
      });
    }

    if (req.error) return outcomeFromRow('ctm:no_answer');            // Network error
    if (Number(req.status) === 500) return outcomeFromRow('ctm:internal_error');
    if (body && body.error === 'restart_requester_required') return outcomeFromRow('ctm:restart_requester_required');
    if (body && body.error === 'backup_in_progress') {
      return outcomeFromRow('ctm:backup_in_progress', {
        body: backupBody(body, fmt),
        actions: [
          { id: 'wait', label: 'Wait' },
          {
            id: 'anyway', label: RESTART_ANYWAY_LABEL, query: 'abandon_backup=true',
            confirm: 'This stops the running backup. Restart CTM now?',
          },
        ],
      });
    }
    if (body && body.error === 'restart_inhibited') {
      const hold = inhibitorHold(body, fmt);
      if (hold.count) {
        return outcomeFromRow('ctm:restart_inhibited', {
          body: hold.line,
          actions: [{ id: 'wait', label: 'Wait' }, { id: 'anyway', ...hold.action }],
        });
      }
    }
    // A NON-BLOCKING restart warning the box wants acknowledged — the relay is refusing new
    // connections and this computer reaches the coordinator only through the relay, so a restart may leave
    // it offline. `needsAck:true` marks a confirm, never a block (the error code is deliberately NOT
    // `Blocked:`): the words come from the server's own warning, and the actions are Cancel (nothing is
    // sent) and Restart anyway (re-sends the SAME request with the warning acknowledged). No `force`.
    if (body && body.needsAck === true && Array.isArray(body.warnings) && body.warnings.length) {
      const first = body.warnings[0] && typeof body.warnings[0] === 'object' ? body.warnings[0] : {};
      const codes = body.warnings.map((w) => String((w && w.code) || '')).filter(Boolean).join(',');
      const title = String(first.title || 'Restarting may leave this computer offline');
      const detail = String(first.detail || '');
      return {
        case: 'ctm:relay_last_link',
        kind: 'warning',
        title,
        body: detail || title,
        actions: [
          { id: 'dismiss', label: 'Cancel' },
          { id: 'anyway', label: 'Restart anyway', query: `ack_warnings=${codes}`, confirm: `${title} ${detail}\n\nRestart anyway?`.replace(/\s+/g, ' ').trim() },
        ],
      };
    }
    if (isBlockedBody(body)) return outcomeFromRow('ctm:sessions', { body: sessionsBody(body) });
    return outcomeFromRow('ctm:unknown_code', {
      body: `CTM answered HTTP ${req.status == null ? '?' : req.status}`
        + `${body && body.error ? ` (${body.error})` : ''}. Nothing was restarted.`,
    });
  }

  /**
   * Accepted ONLY for a 2xx status. A
   * refusal that happens to carry a `restart_id` (e.g. the pair-protocol 409 `ctm_restart_required`,
   * whose body names the CTM restart to run) is NOT an accepted restart — treating it as one masked the
   * CTM half of an `all` restart, so `all:partial` was never reached. `body` stays in the signature so
   * callers are unchanged.
   */
  function isAccepted(status, body) {
    void body; // kept in the signature for call compatibility; acceptance is a status fact only
    return Number(status) >= 200 && Number(status) < 300;
  }

  function decideRestartBanner(facts = {}) {
    const safeFacts = facts || {};
    const { segments, keys, actions, blocking } = buildSegments(safeFacts);
    const fingerprint = keys.join('|');
    const dismissedFingerprint = safeFacts.dismissedFingerprint;
    const visible = segments.length > 0 && (blocking || fingerprint !== dismissedFingerprint);
    const dismissible = visible && !blocking;

    return {
      visible,
      blocking,
      dismissible,
      fingerprint,
      text: segments.join(' · '),
      segments,
      actions,
    };
  }

  return {
    decideRestartBanner,
    restartBannerFingerprint,
    describeRestartGate,
    describeRestartOutcome,
    describeRestartIntent,
    restartOutcomeDismissed,
    RESTART_OUTCOME_TEXTS,
    RESTART_INTENT_TEXTS,
    RESTART_RECONNECT_DEADLINE_MS,
    RESTART_SUCCESS_AUTO_HIDE_MS,
    RESTART_OUTCOME_DISMISS_LS,
    RESTART_INTENT_DISMISS_LS,
    RESTART_ANYWAY_LABEL,
    RESTART_ALL_ANYWAY_LABEL,
  };
}));
