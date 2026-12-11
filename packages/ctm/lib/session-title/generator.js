'use strict';

// The ONE
// generator. One pass titles a session after its first human prompt, re-titles a CTM AI title at
// log-spaced checkpoints, calls Memda's background LLM with NO model id (the owner's stored
// task pick decides, and no last-ditch hop), and fails per session with backoff.
// A failure never writes text into a title; display falls back to the fallback chain in lib/session-title/policy.js.
//
// Deps-light BY DESIGN: this module requires only lib/session-title/policy.js and the shared
// provenance classifier, so server/boot.js, lib/api/session-messages and (for the candidate
// predicate) the read-pool worker can all require it without pulling the server graph in.
//
// HARNESS NOTE: the prompt's first line keeps the `/^Generate short, descriptive titles/`
// spelling of S.CTM_PROMPT_PATTERNS[0] (server/init/06.js) — that is what stops a
// title-generation session from ever titling itself. It deliberately does NOT carry the retired
// length parenthetical the two old copies shared, so a grep for that exact retired phrasing is empty.

const { AI_TITLE_MAX_CHARS, isUuidLike } = require('./policy');
const { classifyUserProvenance } = require('@memda/shared/conversation-provenance');

// The ONE prompt constant. Provider-neutral, 3-6 words, ≤50 chars asked (60 enforced
// by the parser), no prefix verbs, the prompt's own language, JSON out, and the drift/keep form.
const TITLE_PROMPT = `Generate short, descriptive titles for the coding-agent sessions below.
For each session, write a title of 3-6 words (at most 50 characters) that says what the work is about. Use the language the user wrote in.
No quotes, no trailing punctuation, and no leading verbs like "Resume", "Continue" or "Fix:".
A "drift" session already has a title. Judge that title against the session's RECENT prompts: answer
{"id", "keep": true} only if the current title still describes that recent work, otherwise give a new
title for what the work is now (not what it started as).
Return ONLY a JSON array: [{"id": "...", "title": "..."} | {"id": "...", "keep": true}].`;

const AI_TITLE_ATTEMPTS_MAX = 3;                 // After this, title_status='failed'
const AI_TITLE_BACKOFF_BASE_MS = 5 * 60 * 1000;  // next_at = now + 5 min · 2^attempts
const AI_TITLE_PROMPT_TEXT_MAX = 300;            // per prompt line handed to the LLM
// The two systemic classes pause the WHOLE job instead of burning attempts on every row.
const TITLE_PAUSE_MS = Object.freeze({
  rate_limited: 10 * 60 * 1000,
  auth_error: 60 * 60 * 1000,
  model_unavailable: 60 * 60 * 1000,
});

/**
 * An AI title is generated only from a first message
 * packages/shared/conversation-provenance.js rates `human`. The harness/provider envelopes that also
 * persist as role="user" — the local-command caveat, task notifications, the AGENTS.md
 * instruction header, a compaction summary, and the rest of the classifier's ENVELOPES table —
 * are skipped instead, so the name falls back to the agent title or the default label. The
 * marker text is NOT restated here: the tripwire in bin/conversation-provenance-lint.js flags
 * any file outside the classifier that inlines it, and this comment used to trip it (the same
 * comment was exempt only because it lived in server/boot.js). One predicate, every caller
 * (moved here unchanged from server/boot.js).
 * @param {string} provider
 * @param {string} firstMessage
 * @returns {boolean}
 */
function isHumanPromptCandidate(provider, firstMessage) {
  const text = String(firstMessage || '');
  if (!text) return false;
  // The classifier's only provider-dependent rule is openai-only, and agent_sessions.provider
  // is durably 'claude' | 'openai' (transcript-store maps codex -> openai) — same normalization
  // as lib/migrations/v25-conversation-provenance.js.
  const normalized = String(provider || '').toLowerCase() === 'openai' ? 'openai' : 'claude';
  return classifyUserProvenance({ provider: normalized, text }).provenance === 'human';
}

/**
 * Boilerplate stripping for the title prompt itself — this is cleaning text, not classifying a row
 * (eligibility is isHumanPromptCandidate's verdict). Only the compaction-continuation line was
 * dropped against the classifier: an eligible row can never start with it. The resume forms below
 * are not in the classifier's envelope table, and a `[Request interrupted …]` prefix only matches
 * the classifier when the whole message is the marker, so they still need stripping here. Moved
 * here unchanged from server/boot.js.
 * @param {string} msg
 * @returns {string}
 */
