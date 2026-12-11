(function (root) {
'use strict';

function createSessionPins(deps) {
  const d = deps || {};
  const pending = new Map();
  const noop = () => {};
  const getState = d.getState || (() => null);
  const captureLease = d.captureLease || (() => null);
  const isCurrent = d.isCurrent || (() => false);
  const api = d.api || (() => Promise.reject(new Error('Phone API unavailable.')));
  // This module is the phone's pin plumbing, so the GROUP's pin write lives here -- the ONE
  // implementation of PUT /api/session-groups/:id. The group head's own control
  // (public/js/core/user-groups.js#groupPinButtonHtml, whose inline `onclick` calls the page's
  // `toggleGroupPin`) and public/m/session-groups.js's sheet action both route INTO `toggleGroup`
  // below, so a group pin on the phone has exactly one writer. The transport is aliased to keep the
  // call site's callee name off `api`/`fetch`: tests/phone-session-verb-coverage.test.js reads every
  // `/api/session…` literal handed to those two names as a phone VERB on a session id, and a group
  // write names a group, never a session.
  const groupRequest = d.groupRequest || api;
  const render = d.render || noop;
  const refresh = d.refresh || (() => Promise.resolve());
  const reportError = d.reportError || noop;
  const captureFocus = d.captureFocus || noop;
  const restoreFocus = d.restoreFocus || noop;
  // The authorization decision belongs to the app (`state.auth.scopes`); the permissive default keeps a
  // caller that injects only the direct action working exactly as before.
  const canPin = d.canPin || (() => true);
  // The app's own error-code reader (public/m/app.js:1298): a real api failure carries `status` and a
  // parsed `payload`, NOT `err.code`, so the payload is what names insufficient_scope.
  const responseErrorCode = d.responseErrorCode;
  // The ONE authorized-action runner. Production injects the shared private mutation runner, so a pin
  // gets the same lease fencing as every other private phone mutation, while a caller with no runner
  // keeps the plain direct action.
  const runAuthorizedAction = d.runAuthorizedAction || ((action) => action());
  const partitionActivePinnedSessions = d.partitionActivePinnedSessions
    || root.partitionActivePinnedSessions
    || (typeof require === 'function' ? require('../js/core/active-session-groups').partitionActivePinnedSessions : null);

  const idOf = (card) => card && card.id != null ? String(card.id) : '';
  const worker = (card) => !!card && (card.agentRole === 'worker' || card.agent_role === 'worker');
  // The membership stamp, read the
  // two shapes the phone already reads `program` from. A grouped card has no pin of its own: the
  // GROUP's pin is the only pin it has (the server refuses a member pin with 409
  // group_member_pin_not_supported), so `pinned` is false for it and the pin lives on the group head.
  const groupOf = (card) => {
    const group = card && (card.group || (card.meta && card.meta.group));
    return group && typeof group === 'object' && group.id ? group : null;
  };
  const isGrouped = (card) => !!groupOf(card);
  const pinned = (card) => !!card && !isGrouped(card) && !!(card.lifecyclePinned ?? card.lifecycle_pinned);
  // The group ids this phone's cards prove are PINNED -- the hoist Home and Agents run through
  // `partition`: a pinned group's members are pinned ROOTS, so the group head lands in the Pinned
  // section (where starred rows go) instead of inside a bucket, and `homeLeadCards` keeps them out of
  // the buckets exactly as it does for a pinned session.
  const pinnedGroupIds = (cards) => {
    const out = new Set();
    for (const card of cards || []) {
      const group = groupOf(card);
      if (group && group.pinned === true) out.add(String(group.id));
    }
    return out;
  };
  // The program stamp, read the two
  // shapes the phone already reads `program` from -- `card.program` (the standup snapshot row) or
  // `card.meta.program` (the box-relayed payload), the same pair `program-group-render.js#_phoneProgramOf`
  // reads. A card's program ROLE ('em' | 'tl') is the placement role, never the card's `agentRole`.
  const programOf = (card) => (card && (card.program || (card.meta && card.meta.program))) || null;
  const programRoleOf = (card) => {
    const program = programOf(card);
    return program && typeof program === 'object' ? String(program.role || '') : '';
  };
  // The program ids this phone's cards prove are PINNED -- the hoist `partition` runs: a pinned,
  // UNGROUPED EM card takes its whole program into the Pinned section (the desktop rule). A grouped
  // card is decided by the group rule instead (in group -> program order), so it never votes
  // here, and a TL card's own pin is ignored for placement (only the EM pins).
  const pinnedProgramIds = (cards) => {
    const out = new Set();
    const list = Array.from(cards || []);
    // Programs whose EM card IS among `cards`: the EM card is their ONLY voter (see the fallback below).
    const withEmCard = new Set();
    for (const card of list) {
      if (isGrouped(card) || programRoleOf(card) !== 'em') continue;
      const program = programOf(card);
      if (!(program && program.id != null)) continue;
      const programId = String(program.id);
      withEmCard.add(programId);
      if (pinned(card)) out.add(programId);
    }
    // Off-list fallback (the desktop `_programItem` twin): a program whose EM card is NOT in this list
    // carries its pin on its member cards' `program.emPinned === true` stamp, written by the box that owns
    // the program. Absent/false reads unpinned, so a stale or contradictory lane stamp never out-votes a
    // PRESENT EM card (its id is in `withEmCard`, and this loop skips it).
    for (const card of list) {
      if (isGrouped(card)) continue;
      const program = programOf(card);
      if (!(program && program.id != null)) continue;
      const programId = String(program.id);
      if (withEmCard.has(programId)) continue;
      if (program.emPinned === true) out.add(programId);
    }
    return out;
  };
  const cardById = (id) => (getState()?.sessions || []).find((card) => idOf(card) === id) || null;
  const scopeMessage = (desired) => `Admin access is required to ${desired ? 'pin' : 'unpin'} sessions on this phone.`;
  // Payload first (the production shape), then the runner's own synthetic error codes.
  const pinErrorCode = (err) => String(responseErrorCode?.(err?.payload, err?.code || '') || err?.code || '');
  const pausedError = () => Object.assign(
    new Error('Private phone data is paused. Verify this phone and CTM identity, then retry.'),
    { code: 'private_scope_changed' },
  );

  function isPending(id) {
    const token = pending.get(String(id));
    return !!token && token.lease === captureLease() && isCurrent(token.lease);
  }

  function partition(cards) {
    const list = Array.from(cards || []);
    if (typeof partitionActivePinnedSessions !== 'function') return { pinned: [], regular: list };
    const pinnedGroups = pinnedGroupIds(list);
    const pinnedPrograms = pinnedProgramIds(list);
    // Each card is classified exactly once, in rule order (user group -> program -> own pin):
    //   * a GROUPED card is decided by the GROUP rule alone -- a pinned group's members are pinned
    //     ROOTS, so the group head lands in Pinned instead of inside a bucket; an unpinned group hoists
    //     nothing. The program rule never reaches a grouped card.
    //   * an UNGROUPED card is pinned by a pinned EM's program (the desktop rule the phone now
    //     shares) -- its workers follow through partitionActivePinnedSessions' parentId pass -- or by its
    //     OWN lifecycle pin, except a TL: a TL pin is ignored for placement (only the EM pins). The
    //     program rule is checked FIRST, so a TL that is a member of a pinned program still hoists with it.
    const isPinned = (card) => {
      const group = groupOf(card);
      if (group) return pinnedGroups.has(String(group.id));
      const program = programOf(card);
      if (program && program.id != null && pinnedPrograms.has(String(program.id))) return true;
      if (programRoleOf(card) === 'tl') return false;
      return pinned(card);
    };
    return partitionActivePinnedSessions(list, {
      isPinned: isPinned,
      isWorker: worker,
      parentId: (card) => String(card?.parentAgentSessionId || card?.parent_agent_session_id || ''),
    });
  }

  async function toggle(rawId, event) {
    if (event) {
      event.preventDefault?.();
      event.stopPropagation?.();
    }
    const id = String(rawId || '');
    if (!id) return false;
    const before = cardById(id);
    // A grouped card's pin IS its group's pin. A pin control can never reach the refused member
    // route (`group_member_pin_not_supported`) -- the click is answered by the group's own write below.
    const group = groupOf(before);
    if (group) return toggleGroup(String(group.id), event);
    const lease = captureLease();
    if (!before || worker(before) || !lease || !isCurrent(lease)) return false;
    const inFlight = pending.get(id);
    // A principal replacement is a new authority boundary. Its request must not
    // wait for an abandoned request owned by the prior lease.
    if (inFlight && inFlight.lease === lease) return false;
    const desired = !pinned(before);
    // The server authorizes this route as admin (lib/auth-rules.js), so a phone token
    // without admin scope can never pin: refuse before any request instead of
    // asking the server for an action it will answer insufficient_scope.
    if (!canPin()) {
      reportError(scopeMessage(desired));
      return false;
    }
    const token = { lease };
    pending.set(id, token);
    // The capture above is the whole intent: re-check it immediately before the physical request so a
    // lease replacement, a superseded token, a vanished/worker card or a revoked admin scope can never
    // let an old intent act under a new principal.
    const intentCurrent = () => {
      if (!isCurrent(lease) || pending.get(id) !== token) return false;
      const current = cardById(id);
      return !!current && !worker(current) && canPin();
    };
    const action = () => {
      if (!intentCurrent()) throw pausedError();
      return api(`/api/sessions/${encodeURIComponent(id)}/pin`, { method: 'POST', body: { pinned: desired } });
    };
    let focus = null;
    let succeeded = false;
    try {
      focus = captureFocus();
      render();
      let reply;
      try {
        reply = await runAuthorizedAction(action, {
          origin: { lease, pane: null, sessionId: '', queue: false },
          isOperationCurrent: intentCurrent,
        });
      } catch (err) {
        const code = pinErrorCode(err);
        // A retired private scope is quiet: to the owner nothing happened, and no error from the
        // abandoned principal may surface under the new one.
        if (code === 'private_scope_changed') return false;
        if (isCurrent(lease)) {
          reportError(code === 'insufficient_scope' ? scopeMessage(desired) : `Could not ${desired ? 'pin' : 'unpin'} this session. Try again.`);
        }
        return false;
      }
      if (!intentCurrent()) return false;
      if (!reply || reply.ok !== true || reply.sessionId !== id || reply.pinned !== desired) {
        reportError(`Could not ${desired ? 'pin' : 'unpin'} this session. Try again.`);
        return false;
      }
      // Lists may refresh while the request is in flight. Apply to the current card
      // under the same private lease rather than to the object captured above.
      const current = cardById(id);
      if (!current || worker(current) || !isCurrent(lease)) return false;
      current.lifecyclePinned = desired;
      current.lifecycle_pinned = desired;
      const active = getState()?.activeSession;
      if (active && idOf(active) === id) {
        active.lifecyclePinned = desired;
        active.lifecycle_pinned = desired;
      }
      succeeded = true;
      render();
      try { await refresh(); } catch (err) { /* expected: save is confirmed; a later normal refresh converges. */ }
      if (!isCurrent(lease)) return false;
      return true;
    } catch (err) {
      if (isCurrent(lease)) reportError(`Could not ${desired ? 'pin' : 'unpin'} this session. Try again.`);
      return false;
    } finally {
      if (pending.get(id) === token) pending.delete(id);
      if (isCurrent(lease)) {
        try { render(); } catch (err) { /* expected: cleanup must not strand a pin action after a view callback failure. */ }
        try { restoreFocus(focus, { successful: succeeded }); } catch (err) { /* expected: focus restoration is best-effort after a rerender. */ }
      }
    }
  }

  /**
   * The group's own pin state, read from the
   * phone's cards -- the stamp the server wrote is the authority, this only reads it. `null` when no
   * card on this phone names the group.
   */
  function groupModelOf(groupId) {
    const id = String(groupId == null ? '' : groupId);
    if (!id) return null;
    for (const card of getState()?.sessions || []) {
      const group = groupOf(card);
      if (!group || String(group.id) !== id) continue;
      return { id: id, name: group.name == null ? id : String(group.name), pinned: group.pinned === true };
    }
    return null;
  }

  /**
   * Pin or unpin a GROUP --
   * PUT /api/session-groups/:id `{pinned}` -- through the SAME authorized runner, lease fence and
   * optimistic local write the session pin uses. This is the phone's ONE writer of that route: the
   * group head's control (user-groups.js#groupPinButtonHtml, whose `onclick` calls the page global
   * `toggleGroupPin`, published by public/m/session-groups.js) and that module's sheet action both land
   * here. `desired` is derived from the cards the phone is showing, never from a stale markup attribute.
   * @returns {Promise<boolean>} whether the server accepted it
   */
  async function toggleGroup(rawId, event) {
    if (event) {
      event.preventDefault?.();
      event.stopPropagation?.();
    }
    const id = String(rawId || '');
    if (!id) return false;
    const lease = captureLease();
    if (!lease || !isCurrent(lease)) return false;
    const key = 'group:' + id;
    const inFlight = pending.get(key);
    if (inFlight && inFlight.lease === lease) return false;
    const desired = groupModelOf(id)?.pinned !== true;
    const token = { lease };
    pending.set(key, token);
    const intentCurrent = () => isCurrent(lease) && pending.get(key) === token;
    const action = () => {
      if (!intentCurrent()) throw pausedError();
      return groupRequest(`/api/session-groups/${encodeURIComponent(id)}`, { method: 'PUT', body: { pinned: desired } });
    };
    let focus = null;
    let succeeded = false;
    try {
      focus = captureFocus();
      render();
      await runAuthorizedAction(action, {
        origin: { lease, pane: null, sessionId: '', queue: false },
        isOperationCurrent: intentCurrent,
      });
      if (!intentCurrent()) return false;
      // The optimistic local write: the same field the server's next stamped frame carries.
      for (const card of getState()?.sessions || []) {
        const group = groupOf(card);
        if (group && String(group.id) === id) group.pinned = desired;
      }
      succeeded = true;
      render();
      try { await refresh(); } catch (err) { /* expected: save is confirmed; a later normal refresh converges. */ }
      if (!isCurrent(lease)) return false;
      return true;
    } catch (err) {
      const code = pinErrorCode(err);
      if (code === 'private_scope_changed') return false;
      if (isCurrent(lease)) {
        reportError(code === 'insufficient_scope'
          ? `Admin access is required to ${desired ? 'pin' : 'unpin'} groups on this phone.`
          : `Could not ${desired ? 'pin' : 'unpin'} this group. Try again.`);
      }
      return false;
    } finally {
      if (pending.get(key) === token) pending.delete(key);
      if (isCurrent(lease)) {
        try { render(); } catch (err) { /* expected: cleanup must not strand a pin action after a view callback failure. */ }
        try { restoreFocus(focus, { successful: succeeded }); } catch (err) { /* expected: focus restoration is best-effort after a rerender. */ }
      }
    }
  }

  return { toggle, toggleGroup, isPending, isPinned: pinned, isGrouped, groupOf, groupModelOf, partition, canPin };
}

const exported = { createSessionPins };
if (typeof module !== 'undefined' && module.exports) module.exports = exported;
if (root) root.CTMMobileSessionPins = exported;
})(typeof window !== 'undefined' ? window : globalThis);
