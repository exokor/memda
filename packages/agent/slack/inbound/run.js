'use strict';

// The `slack.inbound` builtin.
//
// Runs INSIDE the jobs engine (jobs/job-runner.js dispatches `action_kind='builtin'`
// to this module lazily), in the daemon/runtime worker pool — NOT in a script-skill
// child with a read-only brain. Writes go through the owner seam
// (`require('../../loops/brain-write').brainWrite`), reads through the worker-local
// brain handle; both are injectable as `deps.read` / `deps.write` for tests.
//
// The Slack READ transport is Slack's hosted MCP server
// (`tools/slack-mcp.js`), injected as `deps.mcp` and handed to the lanes as
// `ctx.mcp(tool, args)`. The Web API is still used for exactly two things, both
// identity: `resolveTeamId` (auth.test) and the stored `user_id` — every read the
// lanes make goes through MCP. The MCP client reports its failures as plain Errors
// whose message is the only signal, so `normalizeMcpError` below maps them back onto
// the `.slackError` / `.transport` shape the rest of this file already understands.
//
// Lanes run in order — mentions, dms, sent, history — and every lane YIELDS on
// a rate limit instead of waiting: the run still returns normally, its `resultText` carries
// a `partial: <lane> rate-limited <n>s` note, and the job run row is `succeeded`
// (the `job_runs` vocabulary has no `partial`). A run that never
// reached a lane (observer responder, network down before the first lane) returns
// `status: 'skipped'` and the job run row is `skipped`.
//
// A lane's own failure is REPORTED rather than fatal — it lands in
// `resultText` as `<lane> failed: <slackError|message>` and the next lane still runs.
// The run is `failed` only when EVERY enabled lane failed. A dead connection
// (RECONNECT_ERRORS, or a transport outage) is unchanged: it still fails the run /
// yields the run immediately.
//
// The Slack token is never logged and never written to the connection detail: every
// caught error goes through `sanitizedSlackError(err, token)` first.

const governorModule = require('./governor');
const lanes = require('./lanes');
const { drainDrafts } = require('./draft');
const { createCursors } = require('./cursors');
const { slackErrorCode } = require('./mcp-parse');
const { boolFlag } = require('../../lib/env-flags');

// No HTTP response arrived at all (DNS, reset, offline, the MCP client's own 20 s
// timeout): the same set lib/slack-web.js tags on the Web API path.
const TRANSPORT_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN',
  'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT',
]);
const TRANSPORT_TEXT_RE = /fetch failed|network|socket hang up|timed out|timeout|aborted|ENOTFOUND|EAI_AGAIN|ECONN/i;
// The MCP client consumes the HTTP `Retry-After` itself (it waits, bounded, then
// retries once), so a 429 that reaches a lane has already lost its header. When the
// refusal body happens to carry Slack's own `retry_after` (seconds) it is used —
// clamped, so a unit mix-up can never block a lane's class for hours — and
// otherwise the lanes' 1000 ms default applies. Unprovokable in practice, so this
// parse is best-effort by construction, never load-bearing.
const MCP_RETRY_AFTER_CEILING_MS = 60_000;
function retryAfterMsFromMessage(message) {
  const match = /"retry_after"\s*:\s*(\d+(?:\.\d+)?)/.exec(String(message == null ? '' : message));
  if (!match) return undefined;
  return Math.min(MCP_RETRY_AFTER_CEILING_MS, Math.max(0, Math.round(Number(match[1]) * 1000)));
}

// The lanes, in run order: [results key, lanes.js export, enabled(config), skipped while the
// network is down]. Mentions run first even after a transport error so the run still reports it;
// every later lane is skipped once one lane saw the network down.
const LANE_ORDER = Object.freeze([
  ['mentions', 'mentionsLane', (c) => Boolean(c.mention_lane), false],
  ['dms', 'dmsLane', (c) => Boolean(c.dm_lane), true],
  ['sent', 'sentLane', (c) => Boolean(c.sent_lane) && boolFlag('MEMDA_SLACK_SENT_LANE', true), true],
  ['history', 'historyLane', (c) => c.history_channels.length > 0, true],
]);

const DEFAULT_CONFIG = Object.freeze({
  auto_draft: true,
  history_channels: [],
  mention_lane: true,
  dm_lane: true,
  // The owner's OWN Slack messages become
  // memories again. Default ON, so the job rows seeded before this key existed (their
  // config_json has no `sent_lane`) pick the lane up through parseConfig's merge —
  // no migration, and an explicit `false` still turns it off.
  sent_lane: true,
});

// These Slack errors mean the connection itself is dead, not that this run failed.
const RECONNECT_ERRORS = new Set(['invalid_auth', 'token_revoked', 'not_authed', 'account_inactive']);

