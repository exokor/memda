'use strict';

// A4 (docs/contributing/split-files.md): minimal ESTree scope resolver for the
// split-section codemod. Answers one question precisely: "which Identifier nodes refer to a
// MODULE-LEVEL (program-scope) binding, and is each one a read or a write?".
//
// Handles: var hoisting to the nearest function, let/const/class block scoping, function
// declarations (block-level ones also var-bind in the enclosing function, Annex B, sloppy
// mode -- conservative for our question), params incl. destructuring/defaults, catch params,
// for-(let|const) loop heads, named function/class expressions, class bodies, labels,
// non-computed member/property keys. `with` and direct `eval` are reported as hazards by the
// caller (they make static resolution impossible); this module only flags them.

const acorn = require('acorn');
const { KEYS } = require('eslint-visitor-keys');

const PARSE_OPTIONS = Object.freeze({
  ecmaVersion: 'latest',
  sourceType: 'script',
  allowReturnOutsideFunction: true,
  allowHashBang: true,
  allowAwaitOutsideFunction: false,
  locations: true,
  ranges: false,
});

function parse(source) {
  return acorn.parse(source, PARSE_OPTIONS);
}

function childKeys(node) {
  return KEYS[node.type] || Object.keys(node).filter((k) => k !== 'loc' && typeof node[k] === 'object');
}

class Scope {
  constructor(kind, node, parent) {
    this.kind = kind; // 'program' | 'function' | 'block' | 'catch' | 'class' | 'fnname'
    this.node = node;
    this.parent = parent;
    this.names = new Map(); // name -> { kind, node, declNode }
  }

  functionScope() {
    let s = this;
    while (s.kind !== 'function' && s.kind !== 'program') s = s.parent;
    return s;
  }

  declare(name, info) {
    if (!this.names.has(name)) this.names.set(name, info);
  }

  resolve(name) {
    for (let s = this; s; s = s.parent) {
      if (s.names.has(name)) return s;
    }
    return null;
  }
}

function patternNames(pattern, out = []) {
  if (!pattern) return out;
  switch (pattern.type) {
    case 'Identifier': out.push(pattern); break;
    case 'ObjectPattern':
      for (const p of pattern.properties) patternNames(p.type === 'RestElement' ? p.argument : p.value, out);
      break;
    case 'ArrayPattern': for (const e of pattern.elements) patternNames(e, out); break;
    case 'RestElement': patternNames(pattern.argument, out); break;
    case 'AssignmentPattern': patternNames(pattern.left, out); break;
    default: break; // MemberExpression targets in assignment patterns declare nothing
  }
  return out;
}

function isFunction(node) {
  return node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression'
    || node.type === 'ArrowFunctionExpression';
}

