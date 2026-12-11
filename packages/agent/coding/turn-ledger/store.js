'use strict';

const {
  TurnLedgerInvariantError,
  createInitialTurnSnapshot,
  createTurnEvent,
  payloadHash,
  reduceTurnEvent,
} = require('./reducer');
const { ensureTurnLedgerSchema } = require('./schema');

function parseJson(value, fallback = null) {
  try { return JSON.parse(value); } catch { return fallback; }
}

function eventFromRow(row) {
  if (!row) return null;
  return createTurnEvent({
    schemaVersion: row.schema_version,
    eventId: row.event_id,
    sessionId: row.session_id,
    turnId: row.turn_id,
    seq: row.seq,
    type: row.event_type,
    occurredAt: row.occurred_at,
    causationId: row.causation_id,
    correlationId: row.correlation_id,
    payload: parseJson(row.payload_json, {}),
    payloadHash: row.payload_hash,
  });
}

function snapshotFromRow(row) {
  return row ? parseJson(row.snapshot_json, null) : null;
}

function createTurnLedgerStore({
  db,
  now = () => new Date().toISOString(),
  idFactory,
  publish = null,
  destinations = ['transport'],
} = {}) {
  if (!db?.prepare || !db?.transaction) throw new TypeError('turn ledger requires a SQLite database handle');
  if (typeof idFactory !== 'function') throw new TypeError('turn ledger requires idFactory');
  ensureTurnLedgerSchema(db);

  const getEventByIdStmt = db.prepare('SELECT * FROM turn_events WHERE event_id = ?');
  const getSnapshotStmt = db.prepare('SELECT * FROM turn_snapshots WHERE session_id = ? AND turn_id = ?');
  const insertEventStmt = db.prepare(`
    INSERT INTO turn_events
      (session_id, turn_id, seq, event_id, event_type, occurred_at, causation_id,
       correlation_id, payload_json, payload_hash, schema_version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const upsertSnapshotStmt = db.prepare(`
    INSERT INTO turn_snapshots
      (session_id, turn_id, last_seq, state, terminal_status, answer_message_id,
       snapshot_json, snapshot_hash, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id, turn_id) DO UPDATE SET
      last_seq = excluded.last_seq,
      state = excluded.state,
      terminal_status = excluded.terminal_status,
      answer_message_id = excluded.answer_message_id,
      snapshot_json = excluded.snapshot_json,
      snapshot_hash = excluded.snapshot_hash,
      updated_at = excluded.updated_at
  `);
  const insertOutboxStmt = db.prepare(`
    INSERT OR IGNORE INTO turn_event_outbox
      (event_id, destination, delivered_at, attempts, last_error, created_at, updated_at)
    VALUES (?, ?, NULL, 0, NULL, ?, ?)
  `);
  const markDeliveredStmt = db.prepare(`
    UPDATE turn_event_outbox
       SET delivered_at = ?, updated_at = ?, last_error = NULL
     WHERE event_id = ? AND destination = ?
  `);
  const markFailedStmt = db.prepare(`
    UPDATE turn_event_outbox
       SET attempts = attempts + 1, last_error = ?, updated_at = ?
     WHERE event_id = ? AND destination = ?
  `);
  const acknowledgeThroughStmt = db.prepare(`
    UPDATE turn_event_outbox
       SET delivered_at = ?, updated_at = ?, last_error = NULL
     WHERE destination = ? AND delivered_at IS NULL
       AND event_id IN (
         SELECT event_id FROM turn_events
          WHERE session_id = ? AND turn_id = ? AND seq <= ?
       )
  `);

  function getSnapshot(sessionId, turnId) {
    return snapshotFromRow(getSnapshotStmt.get(String(sessionId || ''), String(turnId || '')));
  }

  const appendTransaction = db.transaction((input) => {
    const sessionId = String(input.sessionId || '');
    const turnId = String(input.turnId || '');
    const eventId = String(input.eventId || idFactory());
    const existing = getEventByIdStmt.get(eventId);
    if (existing) {
      const same = existing.session_id === sessionId
        && existing.turn_id === turnId
        && existing.event_type === String(input.type || '')
        && existing.payload_hash === payloadHash(input.payload || {});
      if (!same) {
        throw new TurnLedgerInvariantError('TURN_EVENT_ID_CONFLICT', `event id ${eventId} was reused with different content`);
      }
      return {
        event: eventFromRow(existing),
        snapshot: getSnapshot(sessionId, turnId),
        duplicate: true,
      };
    }

    const current = getSnapshot(sessionId, turnId)
      || createInitialTurnSnapshot({ sessionId, turnId });
    const event = createTurnEvent({
      ...input,
      eventId,
      sessionId,
      turnId,
      seq: input.seq == null ? current.lastSeq + 1 : input.seq,
      occurredAt: input.occurredAt || now(),
    });
    const snapshot = reduceTurnEvent(current, event);
    const timestamp = now();
    const snapshotJson = JSON.stringify(snapshot);

    insertEventStmt.run(
      event.sessionId,
      event.turnId,
      event.seq,
      event.eventId,
      event.type,
      event.occurredAt,
      event.causationId,
      event.correlationId,
      JSON.stringify(event.payload),
      event.payloadHash,
      event.schemaVersion,
    );
    upsertSnapshotStmt.run(
      event.sessionId,
      event.turnId,
      snapshot.lastSeq,
      snapshot.state,
      snapshot.terminal?.status || null,
      snapshot.terminal?.answerMessageId || null,
      snapshotJson,
      payloadHash(snapshot),
      timestamp,
    );
    for (const destination of destinations) insertOutboxStmt.run(event.eventId, destination, timestamp, timestamp);
    return { event, snapshot, duplicate: false };
  });

  async function appendEvent(input = {}) {
    const persisted = appendTransaction.immediate(input);
    if (persisted.duplicate) return { ...persisted, delivery: { ok: true, duplicate: true } };
    if (typeof publish !== 'function') {
      return { ...persisted, delivery: { ok: false, skipped: true } };
    }

    const failures = [];
    for (const destination of destinations) {
      try {
        await publish(persisted.event, destination);
        const timestamp = now();
        markDeliveredStmt.run(timestamp, timestamp, persisted.event.eventId, destination);
      } catch (error) {
        const message = error?.message || String(error);
        markFailedStmt.run(message, now(), persisted.event.eventId, destination);
        failures.push({ destination, error: message });
      }
    }
    return {
      ...persisted,
      delivery: failures.length ? { ok: false, failures } : { ok: true },
    };
  }

  function listEvents(sessionId, turnId, { afterSeq = 0, limit = 100 } = {}) {
    const boundedLimit = Math.min(Math.max(Number(limit) || 100, 1), 1000);
    const rows = db.prepare(`
      SELECT * FROM turn_events
       WHERE session_id = ? AND turn_id = ? AND seq > ?
       ORDER BY seq ASC
       LIMIT ?
    `).all(String(sessionId || ''), String(turnId || ''), Math.max(0, Number(afterSeq) || 0), boundedLimit + 1);
    const hasMore = rows.length > boundedLimit;
    const events = rows.slice(0, boundedLimit).map(eventFromRow);
    return {
      events,
      hasMore,
      nextSeq: events.length ? events[events.length - 1].seq : Math.max(0, Number(afterSeq) || 0),
    };
  }

  function listPendingOutbox({ limit = 100 } = {}) {
    const boundedLimit = Math.min(Math.max(Number(limit) || 100, 1), 1000);
    return db.prepare(`
      SELECT * FROM turn_event_outbox
       WHERE delivered_at IS NULL
       ORDER BY created_at ASC, event_id ASC, destination ASC
       LIMIT ?
    `).all(boundedLimit);
  }

  function markOutboxDelivered(eventId, destination = 'transport') {
    const timestamp = now();
    return markDeliveredStmt.run(timestamp, timestamp, eventId, destination).changes > 0;
  }

  function recordOutboxFailure(eventId, destination, error) {
    return markFailedStmt.run(error?.message || String(error), now(), eventId, destination).changes > 0;
  }

  function acknowledgeOutboxThrough(sessionId, turnId, seq, destination = 'transport') {
    const timestamp = now();
    return acknowledgeThroughStmt.run(
      timestamp, timestamp, destination, String(sessionId || ''), String(turnId || ''), Math.max(0, Number(seq) || 0),
    ).changes;
  }

  return {
    appendEvent,
    acknowledgeOutboxThrough,
    getSnapshot,
    listEvents,
    listPendingOutbox,
    markOutboxDelivered,
    recordOutboxFailure,
  };
}

module.exports = { createTurnLedgerStore, eventFromRow, snapshotFromRow };