function slackReconnectError() {
  const err = new Error('Slack connection requires reconnect');
  err.code = 'slack_reconnect_required';
  return err;
}

/**
 * The job's config, with the migration-94 defaults for missing keys.
 *
 * Two shapes reach here: a RAW row carries `config_json` as text, while the
 * store's own job object (brain/job-store.js rowToJob maps `config_json` →
 * `config`) carries the parsed `config` object. The runner hands the builtin the
 * store's object, so reading only `config_json` would silently fall back to the
 * defaults and ignore a lane switch the owner turned OFF.
 */
function parseConfig(job) {
  let raw = job == null ? null : (job.config_json !== undefined ? job.config_json : job.config);
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { raw = null; } // expected: a malformed config_json degrades to the defaults
  }
  const config = { ...DEFAULT_CONFIG };
  if (raw && typeof raw === 'object') {
    for (const key of Object.keys(DEFAULT_CONFIG)) {
      if (raw[key] !== undefined && raw[key] !== null) config[key] = raw[key];
    }
    if (!Array.isArray(config.history_channels)) config.history_channels = [];
  }
  return config;
}

/**
 * Normalize a Slack MCP failure onto the error shape the rest of this
 * builtin already understands.
 *
 * `tools/slack-mcp.js` throws plain Errors whose MESSAGE is the only signal, while
 * everything downstream keys on properties: the lanes' `applyRateLimit` and this
 * file's RECONNECT_ERRORS read `.slackError`, and the run's network-down path reads
 * `.transport`. Measured shapes: `MCP error: "invalid_auth"` for a JSON-RPC
 * error, `Slack MCP error (429): …` / `(5xx)` for an HTTP failure, and (from the MCP
 * client's own 429 handling) a stripped Retry-After — it waits and retries once
 * internally, so a 429 that reaches a lane is still rate limited and takes the
 * lanes' default wait, which is exactly the `applyRateLimit` path.
 *
 * The message is redacted with the same helper the Web API path used.
 */
function normalizeMcpError(err, token) {
  const slackWeb = require('../../lib/slack-web');
  const raw = err instanceof Error ? err : new Error(String(err == null ? '' : err));
  const message = raw.message || '';
  const status = (message.match(/Slack MCP error \((\d{3})\)/) || [])[1];
  // The MCP client tags a rejected credential (`SLACK_AUTH_REJECTED`) rather
  // than deleting the token; treat it as the Slack auth failure the RECONNECT_ERRORS
  // paths already act on, so the connection reports `reconnect_required`.
  const slackError = raw.code === 'SLACK_AUTH_REJECTED'
    ? 'invalid_auth'
    : (status === '429' ? 'ratelimited' : slackErrorCode(message));
  const safe = slackWeb.sanitizedSlackError(raw, token);
  if (slackError) safe.slackError = slackError;
  const retryAfterMs = Number.isFinite(Number(raw.retryAfterMs))
    ? Number(raw.retryAfterMs)
    : (status === '429' ? retryAfterMsFromMessage(message) : undefined);
  if (retryAfterMs !== undefined) safe.retryAfterMs = retryAfterMs;
  if (TRANSPORT_CODES.has(raw.code) || raw.name === 'AbortError' || (!slackError && TRANSPORT_TEXT_RE.test(message))) {
    safe.transport = true;
  }
  return safe;
}

function defaultRead(method, args = []) {
  // Worker-local read: the scheduler worker already holds the brain handle.
  const brainModule = require('../../brain');
  brainModule.ensureDb();
  return brainModule[method](...args);
}

function defaultWrite(method, args = []) {
  return require('../../loops/brain-write').brainWrite(method, ...args);
}

async function reportConnectionSafely(write, payload) {
  try {
    await write('reportConnection', ['slack', payload]);
  } catch (err) {
    // REPORT: the connection row is advisory — a failure to write it must never
    // mask the run's real outcome (or its own thrown error).
    console.warn(`[slack.inbound] connection report failed: ${err && err.message}`);
  }
}

/**
 * The run contract. Returns `{ resultText }`; throws a coded error for a
 * dead connection or an unexpected lane failure.
 *
 * The `sent` lane — the owner's own Slack messages → memories — runs
 * after `dms`. There is no comment on its block below because this function sits at
 * its frozen own-line budget (`lint/file-size.config.json`): it is enabled by the
 * job row's `sent_lane` (default true) AND by the `MEMDA_SLACK_SENT_LANE` kill
 * switch (flag off = the lane is not run at all), and, like every other lane, it
 * yields on a rate limit and is reported in `resultText`/`partials`.
 */
