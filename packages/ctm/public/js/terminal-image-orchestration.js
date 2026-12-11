(function () {
  'use strict';

  function composerReadyForImage(signals) {
    signals = signals || {};
    // Mid-turn escape: a provider that is still "working" (streaming/generating) can still
    // have a genuinely live, type-ahead-able composer line at the cursor -- e.g. Claude Code's
    // "esc to interrupt" busy state doesn't necessarily blank the prompt. When the composer
    // snapshot reports active===true (the cursor sits inside the composer's logical block:
    // every row after the marker up to the cursor is a terminal soft-wrap or a non-blank
    // explicit row that is not itself a marker, and no blank row or second marker row ends
    // the block above the cursor -- see composerSnapshotFromTerm), a busy provider does not
    // block delivery. This ONLY relaxes the providerWorking gate; approval/choice/restore
    // still block unconditionally.
    return signals.composerKnown === true &&
      signals.approvalActive !== true &&
      signals.choiceActive !== true &&
      signals.restoreActive !== true &&
      (signals.providerWorking !== true || signals.composerActive === true);
  }

  function _tokenOrdinal(label) {
    var match = /^\[Image #(\d+)\]$/.exec(String(label || ''));
    return match ? Number(match[1]) : 0;
  }

  function reconcileUnconfirmed(options) {
    options = options || {};
    var baseline = options.baseline || {};
    var current = options.current || {};
    if (current.known !== true) return { outcome: 'pending' };
    var baselineLabels = new Set((baseline.tokens || []).map(function (item) { return String(item && item.label || ''); }));
    var frames = (Array.isArray(options.history) ? options.history : [])
      .filter(function (frame) {
        return frame && frame.known === true &&
          Number(frame.mutationSeq || 0) > Number(baseline.mutationSeq || 0);
      })
      .concat([current]);
    var added = null;
    for (var frameIndex = 0; frameIndex < frames.length && !added; frameIndex += 1) {
      added = (frames[frameIndex].tokens || []).find(function (item) {
        return item && !baselineLabels.has(String(item.label || ''));
      }) || null;
    }
    if (added) {
      return {
        outcome: 'attached',
        ordinal: _tokenOrdinal(added.label),
        label: String(added.label || ''),
      };
    }

    // A raw redraw is not proof that the provider rejected an image. Require
    // this attempt to have changed the composer during its acknowledgement
    // window, followed by a later return to the pre-paste content (or empty).
    var baselineContent = String(baseline.content || '');
    var observedThrough = Number(baseline.observationUntilMutationSeq || baseline.mutationSeq || 0);
    var changedAt = -1;
    for (var index = 0; index < frames.length; index += 1) {
      var frame = frames[index] || {};
      var mutationSeq = Number(frame.mutationSeq || 0);
      var content = String(frame.content || '');
      if (changedAt < 0 && mutationSeq <= observedThrough && content !== baselineContent) {
        changedAt = index;
        continue;
      }
      if (changedAt >= 0 && index > changedAt && !(frame.tokens || []).length &&
          (content === baselineContent || content.trim() === '')) {
        return { outcome: 'failed', reason: 'Provider composer was cleared before the image was confirmed' };
      }
    }
    if (Number(current.mutationSeq || 0) > Number(baseline.mutationSeq || 0) &&
        !(current.tokens || []).length && String(current.content || '').trim() === '') {
      return { outcome: 'failed', reason: 'Provider composer was cleared before the image was confirmed' };
    }
    return { outcome: 'pending' };
  }

  function captureUnconfirmedBaseline(options) {
    options = options || {};
    var acknowledgement = options.acknowledgement || {};
    var current = options.current || {};
    return {
      known: current.known === true || acknowledgement.composerKnown === true,
      // Keep the pre-paste token set so a token that arrives at the timeout
      // boundary still confirms this delivery attempt.
      tokens: (acknowledgement.composerTokens || []).map(function (label) {
        return { label: String(label || '') };
      }),
      mutationSeq: Number(options.attemptMutationSeq || 0),
      observationUntilMutationSeq: Number(current.mutationSeq || options.attemptMutationSeq || 0),
      content: acknowledgement.composerKnown === true
        ? String(acknowledgement.composerContent || '')
        : '',
    };
  }

  function createTokenEditWindow(options) {
    options = options || {};
    var windowMs = Math.max(1, Number(options.windowMs) || 10000);
    var openedAt = null;
    return {
      open: function (nowMs) {
        var now = nowMs === undefined || nowMs === null ? Date.now() : Number(nowMs);
        openedAt = Number.isFinite(now) ? now : Date.now();
      },
      active: function (nowMs) {
        if (openedAt === null) return false;
        var now = nowMs === undefined || nowMs === null ? Date.now() : Number(nowMs);
        if (!Number.isFinite(now)) now = Date.now();
        return now >= openedAt && now - openedAt <= windowMs;
      },
    };
  }

  function createMembershipSettle(options) {
    options = options || {};
    var requiredFrames = Math.max(1, options.frames === undefined ? 3 : Number(options.frames));
    var requiredSpanMs = Math.max(0, options.minSpanMs === undefined ? 750 : Number(options.minSpanMs));
    var count = null;
    var frames = 0;
    var firstAt = 0;
    return {
      observe: function (tokenCount, nowMs) {
        var nextCount = Math.max(0, Number(tokenCount) || 0);
        var now = nowMs === undefined || nowMs === null ? Date.now() : Number(nowMs);
        if (!Number.isFinite(now)) now = Date.now();
        if (count !== nextCount) {
          count = nextCount;
          frames = 1;
          firstAt = now;
          return requiredFrames <= 1 && requiredSpanMs === 0;
        }
        frames += 1;
        return frames >= requiredFrames && now - firstAt >= requiredSpanMs;
      },
      reset: function () {
        count = null;
        frames = 0;
        firstAt = 0;
      },
    };
  }

  // Observed tokens are `{label, start, end}` objects from the composer scan
  // (image-composer-scan.js); plain label strings are accepted too.
  function _observedTokenLabel(token) {
    return typeof token === 'string' ? token : String(token && token.label || '');
  }

  // Only the OBSERVED provider label is an identity: `label` is the tray's local staging rank
  // (_relabel in terminal-attachment-draft.js) and can differ from the agent's own ordinal.
  function _attachmentLabel(attachment) {
    return String((attachment && attachment.providerLabel) || '');
  }

  // A label is only a stable identity for providers that keep their ordinals
  // across a deletion. Codex renumbers after a deletion (observedProviderLabelUpdates
  // above), so a Codex chip always falls back to the count rule; a chip with no
  // label has nothing to match on either.
  function _labelKeyedAttachment(attachment, sessionProvider) {
    return _attachmentLabel(attachment) !== '' &&
      String((attachment && attachment.provider) || sessionProvider || '').toLowerCase() !== 'codex';
  }

  // A chip whose image was already SUBMITTED with a prompt has
  // legitimately LEFT the provider composer, so its absent `[Image #N]` label is not a deletion.
  // `submittedInputId` is stamped by the freeze (index.html:13497, runtime-10-b.js:415) and rides
  // the canonical projection (terminal-attachment-draft.js:181), so it is present on the chip this
  // scan receives; `state === 'frozen'` is the server's own projection of the same fact (draft:171).
  function _submittedAttachment(attachment) {
    if (!attachment) return false;
    if (String(attachment.submittedInputId || '') !== '') return true;
    return attachment.state === 'frozen';
  }

  function deriveObservedMembership(options) {
    options = options || {};
    var list = Array.isArray(options.attachments) ? options.attachments : [];
    var scan = options.scan || {};
    var settle = options.settle;
    var tokens = Array.isArray(options.observedTokens) ? options.observedTokens : [];
    var observedCount = tokens.length;
    var visible = list.filter(Boolean);
    var detached = [];
    var confirmedDeleted = [];
    var trusted = scan.known === true && scan.active === true && scan.markerFound === true;
    if (!trusted || !settle || typeof settle.observe !== 'function') {
      if (settle && typeof settle.reset === 'function') settle.reset();
      return { visible: visible, detachedClientIds: detached, confirmedDeletedClientIds: confirmedDeleted };
    }
    // Multiset of observed labels. A chip that is no longer attached (indeterminate,
    // failed, submitting) still owns one of these tokens: consume it first, by label, so
    // that a departed chip cannot make an attached sibling look surplus.
    var pool = tokens.map(_observedTokenLabel).filter(function (label) { return label !== ''; });
    visible.forEach(function (attachment) {
      if (attachment.status === 'attached' || !_labelKeyedAttachment(attachment, options.provider)) return;
      var consumed = pool.indexOf(_attachmentLabel(attachment));
      if (consumed >= 0) pool.splice(consumed, 1);
    });
    // Missing = a label-keyed attached chip whose label is not in the pool (one token per
    // chip, in list order). Chips with no label (or a renumbering provider such as Codex)
    // keep the count rule against the pool's REMAINING size, popped from the end.
    var candidates = [];
    var counted = [];
    visible.forEach(function (attachment) {
      if (attachment.status !== 'attached') return;
      // A chip already submitted with a prompt left the composer legitimately -- its label
      // is gone because the provider consumed it, not because the owner deleted it. Skip it WITHOUT
      // consuming a pool token, so it is never a detach/delete candidate and a sibling's token is
      // not double-counted.
      if (_submittedAttachment(attachment)) return;
      if (!_labelKeyedAttachment(attachment, options.provider)) { counted.push(attachment); return; }
      var consumed = pool.indexOf(_attachmentLabel(attachment));
      if (consumed >= 0) pool.splice(consumed, 1);
      else candidates.push(attachment);
    });
    while (counted.length > pool.length) candidates.push(counted.pop());
    if (!candidates.length) {
      if (typeof settle.reset === 'function') settle.reset();
      return { visible: visible, detachedClientIds: detached, confirmedDeletedClientIds: confirmedDeleted };
    }
    if (!settle.observe(observedCount, options.nowMs)) {
      return { visible: visible, detachedClientIds: detached, confirmedDeletedClientIds: confirmedDeleted };
    }
    candidates.forEach(function (item) {
      if (options.editWindowActive === true) confirmedDeleted.push(item.clientId);
      else detached.push(item.clientId);
      visible = visible.filter(function (candidate) { return candidate !== item; });
    });
    settle.reset();
    return { visible: visible, detachedClientIds: detached, confirmedDeletedClientIds: confirmedDeleted };
  }

  function observedProviderLabelUpdates(options) {
    options = options || {};
    if (String(options.provider || '').toLowerCase() !== 'codex') return [];
    var attachments = (Array.isArray(options.attachments) ? options.attachments : [])
      .filter(function (attachment) { return attachment && attachment.status === 'attached'; });
    var tokens = Array.isArray(options.observedTokens) ? options.observedTokens : [];
    if (attachments.length !== tokens.length) return [];
    var updates = [];
    for (var index = 0; index < attachments.length; index += 1) {
      var label = String(tokens[index] && tokens[index].label || '');
      var ordinal = _tokenOrdinal(label);
      if (!ordinal) return [];
      updates.push({ clientId: attachments[index].clientId, label: label, ordinal: ordinal });
    }
    return updates;
  }

  function createPasteEventGuard(options) {
    options = options || {};
    var ttlMs = Math.max(1, Number(options.ttlMs || 300));
    var seen = new WeakMap();
    return {
      accept: function (event, now) {
        if (!event || (typeof event !== 'object' && typeof event !== 'function')) return true;
        var at = Number(now || Date.now());
        var previous = seen.get(event);
        seen.set(event, at);
        return previous === undefined || at - previous > ttlMs;
      },
    };
  }

  var api = {
    composerReadyForImage: composerReadyForImage,
    reconcileUnconfirmed: reconcileUnconfirmed,
    captureUnconfirmedBaseline: captureUnconfirmedBaseline,
    createTokenEditWindow: createTokenEditWindow,
    createMembershipSettle: createMembershipSettle,
    deriveObservedMembership: deriveObservedMembership,
    observedProviderLabelUpdates: observedProviderLabelUpdates,
    createPasteEventGuard: createPasteEventGuard,
  };
  if (typeof window !== 'undefined') window.TerminalImageOrchestration = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
