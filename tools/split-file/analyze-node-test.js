'use strict';

// Build a Model of a node:test file's TOP-LEVEL statements, so tools/split-file/plan-node-test.js can
// pack the test-registering ones (T) into `<base>.NN.test.js` siblings and duplicate the preamble (P) each
// fragment references. The classifier is the product form of an earlier census prototype;
// its constants are those of the classifier.
//
// analyzeNodeTest(source, { entry }) -> {
//   kind: 'node-test', source, ast,
//   header: { start, end, text, fromLine, toLine },      // leading comment/blank lines, copied verbatim
//   directives: [{ start, end, text }],                  // 'use strict' prologue, emitted by every fragment
//   preamble: [{ id, index, start, end, range, lines, names, refs, node }],
//   units:    [{ id, index, start, end, range, lines, refs, node }],
//   refusals: [{ code, line, detail }],
//   titles:   [<title key>],                             // static test titles, source order
//   fns:      Map<name, node>,                           // the file's own functions, for a nested body
// }
//
// Every P/T entry carries its own source offsets AND its "extended" start (the end of the previous
// statement), like analyze.js does: concatenating header + every extended slice reproduces the file
// byte-for-byte, so nothing between two statements (a section comment, a blank line) is lost.
//
// Parser: acorn 8.15.0 + acorn-walk 8.3.4, resolved exactly like tools/split-file/analyze.js:11-22.

let acorn = null;
let walk = null;
try {
  acorn = require('../../node_modules/acorn');
  walk = require('../../node_modules/acorn-walk');
} catch (_ctm) { /* expected: a checkout without packages/ctm dependencies installed; try the root copy */
  try { acorn = require('acorn'); walk = require('acorn-walk'); } catch (_root) { acorn = null; walk = null; /* expected: reported below */ }
}
if (!acorn || !walk) {
  process.stderr.write('[split-file] FATAL: acorn/acorn-walk is not installed in packages/ctm/node_modules\n');
  process.exit(2);
}

const PARSE_OPTIONS = {
  ecmaVersion: 'latest',
  sourceType: 'script',
  allowHashBang: true,
  allowReturnOutsideFunction: true,
  locations: true,
};

// Classifier constants, verbatim.
const TEST_CALLEES = ['test', 'describe', 'it', 'suite'];           // + .only/.skip/.todo members
const HOOK_CALLEES = ['before', 'after', 'beforeEach', 'afterEach'];
// LOAD-SAFE: callable at load time inside a duplicated preamble declaration.
const LOAD_SAFE_FUNCTIONS = ['require', 'String', 'Number', 'Boolean', 'Symbol', 'BigInt',
  'parseInt', 'parseFloat', 'encodeURIComponent',
  'readDashboardClientSource',   // packages/ctm/bin/dashboard-client-source.js:159 — reads files only
  'functionSpans',               // packages/ctm/bin/dashboard-client-source.js:49 — pure regex over a string
  'extractFunctionSource'];      // packages/ctm/tests/helpers/source-slice.js:116 — pure slice; its only write is an
                                 // atomic per-pid temp+rename cache under CTM_TEST_TMP_ROOT (:47-55), idempotent
const LOAD_SAFE_MEMBERS = { path: '*', JSON: '*', Math: '*', util: '*', assert: '*',
  fs: ['readFileSync', 'existsSync', 'readdirSync', 'statSync'], Date: ['UTC', 'parse', 'now'],
  Object: ['freeze', 'keys', 'values', 'entries', 'fromEntries', 'assign', 'create', 'defineProperty', 'getOwnPropertyNames',
    'getOwnPropertyDescriptor', 'getPrototypeOf', 'hasOwnProperty', 'isFrozen'],
  Array: ['from', 'isArray', 'of'], vm: ['createContext', 'runInNewContext', 'runInContext', 'Script'],
  Buffer: ['from', 'alloc', 'concat'], crypto: ['createHash', 'randomUUID'], os: ['tmpdir', 'platform', 'homedir'],
  // `require.resolve` is a pure path computation, the same class as the `require` in
  // LOAD_SAFE_FUNCTIONS beside it (it reads the resolver cache, it never writes).
  require: ['resolve'] };
