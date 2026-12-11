'use strict';
const S = require('../state');
const hoistVar = require('../parts/02-hoist-var');
const path = require('node:path');



// dangling-global-lint.js — the "no dangling symbol" gate. A refactor once deleted functions
// while leaving their call sites intact -- every one of those calls threw a ReferenceError
// the first time it ran live. This lint makes that class of regression impossible to merge
// silently again: it parses the served client tree (index.html inline <script> blocks +
// public/js/**) and the server tree (server.js + lib/**), collects every declared identifier
// it can find (functions, var/let/const/class, `window.X =` / `globalThis.X =` assignments,
// UMD `root.X = api` exports), and reports every Identifier used in a position that must
// resolve to something -- call/new callees, plain reads, assignment targets, `x++`/`x--`
// targets, computed member/key expressions, destructuring-ASSIGNMENT (not declaration)
// targets, default-parameter-value expressions -- that resolves to none of: a tree-wide
// declaration, a function-param/catch-binding on the reference's own scope chain, a
// browser/Node builtin, or an explicit allowlist entry. This covers
// identifier READS and writes, not just calls (matching ESLint's `no-undef`),
// and function parameters / catch bindings are excluded from the tree-wide declared set so a
// same-named param elsewhere in the tree can no longer mask a real dangling call.
//
// Method note (scope): this is NOT a fully scope-accurate resolver -- a var/let/const/
// function/class declaration at ANY nesting depth is still treated as "declared" for the
// WHOLE file (and, cross-file, for the whole scanned tree — matching how classic, non-module
// <script> tags actually share one global namespace); only function parameters and catch
// bindings get real lexical scoping (a stack of Sets threaded through the recursive walk).
// RESIDUAL: a `let`/`const` declared inside a nested block (not a function param, not a catch
// binding) is still tree-wide, so a same-named block-scoped local declared anywhere in the
// file could still mask an unrelated dangling call to that name elsewhere in the same file --
// this is the "simplest sound version" the documented fallback clause explicitly permits
// when full acorn scope tracking would be disproportionate. It has caught every known dangling
// site and several unrelated pre-existing bugs -- the `--report` false-positive sweep (dual
// Node/browser guards, sibling default-parameter-value references, vendor globals, and
// request-time template placeholders) got the client and server trees to 0 unresolved.
//
// CLI:
//   node tools/dangling-global-lint.js --client   index.html inline <script> + public/js/**/*.js
//                                                 (excluding public/js/vendor/** and public/m/**)
//   node tools/dangling-global-lint.js --server   every .js of the non-test server tree (server.js,
//                                                 root-level project files, lib/**, tools/**, ...),
//                                                 resolved per file, ratcheted against
//                                                 lint/dangling-global-server-baseline.json
//   node tools/dangling-global-lint.js --server --update-baseline   rewrite that baseline (own commit)
//   node tools/dangling-global-lint.js --specs    tests/rendering/**/*.js resolved per file like --server,
//                                                 browser builtins resolving anywhere; zero floor
//   node tools/dangling-global-lint.js --report   print the full inventory, exit 0 always
//
// Exit 1 on any unresolved identifier, printing one `file:line identifier` per hit.
// Load-order (a UMD factory capturing `globalThis.X`/`window.X`/UMD `root.X` into a
// module-level const before a LATER <script> defines X) reuses collect()'s own UMD-root
// detection for its provider-order pass (the earlier version
// only tracked `window.X=`/`globalThis.X=`, so it never saw a UMD `root.X = api` export and
// the rule was structurally dead code). It exits 1 on any non-exempt finding for --client. The one
// known live site (terminal-history-viewport.js's TerminalProjectionWriter capture) was
// fixed later (call-time resolution instead of an eval-time const); `loadOrderExceptions`
// in lint/client-globals.json is empty again.
//
// The SERVER
// regime no longer pools every declaration of the tree into one `declared` set -- that model hid
// every real CommonJS undefined identifier (a name declared in ANY sibling file masked a missing
// import; a block-scoped `const` masked a use outside its block: how `compactBakPathFor` and
// `_eventDeltaOffthreadEnabled` shipped and threw ReferenceError on every watcher event). Each
// server file is now resolved against its OWN scope chain, the only
// exemption being page-context callbacks, and the result is ratcheted per file against
// lint/dangling-global-server-baseline.json (counts only). Server-regime exit codes: 0 = no file
// above its baseline (a file below prints a re-baseline hint), 1 = a file exceeds its baseline
// (every hit of that file is printed), 2 = tool failure (acorn missing, parse failure, `with`/
// direct `eval`, unreadable/invalid baseline, a scanned file matching no regime) -- fail closed,
// never a silent skip. `--client` is untouched.




