#!/usr/bin/env node
'use strict';

// A deterministic scanner that classifies every
// test file into the named contention groups (spawns-server, real-sqlite,
// child-process, real-timers, wall-clock, plus the two screen groups). Membership is DERIVED
// from source on every run (tools/lib-test-groups.js calls classifyProject; the graph
// caches the per-file result) -- it is not checked in. A file not matched by any
// heuristic below belongs to no group and runs at the runner's wide (ungrouped)
// concurrency.
//
// Usage:
//   node tools/classify-test-groups.js --project-root <dir> [--report]
//
// Heuristics (source-text, no execution -- same masking discipline as the other
// lint/codemod tools in tools/ so a `{`/string containing these substrings inside a
// comment or string literal doesn't false-match):
//   child-process : invokes node:child_process directly or the project's session-host
//                   manager, whose create call launches a dedicated/pool host process
//   spawns-server : creates an HTTP/WS server and calls .listen(...) (http.createServer,
//                   require('express')(), new WebSocketServer, or requires this
//                   project's own server.js/api-server module and boots it, or
//                   requires tests/helpers/server-fixture.js which spawns it)
//   fixed-port    : the resource a server test ACTUALLY contends on is a FIXED port
//                   number, not "a server". Only a
//                   file that ALSO spawns a server binds a port, so this group is a
//                   SUBSET of spawns-server: a non-zero numeric literal must appear in
//                   a port-binding position of the MASKED source --
//                   `.listen(<digits>)`, `port: <digits>` or `port = <digits>`. A
//                   plain 3456/3457 that is not in one of those positions does not
//                   count. A helper that binds an EPHEMERAL port -- listen(0),
//                   port: 0, port: somePort (an identifier) -- is NOT fixed: those run
//                   many-up. A literal (or a binding shape) inside a comment or string
//                   is masked here too, so it never false-matches. Runs at
//                   maxConcurrent 1 while every ephemeral-port server file joins
//                   spawns-server at its own (wider) cap.
//   real-sqlite   : requires 'better-sqlite3' (or this repo's brain/db wrapper) AND
//                   opens a real ON-DISK path (not ':memory:' only)
//   child-process : requires node:child_process (or 'child_process') and calls one of
//                   spawn/spawnSync/execFile/execFileSync/exec/execSync/fork
//   real-timers   : a literal setTimeout/setInterval call whose delay argument is a
//                   numeric literal (or simple arithmetic of numeric literals) greater
//                   than 250, OUTSIDE of a mock-timer context (no 'mock.timers' / "sinon
//                   fake timers" / node:test's t.mock.timers.enable use in the file)
//   wall-clock    : a file under tests-e2e/ with at least one TM-2 site (an upper-bound
//                   assertion on elapsed wall-clock time, as detected by
//                   tools/test-timing-lint.js scanSource). Such numbers are only meaningful
//                   when no sibling latency test runs at the same time, so the group is
//                   capped at maxConcurrent 1 in tests/test-groups.json.
//
// An entry may also delegate its whole body: a `*-suite.js` module under
// `<classifierRoot>/tests/helpers/` that the entry `require()`s is folded into the
// entry's classification (suiteHelperFiles), one level deep, exactly as a split
// part is. Without it an entry that only registers cases from such a suite reports
// no groups at all: an earlier split moved the gate counter suites out of
// tests-integration/test-gate-changed-test-repeat.test.js into `-suite` modules, so
// those entries stopped spelling `child_process` themselves and their reservation
// fell to one CPU slot -- too small for the two-slot `create-memda-selected` gate
// they then spawn as a nested fixture.

const fs = require('node:fs');
const path = require('node:path');
const { maskNonCode } = require('./lib/lint-mask.js');
const { scanSource: scanTimingSource } = require('./test-timing-lint.js');
const { stripOwnedComponentPrefix } = require('./lib-test-env.js');

