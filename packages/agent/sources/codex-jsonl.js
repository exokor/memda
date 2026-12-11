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

class CodexJsonlAdapter extends SourceAdapterBase {
  static schema = {
    adapterId: 'codex-jsonl',
    version: '1.0.0',
    supportsIncremental: true,
    defaultPrivacyClass: 'pii_potential',
    declaredTransformations: [
      'newline_normalize',
      'strip_tool_chrome',
      'base64_payload_omit',
      'tool_result_summarize',
      'whitespace_trim',
      'exchange_pair_chunk',
    ],
    fields: {
      sourceId: { type: 'string', required: true },
      sourceFile: { type: 'string', required: true },
      cwd: { type: 'string', required: false },
      gitBranch: { type: 'string', required: false },
    },
  };

  validateSource(source) {
    const normalized = super.validateSource(source);
    if (!source.sourceId) normalized.sourceId = sourceIdFromFile('codex', normalized.sourceFile || normalized.uri);
    return normalized;
  }

  async *ingest({ source, context }) {
    const { input, events, diagnostics } = readJsonlSource(source);
    const version = fileVersion(input);
    for (const diagnostic of diagnostics) context?.warn?.(diagnostic.message, diagnostic);

    let cwd = source.cwd || '';
    let gitBranch = source.metadata?.gitBranch || '';
    const seen = new Set();

    for (const { line, event } of events) {
      const payload = event.payload || {};
      const item = payload.item || payload;
      if (event.type === 'session_meta') {
        cwd = payload.cwd || cwd;
        gitBranch = payload.gitBranch || gitBranch;
        continue;
      }
      if (event.type === 'turn_context') {
        cwd = payload.cwd || cwd;
        gitBranch = payload.gitBranch || gitBranch;
        continue;
      }

      if (event.type !== 'response_item' && event.type !== 'event_msg') continue;

      const role = item.role || payload.role || event.role || null;
      if (role === 'user' || role === 'assistant') {
        const content = role === 'user'
          ? cleanUserText(extractMessageText(item))
          : extractMessageText(item);
        if (!content || looksLikeToolResult(content)) continue;
        const itemId = item.id || payload.id || `${event.type}-${line}`;
        const key = `${role}:${itemId}:${content}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const message = {
          itemId,
          role,
          content,
          timestamp: toIso(event.timestamp || payload.timestamp || item.timestamp),
          cwd,
          gitBranch,
          rawType: event.type,
          harness: 'codex',
        };
        for (const record of messageToRecords({ source, message, version })) yield record;
      }
    }
  }
}

module.exports = CodexJsonlAdapter;
