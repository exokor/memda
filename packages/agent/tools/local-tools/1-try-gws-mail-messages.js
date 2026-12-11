// @a4-section local-tools/1-try-gws-mail-messages -- moved verbatim from ../local-tools.js (V lines 1136-1752) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let GMAIL_BASE, _attachGwsClarificationForEmpty, _attachGwsMeta, _base64UrlEncode, _buildGmailRaw,
  _composeRfc2822Message, _fetchGmailMessage, _gmailHeaders, _gmailLabelForMailbox, _gmailMessageRef,
  _gmailMessageToMailResult, _gmailQuote, _gmailSearchMailboxClause, _googleRest, _googleWorkspaceApiRequest,
  _gwsScopeExtra, _gwsUnavailableAccountResult, _gwsUnavailableSummary, _parseEmailAddress,
  _parseEmailAddressList, _parseGmailMessageRef, _resolveDownloadOutputPath, _resolveGwsMailAccountScope,
  _sanitizeMailHeaderValue, _shouldTryGwsMail, _syncGwsMailAccountAlerts, _verifyGmailMessageSent, fs;
srv.$mirrors({
  GMAIL_BASE: (v) => { GMAIL_BASE = v; },
  _attachGwsClarificationForEmpty: (v) => { _attachGwsClarificationForEmpty = v; },
  _attachGwsMeta: (v) => { _attachGwsMeta = v; }, _base64UrlEncode: (v) => { _base64UrlEncode = v; },
  _buildGmailRaw: (v) => { _buildGmailRaw = v; },
  _composeRfc2822Message: (v) => { _composeRfc2822Message = v; },
  _fetchGmailMessage: (v) => { _fetchGmailMessage = v; }, _gmailHeaders: (v) => { _gmailHeaders = v; },
  _gmailLabelForMailbox: (v) => { _gmailLabelForMailbox = v; },
  _gmailMessageRef: (v) => { _gmailMessageRef = v; },
  _gmailMessageToMailResult: (v) => { _gmailMessageToMailResult = v; },
  _gmailQuote: (v) => { _gmailQuote = v; },
  _gmailSearchMailboxClause: (v) => { _gmailSearchMailboxClause = v; },
  _googleRest: (v) => { _googleRest = v; },
  _googleWorkspaceApiRequest: (v) => { _googleWorkspaceApiRequest = v; },
  _gwsScopeExtra: (v) => { _gwsScopeExtra = v; },
  _gwsUnavailableAccountResult: (v) => { _gwsUnavailableAccountResult = v; },
  _gwsUnavailableSummary: (v) => { _gwsUnavailableSummary = v; },
  _parseEmailAddress: (v) => { _parseEmailAddress = v; },
  _parseEmailAddressList: (v) => { _parseEmailAddressList = v; },
  _parseGmailMessageRef: (v) => { _parseGmailMessageRef = v; },
  _resolveDownloadOutputPath: (v) => { _resolveDownloadOutputPath = v; },
  _resolveGwsMailAccountScope: (v) => { _resolveGwsMailAccountScope = v; },
  _sanitizeMailHeaderValue: (v) => { _sanitizeMailHeaderValue = v; },
  _shouldTryGwsMail: (v) => { _shouldTryGwsMail = v; },
  _syncGwsMailAccountAlerts: (v) => { _syncGwsMailAccountAlerts = v; },
  _verifyGmailMessageSent: (v) => { _verifyGmailMessageSent = v; }, fs: (v) => { fs = v; },
});
// @a4-prelude-end