// `Object.prototype.<m>.call/apply(x, …)` is `Object.<m>(x, …)` — the same read, spelled through
// the prototype. Normalised in `callSafe` before the LOAD_SAFE_MEMBERS lookup.
const PROTOTYPE_READ_CALL = /^([A-Za-z_$][\w$]*)\.prototype\.([A-Za-z_$][\w$]*)\.(?:call|apply)$/;
const LOAD_SAFE_METHODS = ['repeat', 'replace', 'replaceAll', 'slice', 'split', 'join', 'trim', 'map', 'filter', 'concat', 'includes',
  'indexOf', 'match', 'flatMap', 'flat', 'toUpperCase', 'toLowerCase', 'padStart', 'padEnd', 'startsWith', 'endsWith', 'find', 'some',
  'every', 'reduce', 'sort', 'keys', 'values', 'entries', 'at', 'substring', 'toString', 'test', 'exec', 'update', 'digest', 'bind', 'fill', 'get', 'has', 'forEach'];
const LOAD_SAFE_CONSTRUCTORS = ['Set', 'Map', 'WeakMap', 'WeakSet', 'RegExp', 'URL', 'Date', 'Error', 'TypeError', 'TextEncoder', 'TextDecoder', 'AbortController', 'EventEmitter'];
// DENY: reaching any of these from a load-time in-file call closure makes the statement X.
const DENY_CALLEES = /^(writeFileSync|writeFile|appendFileSync|mkdtempSync|mkdtemp|mkdirSync|mkdir|rmSync|rm|unlinkSync|renameSync|copyFileSync|symlinkSync|spawn|spawnSync|exec|execSync|execFile|execFileSync|fork|listen|createServer|connect|setTimeout|setInterval|setImmediate|on|once|chdir|initDb|openDb)$/;
// Plus any assignment to process.env / globalThis / global. These are the three roots the
// classifier treats as process state, matching the "env write" row of DENY_CALLEES.
const PROCESS_ROOTS = /^(process\.env|globalThis|global)\b/;

const TEST_CALLEE_SET = new Set(TEST_CALLEES);
const HOOK_CALLEE_SET = new Set(HOOK_CALLEES);
const LOAD_SAFE_FUNCTION_SET = new Set(LOAD_SAFE_FUNCTIONS);
const LOAD_SAFE_METHOD_SET = new Set(LOAD_SAFE_METHODS);
const LOAD_SAFE_CONSTRUCTOR_SET = new Set(LOAD_SAFE_CONSTRUCTORS);
const FUNCTION_TYPES = /Function/;

function lineIndexOf(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) if (source.charCodeAt(i) === 10) starts.push(i + 1);
  return function lineOf(offset) {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid; else hi = mid - 1;
    }
    return lo + 1;
  };
}

// `test`, `test.only`, `describe.skip`, … -> "test.only"; a computed or call callee -> null.
function calleeName(node) {
  if (!node) return null;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier') {
    const object = node.object.type === 'Identifier' ? node.object.name
      : node.object.type === 'MemberExpression' ? calleeName(node.object) : '?';
    return `${object}.${node.property.name}`;
  }
  return null;
}

function baseName(name) {
  return name ? name.split('.')[0] : null;
}

function isTestCallee(name) {
  return Boolean(name) && TEST_CALLEE_SET.has(baseName(name))
    && (!name.includes('.') || /\.(only|skip|todo|describe)$/.test(name));
}

// Every node of the load-time subtree of `node`: the walk stops AT a function boundary, so a call inside
// a function body is not a load-time call (the analyser never descends into function bodies).
function loadTimeNodes(node, callback) {
  (function visit(current) {
    if (!current || typeof current.type !== 'string') return;
    if (current !== node && FUNCTION_TYPES.test(current.type)) return;
    callback(current);
    for (const key of Object.keys(current)) {
      if (key === 'loc') continue;
      const value = current[key];
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value.type === 'string') visit(value);
    }
  })(node);
}

function allNodes(node, callback) {
  walk.full(node, callback);
}

