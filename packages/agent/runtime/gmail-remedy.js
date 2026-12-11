'use strict';

// When live Gmail is off on THIS machine, the session must be told the ONE owner action that turns
// it on — and how stale Memda's copy of the owner's mail is. This module owns that wording.
//
// `buildGmailRemedy` is PURE: it reads the pool-status JSON (CTM's GET /api/pool/credentials/status)
// and the `owner_sent` email row and returns the remedy object. `attachGmailRemedy` is the async
// wrapper the MCP handler calls: it does a BEST-EFFORT pool read under a hard 1500 ms deadline and
// attaches `gmail.remedy` + `gmail.note`. Nothing here is behind a flag, the deadline
// failure is `pool_unknown` (never a throw), and the report is never blocked.

const { ctmBaseUrl } = require('../lib/ctm-endpoint');

// The pool read never blocks the capability report for longer than this.
const GMAIL_REMEDY_DEADLINE_MS = 1500;
const FALLBACK_SOURCE = 'memda-email-copy';

// The consumer Google domains — exactly the
// set skills/_bundled/gws-workspace/setup.js calls `personal` (its PERSONAL_GOOGLE_DOMAINS). An
// account on any other domain is a Workspace (`work`) account. The remedy and the MCP mail tools
// share this one rule so a caller can never be told two different kinds for one account.
const PERSONAL_GOOGLE_DOMAINS = Object.freeze(['gmail.com', 'googlemail.com']);

/** The kind of a Google account label: 'personal' | 'work', or null when the value is not an email. */
function emailAccountKind(value) {
  const email = String(value == null ? '' : value).trim().toLowerCase();
  const match = email.match(/^[^@\s]+@([^@\s]+)$/);
  if (!match) return null;
  return PERSONAL_GOOGLE_DOMAINS.includes(match[1]) ? 'personal' : 'work';
}

// The pool could not be read (or names no holder), so the ONE step is the page that shows where the
// accounts are and holds the Share switch -- never a guessed Setup path (agents can invent one).
const POOL_UNKNOWN_TEXT = "Live Gmail isn't on this machine, and I couldn't read which machine has your Google account. "
  + 'Open the Machines page, Google accounts: it shows where your accounts are, and its Share switch makes them work here.';

// The codes, owner actions and texts. The fallback sentence is appended to EVERY text.
const OWNER_ACTION = Object.freeze({
  share_off: 'turn_on_google_share',
  holder_reauth: 'reconnect_on_holder',
  share_refused: 'see_machines_page',
  share_pending: 'none',
  no_account_anywhere: 'connect_google',
  pool_unknown: 'connect_google',
});

function text(value) {
  return typeof value === 'string' ? value : '';
}

// The holder's name for the owner: the machine's displayName, else its instance id, else null.
// Self is displayName '' in the status payload, so the caller names self "this machine".
function holderName(machine) {
  if (!machine || typeof machine !== 'object') return null;
  const name = text(machine.displayName) || text(machine.instanceId);
  return name || null;
}

// The fallback names Memda's email copy and its newest row instant (ISO), or says there is
// none yet. `newest_at` is passed through verbatim — it is already the ISO string the owner_sent
// reading published, and the remedy must repeat it exactly.
//
// `hasCopy` distinguishes the two "no date" cases. When there is NO owner_sent row at all
// (the local-tools entry points, which never have one) the parenthetical is dropped entirely — "(no
// messages copied yet)" would be a claim about Memda's copy the tool path cannot make. A row that
// exists but carries a null `newest_at` keeps today's wording.
function fallbackTail(newestAt, hasCopy) {
  if (!hasCopy) return " Until then I can search Memda's copy of your email.";
  const stamp = text(newestAt);
  return stamp
    ? ` Until then I can search Memda's copy of your email (newest message ${stamp}).`
    : " Until then I can search Memda's copy of your email (no messages copied yet).";
}

// WHAT the holder holds, by kind — never
// an address. The pool payload attributes a label to no machine (pool-credentials.js status() emits
// `items:[{itemKey,label}]` for the whole group), so the labels are read as the holder's ONLY when
// exactly one machine reports `own_account`; with several holders (or no usable label) the group
// count is the honest fallback. `holder` is the peer machine named by share_off.
function holderAccountPhrase(group, holder) {
  const machines = Array.isArray(group && group.machines) ? group.machines : [];
  const holders = machines.filter((m) => m && m.state === 'own_account');
  const items = Array.isArray(group && group.items) ? group.items : [];
  if (holders.length === 1 && items.length) {
    const kinds = new Set();
    for (const item of items) {
      const kind = emailAccountKind(item && item.label);
      if (kind) kinds.add(kind);
    }
    if (kinds.size === 2) return 'your personal and work Google accounts';
    if (kinds.size === 1) return kinds.has('personal') ? 'your personal Google account' : 'your work Google account';
  }
  const count = Number(holder && holder.ownAccounts && holder.ownAccounts.google);
  if (Number.isFinite(count) && count >= 2) return `${count} of your Google accounts`;
  return 'your Google account';
}