// Pass 1: build scopes and declarations. Returns Map<node, Scope> for scope-creating nodes.
function buildScopes(program) {
  const scopeOf = new Map();
  const programScope = new Scope('program', program, null);
  scopeOf.set(program, programScope);
  // Per top-level statement, the declaring statement index is recorded for program bindings.
  const topIndex = new Map();
  program.body.forEach((stmt, i) => topIndex.set(stmt, i));
  let currentTop = -1;

  function declareVarLike(scope, kind, idNode, declNode) {
    scope.declare(idNode.name, { kind, node: idNode, declNode, top: scope.kind === 'program' ? currentTop : -1 });
  }

  function visit(node, scope, parent) {
    if (!node || typeof node.type !== 'string') return;
    if (parent === program) currentTop = topIndex.get(node);
    let inner = scope;
    switch (node.type) {
      case 'VariableDeclaration': {
        const target = node.kind === 'var' ? scope.functionScope() : scope;
        for (const d of node.declarations) {
          for (const id of patternNames(d.id)) declareVarLike(target, node.kind, id, node);
        }
        break;
      }
      case 'FunctionDeclaration': {
        if (node.id) {
          declareVarLike(scope, 'function', node.id, node);
          const fs = scope.functionScope();
          if (fs !== scope) declareVarLike(fs, 'function-annexb', node.id, node);
        }
        break;
      }
      case 'ClassDeclaration':
        if (node.id) declareVarLike(scope, 'class', node.id, node);
        break;
      default: break;
    }
    if (isFunction(node)) {
      let outer = scope;
      if (node.type === 'FunctionExpression' && node.id) {
        outer = new Scope('fnname', node, scope);
        outer.declare(node.id.name, { kind: 'fnname', node: node.id, declNode: node, top: -1 });
      }
      inner = new Scope('function', node, outer);
      scopeOf.set(node, inner);
      for (const p of node.params) for (const id of patternNames(p)) inner.declare(id.name, { kind: 'param', node: id, declNode: node, top: -1 });
      if (node.type !== 'ArrowFunctionExpression') inner.declare('arguments', { kind: 'arguments', node, declNode: node, top: -1 });
      // params' default expressions + body
      for (const p of node.params) visit(p, inner, node);
      if (node.body.type === 'BlockStatement') {
        for (const s of node.body.body) visit(s, inner, node.body);
        scopeOf.set(node.body, inner);
      } else {
        visit(node.body, inner, node);
      }
      return;
    }
    if (node.type === 'ClassExpression' || node.type === 'ClassDeclaration') {
      inner = new Scope('class', node, scope);
      if (node.type === 'ClassExpression' && node.id) inner.declare(node.id.name, { kind: 'class', node: node.id, declNode: node, top: -1 });
      scopeOf.set(node, inner);
      if (node.superClass) visit(node.superClass, scope, node);
      visit(node.body, inner, node);
      return;
    }
    if (node.type === 'BlockStatement' || node.type === 'StaticBlock' || node.type === 'SwitchStatement'
      || ((node.type === 'ForStatement' || node.type === 'ForInStatement' || node.type === 'ForOfStatement'))) {
      inner = new Scope(node.type === 'StaticBlock' ? 'function' : 'block', node, scope);
      scopeOf.set(node, inner);
    }
    if (node.type === 'CatchClause') {
      inner = new Scope('catch', node, scope);
      scopeOf.set(node, inner);
      for (const id of patternNames(node.param)) inner.declare(id.name, { kind: 'catch', node: id, declNode: node, top: -1 });
      visit(node.param, inner, node);
      // the catch body block shares bindings visibility; give it its own block scope under catch
      visit(node.body, inner, node);
      return;
    }
    for (const key of childKeys(node)) {
      const child = node[key];
      if (Array.isArray(child)) for (const c of child) visit(c, inner, node);
      else if (child && typeof child.type === 'string') visit(child, inner, node);
    }
  }

  for (const stmt of program.body) visit(stmt, programScope, program);
  return { scopeOf, programScope };
}