// A statement slice carries the blank lines/comments that precede it (its extended range). When emitted,
// the empty lines at either edge are dropped -- the join supplies the separator -- so a comment that sits
// between two statements still travels with the statement it precedes. The line count of an entry is the
// count of its trimmed chunk, which is exactly what a fragment's line budget adds up.
function chunkText(text) {
  return text.replace(/^\n+/, '').replace(/\n+$/, '');
}

function chunkLines(text) {
  return chunkText(text).split('\n').length;
}

function collectIdentifiers(node, out) {
  walk.full(node, (child) => { if (child.type === 'Identifier') out.add(child.name); });
  return out;
}

function patternNames(pattern, out = []) {
  if (!pattern) return out;
  switch (pattern.type) {
    case 'Identifier': out.push(pattern.name); break;
    case 'ObjectPattern':
      for (const property of pattern.properties) patternNames(property.type === 'RestElement' ? property.argument : property.value, out);
      break;
    case 'ArrayPattern':
      for (const element of pattern.elements) if (element) patternNames(element, out);
      break;
    case 'AssignmentPattern': patternNames(pattern.left, out); break;
    case 'RestElement': patternNames(pattern.argument, out); break;
    default: break; // MemberExpression and other non-binding targets bind no name
  }
  return out;
}

function declaredNames(statement) {
  if ((statement.type === 'FunctionDeclaration' || statement.type === 'ClassDeclaration') && statement.id) return [statement.id.name];
  if (statement.type === 'VariableDeclaration') return statement.declarations.flatMap((declaration) => patternNames(declaration.id));
  return [];
}

// A statement that is a call whose callee is a plain identifier test/describe/it/suite with an optional
// .only/.skip/.todo — the R-5 nested-cut candidate.
function describeCandidate(statement) {
  if (statement.type !== 'ExpressionStatement') return null;
  const call = statement.expression;
  if (!call || call.type !== 'CallExpression' || call.callee.type !== 'Identifier' || call.callee.name !== 'describe') return null;
  if (call.arguments.length !== 2) return null;
  const title = call.arguments[0];
  if (title.type !== 'Literal' || typeof title.value !== 'string') return null;
  const callback = call.arguments[1];
  if (callback.type !== 'ArrowFunctionExpression' && callback.type !== 'FunctionExpression') return null;
  if (!callback.body || callback.body.type !== 'BlockStatement') return null;
  return { call, title, callback, block: callback.body };
}

// Classify a describe body. The planner and the emitter both go through here so the body
// statements' extended slices -- and therefore the emitted bytes -- are identical on both sides.
function classifyDescribeBody(candidate, source, outerFns) {
  return classifyStatements(candidate.block.body, source, outerFns, candidate.block.start + 1);
}