async function _tryGwsMailMessages(input = {}) {
  if (!_shouldTryGwsMail(input)) return null;
  const scope = _resolveGwsMailAccountScope(input.account);
  _syncGwsMailAccountAlerts(scope, 'list recent email');
  const accounts = scope.usable;
  if (!scope.configured.length) return null;
  if (!accounts.length) return _gwsUnavailableAccountResult(scope, 'listing recent email');
  const limit = Math.max(1, Math.min(Number(input.limit) || 50, 100));
  const days = Math.max(1, Math.ceil((Number(input.hours_back) || 24) / 24));
  const label = _gmailLabelForMailbox(input.mailbox);
  const qParts = [`newer_than:${days}d`];
  if (!label) qParts.push('in:anywhere');
  const messages = [];
  const errors = [];
  for (const acct of accounts) {
    try {
      const query = { q: qParts.join(' '), maxResults: limit };
      if (label) query.labelIds = [label];
      const listed = await _googleRest(acct, {
        method: 'GET',
        url: `${GMAIL_BASE}/users/me/messages`,
        query,
      });
      for (const ref of (listed.messages || []).slice(0, limit)) {
        const msg = await _fetchGmailMessage(acct, ref.id, false);
        messages.push(_gmailMessageToMailResult(msg, acct, false));
      }
    } catch (err) {
      errors.push(`${acct.email}: ${err.message}`);
    }
  }
  if (errors.length === accounts.length) throw new Error(errors.join('; '));
  messages.sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
  return _attachGwsMeta({
    count: Math.min(messages.length, limit),
    messages: messages.slice(0, limit),
    warnings: errors.length ? errors : undefined,
  }, accounts, _gwsScopeExtra(scope));
}

async function _tryGwsMailRead(input = {}) {
  if (!_shouldTryGwsMail(input)) return null;
  const parsed = _parseGmailMessageRef(input.message_id);
  const accountFilter = parsed?.email || input.account;
  const scope = _resolveGwsMailAccountScope(accountFilter);
  _syncGwsMailAccountAlerts(scope, 'read Gmail messages');
  const accounts = scope.usable;
  if (!scope.configured.length) return null;
  if (!accounts.length) return _gwsUnavailableAccountResult(scope, 'reading this Gmail message');
  const id = parsed?.id || input.message_id;
  let lastError = null;
  for (const acct of accounts) {
    try {
      const msg = await _fetchGmailMessage(acct, id, true);
      return _attachGwsMeta(_gmailMessageToMailResult(msg, acct, true), [acct], _gwsScopeExtra(scope));
    } catch (err) {
      lastError = err;
    }
  }
  return _attachGwsMeta({ error: lastError?.message || 'Gmail message not found' }, accounts, _gwsScopeExtra(scope));
}

function _buildGmailSearchQuery({ query, subject, sender, mailbox, days_back = 30 }) {
  const parts = [];
  const searchTerm = subject || query || '';
  if (subject) parts.push(`subject:${_gmailQuote(subject)}`);
  else if (searchTerm) parts.push(searchTerm);
  if (sender) parts.push(`from:${sender}`);
  parts.push(`newer_than:${Math.max(1, Math.floor(Number(days_back) || 30))}d`);
  parts.push(_gmailSearchMailboxClause(mailbox));
  return parts.join(' ').trim();
}

async function _tryGwsMailSearch(input = {}) {
  if (!_shouldTryGwsMail(input)) return null;
  const scope = _resolveGwsMailAccountScope(input.account);
  _syncGwsMailAccountAlerts(scope, 'search email');
  const accounts = scope.usable;
  if (!scope.configured.length) return null;
  if (!accounts.length) return _gwsUnavailableAccountResult(scope, 'searching email');
  const limit = Math.max(1, Math.min(Number(input.limit) || 20, 50));
  const q = _buildGmailSearchQuery(input);
  const messages = [];
  const errors = [];
  for (const acct of accounts) {
    try {
      const listed = await _googleRest(acct, {
        method: 'GET',
        url: `${GMAIL_BASE}/users/me/messages`,
        query: { q, maxResults: limit },
      });
      for (const ref of (listed.messages || []).slice(0, limit)) {
        const msg = await _fetchGmailMessage(acct, ref.id, !!input.include_content);
        messages.push(_gmailMessageToMailResult(msg, acct, !!input.include_content));
      }
    } catch (err) {
      errors.push(`${acct.email}: ${err.message}`);
    }
  }
  if (errors.length === accounts.length) throw new Error(errors.join('; '));
  messages.sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
  const result = _attachGwsMeta({
    count: Math.min(messages.length, limit),
    messages: messages.slice(0, limit),
    search_method: 'gws_gmail',
    query: q,
    warnings: errors.length ? errors : undefined,
  }, accounts, _gwsScopeExtra(scope));
  if (result.count === 0 && (input.query || input.subject || input.sender)) {
    result.retry_hints = [
      'Gmail API returned no matches. Try shorter keywords or increase days_back.',
      'Use mailbox="all" to search all Gmail labels.',
    ];
  }
  return _attachGwsClarificationForEmpty(result, scope);
}

