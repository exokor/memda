'use strict';

// A bounded lint rule for four main orchestration files, not a whole-program taint proof.
// Shared worker-compatible modules remain legal. Arbitrary wrappers/dynamic imports still
// require the separate cold-archive runtime qualification; this module never loads target code.
const acorn = require('acorn');
const walk = require('acorn-walk');
const path = require('node:path').posix;

const MAIN_FILES = new Set(['server.js', 'lib/main-transcript-reads.js',
  'lib/session-create/response.js', 'lib/session-jobs.js']);
const words = (value) => new Set(value.trim().split(/\s+/));
const CATALOG = new Map(Object.entries({
  'transcript-source': words(`statTranscript statTranscriptSync statTranscriptOrThrow statTranscriptOrThrowSync
    resolveTranscriptSource resolveTranscriptSourceSync readTranscriptBuffer readTranscriptBufferSync
    readTranscriptText readTranscriptTextSync readTranscriptRange readTranscriptRangeSync
    readTranscriptPrefix readTranscriptPrefixSync createTranscriptReadStream listTranscriptMembersInDir`),
  'session-history': words(`findCodexSessionFiles findCodexSessionFilesByFilename findCodexThreadForSession
    findCodexThreadForCtmSession getCodexThreadById getCodexThreadModelTruth locateCodexRollout
    readCodexRolloutMetadata readCodexRolloutMetadataAsync parseCodexJsonlFileIntoMessages
    parseCodexJsonlFileIntoMessagesAsync parseCodexJsonlTailFileIntoMessages`),
  'session-utils': words('parseSessionFile decodeProjectEntry'),
  'decode-project-entry': words('decodeProjectEntry decodeClaudeProjectEntry'),
  'resume-cwd': words('decodeClaudeProjectEntry'),
  'resume-preflight': words('claudeLiveTranscriptShouldRestore restoreClaudeLiveTranscriptFromBak'),
  'session-restore': words('resolveRestoreArgsFromAgentSessions resolveRestoreCwdFromAgentSession'),
  'session-lineage': words('verifyLineage verifyLineageForTab'),
  'session-verify': words('verifyCandidateForTab'),
  'compact-stitch': words('readFirstUserMessageFromFile findNewestBakAgentSessionId'),
  'coding-agent-models': words('getCodexThreadModelTruth'),
  'jsonl-conversation-parser': words('_parseJsonlIntoMessages parseSessionFiles'),
  'session-display-metadata': words('parseSessionDisplayMetadata'),
}));
const INJECTED_CALLS = new Set([...CATALOG.values()].flatMap((names) => [...names]));
const RUNTIME_NAMESPACES = new Map([['transcriptSource', 'transcript-source'], ['compactStitch', 'compact-stitch']]);
const MAX_FINDINGS = 200;

function staticKey(node, computed) {
  if (!computed && node?.type === 'Identifier') return node.name;
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && !node.expressions.length) return node.quasis[0].value.cooked;
  return null;
}

function moduleName(value) {
  if (typeof value !== 'string') return null;
  const name = path.basename(path.normalize(value.replace(/\\/g, '/'))).replace(/\.js$/, '');
  return CATALOG.has(name) ? name : null;
}

function makeScope(parent, kind) {
  return { parent, kind, bindings: new Map() };
}

function declare(scope, name) {
  if (!scope.bindings.has(name)) scope.bindings.set(name, { name, classes: new Set() });
  return scope.bindings.get(name);
}

function lookup(scope, name) {
  for (let current = scope; current; current = current.parent) {
    if (current.bindings.has(name)) return current.bindings.get(name);
  }
  return null;
}

function functionScope(scope) {
  let current = scope;
  while (current.parent && current.kind !== 'function' && current.kind !== 'program') current = current.parent;
  return current;
}

function projectClasses(classes, property) {
  const result = new Set();
  for (const classification of classes) {
    if (classification.startsWith('ns:')) {
      const module = classification.slice(3);
      if (property === null) result.add(`dynamic:${module}`);
      else if (CATALOG.get(module)?.has(property)) result.add(`fn:${module}.${property}`);
    } else if ((classification.startsWith('fn:') || classification.startsWith('dynamic:'))
      && (property === 'call' || property === 'apply')) {
      result.add(classification);
    }
  }
  return result;
}

