'use strict';

// The ask world the two session-ask unit files build: ONE in-memory program store plus the injected
// platform facts lib/program/session-asks.js reads, and the two helpers that drive its lifecycle.
//
// WHY IT IS SHARED. tests/session-asks.test.js carried this fixture inline and hit the 1500-line file
// cap, so its read-surface block moved to tests/session-ask-delivery.test.js with a COPY of the
// fixture (the mechanical splitter refuses that file: `tools/split-file.js plan` reports
// `load-effect test.after`). Two copies of a fixture drift; this is the one definition both files
// require. The move is VERBATIM — every comment, key and default is the code that was inline in
// tests/session-asks.test.js, so no test's behaviour changes.
//
// `OPEN_DBS` is shared the same way: it is the list a file closes in `test.after`, and
// the sites in tests/session-asks.test.js that build their own `Database` handle push into it too.

const Database = require('better-sqlite3');

const { createProgramStore } = require('../../lib/storage/program-store');

const T0 = 1_700_000_000_000;

// Every in-memory handle the files opened — closed once per file, in `test.after`.
const OPEN_DBS = [];

/**
 * A store and an injected platform: `sessions` maps an id to its facts, `clock` is the only clock the
 * core ever reads, and `idleSince` is the status ledger's verdict — a session id mapped to the instant
 * its last turn ENDED (the sweep reads exactly this, and `null`/absent means "not idle"; a world
 * with no verdict at all therefore never settles an ask `unanswered`).
 */
function world({ sessions = {}, idleSince = {}, now = T0 } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const facts = { 'sess-a': {}, 'sess-b': {}, 'sess-c': {}, ...sessions };
  const idleSinceMap = new Map(Object.entries(idleSince));
  const clock = { ms: now, slept: 0 };
  const deps = {
    mutate: store.mutate,
    db,
    now: () => clock.ms,
    sleep: async (ms) => { clock.ms += ms; clock.slept += ms; },
    sessionExists: (id) => Object.prototype.hasOwnProperty.call(facts, String(id)),
    sessionTitle: (id) => (facts[String(id)] && facts[String(id)].title) || `${id}-title`,
    sessionsByTitle: (title) => Object.entries(facts)
      .filter(([, entry]) => entry && entry.title === title)
      .map(([id, entry]) => ({ ctmSessionId: id, title: entry.title })),
    sessionIsRemote: (id) => Boolean(facts[String(id)] && facts[String(id)].remote),
    // The mirror catalog's machine id for a target this machine only
    // mirrors (lib/api/session-asks.js#askDeps wires lib/remote-machine-catalog.js). Supplied so the
    // RETAINED refusal below is exercised end to end: a mirror-remote target with NO transport wired
    // is `ask_target_remote` — the one case that keeps that code for it.
    remoteMachineOf: (id) => (facts[String(id)] && facts[String(id)].remote ? 'inst-far-1' : ''),
    sessionIsWorker: (id) => Boolean(facts[String(id)] && facts[String(id)].worker),
    idleSince: (id) => {
      const value = idleSinceMap.get(String(id));
      return value === undefined || value === null ? null : Number(value);
    },
  };
  const events = () => db.prepare('SELECT * FROM program_events ORDER BY id ASC').all()
    .map((row) => ({ ...row, payload: JSON.parse(row.payload_json) }));
  const asks = () => db.prepare('SELECT * FROM session_asks ORDER BY rowid ASC').all();
  return { db, store, deps, clock, events, asks, facts, idleSinceMap };
}

/** What the drain does to a delivered ask (lib/program/events.js#markAsksDelivered). */
function deliver(store, askId, eventId, atMs) {
  return store.mutate('sessionAskMarkDelivered', { id: askId, deliveredAtMs: atMs, askEventId: eventId });
}

/**
 * The ORIGIN's SHADOW row — this machine's fallback copy of an ask whose target runs on
 * another machine, so `to_machine_instance_id` is set while `from_machine_instance_id` is NULL (the
 * asker is LOCAL here). It is the row `createRemoteAsk` writes over the wire, written with the same
 * store op, so the sweep's shadow branch is driven without a transport.
 */
function shadowAsk(w, { id = 'ask_shadow_1', asker = 'sess-a', to = 'sess-far', expiresInMs = 60_000 } = {}) {
  return w.store.mutate('sessionAskCreate', {
    id,
    fromCtmSessionId: asker,
    toCtmSessionId: to,
    question: 'is the gate green?',
    createdAtMs: w.clock.ms,
    expiresAtMs: w.clock.ms + expiresInMs,
    toMachineInstanceId: 'inst-far-1',
  });
}

module.exports = { T0, OPEN_DBS, world, deliver, shadowAsk };
