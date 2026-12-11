(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMConversationTimeline = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  // One turn-keyed client timeline.
  // Pages (contract v4) and live rows enter through mergeTurns() /
  // mergeLiveRow(); the DOM is a projection of this store. A turn is stored as served: a Map
  // turnId -> TurnRecord plus a sorted array of {sortKey, turnId} (a served turn sorts by its
  // `ordinal`; a live-created turn sorts after the newest served one). mergeTurns upserts
  // WHOLE turns (a served turn replaces the resident one and bumps its `version`).
  //
  // hasOlder()/hasNewer() reflect ONLY the last server verdict for the edge (initially null,
  // treated as true until a page says otherwise); nothing here infers an end from page size.

  const MAX_RESIDENT_TURNS = 400;
  // Mirrors lib/conversation-page-v4.js MAX_FOLD_ROWS / MAX_FOLD_BYTES: a live row that would
  // grow a chunk past the server's cap starts a new answer entry, exactly as a re-read would.
  const MAX_FOLD_ROWS = 64;
  const MAX_FOLD_BYTES = 32 * 1024;

  function clean(value) {
    return String(value == null ? '' : value).trim();
  }

  function byteLength(text) {
    const value = String(text == null ? '' : text);
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(value).length;
    return value.length;
  }

  function cloneTurn(turn) {
    const copy = {
      ...turn,
      entries: Array.isArray(turn.entries)
        ? turn.entries.map(entry => ({
          ...entry,
          ...(entry.stableKeys ? { stableKeys: entry.stableKeys.slice() } : {}),
          ...(entry._liveParts ? { _liveParts: entry._liveParts.map(part => ({ ...part })) } : {}),
        }))
        : [],
    };
    if (turn.prompt) copy.prompt = { ...turn.prompt };
    if (turn.elided) copy.elided = { ...turn.elided };
    return copy;
  }

  function turnDigest(turn) {
    return [
      turn.rowCount, turn.byteCount, turn.endedAtMs, turn.generating ? 1 : 0,
      turn.entries ? turn.entries.length : 0, turn.elided ? turn.elided.count : 0,
      turn.prompt ? String(turn.prompt.text || '').length : -1, turn.kind, turn.hiddenReasoningCount || 0,
    ].join('|');
  }

  function turnKeys(turn) {
    const keys = new Set();
    if (turn.prompt?.stableKey) keys.add(turn.prompt.stableKey);
    for (const entry of turn.entries || []) {
      if (entry.stableKey) keys.add(entry.stableKey);
      for (const key of entry.stableKeys || []) keys.add(key);
    }
    return keys;
  }

  // The private core: one turn-keyed timeline's complete state, its sixteen-method facade, and the
  // candidate capability built on top of them. The public constructor below is the only export.
  // `seed` is an internal snapshot argument -- a branch core is the only thing ever handed one, and
  // it is not reachable from a caller.
  function createTimelineCore(id, maxTurns, seed) {
    let turns = new Map();
    let order = [];
    let generation = null;
    let olderVerdict = null;
    let newerVerdict = null;
    let turnCount = null;
    let lifecycle = 'active';
    let versionSequence = 0;
    let provisionalSequence = 0;
    let evictedTurnCount = 0;
    let generationResetCount = 0;
    let lastSuccessAt = 0;
    // Opaque per-core mutation-attempt token: replaced by a FRESH object after every successful
    // mutability check, and by dispose(). A candidate compares the object it captured by IDENTITY --
    // never a counter, timestamp, diagnostic or versionSequence.
    let mutationToken = {};

    function assertActive() {
      if (lifecycle === 'disposed') throw new Error('conversation timeline is disposed');
    }

    // Every guarded public mutator calls this FIRST, so the token moves before any work or
    // caller-supplied getter runs: an attempt that turns out unchanged, is rejected, or throws still
    // invalidates an open candidate, exactly as a real write does. Plain readers never call it.
    function assertMutable() {
      assertActive();
      mutationToken = {};
    }

    function sortOrder() {
      order.sort((left, right) => left.sortKey - right.sortKey);
    }

    function residentDurable() {
      return order.filter(item => !turns.get(item.turnId)?.provisional);
    }

    // Every v4 TurnRecord carries its own `cursor`, so a resident edge turn addresses `before=` /
    // `after=` directly. The page-remembered olderCursor/newerCursor is only a fallback for an edge
    // turn that predates that field. Ordinals are never addresses (a backfill shifts them).
    let olderCursorAt = new Map();
    let newerCursorAt = new Map();

    // A branch core adopts its parent's captured containers (already fresh copies made by
    // captureState) and its scalars verbatim -- null, false and zero included, never a truthiness
    // fallback -- so a fork is a complete state copy that shares only the borrowed record objects.
    if (seed !== undefined) {
      turns = seed.turns;
      order = seed.order;
      generation = seed.generation;
      olderVerdict = seed.olderVerdict;
      newerVerdict = seed.newerVerdict;
      turnCount = seed.turnCount;
      lifecycle = seed.lifecycle;
      versionSequence = seed.versionSequence;
      provisionalSequence = seed.provisionalSequence;
      evictedTurnCount = seed.evictedTurnCount;
      generationResetCount = seed.generationResetCount;
      lastSuccessAt = seed.lastSuccessAt;
      olderCursorAt = seed.olderCursorAt;
      newerCursorAt = seed.newerCursorAt;
    }

    function setTurn(record, keepVersionOf) {
      const existing = turns.get(record.turnId);
      const stored = cloneTurn(record);
      stored.version = (keepVersionOf ? keepVersionOf.version : (existing ? existing.version : 0)) + 1;
      versionSequence += 1;
      turns.set(record.turnId, stored);
      const item = order.find(candidate => candidate.turnId === record.turnId);
      if (!item) order.push({ sortKey: Number.isFinite(stored.ordinal) ? stored.ordinal : provisionalSortKey(), turnId: record.turnId });
      else if (Number.isFinite(stored.ordinal)) item.sortKey = stored.ordinal;
      return stored;
    }

    // After every served turn, in creation order.
    function provisionalSortKey() {
      provisionalSequence += 1;
      let max = -1;
      for (const item of order) if (item.sortKey > max) max = item.sortKey;
      return Math.floor(max) + 0.5 + provisionalSequence / 1e6;
    }

    function removeTurn(turnId) {
      olderCursorAt.delete(turnId);
      newerCursorAt.delete(turnId);
      turns.delete(turnId);
      order = order.filter(item => item.turnId !== turnId);
    }

    function clearAll() {
      olderCursorAt.clear();
      newerCursorAt.clear();
      turns.clear();
      order = [];
      olderVerdict = null;
      newerVerdict = null;
      turnCount = null;
    }

    // Evict the resident end FARTHEST from the anchor (default: the newest end, so the oldest
    // turns go). An eviction from an edge invalidates that edge's server verdict: there is
    // history there again.
    function evict(anchorTurnId) {
      let evicted = 0;
      while (order.length > maxTurns) {
        const anchorIndex = anchorTurnId ? order.findIndex(item => item.turnId === anchorTurnId) : order.length - 1;
        const anchorAt = anchorIndex >= 0 ? anchorIndex : order.length - 1;
        let evictOldest = anchorAt >= order.length - 1 - anchorAt;
        // The turn being read is never the victim, whichever end is "farthest".
        if (anchorTurnId && (evictOldest ? order[0] : order[order.length - 1]).turnId === anchorTurnId) {
          evictOldest = !evictOldest;
          if ((evictOldest ? order[0] : order[order.length - 1]).turnId === anchorTurnId) break;
        }
        const victim = evictOldest ? order[0] : order[order.length - 1];
        if (evictOldest) olderVerdict = true;
        else newerVerdict = true;
        removeTurn(victim.turnId);
        evictedTurnCount += 1;
        evicted += 1;
      }
      return evicted;
    }

    // A live-created (provisional) turn is replaced by the durable turn that carries the same
    // prompt row; the durable read is the authority.
    function reconcileProvisional(incoming, isNewToStore) {
      const removed = [];
      for (const item of order.slice()) {
        const resident = turns.get(item.turnId);
        if (!resident?.provisional || item.turnId === incoming.turnId) continue;
        const residentKeys = turnKeys(resident);
        const incomingKeys = turnKeys(incoming);
        let same = false;
        for (const key of residentKeys) if (incomingKeys.has(key)) { same = true; break; }
        // Text equality only counts for a turn this store has not seen: a resident durable turn with
        // the same prompt ("continue") is a different turn from the provisional one.
        if (!same && isNewToStore && resident.prompt && incoming.prompt
            && clean(resident.prompt.text) === clean(incoming.prompt.text)
            && Math.abs(Number(incoming.startedAtMs || 0) - Number(resident.startedAtMs || 0)) < 5 * 60 * 1000) {
          same = true;
        }
        if (same) { removeTurn(item.turnId); removed.push(item.turnId); }
      }
      return removed;
    }

    // After a prime/around page the resident set must be ONE contiguous ordinal run containing
    // the page: a tail re-read that jumped past turns this store never saw would otherwise leave
    // a silent hole between the old and the new turns.
    function dropNonContiguous(pageTurnIds) {
      const withOrdinal = order
        .map(item => ({ item, ordinal: turns.get(item.turnId)?.ordinal }))
        .filter(entry => Number.isInteger(entry.ordinal));
      if (!withOrdinal.length) return [];
      const seed = withOrdinal.findIndex(entry => pageTurnIds.has(entry.item.turnId));
      if (seed < 0) return [];
      let low = seed;
      while (low > 0 && withOrdinal[low - 1].ordinal === withOrdinal[low].ordinal - 1) low -= 1;
      let high = seed;
      while (high < withOrdinal.length - 1 && withOrdinal[high + 1].ordinal === withOrdinal[high].ordinal + 1) high += 1;
      const dropped = [];
      withOrdinal.forEach((entry, index) => {
        if (index >= low && index <= high) return;
        removeTurn(entry.item.turnId);
        dropped.push(entry.item.turnId);
      });
      return dropped;
    }

    // A page read BEFORE a live row was ingested replaces the turn without that row's text. The
    // live parts the served turn does not carry, and that are newer than its last served entry, are
    // folded back after the served entries; a later page that contains their key releases them.
    function reapplyLiveParts(stored, resident) {
      const servedKeys = turnKeys(stored);
      const lastServedMs = Number(stored.endedAtMs) || 0;
      const parts = [];
      for (const entry of resident.entries || []) {
        for (const part of entry._liveParts || []) {
          if (!part.key || servedKeys.has(part.key) || !(Number(part.createdAtMs) > lastServedMs)) continue;
          parts.push(part);
        }
      }
      for (const part of parts) {
        foldAnswer(stored, {
          stableKey: part.key, text: part.text, createdAtMs: part.createdAtMs, model: part.model,
        });
      }
    }

    function mergeTurns(incoming, mergeOptions = {}) {
      assertMutable();
      const direction = clean(mergeOptions.direction) || 'prime';
      const incomingGeneration = mergeOptions.generation == null ? null : String(mergeOptions.generation);
      let reset = false;
      if (incomingGeneration != null && generation != null && incomingGeneration !== generation) {
        // A window the reader is detached from the tail on is theirs: a served page of another
        // generation neither clears it nor moves the anchor; the caller re-primes AROUND the anchor.
        if (direction === 'older' || direction === 'newer' || (direction === 'prime' && mergeOptions.detached === true)) {
          return { changed: [], oldest: oldestCursor(), newest: newestCursor(), rejected: 'generation-mismatch' };
        }
        clearAll();
        generationResetCount += 1;
        reset = true;
      }
      if (incomingGeneration != null) generation = incomingGeneration;
      const list = Array.isArray(incoming) ? incoming.filter(turn => turn && clean(turn.turnId)) : [];
      // A page that claims to extend an edge must extend the edge that is resident NOW: an older
      // (newer) page requested from a cursor that is no longer the oldest (newest) resident edge
      // (an `around=` jump replaced the window while it was in flight) would land beside the wrong
      // turns and leave a permanent hole. The caller re-requests from the current edge.
      if ((direction === 'older' || direction === 'newer') && mergeOptions.requestedCursor) {
        const edge = direction === 'older' ? oldestCursor() : newestCursor();
        if (edge && edge !== String(mergeOptions.requestedCursor)) {
          return { changed: [], oldest: oldestCursor(), newest: newestCursor(), rejected: 'not-adjacent' };
        }
      }
      // A tail re-read (prime) while the reader is detached from the tail must not replace the
      // window they are reading. A page that touches the resident window merges in place (no
      // non-contiguous drop); a page that does not only records that newer history exists.
      if (direction === 'prime' && mergeOptions.detached === true && !reset) {
        const residentOrdinals = residentDurable().map(item => turns.get(item.turnId)?.ordinal).filter(Number.isInteger);
        const pageOrdinals = list.map(turn => turn.ordinal).filter(Number.isInteger);
        if (residentOrdinals.length && pageOrdinals.length) {
          const residentMin = Math.min(...residentOrdinals);
          const residentMax = Math.max(...residentOrdinals);
          const touches = Math.min(...pageOrdinals) <= residentMax + 1 && Math.max(...pageOrdinals) >= residentMin - 1;
          if (!touches) {
            newerVerdict = true;
            if (mergeOptions.turnCount != null && Number.isFinite(Number(mergeOptions.turnCount))) {
              turnCount = Number(mergeOptions.turnCount);
            }
            return { changed: [], oldest: oldestCursor(), newest: newestCursor(), detached: true, newerAvailable: true };
          }
        }
      }
      if (list.length) {
        if (mergeOptions.olderCursor) olderCursorAt.set(list[0].turnId, String(mergeOptions.olderCursor));
        if (mergeOptions.newerCursor) newerCursorAt.set(list[list.length - 1].turnId, String(mergeOptions.newerCursor));
      }
      const changed = new Set();
      const pageIds = new Set();
      for (const turn of list) {
        pageIds.add(turn.turnId);
        const resident = turns.get(turn.turnId);
        const removed = reconcileProvisional(turn, !resident);
        for (const removedId of removed) changed.add(removedId);
        if (resident && !resident.provisional && turnDigest(resident) === turnDigest(turn)) continue;
        // A turn the user expanded ("Show N more entries") stays expanded across a re-read of the
        // same rows: only a change in the turn's rows replaces it.
        if (resident && !resident.provisional && resident._expanded && turn.elided
            && Number(resident.rowCount) === Number(turn.rowCount)
            && Number(resident.byteCount) === Number(turn.byteCount)) continue;
        const stored = setTurn({ ...turn, provisional: undefined }, resident);
        if (resident && !resident.provisional) reapplyLiveParts(stored, resident);
        changed.add(turn.turnId);
      }
      sortOrder();
      if ((direction === 'prime' && mergeOptions.detached !== true) || direction === 'around') {
        for (const droppedId of dropNonContiguous(pageIds)) changed.add(droppedId);
      }
      // The edge verdicts belong to the edge turn: only a page that CONTAINS the resident oldest
      // (newest) durable turn may speak for that edge.
      const durable = residentDurable();
      const firstResident = durable[0];
      const lastResident = durable[durable.length - 1];
      if (mergeOptions.hasOlder !== undefined && (!list.length || (firstResident && pageIds.has(firstResident.turnId)))) {
        olderVerdict = mergeOptions.hasOlder === true;
      }
      if (mergeOptions.hasNewer !== undefined && (!list.length || (lastResident && pageIds.has(lastResident.turnId)))) {
        newerVerdict = mergeOptions.hasNewer === true;
      }
      if (mergeOptions.turnCount != null && Number.isFinite(Number(mergeOptions.turnCount))) {
        turnCount = Number(mergeOptions.turnCount);
      }
      const anchorTurnId = mergeOptions.anchorTurnId || (direction === 'older' ? list[0]?.turnId : null) || null;
      evict(anchorTurnId);
      lastSuccessAt = Date.now();
      return {
        changed: Array.from(changed).filter(turnId => turns.has(turnId) || !pageIds.has(turnId)),
        oldest: oldestCursor(),
        newest: newestCursor(),
        reset,
      };
    }

    function newProvisionalTurn(row) {
      const turnId = clean(row.turnId) || `live:${clean(row.stableKey) || provisionalSequence}`;
      return {
        turnId, kind: 'human', prompt: null, entries: [],
        startedAtMs: Number(row.createdAtMs) || Date.now(), endedAtMs: Number(row.createdAtMs) || Date.now(),
        rowCount: 0, byteCount: 0, provisional: true, version: 0,
      };
    }

    function sealed(entry) {
      return (entry.stableKeys || []).length >= MAX_FOLD_ROWS || byteLength(entry.text) >= MAX_FOLD_BYTES;
    }

    function lastAnswer(turn) {
      const last = turn.entries[turn.entries.length - 1];
      return last && last.kind === 'answer' ? last : null;
    }

    function recomputeAnswerText(entry) {
      entry.text = [entry._baseText, ...entry._liveParts.map(part => part.text)]
        .filter(part => part != null && part !== '').join('\n\n');
    }

    const STREAM_PREFIX_MIN = 200;
    function prefixRelated(earlier, later) {
      if (earlier === later) return true;
      if (earlier.length < STREAM_PREFIX_MIN || later.length < STREAM_PREFIX_MIN) return false;
      return later.startsWith(earlier) || earlier.startsWith(later);
    }

    // Returns true/false (handled: changed or not) or null when no partial matched.
    function supersedeStreamedPrefix(tail, key, text, createdAtMs, model) {
      const noteKey = () => {
        if (key && !(tail.stableKeys || []).includes(key)) tail.stableKeys = [...(tail.stableKeys || []), key];
      };
      const parts = tail._liveParts || [];
      for (let index = parts.length - 1; index >= 0; index -= 1) {
        const part = parts[index];
        if (!prefixRelated(part.text, text)) continue;
        if (text.length >= part.text.length) {
          if (part.key && part.key !== key) tail.stableKeys = (tail.stableKeys || []).filter(candidate => candidate !== part.key);
          part.key = key; part.text = text; part.createdAtMs = createdAtMs;
          if (model) part.model = model;
        }
        noteKey();
        recomputeAnswerText(tail);
        return true;
      }
      // The partial was SERVED (a durable progress row): the whole served answer is the earlier text.
      if (!tail._liveParts && text.length >= STREAM_PREFIX_MIN && text.startsWith(String(tail.text || ''))
          && String(tail.text || '').length >= STREAM_PREFIX_MIN) {
        tail._baseText = '';
        tail._liveParts = [{ key, text, createdAtMs, ...(model ? { model } : {}) }];
        noteKey();
        recomputeAnswerText(tail);
        tail.final = true;
        return true;
      }
      return null;
    }

    function foldAnswer(turn, row) {
      const key = clean(row.stableKey);
      const text = String(row.text == null ? '' : row.text);
      // A live re-delivery of an id this store folded itself replaces that part in place
      // (streaming progress rows grow); a key the SERVER folded is a duplicate of durable text.
      for (const entry of turn.entries) {
        if (entry.kind !== 'answer' || !key || !(entry.stableKeys || []).includes(key)) continue;
        if (!entry._liveParts) return false;
        const part = entry._liveParts.find(candidate => candidate.key === key);
        if (!part || part.text === text) return false;
        part.text = text;
        recomputeAnswerText(entry);
        return true;
      }
      const tail = lastAnswer(turn);
      const createdAtMs = Number(row.createdAtMs) || Date.now();
      // A streamed partial followed by its final (different key) is ONE answer. When one text
      // is a prefix of the other (both >= 200 chars, or equal) the later row replaces the earlier
      // part instead of stacking a second copy; the longer text wins.
      if (tail && turn.entries[turn.entries.length - 1] === tail) {
        const superseded = supersedeStreamedPrefix(tail, key, text, createdAtMs, row.model);
        if (superseded !== null) return superseded;
      }
      if (tail && turn.entries[turn.entries.length - 1] === tail && !sealed(tail)) {
        if (!tail._liveParts) { tail._baseText = tail.text; tail._liveParts = []; }
        if (key) tail.stableKeys = [...(tail.stableKeys || []), key];
        tail._liveParts.push({ key, text, createdAtMs, ...(row.model ? { model: row.model } : {}) });
        recomputeAnswerText(tail);
        tail.final = true;
        if (row.model && !tail.model) tail.model = row.model;
        return true;
      }
      if (tail) tail.final = false;
      turn.entries.push({
        kind: 'answer', stableKeys: key ? [key] : [], text,
        createdAtMs: Number(row.createdAtMs) || Date.now(), final: true, hiddenReasoningCount: 0,
        ...(row.model ? { model: row.model } : {}),
        _baseText: '', _liveParts: [{ key, text, createdAtMs, ...(row.model ? { model: row.model } : {}) }],
      });
      return true;
    }

    function mergeLiveRow(row, liveOptions = {}) {
      assertMutable();
      if (!row || typeof row !== 'object') return { turnId: null, changed: false, changedTurnIds: [] };
      const kind = clean(row.kind);
      const provenance = clean(row.provenance);
      const stableKey = clean(row.stableKey);
      const isHumanPrompt = kind === 'user_prompt' && (provenance === 'human' || !provenance);
      let turnId = clean(row.turnId);
      // A row whose key a resident turn already holds belongs to THAT turn, whatever turnId the
      // live event carries (or lacks): a re-delivered durable prompt never mints a second card, and
      // an answer key of an older resident turn never folds into the latest turn.
      if (stableKey && !turns.has(turnId)) {
        const owner = turnIdForKey(stableKey);
        if (owner && !turns.get(owner)?.provisional) turnId = owner;
      }
      // A live row for an OLDER turn this window does not hold is not a bottom card.
      if (turnId && !turns.has(turnId) && !isHumanPrompt && residentDurable().length) {
        const durable = residentDurable();
        const newest = turns.get(durable[durable.length - 1].turnId);
        const at = Number(row.createdAtMs);
        // Older than the newest resident turn's start: a genuinely new turn is never older.
        if (Number.isFinite(at) && at > 0 && at < Number(newest?.startedAtMs || 0)) {
          return { turnId, changed: false, changedTurnIds: [], dropped: 'non-resident-turn' };
        }
      }
      let turn = turnId ? turns.get(turnId) : null;
      if (!turn && !turnId && !isHumanPrompt) {
        const latest = order.length ? turns.get(order[order.length - 1].turnId) : null;
        if (latest) { turn = latest; turnId = latest.turnId; }
      }
      let created = false;
      if (!turn) {
        turn = newProvisionalTurn(row);
        turnId = turn.turnId;
        created = true;
      }
      const working = created ? turn : cloneTurn(turns.get(turnId));
      if (!created) { working.provisional = turns.get(turnId).provisional; working.version = turns.get(turnId).version; }
      let mutated = false;
      const text = String(row.text == null ? '' : row.text);
      const createdAtMs = Number(row.createdAtMs) || Date.now();
      if (isHumanPrompt) {
        if (!working.prompt) {
          working.prompt = { stableKey, text, createdAtMs, provenance: 'human' };
          mutated = true;
        } else if (working.prompt.stableKey === stableKey && working.prompt.text !== text) {
          working.prompt.text = text;
          mutated = true;
        }
      } else if (kind === 'assistant_final' || kind === 'assistant_progress') {
        mutated = foldAnswer(working, row);
      } else if (kind === 'reasoning_hidden') {
        const answer = lastAnswer(working);
        if (answer) answer.hiddenReasoningCount = (answer.hiddenReasoningCount || 0) + 1;
        else working.hiddenReasoningCount = (working.hiddenReasoningCount || 0) + 1;
        mutated = true;
      } else if (kind === 'assistant_reasoning' || kind === 'assistant_context_summary'
          || kind === 'context_note' || kind === 'user_prompt') {
        const known = stableKey && working.entries.some(entry => entry.stableKey === stableKey);
        if (!known) {
          const entryKind = kind === 'user_prompt' ? 'context_note' : kind;
          working.entries.push({
            kind: entryKind, stableKey, text, createdAtMs,
            ...(entryKind === 'context_note' ? { provenance } : {}),
            ...(entryKind === 'assistant_context_summary' ? { truncated: false } : {}),
          });
          mutated = true;
        }
      }
      if (!mutated && !created) return { turnId, changed: false, changedTurnIds: [] };
      working.rowCount = (Number(working.rowCount) || 0) + 1;
      working.byteCount = (Number(working.byteCount) || 0) + byteLength(text);
      working.endedAtMs = Math.max(Number(working.endedAtMs) || 0, createdAtMs);
      const previous = turns.get(turnId);
      const stored = setTurn(working, previous || null);
      if (created) stored.provisional = true;
      else stored.provisional = previous.provisional;
      if (created) sortOrder();
      lastSuccessAt = Date.now();
      evict(liveOptions.anchorTurnId || null);
      return { turnId, changed: true, changedTurnIds: [turnId] };
    }

    function turnWindow(windowOptions = {}) {
      const limit = Math.min(maxTurns, Math.max(1, Number(windowOptions.maxTurns) || maxTurns));
      const anchorTurnId = clean(windowOptions.anchorTurnId);
      let start = Math.max(0, order.length - limit);
      if (anchorTurnId) {
        const anchorIndex = order.findIndex(item => item.turnId === anchorTurnId);
        if (anchorIndex >= 0) {
          start = Math.max(0, Math.min(anchorIndex - Math.floor(limit / 2), order.length - limit));
        }
      }
      return order.slice(start, start + limit).map(item => turns.get(item.turnId));
    }

    function oldestCursor() {
      const durable = residentDurable();
      if (!durable.length) return null;
      const first = turns.get(durable[0].turnId);
      return first.cursor || olderCursorAt.get(first.turnId) || null;
    }

    function newestCursor() {
      const durable = residentDurable();
      if (!durable.length) return null;
      const last = turns.get(durable[durable.length - 1].turnId);
      return last.cursor || newerCursorAt.get(last.turnId) || null;
    }

    function oldestOrdinal() {
      const durable = residentDurable();
      const value = durable.length ? turns.get(durable[0].turnId)?.ordinal : null;
      return Number.isInteger(value) ? value : null;
    }

    function hasOlder() {
      return olderVerdict !== false;
    }

    function hasNewer() {
      return newerVerdict === true;
    }

    // "Beginning of conversation" is true ONLY when the server said so (hasOlder:false) for the
    // resident oldest turn: never from an empty or short page.
    function atBeginning() {
      return olderVerdict === false && order.length > 0;
    }

    function turnById(turnId) {
      return turns.get(clean(turnId)) || null;
    }

    // The turn that owns a row (stableKey) or IS the turn (turnId): resume/anchor checks.
    function turnIdForKey(key) {
      const wanted = clean(key);
      if (!wanted) return null;
      if (turns.has(wanted)) return wanted;
      for (const item of order) {
        if (turnKeys(turns.get(item.turnId)).has(wanted)) return item.turnId;
      }
      return null;
    }

    // "Load full content" hydration: replace the served text of the row's entry in place.
    function hydrateEntry(stableKey, text) {
      assertMutable();
      const turnId = turnIdForKey(stableKey);
      if (!turnId) return false;
      const working = cloneTurn(turns.get(turnId));
      const previous = turns.get(turnId);
      let replaced = false;
      if (working.prompt?.stableKey === stableKey) { working.prompt.text = String(text); replaced = true; }
      for (const entry of working.entries) {
        if (entry.stableKey === stableKey || (entry.stableKeys || []).includes(stableKey)) {
          entry.text = String(text);
          replaced = true;
        }
      }
      if (replaced) {
        const stored = setTurn(working, previous);
        stored.provisional = previous.provisional;
      }
      return replaced;
    }

    // "Show N more entries": the server elided the turn's elidable entries; `entries=` returned
    // them all. They are merged back by time (both lists are in position order) and the elision
    // note is dropped.
    function expandEntries(turnId, entries) {
      assertMutable();
      const previous = turns.get(clean(turnId));
      if (!previous || !previous.elided) return false;
      const working = cloneTurn(previous);
      const incoming = (Array.isArray(entries) ? entries : []).filter(Boolean);
      const existing = working.entries;
      const merged = [];
      let i = 0;
      let j = 0;
      while (i < incoming.length || j < existing.length) {
        if (j >= existing.length
            || (i < incoming.length && Number(incoming[i].createdAtMs) <= Number(existing[j].createdAtMs))) {
          merged.push(incoming[i]);
          i += 1;
        } else {
          merged.push(existing[j]);
          j += 1;
        }
      }
      working.entries = merged;
      delete working.elided;
      working._expanded = true;
      const stored = setTurn(working, previous);
      stored.provisional = previous.provisional;
      return true;
    }

    function resetGeneration() {
      assertMutable();
      clearAll();
      generation = null;
      generationResetCount += 1;
    }

    function diagnostics() {
      return Object.freeze({
        sessionId: id,
        lifecycle,
        timeline: { identity: id, generation, freshness: 'unknown', observedAt: null },
        generation,
        residentTurnCount: order.length,
        residentRecordCount: order.length,
        provisionalCount: order.filter(item => turns.get(item.turnId)?.provisional).length,
        maxResidentTurns: maxTurns,
        evictedTurnCount,
        generationResetCount,
        turnCount,
        olderVerdict,
        newerVerdict,
        oldestOrdinal: oldestOrdinal(),
        versionSequence,
        lastSuccessAt,
      });
    }

    function dispose() {
      if (lifecycle === 'disposed') return;
      // The token moves BEFORE the containers are cleared/marked: a terminal branch keeps its
      // prepared data readable, and an in-flight candidate sees the attempt.
      mutationToken = {};
      clearAll();
      lifecycle = 'disposed';
    }

    // ---- private candidate capability: not part of the sixteen-method facade, never exported ----

    // A COMPLETE copy of this core's state: fresh Map containers and fresh order items over the same
    // (borrowed, read-only) record objects, plus the scalars as they are. No record is cloned here
    // and no caller code runs, so the copy can be mutated freely and adopted by identity on commit.
    function captureState() {
      return {
        turns: new Map(turns),
        order: order.map(item => ({ sortKey: item.sortKey, turnId: item.turnId })),
        generation,
        olderVerdict,
        newerVerdict,
        turnCount,
        lifecycle,
        versionSequence,
        provisionalSequence,
        evictedTurnCount,
        generationResetCount,
        lastSuccessAt,
        olderCursorAt: new Map(olderCursorAt),
        newerCursorAt: new Map(newerCursorAt),
      };
    }

    // Terminalize this core's writes WITHOUT clearing its containers: a committed/discarded branch
    // stays readable for whoever holds its facade, while its five guarded mutators throw.
    function retire() {
      lifecycle = 'disposed';
    }

    function isActive() {
      return lifecycle !== 'disposed';
    }

    // The candidate factory. Only the PUBLIC constructor attaches this to its facade, so a branch
    // facade never carries it and a candidate cannot be forked again from a branch.
    function createCandidate() {
      assertActive();
      const capturedToken = mutationToken;
      const branch = createTimelineCore(id, maxTurns, captureState());
      let terminal = false;

      function isCurrent() {
        return !terminal
          && lifecycle !== 'disposed'
          && mutationToken === capturedToken
          && branch.isActive();
      }

      return Object.freeze({
        store: branch.api,
        isCurrent,
        commit() {
          if (terminal) return false;
          // Copy the whole next state (and allocate the next token) BEFORE the final check: every
          // allocation happens before the first parent write, and an exception here propagates
          // unchanged, with the parent untouched and the handle still discardable.
          const prepared = branch.captureState();
          const nextToken = {};
          if (!isCurrent()) {
            branch.retire();
            terminal = true;
            return false;
          }
          // The branch stops accepting writes but keeps its prepared data (the snapshot above holds
          // its pre-retire lifecycle); the parent then adopts the copied containers and scalars and
          // mints its next token. Nothing is replayed, and no caller code, clock or DOM is touched.
          branch.retire();
          turns = prepared.turns;
          order = prepared.order;
          generation = prepared.generation;
          olderVerdict = prepared.olderVerdict;
          newerVerdict = prepared.newerVerdict;
          turnCount = prepared.turnCount;
          lifecycle = prepared.lifecycle;
          versionSequence = prepared.versionSequence;
          provisionalSequence = prepared.provisionalSequence;
          evictedTurnCount = prepared.evictedTurnCount;
          generationResetCount = prepared.generationResetCount;
          lastSuccessAt = prepared.lastSuccessAt;
          olderCursorAt = prepared.olderCursorAt;
          newerCursorAt = prepared.newerCursorAt;
          mutationToken = nextToken;
          terminal = true;
          return true;
        },
        discard() {
          if (terminal) return false;
          branch.retire();
          terminal = true;
          return true;
        },
      });
    }

    const api = {
      atBeginning,
      diagnostics,
      dispose,
      expandEntries,
      hasNewer,
      hasOlder,
      hydrateEntry,
      mergeLiveRow,
      mergeTurns,
      newestCursor,
      oldestCursor,
      oldestOrdinal,
      resetGeneration,
      turnById,
      turnIdForKey,
      turnWindow,
    };
    return { api, captureState, createCandidate, isActive, retire };
  }

  // The only public constructor: the same two-argument API as before (sessionId cleaned and
  // maxResidentTurns resolved exactly once, here), with the candidate factory attached to the NORMAL
  // facade only.
  function createConversationTimeline(sessionId, options = {}) {
    const id = clean(sessionId) || 'session';
    const maxTurns = Math.max(1, Number(options.maxResidentTurns) || MAX_RESIDENT_TURNS);
    const core = createTimelineCore(id, maxTurns);
    core.api.createCandidate = core.createCandidate;
    return core.api;
  }

  return { MAX_RESIDENT_TURNS, createConversationTimeline };
});
