'use strict';

// The MCP Gmail read tools. A Claude Code session reaches Memda only through MCP, so
// every Gmail capability memda_live_capabilities advertises must be callable here. These two tools
// are a thin MCP shape over the SAME local mail code paths Memda chat already uses
// (tools/local-tools.js searchMail / readMailMessage, which speak Gmail REST via
// skills/_bundled/gws-workspace/google-rest.js) — there is NO second Gmail client here.
//
// When no usable local Google account exists these tools return the ONE remedy
// memda_live_capabilities attaches (built by gmail-remedy.js noLocalGoogleAccountResult via
// local-tools), so a caller can never be told two different owner steps.
//
// Privacy: a result NEVER carries a raw account address. `account_kind` is 'personal' | 'work' or
// null, derived by emailAccountKind from the domain (gmail-remedy.js — the same rule the remedy
// uses). Fixtures and logs use placeholder addresses only.

const { emailAccountKind } = require('./gmail-remedy');

const BODY_CAP_BYTES = 32 * 1024;
const MAX_RESULTS_MAX = 25;
const MAX_RESULTS_DEFAULT = 10;

function text(value) {
  return typeof value === 'string' ? value : '';
}

function clampMaxResults(value) {
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n) || n < 1) return MAX_RESULTS_DEFAULT;
  return Math.min(n, MAX_RESULTS_MAX);
}

// Lazy so the (large) local-tool surface loads only when a mail tool actually runs, and so tests can
// swap the module (and its gws setup) through require.cache exactly as tests-integration does today.
function localTools() {
  return require('../tools/local-tools');
}

function configuredAccountEmails() {
  try {
    const setup = require('../skills/_bundled/gws-workspace/setup');
    const accounts = typeof setup.listAccounts === 'function' ? setup.listAccounts() : [];
    return (Array.isArray(accounts) ? accounts : [])
      .map((account) => text(account && account.email))
      .filter(Boolean);
  } catch {
    // HANDLE: an unloadable setup module means "no configured accounts"; local-tools then reports the
    // zero-account remedy, so the caller still hears the one owner action rather than an empty result.
    return [];
  }
}

// account: 'personal' | 'work' | <exact email>. The two kind words resolve to the configured account
// whose domain is a consumer Google domain (gmail.com / googlemail.com) = personal, else work.
// An unresolvable selector is passed through so local-tools reports the account situation itself.
function resolveAccount(account) {
  const raw = text(account).trim();
  if (!raw) return { selector: undefined, kind: null };
  const lower = raw.toLowerCase();
  if (lower === 'personal' || lower === 'work') {
    const match = configuredAccountEmails().find((email) => emailAccountKind(email) === lower);
    if (match) return { selector: match, kind: lower };
    return { selector: raw, kind: null };
  }
  return { selector: raw, kind: emailAccountKind(raw) };
}

// The one refusal shape: ok:false + the remedy code + the remedy text as the owner step, plus
// the fallback pointer to Memda's email copy. `result.remedy` is set by local-tools only on the
// no-usable-local-account path (gmail-remedy.js noLocalGoogleAccountResult).
function remedyResult(result) {
  const remedy = result && result.remedy && typeof result.remedy === 'object' ? result.remedy : null;
  if (!remedy) return null;
  const fallback = remedy.fallback && typeof remedy.fallback === 'object' ? remedy.fallback : {};
  return {
    ok: false,
    code: remedy.code,
    owner_step: remedy.text,
    fallback: { source: fallback.source || 'memda-email-copy', newest_at: fallback.newest_at == null ? null : fallback.newest_at },
  };
}

// A non-remedy error result (e.g. every configured account failed the REST call). Same refusal shape,
// with a code that names the Gmail-side failure rather than a remedy step.
function errorResult(result, code) {
  return {
    ok: false,
    code,
    owner_step: text(result && result.error) || 'Gmail read failed.',
    fallback: { source: 'memda-email-copy', newest_at: null },
  };
}

function capBody(value) {
  const body = text(value);
  if (Buffer.byteLength(body, 'utf8') <= BODY_CAP_BYTES) return body;
  // Cap at 32 KB of UTF-8 without splitting a code point.
  return Buffer.from(body, 'utf8').subarray(0, BODY_CAP_BYTES).toString('utf8');
}

// The public id is the bare Gmail message id — NOT local-tools' `messageId` ref, which encodes the
// account address ("gmail:<address>:<id>"). An address must never travel in a tool result.
function searchMessage(row) {
  return {
    id: text(row && (row.gmailMessageId || row.id)),
    threadId: (row && row.threadId) || null,
    from: text(row && row.from),
    subject: text(row && row.subject),
    date: text(row && row.date),
    snippet: text(row && row.snippet),
  };
}

function readMessage(row) {
  return {
    id: text(row && (row.gmailMessageId || row.id)),
    threadId: (row && row.threadId) || null,
    from: text(row && row.from),
    to: text(row && row.to),
    subject: text(row && row.subject),
    date: text(row && row.date),
    snippet: text(row && row.snippet),
    body: capBody(row && row.content),
  };
}

async function mailSearch(args = {}) {
  const { selector, kind } = resolveAccount(args.account);
  let result;
  try {
    result = await localTools().searchMail({
      query: text(args.query),
      limit: clampMaxResults(args.max_results),
      account: selector,
    });
  } catch (err) {
    // HANDLE: a thrown local-tools call becomes a structured refusal, never an unhandled rejection.
    return errorResult({ error: (err && err.message) || String(err) }, 'gmail_error');
  }
  const remedy = remedyResult(result);
  if (remedy) return remedy;
  const messages = Array.isArray(result && result.messages) ? result.messages : [];
  if (!messages.length && result && result.error) return errorResult(result, 'gmail_error');
  const account = Array.isArray(result && result.accounts) ? result.accounts[0] : null;
  return {
    ok: true,
    account_kind: kind || emailAccountKind(account) || null,
    messages: messages.map(searchMessage),
  };
}

async function mailRead(args = {}) {
  const { selector, kind } = resolveAccount(args.account);
  let result;
  try {
    result = await localTools().readMailMessage({ message_id: text(args.id), account: selector });
  } catch (err) {
    // HANDLE: a thrown local-tools call becomes a structured refusal, never an unhandled rejection.
    return errorResult({ error: (err && err.message) || String(err) }, 'gmail_error');
  }
  const remedy = remedyResult(result);
  if (remedy) return remedy;
  if (result && result.error) return errorResult(result, 'message_not_found');
  return {
    ok: true,
    account_kind: kind || emailAccountKind(result && result.account) || null,
    message: readMessage(result),
  };
}

async function executeMailTool(name, args = {}) {
  if (name === 'memda_mail_search') return mailSearch(args);
  if (name === 'memda_mail_read') return mailRead(args);
  return null;
}

module.exports = { executeMailTool, mailSearch, mailRead };