// The ONE sentence that names a paused sync as the reason Memda's copy stopped. The
// job is paused only when the store disabled it on its own (`enabled=0` with an `auto_disabled*`
// reason); an owner-disabled job is left to the owner and says nothing here. Returns null — so the
// ordinary fallback tail is used — for a healthy job, no row, or no copy instant to name.
function gmailSyncSentence(sync, newestAt) {
  const paused = Boolean(sync) && Number(sync.enabled) === 0
    && typeof sync.paused_reason === 'string' && sync.paused_reason.startsWith('auto_disabled');
  const stamp = text(newestAt);
  if (!paused || !stamp) return null;
  const errorClass = text(sync.error_class) || 'unknown';
  return ` Memda's copy of your email stops at ${stamp} because Gmail sync on this machine is paused (${errorClass}).`;
}

// The google group's machine rows, or null when the payload is unreadable (`pool_unknown`).
function readGoogleGroup(pool) {
  if (!pool || typeof pool !== 'object') return null;
  const groups = Array.isArray(pool.groups) ? pool.groups : null;
  if (!groups) return null;
  const group = groups.find((g) => g && g.groupId === 'google');
  if (!group || typeof group !== 'object') return null;
  return group;
}

function buildGmailRemedy({ local, pool, emailCopy, sync } = {}) {
  const copy = emailCopy && typeof emailCopy === 'object' ? emailCopy : {};
  const newestAt = copy.newest_at == null ? null : copy.newest_at;
  const fallback = { source: FALLBACK_SOURCE, newest_at: newestAt };
  // When a local sync job is paused for an auto-disabled reason, ITS sentence explains the
  // stale copy and replaces the ordinary freshness tail; a healthy job or no row leaves the tail as-is.
  const tail = gmailSyncSentence(sync, newestAt) || fallbackTail(newestAt, emailCopy != null);
  const connectionState = text(local && local.connectionState) || 'unknown';

  const group = readGoogleGroup(pool);
  if (!group) {
    return {
      code: 'pool_unknown',
      owner_action: OWNER_ACTION.pool_unknown,
      holder: null,
      text: `${POOL_UNKNOWN_TEXT}${tail}`,
      fallback,
    };
  }

  // The FIRST row is always THIS machine (pool-credentials.js status()); every later row is a peer.
  const machines = Array.isArray(group.machines) ? group.machines : [];
  const self = machines.length ? machines[0] : null;
  const selfState = text(self && self.state);
  const others = machines.slice(1);
  const shared = group.shared === true;

  // A holder is a machine whose OWN account list is non-empty (`own_account` means count >= 1).
  // share_off names a PEER holder; holder_reauth considers every machine, self included.
  const holder = others.find((m) => m && m.state === 'own_account');
  // `googleReauth >= 1 && google === 0` -- the machine's only accounts need reconnecting.
  const needsReauth = (m) => Boolean(m && m.ownAccounts
    && Number(m.ownAccounts.googleReauth) >= 1 && m.ownAccounts.google === 0);
  // Self holds a live account yet local Gmail is unavailable: the fix is on this machine too.
  const selfHolds = Boolean(self && self.state === 'own_account');
  const reauthHolder = needsReauth(self) ? self : others.find(needsReauth);

  // Precedence: holder_reauth (self holds or needs it, or no peer holder is own_account) >
  // share_refused > share_pending > share_off > no_account_anywhere.
  let code; let holderName$;
  if (selfHolds || (!holder && reauthHolder)) {
    code = 'holder_reauth';
    holderName$ = (selfHolds || reauthHolder === self) ? 'this machine' : holderName(reauthHolder);
  } else if (selfState === 'cant_use') {
    code = 'share_refused';
    holderName$ = null;
  } else if (shared && selfState !== 'using_shared') {
    // Switch on but the account has not arrived -- even when a peer's count is unknown (older member).
    code = 'share_pending';
    holderName$ = null;
  } else if (!shared && holder) {
    code = 'share_off';
    holderName$ = holderName(holder);
  } else if (machines.length && machines.every((m) => m && m.state === 'no_account')) {
    // Only a known zero on EVERY machine supports "No machine has a Google account".
    code = 'no_account_anywhere';
    holderName$ = null;
  } else {
    // An unknown count, or self `using_shared` before the probe flips gmail.available: no claim.
    return {
      code: 'pool_unknown',
      owner_action: OWNER_ACTION.pool_unknown,
      holder: null,
      text: `${POOL_UNKNOWN_TEXT}${tail}`,
      fallback,
    };
  }

  const body = {
    // Name WHAT the holder holds by kind, never an address; "your Google account" (singular) is
    // only the last-resort wording when the payload attributes nothing readable to the holder.
    share_off: `Live Gmail isn't on this machine. ${holderName$} has ${holderAccountPhrase(group, holder)}. `
      + 'To use them here, turn on Share for Google accounts on the Machines page.',
    holder_reauth: `Your Google account on ${holderName$} needs reconnecting. `
      + `Reconnect it in Setup on ${holderName$}; with Share on, every machine heals.`,
    share_refused: `Google sharing reached this machine but was refused (${text(self && self.code) || 'unknown'}). `
      + 'Open the Machines page for details.',
    share_pending: `Google sharing is on; this machine has not received the account yet (${selfState || 'unknown'}).`,
    no_account_anywhere: 'No machine has a Google account. Connect Google in Setup → Integrations on one machine, then turn on Share.',
  }[code];

  return {
    code,
    owner_action: OWNER_ACTION[code],
    holder: holderName$,
    text: `${body}${tail}`,
    fallback,
  };
}