function cleanFirstMessage(msg) {
  if (!msg) return '';
  return msg
    .replace(/^Continue the conversation[^\n]*\n*/i, '')
    .replace(/^Resume:?\s*/i, '')
    .replace(/^Summary:?\s*\n?/i, '')
    .replace(/^The summary below covers[^\n]*\n*/i, '')
    .replace(/^\[(?:Request interrupted|Tool use|Error|Retrying)[^\]]*\]\s*/g, '')
    .trim();
}

/**
 * The reason word for a failed model call, used only when the caller did not supply
 * deps.titleGenerationFailureInfo (server/parts/25-broadcast-analysis.js) — that function is the
 * server-side classifier and its patterns are mirrored here verbatim so a caller without it still
 * classifies the same way.
 * @param {Error|string} err
 * @returns {'rate_limited'|'auth_error'|'timeout'|'model_unavailable'|'provider_error'}
 */
function classifyTitleFailure(err) {
  const message = err && err.message ? String(err.message) : String(err || '');
  if (/(\b429\b|rate.?limit|too many requests|quota)/i.test(message)) return 'rate_limited';
  if (/api key|auth|unauthorized|forbidden|401|403/i.test(message)) return 'auth_error';
  if (/(abort|aborted|timeout|timed out|ETIMEDOUT|ECONNRESET)/i.test(message)) return 'timeout';
  if (/(model|not found|invalid).*(not found|invalid|unsupported)|model_not_found|invalid_model/i.test(message)) {
    return 'model_unavailable';
  }
  return 'provider_error';
}

/** The reply text, whichever shape the injected LLM seam returns (a string, or `{text}`). */
function _replyText(result) {
  if (typeof result === 'string') return result;
  if (result && typeof result.text === 'string') return result.text;
  return '';
}

/** `value` trimmed to `max` characters (never longer, never padded). */
function _clip(value, max) {
  const text = String(value == null ? '' : value);
  return text.length > max ? text.slice(0, max) : text;
}

/**
 * The JSON array inside a reply that may be fenced or prefaced ("Here you go:\n[{...}]").
 * @returns {Array|null} null when no well-formed array can be recovered.
 */
function _extractJsonArray(text) {
  const raw = String(text || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const attempts = [raw];
  const start = raw.indexOf('[');
  const end = raw.lastIndexOf(']');
  if (start >= 0 && end > start) attempts.push(raw.slice(start, end + 1));
  for (const candidate of attempts) {
    try {
      const parsed = JSON.parse(candidate);
      if (Array.isArray(parsed)) return parsed;
    } catch { /* expected: try the next extraction; a total miss is reported as invalid */ }
  }
  return null;
}

/**
 * The parser, strict on the answer and lenient on ids it does not know. `{id, keep:true}` is a
 * keep; a title is accepted only when it is non-empty, ≤ AI_TITLE_MAX_CHARS and not uuid-like.
 * @param {string} text the model reply
 * @param {Array<object>} rows the candidate rows (the id universe)
 * @returns {{ok:boolean, entries:Map<string,{keep:boolean,title:string}>}}
 */
function parseTitleResponse(text, rows) {
  const known = new Set((Array.isArray(rows) ? rows : []).map((row) => String(row && row.id || '')));
  const parsed = _extractJsonArray(text);
  if (!parsed) return { ok: false, entries: new Map() };
  const entries = new Map();
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id == null ? '' : item.id);
    if (!known.has(id)) continue;                       // unknown ids are ignored, not failures
    if (item.keep === true) { entries.set(id, { keep: true, title: '' }); continue; }
    const title = typeof item.title === 'string' ? item.title.trim() : '';
    if (!title || title.length > AI_TITLE_MAX_CHARS || isUuidLike(title)) continue; // invalid answer
    entries.set(id, { keep: false, title });
  }
  return { ok: true, entries };
}

/** One candidate row in the canonical shape, tolerating the read-pool row's snake_case spelling. */
function _normalizeRow(row) {
  const r = row && typeof row === 'object' ? row : {};
  const recent = Array.isArray(r.recentPrompts) ? r.recentPrompts : (Array.isArray(r.recent_prompts) ? r.recent_prompts : []);
  return {
    id: String(r.id || r.session_id || ''),
    kind: r.kind === 'drift' ? 'drift' : 'first',
    provider: r.provider !== undefined ? r.provider : r.provider_name,
    currentTitle: String(r.currentTitle || r.current_title || ''),
    firstPrompt: String(r.firstPrompt || r.first_message || ''),
    recentPrompts: recent.slice(0, 3).map((p) => String(p == null ? '' : p)),
    userMsgCount: Number(r.userMsgCount != null ? r.userMsgCount : r.user_msg_count) || 0,
    titleAiAttempts: Number(r.titleAiAttempts != null ? r.titleAiAttempts : r.title_ai_attempts) || 0,
  };
}