function _replySubject(subject) {
  const value = _sanitizeMailHeaderValue(subject || '(no subject)');
  return /^re:/i.test(value) ? value : `Re: ${value}`;
}

function _appendReference(existing, messageId) {
  const cleaned = _sanitizeMailHeaderValue(existing);
  const id = _sanitizeMailHeaderValue(messageId);
  if (!id) return cleaned;
  const refs = cleaned ? cleaned.split(/\s+/) : [];
  if (!refs.includes(id)) refs.push(id);
  return refs.join(' ');
}

function _deriveGmailReplyEnvelope(msg, accountRecord, input = {}) {
  const headers = _gmailHeaders(msg);
  const accountEmail = _parseEmailAddress(accountRecord.email);
  const replyTo = _parseEmailAddressList(headers['reply-to']);
  const from = _parseEmailAddressList(headers.from);
  const originalTo = _parseEmailAddressList(headers.to);
  const originalCc = _parseEmailAddressList(headers.cc);
  const primary = (replyTo.length ? replyTo : from).filter(addr => addr !== accountEmail);
  let to = primary;
  if (!to.length) {
    to = originalTo.filter(addr => addr !== accountEmail);
  }
  const cc = [
    ...originalTo,
    ...originalCc,
    ..._parseEmailAddressList(Array.isArray(input.cc) ? input.cc.join(',') : input.cc),
  ].filter(addr => addr !== accountEmail && !to.includes(addr));
  const bcc = _parseEmailAddressList(Array.isArray(input.bcc) ? input.bcc.join(',') : input.bcc)
    .filter(addr => addr !== accountEmail);
  const rfcMessageId = _sanitizeMailHeaderValue(headers['message-id']);
  if (!rfcMessageId) throw new Error('Original Gmail message is missing Message-ID; cannot build a standards-compliant reply.');
  if (!to.length) throw new Error('Could not derive a reply recipient from the original Gmail message.');

  const subject = _replySubject(input.subject || headers.subject);
  const references = _appendReference(headers.references, rfcMessageId);
  const rawMessage = _composeRfc2822Message({
    from: accountRecord.email,
    to,
    cc,
    bcc,
    subject,
    extraHeaders: [`In-Reply-To: ${rfcMessageId}`, `References: ${references}`],
    body: String(input.body || ''),
  });
  return {
    to,
    cc: [...new Set(cc)],
    bcc: [...new Set(bcc)],
    subject,
    inReplyTo: rfcMessageId,
    references,
    threadId: msg.threadId || null,
    rawMessage,
    raw: _base64UrlEncode(rawMessage),
  };
}


async function _tryGwsMailSend(input = {}) {
  if (!_shouldTryGwsMail(input)) return null;
  const scope = _resolveGwsMailAccountScope(input.account);
  _syncGwsMailAccountAlerts(scope, 'send email');
  const accounts = scope.usable;
  if (!scope.configured.length) return null;
  if (!accounts.length) {
    const unavailableResult = _gwsUnavailableAccountResult(scope, 'sending email');
    return _attachGwsMeta({
      sent: false,
      error: unavailableResult.error,
      needs_clarification: true,
      clarification_question: `Which email account should I send from? ${unavailableResult.error}`,
    }, [], _gwsScopeExtra(scope));
  }
  if (!input.account && accounts.length > 1) {
    return _attachGwsMeta({
      sent: false,
      error: 'Multiple Google mail accounts are configured. Pass account to choose the sender.',
      available_accounts: accounts.map(a => a.email),
    }, accounts, _gwsScopeExtra(scope));
  }
  const acct = accounts[0];
  const { raw } = _buildGmailRaw({
    from: acct.email,
    to: input.to,
    cc: input.cc,
    bcc: input.bcc,
    subject: input.subject || '',
    body: input.body || '',
  });
  const result = await _googleRest(acct, {
    method: 'POST',
    url: `${GMAIL_BASE}/users/me/messages/send`,
    body: { raw },
    timeout: 45000,
  });
  const sentId = result?.id || result?.message?.id || result?.messageId || null;
  const verification = !result?.error
    ? await _verifyGmailMessageSent(acct, sentId)
    : { ok: false, source: 'gmail.messages.get', reason: 'gmail_send_failed' };
  return _attachGwsMeta({
    sent: !result?.error,
    verified: verification.ok === true,
    verification,
    output: result,
    account: acct.email,
    gmailMessageId: sentId,
    messageId: sentId ? _gmailMessageRef(acct.email, sentId) : null,
  }, [acct], _gwsScopeExtra(scope));
}

