'use strict';

// The delivery/dismiss seams that must live
// OUTSIDE the files at their 1,500-line cap (lib/owner-asks-decide.js, lib/api/owner-asks.js), spread
// onto an existing wiring line instead of growing them.
//
// a QUESTION card's Dismiss RETIRES the question row on this (its owning) machine. The row closes
// `withdrawn` / `close_kind='owner_dismissed'` through the store's OWN writer (`owner-questions.js`
// `ownerDismiss`, which routes through `closeRow`), so the closure is durable: the next frame drops the
// card on every client and a reload stays empty. Before a Dismiss only hid the card from the
// owner-asks outbox on the machine that answered it — the agent was never told the owner was done.
//
// The store is read LAZILY off lib/api/programs.js's own getter (its `configure()` runs later than the
// decider is built, in server/init/14.js): a boot that has not configured the programs store answers
// null, so a question dismiss stays hide-only — its previous behaviour — rather than throwing. A
// row-write fault is REPORTED through `log` and never thrown: the hide must still run, so a failed
// close is not a failed dismiss.

/**
 * The decider dep the close reads: `ownerQuestions.ownerDismiss({id})`, resolved lazily off the
 * programs store. Read per call, so a store that comes up after the decider is still reachable.
 *
 * @returns {{ownerQuestions: {ownerDismiss: (args: object) => Promise<object>|null}}}
 */
function ownerQuestionDeciderDeps() {
  return {
    ownerQuestions: {
      ownerDismiss: (args) => {
        const oq = require('../api/programs').ownerQuestions;
        return oq && typeof oq.ownerDismiss === 'function' ? oq.ownerDismiss(args) : null;
      },
    },
  };
}

/**
 * Close the question row a dismissed `question` item names. Resolves `false` (no-op) for any other
 * item kind, for an item with no `ref.questionId`, or when no store is wired.
 *
 * @param {object} args
 * @param {object} [args.item] the outbox item being dismissed
 * @param {object} [args.ownerQuestions] the store dep (`ownerDismiss({id})`)
 * @param {(message: string) => void} [args.log] the reporter
 * @returns {Promise<boolean>} true when a close was attempted (even if the store refused)
 */
async function closeDismissedQuestion({ item, ownerQuestions, log } = {}) {
  if (!item || item.kind !== 'question') return false;
  if (!ownerQuestions || typeof ownerQuestions.ownerDismiss !== 'function') return false;
  const raw = item.ref && item.ref.questionId;
  const id = typeof raw === 'string' ? raw.trim().slice(0, 200) : '';
  if (!id) return false;
  try {
    const closed = await ownerQuestions.ownerDismiss({ id });
    if (!closed || closed.ok !== true) {
      const code = closed && typeof closed.code === 'string' ? closed.code.slice(0, 80) : 'not_closed';
      log(`[owner-asks] question dismiss ${id}: ${code || 'not_closed'}`);
    }
  } catch (error) {
    // REPORT: the hide must still run — a row-write fault is not a failed dismiss.
    log(`[owner-asks] question dismiss failed for ${id}: ${(error && error.message) || error}`);
  }
  return true;
}

//
// The hub dismissal-ledger seams.
// They live HERE because lib/api/owner-asks.js and lib/owner-asks-decide.js are both at the 1,500-line
// ceiling (tools/file-size-lint.js): each capped file grows by exactly ZERO lines, calling one exported
// function on an existing line.
//

// The one ledger this process serves. Built lazily by bootDismissalLedger (the boot wiring calls it)
// and read back by the decide route and the hub filter through activeDismissalLedger — the same
// holder pattern lib/owner-asks.js already uses for the outbox and the decider.
let _ledger = null;

/** The one text coercion these seams share: an absent value is '', never 'undefined'. */
function _str(value) {
  return value === undefined || value === null ? '' : String(value);
}

/**
 * Build (once) the hub's durable dismissal ledger, beside the decision outbox. Absent
 * data dir = memory only (a bare unit test).
 */