function expressionClasses(node, scope) {
  if (!node) return new Set();
  if (node.type === 'ChainExpression') return expressionClasses(node.expression, scope);
  if (node.type === 'Identifier') {
    const binding = lookup(scope, node.name);
    const result = new Set(binding?.classes || []);
    if (!binding && RUNTIME_NAMESPACES.has(node.name)) result.add(`ns:${RUNTIME_NAMESPACES.get(node.name)}`);
    // These named entrypoints are forbidden even when supplied through runtime DI rather
    // than imports. A renamed unrelated parameter, however, shadows an outer imported alias.
    if (INJECTED_CALLS.has(node.name)) result.add(`fn:injected.${node.name}`);
    return result;
  }
  if (node.type === 'MemberExpression') {
    return projectClasses(expressionClasses(node.object, scope), staticKey(node.property, node.computed));
  }
  if (node.type === 'SequenceExpression') return expressionClasses(node.expressions.at(-1), scope);
  if (node.type === 'AssignmentExpression') return expressionClasses(node.right, scope);
  if (node.type === 'ConditionalExpression' || node.type === 'LogicalExpression') {
    const left = node.type === 'ConditionalExpression' ? node.consequent : node.left;
    const right = node.type === 'ConditionalExpression' ? node.alternate : node.right;
    return new Set([...expressionClasses(left, scope), ...expressionClasses(right, scope)]);
  }
  if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require'
    && !lookup(scope, 'require') && node.arguments.length === 1) {
    const module = moduleName(node.arguments[0].type === 'Literal' ? node.arguments[0].value : null);
    return new Set(module ? [`ns:${module}`] : []);
  }
  return new Set();
}