async function _tryGwsMailReply(input = {}) {
  if (!_shouldTryGwsMail(input)) {
    return {
      sent: false,
      error: 'mail_reply requires Google Workspace/Gmail so the source threadId and RFC reply headers can be preserved. Retry without source:"macos".',
      source: 'google_workspace',
    };
  }
  const messageId = input.message_id || input.reply_to_message_id || input.replyToMessageId;
  const parsed = _parseGmailMessageRef(messageId);
  const accountFilter = parsed?.email || input.account;
  const scope = _resolveGwsMailAccountScope(accountFilter);
  _syncGwsMailAccountAlerts(scope, 'reply to Gmail');
  const accounts = scope.usable;
  if (!scope.configured.length) return null;
  if (!accounts.length) {
    const unavailableResult = _gwsUnavailableAccountResult(scope, 'replying to this Gmail message');
    return _attachGwsMeta({
      sent: false,
      error: unavailableResult.error,
      needs_clarification: true,
      clarification_question: `Which email account should I reply from? ${unavailableResult.error}`,
    }, [], _gwsScopeExtra(scope));
  }
  if (!parsed && !input.account && accounts.length > 1) {
    return _attachGwsMeta({
      sent: false,
      error: 'Multiple Google mail accounts are configured. Pass a gmail:<account>:<id> message_id or account to choose the reply source.',
      available_accounts: accounts.map(a => a.email),
    }, accounts, _gwsScopeExtra(scope));
  }
  const id = parsed?.id || messageId;
  if (!id) {
    return _attachGwsMeta({
      sent: false,
      error: 'mail_reply requires message_id from mail_search or mail_read.',
    }, accounts, _gwsScopeExtra(scope));
  }

  let lastError = null;
  for (const acct of accounts) {
    try {
      const msg = await _fetchGmailMessage(acct, id, false);
      const reply = _deriveGmailReplyEnvelope(msg, acct, input);
      const requestBody = {
        raw: reply.raw,
        threadId: reply.threadId,
      };
      if (input.dry_run) {
        return _attachGwsMeta({
          sent: false,
          dry_run: true,
          account: acct.email,
          messageId: _gmailMessageRef(acct.email, id),
          gmailMessageId: id,
          threadId: reply.threadId,
          to: reply.to,
          cc: reply.cc,
          bcc: reply.bcc,
          subject: reply.subject,
          inReplyTo: reply.inReplyTo,
          references: reply.references,
          raw_preview: reply.rawMessage.slice(0, 2000),
        }, [acct], _gwsScopeExtra(scope));
      }
      const result = await _googleRest(acct, {
        method: 'POST',
        url: `${GMAIL_BASE}/users/me/messages/send`,
        body: requestBody,
        timeout: 45000,
      });
      const sentId = result?.id || result?.message?.id || result?.messageId || null;
      const verification = !result?.error
        ? await _verifyGmailMessageSent(acct, sentId, { threadId: reply.threadId })
        : { ok: false, source: 'gmail.messages.get', reason: 'gmail_reply_failed' };
      return _attachGwsMeta({
        sent: !result?.error,
        verified: verification.ok === true,
        verification,
        reply: true,
        output: result,
        account: acct.email,
        messageId: _gmailMessageRef(acct.email, id),
        gmailMessageId: id,
        sentMessageId: sentId ? _gmailMessageRef(acct.email, sentId) : null,
        gmailSentMessageId: sentId,
        threadId: result?.threadId || reply.threadId,
        to: reply.to,
        cc: reply.cc,
        bcc: reply.bcc,
        subject: reply.subject,
        inReplyTo: reply.inReplyTo,
      }, [acct], _gwsScopeExtra(scope));
    } catch (err) {
      lastError = err;
    }
  }

  return _attachGwsMeta({
    sent: false,
    error: lastError?.message || 'Gmail reply failed',
    fallback_required: false,
  }, accounts, _gwsScopeExtra(scope));
}

