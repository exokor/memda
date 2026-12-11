'use strict';

const crypto = require('node:crypto');
const { buildProjectionManifest } = require('./memda-history-projection');

const MATERIALIZATION_SCHEMA_VERSION = 1;
const DEFAULT_MAX_MATERIALIZATION_ROWS = 50_000;
const DEFAULT_MAX_MATERIALIZATION_BYTES = 64 * 1024 * 1024;

function materializationError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  if (details !== undefined) error.details = details;
  return error;
}

function stringValue(value) {
  return value == null ? '' : String(value);
}

function messageText(message) {
  const value = message?.text !== undefined ? message.text : message?.content;
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return stringValue(value);
  return value.map((part) => {
    if (typeof part === 'string') return part;
    return part?.text || part?.content || '';
  }).join('');
}

function sourceIdentity(message) {
  const metadata = message?.metadata && typeof message.metadata === 'object' ? message.metadata : {};
  return stringValue(
    message?.uuid
    || message?.message_uuid
    || message?.messageId
    || metadata.uuid
    || metadata.messageUuid
    || metadata.message_uuid
    || metadata.sourceKey
    || metadata.source_key
    || metadata.providerEventId
    || metadata.provider_event_id,
  ).trim();
}

function displayParentIdentity(message) {
  if (Object.prototype.hasOwnProperty.call(message || {}, 'displayParentUuid')) {
    return stringValue(message.displayParentUuid).trim();
  }
  return stringValue(message?.parentUuid || message?.parent_uuid).trim();
}

function payloadHash(message) {
  return crypto.createHash('sha256').update(JSON.stringify({
    role: stringValue(message?.role),
    text: messageText(message),
    parent: displayParentIdentity(message),
  })).digest('hex');
}

function sourceAliases(message, ordinal) {
  const metadata = message?.metadata && typeof message.metadata === 'object' ? message.metadata : {};
  const extra = metadata.source_message_ids || metadata.sourceMessageIds || [];
  const ids = [sourceIdentity(message), ...(Array.isArray(extra) ? extra : [])]
    .map((value) => stringValue(value).trim())
    .filter(Boolean);
  const seen = new Set();
  return ids.filter((id) => !seen.has(id) && seen.add(id)).map((sourceMessageId) => ({
    source_message_id: sourceMessageId,
    source_role: stringValue(message?.role),
    source_ordinal: ordinal,
    payload_hash: payloadHash(message),
  }));
}

function nearestUserAncestor(message, byIdentity) {
  let current = displayParentIdentity(message);
  const seen = new Set();
  while (current && !seen.has(current)) {
    seen.add(current);
    const ancestor = byIdentity.get(current);
    if (!ancestor) return null;
    if (String(ancestor.message.role || '') === 'user') return current;
    current = displayParentIdentity(ancestor.message);
  }
  return null;
}

function nearestConversationItemAncestor(message, byIdentity) {
  let current = displayParentIdentity(message);
  const seen = new Set();
  while (current && !seen.has(current)) {
    seen.add(current);
    const ancestor = byIdentity.get(current);
    if (!ancestor) return null;
    const role = String(ancestor.message.role || '');
    if (role === 'user' || role === 'assistant') return { role, source_message_id: current };
    current = displayParentIdentity(ancestor.message);
  }
  return null;
}

function isPartialNarration(message) {
  return String(message?.role || '') === 'assistant'
    && message?.metadata?.partial === true;
}

function validateAliasOwnership(turns) {
  const owners = new Map();
  for (const turn of turns) {
    const items = [{ itemType: 'turn', source: turn.source_message_id, aliases: turn.source_aliases }]
      .concat(turn.attempts.map((attempt) => ({
        itemType: 'attempt', source: attempt.source_message_id, aliases: attempt.source_aliases,
      })));
    for (const item of items) {
      for (const alias of item.aliases) {
        const prior = owners.get(alias.source_message_id);
        const owner = `${item.itemType}:${item.source}`;
        if (prior && prior !== owner) {
          throw materializationError(
            'canonical_source_identity_conflict',
            `Durable source identity ${alias.source_message_id} belongs to multiple conversation items`,
            { source_message_id: alias.source_message_id, owners: [prior, owner] },
          );
        }
        owners.set(alias.source_message_id, owner);
      }
    }
  }
}