function scanMainTranscriptBoundary(source, relativePath) {
  const relative = path.normalize(String(relativePath || '').replace(/\\/g, '/'));
  if (!MAIN_FILES.has(relative)) return [];
  let ast;
  try {
    ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true,
      allowImportExportEverywhere: true, locations: true });
  } catch (error) {
    return [{ line: error.loc?.line || 1, reason: `parse failed: ${String(error.message).slice(0, 160)}` }];
  }
  const root = makeScope(null, 'program');
  const edges = [];
  const calls = [];

  function recordPattern(pattern, expression, evalScope, targetScope, members = [], assignment = false) {
    if (!pattern) return;
    if (pattern.type === 'Identifier') {
      const binding = assignment ? null : declare(targetScope, pattern.name);
      if (expression) edges.push({ binding, expression, scope: evalScope, members,
        assignmentName: assignment ? pattern.name : null, targetScope });
      // Explicit runtime namespace variables are recognized without an import. Literal/object
      // shadows and parameters/catch bindings are not seeded as provider namespaces.
      if (!assignment && RUNTIME_NAMESPACES.has(pattern.name)
        && (!expression || expression.type === 'Identifier' || expression.type === 'MemberExpression')) {
        binding.classes.add(`ns:${RUNTIME_NAMESPACES.get(pattern.name)}`);
      }
    } else if (pattern.type === 'ObjectPattern') {
      for (const property of pattern.properties) {
        if (property.type !== 'Property') continue;
        recordPattern(property.value, expression, evalScope, targetScope,
          [...members, staticKey(property.key, property.computed)], assignment);
      }
    } else if (pattern.type === 'ArrayPattern') {
      for (const element of pattern.elements) recordPattern(element, null, evalScope, targetScope, [], assignment);
    } else if (pattern.type === 'AssignmentPattern') {
      recordPattern(pattern.left, expression, evalScope, targetScope, members, assignment);
    } else if (pattern.type === 'RestElement') {
      recordPattern(pattern.argument, null, evalScope, targetScope, [], assignment);
    }
  }

  function bindParameter(pattern, scope) {
    if (!pattern) return;
    if (pattern.type === 'Identifier') declare(scope, pattern.name);
    else if (pattern.type === 'ObjectPattern') {
      for (const property of pattern.properties) bindParameter(property.type === 'RestElement' ? property.argument : property.value, scope);
    } else if (pattern.type === 'ArrayPattern') {
      for (const element of pattern.elements) bindParameter(element, scope);
    } else if (pattern.type === 'AssignmentPattern') bindParameter(pattern.left, scope);
    else if (pattern.type === 'RestElement') bindParameter(pattern.argument, scope);
  }

  function visitFunction(node, scope, recurse) {
    const child = makeScope(scope, 'function');
    if (node.id) declare(child, node.id.name);
    for (const parameter of node.params) bindParameter(parameter, child);
    for (const parameter of node.params) recurse(parameter, child);
    recurse(node.body, child);
  }

  const visitors = {
    BlockStatement(node, scope, recurse) {
      walk.base.BlockStatement(node, makeScope(scope, 'block'), recurse);
    },
    CatchClause(node, scope, recurse) {
      const child = makeScope(scope, 'catch');
      bindParameter(node.param, child);
      if (node.param) recurse(node.param, child);
      recurse(node.body, child);
    },
    FunctionDeclaration(node, scope, recurse) {
      if (node.id) declare(scope, node.id.name);
      visitFunction(node, scope, recurse);
    },
    FunctionExpression: visitFunction,
    ArrowFunctionExpression: visitFunction,
    ClassDeclaration(node, scope, recurse) {
      if (node.id) declare(scope, node.id.name);
      walk.base.ClassDeclaration(node, scope, recurse);
    },
    VariableDeclaration(node, scope, recurse) {
      for (const declaration of node.declarations) {
        recordPattern(declaration.id, declaration.init, scope, node.kind === 'var' ? functionScope(scope) : scope);
        walk.base.VariableDeclarator(declaration, scope, recurse);
      }
    },
    AssignmentExpression(node, scope, recurse) {
      if (['=', '||=', '&&=', '??='].includes(node.operator)) recordPattern(node.left, node.right, scope, scope, [], true);
      walk.base.AssignmentExpression(node, scope, recurse);
    },
    ImportDeclaration(node, scope) {
      const module = moduleName(node.source.value);
      for (const specifier of node.specifiers) {
        const binding = declare(scope, specifier.local.name);
        if (!module) continue;
        if (specifier.type === 'ImportNamespaceSpecifier') binding.classes.add(`ns:${module}`);
        else if (specifier.type === 'ImportSpecifier') {
          const name = specifier.imported.name || specifier.imported.value;
          if (CATALOG.get(module).has(name)) binding.classes.add(`fn:${module}.${name}`);
        }
      }
    },
    CallExpression(node, scope, recurse) {
      calls.push({ node, scope });
      walk.base.CallExpression(node, scope, recurse);
    },
  };
  for (const type of ['ForStatement', 'ForInStatement', 'ForOfStatement', 'SwitchStatement']) {
    visitors[type] = (node, scope, recurse) => walk.base[type](node, makeScope(scope, 'block'), recurse);
  }
  walk.recursive(ast, root, visitors);
  // Assignment targets resolve only after all lexical/hoisted declarations are collected.
  // An assignment preceding `var load` must label that function-local binding, not a global.
  for (const edge of edges) {
    if (edge.assignmentName) edge.binding = lookup(edge.targetScope, edge.assignmentName) || declare(root, edge.assignmentName);
  }
  // Classifications only grow. Finite bindings × finite namespace/function labels ensure
  // convergence without a depth/iteration limit that could silently hide a long alias chain.
  let changed;
  do {
    changed = false;
    for (const edge of edges) {
      let classes = expressionClasses(edge.expression, edge.scope);
      for (const member of edge.members) classes = projectClasses(classes, member);
      for (const classification of classes) {
        if (edge.binding.classes.has(classification)) continue;
        edge.binding.classes.add(classification);
        changed = true;
      }
    }
  } while (changed);
  const findings = [];
  let omitted = 0;
  for (const { node, scope } of calls) {
    const violation = [...expressionClasses(node.callee, scope)].sort()
      .find((classification) => classification.startsWith('fn:') || classification.startsWith('dynamic:'));
    if (!violation) continue;
    const reason = violation.startsWith('dynamic:')
      ? `dynamic member call on ${violation.slice(8)} requires review`
      : `forbidden ${violation.slice(3)} call`;
    if (findings.length < MAX_FINDINGS) findings.push({ line: node.loc.start.line, reason });
    else omitted += 1;
  }
  if (omitted) findings.push({ line: 1, reason: `${omitted} additional boundary calls omitted from bounded report` });
  return findings;
}

module.exports = { scanMainTranscriptBoundary };