// Over one statement list: the top-level body of the file, or the body of a describe (R-5's
// nested cut). `outerFns` lets a nested body see the module-level functions it may call at load time.
// `contextStart` is how far back the FIRST statement's extended slice may reach: 0 for a program (the
// header is emitted separately, so a real caller passes the first statement's own offset), or just past a
// describe body's opening `{` — never 0, which would copy the whole file prefix into every nested fragment.
function classifyStatements(statements, source, outerFns, contextStart = 0) {
  const lineOf = lineIndexOf(source);
  const fns = new Map(outerFns || []);
  const declared = new Set();
  for (const statement of statements) {
    for (const name of declaredNames(statement)) declared.add(name);
    if ((statement.type === 'FunctionDeclaration' || statement.type === 'ClassDeclaration') && statement.id) {
      fns.set(statement.id.name, statement);
    } else if (statement.type === 'VariableDeclaration') {
      for (const declaration of statement.declarations) {
        if (declaration.init && /Function|Class/.test(declaration.init.type) && declaration.id.type === 'Identifier') {
          fns.set(declaration.id.name, declaration.init);
        }
      }
    }
  }

  const memoRegisters = new Map();
  const memoDenied = new Map();
  function fnRegistersTests(name, seen = new Set()) {
    if (memoRegisters.has(name)) return memoRegisters.get(name);
    if (seen.has(name)) return false;
    seen.add(name);
    const fn = fns.get(name);
    let result = false;
    if (fn) {
      allNodes(fn, (node) => {
        if (node.type !== 'CallExpression') return;
        const called = calleeName(node.callee);
        if (isTestCallee(called)) result = true;
        else if (called && fns.has(called) && called !== name && fnRegistersTests(called, seen)) result = true;
      });
    }
    memoRegisters.set(name, result);
    return result;
  }

  function fnDenied(name, seen = new Set()) {
    if (memoDenied.has(name)) return memoDenied.get(name);
    if (seen.has(name)) return null;
    seen.add(name);
    const fn = fns.get(name);
    let result = null;
    if (fn) {
      allNodes(fn, (node) => {
        if (result) return;
        if (node.type === 'CallExpression') {
          const called = calleeName(node.callee) || '';
          if (DENY_CALLEES.test(called.split('.').pop())) result = `${name}->${called}`;
          else if (fns.has(called) && called !== name) {
            const nested = fnDenied(called, seen);
            if (nested) result = nested;
          }
        }
        if (node.type === 'AssignmentExpression' && PROCESS_ROOTS.test(calleeName(node.left) || '')) result = `${name}->env/global write`;
      });
    }
    memoDenied.set(name, result);
    return result;
  }

  function callSafe(call) {
    let name = calleeName(call.callee);
    if (call.callee.type === 'MemberExpression' && !call.callee.computed && LOAD_SAFE_METHOD_SET.has(call.callee.property.name)) return true;
    if (!name) return call.callee.type === 'CallExpression' || call.callee.type === 'MemberExpression';
    if (LOAD_SAFE_FUNCTION_SET.has(name)) return true;
    const prototypeCall = PROTOTYPE_READ_CALL.exec(name);
    if (prototypeCall) name = `${prototypeCall[1]}.${prototypeCall[2]}`;
    // A call on a module namespace the file already loads (`require('mod').fn(…)`) is admitted by
    // the same inference `declared.has(object)` applies to an in-file namespace object; DENY_CALLEES stays
    // authoritative on the method name, so `require('node:fs').writeFileSync(…)` is still refused.
    if (call.callee.type === 'MemberExpression' && !call.callee.computed && call.callee.property.type === 'Identifier'
      && !DENY_CALLEES.test(call.callee.property.name)) {
      const object = call.callee.object;
      if (object.type === 'CallExpression' && calleeName(object.callee) === 'require') return true;
    }
    const [object, property] = name.split('.');
    if (property && Object.prototype.hasOwnProperty.call(LOAD_SAFE_MEMBERS, object)) {
      return LOAD_SAFE_MEMBERS[object] === '*' || LOAD_SAFE_MEMBERS[object].includes(property);
    }
    if (fns.has(name)) return !fnDenied(name);
    if (property && declared.has(object)) return true; // a method on an in-file namespace object — load-safe by inference
    return false;
  }

  // The load effect of a top-level statement the copier has no plain-declaration branch for — a
  // guard `if (…) throw`, a `try { … } finally { … }` that installs and restores a module override, a bare
  // call, a top-level loop. `null` means it is safe to copy whole into every fragment; anything else is the
  // reason it is not, reported exactly like the other R-4 refusals.
  function expressionLoadEffect(expression) {
    let why = null;
    loadTimeNodes(expression, (node) => {
      if (why) return;
      if (node.type === 'CallExpression' && !callSafe(node)) why = calleeName(node.callee) || '<expr>';
      if (node.type === 'NewExpression') {
        const constructed = calleeName(node.callee);
        if (!LOAD_SAFE_CONSTRUCTOR_SET.has(constructed) && !fns.has(constructed)) why = `new ${constructed}`;
      }
      if (node.type === 'AwaitExpression') why = 'await';
      // The "env write" row of DENY_CALLEES: a write to process.env / globalThis / global stays a
      // refusal, named by the target exactly as the by-shape tail named it before this branch existed.
      if (node.type === 'AssignmentExpression' && PROCESS_ROOTS.test(calleeName(node.left) || '')) {
        why = calleeName(node.left) || 'env/global write';
      }
    });
    return why;
  }

  function declarationLoadEffect(statement) {
    for (const declaration of statement.declarations) {
      if (!declaration.init) continue;
      const why = expressionLoadEffect(declaration.init);
      if (why) return why;
    }
    return null;
  }

  function statementListLoadEffect(statements) {
    for (const statement of statements) {
      const why = statementLoadEffect(statement);
      if (why) return why;
    }
    return null;
  }

  function testLoadEffect(expression) {
    return expression ? expressionLoadEffect(expression) : null;
  }

  function statementLoadEffect(statement) {
    switch (statement.type) {
      case 'EmptyStatement': case 'DebuggerStatement': case 'ThrowStatement':
        return null;
      case 'BlockStatement': return statementListLoadEffect(statement.body);
      case 'LabeledStatement': return statementLoadEffect(statement.body);
      case 'IfStatement':
        return testLoadEffect(statement.test) || statementLoadEffect(statement.consequent)
          || (statement.alternate ? statementLoadEffect(statement.alternate) : null);
      case 'TryStatement': {
        const parts = [statement.block]
          .concat(statement.handler ? [statement.handler] : [], statement.finalizer ? [statement.finalizer] : []);
        for (const part of parts) {
          const why = statementLoadEffect(part);
          if (why) return why;
        }
        return null;
      }
      case 'CatchClause': return statementLoadEffect(statement.body);
      case 'ForStatement': {
        const init = statement.init;
        const initWhy = !init ? null
          : init.type === 'VariableDeclaration' ? declarationLoadEffect(init) : expressionLoadEffect(init);
        return initWhy || testLoadEffect(statement.test) || testLoadEffect(statement.update)
          || statementLoadEffect(statement.body);
      }
      case 'ForInStatement': case 'ForOfStatement':
        return expressionLoadEffect(statement.right) || statementLoadEffect(statement.body);
      case 'WhileStatement': case 'DoWhileStatement':
        return testLoadEffect(statement.test) || statementLoadEffect(statement.body);
      case 'SwitchStatement': {
        const discriminant = expressionLoadEffect(statement.discriminant);
        if (discriminant) return discriminant;
        for (const clause of statement.cases) {
          const why = statementListLoadEffect(clause.consequent);
          if (why) return why;
        }
        return null;
      }
      case 'FunctionDeclaration': case 'ClassDeclaration': return null;
      case 'VariableDeclaration': return declarationLoadEffect(statement);
      case 'ExpressionStatement': return expressionLoadEffect(statement.expression);
      default: return statement.type; // an unrecognised shape stays refused, named by its own type
    }
  }

  const units = [];
  const preamble = [];
  const refusals = [];
  const directives = [];
  const lets = new Map();
  let cursor = contextStart;

  for (let index = 0; index < statements.length; index += 1) {
    const statement = statements[index];
    const line = statement.loc.start.line;

    // A top-level hook shares a fixture the fragments cannot each own.
    if (statement.type === 'ExpressionStatement' && statement.expression.type === 'CallExpression'
      && HOOK_CALLEE_SET.has(baseName(calleeName(statement.expression.callee)))) {
      refusals.push({ code: 'R-2', line, detail: `hook ${calleeName(statement.expression.callee)}` });
      cursor = statement.end;
      continue;
    }

    // Does this statement register a test at load time?
    let registers = false;
    loadTimeNodes(statement, (node) => {
      if (node.type !== 'CallExpression') return;
      const called = calleeName(node.callee);
      if (isTestCallee(called)) registers = true;
      else if (called && fns.has(called) && fnRegistersTests(called)) registers = true;
    });

    const names = declaredNames(statement);
    const start = cursor;
    cursor = statement.end;
    const entry = {
      id: null,
      index,
      start,
      end: statement.end,
      // The reported range is the STATEMENT's own line span; `start` is the extended offset its slice
      // begins at (the previous statement's end), so the slice carries the blank lines/comments between.
      range: [statement.loc.start.line, statement.loc.end.line],
      lines: chunkLines(source.slice(start, statement.end)),
      names,
      refs: collectIdentifiers(statement, new Set()),
      node: statement,
    };

    // A T statement is cut into a fragment; a function or variable DECLARATION whose body registers tests
    // is a wrapper (native-agent-model-args.test.js:5 rawSourceTest(...)) — preamble, not a unit.
    if (registers && statement.type !== 'FunctionDeclaration' && statement.type !== 'VariableDeclaration') {
      entry.id = `u${units.length + 1}`;
      units.push(entry);
      continue;
    }
    if (statement.type === 'ExpressionStatement' && typeof statement.directive === 'string') {
      directives.push({ start: statement.start, end: statement.end, text: source.slice(statement.start, statement.end) });
      continue;
    }
    if (statement.type === 'FunctionDeclaration' || statement.type === 'ClassDeclaration') {
      entry.id = `p${preamble.length + 1}`;
      preamble.push(entry);
      continue;
    }
    if (statement.type === 'ExpressionStatement' && statement.expression.type === 'CallExpression'
      && calleeName(statement.expression.callee) === 'require') {
      // A bare `require(x);` runs for its side effect (it installs a global) and declares nothing a
      // reference could select, so every fragment carries it, as the original file did.
      entry.always = true;
      entry.id = `p${preamble.length + 1}`;
      preamble.push(entry);
      continue;
    }
    if (statement.type === 'ExpressionStatement' && statement.expression.type === 'AssignmentExpression') {
      const target = calleeName(statement.expression.left) || '';
      const root = target.split('.')[0];
      if (declared.has(root) && fns.has(root)) { // Foo.prototype.x = … / helper.api = …
        // It declares no name of its own, so it travels with the binding it completes: any fragment that
        // pulls in `root` pulls this in too (closureOf). Without it a fragment got the bare class
        // (terminal-history-viewport: `this.term.open is not a function`).
        entry.attachesTo = [root];
        entry.id = `p${preamble.length + 1}`;
        preamble.push(entry);
        continue;
      }
    }
    if (statement.type === 'VariableDeclaration') {
      if (statement.kind !== 'const') for (const name of names) lets.set(name, line);
      let ok = true;
      let why = '';
      for (const declaration of statement.declarations) {
        if (!declaration.init) continue;
        loadTimeNodes(declaration.init, (node) => {
          if (!ok) return;
          if (node.type === 'CallExpression' && !callSafe(node)) { ok = false; why = calleeName(node.callee) || '<expr>'; }
          if (node.type === 'NewExpression') {
            const constructed = calleeName(node.callee);
            if (!LOAD_SAFE_CONSTRUCTOR_SET.has(constructed) && !fns.has(constructed)) { ok = false; why = `new ${constructed}`; }
          }
          if (node.type === 'AwaitExpression') { ok = false; why = 'await'; }
        });
      }
      if (ok) {
        entry.id = `p${preamble.length + 1}`;
        preamble.push(entry);
        continue;
      }
      refusals.push({ code: 'R-4', line, detail: `load-effect ${why}` });
      continue;
    }
    // A top-level statement that neither declares a name the fragments can reference nor
    // registers a test is CARRIED BY EVERY fragment (`always`, exactly like the bare `require(x);` above),
    // so no fragment silently loses its load-time effect. It is admitted only when every statement inside
    // it is load-safe by the same rules; an inner statement that is not still refuses, named by its reason.
    const nested = statementLoadEffect(statement);
    if (nested === null) {
      entry.always = true;
      entry.id = `p${preamble.length + 1}`;
      preamble.push(entry);
      continue;
    }
    refusals.push({ code: 'R-4', line, detail: `load-effect ${nested === statement.type ? loadEffectDetail(statement) : nested}` });
  }

  // A module-level let/var written inside any function is a fixture shared across files.
  if (lets.size > 0) {
    const shared = new Map();
    const record = (name) => { if (!shared.has(name)) shared.set(name, lets.get(name)); };
    for (const statement of statements) {
      walk.ancestor(statement, {
        AssignmentExpression(node, ancestors) {
          if (node.left.type === 'Identifier' && lets.has(node.left.name) && ancestors.some((item) => FUNCTION_TYPES.test(item.type))) record(node.left.name);
        },
        UpdateExpression(node, ancestors) {
          if (node.argument.type === 'Identifier' && lets.has(node.argument.name) && ancestors.some((item) => FUNCTION_TYPES.test(item.type))) record(node.argument.name);
        },
      });
    }
    for (const [name, declarationLine] of shared) refusals.push({ code: 'R-2', line: declarationLine, detail: `shared-binding ${name}` });
  }

  refusals.sort((a, b) => a.line - b.line || a.code.localeCompare(b.code) || a.detail.localeCompare(b.detail));
  return { units, preamble, refusals, directives, fns };
}

