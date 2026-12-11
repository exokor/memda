'use strict';

// Conservative classifier for "this tool
// needs interactive (browser) authentication" errors. Per the MCP spec,
// auth-required is a machine-readable signal a headless client should
// decline instantly with instructions, never stall on. This module is
// decoration + classification ONLY — it must never throw and must never
// block. Callers decide what to do with the verdict.
//
// Matching is deliberately narrow: a plain 403, ENOTFOUND, 500, or an
// unrecognized error text must NOT match. Widening the signature set here
// would misclassify ordinary tool failures as "needs a human", which is
// worse than under-classifying (the coding lane already has a generic
// TOOL_RUNTIME/TOOL_PERMISSION fallback for everything this misses).

const TEXT_SIGNATURES = [
  /www-authenticate/i,
  /login[ _-]?required/i,
  /authorization[ _-]?pending/i,
  /invalid[ _-]?grant/i,
  /needs (browser )?authorization/i,
  /authentication required/i,
];

// oauth-shaped text requires BOTH an oauth mention and a consent/login verb —
// "oauth" alone appears in plenty of unrelated log lines (e.g. config dumps).
const OAUTH_TEXT_RE = /oauth/i;
const OAUTH_ACTION_RE = /consent|authorize|login/i;

const BRIDGED_TOOL_NAME_RE = /^mcp__([^_].*?)__[^_]+$/;

function collectErrorText(error) {
  if (error == null) return '';
  if (typeof error === 'string') return error;
  const parts = [];
  if (typeof error.message === 'string') parts.push(error.message);
  if (typeof error.body === 'string') parts.push(error.body);
  if (error.response && typeof error.response === 'object') {
    if (typeof error.response.data === 'string') parts.push(error.response.data);
    else if (error.response.data) {
      try { parts.push(JSON.stringify(error.response.data)); } catch { /* expected: best-effort text extraction */ }
    }
    if (typeof error.response.statusText === 'string') parts.push(error.response.statusText);
  }
  if (parts.length === 0) {
    try { parts.push(JSON.stringify(error)); } catch { /* expected: best-effort text extraction */ }
  }
  return parts.filter(Boolean).join(' ');
}

function statusOf(error) {
  if (!error || typeof error !== 'object') return null;
  const candidates = [error.status, error.statusCode, error.response?.status];
  for (const candidate of candidates) {
    const numeric = Number(candidate);
    if (Number.isFinite(numeric)) return numeric;
  }
  return null;
}

function isOAuthShapedBody(text) {
  return /www-authenticate/i.test(text) || (OAUTH_TEXT_RE.test(text) && OAUTH_ACTION_RE.test(text));
}

function matchesTextSignature(text) {
  if (!text) return false;
  if (TEXT_SIGNATURES.some((re) => re.test(text))) return true;
  return OAUTH_TEXT_RE.test(text) && OAUTH_ACTION_RE.test(text);
}

function hasExplicitAuthField(error) {
  if (!error || typeof error !== 'object') return false;
  if (error.code === 401 || error.error_code === 401) return true;
  return error.authRequired === true;
}

function deriveServer(toolName, error) {
  const bridged = BRIDGED_TOOL_NAME_RE.exec(String(toolName || ''));
  if (bridged) return bridged[1];
  if (error && typeof error === 'object' && typeof error.serverName === 'string' && error.serverName) {
    return error.serverName;
  }
  return null;
}

function buildInstructiveMessage(toolName, server) {
  const name = String(toolName || 'This tool');
  const suffix = server ? ` (server '${server}')` : '';
  return `${name}${suffix} requires interactive authentication that this headless run cannot complete. `
    + 'A human must authorize it (browser consent). Do not retry this tool in this run; report the missing '
    + 'access in your answer and continue without it.';
}

/**
 * Classifies whether a tool error signals that interactive (browser) auth is
 * required. Conservative: no recognized signature => isAuthInteractive:false
 * and an empty instructiveMessage. Never throws.
 *
 * @param {string} toolName
 * @param {Error|{message?:string,status?:number,statusCode?:number,code?:number|string,authRequired?:boolean}} error
 * @returns {{isAuthInteractive:boolean, server:string|null, instructiveMessage:string}}
 */
function classifyAuthInteractiveError(toolName, error) {
  try {
    const status = statusOf(error);
    const text = collectErrorText(error);
    const isAuthInteractive = status === 401
      || (status === 403 && isOAuthShapedBody(text))
      || matchesTextSignature(text)
      || hasExplicitAuthField(error);
    if (!isAuthInteractive) {
      return { isAuthInteractive: false, server: null, instructiveMessage: '' };
    }
    const server = deriveServer(toolName, error);
    return { isAuthInteractive: true, server, instructiveMessage: buildInstructiveMessage(toolName, server) };
  } catch {
    // Decoration only — a malformed/unusual error object must never break
    // tool-result shaping. Fall back to "not auth-interactive".
    /* expected: classifier must never throw or block tool-result shaping */
    return { isAuthInteractive: false, server: null, instructiveMessage: '' };
  }
}

module.exports = {
  classifyAuthInteractiveError,
};
