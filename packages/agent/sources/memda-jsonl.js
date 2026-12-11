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

class MemdaJsonlAdapter extends SourceAdapterBase {
  static schema = {
    adapterId: 'memda-jsonl',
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
    if (!source.sourceId) normalized.sourceId = sourceIdFromFile('memda', normalized.sourceFile || normalized.uri);
    return normalized;
  }

  async *ingest({ source, context }) {
    const { input, events, diagnostics } = readJsonlSource(source);
    const version = fileVersion(input);
    for (const diagnostic of diagnostics) context?.warn?.(diagnostic.message, diagnostic);

    let cwd = source.cwd || '';
    let gitBranch = source.metadata?.gitBranch || '';
    for (const { line, event } of events) {
      if (event.type === 'session_meta' || event.type === 'session_start') {
        cwd = event.cwd || event.data?.cwd || cwd;
        gitBranch = event.gitBranch || gitBranch;
        continue;
      }
      if (event.type === 'user' || event.type === 'assistant') {
        const role = event.type;
        const content = role === 'user'
          ? cleanUserText(extractMessageText(event.message || event))
          : extractMessageText(event.message || event);
        if (!content || looksLikeToolResult(content)) continue;
        const message = {
          itemId: event.uuid || `line-${line}`,
          role,
          content,
          timestamp: toIso(event.timestamp),
          cwd: event.cwd || cwd,
          gitBranch: event.gitBranch || gitBranch,
          rawType: event.type,
          harness: 'memda',
        };
        for (const record of messageToRecords({ source, message, version })) yield record;
      }
    }
  }
}

module.exports = MemdaJsonlAdapter;