S.REPO_ROOT = path.resolve(S.__dirname, '..');
// Test override: point the lint at a fixture "packages/ctm"-shaped tree instead of
// the real one (mirrors CTM_SILENT_CATCH_LINT_ROOT's pattern in tools/silent-catch-lint.js).
S.CTM_ROOT = process.env.DANGLING_GLOBAL_LINT_ROOT
  ? path.resolve(process.env.DANGLING_GLOBAL_LINT_ROOT)
  : path.join(S.REPO_ROOT, 'packages/ctm');

S.acorn = undefined;
try {
  S.acorn = S.__require(path.join(S.CTM_ROOT, 'node_modules', 'acorn'));
} catch {
  // Acorn is a lint-tool dependency, not a fixture-tree concern: under
  // DANGLING_GLOBAL_LINT_ROOT (tests), CTM_ROOT points at a throwaway fixture dir with
  // no node_modules of its own, so always fall back to the REAL packages/ctm's acorn
  // before trying plain module resolution (which would otherwise depend on this script's own
  // location having a reachable node_modules -- not guaranteed for every invocation cwd).
  try {
    S.acorn = S.__require(path.join(S.REPO_ROOT, 'node_modules', 'acorn'));
  } catch {
    try { S.acorn = require('acorn'); } catch { S.acorn = null; }
  }
}

if (!S.acorn) {
  console.error('[dangling-global-lint] FATAL: acorn is not installed in packages/ctm/node_modules '
    + 'or the root node_modules. This lint does not add a dependency -- install acorn in one of those '
    + 'trees (e.g. `npm install` in packages/ctm) before running it. No tokenizer fallback is '
    + 'implemented: a regex/token scanner cannot reliably distinguish a call-expression callee from a '
    + 'property name, a destructuring target, or a string, and would either miss real dangling calls or '
    + 'drown the report in false positives.');
  process.exit(1);
}

S.CLIENT_GLOBALS_PATH = path.join(S.CTM_ROOT, 'lint', 'client-globals.json');
S.SERVER_GLOBALS_PATH = path.join(S.CTM_ROOT, 'lint', 'server-globals.json');
S.SERVER_BASELINE_PATH = path.join(S.CTM_ROOT, 'lint', 'dangling-global-server-baseline.json');

// The Node globals a CommonJS module resolves against: the running node's own
// globalThis names plus the five names the module wrapper binds. `arguments` is deliberately
// NOT one of them -- it is a binding of non-arrow functions only, so `arguments` at program
// scope is a real hit. Documented consequence: run the lint under the notarized node.
S.CJS_WRAPPER_GLOBALS = ['require', 'module', 'exports', '__dirname', '__filename'];
S.NODE_GLOBAL_NAMES = new Set([...Object.getOwnPropertyNames(globalThis), ...S.CJS_WRAPPER_GLOBALS]);

// Page context: a function literal handed to a Chrome page resolves against the browser's
// own globals plus the client tree's declarations, never against this process's globals.
S.PAGE_CONTEXT_CALLEES = new Set([
  'evaluate', 'evaluateHandle', 'waitForFunction', '$eval', '$$eval', 'evaluateOnNewDocument',
  'addInitScript',
]);