function bootDismissalLedger(dataDir) {
  if (_ledger) return _ledger;
  const { OWNER_FILE_MODE } = require('@memda/shared/platform/secure-fs.js');
  let dir = dataDir === undefined ? null : dataDir;
  if (dir === null) {
    try {
      dir = require('../data-dir').getDataDir();
    } catch {
      /* expected: no data dir configured (a bare unit test) -> the ledger is memory-only */
      dir = null;
    }
  }
  _ledger = require('../owner-ask-dismissal-ledger').createDismissalLedger({
    now: () => Date.now(),
    log: (message) => { try { console.warn(message); } catch { /* expected: a logging fault never breaks the ledger */ } },
    dataDir: dir,
    fileMode: OWNER_FILE_MODE,
    writeFileAtomic: async (file, data, opts) => {
      await require('node:fs/promises').mkdir(require('node:path').dirname(file), { recursive: true });
      return require('@memda/shared/platform/fs-replace.js').writeFileAtomic(file, data, opts);
    },
    readFile: (file) => require('node:fs/promises').readFile(file, 'utf8'),
  });
  return _ledger;
}

/** The process's dismissal ledger, or null before boot. */
function activeDismissalLedger() {
  return _ledger;
}

/** Test seam: install a ledger (and clear it with `null`). */
function setActiveDismissalLedger(ledger) {
  _ledger = ledger || null;
  return _ledger;
}

/**
 * The REMOTE decide helper. Records a `question:` dismiss in the hub ledger
 * BEFORE any forward or queue (the durable half of), so a dismiss made while the owning machine is
 * unreachable is already in force here. The 202 answer to a DERIVED card is `derivedDecideAnswer` job
 * (the caller knows whether the card was derived); this helper only writes.
 * @returns {{recorded: boolean}}
 */
function recordRemoteQuestionDismissal({ machine, id, decision, evidenceKey, now, ownerAssert, by } = {}) {
  const askId = id === undefined || id === null ? '' : String(id);
  if (String(decision || '').toLowerCase() !== 'dismiss' || !askId.startsWith('question:')) {
    return { recorded: false };
  }
  if (_ledger) {
    _ledger.record({
      machine,
      id: askId,
      evidenceKey: evidenceKey === undefined || evidenceKey === null ? '' : String(evidenceKey),
      at: Number(now) || Date.now(),
      // (c): the SAME assert the click would forward with, carried so later enqueue can
      // deliver it without a request to mint from.
      ownerAssert,
      by,
    });
  }
  return { recorded: true };
}

/**
 * The LOCAL decide helper. Closes the question row, then records the dismissal in
 * the hub ledger and marks it delivered at once (the row is closed on THIS machine). A store fault is
 * REPORTed and never fails the dismiss (the hide still runs).
 * @returns {Promise<boolean>} true when a question close was attempted
 */
async function dismissQuestionCard({ item, ownerQuestions, log } = {}) {
  const attempted = await closeDismissedQuestion({ item, ownerQuestions, log });
  if (!attempted) return false;
  if (_ledger && item) {
    const evidenceKey = item.evidenceKey === undefined || item.evidenceKey === null ? '' : String(item.evidenceKey);
    _ledger.record({ machine: item.machine, id: item.id, evidenceKey, at: Date.now() });
    _ledger.markDelivered(item.id, evidenceKey);
  }
  return true;
}

/**
 * The answer to a DERIVED ask's decide. A question dismiss is dismissible — the
 * ledger entry was already recorded by `recordRemoteQuestionDismiss`, and the route answers 202 queued
 * (the card hides at once, delivered when the machine frames). Every other derived kind keeps the 409.
 */
function derivedDecideAnswer({ decision, id } = {}) {
  const askId = id === undefined || id === null ? '' : String(id);
  if (String(decision || '').toLowerCase() === 'dismiss' && askId.startsWith('question:')) {
    return { status: 202, payload: { ok: true, queued: true, derived: true } };
  }
  return { status: 409, payload: { error: 'derived_not_decidable', hint: 'open the session' } };
}