function _attachGwsDriveMeta(result, accounts, scope = {}) {
  const scopeExtra = {
    google_workspace_account_scope: {
      requested: scope.requested || null,
      configured_accounts: (scope.configured || []).map(s => s.public.email),
      matched_accounts: (scope.matched || []).map(s => s.public.email),
      searched_accounts: (scope.usable || []).map(a => a.email),
      unavailable_accounts: scope.unavailable || [],
    },
    unavailable_accounts: scope.unavailable || [],
  };
  return {
    ...result,
    drive_provider: 'google_workspace',
    source: 'google_workspace',
    accounts: accounts.map(a => a.email),
    ...scopeExtra,
  };
}

function _gwsDriveUnavailableAccountResult(scope, action) {
  _syncGwsMailAccountAlerts(scope, action);
  const unavailable = _gwsUnavailableSummary(scope.unavailable);
  const requested = scope.requested ? ` matching "${scope.requested}"` : '';
  const message = unavailable
    ? `No usable Google Workspace account${requested} is available. Unavailable account(s): ${unavailable}.`
    : `No configured Google Workspace account${requested} is available.`;
  return _attachGwsDriveMeta({
    count: 0,
    files: [],
    error: message,
    fallback_required: true,
    needs_clarification: true,
    clarification_question: `Which Google account should I use for ${action}? ${message}`,
    retry_hints: [
      'Reconnect the unavailable Google account in Memda Integrations, then retry the Drive request.',
      'If the target file is an email attachment, use mail_attachments/mail_attachment_download instead of Drive.',
    ],
  }, [], scope);
}

function _driveFileRef(email, id) {
  return `drive:${String(email || '').toLowerCase()}:${id}`;
}

function _parseDriveFileRef(fileId) {
  const match = String(fileId || '').match(/^drive:([^:]+):(.+)$/i);
  if (!match) return null;
  return { email: match[1].toLowerCase(), id: match[2] };
}