// The non-test server tree: `server.js`, every root-level project .js
// (session-integrity.js, api-*.js, ...) and these directories. `public/**` is the client regime;
// the test tiers, `docs/` and `lint/` are deliberately neither regime and are not scanned. A
// discovered .js that maps to no regime is a tool failure (exit 2) -- never a silent skip, so a
// NEW top-level directory cannot quietly leave the gate.
S.SERVER_TREE_DIRS = ['bench', 'bin', 'db', 'lib', 'protocol', 'providers', 'scripts', 'server', 'session-utils', 'workers'];
S.SERVER_TREE_EXCLUDES = [
  'node_modules', '.git', 'public', 'docs', 'lint',
  'tests', 'tests-integration', 'tests-e2e', 'tests-slow',
];

S.BROWSER_BUILTINS = new Set([
  'window', 'document', 'globalThis', 'self', 'top', 'parent', 'frames', 'opener',
  'console', 'Math', 'JSON', 'Array', 'Object', 'Number', 'String', 'Boolean', 'Date',
  'RegExp', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Promise', 'Symbol', 'Proxy', 'Reflect',
  'Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'EvalError', 'URIError',
  'AggregateError', 'BigInt', 'ArrayBuffer', 'SharedArrayBuffer', 'DataView',
  'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array',
  'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array',
  'fetch', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback',
  'queueMicrotask', 'structuredClone', 'addEventListener', 'removeEventListener',
  'dispatchEvent', 'alert', 'confirm', 'prompt', 'localStorage', 'sessionStorage',
  'navigator', 'location', 'history', 'screen', 'performance', 'crypto', 'Intl',
  'encodeURIComponent', 'decodeURIComponent', 'encodeURI', 'decodeURI',
  'isNaN', 'isFinite', 'parseInt', 'parseFloat', 'btoa', 'atob', 'escape', 'unescape',
  'eval', 'Function', 'WeakRef', 'FinalizationRegistry',
  'Blob', 'File', 'FileReader', 'FileList', 'FormData', 'Headers', 'Request', 'Response',
  'AbortController', 'AbortSignal', 'URL', 'URLSearchParams', 'WebSocket',
  'MutationObserver', 'ResizeObserver', 'IntersectionObserver', 'PerformanceObserver',
  'CustomEvent', 'Event', 'EventTarget', 'getComputedStyle', 'matchMedia',
  'DOMParser', 'XMLSerializer', 'XMLHttpRequest', 'Worker', 'SharedWorker',
  'MessageChannel', 'MessagePort', 'BroadcastChannel', 'TextEncoder', 'TextDecoder',
  'Node', 'NodeList', 'HTMLElement', 'Element', 'Text', 'DocumentFragment',
  'Image', 'Audio', 'Option', 'ImageData', 'OffscreenCanvas', 'Path2D',
  'requestAnimationFrame', 'print', 'open', 'close', 'focus', 'blur',
  'scroll', 'scrollTo', 'scrollBy', 'getSelection', 'ResizeObserverEntry',
  'IdleDeadline', 'ReadableStream', 'WritableStream', 'TransformStream',
  'Notification', 'ClipboardEvent', 'DragEvent', 'PointerEvent', 'WheelEvent',
  'KeyboardEvent', 'MouseEvent', 'FocusEvent', 'InputEvent', 'CompositionEvent',
  'TouchEvent', 'AnimationEvent', 'TransitionEvent', 'StorageEvent', 'HashChangeEvent',
  'PopStateEvent', 'BeforeUnloadEvent', 'ErrorEvent', 'PromiseRejectionEvent',
  'ProgressEvent', 'DOMException', 'TrustedTypePolicyFactory', 'trustedTypes',
  'CSS', 'getEventListeners', 'name', 'undefined', 'NaN', 'Infinity', 'arguments', 'globalThis',
  'Atomics', 'indexedDB', 'NodeFilter', 'HTMLCanvasElement',
  // Browser globals the render specs' page callbacks use.
  'DataTransfer', 'caches', 'IDBFactory', 'IDBDatabase', 'IDBTransaction', 'innerWidth', 'innerHeight',
  'Navigator', 'MessageEvent', 'PageTransitionEvent', 'PushManager', 'ClipboardItem', 'Storage', 'CloseEvent',
  // Dual Node/browser environment guards: several client modules run under Node too (unit
  // tests, or a UMD `typeof module === 'object'` CJS export) and check
  // `typeof process/Buffer/module !== 'undefined'` before touching them.
  'process', 'Buffer', 'module',
]);

