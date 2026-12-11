#!/usr/bin/env node
'use strict';

// Test-hygiene ratchet lint. Companion to
// tools/env-mutation-lint.js / tools/tier-placement-lint.js -- same config/baseline
// conventions, same CLI shape.
//
// Independent rules, each scanning *.test.js files under the configured tier
// roots for a pattern that makes a test flaky, slow, or a pure-source-lint
// candidate rather than a real behavior test. Wall-clock assertions and
// literal sleeps are retired: timing is tools/test-timing-lint.js's alone.
//   random-port           -- Math.random() used to pick a port, or a literal
//                                port >= 1024 passed to .listen(). The port line is a
//                                port token / call shape (H3_PORT_RE below), never any
//                                word that merely contains "port" (report, support,
//                                import, export, portal, transport).
//   initdb-per-test       -- more than one initDb() call in a file, or any
//                                initDb() inside beforeEach()/test()/it()
//   pure-source-lint      -- reads production source text without importing it
//                                as a module (should be a lint, not a test)
//   out-of-repo-read      -- reads an absolute path outside the repo
//   in-tree-write         -- writeFileSync/writeFile/mkdirSync/mkdtempSync/
//                                appendFileSync/cpSync/renameSync whose first
//                                argument mentions __dirname, process.cwd(), or a
//                                relative literal starting with '.' (exempt: files
//                                under tests*/helpers/, or a path built from
//                                os.tmpdir()/mkdtempSync())
//   listen-zero-probe     -- .listen(0) in a file outside tests*/helpers/
//                                that never reads its own .address() back (
//                                an in-process server reading its own port is
//                                not a probe)
//
// Every violator not already in the baseline fails. Baseline direction is DOWN,
// never up -- see --update-baseline below.
//
// Usage:
//   node tools/test-hygiene-lint.js --config <path> [--init-baseline|--update-baseline|--report]

const fs = require('node:fs');
const path = require('node:path');
const { readLintSource } = require('./lib/a4-virtual');
const { maskNonCode } = require('./lib/lint-mask');
const { walk } = require('./classify-test-tier');

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

