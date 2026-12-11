'use strict';

// Cursor client for the Slack inbound builtin.
//
// This is a THIN client over the four owner ops brain/slack-cursor-store.js
// exposes — the store is the only writer of `slack_cursors`, and it lives on the
// owner because that is where the write handle is. The builtin itself runs in the
// scheduler worker with a read-only brain, so every transition here is a
// `deps.write(method, args)` call (loops/brain-write.brainWrite).
//
// `args` is always a positional array whose members are structured-clone safe:
// strings and plain objects only. A FUNCTION in the arguments throws
// DataCloneError across the owner IPC, so the store's `now` argument is never
// passed from here — the owner defaults it to Date.now.

function createCursors({ read, write }) {
  if (typeof read !== 'function' || typeof write !== 'function') {
    throw new Error('createCursors requires read and write seams');
  }
  return {
    /** The row, or null when this (team, channel, lane) has never been walked. */
    get(teamId, channelId, lane) {
      return read('getSlackCursor', [teamId, channelId, lane]);
    },
    /** Open (or resume) a walk and return the row the caller must walk within. */
    begin(teamId, channelId, lane, { windowLatestTs, initialWatermarkTs } = {}) {
      return write('beginSlackCursorWalk', [teamId, channelId, lane, { windowLatestTs, initialWatermarkTs }]);
    },
    /** Persist the cursor Slack returned for the page just processed. */
    savePage(teamId, channelId, lane, { inProgressCursor = null } = {}) {
      return write('saveSlackCursorPage', [teamId, channelId, lane, { inProgressCursor }]);
    },
    /** Close the walk: watermark advances to the frozen window. */
    commit(teamId, channelId, lane) {
      return write('commitSlackCursorWalk', [teamId, channelId, lane]);
    },
  };
}

module.exports = { createCursors };
