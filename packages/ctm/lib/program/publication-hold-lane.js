'use strict';

// The
// LANE-CREATE half of the program publication hold, moved out of lib/program/lane-create.js — a file
// main keeps at its file-size cap, whose `createLane` sits at its own-line budget, so the branch's
// additions had to live in a sibling module rather than inline.
//
// Two facts ride with a lane's birth:
//   * the hold the lane is BORN under is mirrored into its lane MARKER (`lib/program/lane-marker.js`),
//     so the CLI-side guard (lib/landing/publication-hold-cli.js) can refuse a held submit without
//     asking CTM; and
//   * the landing-root hold LEDGER is seeded beside the marker, so a program-stamped job
//     (batch/forward) the runner holds has a "known here" fact from the lane's birth.
//
// `prepareLaneWorkspaceWithHold` is the ONE call `createLane` makes in place of
// `lane-workspace.js#prepareLaneWorkspace`: it reads the hold ONCE from the lane's own `db` (the one
// frame that owns it), hands it to the workspace step (whose marker write mirrors it) and seeds the
// ledger afterwards. Every other field is the workspace step's own, passed through verbatim — the
// order (read → prepare/marker → ledger seed) is exactly what the pre-split createLane did.

const { readPublicationHold } = require('./publication-hold');
const { resolveLandingRoot, writeHoldEntry } = require('../landing/publication-hold-ledger');
const { prepareLaneWorkspace } = require('./lane-workspace');

/**
 * The hold a lane is BORN under, or `null`. `readPublicationHold` never throws (a database without
 * the column is "not held"), so this cannot fail lane creation. Only a REAL hold is handed on — a
 * released/absent one is `null`, and `writeLaneMarker` then omits the key, so a lane born outside a
 * hold gets a byte-identical marker to what a pre-change lane wrote.
 */
function lanePublicationHold(db, programId) {
  const current = readPublicationHold(db, programId);
  return current && current.held === true ? current : null;
}

/**
 * Seed `root`'s ledger entry for `programId` with the hold the lane is BORN under — so a
 * lane born under no hold still records "known here, not held", a POSITIVE fact the runner does not fail
 * closed on (no entry is `publication_hold_unverified` for a program-stamped job). Async fs only
 * (CTM's event loop) and REPORTED, never thrown: the lane's marker is the belt, this ledger is the
 * queue's. A folder workspace has no landing root and is skipped.
 */
async function seedLaneHoldLedger({ cwd, workspace, programId, publicationHold }) {
  if (!workspace || workspace.kind !== 'git' || !cwd || !programId) return;
  let root = null;
  try {
    root = await resolveLandingRoot(cwd);
  } catch {
    /* REPORT: an unresolvable root is simply a lane with no ledger seed — lane creation is unaffected */
    return;
  }
  if (!root) return;
  try {
    await writeHoldEntry(root, programId, {
      held: publicationHold && publicationHold.held === true,
      at: publicationHold && publicationHold.at ? publicationHold.at : null,
      reason: publicationHold && publicationHold.reason ? publicationHold.reason : '',
      by: 'lane_create',
    });
  } catch (error) {
    // REPORT: the runner's copy of the hold could not be seeded; the marker still guards the CLI side.
    console.error('[program-lane-create] could not seed the landing-root publication-hold ledger:', (error && error.message) || error);
  }
}

/**
 * `lib/program/lane-workspace.js#prepareLaneWorkspace` with this lane's publication hold:
 * read the hold from this lane's own `db`, prepare the workspace (the marker mirrors the
 * hold), then seed the landing-root ledger. `db` is consumed here and never handed on; every other
 * field of `request` reaches the workspace step unchanged.
 *
 * @param {{db:object}} request the createLane frame (its `db`) plus the workspace step's own request
 * @returns {Promise<{cwd:string, workspace:object}>} exactly what `prepareLaneWorkspace` returns
 */
async function prepareLaneWorkspaceWithHold({ db, ...request } = {}) {
  const publicationHold = lanePublicationHold(db, request.programId);
  const prepared = await prepareLaneWorkspace({ ...request, publicationHold });
  await seedLaneHoldLedger({ cwd: prepared.cwd, workspace: prepared.workspace, programId: request.programId, publicationHold });
  return prepared;
}

module.exports = { lanePublicationHold, seedLaneHoldLedger, prepareLaneWorkspaceWithHold };