/** The prompt block for one candidate: id, kind, cleaned first prompt, ≤3 recent prompts, title. */
function _renderRow(row, index) {
  const isDrift = row.kind === 'drift';
  const lines = [`${index + 1}. [${row.id}] ${isDrift ? 'drift' : 'new'}`];
  const recent = row.recentPrompts
    .filter(Boolean)
    .map((p) => _clip(cleanFirstMessage(p), AI_TITLE_PROMPT_TEXT_MAX));
  if (isDrift) {
    // A drift row is judged on its CURRENT title vs its RECENT prompts, so the title
    // leads and the recent prompts follow. The first prompt is deliberately NOT shown for a drift row:
    // it is the topic the existing title already describes, and leading with it anchors the model to
    // the old subject instead of letting the recent prompts decide. The first prompt still leads a
    // 'first' row, where there is no title.
    if (row.currentTitle) lines.push(`   current title: ${row.currentTitle}`);
    if (recent.length) lines.push(`   recent prompts: ${recent.join(' | ')}`);
    else lines.push(`   first prompt: ${_clip(cleanFirstMessage(row.firstPrompt), AI_TITLE_PROMPT_TEXT_MAX)}`);
  } else {
    lines.push(`   first prompt: ${_clip(cleanFirstMessage(row.firstPrompt), AI_TITLE_PROMPT_TEXT_MAX)}`);
    if (recent.length) lines.push(`   recent prompts: ${recent.join(' | ')}`);
  }
  return lines.join('\n');
}

/** The delay for the attempt AFTER this failure: 5 min · 2^attempts. */
function _backoffMs(attempts) {
  return AI_TITLE_BACKOFF_BASE_MS * Math.pow(2, attempts);
}

/** The pass's `now`, from a `deps.now` function, a numeric `deps.now`, or the clock. */
function _nowMs(deps) {
  const raw = typeof deps.now === 'function' ? deps.now() : deps.now;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : Date.now();
}

/** The no-op result shape, with the additive `applied` / `refused` counters. */
function _result(extra) {
  return Object.assign({ generated: 0, regenerated: 0, kept: 0, failed: 0, refused: 0, applied: [] }, extra);
}

/**
 * One pass.
 * @param {{readPool:Function, dbOwner:object, callBackgroundLlm:Function, isCtmInternalSession?:Function,
 *   titleGenerationFailureInfo?:Function, log?:object, now?:number|Function}} deps
 * @param {{limit?:number, sessionIds?:string[]|null}} [options]
 * @returns {Promise<{generated:number, regenerated:number, kept:number, failed:number,
 *   refused:number, applied:Array<{id:string,title:string}>, paused?:string}>}
 *   `generated`/`regenerated` count titles the rank gate APPLIED; `refused` counts a title the gate
 *   refused (a user rename landed mid-flight); `paused` names the systemic failure class.
 */