function buildConversationMaterialization(messages, {
  sessionId,
  title = '',
  projectionEpoch = 1,
  maxRows = DEFAULT_MAX_MATERIALIZATION_ROWS,
  maxEstimatedBytes = DEFAULT_MAX_MATERIALIZATION_BYTES,
} = {}) {
  if (!sessionId) {
    throw materializationError('canonical_session_id_required', 'Conversation materialization requires sessionId');
  }
  const rows = Array.isArray(messages) ? messages : [];
  const rowLimit = Math.max(1, Number(maxRows) || DEFAULT_MAX_MATERIALIZATION_ROWS);
  if (rows.length > rowLimit) {
    throw materializationError(
      'canonical_source_too_large',
      `Conversation transcript has ${rows.length} rows; the materialization limit is ${rowLimit}`,
      { limit_kind: 'rows', actual: rows.length, limit: rowLimit },
    );
  }
  const byteLimit = Math.max(1, Number(maxEstimatedBytes) || DEFAULT_MAX_MATERIALIZATION_BYTES);
  let estimatedBytes = 0;
  for (const row of rows) {
    // UTF-16 string storage is the conservative in-process bound. Include a
    // fixed object/map allowance so the limit covers indexes as well as text.
    estimatedBytes += 256 + 2 * (
      messageText(row).length + sourceIdentity(row).length + displayParentIdentity(row).length
    );
    if (estimatedBytes > byteLimit) {
      throw materializationError(
        'canonical_source_too_large',
        `Conversation transcript exceeds the ${byteLimit}-byte materialization budget`,
        { limit_kind: 'bytes', actual: estimatedBytes, limit: byteLimit },
      );
    }
  }
  const byIdentity = new Map();
  rows.forEach((message, ordinal) => {
    const role = String(message?.role || '');
    const identity = sourceIdentity(message);
    if ((role === 'user' || role === 'assistant') && !identity) {
      throw materializationError(
        'canonical_source_identity_missing',
        `Conversation ${role} row ${ordinal} has no durable source identity`,
        { source_ordinal: ordinal, role },
      );
    }
    if (!identity) return;
    if (byIdentity.has(identity)) {
      throw materializationError(
        'canonical_source_identity_conflict',
        `Conversation source identity ${identity} is duplicated`,
        { source_message_id: identity },
      );
    }
    byIdentity.set(identity, { message, ordinal });
  });

  const manifest = buildProjectionManifest(rows, { projectionEpoch });
  if (!manifest.valid) {
    throw materializationError(
      'canonical_source_topology_invalid',
      `Conversation source topology is invalid: ${manifest.error}`,
      {
        dangling_parent_count: manifest.danglingParentCount,
        cycle_count: manifest.cycleCount,
        duplicate_identity_count: manifest.duplicateIdentityCount,
      },
    );
  }

  const turns = [];
  const turnBySource = new Map();
  const attemptBySource = new Map();
  for (const [identity, entry] of byIdentity) {
    const { message, ordinal } = entry;
    if (String(message.role || '') !== 'user') continue;
    const turn = {
      source_message_id: identity,
      source_ordinal: ordinal,
      parent_source_message_id: nearestUserAncestor(message, byIdentity),
      prompt: messageText(message),
      attachments: Array.isArray(message.attachments) ? message.attachments : [],
      source_aliases: sourceAliases(message, ordinal),
      attempts: [],
    };
    turns.push(turn);
    turnBySource.set(identity, turn);
  }

  for (const [identity, entry] of byIdentity) {
    const { message, ordinal } = entry;
    if (String(message.role || '') !== 'assistant') continue;
    if (isPartialNarration(message)) continue;
    const ownerSource = nearestUserAncestor(message, byIdentity);
    const owner = ownerSource ? turnBySource.get(ownerSource) : null;
    if (!owner) {
      throw materializationError(
        'canonical_source_topology_invalid',
        `Assistant source identity ${identity} has no user-turn ancestor`,
        { source_message_id: identity },
      );
    }
    const attempt = {
      source_message_id: identity,
      source_ordinal: ordinal,
      status: message.error ? 'failed' : 'completed',
      provider: message.provider || message.model_provider || null,
      model_id: message.model_id || message.model || null,
      response: messageText(message),
      error: message.error || null,
      created_at: message.timestamp || message.created_at || message.createdAt || null,
      completed_at: message.completed_at || message.timestamp || message.created_at || message.createdAt || null,
      source_aliases: sourceAliases(message, ordinal),
    };
    owner.attempts.push(attempt);
    attemptBySource.set(identity, attempt);
  }

  // Runtime/tool/activity rows are not separate canonical attempts, but their
  // durable identities still belong to the nearest exact conversation item in
  // the source tree. Recording them as aliases makes tombstone and erase cover
  // the displayed/transcript evidence without relying on content or position.
  for (const [identity, entry] of byIdentity) {
    const { message, ordinal } = entry;
    const role = String(message.role || '');
    if (role === 'user' || (role === 'assistant' && !isPartialNarration(message))) continue;
    const ancestor = nearestConversationItemAncestor(message, byIdentity);
    const owner = ancestor?.role === 'assistant'
      ? attemptBySource.get(ancestor.source_message_id)
      : turnBySource.get(ancestor?.source_message_id);
    if (owner) owner.source_aliases.push(...sourceAliases(message, ordinal));
  }

  turns.sort((left, right) => left.source_ordinal - right.source_ordinal);
  turns.forEach((turn) => turn.attempts.sort((left, right) => left.source_ordinal - right.source_ordinal));
  validateAliasOwnership(turns);

  return {
    schema_version: MATERIALIZATION_SCHEMA_VERSION,
    session_id: String(sessionId),
    title: String(title || ''),
    source: {
      kind: 'ctm',
      schema_version: manifest.projectorVersion,
      projection_epoch: manifest.projectionEpoch,
      identity_digest: manifest.identityDigest,
      row_count: manifest.rowCount,
      prompt_count: manifest.promptCount,
    },
    turns,
  };
}

module.exports = {
  DEFAULT_MAX_MATERIALIZATION_BYTES,
  DEFAULT_MAX_MATERIALIZATION_ROWS,
  MATERIALIZATION_SCHEMA_VERSION,
  buildConversationMaterialization,
  materializationError,
};
