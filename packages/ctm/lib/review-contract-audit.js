'use strict';

const acorn = require('acorn');
const walk = require('acorn-walk');

function parseJavaScript(source, sourceFile = '<source>') {
  return acorn.parse(String(source || ''), {
    ecmaVersion: 'latest',
    sourceType: 'script',
    locations: true,
    allowHashBang: true,
    allowAwaitOutsideFunction: true,
    sourceFile,
  });
}

function inlineScripts(html) {
  const source = String(html || '');
  const scripts = [];
  const re = /<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = re.exec(source))) {
    if (/\bsrc\s*=/.test(match[0].slice(0, match[0].indexOf('>')))) continue;
    const body = match[1];
    const bodyOffset = match.index + match[0].indexOf('>') + 1;
    const lineOffset = source.slice(0, bodyOffset).split('\n').length - 1;
    scripts.push({ source: body, lineOffset });
  }
  return scripts;
}

function functionNodes(ast, names) {
  const wanted = new Set(names);
  const found = new Map();
  walk.simple(ast, {
    FunctionDeclaration(node) {
      if (node.id && wanted.has(node.id.name)) found.set(node.id.name, node);
    },
    VariableDeclarator(node) {
      if (node.id?.type !== 'Identifier' || !wanted.has(node.id.name)) return;
      if (node.init?.type === 'ArrowFunctionExpression' || node.init?.type === 'FunctionExpression') {
        found.set(node.id.name, node.init);
      }
    },
  });
  return found;
}

function sourceFor(source, node) {
  return source.slice(node.start, node.end);
}

// Canonical V2 ownership: the worker's `buildSessionMessagesPageResponseFromRows` case dispatches the
// producer, and that producer's own `runWorkerOp` entrypoint stamps the envelope. Both halves are
// checked structurally on the ACTUAL supplied source, so a dead neighbor, a decoy function or a
// comment/string mention of the same name never satisfies either owner.
function _switchCaseForLiteral(ast, literal) {
  let found = null;
  walk.simple(ast, {
    SwitchCase(node) {
      if (found || node.test?.type !== 'Literal' || node.test.value !== literal) return;
      found = node;
    },
  });
  return found;
}

function _localRequireBinding(node, request) {
  let name = null;
  walk.simple(node, {
    VariableDeclarator(declarator) {
      if (name || declarator.id?.type !== 'Identifier') return;
      const init = declarator.init;
      if (init?.type !== 'CallExpression' || init.callee?.type !== 'Identifier' || init.callee.name !== 'require') return;
      if (init.arguments.length !== 1) return;
      const specifier = init.arguments[0];
      if (specifier?.type === 'Literal' && specifier.value === request) name = declarator.id.name;
    },
  });
  return name;
}

function _callsMember(node, objectName, propertyName) {
  let found = false;
  walk.simple(node, {
    CallExpression(call) {
      if (found) return;
      const callee = call.callee;
      if (callee?.type !== 'MemberExpression' || callee.computed) return;
      if (callee.object?.type !== 'Identifier' || callee.object.name !== objectName) return;
      if (callee.property?.type !== 'Identifier' || callee.property.name !== propertyName) return;
      found = true;
    },
  });
  return found;
}

function canonicalRowPageWorkerDispatchesV2(workerSource) {
  const source = String(workerSource || '');
  if (!/\S/.test(source)) return false;
  const ast = parseJavaScript(source, 'workers/read-pool-worker.js');
  const opCase = _switchCaseForLiteral(ast, 'buildSessionMessagesPageResponseFromRows');
  if (!opCase) return false;
  const binding = _localRequireBinding(opCase, '../lib/conversation-page-v2');
  return !!binding && _callsMember(opCase, binding, 'runWorkerOp');
}

function canonicalRowPageProducerStampsV2(rowPageSource) {
  const source = String(rowPageSource || '');
  if (!/\S/.test(source)) return false;
  const ast = parseJavaScript(source, 'lib/conversation-page-v2.js');
  const owner = functionNodes(ast, ['runWorkerOp']).get('runWorkerOp');
  return !!owner && _callsMember(owner, 'protocol', 'ensureV2ConversationEnvelope');
}