/**
 * mark a forwarded question dismissal delivered on a 2xx (its `{changed:false}` counts too). `at`
 * is the caller's clock (the decide route's own `now()`); absent, the ledger's injected clock is used.
 */
function markQuestionDismissDelivered({ id, status, evidenceKey, at } = {}) {
  if (!_ledger || Number(status) < 200 || Number(status) >= 300) return;
  const askId = id === undefined || id === null ? '' : String(id);
  if (!askId.startsWith('question:')) return;
  _ledger.markDelivered(askId, evidenceKey === undefined || evidenceKey === null ? '' : String(evidenceKey), at);
}

/**
 * On a LIVE frame from `machine`, retire what the frame disproves (b)
 * and RE-DELIVER what is still pending — for every undelivered ledger entry of `machine` whose id
 * the frame lists with the SAME key, ensure exactly one outbox entry exists (`enqueue` only when none is
 * pending). A stale frame is ignored entirely, and an id the frame does not list (or lists with a
 * different key) is never enqueued: absence is not delivery.
 *
 * The enqueued entry is rebuilt from what the ledger and the frame know — the frame's own `fingerprint`
 * when it carries one, and the owner-assert captured at click time, so the later delivery is authenticated exactly
 * like the transport-failure queue path is.
 *
 * @param {object} args
 * @param {object} args.hub the owner-ask hub (its `isStale` gates liveness)
 * @param {string} args.machine the machine that framed
 * @param {object} args.frame the machine's own ask frame
 * @param {object} [args.outbox] the decision outbox (`enqueue`/`pendingFor`); absent = retire only
 * @param {string} [args.bootId] the frame's bootId (defaults to `frame.bootId`)
 * @returns {{retired: number, enqueued: number}}
 */
function noteLiveFrameReconcile({ hub, machine, frame, outbox, bootId } = {}) {
  if (!_ledger || !hub || typeof hub.isStale !== 'function' || hub.isStale(machine)) return { retired: 0, enqueued: 0 };
  const asks = frame && Array.isArray(frame.asks) ? frame.asks : [];
  const { retired } = _ledger.noteLiveFrame(machine, {
    asks: asks.map((ask) => ({ id: ask && ask.id, evidenceKey: ask && ask.evidenceKey })), at: Date.now(),
  });
  if (!outbox || typeof outbox.enqueue !== 'function') return { retired, enqueued: 0 };
  const undelivered = _ledger.undeliveredFor(machine);
  if (!undelivered.length) return { retired, enqueued: 0 };
  const pending = new Set(
    (typeof outbox.pendingFor === 'function' ? outbox.pendingFor(machine) : []).map((row) => _str(row && row.id)),
  );
  let enqueued = 0;
  for (const entry of undelivered) {
    if (pending.has(entry.id)) continue; // "enqueue when none is pending"
    const listed = asks.find((ask) => _str(ask && ask.id) === entry.id);
    if (!listed || _str(listed.evidenceKey) !== entry.evidenceKey) continue; // not listed, or a new key
    try {
      outbox.enqueue({
        machine,
        id: entry.id,
        bootId: _str(bootId) || _str(frame && frame.bootId),
        body: {
          machine, id: entry.id, decision: 'dismiss',
          ...(_str(listed.fingerprint) ? { fingerprint: _str(listed.fingerprint) } : {}),
        },
        ownerAssert: _str(entry.ownerAssert),
        by: _str(entry.by),
      });
      pending.add(entry.id);
      enqueued += 1;
    } catch (error) {
      // REPORT: a reconcile fault leaves the entry in the ledger for the next live frame.
      console.error('[owner-asks] dismissal reconcile failed:', (error && error.message) || error);
    }
  }
  return { retired, enqueued };
}

module.exports = {
  ownerQuestionDeciderDeps, closeDismissedQuestion,
  bootDismissalLedger, activeDismissalLedger, setActiveDismissalLedger,
  recordRemoteQuestionDismissal, derivedDecideAnswer, markQuestionDismissDelivered,
  dismissQuestionCard, noteLiveFrameReconcile,
};
