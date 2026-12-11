'use strict';
const S = require('../state');
const clampIdle = require('../parts/01-clamp-idle');
const createDownstream = require('../parts/02-create-downstream');
const os = require('node:os');
const path = require('node:path');



// The production backend behind the gateway hub. Implements the same
// injectable-backend interface the stub fixture does:
//   inventory(serverName) -> Promise<Tool[]>
//   callTool(serverName, sessionId, {name, arguments}) -> Promise<CallToolResult>
//   onToolListChanged(cb)   // cb(serverName), fired on downstream list_changed
// plus getStatus([serverName]) which the worker merges into /_status (the hub
// already exposes hub.getStatus(); this file's getStatus() is nested under each
// server's `downstream` field — see mcp-gateway-process.js's /_status handler).
//
// KEYING (the isolation *policy*): every downstream child is
// addressed by a `key` derived from serverName + class:
//   shared      -> key === serverName
//   per-session -> key === `${serverName} ${sessionId}` (one child per session)
// `inventory()` is always server-level (the hub's backend interface takes only
// serverName), so per-session servers share one inventory cache entry populated
// by whichever session's child connects first/most-recently.
//
// LAZY cold-no-inventory honesty: inventory() is
// served from a persisted JSON cache whenever one exists — a CACHED lookup
// still never spawns anything. But a cold 'shared'-class server (no cache
// entry at all) no longer silently lies with an empty tools/list: it warms
// itself once (bounded by connectTimeoutMs) and returns the REAL list, or
// throws an MCP-visible `MCP_GATEWAY_COLD_NO_INVENTORY` error if warming
// fails — a caller asking "what tools does this server have" now gets either
// the truth or a loud failure, never a convincing-looking []. 'per-session'
// servers keep the original silent-[] behavior here (the guard still
// applies to them): inventory() has no sessionId to warm a specific per-
// session child with, and warming an arbitrary/synthetic one would spawn a
// child under a fake session that nothing ever closes. Priming (the
// enable step) or a first real callTool() still populates their cache
// exactly as before.
//
// IDLE REAP: a per-key idle timer is reset on every callTool()
// (start AND finish). It fires reap() only when inFlight === 0; if a call is
// still in flight when it fires, the reap is deferred (`pendingIdleReap`) until
// the call's `finally` sees inFlight hit 0.
//
// CRASH/BACKOFF: a downstream transport close while nothing was being
// intentionally torn down (`state.closing` not set by reap()) is a crash — it
// marks the key cold, rejects any calls currently racing that child, and does
// NOT eagerly respawn or backoff (a runtime crash isn't evidence the *next*
// spawn will fail). Backoff is reserved for SPAWN failures (ensureWarm's
// spawnAndConnect() rejecting): each consecutive failure doubles the delay
// (base..max, both tunable for tests), and calls made inside that window fail
// fast with a retry-after-bearing error instead of re-attempting the spawn.
//
// RSS WATCHDOG: only armed when a server declares maxRssMb. Polls
// `ps -o rss= -p <pid>` on an unref'd interval; over-budget sets
// `recyclePending` and reaps immediately if idle, or as soon as the in-flight
// call now running finishes (never mid-call).
//
// CLASSES: a server's `class` decides isolation, not just keying.
//   - 'shared' (default when `class` is absent): one child for every session.
//   - 'per-session': one lazy child per Mcp-Session-Id (key = `${serverName}
//     ${sessionId}`) — the hub passes through whatever session id is live for
//     the call, so an ADOPTED session gets a child keyed off the
//     presented id exactly like a spec-path session; no special-casing needed
//     here. Default idleMs for this class is 300000 (5 min, tighter than
//     shared's 10 min default) since a per-session child is dead weight
//     for every OTHER session the instant its owner goes idle.
//   - 'remote': the gateway proxies NOTHING for this server — no child is
//     ever spawned, inventory() always returns [], and callTool() always
//     rejects (the `enable` step is what rewrites the client's config to
//     point straight at the remote URL; this manager never sees remote
//     traffic). getStatus() reports {class:'remote', state:'external'}.
//   - anything else (a typo'd or unknown `class` string) is a CONFIG ERROR:
//     logged once at construction, the server is skipped (never spawned,
//     inventory always []), and its status carries `lastError`.
// SAFETY WARNING (not a mutation): a `per-session` server whose name looks
// like playwright but whose args lack `--isolated`/`--user-data-dir` gets a
// one-time constructor-time warning naming the upstream profile-conflict risk
// — operators own actually adding the flag.




{ const __split_t = require('node:child_process'); S.execFile = __split_t.execFile; }
{ const __split_t = require('@modelcontextprotocol/sdk/client/index.js'); S.Client = __split_t.Client; }
{ const __split_t = require('@modelcontextprotocol/sdk/client/stdio.js'); S.StdioClientTransport = __split_t.StdioClientTransport; S.getDefaultEnvironment = __split_t.getDefaultEnvironment; }
{ const __split_t = require('@modelcontextprotocol/sdk/types.js'); S.ToolListChangedNotificationSchema = __split_t.ToolListChangedNotificationSchema; }


// Tighter default for per-session children
// Env knobs: '0' NOT honored as infinite (clamp >= 60000)


// Headroom under codex's 60s tool timeout
S.DEFAULT_INVENTORY_PATH = path.join(os.homedir(), '.memda', 'live-data', 'mcp-gateway-inventory.json');

// The only classes the gateway understands. `class` absent -> 'shared'
// (default); anything present but NOT in this set is a config error, not
// a silent fallback (see resolveServerClass()).
S.VALID_CLASSES = new Set(['shared', 'per-session', 'remote']);

S.__module.exports = { createDownstreamManager: createDownstream.createDownstreamManager, keyFor: clampIdle.keyFor, clampIdleMs: clampIdle.clampIdleMs, loadInventoryCache: clampIdle.loadInventoryCache, DEFAULT_INVENTORY_PATH: S.DEFAULT_INVENTORY_PATH };