// The real pool read: CTM's status endpoint on loopback, via Node's global fetch. `signal` carries
// the caller's deadline, so an abort cancels the socket rather than leaving it to time out later.
function fetchPoolStatus(signal) {
  return fetch(`${ctmBaseUrl()}/api/pool/credentials/status`, { signal }).then((res) => res.json());
}

// One bounded, best-effort pool read. Never throws: a rejecting or hanging fetch resolves to
// null, which `buildGmailRemedy` reads as `pool_unknown`. Shared by `attachGmailRemedy` and
// `noLocalGoogleAccountResult`.
async function readPoolStatus({ fetchStatus = fetchPoolStatus, deadlineMs = GMAIL_REMEDY_DEADLINE_MS } = {}) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  try {
    return await Promise.race([
      Promise.resolve().then(() => fetchStatus(controller ? controller.signal : undefined)),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
          if (controller) {
            try { controller.abort(); } catch { /* expected: an aborted fetch is the deadline firing; the socket may already be closed */ }
          }
          reject(new Error('gmail_remedy_pool_deadline'));
        }, deadlineMs);
      }),
    ]);
  } catch {
    return null; // expected: a failed or timed-out pool read is `pool_unknown`, never a throw
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// The local-tools entry points call this when this machine has ZERO configured
// Google accounts and the caller did not ask for source:"macos". It returns the same remedy text
// `memda_live_capabilities` attaches, so the session hears the ONE owner action (turn on Share for
// Google accounts on the Machines page) instead of the macOS-Mail "no longer supported" text. Never
// throws. `emailCopy` may be supplied by a caller that already has an owner_sent row; the mail-tool
// path passes none, so the fallback sentence drops the freshness parenthetical.
async function noLocalGoogleAccountResult(action, shape = {}, { fetchStatus = fetchPoolStatus, emailCopy = null } = {}) {
  let pool = null;
  try {
    pool = await readPoolStatus({ fetchStatus });
  } catch {
    pool = null; // expected: readPoolStatus never throws; keep the tool result total anyway
  }
  const remedy = buildGmailRemedy({
    local: { available: false, connectionState: 'disabled', usableAccounts: 0 },
    pool,
    emailCopy,
  });
  return {
    ...shape,
    error: remedy.text,
    needs_clarification: false,
    fallback_required: true,
    remedy,
    retry_hints: ['Tell the user the one step in remedy.text; meanwhile search Memda\'s email copy (search_memories source:"email") and say how fresh it is.'],
  };
}

// The whole pool lookup is best-effort. A missing/invalid caps object, an already-available
// Gmail, a rejecting or hanging fetch — none of them throw; the report is returned either way.
async function attachGmailRemedy(caps, { fetchStatus = fetchPoolStatus, deadlineMs = GMAIL_REMEDY_DEADLINE_MS } = {}) {
  const gmail = caps && caps.capabilities ? caps.capabilities.gmail : null;
  if (!gmail || typeof gmail !== 'object' || gmail.available) return caps;

  const pool = await readPoolStatus({ fetchStatus, deadlineMs });

  const emailCopy = Array.isArray(caps.owner_sent)
    // The capability report always measures the email copy: no `email` row there means nothing has
    // been copied yet, so it reads "no messages copied yet" (a null newest_at), never the unmeasured form.
    ? (caps.owner_sent.find((row) => row && row.source === 'email') || { source: 'email', newest_at: null })
    : null;
  gmail.remedy = buildGmailRemedy({ local: gmail, pool, emailCopy, sync: gmail.sync });
  gmail.note = gmail.remedy.text;
  return caps;
}

module.exports = {
  buildGmailRemedy,
  attachGmailRemedy,
  noLocalGoogleAccountResult,
  GMAIL_REMEDY_DEADLINE_MS,
  // The ONE account-kind rule (consumer Google domain = personal, else work) is shared with the
  // MCP mail tools (runtime/mcp-mail-tools.js) so a caller can never be told two different kinds.
  PERSONAL_GOOGLE_DOMAINS,
  emailAccountKind,
};