async function runTitlePass(deps = {}, { limit = 20, sessionIds = null } = {}) {
  const log = deps.log || console;
  const dbOwner = deps.dbOwner || {};
  if (typeof deps.readPool !== 'function' || typeof deps.callBackgroundLlm !== 'function') {
    return _result({});
  }
  const now = _nowMs(deps);
  const max = Math.max(1, Number(limit) || 20);

  let rows;
  try {
    const reply = await deps.readPool('titleCandidates', {
      sessionIds: Array.isArray(sessionIds) && sessionIds.length ? sessionIds.map((id) => String(id)) : null,
      limit: max * 2, // over-fetch: the CTM-internal filter below still leaves a full batch
      now: new Date(now).toISOString(),
    });
    rows = Array.isArray(reply) ? reply : (reply && Array.isArray(reply.rows) ? reply.rows : []);
  } catch (error) {
    log.warn('[auto-titles] candidate read failed:', _clip(error && error.message, 100));
    return _result({});
  }

  // Eligibility: a real human first prompt in a session CTM did not spawn itself.
  const internal = typeof deps.isCtmInternalSession === 'function' ? deps.isCtmInternalSession : () => false;
  const candidates = [];
  for (const raw of rows) {
    const row = _normalizeRow(raw);
    if (!row.id || !row.firstPrompt) continue;
    if (internal(row.firstPrompt)) continue;
    if (!isHumanPromptCandidate(row.provider, row.firstPrompt)) continue;
    candidates.push(row);
    if (candidates.length >= max) break;
  }
  if (candidates.length === 0) return _result({});

  const prompt = `${TITLE_PROMPT}\n\nSessions:\n${candidates.map(_renderRow).join('\n\n')}\n`;
  let reply;
  try {
    reply = await deps.callBackgroundLlm(prompt, {
      task: 'session-title',
      feature: 'session-title',
      maxTokens: 600,
      timeoutMs: 30000,
      lastDitch: false,
    });
  } catch (error) {
    const info = typeof deps.titleGenerationFailureInfo === 'function' ? deps.titleGenerationFailureInfo(error) : null;
    const reason = (info && info.reason) || classifyTitleFailure(error);
    // Diagnosis: one line per failed or paused pass, so a title pipeline that writes nothing to
    // `ctm_sessions.title` is never invisible in the log. Both paths are silent in the DB today.
    if (TITLE_PAUSE_MS[reason]) {
      log.warn(`[auto-titles] pass paused reason=${reason} n=${candidates.length}`);
      return _result({ paused: reason });
    }
    log.warn(`[auto-titles] pass failed reason=${reason} n=${candidates.length}: ${_clip(error && error.message, 100)}`);
    return _failRows(dbOwner, candidates, reason, now, log);
  }

  const { ok, entries } = parseTitleResponse(_replyText(reply), candidates);
  if (!ok) {
    log.warn(`[auto-titles] pass failed reason=provider_response_invalid n=${candidates.length}: ${_clip(_replyText(reply), 100)}`);
    return _failRows(dbOwner, candidates, 'provider_response_invalid', now, log);
  }

  const result = _result({});
  const failed = [];
  for (const row of candidates) {
    const entry = entries.get(row.id);
    if (!entry) { failed.push(row); continue; }
    try {
      if (entry.keep) {
        await dbOwner.setSessionTitleAiState(row.id, { msgCount: row.userMsgCount, incGeneration: false });
        result.kept += 1;
        continue;
      }
      const status = row.kind === 'first' ? 'generated' : 'regenerated';
      const written = await dbOwner.setSessionTitleNew(row.id, entry.title, false, { source: 'ai_title', status });
      if (!written || written.applied !== true) { result.refused += 1; continue; } // A higher rank won
      await dbOwner.setSessionTitleAiState(row.id, {
        msgCount: row.userMsgCount, incGeneration: true, attempts: 0, nextAt: null,
      });
      if (status === 'generated') result.generated += 1; else result.regenerated += 1;
      result.applied.push({ id: row.id, title: entry.title });
    } catch (error) {
      log.warn(`[auto-titles] write failed for ${row.id}:`, _clip(error && error.message, 100));
      failed.push(row);
    }
  }
  if (failed.length) {
    log.warn(`[auto-titles] pass failed reason=provider_response_invalid n=${failed.length}`);
    const back = await _failRows(dbOwner, failed, 'provider_response_invalid', now, log);
    result.failed += back.failed;
  }
  if (result.generated || result.regenerated) {
    log.log(`[auto-titles] generated=${result.generated} regenerated=${result.regenerated} kept=${result.kept}`);
  }
  return result;
}

/**
 * Per-session backoff: attempts+1, next_at = now + 5 min · 2^attempts, and at
 * AI_TITLE_ATTEMPTS_MAX the row's title_status becomes 'failed'. Never writes a title.
 */
async function _failRows(dbOwner, rows, reason, now, log) {
  let failed = 0;
  for (const row of rows) {
    const attempts = row.titleAiAttempts + 1;
    try {
      await dbOwner.setSessionTitleAiState(row.id, {
        attempts,
        nextAt: new Date(now + _backoffMs(attempts)).toISOString(),
      });
      if (attempts >= AI_TITLE_ATTEMPTS_MAX && typeof dbOwner.setSessionTitleStatusNew === 'function') {
        await dbOwner.setSessionTitleStatusNew(row.id, 'failed', reason);
      }
      failed += 1;
    } catch (error) {
      log.warn(`[auto-titles] backoff write failed for ${row.id}:`, _clip(error && error.message, 100));
    }
  }
  return _result({ failed });
}

module.exports = {
  TITLE_PROMPT,
  TITLE_PAUSE_MS,
  AI_TITLE_ATTEMPTS_MAX,
  AI_TITLE_BACKOFF_BASE_MS,
  isHumanPromptCandidate,
  cleanFirstMessage,
  classifyTitleFailure,
  parseTitleResponse,
  runTitlePass,
};
