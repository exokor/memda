'use strict';

// Canonical function metric shared by lint and mechanical browser origin proofs.
const acorn = require('acorn');
const DEFAULT_LIMIT = 200;
const WRAPPER_NAME = 'a4Section';

function parse(source) {
  const text = source.startsWith('#!') ? `//${source}` : source;
  const base = { ecmaVersion: 'latest', locations: true };
  try {
    return acorn.parse(text, { ...base, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true });
  } catch (scriptError) {
    try {
      return acorn.parse(text, { ...base, sourceType: 'module' });
    } catch (/* expected: fall through to the single reported failure below */ moduleError) {
      throw scriptError;
    }
  }
}

function keyOf(node) {
  if (!node) return undefined;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'Literal') return String(node.value);
  if (node.type === 'PrivateIdentifier') return `#${node.name}`;
  return undefined;
}

// Name a node gives to a function that is its direct child (declarator id, property key, method key,
// assignment target). Anything else stays anonymous.
function nameHint(node) {
  switch (node.type) {
    case 'VariableDeclarator': return node.id && node.id.type === 'Identifier' ? node.id.name : undefined;
    case 'Property':
    case 'MethodDefinition':
    case 'PropertyDefinition': return keyOf(node.key);
    case 'AssignmentExpression': return node.left.type === 'MemberExpression' ? keyOf(node.left.property) : keyOf(node.left);
    default: return undefined;
  }
}

// Returns [{ name, line, own, total }] for every function in `source` (wrappers included, flagged).
function measureSource(source) {
  const ast = parse(source);
  const found = [];
  // `sink` collects the line ranges of the functions nested directly in the enclosing function.
  const visit = (node, hint, chain, sink) => {
    if (!node || typeof node.type !== 'string') return;
    if (/Function/.test(node.type)) {
      const start = node.loc.start.line;
      const end = node.loc.end.line;
      const total = end - start + 1;
      const name = (node.id && node.id.name) || hint || '<anon>';
      const wrapper = name === WRAPPER_NAME;
      const nextChain = wrapper ? chain : [...chain, name];
      const record = { name: nextChain.join('>'), line: start, own: 0, total, wrapper };
      found.push(record);
      if (sink) sink.push({ start, end });
      const nested = [];
      for (const k of Object.keys(node)) {
        if (k === 'loc') continue;
        children(node[k], undefined, nextChain, nested);
      }
      // Own lines = lines of [start, end] not strictly inside a nested function. A nested function's
      // first and last lines stay with the parent: they may also hold parent code (`xs.map(a => a)`).
      const hidden = new Set();
      for (const range of nested) for (let line = range.start + 1; line < range.end; line++) hidden.add(line);
      record.own = total - [...hidden].filter((line) => line > start && line <= end).length;
      return;
    }
    const h = nameHint(node);
    for (const k of Object.keys(node)) {
      if (k === 'loc') continue;
      children(node[k], h, chain, sink);
    }
  };
  const children = (value, hint, chain, sink) => {
    if (Array.isArray(value)) for (const item of value) visit(item, hint, chain, sink);
    else if (value && typeof value === 'object') visit(value, hint, chain, sink);
  };
  visit(ast, undefined, [], null);
  return found;
}

module.exports = { DEFAULT_LIMIT, measureSource };