// --- glob matching for the whitelist (same shape as tools/file-size-lint.js's
// matchesGlobPath, duplicated locally rather than importing from a file this
// lint may not touch). ---
function globRegex(glob) {
  const clean = String(glob).replace(/\\/g, '/');
  let pattern = '';
  for (let index = 0; index < clean.length; index += 1) {
    const char = clean[index];
    if (char === '*' && clean[index + 1] === '*') {
      if (clean[index + 2] === '/') {
        pattern += '(?:.*/)?';
        index += 2;
      } else {
        pattern += '.*';
        index += 1;
      }
    } else if (char === '*') {
      pattern += '[^/]*';
    } else if (char === '?') {
      pattern += '[^/]';
    } else {
      pattern += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${pattern}$`);
}

function matchesWhitelist(rel, patterns) {
  for (const pattern of patterns || []) {
    const clean = String(pattern || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!clean) continue;
    if (/[*?]/.test(clean)) {
      if (globRegex(clean).test(rel)) return true;
    } else if (rel === clean || rel.startsWith(`${clean}/`)) {
      return true;
    }
  }
  return false;
}

function lineOf(source, index) {
  return source.slice(0, index).split('\n').length;
}

function lineText(source, line) {
  return (source.split('\n')[line - 1] || '').trim();
}

// Top-level comma-separated argument texts of the call whose '(' is at openParenIndex.
function extractTopLevelArgs(text, openParenIndex) {
  const args = [];
  let depth = 0;
  let start = openParenIndex + 1;
  for (let i = openParenIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      if (depth === 0) {
        args.push(text.slice(start, i));
        return args;
      }
    } else if (ch === ',' && depth === 1) {
      args.push(text.slice(start, i));
      start = i + 1;
    }
  }
  return args;
}

// --- random-port ---
const H3_RANDOM_RE = /Math\.random\(\)/g;
// What counts as a port LINE for the ±3-line window below. A bare /port/i made any word
// that merely CONTAINS "port" a hit -- report, support, import, export, exports, portal,
// transport, important -- so `module.exports` alone put nearly every top-of-file
// Math.random() at risk (a latent false positive: both projects' H-3 baselines are empty,
// so the first test written near one of those words would have gone red with nothing to
// grandfather it). A port is instead one of:
//   1. `port`/`ports` in any case not preceded by a letter and not followed by a
//      lowercase letter -- port, PORT, .port, port:, base_port, portNumber, PORT_MAX;
//   2. `Port`/`Ports` closing a composed name -- basePort, listenerPort, pickPort, and the
//      acronym forms HTTPPort/TCPPort. The capital P is what separates these from
//      report/support/import/export, whose "p" is lowercase; an all-lowercase compound
//      (freeport, portfinder, airport) is therefore NOT matched -- the accepted trade-off,
//      since that same shape is exactly what makes report/support safe;
//   3. a `.listen(<literal>)` bind of a real port -- server.listen(3456), server.listen( 8080),
//      the same >= 1024 threshold H3_LISTEN_RE applies file-wide. ONLY the digits match, so
//      three things that are NOT a port line stay clean: the ephemeral `listen(0)` this rule's
//      own reason recommends (in every spelling, including one split across lines), a unix
//      socket path passed to listen, and a bare identifier (`listen(p)`, `listen(sockPath)`)
//      -- neither a socket path nor an identifier is a port, and an identifier that IS
//      port-named is already alt 1/alt 2 above.
// The ±3-line window stays: it is what catches a helper that names the port above the
// draw (`function randomPort() { return 2000 + Math.floor(Math.random() * 1000); }`).
const H3_PORT_RE = new RegExp([
  '(?<![A-Za-z])[Pp][Oo][Rr][Tt][Ss]?(?![a-z])',
  '(?<=[A-Za-z0-9])Ports?(?![a-z])',
  '\\.listen\\s*\\(\\s*[1-9]\\d{3,}',
].join('|'));
const H3_LISTEN_RE = /\.listen\s*\(\s*(\d+)/g;

function checkH3(masked) {
  const lines = masked.split('\n');
  const violations = [];

  let match;
  H3_RANDOM_RE.lastIndex = 0;
  while ((match = H3_RANDOM_RE.exec(masked)) !== null) {
    const lineNo = lineOf(masked, match.index);
    const start = Math.max(1, lineNo - 3);
    const end = Math.min(lines.length, lineNo + 3);
    let sawPort = false;
    for (let l = start; l <= end; l += 1) {
      if (H3_PORT_RE.test(lines[l - 1])) { sawPort = true; break; }
    }
    if (sawPort) {
      violations.push({ line: lineNo, reason: 'Math.random() used near a port-related line -- use tools/wait-for.js / an ephemeral port (listen(0)) instead' });
    }
  }

  H3_LISTEN_RE.lastIndex = 0;
  while ((match = H3_LISTEN_RE.exec(masked)) !== null) {
    const port = Number(match[1]);
    if (port >= 1024) {
      violations.push({ line: lineOf(masked, match.index), reason: `.listen(${port}) uses a fixed, non-ephemeral port literal` });
    }
  }
  return violations;
}

// --- initdb-per-test ---
const H4_INITDB_RE = /\binitDb\s*\(/g;
const H4_SCOPE_TOKEN_RE = /\b(beforeEach|before|test|it|describe)\s*\(/g;
const H4_DISALLOWED_SCOPES = new Set(['beforeEach', 'test', 'it']);

function findMatchingParenEnd(text, openParenIndex) {
  let depth = 0;
  for (let i = openParenIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function checkH4(masked) {
  const violations = [];

  const initDbIndexes = [];
  let match;
  H4_INITDB_RE.lastIndex = 0;
  while ((match = H4_INITDB_RE.exec(masked)) !== null) {
    // A `function initDb(...) {}` declaration matches the same token as a call
    // site -- skip it, only real invocations count.
    const before = masked.slice(Math.max(0, match.index - 20), match.index);
    if (/function\s*\*?\s*$/.test(before)) continue;
    initDbIndexes.push(match.index);
  }

  if (initDbIndexes.length > 1) {
    for (let i = 1; i < initDbIndexes.length; i += 1) {
      violations.push({
        line: lineOf(masked, initDbIndexes[i]),
        reason: `more than one initDb() call in file (call #${i + 1} of ${initDbIndexes.length})`,
      });
    }
  }

  const scopeSpans = [];
  H4_SCOPE_TOKEN_RE.lastIndex = 0;
  while ((match = H4_SCOPE_TOKEN_RE.exec(masked)) !== null) {
    const openParenIndex = match.index + match[0].length - 1;
    const closeParenIndex = findMatchingParenEnd(masked, openParenIndex);
    if (closeParenIndex < 0) continue;
    scopeSpans.push({ name: match[1], start: match.index, end: closeParenIndex });
  }

  for (const idx of initDbIndexes) {
    let innermost = null;
    for (const span of scopeSpans) {
      if (idx >= span.start && idx <= span.end) {
        if (!innermost || (span.end - span.start) < (innermost.end - innermost.start)) innermost = span;
      }
    }
    if (innermost && H4_DISALLOWED_SCOPES.has(innermost.name)) {
      violations.push({
        line: lineOf(masked, idx),
        reason: `initDb() called inside ${innermost.name}() callback -- only module scope or before() may call initDb()`,
      });
    }
  }
  return violations;
}