// A mechanically split entry (tools/split-file/): `tests/<name>.test.js` keeps
// no statements and `require()`s the sibling directory `tests/<name>.test/`
// (state.js, parts/*.js, init/*.js), where the real code lives. Only the ENTRY is
// a test file; the parts are ordinary modules.
const SPLIT_ENTRY_RE = /\.(?:test|spec)\.js$/;

function walk(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      out.push(...walk(abs));
    } else if (entry.isFile() && /\.test\.js$|\.spec\.js$/.test(entry.name)) {
      out.push(abs);
    }
  }
  return out.sort();
}

function usesMockTimers(masked) {
  return /mock\.timers|useFakeTimers|fakeTimers/.test(masked);
}

function evalNumericExpr(expr) {
  // Only simple numeric literal arithmetic (e.g. "300", "1000 * 2", "5 * 60 * 1000").
  if (!/^[\d\s*+.-]+$/.test(expr)) return null;
  try {
    // eslint-disable-next-line no-new-func
    const value = Function(`"use strict";return (${expr});`)();
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

// `source` (original, for require()-string / literal-path matches -- maskNonCode
// blanks out string CONTENTS, so a check for the substring 'child_process' or
// 'better-sqlite3' inside a string literal must run against the unmasked text) and
// `masked` (for structural call-shape matches, so a spawn-fn mention inside a
// comment or unrelated string can't false-positive) are deliberately different
// views of the same file.
// Two SCREEN groups (no
// maxConcurrent -- they exclude a file from unit-tier BUNDLING entirely, they do
// not cap concurrency the way spawns-server/real-sqlite/child-process/real-timers
// do). A file matching either heuristic is never eligible for planBundles().
//
// process-global: any construct that mutates ambient, process-wide state a
// sibling module in the SAME bundle child would also observe -- process.env
// writes/deletes, process.on/once/exit/chdir, require.cache mutation, an
// assignment (never `==`) to global.X/globalThis.X/Date.now/console.X/fetch/
// setTimeout/setInterval/clearTimeout, t.mock.timers.enable, a child_process
// spawn family call, .listen(), or requiring node:child_process directly.
// Exported so tests/config checks can tell a screen group (no cap) from a
// concurrency group (maxConcurrent required).
const SCREEN_GROUPS = Object.freeze(['process-global', 'ws-router-singleton']);

// The split seam (tools/split-file/rewrite-ops.js `moduleRefOp`): an emitted
// part spells the CommonJS module globals through the entry's own state object --
// `require` -> `S.__require` (the alias is `__require`, carried by `S` in
// emit-cjs.js / emit-browser-iife.js), so `require.cache[x] = ...` arrives as
// `S.__require.cache[x] = ...` and `require('child_process')` as
// `S.__require('child_process')`. Every require-shaped screen below is built from
// this ONE source, so a split part is never silently invisible to a heuristic.
// `(?<![\w$.])` (a lookbehind, so the source text composes inside a larger
// pattern) rejects an identifier that merely ends in the same letters --
// `myrequire.cache[...]` -- while the optional one-level `<ident>.` receiver
// covers the splitter's `S.` and any other alias it emits.
const REQUIRE_REF = String.raw`(?<![\w$.])(?:[A-Za-z_$][\w$]*\.)?(?:__require|require)`;

const PROCESS_ENV_WRITE = /\bprocess\.env\.[A-Za-z_$][\w$]*\s*=(?!=)/;
const PROCESS_ENV_DELETE = /\bdelete\s+process\.env\b/;
const PROCESS_LIFECYCLE_CALL = /\bprocess\.(?:on|once|exit|chdir)\s*\(/;
const REQUIRE_CACHE_MUTATION = new RegExp(String.raw`\bdelete\s+${REQUIRE_REF}\.cache\b|${REQUIRE_REF}\.cache\s*\[`);
const GLOBAL_ASSIGN = /\b(?:global|globalThis)\.[A-Za-z_$][\w$]*\s*=(?!=)/;
const AMBIENT_ASSIGN = /\b(?:Date\.now|console\.[A-Za-z_$][\w$]*|fetch|setTimeout|setInterval|clearTimeout)\s*=(?!=)/;
const MOCK_TIMERS_ENABLE = /\bmock\.timers\.enable\b/;
// `(?<![.\w$])` excludes a method call on some unrelated receiver (e.g.
// `regex.exec(text)`) -- only a BARE call to one of these names counts.
const SPAWN_FAMILY_CALL = /(?<![.\w$])(?:spawnSync|spawn|execFileSync|execFile|execSync|exec|fork)\s*\(/;
const LISTEN_CALL = /\.listen\s*\(/;
// The fixed-port heuristic, derived in the SAME
// masked scan as spawns-server (a literal inside a comment/string is blanked, so it can
// never false-match; a bare identifier such as `port: somePort` is not a literal and is
// deliberately not a match). Only a file that ALSO spawns a server is fixed-port -- a
// server is what binds a port -- so this is a SUBSET of spawns-server. Two binding
// shapes carry a literal port -- `.listen(<literal>)` and `port: <literal>` /
// `port = <literal>` (the property-key and assignment forms) -- and only a NON-zero
// value there is fixed; `.listen(0)` / `port: 0` stay ephemeral (many-up).
const FIXED_PORT_LISTEN_RE = /\.listen\s*\(\s*([0-9][0-9_]*)/g;
const FIXED_PORT_PROPERTY_RE = /(?<![\w$])port\s*[:=]\s*([0-9][0-9_]*)/g;

function isNonZeroPortLiteral(literal) {
  return /[1-9]/.test(String(literal).replace(/_/g, ''));
}

function hasFixedPortLiteral(masked) {
  for (const pattern of [FIXED_PORT_LISTEN_RE, FIXED_PORT_PROPERTY_RE]) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(masked)) !== null) {
      if (isNonZeroPortLiteral(match[1])) return true;
    }
  }
  return false;
}
const REQUIRES_CHILD_PROCESS = new RegExp(String.raw`${REQUIRE_REF}\(\s*['"](?:node:)?child_process['"]\s*\)`);
const REQUIRES_SYNC_IO_CENSUS = new RegExp(String.raw`${REQUIRE_REF}\([^)]*\blib\/sync-io-census['"]\)`);
// Named explicitly (not solely by requiring lib/sync-io-census) --
// these files exercise the sync-io census's own budget/decode machinery in a
// way that mutates process-wide state the classifier's structural heuristics
// above do not otherwise catch.
const SYNC_IO_CENSUS_NAMED_FILES = new Set([
  'sync-io-census-budget',
  'sync-io-census-stack-floor',
  'session-files-codex-batch',
  'decode-project-entry-memo',
  'main-sync-io-budget',
  // Order-dependent in a shared process (fail inside a bundle, pass alone):
  // state-sync-client-baseline-reset's sliced `_seedTerminalBootstrapSequence`
  // comes back undefined after sibling members have sliced public/index.html;
  // session-geometry-authority-handler's "throws" expectation is satisfied only
  // on a fresh module. Both are follow-ups (fix the shared state or split);
  // until then they run alone.
  'state-sync-client-baseline-reset',
  'session-geometry-authority-handler',
]);
// A helper-made global write: tests/helpers/mr-dom-shim.js installDocument()
// assigns globalThis.document/window inside the helper, so GLOBAL_ASSIGN never
// sees it in the test file. Its callers install at module top level, which in a
// bundle runs at describe() collection -- before ANY member's tests -- so every
// sibling inherited the fake DOM (tests/mobile-skill-picker.test.js's guard
// failed whenever the planner bundled it with one).
const REQUIRES_DOM_SHIM = new RegExp(String.raw`${REQUIRE_REF}\(\s*['"][^'"]*\bhelpers\/mr-dom-shim(?:\.js)?['"]\s*\)`);
const DOM_SHIM_INSTALL_CALL = /\binstallDocument\s*\(/;

// ws-router-singleton: requires (directly, or through a tests/helpers/* module
// ONE level deep) any of the shared WS singletons -- a file that boots one of
// these inside a shared bundle child would collide with a sibling member's own
// instance of the same singleton.
const WS_ROUTER_SINGLETON_LIBS = [
  'lib/ws/state-sync',
  'lib/headless-term-service',
  'lib/state-sync/frame-emitter',
  'lib/ws-router',
];

function requiresWsRouterSingletonDirectly(source) {
  return WS_ROUTER_SINGLETON_LIBS.some((lib) => source.includes(lib));
}

// The tests/helpers/* basenames a source file requires (the ws-router-singleton
// "one level deep" rule).
function helperRequireBasenames(source) {
  const helperRequire = new RegExp(String.raw`${REQUIRE_REF}\(\s*['"]([^'"]*\bhelpers\/[^'"]*)['"]\s*\)`, 'g');
  const out = [];
  let helperMatch;
  while ((helperMatch = helperRequire.exec(source)) !== null) {
    out.push(path.basename(helperMatch[1]).replace(/\.js$/, ''));
  }
  return out;
}

function classifySource(source, masked, { rel, wsRouterHelperBasenames = new Set() } = {}) {
  const groups = new Set();

  // process-global
  const basename = rel ? path.basename(rel).replace(/\.test\.js$|\.spec\.js$/, '') : '';
  if (
    PROCESS_ENV_WRITE.test(masked) || PROCESS_ENV_DELETE.test(masked)
    || PROCESS_LIFECYCLE_CALL.test(masked) || REQUIRE_CACHE_MUTATION.test(masked)
    || GLOBAL_ASSIGN.test(masked) || AMBIENT_ASSIGN.test(masked)
    || MOCK_TIMERS_ENABLE.test(masked) || SPAWN_FAMILY_CALL.test(masked)
    || LISTEN_CALL.test(masked) || REQUIRES_CHILD_PROCESS.test(source)
    || REQUIRES_SYNC_IO_CENSUS.test(source) || SYNC_IO_CENSUS_NAMED_FILES.has(basename)
    || (REQUIRES_DOM_SHIM.test(source) && DOM_SHIM_INSTALL_CALL.test(masked))
  ) {
    groups.add('process-global');
  }

  // ws-router-singleton -- direct require, or a require of a helper (one level
  // deep) that itself directly requires one of the same libs.
  const requiresFlaggedHelper = helperRequireBasenames(source).some((base) => wsRouterHelperBasenames.has(base));
  if (requiresWsRouterSingletonDirectly(source) || requiresFlaggedHelper) {
    groups.add('ws-router-singleton');
  }

  // child-process
  const directChildProcess = REQUIRES_CHILD_PROCESS.test(source)
    && /\b(?:spawnSync|spawn|execFileSync|execFile|execSync|exec|fork)\s*\(/.test(masked);
  const sessionHostChildProcess = /require\(\s*['"][^'"]*session-host-manager['"]\s*\)/.test(source)
    && /\bcreateSessionHostManager\s*\(/.test(masked);
  const workerThread = /require\(\s*['"](?:node:)?worker_threads['"]/.test(source)
    && /new\s+Worker\s*\(/.test(masked);
  if (directChildProcess || sessionHostChildProcess || workerThread) {
    groups.add('child-process');
  }

  // spawns-server
  const bootsHttpServer = /\bhttp\.createServer\s*\(/.test(masked) && /\.listen\s*\(/.test(masked);
  const bootsExpress = /require\(\s*['"]express['"]\s*\)/.test(source) && /\.listen\s*\(/.test(masked);
  const bootsWs = (/new\s+WebSocketServer\s*\(/.test(masked) || /require\(\s*['"]ws['"]\s*\)/.test(source)) && /\.listen\s*\(/.test(masked);
  const bootsProjectServer = /require\([^)]*\/server(?:\.js)?['"]\)/.test(source) && /\.listen\s*\(/.test(masked);
  // a file that boots server.js through the shared fixture
  // (tests/helpers/server-fixture.js startServer) spawns a real server too -- it
  // has no .listen() of its own, so without this rule it ran ungrouped and
  // never received the scheduler's port lease the fixture is designed to use.
  //
  // The helper is spelled two ways and BOTH boot a real child:
  //   (a) a plain relative specifier -- require('../tests/helpers/server-fixture')
  //   (b) the layout-neutral SEGMENT form the plugins use --
  //       require(corePath('ctm', 'tests', 'helpers', 'server-fixture'))
  //       (plugins/*/tests/helpers/core-dir.js), which hands the path over as
  //       separate string arguments so no literal `helpers/` slash ever appears
  //       in the source text.
  // Without (b), a workspace package's own test files were invisible here,
  // lost the group, and their fixture fell past the broker block to the host-wide
  // fallback allocator (31000-block EADDRINUSE: readiness timeout, before-hook
  // abort, every test in the file failing as hookFailed).
  const bootsViaServerFixture = /require\([^)]*helpers\/(?:server-fixture|request-zone-server)(?:\.js)?['"]\)/.test(source)
    || /require\([^)]*['"]helpers['"]\s*,\s*['"](?:server-fixture|request-zone-server)(?:\.js)?['"]\)/.test(source);
  const spawnsServer = bootsHttpServer || bootsExpress || bootsWs || bootsProjectServer || bootsViaServerFixture;
  if (spawnsServer) {
    groups.add('spawns-server');
  }

  // fixed-port: only a file that ALSO spawns a server binds a port, so a
  // fixed-port file is a SUBSET of spawns-server (a plain 3456/3457 in a non-spawning
  // file is not enough). Inside such a file a NON-zero numeric literal in a
  // port-binding position (`.listen(<digits>)`, `port: <digits>`, `port = <digits>`)
  // makes it fixed-port; 0 or an identifier stays ephemeral (many-up).
  if (spawnsServer && hasFixedPortLiteral(masked)) {
    groups.add('fixed-port');
  }

  // real-sqlite -- opens better-sqlite3 directly against a real ON-DISK path (not
  // ':memory:'). Deliberately narrow: a file that only calls into this project's own
  // brain/db WRAPPER (which may itself use :memory: in test mode, or whose disk I/O
  // is this scanner's business only where the TEST ITSELF opens the handle) is not
  // flagged here -- flagging every db.js/brain.js caller would put a large fraction
  // of the suite under the same maxConcurrent cap for no real contention reason.
  const requiresBetterSqlite = /require\(\s*['"]better-sqlite3['"]\s*\)/.test(source);
  const opensOnDiskDb = requiresBetterSqlite && /new\s+Database\s*\(\s*(?!['"]:memory:['"]\s*\))/.test(source);
  const clonesDbFixture = /require\([^)]*helpers\/(?:temp-db|temp-brain-db)['"]/.test(source)
    && /\b(?:cloneDb|withClonedDb)\s*\(/.test(masked);
  if (opensOnDiskDb || clonesDbFixture) {
    groups.add('real-sqlite');
  }

  // real-timers -- a literal delay > 250ms outside a mock-timer context.
  // `(?<![.\w$])` excludes METHOD calls -- Playwright's `test.setTimeout(N)` /
  // `testInfo.setTimeout(N)` set a per-test budget, they schedule nothing (observed:
  // 56 such calls made codex-skill-typing-visual-stability.spec.js a permanent false
  // positive). `[^,()]` in the callback alternative keeps the match inside one call so a
  // single-arg call cannot borrow a later statement's comma as its "delay".
  if (!usesMockTimers(masked)) {
    const timerCallPattern = /(?<![.\w$])(?:setTimeout|setInterval)\s*\(\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*\{[\s\S]{0,400}?\}\s*,\s*([^,)]+)\)|(?<![.\w$])(?:setTimeout|setInterval)\s*\([^,()]+,\s*([^,)]+)\)/g;
    let match;
    while ((match = timerCallPattern.exec(masked)) !== null) {
      const delayExpr = (match[1] || match[2] || '').trim();
      const value = evalNumericExpr(delayExpr);
      if (value !== null && value > 250) {
        groups.add('real-timers');
        break;
      }
    }
  }

  // wall-clock -- e2e tier only; the TM-2 detector is the timing lint's own.
  if (rel && rel.startsWith('tests-e2e/') && scanTimingSource(source)['TM-2'].length > 0) {
    groups.add('wall-clock');
  }

  return [...groups].sort();
}

function walkAllJs(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      out.push(...walkAllJs(abs));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(abs);
    }
  }
  return out.sort();
}

// The split parts of an entry file, or [] when it is not split. Only a
// `*.test.js` / `*.spec.js` entry can own a `<name>.test/` / `<name>.spec/`
// sibling directory; any other path is left alone so this never widens an
// unrelated module's scope.
function splitPartFiles(absFile) {
  if (!SPLIT_ENTRY_RE.test(absFile)) return [];
  const partsDir = absFile.replace(/\.js$/, '');
  let stat;
  try {
    stat = fs.statSync(partsDir);
  } catch {
    return []; /* expected: an unsplit entry has no sibling directory */
  }
  return stat.isDirectory() ? walkAllJs(partsDir) : [];
}

function classifierRelPath(classifierRoot, absFile) {
  return path.relative(classifierRoot, absFile).split(path.sep).join('/');
}

// `*-suite.js` modules under `<classifierRoot>/tests/helpers/` that an entry
// (or one of its split parts) requires: the entry's own test body, moved out
// for size headroom (which is why they must be folded back in).
// Deliberately NARROW -- only a `-suite` basename counts, never "any required
// helper that happens to spawn": a general rule would reclassify ~127 unrelated
// CTM files and put them all under the child-process cap. One level only: what
// the suite itself requires is out of scope.
function suiteHelperFiles(absFile, classifierRoot) {
  if (!SPLIT_ENTRY_RE.test(absFile)) return [];
  const helpersRoot = path.join(classifierRoot, 'tests', 'helpers');
  const requireSpec = new RegExp(String.raw`${REQUIRE_REF}\(\s*['"]([^'"]+)['"]\s*\)`, 'g');
  const out = [];
  const seen = new Set();
  for (const sourceFile of [absFile, ...splitPartFiles(absFile)]) {
    const source = fs.readFileSync(sourceFile, 'utf8');
    let match;
    while ((match = requireSpec.exec(source)) !== null) {
      const spec = match[1];
      if (!spec.includes('helpers/')) continue;
      if (!path.basename(spec).replace(/\.js$/, '').endsWith('-suite')) continue;
      const resolved = path.resolve(path.dirname(sourceFile), spec.endsWith('.js') ? spec : `${spec}.js`);
      if (seen.has(resolved)) continue;
      let stat;
      try {
        stat = fs.statSync(resolved);
      } catch {
        continue; /* expected: a specifier that resolves to nothing contributes nothing */
      }
      // A suite outside this classifier root's tests/helpers/ is not this entry's
      // body (a copied fixture, a nested component's own helpers, a stray path).
      if (!stat.isFile() || !isWithinRoot(helpersRoot, resolved)) continue;
      seen.add(resolved);
      out.push(resolved);
    }
  }
  return out;
}

// An entry's groups: its own source plus, for a split entry, every part under
// the sibling `<name>.test/` directory (union). `walk()` only collects
// `*.test.js`/`*.spec.js`, so a split part's process-global construct would
// otherwise be invisible -- e.g. `tests/decide-approval.test/init/01.js`'s
// `S.__require.cache[dbPath]` db mock, whose loss let the entry be bundled with a
// sibling member that had already loaded the real module (the mock then installs
// nothing and the file's assertions run against the real db). The parts are NOT
// entries: only the entry path is reported.
//
// A `*-suite.js` helper the entry requires is folded in the same way and for the
// same reason (suiteHelperFiles): it holds the entry's real test body, so leaving
// it out under-reports the entry's contention -- the suite split cost
// the gate counter entries their child_process lease and their nested gate then
// requested more CPU slots than the one they had been granted. Each contributing
// file is classified with its own classifier-relative `rel`, as the parts are.
function classifyFileWithParts(absFile, classifierRoot, wsRouterHelperBasenames) {
  const groups = new Set();
  const contributing = [absFile, ...splitPartFiles(absFile), ...suiteHelperFiles(absFile, classifierRoot)];
  for (const abs of new Set(contributing)) {
    const source = fs.readFileSync(abs, 'utf8');
    const partGroups = classifySource(source, maskNonCode(source), {
      rel: classifierRelPath(classifierRoot, abs),
      wsRouterHelperBasenames,
    });
    for (const group of partGroups) groups.add(group);
  }
  return [...groups].sort();
}

// ws-router-singleton, "one level deep": every tests/helpers/*.js module that
// itself directly requires one of the shared WS singletons -- collected ONCE per
// project so classifySource can flag a test file that requires the HELPER
// (not the singleton lib itself) without re-walking helpers per file.
function wsRouterHelperBasenamesFor(projectRoot) {
  const basenames = new Set();
  for (const abs of walkAllJs(path.join(projectRoot, 'tests', 'helpers'))) {
    const source = fs.readFileSync(abs, 'utf8');
    if (requiresWsRouterSingletonDirectly(source)) {
      basenames.add(path.basename(abs).replace(/\.js$/, ''));
    }
  }
  return basenames;
}

function classifyDirectoryProject(projectRoot) {
  const tierRoots = ['tests', 'tests-integration', 'tests-e2e', 'tests-slow'].map((t) => path.join(projectRoot, t));
  const wsRouterHelperBasenames = wsRouterHelperBasenamesFor(projectRoot);
  const membership = {};
  for (const tierRoot of tierRoots) {
    for (const abs of walk(tierRoot)) {
      const rel = classifierRelPath(projectRoot, abs);
      const groups = classifyFileWithParts(abs, projectRoot, wsRouterHelperBasenames);
      if (groups.length) membership[rel] = groups;
    }
  }
  return membership;
}

const CLASSIFICATION_ERROR_CODE = 'TEST_RESOURCE_ADMISSION_CLASSIFICATION';
const CLASSIFICATION_ERROR_MESSAGE = 'selected test resource classification is unavailable';

function classificationUnavailable() {
  const error = new Error(CLASSIFICATION_ERROR_MESSAGE);
  error.code = CLASSIFICATION_ERROR_CODE;
  error.exitCode = 3;
  return error;
}

function isWithinRoot(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function classifyExplicitFiles(projectRoot, options) {
  try {
    if (!projectRoot || typeof projectRoot !== 'string' || !projectRoot.trim()) throw new Error();
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error();
    if (!Object.hasOwn(options, 'files') || !Array.isArray(options.files)) throw new Error();
    const projectPath = path.resolve(projectRoot);
    const projectRealPath = fs.realpathSync(projectPath);
    if (!fs.statSync(projectRealPath).isDirectory()) throw new Error();
    const repoRoot = options.repoRoot === undefined ? projectRoot : options.repoRoot;
    if (typeof repoRoot !== 'string' || !repoRoot.trim()) throw new Error();
    const repoRealPath = fs.realpathSync(path.resolve(repoRoot));
    if (!fs.statSync(repoRealPath).isDirectory()) throw new Error();
    const membership = {};
    const groupsByRealFile = new Map();
    const helperBasenamesByRoot = new Map();

    for (const file of options.files) {
      if (typeof file !== 'string' || !file.trim()) throw new Error();
      const absolutePath = path.resolve(projectPath, file);
      const projectRelativePath = path.relative(projectPath, absolutePath).split(path.sep).join('/');
      const realFilePath = fs.realpathSync(absolutePath);
      if (!fs.statSync(realFilePath).isFile()) throw new Error();

      let groups = groupsByRealFile.get(realFilePath);
      if (!groups) {
        // The classifier-relative identity (the entry's and, for a split entry,
        // its parts') is taken from `classifierRoot` -- the project root, or the
        // owning nested component root when the file lives under one.
        let classifierRoot = projectRealPath;
        if (isWithinRoot(repoRealPath, realFilePath)) {
          const repoRelativePath = path.relative(repoRealPath, realFilePath).split(path.sep).join('/');
          const stripped = stripOwnedComponentPrefix(repoRelativePath);
          if (stripped !== repoRelativePath) {
            const ownerPrefix = repoRelativePath.slice(0, repoRelativePath.length - stripped.length).replace(/\/$/, '');
            classifierRoot = fs.realpathSync(path.join(repoRealPath, ...ownerPrefix.split('/')));
          }
        }
        if (!helperBasenamesByRoot.has(classifierRoot)) {
          helperBasenamesByRoot.set(classifierRoot, wsRouterHelperBasenamesFor(classifierRoot));
        }
        groups = classifyFileWithParts(realFilePath, classifierRoot, helperBasenamesByRoot.get(classifierRoot));
        groupsByRealFile.set(realFilePath, groups);
      }
      if (groups.length) membership[projectRelativePath] = [...groups];
    }
    return membership;
  } catch {
    // Never expose the unreadable path, source text, or filesystem exception to
    // an admission boundary. Gate-bound callers treat this as infrastructure.
    throw classificationUnavailable();
  }
}

function classifyProject(projectRoot, options) {
  if (options === undefined) return classifyDirectoryProject(projectRoot);
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw classificationUnavailable();
  if (!Object.hasOwn(options, 'files')) return classifyDirectoryProject(projectRoot);
  return classifyExplicitFiles(projectRoot, options);
}

function main() {
  const args = process.argv.slice(2);
  const idx = args.indexOf('--project-root');
  if (idx < 0) throw new Error('usage: classify-test-groups.js --project-root <dir> [--report]');
  const membership = classifyProject(path.resolve(args[idx + 1]));

  if (args.includes('--report')) {
    const counts = {};
    for (const groups of Object.values(membership)) {
      for (const g of groups) counts[g] = (counts[g] || 0) + 1;
    }
    console.log(`[classify-test-groups] ${Object.keys(membership).length} file(s) classified into at least one group`);
    console.log(JSON.stringify(counts, null, 2));
    // name the fixed-port count AND list every file, so a reader can
    // audit the serialized set without re-deriving the heuristic by hand.
    const fixedPortFiles = Object.entries(membership)
      .filter(([, groups]) => groups.includes('fixed-port'))
      .map(([rel]) => rel)
      .sort();
    console.log(`[classify-test-groups] fixed-port: ${fixedPortFiles.length} file(s)`);
    for (const rel of fixedPortFiles) console.log(`  ${rel}`);
    return;
  }

  console.log(JSON.stringify(membership, null, 2));
}

if (require.main === module) {
  main();
}

module.exports = {
  SCREEN_GROUPS,
  classifyProject,
  classifySource,
  requiresWsRouterSingletonDirectly,
  wsRouterHelperBasenamesFor,
};
