'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { normalizeShellActionTokens } = require('./shell-action-plan');

const SHELL_SEMANTIC_REVISION = 'shell-semantic-2026-09-10.1';
const SUPPORTED_DIALECTS = new Set(['bash', 'sh', 'zsh']);
const SHELL_CONSUMERS = new Set(['bash', 'sh', 'zsh']);
const LITERAL_STDIN_CONSUMERS = new Set(['apply_patch', 'cat', 'grep', 'rg', 'sort', 'wc', 'head', 'tail']);
const ZSH_COMMON_NAMED_NODES = new Set([
  'program', 'command', 'command_name', 'word', 'raw_string', 'string', 'concatenation',
  'redirected_statement', 'file_redirect', 'heredoc_redirect', 'heredoc_start', 'heredoc_body',
  'heredoc_end', 'pipeline', 'list', 'compound_statement', 'subshell', 'command_substitution',
]);
const DEFAULT_LIMITS = Object.freeze({
  maxBytes: 256 * 1024,
  maxDepth: 8,
  maxNodes: 10_000,
  maxParseMs: 50,
});

function sourceSpan(node) {
  return {
    start: node.startIndex,
    end: node.endIndex,
    startPosition: node.startPosition,
    endPosition: node.endPosition,
  };
}

function indexAst(root, maxNodes) {
  if (!root) return { nodes: [], parseError: true, exceeded: false };
  const nodes = [];
  const stack = [root];
  let parseError = false;
  while (stack.length) {
    const node = stack.pop();
    nodes.push(node);
    if (nodes.length > maxNodes) return { nodes, parseError, exceeded: true };
    if (node.type === 'ERROR' || node.isMissing) parseError = true;
    for (let index = node.childCount - 1; index >= 0; index -= 1) {
      const child = node.child(index);
      if (child) stack.push(child);
    }
  }
  return { nodes, parseError, exceeded: false };
}