// The R-4 detail names the offending callee where there is one (census style: `434:rec.observe`).
function loadEffectDetail(statement) {
  if (statement.type === 'ExpressionStatement' && statement.expression.type === 'CallExpression') {
    return calleeName(statement.expression.callee) || statement.expression.type;
  }
  if (statement.type === 'ExpressionStatement' && statement.expression.type === 'NewExpression') {
    return `new ${calleeName(statement.expression.callee)}`;
  }
  if (statement.type === 'ExpressionStatement' && statement.expression.type === 'AssignmentExpression') {
    const target = calleeName(statement.expression.left) || '';
    if (PROCESS_ROOTS.test(target)) return target;
    return target || statement.expression.type;
  }
  return statement.type;
}

// The static title of a test/it/describe/suite call — the first argument's string value, or, for
// a template literal or any other expression, its raw source text.
function titleOf(argument, source) {
  if (!argument) return '<none>';
  if (argument.type === 'Literal' && typeof argument.value === 'string') return argument.value;
  return source.slice(argument.start, argument.end);
}

function collectTitles(source, ast) {
  const program = ast || acorn.parse(source, PARSE_OPTIONS);
  const titles = [];
  walk.full(program, (node) => {
    if (node.type !== 'CallExpression') return;
    if (!isTestCallee(calleeName(node.callee))) return;
    titles.push(titleOf(node.arguments[0], source));
  });
  return titles;
}