function auditReviewEmptyRendering(source, options = {}) {
  const terminalCopy = String(options.terminalCopy || 'No messages in this session.');
  const ast = parseJavaScript(source);
  const violations = [];
  walk.fullAncestor(ast, (node, _state, ancestors) => {
    if (node.type !== 'Literal' || node.value !== terminalCopy) return;
    const branches = ancestors.filter((ancestor) => ancestor.type === 'IfStatement');
    const proof = branches.some((branch) => {
      const branchSource = sourceFor(source, branch);
      return /settled(?:-empty|Empty)?/.test(branchSource);
    });
    if (!proof) {
      violations.push({ line: node.loc.start.line, message: 'terminal empty copy lacks settled proof' });
    }
  });
  return violations;
}

function auditSettledCoverage(source, options = {}) {
  const ast = parseJavaScript(source);
  const functions = functionNodes(ast, ['sendMessages', 'sendPaginatedMessagePage']);
  const violations = [];
  if (functions.size === 0) {
    const canonical = functionNodes(ast, ['_buildSessionMessagesPageResponseFromRowsOffThread'])
      .get('_buildSessionMessagesPageResponseFromRowsOffThread');
    if (!canonical || !/buildSessionMessagesPageResponseFromRows/.test(sourceFor(source, canonical))) {
      violations.push({ line: 1, message: 'canonical row-page response helper is missing' });
    }
    if (!canonicalRowPageWorkerDispatchesV2(options.rowWorkerSource)) {
      violations.push({ line: 1, message: 'canonical row-page worker does not dispatch the v2 producer' });
    }
    if (!canonicalRowPageProducerStampsV2(options.rowPageSource)) {
      violations.push({ line: 1, message: 'canonical row-page producer does not stamp the v2 envelope' });
    }
    if (!/Protocol\.pendingConversationEnvelope\s*\(/.test(source)) {
      violations.push({ line: 1, message: 'canonical pending responses do not stamp readiness' });
    }
    return violations;
  }
  for (const name of ['sendMessages', 'sendPaginatedMessagePage']) {
    const node = functions.get(name);
    if (!node) {
      violations.push({ line: 1, message: `${name} is missing` });
      continue;
    }
    if (!/_withConversationFreshness\s*\(/.test(sourceFor(source, node))) {
      violations.push({ line: node.loc.start.line, message: `${name} does not stamp conversation freshness` });
    }
  }
  return violations;
}

function _callsEpilogue(source, finalizer) {
  return !!finalizer && /_reviewExitEpilogue\s*\(/.test(sourceFor(source, finalizer));
}

function auditReviewEpilogue(source) {
  const ast = parseJavaScript(source);
  const review = functionNodes(ast, ['reviewSession']).get('reviewSession');
  if (!review) return [{ line: 1, message: 'reviewSession is missing' }];
  const violations = [];
  walk.fullAncestor(review.body, (node, _state, ancestors) => {
    if (node.type !== 'ReturnStatement') return;
    const protectedByFinally = ancestors.some(
      (ancestor) => ancestor.type === 'TryStatement' && _callsEpilogue(source, ancestor.finalizer),
    );
    const beforeReviewOwnership = node.end < source.indexOf('const reviewRequestId', review.start);
    if (!protectedByFinally && !beforeReviewOwnership) {
      violations.push({ line: node.loc.start.line, message: 'reviewSession return bypasses _reviewExitEpilogue' });
    }
  });
  return violations;
}

function auditReviewHtml(html, options = {}) {
  const results = [];
  for (const script of inlineScripts(html)) {
    let violations;
    try { violations = auditReviewEmptyRendering(script.source, options); }
    catch { continue; }
    results.push(...violations.map((violation) => ({ ...violation, line: violation.line + script.lineOffset })));
  }
  return results;
}

module.exports = {
  auditReviewEmptyRendering,
  auditReviewEpilogue,
  auditReviewHtml,
  auditSettledCoverage,
  inlineScripts,
  parseJavaScript,
};