// --- pure-source-lint ---
const H5_READFILESYNC_RE = /readFileSync\s*\([^)]*\)/g;
const H5_TARGET_SUBSTRINGS = ['server.js', 'db.js', 'index.html', 'public/js', 'lib/', 'workers/', '.css'];
const H5_HELPER_REQUIRE_RE = /require\(\s*['"][^'"]*helpers\/(?:source-slice|dashboard-client-source)['"]\s*\)/;
// Parse calls rather than treating a require() or VM name inside fixture text
// as executable code. Dependencies are declared by CTM's lint toolchain.
function sourceExecutionEvidence(source) {
  const acorn = require(require.resolve('acorn', { paths: [path.join(__dirname, '..', 'packages', 'ctm')] }));
  let ast;
  try { ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowReturnOutsideFunction: true }); }
  catch { return { productionImport: false, executesSource: false }; }
  const nodes = [];
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (typeof node.type === 'string') nodes.push(node);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === 'object') walk(value);
    }
  }
  walk(ast);
  const nameOf = (node) => node?.type === 'Identifier' ? node.name
    : node?.type === 'MemberExpression' && !node.computed ? node.property.name : '';
  // A production import is spelled either relatively (`./lib/foo`) or through the workspace scope
  // the export gives a package (`@memda/<pkg>/<file>`, the same specifier tools/lib-repo-layout.js
  // maps); both name code under test, so both count as import evidence.
  const productionPath = (value) => typeof value === 'string' && /^(?:(?:\.\.\/)+|@memda\/)/.test(value)
    && !value.split('/').some((part) => /^(?:tests?(?:-.*)?|fixtures|helpers|node_modules)$/.test(part));
  const productionImport = nodes.some((node) =>
    (node.type === 'CallExpression' && nameOf(node.callee) === 'require' && productionPath(node.arguments[0]?.value))
    || (node.type === 'ImportDeclaration' && productionPath(node.source.value)));
  const reads = new Set(['readFileSync', 'readDashboardClientSource', 'readServerWithSessionCreate', 'extractFunctionSource']);
  // A call to a LOCAL function whose return value carries
  // source text itself carries source text. A local function is a
  // FunctionDeclaration with an id, or a VariableDeclarator whose init is an
  // ArrowFunctionExpression/FunctionExpression (the callee is then the
  // declarator's identifier name). Without this, `function fn(){ return
  // extractFunctionSource(readFileSync(...)); } vm.runInNewContext(fn(), {})`
  // loses taint at the call and is misflagged as a pure-source lint.
  const localFunctions = new Map();
  for (const node of nodes) {
    if (node.type === 'FunctionDeclaration' && node.id?.type === 'Identifier') {
      localFunctions.set(node.id.name, node);
    } else if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier'
      && (node.init?.type === 'ArrowFunctionExpression' || node.init?.type === 'FunctionExpression')) {
      localFunctions.set(node.id.name, node.init);
    }
  }
  const FUNCTION_NODE_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
  const tainted = new Set();
  const returnsSource = new Set();
  function carriesSource(node) {
    if (!node || typeof node !== 'object') return false;
    if (node.type === 'Identifier') return tainted.has(node.name);
    if (node.type === 'Literal') return false;
    if (node.type === 'CallExpression' && reads.has(nameOf(node.callee))) return true;
    if (node.type === 'CallExpression' && node.callee?.type === 'Identifier' && returnsSource.has(node.callee.name)) return true;
    return Object.values(node).some((value) => Array.isArray(value) ? value.some(carriesSource)
      : value && typeof value === 'object' && carriesSource(value));
  }
  // Any ReturnStatement in the function's OWN body (never inside a nested
  // function) with a source-carrying argument; an arrow's expression body counts.
  function functionReturnsSource(fnNode) {
    if (fnNode.type === 'ArrowFunctionExpression' && fnNode.body.type !== 'BlockStatement') {
      return carriesSource(fnNode.body);
    }
    let found = false;
    (function scan(node) {
      if (found || !node || typeof node !== 'object') return;
      if (typeof node.type === 'string') {
        if (FUNCTION_NODE_TYPES.has(node.type)) return;
        if (node.type === 'ReturnStatement') {
          if (carriesSource(node.argument)) found = true;
          return;
        }
      }
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) value.forEach(scan);
        else if (value && typeof value === 'object') scan(value);
      }
    })(fnNode.body);
    return found;
  }
  let changed;
  do {
    changed = false;
    for (const node of nodes) {
      const target = node.type === 'VariableDeclarator' ? node.id : node.type === 'AssignmentExpression' ? node.left : null;
      const value = node.type === 'VariableDeclarator' ? node.init : node.right;
      if (target?.type === 'Identifier' && !tainted.has(target.name) && carriesSource(value)) {
        tainted.add(target.name); changed = true;
      }
    }
    for (const [name, fnNode] of localFunctions) {
      if (returnsSource.has(name)) continue;
      if (functionReturnsSource(fnNode)) { returnsSource.add(name); changed = true; }
    }
  } while (changed);
  const compiled = new Set(nodes.filter((node) => node.type === 'VariableDeclarator' && node.id.type === 'Identifier'
    && node.init?.type === 'NewExpression' && nameOf(node.init.callee) === 'Function' && node.init.arguments.some(carriesSource))
    .map((node) => node.id.name));
  const sinks = new Set(['runInNewContext', 'runInContext', 'runInThisContext', 'eval']);
  const executesSource = nodes.some((node) => node.type === 'CallExpression' && (
    (sinks.has(nameOf(node.callee)) && (node.arguments.some(carriesSource) || carriesSource(node.callee.object)))
    || (node.callee.type === 'Identifier' && compiled.has(node.callee.name))
    || (node.callee.type === 'NewExpression' && nameOf(node.callee.callee) === 'Function' && node.callee.arguments.some(carriesSource))
  ));
  return { productionImport, executesSource };
}