// A raw first-argument text (`'t'`, "t", `t`) back to the same key collectTitles produces.
function titleKeyFromRaw(raw) {
  try {
    const node = acorn.parseExpressionAt(raw, 0, { ecmaVersion: 'latest' });
    if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  } catch (_notAnExpression) { /* expected: an unusual argument text stays its raw source */ }
  return raw;
}

function analyzeNodeTest(source, options = {}) {
  if (options.kind && options.kind !== 'node-test') throw new Error(`analyze: node-test analyzer got kind ${options.kind}`);
  const program = acorn.parse(source, PARSE_OPTIONS);
  const lineOf = lineIndexOf(source);
  const classified = classifyStatements(program.body, source, null, program.body.length > 0 ? program.body[0].start : 0);
  const firstStart = program.body.length > 0 ? program.body[0].start : source.length;
  const header = {
    start: 0,
    end: firstStart,
    text: source.slice(0, firstStart),
    // 1..N of the comment/blank block, or [1, 0] when the file opens with a statement.
    fromLine: 1,
    toLine: firstStart === 0 ? 0 : lineOf(firstStart - 1),
  };
  return {
    kind: 'node-test',
    entry: options.entry || null,
    source,
    ast: program,
    header,
    directives: classified.directives,
    preamble: classified.preamble,
    units: classified.units,
    refusals: classified.refusals,
    titles: collectTitles(source, program),
    fns: classified.fns,
  };
}

module.exports = {
  analyzeNodeTest,
  classifyStatements,
  classifyDescribeBody,
  describeCandidate,
  collectTitles,
  titleKeyFromRaw,
  titleOf,
  calleeName,
  isTestCallee,
  lineIndexOf,
  chunkText,
  chunkLines,
  declaredNames,
  PARSE_OPTIONS,
  TEST_CALLEES,
  HOOK_CALLEES,
  LOAD_SAFE_FUNCTIONS,
  LOAD_SAFE_MEMBERS,
  LOAD_SAFE_METHODS,
  LOAD_SAFE_CONSTRUCTORS,
  DENY_CALLEES,
};