function _escapeDriveQueryLiteral(value) {
  return String(value || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function _buildDriveSearchQuery(input = {}) {
  const clauses = [];
  const query = String(input.query || '').trim();
  if (query) {
    const literal = _escapeDriveQueryLiteral(query);
    clauses.push(`(name contains '${literal}' or fullText contains '${literal}')`);
  }
  if (input.mime_type) {
    clauses.push(`mimeType = '${_escapeDriveQueryLiteral(input.mime_type)}'`);
  }
  if (!input.include_trashed) clauses.push('trashed = false');
  return clauses.length ? clauses.join(' and ') : 'trashed = false';
}

function _normalizeDriveFile(file, accountRecord) {
  return {
    fileId: _driveFileRef(accountRecord.email, file.id),
    id: file.id,
    account: accountRecord.email,
    name: file.name || '',
    mimeType: file.mimeType || '',
    modifiedTime: file.modifiedTime || null,
    webViewLink: file.webViewLink || null,
    size: file.size ? Number(file.size) : null,
    owners: (file.owners || []).map(o => ({
      displayName: o.displayName || '',
      emailAddress: o.emailAddress || '',
    })),
  };
}

function _isGoogleWorkspaceDocumentMime(mimeType) {
  return String(mimeType || '').startsWith('application/vnd.google-apps.');
}

function _driveExportMimeTypeFor(mimeType, requested) {
  if (requested) return requested;
  switch (mimeType) {
    case 'application/vnd.google-apps.document':
      return 'text/plain';
    case 'application/vnd.google-apps.spreadsheet':
      return 'text/csv';
    case 'application/vnd.google-apps.presentation':
      return 'text/plain';
    case 'application/vnd.google-apps.drawing':
      return 'image/png';
    default:
      return null;
  }
}

function _isTextLikeMime(mimeType) {
  return /^text\//i.test(mimeType || '') ||
    /(?:json|xml|csv|javascript|x-yaml|yaml)$/i.test(mimeType || '');
}

async function _driveGetMetadata(accountRecord, fileId) {
  const url = new URL(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`);
  url.searchParams.set('fields', 'id,name,mimeType,modifiedTime,owners(displayName,emailAddress),webViewLink,size');
  url.searchParams.set('supportsAllDrives', 'true');
  return _googleWorkspaceApiRequest(accountRecord, url, { timeout: 30000 });
}

async function driveSearch(input = {}) {
  const scope = _resolveGwsMailAccountScope(input.account);
  _syncGwsMailAccountAlerts(scope, 'search Google Drive');
  const accounts = scope.usable;
  if (!scope.configured.length) {
    return _attachGwsDriveMeta({
      count: 0,
      files: [],
      error: 'No Google Workspace accounts are configured. Connect Google Workspace in Memda Integrations first.',
      needs_clarification: true,
    }, [], scope);
  }
  if (!accounts.length) return _gwsDriveUnavailableAccountResult(scope, 'searching Google Drive');
  const limit = Math.max(1, Math.min(Number(input.limit) || 20, 50));
  const q = _buildDriveSearchQuery(input);
  const files = [];
  const errors = [];
  for (const acct of accounts) {
    try {
      const url = new URL('https://www.googleapis.com/drive/v3/files');
      url.searchParams.set('q', q);
      url.searchParams.set('pageSize', String(limit));
      url.searchParams.set('orderBy', input.order_by || 'modifiedTime desc');
      url.searchParams.set('fields', 'files(id,name,mimeType,modifiedTime,owners(displayName,emailAddress),webViewLink,size),nextPageToken');
      url.searchParams.set('supportsAllDrives', 'true');
      url.searchParams.set('includeItemsFromAllDrives', 'true');
      const result = await _googleWorkspaceApiRequest(acct, url, { timeout: 45000 });
      for (const file of (result.files || [])) files.push(_normalizeDriveFile(file, acct));
    } catch (err) {
      errors.push(`${acct.email}: ${err.message}`);
    }
  }
  files.sort((a, b) => new Date(b.modifiedTime || 0) - new Date(a.modifiedTime || 0));
  if (errors.length === accounts.length) {
    return _attachGwsDriveMeta({
      count: 0,
      files: [],
      error: `Google Drive search failed: ${errors.join('; ')}`,
      fallback_required: true,
    }, accounts, scope);
  }
  return _attachGwsDriveMeta({
    count: Math.min(files.length, limit),
    files: files.slice(0, limit),
    query: q,
    warnings: errors.length ? errors : undefined,
    next_step: files.length ? 'Use drive_read with fileId to read or export a file.' : 'No Drive files matched. Try a shorter query or a different account.',
  }, accounts, scope);
}

async function driveRead(input = {}) {
  // platform seam: the owner-only file mode comes from the shared primitive, never as a raw
  // POSIX octal literal — a raw mode is exactly what tools/platform-seam-lint.js counts.
  const { OWNER_FILE_MODE } = require('@memda/shared/platform/secure-fs.js');
  const parsed = _parseDriveFileRef(input.file_id);
  const accountFilter = parsed?.email || input.account;
  const scope = _resolveGwsMailAccountScope(accountFilter);
  _syncGwsMailAccountAlerts(scope, 'read Google Drive files');
  const accounts = scope.usable;
  if (!scope.configured.length) {
    return _attachGwsDriveMeta({
      error: 'No Google Workspace accounts are configured. Connect Google Workspace in Memda Integrations first.',
      needs_clarification: true,
    }, [], scope);
  }
  if (!accounts.length) return _gwsDriveUnavailableAccountResult(scope, 'reading Google Drive files');
  const fileId = parsed?.id || input.file_id;
  let lastError = null;
  for (const acct of accounts) {
    try {
      const metadata = await _driveGetMetadata(acct, fileId);
      const normalized = _normalizeDriveFile(metadata, acct);
      if (input.metadata_only) {
        return _attachGwsDriveMeta({ file: normalized }, [acct], scope);
      }
      const maxBytes = Math.max(1024, Math.min(Number(input.max_bytes) || 1024 * 1024, 5 * 1024 * 1024));
      let url;
      let outputMime = metadata.mimeType || '';
      if (_isGoogleWorkspaceDocumentMime(metadata.mimeType)) {
        outputMime = _driveExportMimeTypeFor(metadata.mimeType, input.export_mime_type);
        if (!outputMime) {
          return _attachGwsDriveMeta({
            file: normalized,
            error: `Drive file type ${metadata.mimeType} needs an explicit export_mime_type.`,
          }, [acct], scope);
        }
        url = new URL(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/export`);
        url.searchParams.set('mimeType', outputMime);
      } else {
        if (!input.output_path && !_isTextLikeMime(metadata.mimeType)) {
          return _attachGwsDriveMeta({
            file: normalized,
            contentType: metadata.mimeType || 'application/octet-stream',
            bytes: metadata.size ? Number(metadata.size) : null,
            needs_output_path: true,
            error: 'Drive file content is binary. Pass output_path to save it locally.',
          }, [acct], scope);
        }
        url = new URL(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`);
        url.searchParams.set('alt', 'media');
        url.searchParams.set('supportsAllDrives', 'true');
      }
      const response = await _googleWorkspaceApiRequest(acct, url, {
        responseType: 'buffer',
        timeout: 60000,
        maxBuffer: Math.max(maxBytes, 20 * 1024 * 1024),
      });
      const contentType = response.contentType || outputMime;
      if (input.output_path || !_isTextLikeMime(contentType)) {
        if (!input.output_path && !_isTextLikeMime(contentType)) {
          return _attachGwsDriveMeta({
            file: normalized,
            export_mime_type: outputMime,
            contentType,
            bytes: response.buffer.length,
            needs_output_path: true,
            error: 'Drive file content is binary. Pass output_path to save it locally.',
          }, [acct], scope);
        }
        const outputPath = _resolveDownloadOutputPath({
          outputPath: input.output_path,
          filename: metadata.name || fileId,
          overwrite: !!input.overwrite,
        });
        fs.writeFileSync(outputPath, response.buffer, { mode: OWNER_FILE_MODE, flag: input.overwrite ? 'w' : 'wx' });
        return _attachGwsDriveMeta({
          file: normalized,
          saved: true,
          path: outputPath,
          bytes: response.buffer.length,
          export_mime_type: outputMime,
          contentType,
        }, [acct], scope);
      }
      const text = response.buffer.toString('utf8');
      return _attachGwsDriveMeta({
        file: normalized,
        content: text.slice(0, maxBytes),
        truncated: Buffer.byteLength(text, 'utf8') > maxBytes,
        bytes: response.buffer.length,
        export_mime_type: outputMime,
        contentType,
      }, [acct], scope);
    } catch (err) {
      lastError = err;
    }
  }
  return _attachGwsDriveMeta({
    error: lastError?.message || 'Google Drive file not found',
    fallback_required: true,
  }, accounts, scope);
}

// ── Shell execution (expanded allowlist) ──

/**
 * Shell escape a single argument for safe interpolation.
 */
function shellEscape(arg) {
  if (/^[a-zA-Z0-9._\-\/=:@]+$/.test(arg)) return arg;
  return "'" + arg.replace(/'/g, "'\\''") + "'";
}
// @a4-epilogue-begin
srv.$provide({
  get _tryGwsMailMessages() { return _tryGwsMailMessages; }, get _tryGwsMailRead() { return _tryGwsMailRead; },
  get _tryGwsMailSearch() { return _tryGwsMailSearch; },
  get _deriveGmailReplyEnvelope() { return _deriveGmailReplyEnvelope; },
  get _tryGwsMailSend() { return _tryGwsMailSend; }, get _tryGwsMailReply() { return _tryGwsMailReply; },
  get _buildDriveSearchQuery() { return _buildDriveSearchQuery; },
  get _isGoogleWorkspaceDocumentMime() { return _isGoogleWorkspaceDocumentMime; },
  get _driveExportMimeTypeFor() { return _driveExportMimeTypeFor; }, get driveSearch() { return driveSearch; },
  get driveRead() { return driveRead; }, get shellEscape() { return shellEscape; },
}, 'ffffffffffff');
}; // @a4-epilogue-end