async function runSlackInbound(job = {}, { signal, timeoutMs } = {}, deps = {}) {
  const slackWeb = require('../../lib/slack-web');
  const slackMcp = require('../../tools/slack-mcp');

  const hasInjectedToken = Object.prototype.hasOwnProperty.call(deps, 'token');
  const resolveToken = deps.resolveToken || slackWeb.resolveToken;
  const resolveTeamId = deps.resolveTeamId || slackWeb.resolveTeamId;
  const loadToken = deps.loadToken || slackMcp.loadToken;
  // An injected token decides its own validity: never touch the real token file
  // (or the refresh flow) when a test (or another caller) hands one in.
  const ensureValidToken = deps.ensureValidToken
    || (hasInjectedToken ? async () => true : slackMcp.ensureValidToken);
  // The lanes' read transport. `deps.mcp` is the test seam; production calls
  // Slack's hosted MCP server. Every failure is normalized so the lanes and
  // the run keep their existing `.slackError` / `.transport` contracts.
  const rawMcp = deps.mcp || slackMcp.callSlackMcp;
  const mcp = async (tool, args) => {
    try {
      return await rawMcp(tool, args);
    } catch (err) {
      throw normalizeMcpError(err, token);
    }
  };
  const read = deps.read || defaultRead;
  const write = deps.write || defaultWrite;
  const now = deps.now || Date.now;
  const hooks = deps.hooks || {};
  const gov = deps.governor || governorModule.getDefaultGovernor(now);
  const config = parseConfig(job);

  // Observer mode means this process may not
  // claim anything, so the run must NOT walk a lane — before this check the lanes ran,
  // every claim came back RESPONDER_OBSERVER, `processInboundMessage` read that as
  // "already claimed" and the walk committed, silently consuming every message in the
  // window (the primary claimed nothing for a day). Checked through the same read seam
  // the lanes use (worker-local brain handle), before the token work, so a skipped run
  // touches nothing at all: no Slack call, no cursor row, no connection report.
  const readResponderMode = deps.responderMode || (() => read('getResponderMode', []));
  let responder = null;
  try {
    responder = await readResponderMode();
  } catch (err) {
    // REPORT: an unreadable verdict must never block inbound — fall through to the lanes,
    // whose own claim result still carries the observer code (the mid-run path).
    console.warn(`[slack.inbound] responder mode read failed: ${err && err.message}`);
  }
  if (responder && (responder.observer || responder.mode === 'observer')) {
    return { status: 'skipped', observer: true, resultText: lanes.responderObserverText(responder) };
  }

  // No usable token ⇒ the connection needs a reconnect, and the run fails
  // with a coded error the job runner records as `internal`.
  const token = hasInjectedToken ? deps.token : resolveToken();
  if (!token) {
    await reportConnectionSafely(write, { state: 'reconnect_required', error: 'no_valid_token' });
    throw slackReconnectError();
  }
  let valid = false;
  try {
    valid = await ensureValidToken();
  } catch (err) {
    // REPORT: a failed refresh is the same signal as "no token" — the run reports
    // reconnect_required and throws the coded error below instead of the raw one.
    console.warn(`[slack.inbound] token validation failed: ${slackWeb.sanitizedSlackError(err, token).message}`);
    valid = false;
  }
  if (!valid) {
    await reportConnectionSafely(write, { state: 'reconnect_required', error: 'no_valid_token' });
    throw slackReconnectError();
  }

  // The owner's own user id + the team id.
  const stored = loadToken() || {};
  const self = stored.user_id || null;
  let team;
  try {
    team = await resolveTeamId(token);
  } catch (err) {
    if (err && err.transport) {
      await reportConnectionSafely(write, { state: 'degraded', error: 'network_unavailable' });
      return {
        status: 'skipped',
        resultText: 'mentions: 0 new, dms: 0 new, history: 0 memories; partial: network unavailable',
      };
    }
    const safe = slackWeb.sanitizedSlackError(err, token);
    if (RECONNECT_ERRORS.has(safe.slackError)) {
      await reportConnectionSafely(write, { state: 'reconnect_required', error: safe.slackError });
      throw slackReconnectError();
    }
    throw safe;
  }
  if (!team) {
    await reportConnectionSafely(write, { state: 'reconnect_required', error: 'no_team_id' });
    throw slackReconnectError();
  }

  const stats = { slackCalls: 0 };
  // The drain step runs inside THIS run's own budget, so it needs a clock,
  // not just a timeout: `remainingMs()` is what keeps a slow lane from starving
  // the draft turn (and what stops the drain from starting at all inside the
  // reserve). `deps.now` is the same injected clock the lanes use.
  const startedMs = now();
  const budgetMs = Number.isFinite(Number(timeoutMs)) ? Number(timeoutMs) : null;
  const remainingMs = () => (budgetMs == null ? Infinity : budgetMs - (now() - startedMs));
  const ctx = {
    team,
    self,
    config,
    mcp,
    gov,
    cursors: createCursors({ read, write }),
    read,
    write,
    now,
    signal,
    hooks,
    stats,
    token,
    remainingMs,
    // Injectable seams — a test supplies its own chat turn and senders;
    // production falls back to the real chat engine and the real sender table.
    chat: deps.chat,
    senders: deps.senders,
  };

  const results = {
    mentions: { added: 0 },
    dms: { added: 0 },
    sent: { memories: 0 },
    history: { memories: 0 },
  };
  const partials = [];

  // A transport outage (err.transport, set by normalizeMcpError / lib/slack-web.js
  // when no HTTP response arrived) is NOT a job failure: like a 429 it yields the
  // run as partial, so a laptop asleep for 10 minutes does not trip the 10-failure
  // auto-disable on a 60 s job. Later lanes are skipped for this run.
  //
  // Any OTHER lane error is reported, not fatal — the lane failure is recorded
  // as `partial:` text, the next lane still runs, and the run only fails when every
  // enabled lane failed.
  let networkDown = false;
  let lanesEnabled = 0;
  let lanesFailed = 0;
  let firstLaneError = null;
  const runLane = async (name, fn) => {
    lanesEnabled += 1;
    try {
      return await fn();
    } catch (err) {
      // An observer refusal mid-run is not a lane failure to report and carry on
      // from — it ends the run `skipped` (caught below) so no cursor moves.
      if (err && err.code === 'RESPONDER_OBSERVER') throw err;
      if (err && err.transport) {
        networkDown = true;
        return { added: 0, memories: 0, partial: 'network unavailable' };
      }
      const safe = slackWeb.sanitizedSlackError(err, token);
      if (RECONNECT_ERRORS.has(safe.slackError)) {
        await reportConnectionSafely(write, { state: 'reconnect_required', error: safe.slackError });
        throw slackReconnectError();
      }
      lanesFailed += 1;
      if (!firstLaneError) firstLaneError = safe;
      partials.push(`${name} failed: ${safe.slackError || safe.message}`);
      return { added: 0, memories: 0, partial: null };
    }
  };

  const aborted = () => !!(signal && signal.aborted);

  try {
    for (const [name, fn, enabled, needsNetwork] of LANE_ORDER) {
      if (!enabled(config) || aborted() || (needsNetwork && networkDown)) continue;
      results[name] = await runLane(name, () => lanes[fn](ctx));
      if (results[name].partial) partials.push(`${name} ${results[name].partial}`);
    }
  } catch (err) {
    // The responder went observer (or the mode was already observer) while the walk
    // was running. The lane threw BEFORE its next savePage/commitWalk, so the walk stays
    // exactly where it stopped and the next run resumes at the same message.
    if (err && err.code === 'RESPONDER_OBSERVER') {
      return { status: 'skipped', observer: true, resultText: err.message };
    }
    throw err;
  }

  // A run in which every enabled lane failed is a failed run — the error is the
  // first lane's (already sanitized), so the job runner records the same message a
  // single-lane failure would have produced before this rule existed.
  if (lanesEnabled > 0 && lanesFailed === lanesEnabled && firstLaneError) {
    await reportConnectionSafely(write, { state: 'degraded', error: firstLaneError.slackError || 'lane_failed' });
    throw firstLaneError;
  }

  // Report `ok` once at least one Slack call succeeded.
  if (networkDown) {
    await reportConnectionSafely(write, { state: 'degraded', error: 'network_unavailable' });
  } else if (stats.slackCalls > 0) {
    await reportConnectionSafely(write, { state: 'ok' });
  }

  // Draft the replies to what those lanes just claimed. `drainDrafts` never
  // throws (it is best-effort by construction) and never posts anything itself —
  // it hands each draft to the approval door. Skipped while the network is down:
  // a doomed send would mark the event `draft_failed`, and the drain has no retry
  // for that status, so a deferred draft is strictly better than a lost one.
  const drafts = { started: false, drafted: 0, none: 0, failed: 0, deferred: 0 };
  if (config.auto_draft && !networkDown && !aborted()) {
    Object.assign(drafts, await drainDrafts(ctx));
    if (!drafts.started || drafts.deferred > 0) partials.push('drafts deferred');
  }

  // `dms` is a SEARCH WALK like `mentions`, not a
  // per-conversation round-robin, so it has no channel count to report — a walk
  // covers every IM/MPIM the search returns, not a sampled subset.
  const head = `mentions: ${results.mentions.added || 0} new, `
    + `dms: ${results.dms.added || 0} new, `
    + `sent: ${results.sent.memories || 0} memories, `
    + `history: ${results.history.memories || 0} memories, drafts: ${drafts.drafted || 0}`;
  const resultText = partials.length ? `${head}; partial: ${partials.join(', ')}` : head;
  return { resultText };
}

module.exports = {
  runSlackInbound,
  parseConfig,
  normalizeMcpError,
  DEFAULT_CONFIG,
  RECONNECT_ERRORS,
};
