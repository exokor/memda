'use strict';

const { SourceAdapterBase } = require('./base');
const {
  cleanUserText,
  extractMessageText,
  fileVersion,
  looksLikeToolResult,
  readJsonlSource,
  sourceIdFromFile,
  toIso,
} = require('./jsonl-utils');
const { messageToRecords } = require('./coding-session-utils');

class OpenCodeJsonlAdapter extends SourceAdapterBase {
  static schema = {
    adapterId: 'opencode-jsonl',
    version: '1.0.0',
    supportsIncremental: true,
    defaultPrivacyClass: 'pii_potential',
    declaredTransformations: ['newline_normalize', 'whitespace_trim'],
    fields: {
      sourceId: { type: 'string', required: true },
      sourceFile: { type: 'string', required: true },
      cwd: { type: 'string', required: false },
    },
  };

  validateSource(source) {
    const normalized = super.validateSource(source);
    if (!source.sourceId) normalized.sourceId = sourceIdFromFile('opencode', normalized.sourceFile || normalized.uri);
    return normalized;
  }

  async *ingest({ source, context }) {
    const { input, events, diagnostics } = readJsonlSource(source);
    const version = fileVersion(input);
    for (const diagnostic of diagnostics) context?.warn?.(diagnostic.message, diagnostic);
    let cwd = source.cwd || '';

    for (const { line, event } of events) {
      if (event.type === 'session' || event.type === 'session_metadata') {
        cwd = event.cwd || event.path || event.info?.cwd || cwd;
        continue;
      }
      const envelope = event.message || event.info || event;
      const part = event.part || envelope.part || null;
      const partType = String(part?.type || '').toLowerCase();
      if (part && partType !== 'text' && partType !== 'input_text' && partType !== 'output_text') continue;
      const rawRole = envelope.role || event.role || part?.role;
      const role = rawRole === 'assistant' || rawRole === 'model' ? 'assistant'
        : rawRole === 'user' || rawRole === 'human' ? 'user' : null;
      const isSafeCompaction = (event.type === 'compaction' || partType === 'compaction')
        && (event.safe === true || envelope.safe === true);
      if (!role && !isSafeCompaction) continue;
      let content = extractMessageText(part || envelope);
      if (!content && isSafeCompaction) content = String(event.summary || envelope.summary || '').trim();
      if (role === 'user') content = cleanUserText(content);
      if (!content || looksLikeToolResult(content)) continue;
      const message = {
        itemId: event.id || envelope.id || part?.id || `line-${line}`,
        role: isSafeCompaction ? 'assistant' : role,
        content,
        timestamp: toIso(event.timestamp || envelope.timestamp || event.created_at),
        cwd,
        rawType: event.type || partType,
        harness: 'opencode',
        summaryKind: isSafeCompaction ? 'assistant_context_summary' : '',
      };
      for (const record of messageToRecords({ source, message, version })) yield record;
    }
  }
}

module.exports = OpenCodeJsonlAdapter;