// Request-time template placeholders substituted by packages/ctm/lib/api/static.js
// before index.html is served (e.g. `__CTM_ASSET_EPOCH__`, `__CTM_CODEX_DRAFT_SCAN__`) --
// client-only, see the comment above the failures loop in runClient().


S.NODE_BUILTINS = new Set([
  'require', 'module', 'exports', '__dirname', '__filename', 'process', 'console',
  'Buffer', 'global', 'globalThis', 'setTimeout', 'clearTimeout', 'setInterval',
  'clearInterval', 'setImmediate', 'clearImmediate', 'queueMicrotask', 'structuredClone',
  'URL', 'URLSearchParams', 'TextEncoder', 'TextDecoder', 'fetch', 'AbortController',
  'AbortSignal', 'performance', 'WeakRef', 'FinalizationRegistry', 'Promise',
  'Map', 'Set', 'WeakMap', 'WeakSet', 'Symbol', 'Proxy', 'Reflect', 'Array', 'Object',
  'JSON', 'Math', 'Number', 'String', 'Boolean', 'Date', 'RegExp', 'Error', 'TypeError',
  'RangeError', 'ReferenceError', 'SyntaxError', 'EvalError', 'URIError', 'AggregateError',
  'Intl', 'BigInt', 'ArrayBuffer', 'SharedArrayBuffer', 'DataView',
  'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array',
  'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array',
  'encodeURIComponent', 'decodeURIComponent', 'encodeURI', 'decodeURI',
  'isNaN', 'isFinite', 'parseInt', 'parseFloat', 'eval', 'Function',
  'MessageChannel', 'MessagePort', 'atob', 'btoa', 'crypto', 'ReadableStream',
  'WritableStream', 'TransformStream', 'WebAssembly', 'DOMException', 'Event', 'EventTarget',
  'undefined', 'NaN', 'Infinity', 'Atomics',
  // `arguments` is deliberately NOT here. It is a binding of non-arrow FUNCTIONS, which
  // the server regime's resolver now models directly, so a program-scope `arguments` reference
  // stays a real hit instead of being hidden by a blanket global.
]);

// The client tree's own declared-name set (what --client resolves against), computed on demand
// and only for page-context callbacks. Same parse + collect path runClient() uses; a parse
// error here is silently skipped because the --client pass owns reporting it.
S.clientDeclaredCache = null;

// ---------------------------------------------------------------------------
// Per-file resolution (the server and specs regimes)
// ---------------------------------------------------------------------------

// The client allowlist's vendor globals (xterm's `Terminal`, ...) exist in the page a page-context callback
// runs in, exactly as they do for --client.
S.clientAllowedGlobalsCache = null;

// ---------------------------------------------------------------------------
// Specs mode: the render specs and their helpers
// ---------------------------------------------------------------------------

// A change deleted `stubPrune` while hot-cache-prune-triggers.spec.js still called it; every test
// in the file threw ReferenceError on every platform and nothing failed before the nightly. Specs
// resolve per file like the server regime, plus browser builtins anywhere (see above). Zero floor,
// no baseline: exit 1 on any hit, 2 on a tool failure.
S.SPECS_ROOT_REL = path.join('tests', 'rendering');

hoistVar.main();