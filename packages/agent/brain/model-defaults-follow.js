'use strict';

// The stored "Coding follows Chat" relation, and the one mechanism that keeps a
// follower in step with its leader.
//
// THE RELATION. `model_defaults.follows_task` (migration 118, brain/model-defaults-choice-schema.js)
// names the task a row COPIES. The allowed pairs are FOLLOWABLE — { coding: 'chat' } and
// { judge: 'background' }: coding is the editing role and defaults to the chat model
// (Continue/Aider prior art), and the judge scores generated text and so defaults to
// the background role's model — the owner moves it off `background` to grade with a different model.
// Every other relation is refused (`follow_not_allowed`); background itself has no leader.
//
// THE MECHANISM. The copy is denormalized on purpose: an earlier change removed the
// read-time coding→chat fallback because the pool replicates per-key VALUES, not references, so a
// reference-only coding register would carry no model on a peer box. One leader write fans
// out, in the SAME transaction as the write itself — `copyToFollowers` is called by
// http/model-task-default-route.js inside the transaction it opens around the store write, so a
// failed fan-out rolls the leader write back too.
//
// WHY NOT A TRIGGER. Copying needs the store's own write door (the identity→registry resolution a
// legacy pinned row relies on) and the write-guard test keeps every model_defaults write in the
// brain module — an in-transaction application write gives the same atomicity without a second
// writer.
//
// A copy NEVER changes `follows_task` (the other half): only an explicit pick or clear on the
// follower itself clears the marker, and only `startFollowing` sets it.

// The complete relation table. Frozen — a caller may spread it into a 400 body, never mutate it.
// Adds judge -> background; copyToFollowers' generic loop covers both leaders unchanged (it
// selects rows whose follows_task equals the leader being written, then copies the leader's columns).
const FOLLOWABLE = Object.freeze({ coding: 'chat', judge: 'background' });

function _leaderColumns(db, leaderTask) {
  return db.prepare('SELECT model_registry_id, identity_id, route_mode FROM model_defaults WHERE task_type = ?').get(leaderTask) || null;
}

/** Copy the leader's (model_registry_id, identity_id, route_mode) into every row following it.
 *  Caller owns the transaction. Returns { updated: string[] } — the task_types written, in the
 *  order the store listed them. A blank/missing leader row copies NULLs (and the column default
 *  'pinned'), which is exactly the "blank until the leader is set".
 *
 *  A follower whose row is MISSING has never been set, so it defaults to following its leader —
 *  this write creates it first, before the copy below. The same rule migration 118 statement 1
 *  (brain/model-defaults-choice-schema.js) applies to the back-fill and brain/setup-role-defaults.js
 *  applies to the setup seed; the difference is only WHEN it runs, so the write door must apply it
 *  too or a brain that had no chat row at migration time (the fresh-install guard: no chat row means
 *  no coding row) would stay followerless until the user re-picked. INSERT OR IGNORE — the
 *  same shape `startFollowing` uses below — never touches an existing row, which is what keeps an
 *  explicit pick or clear (and an existing follower) safe. Only FOLLOWABLE pairs whose leader is
 *  `leaderTask` are created, so background never gets a row from this. */
function copyToFollowers(db, leaderTask) {
  const insert = db.prepare(
    "INSERT OR IGNORE INTO model_defaults (task_type, model_registry_id, strategy, quorum_size, updated_at, follows_task) VALUES (?, NULL, 'single', 1, datetime('now'), ?)"
  );
  for (const [task, leader] of Object.entries(FOLLOWABLE)) {
    if (leader === leaderTask) insert.run(task, leader);
  }
  const leader = _leaderColumns(db, leaderTask);
  const followers = db.prepare('SELECT task_type FROM model_defaults WHERE follows_task = ?').all(leaderTask)
    .map((row) => row.task_type);
  if (!followers.length) return { updated: [] };
  const write = db.prepare(
    "UPDATE model_defaults SET model_registry_id = ?, identity_id = ?, route_mode = ?, updated_at = datetime('now') WHERE task_type = ?"
  );
  for (const task of followers) {
    write.run(
      leader && leader.model_registry_id != null ? leader.model_registry_id : null,
      leader && leader.identity_id != null ? leader.identity_id : null,
      leader && leader.route_mode ? leader.route_mode : 'pinned',
      task,
    );
  }
  return { updated: followers };
}

/** Mark `task` as following `leader` and copy the leader's current choice, in the caller's
 *  transaction. Throws an Error with `code === 'follow_not_allowed'` unless FOLLOWABLE[task] is
 *  exactly `leader` — the route turns that into 400 { error:'follow_not_allowed', followable }. */
function startFollowing(db, task, leader) {
  const allowed = Object.prototype.hasOwnProperty.call(FOLLOWABLE, task) ? FOLLOWABLE[task] : undefined;
  if (allowed !== leader) {
    const err = new Error(`follow_not_allowed: ${task} may not follow ${leader}`);
    err.code = 'follow_not_allowed';
    throw err;
  }
  // A row the task does not have yet is created blank and marked; the fan-out below then copies the
  // leader's columns into it (the "if chat is blank, coding becomes blank with the marker set").
  db.prepare(
    "INSERT OR IGNORE INTO model_defaults (task_type, model_registry_id, strategy, quorum_size, updated_at, follows_task) VALUES (?, NULL, 'single', 1, datetime('now'), ?)"
  ).run(task, leader);
  db.prepare("UPDATE model_defaults SET follows_task = ?, updated_at = datetime('now') WHERE task_type = ?").run(leader, task);
  copyToFollowers(db, leader);
  return { task, leader };
}

/** Clear the marker. Called for an explicit pick or a clear on a follower, in the same
 *  transaction; the follower keeps the value it was just written with. Returns void. */
function stopFollowing(db, task) {
  db.prepare("UPDATE model_defaults SET follows_task = NULL, updated_at = datetime('now') WHERE task_type = ?").run(task);
}

module.exports = { FOLLOWABLE, copyToFollowers, startFollowing, stopFollowing };