// Pass 2: classify every identifier reference. Calls onRef({ id, scope (resolved or null),
// write, stack }) where write is null (read) or 'assign'|'compound'|'logical'|'update'|
// 'destructure'|'forinof', and `stack` is the LIVE ancestor stack (program first, parent of the
// identifier last) -- copy what you need inside onRef, it mutates after the callback returns.
function collectReferences(program, { scopeOf, programScope }, onRef) {
  const hazards = [];
  const stack = [];

  function emit(id, scope, write, extra) {
    onRef({ id, scope: scope.resolve(id.name), fromScope: scope, write, stack, ...extra });
  }

  function enter(node) { stack.push(node); }
  function leave() { stack.pop(); }

  function visitPatternTarget(pattern, scope, mode) {
    if (!pattern) return;
    switch (pattern.type) {
      case 'Identifier': emit(pattern, scope, mode); break;
      case 'ObjectPattern':
        enter(pattern);
        for (const p of pattern.properties) {
          if (p.type === 'RestElement') visitPatternTarget(p.argument, scope, mode);
          else {
            if (p.computed) visit(p.key, scope);
            visitPatternTarget(p.value, scope, mode);
          }
        }
        leave();
        break;
      case 'ArrayPattern':
        enter(pattern);
        for (const e of pattern.elements) visitPatternTarget(e, scope, mode);
        leave();
        break;
      case 'RestElement': visitPatternTarget(pattern.argument, scope, mode); break;
      case 'AssignmentPattern':
        enter(pattern);
        visitPatternTarget(pattern.left, scope, mode);
        visit(pattern.right, scope);
        leave();
        break;
      default: visit(pattern, scope); // MemberExpression target
    }
  }

  function visitBindingPattern(pattern, scope) {
    if (!pattern || pattern.type === 'Identifier') return;
    enter(pattern);
    switch (pattern.type) {
      case 'ObjectPattern':
        for (const p of pattern.properties) {
          if (p.type === 'RestElement') visitBindingPattern(p.argument, scope);
          else {
            if (p.computed) visit(p.key, scope);
            visitBindingPattern(p.value, scope);
          }
        }
        break;
      case 'ArrayPattern': for (const e of pattern.elements) visitBindingPattern(e, scope); break;
      case 'RestElement': visitBindingPattern(pattern.argument, scope); break;
      case 'AssignmentPattern':
        visitBindingPattern(pattern.left, scope);
        visit(pattern.right, scope);
        break;
      default: break;
    }
    leave();
  }

  function visitChildren(node, s) {
    for (const key of childKeys(node)) {
      const child = node[key];
      if (Array.isArray(child)) { for (const c of child) visit(c, s); }
      else if (child && typeof child.type === 'string') visit(child, s);
    }
  }

  function visit(node, scope) {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'Identifier') {
      emit(node, scope, null);
      return;
    }
    const own = scopeOf.get(node);
    const s = own || scope;
    enter(node);
    try {
      switch (node.type) {
        case 'MemberExpression':
          visit(node.object, s);
          if (node.computed) visit(node.property, s);
          return;
        case 'Property':
        case 'MethodDefinition':
        case 'PropertyDefinition':
          if (node.computed) visit(node.key, s);
          visit(node.value, s);
          return;
        case 'LabeledStatement':
          visit(node.body, s);
          return;
        case 'BreakStatement':
        case 'ContinueStatement':
        case 'MetaProperty':
          return;
        case 'VariableDeclaration':
          for (const d of node.declarations) {
            enter(d);
            visitBindingPattern(d.id, s);
            visit(d.init, s);
            leave();
          }
          return;
        case 'FunctionDeclaration':
        case 'FunctionExpression':
        case 'ArrowFunctionExpression': {
          for (const p of node.params) visitBindingPattern(p, s);
          if (node.body.type === 'BlockStatement') {
            enter(node.body);
            for (const st of node.body.body) visit(st, s);
            leave();
          } else visit(node.body, s);
          return;
        }
        case 'ClassDeclaration':
        case 'ClassExpression':
          if (node.superClass) visit(node.superClass, scope);
          visit(node.body, s);
          return;
        case 'CatchClause':
          visitBindingPattern(node.param, s);
          visit(node.body, s);
          return;
        case 'AssignmentExpression': {
          const mode = node.operator === '=' ? 'assign'
            : (node.operator === '||=' || node.operator === '&&=' || node.operator === '??=') ? 'logical' : 'compound';
          if (node.left.type === 'Identifier') emit(node.left, s, mode, { assignment: node });
          else if (node.left.type === 'ObjectPattern' || node.left.type === 'ArrayPattern') visitPatternTarget(node.left, s, 'destructure');
          else visit(node.left, s);
          visit(node.right, s);
          return;
        }
        case 'UpdateExpression':
          if (node.argument.type === 'Identifier') emit(node.argument, s, 'update', { update: node });
          else visit(node.argument, s);
          return;
        case 'ForInStatement':
        case 'ForOfStatement':
          if (node.left.type === 'VariableDeclaration') visit(node.left, s);
          else visitPatternTarget(node.left, s, 'forinof');
          visit(node.right, s);
          visit(node.body, s);
          return;
        case 'WithStatement':
          hazards.push({ kind: 'with-statement', node });
          break;
        case 'CallExpression':
          if (node.callee.type === 'Identifier' && node.callee.name === 'eval') hazards.push({ kind: 'direct-eval', node });
          break;
        default: break;
      }
      visitChildren(node, s);
    } finally {
      leave();
    }
  }

  enter(program);
  for (const stmt of program.body) visit(stmt, programScope);
  leave();
  return hazards;
}

// Convenience: analyze a whole file. Returns { ast, programScope, refs, hazards } where refs is
// the list of references resolving to the program scope.
function analyzeModule(source) {
  const ast = parse(source);
  const scopes = buildScopes(ast);
  const refs = [];
  const hazards = collectReferences(ast, scopes, (r) => {
    if (r.scope === scopes.programScope) refs.push(r);
  });
  return { ast, programScope: scopes.programScope, scopeOf: scopes.scopeOf, refs, hazards };
}

module.exports = { parse, buildScopes, collectReferences, analyzeModule, patternNames, PARSE_OPTIONS, childKeys };