function checkH5(source, projectRoot, rel) {
  // `line` stays 1: baseline keys are `${file}#sha1(lineText(source, 1))`, so a
  // changed line number would invalidate every grandfathered row. `displayLine`
  // is the human-facing location: the first readFileSync(...) that reads a
  // production-source target, else the source-slice/dashboard-client-source
  // require() -- whichever actually made the file read production source.
  let readsSource = false;
  let displayLine = 0;
  let match;
  H5_READFILESYNC_RE.lastIndex = 0;
  while ((match = H5_READFILESYNC_RE.exec(source)) !== null) {
    if (H5_TARGET_SUBSTRINGS.some((part) => match[0].includes(part))) {
      readsSource = true;
      displayLine = lineOf(source, match.index);
      break;
    }
  }
  if (!readsSource) {
    const helperIndex = source.search(H5_HELPER_REQUIRE_RE);
    if (helperIndex >= 0) {
      readsSource = true;
      displayLine = lineOf(source, helperIndex);
    }
  }
  if (!readsSource) return [];
  const evidence = sourceExecutionEvidence(source);
  if (evidence.productionImport || evidence.executesSource) return [];
  return [{
    line: 1,
    displayLine,
    reason: 'reads production source text but neither imports the code under test nor executes the text it read. fix: require() the module under test, or pass the read text to vm.runIn*Context / new Function — directly, through a local variable, or through a local helper that returns it (e.g. const src = extractFunctionSource(html, "name"); vm.runInNewContext(src, ctx)). A test that only asserts on source text is what H-5 forbids.',
  }];
}