function staticDoubleQuotedText(text) {
  return {
    text: text.slice(1, -1).replace(/\\([$\x60"\\\n])/g, (_, char) => char === '\n' ? '' : char),
    static: true,
  };
}

function staticWordNode(node) {
  if (!node) return { text: '', static: false };
  if (node.type === 'command_name') return staticWordNode(node.namedChild(0));
  if (node.type === 'raw_string') return { text: node.text.slice(1, -1), static: true };
  if (node.type === 'string') {
    for (let index = 0; index < node.namedChildCount; index += 1) {
      if (node.namedChild(index)?.type !== 'string_content') return { text: node.text, static: false };
    }
    return staticDoubleQuotedText(node.text);
  }
  if (node.type === 'concatenation') {
    let text = '';
    for (let index = 0; index < node.namedChildCount; index += 1) {
      const part = staticWordNode(node.namedChild(index));
      if (!part.static) return { text: node.text, static: false };
      text += part.text;
    }
    return { text, static: true };
  }
  if (node.type !== 'word' || /[*?[$`]/.test(node.text)) return { text: node.text, static: false };
  const text = node.text;
  let output = '';
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '\\' && index + 1 < text.length) {
      output += text[index + 1] === '\n' ? '' : text[index + 1];
      index += 1;
      continue;
    }
    output += char;
  }
  return { text: output, static: !output.includes('\\') };
}

function extractParts(commandNode, source) {
  const parts = [];
  function append(part) {
    const previous = parts[parts.length - 1];
    const gap = previous ? source.slice(previous.sourceSpan.end, part.sourceSpan.start) : '';
    // The grammar can split a word at a line continuation. Bash removes
    // that exact gap without inserting a separator; retain original spans.
    if (previous && /^(?:\\\n)+$/.test(gap)) {
      previous.text += part.text;
      previous.static = previous.static && part.static;
      previous.sourceSpan = {
        ...previous.sourceSpan, end: part.sourceSpan.end,
        endPosition: part.sourceSpan.endPosition,
      };
    } else {
      parts.push(part);
    }
  }
  for (let index = 0; index < commandNode.childCount; index += 1) {
    const child = commandNode.child(index);
    if (!child || ['file_redirect', 'heredoc_redirect', 'herestring_redirect'].includes(child.type)) continue;
    if (child.type === 'command_name') {
      const parsed = staticWordNode(child);
      append({ text: parsed.text, static: parsed.static, sourceSpan: sourceSpan(child) });
    } else if (['word', 'string', 'raw_string', 'concatenation', 'number'].includes(child.type)) {
      const parsed = staticWordNode(child);
      append({ text: parsed.text, static: parsed.static, sourceSpan: sourceSpan(child) });
    }
  }
  return parts;
}

function connectorBefore(source, priorEnd, start, first) {
  if (first) return 'start';
  const separator = source.slice(priorEnd, start);
  if (separator.includes('&&')) return 'and';
  if (separator.includes('||')) return 'or';
  if (separator.includes('|')) return 'pipe';
  return 'sequence';
}

function findRedirectConsumer(redirectNode, commandNodes) {
  const statement = redirectNode.parent;
  if (!statement || statement.type !== 'redirected_statement') return null;
  const body = typeof statement.childForFieldName === 'function' ? statement.childForFieldName('body') : statement.namedChild(0);
  if (!body || body.type !== 'command') return null;
  return commandNodes.find(node => node.startIndex === body.startIndex && node.endIndex === body.endIndex) || null;
}

function heredocDetails(redirectNode) {
  let start;
  let body;
  for (let index = 0; index < redirectNode.namedChildCount; index += 1) {
    const child = redirectNode.namedChild(index);
    if (child?.type === 'heredoc_start') start = child;
    else if (child?.type === 'heredoc_body') body = child;
  }
  const rawDelimiter = String(start?.text || '').trim();
  const quotedDelimiter = /^(['"]).*\1$/.test(rawDelimiter) || rawDelimiter.startsWith('\\');
  return {
    body,
    fd: Number((String(redirectNode.text).match(/^(\d+)<<-?/) || [])[1] || 0),
    delimiter: rawDelimiter.replace(/^(['"])(.*)\1$/, '$2').replace(/^\\/, ''),
    quotedDelimiter,
  };
}

function parsePatchChanges(input, cwd, projectRoot, inputStart = 0) {
  const changes = [];
  const lines = String(input || '').split('\n');
  const trimmed = lines.map(line => line.trim());
  while (trimmed.length && trimmed[trimmed.length - 1] === '') trimmed.pop();
  if (trimmed[0] !== '*** Begin Patch' || !['*** End Patch', '*** End Patch\r'].includes(trimmed[trimmed.length - 1])) {
    return { changes: [], error: 'patch_boundaries' };
  }
  let offset = 0;
  let active = null;
  let sawOperation = false;
  let operationHasContent = false;
  let moveSeen = false;
  let beginSeen = false;
  let endSeen = false;
  for (const line of String(input || '').split('\n')) {
    const marker = line.match(/^\*\*\* (Update|Add|Delete) File:\s+(.+)$/);
    const move = line.match(/^\*\*\* Move to:\s+(.+)$/);
    const normalized = line.trim();
    if (normalized === '*** Begin Patch') {
      if (beginSeen || endSeen) return { changes: [], error: 'duplicate_patch_begin' };
      beginSeen = true;
      offset += line.length + 1;
      continue;
    }
    if (normalized.startsWith('*** Environment ID:')) return { changes: [], error: 'environment_selection_unverified' };
    if (normalized === '*** End Patch') {
      if (!beginSeen || endSeen) return { changes: [], error: 'duplicate_patch_end' };
      if (active?.operation === 'add' && !operationHasContent) return { changes: [], error: 'add_without_lines' };
      if (active && active.operation === 'update' && moveSeen && !operationHasContent) {
        // An update may consist solely of a move, per the apply-patch grammar.
      }
      active = null;
      endSeen = true;
      offset += line.length + 1;
      continue;
    }
    const add = (operation, rawTarget) => {
      if (rawTarget.trim() !== rawTarget || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(rawTarget)) return false;
      const target = path.resolve(cwd, rawTarget);
      const relative = path.relative(projectRoot, target);
      changes.push({
        operation,
        rawTarget,
        target,
        withinProject: relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)),
        traversal: rawTarget.split(/[\\/]+/).includes('..'),
        sourceSpan: { start: inputStart + offset, end: inputStart + offset + line.length },
        sourceSpace: 'root',
      });
      return true;
    };
    if (marker) {
      if (active?.operation === 'add' && !operationHasContent) return { changes: [], error: 'add_without_lines' };
      active = { operation: marker[1].toLowerCase() };
      operationHasContent = false;
      moveSeen = false;
      if (!add(active.operation, marker[2])) return { changes: [], error: 'ambiguous_patch_target' };
      sawOperation = true;
    } else if (move) {
      if (!active || active.operation !== 'update' || moveSeen || operationHasContent) return { changes: [], error: 'move_without_update' };
      moveSeen = true;
      if (!add('move_to', move[1])) return { changes: [], error: 'ambiguous_patch_target' };
    } else if (active) {
      if (active.operation === 'delete') return { changes: [], error: 'delete_has_payload' };
      if (active.operation === 'add') {
        if (!/^\+/.test(line)) return { changes: [], error: 'invalid_add_line' };
        operationHasContent = true;
      } else if (line.trim() === '') {
        // Blank lines inside a hunk are valid context in the patch format.
      } else if (!/^(?:@@(?: .*)?|[+\- ](?:.*)|\*\*\* End of File)$/.test(line)) {
        return { changes: [], error: 'invalid_update_line' };
      } else if (line.startsWith('+') || line.startsWith('-') || line.startsWith(' ') || line.startsWith('@@')) {
        operationHasContent = true;
      }
    } else if (normalized) {
      return { changes: [], error: 'unexpected_patch_line' };
    }
    offset += line.length + 1;
  }
  if (!sawOperation || active || !beginSeen || !endSeen) return { changes: [], error: 'patch_no_operations' };
  return { changes, error: null };
}

function hashAnalysis(source, options, actions, inputs, fileChanges) {
  const payload = {
    revision: SHELL_SEMANTIC_REVISION,
    source,
    sourceDigest: String(options.source?.digest || ''),
    sourceKind: String(options.source?.kind || 'unknown'),
    sourceComplete: options.source?.complete === true,
    executableProvenance: options.executableProvenance || {},
    shellDialect: String(options.shellDialect || ''),
    cwd: path.resolve(options.cwd || process.cwd()),
    projectRoot: path.resolve(options.projectRoot || options.cwd || process.cwd()),
    actions: actions.map(action => ({
      executable: action.executable,
      argv: action.argv,
      launchChain: action.launchChain,
      sourceSpan: action.sourceSpan,
    })),
    inputs: inputs.map(input => ({
      consumerAction: input.consumerAction,
      kind: input.kind,
      quotedDelimiter: input.quotedDelimiter,
      digest: input.digest,
      sourceSpan: input.sourceSpan,
    })),
    fileChanges: fileChanges.map(change => ({
      operation: change.operation,
      target: change.target,
      sourceSpan: change.sourceSpan,
    })),
  };
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function emptyResult(status, diagnostics, options, source) {
  return {
    revision: SHELL_SEMANTIC_REVISION,
    status,
    diagnostics,
    source: {
      kind: String(options.source?.kind || 'unknown'),
      complete: options.source?.complete === true,
      digest: String(options.source?.digest || ''),
      shellDialect: String(options.shellDialect || 'unknown'),
    },
    actions: [],
    inputs: [],
    fileChanges: [],
    actionDigest: hashAnalysis(source, options, [], [], []),
  };
}

function preflightShellSource(source, options = {}) {
  const limits = { ...DEFAULT_LIMITS, ...(options.limits || {}) };
  const shellDialect = String(options.shellDialect || '').toLowerCase();
  if (!SUPPORTED_DIALECTS.has(shellDialect)) {
    return emptyResult('unsupported', [{ code: 'unsupported_shell_dialect', detail: shellDialect || 'unknown' }], options, source);
  }
  if (options.source?.complete !== true) {
    return emptyResult('error', [{ code: 'source_incomplete', detail: String(options.source?.kind || 'unknown') }], options, source);
  }
  if (Buffer.byteLength(source, 'utf8') > limits.maxBytes) {
    return emptyResult('unsupported', [{ code: 'input_too_large', limit: limits.maxBytes }], options, source);
  }
  if (shellDialect === 'zsh' && /(?:\bprint\s+-P\b|%F\{|%K\{|\$\^|\*\*\/|=\([^)]*\))/.test(source)) {
    return emptyResult('unsupported', [{ code: 'unsupported_zsh_syntax' }], options, source);
  }
  return null;
}

function analyzeParsedShell(source, root, options = {}) {
  const limits = { ...DEFAULT_LIMITS, ...(options.limits || {}) };
  const shellDialect = String(options.shellDialect || '').toLowerCase();
  const preflight = preflightShellSource(source, options);
  if (preflight) return preflight;
  const ast = indexAst(root, limits.maxNodes);
  if (ast.exceeded) {
    return emptyResult('unsupported', [{ code: 'ast_too_large', limit: limits.maxNodes }], options, source);
  }
  if (ast.parseError || (typeof root.hasError === 'function' ? root.hasError() : root.hasError)) {
    return emptyResult('error', [{ code: 'shell_parse_error' }], options, source);
  }
  if (ast.nodes.some(node => node.type === 'herestring_redirect')) {
    return emptyResult('unsupported', [{ code: 'herestring_data_flow_unproven' }], options, source);
  }
  if (shellDialect === 'zsh') {
    const unsupportedNode = ast.nodes.find(node => node.isNamed && !ZSH_COMMON_NAMED_NODES.has(node.type));
    if (unsupportedNode) {
      return emptyResult('unsupported', [{ code: 'unsupported_zsh_syntax', nodeType: unsupportedNode.type, sourceSpan: sourceSpan(unsupportedNode) }], options, source);
    }
  }

  const cwd = path.resolve(options.cwd || process.cwd());
  const projectRoot = path.resolve(options.projectRoot || cwd);
  const commandNodes = ast.nodes.filter(node => node.type === 'command').sort((a, b) => a.startIndex - b.startIndex);
  const actions = [];
  const actionIndexByStart = new Map();
  let previousEnd = 0;
  for (const node of commandNodes) {
    const parts = extractParts(node, source);
    if (!parts.length) continue;
    const normalized = normalizeShellActionTokens(parts.map(part => part.text));
    const effectivePartIndex = parts.findIndex(part => path.basename(part.text) === normalized.effectiveExecutable);
    const action = {
      index: actions.length,
      executable: normalized.effectiveExecutable,
      argv: normalized.tokens,
      arguments: normalized.effectiveArgv,
      staticWords: parts.length === node.namedChildCount && parts.every(part => part.static),
      argumentSpans: parts.slice(Math.max(0, effectivePartIndex + 1)).map(part => part.sourceSpan),
      launchChain: normalized.launchChain,
      sourceSpan: sourceSpan(node),
      sourceSpace: 'root',
      sourceText: source.slice(node.startIndex, node.endIndex),
      executableSpan: parts[effectivePartIndex]?.sourceSpan || parts[0].sourceSpan,
      connectorBefore: connectorBefore(source, previousEnd, node.startIndex, actions.length === 0),
      provenance: options.executableProvenance?.[normalized.effectiveExecutable] || 'unknown',
      dynamic: normalized.tokens.some(token => /\$\(|\x60|\$[A-Za-z_{]/.test(token)),
      opaqueReason: normalized.opaqueReason || '',
      executableStatic: (() => {
        const index = parts.findIndex(part => path.basename(part.text) === normalized.effectiveExecutable);
        return index >= 0 && parts[index].static !== false;
      })(),
    };
    actions.push(action);
    actionIndexByStart.set(node.startIndex, action.index);
    previousEnd = Math.max(previousEnd, node.endIndex);
  }

  if (!actions.length && source.trim()) {
    return emptyResult('unsupported', [{ code: 'no_executable_action' }], options, source);
  }
  const dynamicExecutable = actions.find(action => !action.executableStatic || !action.executable);
  if (dynamicExecutable) {
    return emptyResult('unsupported', [{ code: 'dynamic_executable', sourceSpan: dynamicExecutable.executableSpan }], options, source);
  }

  const opaqueAction = actions.find(action => action.opaqueReason);
  if (opaqueAction) {
    return emptyResult('unsupported', [{
      code: 'opaque_execution_wrapper',
      reason: opaqueAction.opaqueReason,
      sourceSpan: opaqueAction.sourceSpan,
    }], options, source);
  }

  if (actions.some(action => action.executable === 'cd') && actions.some(action => action.executable === 'apply_patch')) {
    return emptyResult('unsupported', [{ code: 'patch_cwd_unproven' }], options, source);
  }

  const unmodeledExecution = actions.find(action => (
    ['eval', 'source', '.', 'xargs'].includes(action.executable)
    || (action.executable === 'find' && action.argv.some(token => ['-exec', '-execdir', '-ok', '-okdir'].includes(token)))
  ));
  if (unmodeledExecution) {
    return emptyResult('unsupported', [{
      code: 'unmodeled_execution_proxy',
      executable: unmodeledExecution.executable,
      sourceSpan: unmodeledExecution.sourceSpan,
    }], options, source);
  }

  const inputs = [];
  for (const redirect of ast.nodes.filter(node => node.type === 'heredoc_redirect')) {
    const consumerNode = findRedirectConsumer(redirect, commandNodes);
    const consumerAction = consumerNode ? actionIndexByStart.get(consumerNode.startIndex) : undefined;
    const details = heredocDetails(redirect);
    const text = String(details.body?.text || '');
    const executable = Number.isInteger(consumerAction) ? actions[consumerAction]?.executable : '';
    inputs.push({
      consumerAction: Number.isInteger(consumerAction) ? consumerAction : null,
      fd: details.fd,
      kind: 'heredoc',
      delimiter: details.delimiter,
      quotedDelimiter: details.quotedDelimiter,
      semanticRole: SHELL_CONSUMERS.has(executable)
        ? 'nested_shell_program'
        : LITERAL_STDIN_CONSUMERS.has(executable) ? 'literal_stdin' : 'unknown',
      text,
      digest: crypto.createHash('sha256').update(text).digest('hex'),
      sourceSpan: sourceSpan(redirect),
      sourceSpace: 'root',
      bodySpan: details.body ? sourceSpan(details.body) : null,
    });
  }


  const ambiguousInput = inputs.find(input => input.consumerAction === null);
  if (ambiguousInput) {
    return emptyResult('unsupported', [{ code: 'ambiguous_input_consumer', sourceSpan: ambiguousInput.sourceSpan }], options, source);
  }
  const unknownInput = inputs.find(input => {
    const executable = actions[input.consumerAction]?.executable;
    return !SHELL_CONSUMERS.has(executable) && !LITERAL_STDIN_CONSUMERS.has(executable);
  });
  if (unknownInput) {
    return emptyResult('unsupported', [{ code: 'unknown_stdin_semantics', executable: actions[unknownInput.consumerAction]?.executable || '' }], options, source);
  }
  const nonstandardSemanticFd = inputs.find(input => input.fd !== 0 && (
    SHELL_CONSUMERS.has(actions[input.consumerAction]?.executable)
      || actions[input.consumerAction]?.executable === 'apply_patch'
  ));
  if (nonstandardSemanticFd) {
    return emptyResult('unsupported', [{ code: 'nonstandard_heredoc_fd', fd: nonstandardSemanticFd.fd }], options, source);
  }

  const fileChanges = [];
  for (const input of inputs) {
    const action = Number.isInteger(input.consumerAction) ? actions[input.consumerAction] : null;
    if (action?.executable === 'apply_patch') {
      const parsed = parsePatchChanges(input.text, cwd, projectRoot, input.bodySpan?.start || input.sourceSpan.start);
      if (parsed.error) return emptyResult('unsupported', [{ code: 'patch_payload_malformed', detail: parsed.error }], options, source);
      fileChanges.push(...parsed.changes);
    }
  }

  return {
    revision: SHELL_SEMANTIC_REVISION,
    status: 'complete',
    diagnostics: [],
    source: { kind: String(options.source?.kind || 'unknown'), complete: true, digest: String(options.source?.digest || ''), shellDialect },
    actions,
    inputs,
    fileChanges,
    hasFileRedirects: ast.nodes.some(node => node.type === 'file_redirect'),
    actionDigest: hashAnalysis(source, options, actions, inputs, fileChanges),
    nodeCount: ast.nodes.length,
  };
}

module.exports = {
  DEFAULT_LIMITS,
  SHELL_SEMANTIC_REVISION,
  SUPPORTED_DIALECTS,
  analyzeParsedShell,
  emptyResult,
  preflightShellSource,
};
