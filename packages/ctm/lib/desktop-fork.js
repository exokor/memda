'use strict';

/*
 * desktop-fork.js — server-side orchestrator for converting a read-only Claude Desktop
 * conversation into a resumable Claude Code session (snapshot-and-fork).
 *
 * It is the meat behind POST /api/claude-desktop/convert, factored out of the HTTP handler
 * so it can be unit-tested against a real DB without a live server. It composes the two
 * lower layers:
 *   - lib/claude-desktop-sessions.materializeForkTranscript — writes a valid, resumable
 *     `.jsonl` from the conversation's cached text (Step 1), and
 *   - db.getForkForDesktopUuid / db.upsertAgentSessionIdentity — the dedup link keyed on the
 *     originating Desktop uuid (Step 2).
 *
 * Conversion is explicit and one-way: only text carries over (Desktop never recorded tool
 * calls / working dir), and continuing the fork never syncs back to Desktop. Dedup makes it
 * idempotent — the same conversation is never forked twice; a fork whose transcript was
 * deleted self-heals by re-materializing under the same fork id.
 */

const fs = require('fs');
const crypto = require('crypto');

const claudeDesktopSessions = require('./claude-desktop-sessions');
const transcriptSource = require('./transcript-source');
const { dispatchOwnerMutation } = require('./owner-mutation-disposition');

function _firstUserText(session) {
  const m = (Array.isArray(session.messages) ? session.messages : []).find((x) => x.role === 'user');
  return m ? String(m.text || '').trim().slice(0, 200) : '';
}

function _userMsgCount(session) {
  return (Array.isArray(session.messages) ? session.messages : []).filter((m) => m.role === 'user').length;
}

async function convertDesktopConversation(opts = {}) {
  const session = opts.session;
  const cwd = opts.cwd;
  const db = opts.db || require('../db-owner-client');
  if (!session || !session.uuid) throw new Error('desktop-fork: session with uuid is required');
  if (!cwd) throw new Error('desktop-fork: cwd is required');

  const desktopUuid = session.uuid;

  // Idempotency / self-heal: a conversation already linked to a fork is never re-forked. If
  // that fork's transcript is still on disk, return it untouched. If the transcript was
  // deleted, re-materialize under the SAME fork id (the link stays valid).
  const existing = db.getForkForDesktopUuid(desktopUuid);
  if (existing && existing.jsonl_path && (await transcriptSource.statTranscript(existing.jsonl_path)).exists) {
    return { forkSessionId: existing.agent_session_id, jsonlPath: existing.jsonl_path, cwd, existing: true };
  }

  const forkSessionId = (existing && existing.agent_session_id)
    || (typeof opts.forkUuidFn === 'function' ? opts.forkUuidFn() : crypto.randomUUID());

  const { jsonlPath, lineCount } = await claudeDesktopSessions.materializeForkTranscript(session, {
    forkSessionId,
    cwd,
    desktopUuid,
    version: opts.version,
    homeDir: opts.homeDir,
    claudeConfigDir: opts.claudeConfigDir,
    uuidFn: opts.lineUuidFn,
    now: opts.now,
  });

  // Record (or re-affirm) the dedup link. COALESCE on the upsert preserves any ctm_session_id
  // the importer may have attached if the JsonlWatcher raced us to the new transcript.
  dispatchOwnerMutation(db, 'upsertAgentSessionIdentity', [forkSessionId, {
    provider: 'claude',
    jsonlPath,
    projectPath: cwd,
    model: session.model || '',
    firstMessage: _firstUserText(session),
    userMsgCount: _userMsgCount(session),
    forkedFromDesktopUuid: desktopUuid,
  }], 'desktop fork identity');

  return { forkSessionId, jsonlPath, cwd, lineCount, existing: false };
}

module.exports = { convertDesktopConversation };