// --- out-of-repo-read ---
const H6_READ_RE = /\b(?:readFileSync|existsSync|readdirSync)\s*\(\s*(['"])(\/(?:Users|home|opt|etc)\/[^'"]*)\1/g;

function checkH6(source, projectRoot) {
  const violations = [];
  let match;
  H6_READ_RE.lastIndex = 0;
  while ((match = H6_READ_RE.exec(source)) !== null) {
    const literalPath = match[2];
    const resolvedRoot = path.resolve(projectRoot) + path.sep;
    if ((literalPath + path.sep).startsWith(resolvedRoot) || path.resolve(literalPath) === path.resolve(projectRoot)) continue;
    violations.push({ line: lineOf(source, match.index), reason: `reads an absolute path outside the repo root: ${literalPath}` });
  }
  return violations;
}

// --- in-tree-write ---
// writeFileSync|writeFile|mkdirSync|mkdtempSync|appendFileSync|cpSync|renameSync
// whose first argument mentions __dirname, process.cwd(), or a relative literal
// starting with '.' -- unless the file lives under tests*/helpers/ (those files
// ARE the sanctioned place for fixture scaffolding) or the path is built from
// os.tmpdir()/mkdtempSync() (the sanctioned in-test pattern, tracked through a
// same-line variable assignment so `const dir = path.join(os.tmpdir(), 'x-')`
// followed by `writeFileSync(path.join(dir, 'f'), ...)` is not flagged).
const H7_FN_RE = /\b(writeFileSync|writeFile|mkdirSync|mkdtempSync|appendFileSync|cpSync|renameSync)\s*\(/g;
const H7_TMP_VAR_RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*[^;\n]*(?:os\.tmpdir\(\)|mkdtempSync\()/g;
const H7_HELPERS_RE = /(^|\/)tests[^/]*\/helpers\//;

function checkH7(masked, source, rel) {
  if (H7_HELPERS_RE.test(rel || '')) return [];

  const tmpVars = new Set();
  let vm;
  H7_TMP_VAR_RE.lastIndex = 0;
  while ((vm = H7_TMP_VAR_RE.exec(masked)) !== null) tmpVars.add(vm[1]);

  const violations = [];
  let match;
  H7_FN_RE.lastIndex = 0;
  while ((match = H7_FN_RE.exec(masked)) !== null) {
    // Skip `function writeFileSync(...) {}`-shaped declarations, the same guard as H-4.
    const before = masked.slice(Math.max(0, match.index - 20), match.index);
    if (/function\s*\*?\s*$/.test(before)) continue;

    const openParenIndex = match.index + match[0].length - 1;
    const args = extractTopLevelArgs(masked, openParenIndex);
    if (!args.length) continue;
    const firstArg = args[0].trim();
    if (!firstArg) continue;
    if (/os\.tmpdir\(\)|mkdtempSync\(/.test(firstArg)) continue;
    if (/^[A-Za-z_$][\w$]*$/.test(firstArg) && tmpVars.has(firstArg)) continue;

    const mentionsDirname = /\b__dirname\b/.test(firstArg);
    const mentionsCwd = /process\.cwd\(\)/.test(firstArg);
    const relLiteral = /^['"]\./.test(firstArg);
    if (mentionsDirname || mentionsCwd || relLiteral) {
      violations.push({
        line: lineOf(masked, match.index),
        reason: `${match[1]}(${firstArg}, ...) writes in-tree (mentions __dirname/process.cwd()/a relative literal) -- move under tests*/helpers/ or derive the path from os.tmpdir()/mkdtempSync()`,
      });
    }
  }
  return violations;
}

// --- listen-zero-probe ---
// `.listen(0, ...)` in a test file outside tests*/helpers/ with NO `.address()`
// read anywhere in the file: a port was bound and never read back, so the file
// is either racing a hand-rolled number or leaking a listener. EXEMPT when the
// file reads `.address()`. NOTE: the
// exemption is file-granular, so a probe-then-close-then-rebind TOCTOU in a file
// that also reads .address() for any server is NOT caught -- H-8 is a
// necessary-not-sufficient floor; the named probe sites are burned down by
// review, not by this rule.
const H8_LISTEN_ZERO_RE = /\.listen\(\s*0\b/g;
const H8_ADDRESS_RE = /\.address\(\)/;

function checkH8(masked, rel) {
  if (H7_HELPERS_RE.test(rel || '')) return [];
  if (H8_ADDRESS_RE.test(masked)) return [];

  const violations = [];
  let match;
  H8_LISTEN_ZERO_RE.lastIndex = 0;
  while ((match = H8_LISTEN_ZERO_RE.exec(masked)) !== null) {
    violations.push({
      line: lineOf(masked, match.index),
      reason: '.listen(0) probe without reading .address() back in this file -- either read server.address().port here, or hand the port to the child so it binds and reports its own port back',
    });
  }
  return violations;
}

const RULE_CHECKERS = {
  'H-3': (ctx) => checkH3(ctx.masked),
  'H-4': (ctx) => checkH4(ctx.masked),
  'H-5': (ctx) => checkH5(ctx.source, ctx.projectRoot, ctx.rel),
  'H-6': (ctx) => checkH6(ctx.source, ctx.projectRoot),
  'H-7': (ctx) => checkH7(ctx.masked, ctx.source, ctx.rel),
  'H-8': (ctx) => checkH8(ctx.masked, ctx.rel),
};

function loadConfig(args) {
  const requested = option(args, '--config');
  if (!requested) throw new Error('usage: test-hygiene-lint.js --config <path> [--update-baseline|--init-baseline|--report]');
  const configPath = path.resolve(requested);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const configDir = path.dirname(configPath);
  const projectRoot = path.resolve(configDir, '..');
  const baselinePath = path.resolve(configDir, config.baselinePath || 'test-hygiene-baseline.json');
  const tiers = config.tiers && config.tiers.length ? config.tiers : ['tests', 'tests-integration', 'tests-e2e'];
  const rules = config.rules && config.rules.length ? config.rules : Object.keys(RULE_CHECKERS);
  const whitelist = config.whitelist || [];
  return { config, projectRoot, baselinePath, tiers, rules, whitelist };
}

function scanProject({ projectRoot, tiers, rules, whitelist }) {
  const byRule = {};
  for (const rule of rules) byRule[rule] = [];

  for (const tierRel of tiers) {
    const tierRoot = path.join(projectRoot, tierRel);
    for (const abs of walk(tierRoot)) {
      const rel = path.relative(projectRoot, abs).split(path.sep).join('/');
      if (matchesWhitelist(rel, whitelist)) continue;
      const source = readLintSource(abs);
      const masked = maskNonCode(source);
      const ctx = { source, masked, projectRoot, rel };
      for (const rule of rules) {
        const checker = RULE_CHECKERS[rule];
        if (!checker) continue;
        for (const v of checker(ctx)) {
          byRule[rule].push({ file: rel, line: v.line, displayLine: v.displayLine, reason: v.reason, text: lineText(source, v.line) });
        }
      }
    }
  }
  for (const rule of Object.keys(byRule)) {
    byRule[rule].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  }
  return byRule;
}

// Baseline keys are `<file>#<10 hex of sha1(trimmed line text)>`, NOT `<file>:<line>`:
// keying by line number made every unrelated edit above a grandfathered site look
// like a NEW violation (the entry "moved"), so --update-baseline refused and three
// implementers had to hold their files at a net line delta of 0.
// Identical lines in one file share a key -- acceptable for a ratchet.
function keyOf(v) {
  const digest = require('node:crypto').createHash('sha1').update(String(v.text || '')).digest('hex').slice(0, 10);
  return `${v.file}#${digest}`;
}

function readBaseline(file) {
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function main() {
  const args = process.argv.slice(2);
  const modes = ['--update-baseline', '--init-baseline', '--report', '--print-baseline-entries'].filter((m) => args.includes(m));
  if (modes.length > 1) throw new Error(`only one mode may be used at a time: ${modes.join(', ')}`);

  const context = loadConfig(args);
  const { projectRoot, baselinePath, rules } = context;
  const byRule = scanProject(context);

  if (args.includes('--report')) {
    console.log('[test-hygiene] per-rule violation counts:');
    for (const rule of rules) console.log(`  ${rule}: ${byRule[rule].length}`);
    return;
  }

  if (args.includes('--print-baseline-entries')) {
    // Prints the exact `<rule>\t<path#hash>\t<file>:<line>\t<reason>` rows a
    // baseline for the current tree would need, without writing anything --
    // used to hand grandfathered entries (e.g. H-7) to a commit that isn't
    // allowed to touch lint/*baseline*.json itself.
    const onlyRule = option(args, '--rule');
    for (const rule of rules) {
      if (onlyRule && rule !== onlyRule) continue;
      for (const v of byRule[rule]) {
        console.log(`${rule}\t${keyOf(v)}\t${v.file}:${v.line}\t${v.reason}`);
      }
    }
    return;
  }

  if (args.includes('--init-baseline')) {
    if (fs.existsSync(baselinePath)) {
      throw new Error(`--init-baseline refuses to overwrite an existing baseline: ${path.relative(projectRoot, baselinePath)}`);
    }
    const baseline = {};
    for (const rule of rules) baseline[rule] = [...new Set(byRule[rule].map(keyOf))];
    writeJson(baselinePath, baseline);
    const total = Object.values(baseline).reduce((a, arr) => a + arr.length, 0);
    console.log(`[test-hygiene] wrote initial baseline (${total} entries) ${path.relative(projectRoot, baselinePath)}`);
    return;
  }

  if (args.includes('--update-baseline')) {
    const existing = readBaseline(baselinePath) || {};
    const growthErrors = [];
    const next = {};
    for (const rule of rules) {
      const existingKeys = new Set(existing[rule] || []);
      const nextKeys = [...new Set(byRule[rule].map(keyOf))];
      const added = nextKeys.filter((k) => !existingKeys.has(k));
      if (added.length) growthErrors.push(`${rule}: would need to add ${added.join(', ')}; --update-baseline only removes entries`);
      next[rule] = nextKeys;
    }
    if (growthErrors.length) {
      throw new Error(`baseline update aborted; some entries would grow (baseline unchanged):\n  - ${growthErrors.join('\n  - ')}`);
    }
    writeJson(baselinePath, next);
    const total = Object.values(next).reduce((a, arr) => a + arr.length, 0);
    console.log(`[test-hygiene] baseline now ${total} entries: ${path.relative(projectRoot, baselinePath)}`);
    return;
  }

  const baseline = readBaseline(baselinePath) || {};
  let failed = false;
  for (const rule of rules) {
    const baselineSet = new Set(baseline[rule] || []);
    for (const v of byRule[rule]) {
      if (baselineSet.has(keyOf(v))) continue;
      failed = true;
      console.error(`[test-hygiene] ${rule} ${v.file}:${v.displayLine || v.line}: ${v.reason}`);
    }
  }
  if (failed) {
    process.exitCode = 1;
    return;
  }
  const total = Object.values(byRule).reduce((a, arr) => a + arr.length, 0);
  console.log(`[test-hygiene] ok (${total} baselined violation(s), 0 new)`);
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`[test-hygiene] ${err.message}`);
    process.exitCode = 1;
  }
}

module.exports = { scanProject, checkH3, checkH4, checkH5, checkH6, checkH7, checkH8 };
