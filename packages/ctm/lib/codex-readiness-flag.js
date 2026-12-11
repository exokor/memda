'use strict';

// structured-lane honesty:
// ONE parser for CTM_CODEX_APPSERVER_READINESS.
//
// Before this module, two call sites parsed the SAME env var with two DIFFERENT rules
// (server.js:2326-2328 did an exact-string compare against 'proxy-shadow'/'proxy-canary'
// with no notion of 'off'; lib/codex-app-server-readiness.js:47 did `!== '0'`, treating
// every proxy-mode string as "readiness enabled" too, which happens to be correct but
// only by accident of the two parsers never being reconciled) — and lib/feature-manifest.js
// claimed the flag was stable/defaultOn:true, which is not what either call site actually
// does. Both call sites now import codexReadinessMode() from here; the manifest entry
// documents its real default (see lib/feature-manifest.js's CTM_CODEX_APPSERVER_READINESS
// entry).
//
// Modes:
//   'off'            — readiness probing and the approval proxy are both disabled.
//   'readiness'       — the default: app-server readiness probing (thread/resume status)
//                       is used, no approval proxy.
//   'proxy-shadow'    — readiness probing PLUS the approval proxy runs in shadow mode
//                       (observes/decides but never answers Codex; canary remains opt-in
//                       per the anti-goals).
//   'proxy-canary'    — readiness probing PLUS the approval proxy answers Codex directly.
// Opt-in only; the rollout decision is not this module's to make — this
//                       module never flips the default toward it.
//
// Parsing: '' | unset | '1' | 'true' -> 'readiness'; '0' | 'off' | 'false' -> 'off';
// the exact strings 'proxy-shadow' / 'proxy-canary' -> themselves; anything else ->
// 'readiness', with one console.warn (an unrecognized value fails toward the safe/default
// behavior, not toward silently enabling the proxy).
function codexReadinessMode(env = process.env) {
  const raw = String((env && env.CTM_CODEX_APPSERVER_READINESS) || '').trim().toLowerCase();
  if (raw === '' || raw === '1' || raw === 'true') return 'readiness';
  if (raw === '0' || raw === 'off' || raw === 'false') return 'off';
  if (raw === 'proxy-shadow' || raw === 'proxy-canary') return raw;
  console.warn(`[codex-readiness-flag] unrecognized CTM_CODEX_APPSERVER_READINESS=${JSON.stringify(raw)}; falling back to 'readiness'`);
  return 'readiness';
}

module.exports = { codexReadinessMode };
