'use strict';

const fs = require('node:fs/promises');
const transcriptSource = require('./transcript-source');
const path = require('node:path');
const crypto = require('node:crypto');

const REFERENCE_KEYS = new Set([
  'parentUuid', 'parent_uuid', 'displayParentUuid', 'display_parent_uuid',
  'source_message_id', 'sourceMessageId', 'retryOfMessageId', 'retry_of_message_id',
  'forkedFromMessageId', 'forked_from_message_id', 'tool_use_id', 'toolUseId',
  'context_message_id', 'contextMessageId',
]);

function recordId(record) {
  return String(record?.uuid || record?.id || record?.message_id || record?.messageId || '').trim();
}

function explicitReferences(value, refs = new Set(), key = '') {
  if (value == null) return refs;
  if (Array.isArray(value)) {
    for (const item of value) explicitReferences(item, refs, key);
    return refs;
  }
  if (typeof value !== 'object') {
    if (REFERENCE_KEYS.has(key) && typeof value === 'string' && value) refs.add(value);
    return refs;
  }
  for (const [childKey, childValue] of Object.entries(value)) {
    explicitReferences(childValue, refs, childKey);
  }
  return refs;
}

function planStructuredOmission(input, sourceMessageIds, options = {}) {
  const lines = String(input || '').split('\n');
  const trailingNewline = String(input || '').endsWith('\n');
  const parsed = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line && index === lines.length - 1) continue;
    let record;
    try { record = JSON.parse(line); } catch (error) {
      throw Object.assign(new Error(`Transcript JSONL is invalid at line ${index + 1}`), {
        code: 'jsonl_structured_parse_failed', cause: error,
      });
    }
    parsed.push({ line, record, id: recordId(record), refs: explicitReferences(record) });
  }
  const omittedIds = new Set((sourceMessageIds || []).map(String).filter(Boolean));
  let changed = true;
  while (changed) {
    changed = false;
    for (const item of parsed) {
      if (item.id && omittedIds.has(item.id)) continue;
      if (Array.from(item.refs).some((id) => omittedIds.has(id))) {
        if (!item.id) {
          throw Object.assign(new Error('A dependent transcript record has no stable identity'), {
            code: 'jsonl_dependent_identity_missing',
          });
        }
        omittedIds.add(item.id);
        changed = true;
      }
    }
  }
  const survivors = parsed.filter((item) => !omittedIds.has(item.id)
    && !Array.from(item.refs).some((id) => omittedIds.has(id)));
  const matched = parsed.filter((item) => item.id && omittedIds.has(item.id)).map((item) => item.id);
  const requested = new Set((sourceMessageIds || []).map(String).filter(Boolean));
  const missing = Array.from(requested).filter((id) => !matched.includes(id));
  if (missing.length && !options.allowMissing) {
    throw Object.assign(new Error('One or more exact transcript records were not found'), {
      code: 'jsonl_exact_identity_missing', details: { missingCount: missing.length },
    });
  }
  const output = `${survivors.map((item) => item.line).join('\n')}${trailingNewline && survivors.length ? '\n' : ''}`;
  return {
    output,
    omittedIds: Array.from(omittedIds),
    matchedIds: matched,
    survivorIds: survivors.map((item) => item.id).filter(Boolean),
  };
}

async function rewriteJsonlOmitting(filePath, sourceMessageIds, { maxRetries = 3, allowAlreadyAbsent = false } = {}) {
  await transcriptSource.requirePlainForWrite(filePath); // An archived or pinned copy is restored first, never rewritten
  for (let attempt = 0; attempt < maxRetries; attempt += 1) {
    const before = await transcriptSource.statTranscriptOrThrow(filePath);
    const input = await transcriptSource.readTranscriptText(filePath, { maxBytes: 1024 * 1024 * 1024 });
    const plan = planStructuredOmission(input, sourceMessageIds, { allowMissing: allowAlreadyAbsent });
    const current = await transcriptSource.statTranscriptOrThrow(filePath);
    if (current.size !== before.size || current.mtimeMs !== before.mtimeMs) continue;
    const temp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.purge-${process.pid}-${crypto.randomUUID()}`);
    let handle;
    try {
      handle = await fs.open(temp, 'wx', 0o600);
      await handle.writeFile(plan.output, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      const verified = planStructuredOmission(plan.output, []);
      if (verified.survivorIds.length !== plan.survivorIds.length
          || verified.survivorIds.some((id, index) => id !== plan.survivorIds[index])) {
        throw Object.assign(new Error('Transcript survivor verification failed'), { code: 'jsonl_survivor_verification_failed' });
      }
      const finalCheck = await transcriptSource.statTranscriptOrThrow(filePath);
      if (finalCheck.size !== before.size || finalCheck.mtimeMs !== before.mtimeMs) continue;
      await fs.rename(temp, filePath);
      try {
        const directory = await fs.open(path.dirname(filePath), 'r');
        await directory.sync();
        await directory.close();
      } catch {}
      return {
        omitted: plan.matchedIds.length,
        dependentOmitted: Math.max(0, plan.omittedIds.length - new Set(sourceMessageIds.map(String)).size),
        survivorCount: plan.survivorIds.length,
      };
    } finally {
      if (handle) await handle.close().catch(() => {});
      await fs.rm(temp, { force: true }).catch(() => {});
    }
  }
  throw Object.assign(new Error('Transcript changed while prompt purge was being materialized'), {
    code: 'jsonl_structured_omission_conflict',
  });
}

async function verifyJsonlIdsAbsent(filePath, sourceMessageIds) {
  const input = await transcriptSource.readTranscriptText(filePath, { maxBytes: 1024 * 1024 * 1024 });
  const lines = input.split('\n');
  const targets = new Set((sourceMessageIds || []).map(String).filter(Boolean));
  const hits = new Set();
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index] && index === lines.length - 1) continue;
    let record;
    try { record = JSON.parse(lines[index]); } catch (error) {
      throw Object.assign(new Error(`Transcript JSONL is invalid at line ${index + 1}`), {
        code: 'jsonl_structured_parse_failed', cause: error,
      });
    }
    const id = recordId(record);
    if (targets.has(id)) hits.add(id);
    for (const ref of explicitReferences(record)) if (targets.has(ref)) hits.add(ref);
  }
  return { absent: hits.size === 0, hitCount: hits.size };
}

module.exports = { explicitReferences, planStructuredOmission, recordId, rewriteJsonlOmitting, verifyJsonlIdsAbsent };
