'use strict';

const ROW_KINDS = new Set(['conversation', 'runtime_diagnostic', 'activity']);

function classifyMemdaRowKind(value = {}) {
  if (process.env.CTM_MEMDA_SIDECAR_ROWS === '0') return 'conversation';
  const metadata = value.structuredMeta && typeof value.structuredMeta === 'object'
    ? value.structuredMeta
    : {};
  const render = value.renderObject && typeof value.renderObject === 'object'
    ? value.renderObject
    : value;
  const renderMetadata = render.metadata && typeof render.metadata === 'object'
    ? render.metadata
    : {};
  const explicit = String(value.kind || metadata.kind || render.kind || renderMetadata.kind || '').trim();
  if (explicit && explicit !== 'conversation' && ROW_KINDS.has(explicit)) return explicit;

  const source = String(metadata.source || renderMetadata.source || '').trim();
  if (metadata.activity === true || renderMetadata.activity === true || source.endsWith('-activity')) {
    return 'activity';
  }
  const role = String(value.role || render.role || '').trim();
  const text = String(value.text ?? render.text ?? render.content ?? '');
  if (render.runtimeDiagnostic
      || source.startsWith('memda-runtime')
      || (role === 'system' && /^Memda runtime:/i.test(text))) {
    return 'runtime_diagnostic';
  }
  return 'conversation';
}

module.exports = {
  ROW_KINDS,
  classifyMemdaRowKind,
};
