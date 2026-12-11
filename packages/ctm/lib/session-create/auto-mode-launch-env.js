'use strict';

// The env half.
//
// THE PROBLEM THIS CLOSES. A routed Claude process sends EVERY request to
// http://127.0.0.1:3459/r/<alias>. On a chat-translate route (anthropic face -> OpenAI Chat
// upstream) the proxy rebuilds the body from a whitelist, so it cannot carry the auto-mode
// `safeguards` field and CTM refuses each review-asking request with its conversation-scoped
// 400. Claude Code 2.1.326 then falls back to its own classifier and shows a BLOCKING dialog
// ("this session isn't eligible because your requests go through 127.0.0.1:3459 ..."), which
// stalled a routed lead in Needs you on until a person pressed a key.
//
// such a process must not ask for the server review at all — the vendor's own remedy for a
// gateway that cannot provide the checks — so its launch env carries
// CLAUDE_CODE_AUTO_MODE_SERVER=0.
// its classifier is pinned to the route's own model (CLAUDE_CODE_AUTO_MODE_MODEL=<model>),
// the same value the launch already puts in ANTHROPIC_DEFAULT_SONNET_MODEL.
//
// SCOPE. ONLY a Claude launch whose transport is chat-translate gets
// the pair. A passthrough route (an Anthropic-format upstream, which forwards `safeguards`
// verbatim), the built-in `anthropic-oauth` alias, a native lead — even one with a routed
// subagent pick, whose review-asking subagent swap the proxy now declines and serves on the
// native path instead of relying on the review-refusal 400 — and a plain (unrouted)
// session keep today's env byte-for-byte: neither call
// site below is reached for them. The transport is decided by
// lib/model-proxy/routes.js#selectUpstream, NEVER by sniffing base_url or headers
// (routes.js's own rule), and a null/invalid answer fails closed to today's env.
//
// GATE. CTM_ROUTED_AUTO_MODE_SERVER_OFF (registered in lib/env-flags.js, default ON: enabled
// unless the value is '0'), read through the one truthiness parser — never process.env directly.

const { selectUpstream } = require('../model-proxy/routes');
// The flag is read through the canonical typed accessor at a LITERAL name, so
// tools/stabilization-flag-accessors.js sees the read and its surface is registered in
// release/ownership-registry.json (the flag is declared once, with its default and description,
// in lib/env-flags.js).
const envFlags = require('../env-flags');

const AUTO_MODE_SERVER_KEY = 'CLAUDE_CODE_AUTO_MODE_SERVER';
const AUTO_MODE_MODEL_KEY = 'CLAUDE_CODE_AUTO_MODE_MODEL';

/**
 * The auto-mode env a translated routed Claude launch gets, or `{}` for every other launch.
 *
 * @param {object} [opts]
 * @param {object|null} [opts.route] the RESOLVED route object — exactly what selectUpstream
 *   reads (`upstreamApis`, `workerCapabilities`), e.g. lib/session-create/proxy-route-readiness.js
 *   #resolveRoute's answer or the routed lead's resolved route. Never a base URL.
 * @param {string} [opts.model] the route's wire model id (the launch's ANTHROPIC_DEFAULT_SONNET_MODEL).
 * @returns {{ [key: string]: string }} `{ CLAUDE_CODE_AUTO_MODE_SERVER: '0',
 *   CLAUDE_CODE_AUTO_MODE_MODEL: model }` on a chat-translate route, else `{}`.
 */
function autoModeLaunchEnv({ route = null, model = '' } = {}) {
  if (envFlags.boolFlag('CTM_ROUTED_AUTO_MODE_SERVER_OFF', true) !== true) return {};
  // Fail closed on a missing model: selectUpstream's upstreamApis fallback would otherwise answer
  // 'chat-translate' and hand the caller a key with an undefined value.
  if (typeof model !== 'string' || model === '') return {};
  const upstream = selectUpstream(route, 'anthropic', model);
  if (!upstream || upstream.mode !== 'chat-translate') return {};
  return { [AUTO_MODE_SERVER_KEY]: '0', [AUTO_MODE_MODEL_KEY]: model };
}

module.exports = { autoModeLaunchEnv };
