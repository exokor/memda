'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
// The repository root is THIS file's own `__dirname` walk (the same depth in both trees), and the
// shared package directory is resolved by the SAME walk, never required from a layout module and
// never probed: this file ships inside the packed create-memda payload, which carries neither
// `tools/lib-repo-layout.js` nor anything that module reads, so a relative load of it is refused by
// the public runtime closure walk (`relative load ../../../tools/lib-repo-layout.js does not resolve to a
// contained payload file`) and would throw MODULE_NOT_FOUND in an installed template. A filesystem
// probe is no better FOR THIS VALUE -- a module-top fs.existsSync is a main-thread sync-api site --
// and it is not needed here: the shared package is a SIBLING directory of this file's own package in
// both trees, so the same two-`..` walk names it in each. (The sandbox SHIM_DIR below is the one
// value this walk cannot name -- see its own comment.) In this checkout the guard sits at `packages/ctm/lib/`
// with shared at `<repo>/shared`; in the oss export it sits at `packages/ctm/lib/` with shared at
// `packages/shared`. The layout table spelled the difference; the walk does not need to.
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const SHARED_PKG_DIR = path.resolve(__dirname, '..', '..', 'shared');
// The EXACT directory the sandbox env builder (`buildSandboxCliEnv`) prepends to PATH and shadows
// `gh`/`open`/`xdg-open` with: sandbox-cli-env.js's own `SHIM_DIR`
// (`path.resolve(__dirname, 'sandbox-shims')`). The guard DERIVES it WITHOUT loading
// sandbox-cli-env.js, because loading it IS the edge: tools/test-impact-graph.js#walkRequires pushes
// a spec for every literal `require(...)`/`require.resolve(...)` at ANY depth, and that one edge
// dragged sandbox-cli-env.js -- plus, through its own top-level require, github-session-env.js and
// github-account-selection.js -- into db.js's forward closure (this guard sits inside it via
// lib/sqlite-driver.js), over the reach ratchet's ceiling. `module.require(...)` merely hides that
// edge while still evaluating the module, so it is not the fix; the derivation reads Node's OWN
// lookup list for the package name instead. `require.resolve.paths(name)` has callee property
// `paths`, not `resolve`, so walkRequires neither records an edge nor counts an undeclared dynamic
// site -- the walk only collects a bare `require`/`__require` callee or a `require.resolve(...)`
// member call. The derivation takes the first directory on that list holding
// `@memda/shared/package.json`, realpaths the package directory, and joins `sandbox-shims`. Node
// realpaths the resolved package directory, so the result is byte-identical to sandbox-cli-env.js's
// own `__dirname`-relative SHIM_DIR -- including the deflake source snapshot
// (tools/deflake-source-snapshot.js borrows the origin's node_modules through an absolute symlink),
// where realpath names the ORIGIN's shim dir exactly as the old bare require did, while
// SHARED_PKG_DIR names the snapshot's own copy. trustedFixtureRoots() trusts both, so the shim that
// is really on PATH is never misjudged as a real installed CLI. The two `fs` calls are a ONE-TIME
// module-load cost, never a request path (ledgered in lib/main-thread-lint-exemptions.json). With no
// `fallback` an absent package throws a clear Error, as the old bare require did. The module-top call
// passes the sibling-walk copy as the fallback: the packed create-memda payload vendors this file under
// `vendor/packages/ctm/lib/` with the shared package at `vendor/packages/shared/` but no
// `node_modules/@memda/shared` (its requires are rewritten to relative paths), so Node's lookup list
// finds nothing there. trustedFixtureRoots() already trusts that copy, so the fallback widens nothing.
function resolveShimDir(packageName = '@memda/shared', fallback = null) {
  const lookupDirs = require.resolve.paths(packageName) || [];
  const packageJson = lookupDirs
    .map((dir) => path.join(dir, ...packageName.split('/'), 'package.json'))
    .find((candidate) => fs.existsSync(candidate));
  if (!packageJson) {
    if (fallback) return fallback;
    throw new Error(
      `hermetic-agent-launch-guard: cannot locate ${packageName} on Node's require.resolve.paths lookup list`
    );
  }
  return path.join(fs.realpathSync(path.dirname(packageJson)), 'sandbox-shims');
}
const SHIM_DIR = resolveShimDir('@memda/shared', path.join(SHARED_PKG_DIR, 'sandbox-shims'));

const AGENT_ALIASES = Object.freeze([
  ['cursor-agent', 'cursor'],
  ['open-code', 'opencode'],
  ['opencode', 'opencode'],
  ['claude', 'claude'],
  ['codex', 'codex'],
  ['gemini', 'gemini'],
  // A hermetic test
  // child must never launch the real `gh`. A managed plugin wrapper around gh auto-starts
  // `gh auth login --web` whenever gh is not logged in -- always true under a test's fake
  // HOME -- so `gh` is a coding-agent-class launch here, refused by name. The sandbox shim
  // (`packages/shared/sandbox-shims/gh`) stays allowed through trustedFixtureRoots() below.
  ['gh', 'gh'],
  ['memda', 'memda'],
  ['memda', 'memda'],
  // The DeepSeek Harness CLI spawns a real model call when DEEPSEEK_API_KEY is
  // present, so a hermetic test must never launch it by name — refused by name like every other agent.
  ['dsh', 'dsh'],
]);
const SHELL_NAMES = new Set(['bash', 'dash', 'fish', 'ksh', 'sh', 'zsh']);
const NODE_NAMES = new Set(['node', 'node.exe']);
const SHELL_WRAPPERS = new Set(['command', 'env', 'exec', 'nohup', 'sudo']);

function executableBasename(value) {
  return path.basename(String(value || '').trim()).toLowerCase();
}

// The two production Memda entrypoints, spelled as the SOURCE tree spells them. They are plain
// STRING literals on purpose: the OSS transform's path map can read a string as a path, so the
// exported guard carries `packages/agent/agent.js` and `packages/agent/bin/memda-mcp-stdio.js` --
// the files that are really there. A REGEX literal is invisible to that map (only the brand token
// inside it is renamed), so the pattern that used to live here shipped as `memda\/agent\.js`,
// matched nothing in the export, and classified the exported entrypoints `not_agent` -- a live
// agent launch escaping the guard entirely. The decision is therefore lexical, over these canonical
// strings, and never a filesystem probe: the guard ships inside the packed payload and carries no
// probe of its own.
const PRODUCTION_AGENT_ENTRY = 'packages/agent/agent.js';
const PRODUCTION_AGENT_MCP_ENTRY = 'packages/agent/bin/memda-mcp-stdio.js';
const PRODUCTION_AGENT_ENTRIES = Object.freeze([PRODUCTION_AGENT_ENTRY, PRODUCTION_AGENT_MCP_ENTRY]);
// The module extensions the guard has always accepted for a production entrypoint. A path with any
// other extension, or with none, is not one: `packages/agent/agent.js.bak` must not become an agent.
const PRODUCTION_AGENT_EXTENSIONS = Object.freeze(['.cjs', '.js', '.mjs']);

// Slash- and case-normalized, extension-stripped key for one candidate path, or null when it
// carries none of the accepted module extensions.
function productionAgentPathKey(value) {
  const normalized = String(value || '').trim().replace(/\\/g, '/').toLowerCase();
  const extension = PRODUCTION_AGENT_EXTENSIONS.find((candidate) => normalized.endsWith(candidate));
  return extension ? normalized.slice(0, -extension.length) : null;
}

// ONE lexical matcher for both entrypoints, shared by all three production-agent decisions below
// (the direct executable, the `node <script>` form, and the below-/tmp repository check). `value`
// names `canonical` when it IS that spelling -- `packages/agent/agent.js` as a relative module path, or the
// export's own `packages/agent/agent.js` -- or when it ends with it at a path boundary
// (`/repo/memda/agent.js`), which is what the old `(?:^|\/)` prefix meant. The boundary is what
// keeps a sibling out: `my-memda/agent.js` and `packages/agent/agent-helper.js` are not the agent.
function isProductionAgentEntry(value, canonical) {
  const key = productionAgentPathKey(value);
  const canonicalKey = productionAgentPathKey(canonical);
  if (!key || !canonicalKey) return false;
  return key === canonicalKey || key.endsWith(`/${canonicalKey}`);
}

function detectAgentType(executable) {
  const normalized = String(executable || '').trim().replace(/\\/g, '/').toLowerCase();
  if (isProductionAgentEntry(normalized, PRODUCTION_AGENT_ENTRY)) return 'memda';
  const basename = executableBasename(executable).replace(/\.(?:cjs|exe|js|mjs|sh)$/i, '');
  for (const [alias, type] of AGENT_ALIASES) {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?:^|[-_.])${escaped}(?:$|[-_.])`, 'i').test(basename)) return type;
  }
  return null;
}

// Node's script argument is a module path, not an executable name.  Matching an
// agent token anywhere in that filename made ordinary maintenance commands such
// as `migrate-memda-coding-history-v2.js` look like live agent launches.  Keep
// the broader alias matching for actual executables/wrappers, but only recognize
// known production entrypoints or an exact agent-named script behind `node`.
function detectNodeAgentScript(script) {
  const normalized = String(script || '').trim().replace(/\\/g, '/').toLowerCase();
  if (PRODUCTION_AGENT_ENTRIES.some((entry) => isProductionAgentEntry(normalized, entry))) {
    return 'memda';
  }
  // CTM launches dsh as `node <realpath>`; the real npm entrypoint is
  // node_modules/@deepseek-ai/dsh/lib/bin.{cjs,js,mjs}. Recognize it as a production launch so a
  // hermetic test cannot reach the real CLI behind `node` (a fixture root escapes only by being an
  // absolute path under trustedFixtureRoots(), which a node_modules install never is).
  if (/(?:^|\/)@deepseek-ai\/dsh\/lib\/bin\.(?:cjs|js|mjs)$/.test(normalized)) {
    return 'dsh';
  }
  const basename = executableBasename(script).replace(/\.(?:cjs|js|mjs)$/i, '');
  return AGENT_ALIASES.find(([alias]) => alias === basename)?.[1] || null;
}

function isWithin(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function trustedFixtureRoots() {
  const roots = [
    path.resolve(__dirname, '..', 'tests'),
    // The fail-closed sandbox shims (`gh`, `open`, `xdg-open`) are the
    // SANCTIONED replacement for the real CLIs, so an absolute `<shim dir>/gh` stays a
    // trusted fixture launch while a bare `gh` (which resolves to a real installed CLI on a
    // hermetic child's PATH tail) is refused.
    path.resolve(REPO_ROOT, SHARED_PKG_DIR, 'sandbox-shims'),
    // ...and the SAME shims by the path the sandbox env builder really shadows them with
    // (SHIM_DIR, required above). Normally the two are byte-identical and the Set below collapses
    // them; under a deflake source snapshot they differ, and only this one names the shim that is
    // on the child's PATH. Trusting both never widens trust: SHIM_DIR is the sanctioned shim dir by
    // construction, so it is trusted here exactly as the sibling-walk copy is.
    SHIM_DIR,
    os.tmpdir(),
    '/tmp',
    '/private/tmp',
    '/var/folders',
    '/private/var/folders',
  ];
  return [...new Set(roots.map((root) => path.resolve(root)))];
}

function shellWords(value) {
  return String(value || '')
    .match(/(?:[^\s'\"]+|'[^']*'|\"[^\"]*\")+/g)
    ?.map((word) => word.replace(/^(['\"])(.*)\1$/, '$2')) || [];
}

function segmentExecutable(segment) {
  const words = shellWords(segment);
  let index = 0;
  while (index < words.length) {
    const word = words[index];
    const base = executableBasename(word);
    if (SHELL_WRAPPERS.has(base) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      index += 1;
      continue;
    }
    if (word.startsWith('-') && index > 0) {
      index += 1;
      continue;
    }
    return word;
  }
  return '';
}

// Split only on shell control operators that are executable syntax. Quoted
// regular expressions, JSON, and environment values commonly contain `|` or
// `;`; treating those data characters as command boundaries can manufacture a
// fake executable name (for example MEMDA_SESSIONS_DIR inside a filter regex).
//
// A comment is discarded as a unit, by the POSIX `2.10.1` rule that `#` begins a comment only
// at the start of a word, and BEFORE any of its characters is examined for quoting. Prose is
// not command text, but it does contain apostrophes: without the skip, `# the real HOME's
// Keychains` opens a quote that never closes on that line, every later separator is swallowed
// as data, and the leftover misalignment hands a quoted argument to segmentExecutable as if it
// were the command. That is the ctm-dev-launcher fixture failure, where dev.sh's own
// `--sandbox-home` preparation driver was refused as a live `claude` process because the Node
// program's `.claude.json` argument became the head of a bogus segment.
//
// The word-start rule alone is NOT sufficient, though: inside a braced parameter expansion a
// `#` is data even after whitespace. Measured on this host, `printf '%s' ${x:- #}; printf ' X\n'`
// prints `# X` with status 0 -- no comment starts, and the command after the `;` really runs --
// so a skip keyed on "a space preceded the `#`" would swallow a following real launch. The loop
// therefore counts `expansionDepth` (`${` in, `}` out) and suspends only the COMMENT rule while
// it is non-zero; the expansion's own text stays in its segment, so nothing that was lexed
// before is lost.
function shellSegments(script) {
  const value = String(script || '');
  const segments = [];
  let start = 0;
  let quote = '';
  let escaped = false;
  // Depth of unquoted `${ ... }` nesting. Nothing inside an expansion is a comment, and (as in
  // bash) the expansion is part of the word it appears in, so it is never a word start either.
  let expansionDepth = 0;
  // True only where a shell word may BEGIN: the start of the script, or just after unquoted
  // whitespace or a control operator. `x#y`, `$#`, `"#x"`, `'#x'` and `\#x` are all data.
  let atWordStart = true;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (escaped) {
      escaped = false;
      atWordStart = false;
      continue;
    }
    if (char === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = '';
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      atWordStart = false;
      continue;
    }
    if (char === '$' && value[index + 1] === '{') {
      expansionDepth += 1;
      atWordStart = false;
      index += 1;
      continue;
    }
    if (char === '}' && expansionDepth > 0) {
      expansionDepth -= 1;
      atWordStart = false;
      continue;
    }
    if (char === '#' && atWordStart && expansionDepth === 0) {
      const newline = value.indexOf('\n', index);
      if (newline === -1) break;
      // The comment's own text stays in this segment (segmentExecutable reads the command
      // ahead of it, or the `#` word when the comment starts the segment) and the newline
      // that ends it is handled as a separator below, so the next line is still its own
      // segment. Quotes, `;`, `|` and `&&` inside the comment are data, never syntax.
      index = newline - 1;
      continue;
    }
    const pair = value.slice(index, index + 2);
    const separatorLength = pair === '&&' || pair === '||'
      ? 2
      : (char === ';' || char === '|' || char === '\n' ? 1 : 0);
    if (!separatorLength) {
      atWordStart = /\s/.test(char);
      continue;
    }
    segments.push(value.slice(start, index));
    index += separatorLength - 1;
    start = index + 1;
    atWordStart = true;
  }
  segments.push(value.slice(start));
  return segments;
}

function shellExecutables(script) {
  return shellSegments(script)
    .map(segmentExecutable)
    .filter(Boolean);
}

function nodeScriptExecutable(args) {
  const values = Array.isArray(args) ? args.map(String) : [];
  if (values.some((value) => value === '-e' || value === '--eval' || value.startsWith('--eval='))) return '';
  for (const value of values) {
    if (!value.startsWith('-')) return value;
  }
  return '';
}

function invocationExecutables(cmd, args) {
  const command = String(cmd || '');
  const values = Array.isArray(args) ? args : [];
  if (/\s/.test(command.trim())) return shellExecutables(command);

  const base = executableBasename(command);
  if (SHELL_NAMES.has(base)) {
    const scriptFlag = values.findIndex((value) => /^-[A-Za-z]*c[A-Za-z]*$/.test(String(value)));
    return scriptFlag >= 0 && scriptFlag + 1 < values.length
      ? shellExecutables(values[scriptFlag + 1])
      : [command];
  }
  if (NODE_NAMES.has(base)) {
    const script = nodeScriptExecutable(values);
    return script ? [script] : [];
  }
  return [command];
}

// PATH resolution is for `gh` ONLY, because `gh` is the one name whose trust depends on the
// binary it reaches rather than on the name itself: a bare `gh` that resolves to a real
// installed CLI is refused, while a bare `gh` that resolves to a fixture directory prepended
// to the same PATH (`fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-gh-bin-'))`) is a trusted
// fixture, as `tests-integration/worktree-api.test.js` requires. A bare CODING-AGENT name
// (claude, codex, gemini, cursor, opencode, memda) is refused BY NAME whatever it resolves
// to: a fixture `codex` on PATH is still a coding agent, so it must not launder the launch
// into a trusted fixture. Resolution mirrors lib/sandbox-cli-preflight.js#findClaudeOnPath:
// the first PATH entry yielding an executable `<dir>/<name>` wins. A name that resolves to
// nothing stays bare, so it falls through to the refusal it produced before this helper
// existed.
function resolveOnSpawnPath(executable, env) {
  const name = String(executable || '');
  if (!name || path.isAbsolute(name) || name.includes('/') || name.includes('\\')) return name;
  const pathValue = String(env?.PATH || '');
  for (const dir of pathValue.split(path.delimiter).filter(Boolean)) {
    const candidate = path.resolve(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // expected: no executable <name> in this PATH entry -- try the next one
    }
  }
  return name;
}

function classifyTestAgentLaunch({ cmd = '', args = [], env = process.env } = {}) {
  const nodeInvocation = !/\s/.test(String(cmd || '').trim())
    && NODE_NAMES.has(executableBasename(cmd));
  const candidates = invocationExecutables(cmd, args)
    .map((executable) => ({
      executable,
      agentType: nodeInvocation ? detectNodeAgentScript(executable) : detectAgentType(executable),
    }))
    .filter((candidate) => candidate.agentType);
  const agentType = candidates[0]?.agentType || null;
  if (String(env.CTM_TEST_AGENT_LAUNCH_DISABLED || '') !== '1') {
    return { allowed: true, reason: 'guard_disabled', agentType };
  }
  if (candidates.length === 0) {
    return { allowed: true, reason: 'not_agent', agentType: null };
  }
  // A repository checkout can itself live below /tmp. Its real Memda
  // entrypoints remain production launches, rather than fixture executables.
  // The same lexical matcher as the two above, so this site is case-normalized too: that only
  // adds refusals (a `/tmp`-rooted checkout spelled MEMDA/AGENT.JS is refused as well).
  const repositoryRoot = path.resolve(__dirname, '..', '..', '..');
  if (nodeInvocation && candidates.some(({ executable }) => isWithin(repositoryRoot, executable)
    && PRODUCTION_AGENT_ENTRIES.some((entry) => isProductionAgentEntry(executable, entry)))) {
    return { allowed: false, reason: 'live_agent_launch_disabled', agentType };
  }
  const roots = trustedFixtureRoots();
  const allFixtures = candidates.every(({ executable, agentType: candidateType }) => {
    // Only `gh` is judged by what its bare name resolves to on the spawn's PATH (the sandbox
    // shim when the shim dir leads PATH, the real CLI when it does not). Every coding-agent
    // name is judged as typed, so a fixture `codex`/`claude` directory on PATH cannot turn a
    // refused-by-name launch into a trusted fixture. agentType detection above uses the name
    // as typed either way.
    const resolved = candidateType === 'gh' ? resolveOnSpawnPath(executable, env) : executable;
    return path.isAbsolute(resolved) && roots.some((root) => isWithin(root, resolved));
  });
  if (allFixtures) return { allowed: true, reason: 'trusted_fixture', agentType };
  return { allowed: false, reason: 'live_agent_launch_disabled', agentType };
}

function assertTestAgentLaunchAllowed(options = {}) {
  const verdict = classifyTestAgentLaunch(options);
  if (verdict.allowed) return verdict;
  const error = new Error(
    `Hermetic CTM tests cannot launch a live ${verdict.agentType || 'coding-agent'} process. `
      + 'Use a repository or temporary fixture executable, or run an explicit live-agent test outside npm test.'
  );
  error.code = 'CTM_TEST_AGENT_LAUNCH_DISABLED';
  error.agentType = verdict.agentType;
  throw error;
}

function isHermeticTestEnv(env = process.env) {
  return String(env.CTM_TEST_HERMETIC || '') === '1';
}

function shouldDisableAutonomousServices(env = process.env) {
  return isHermeticTestEnv(env)
    || String(env.MEMDA_DISABLED || '') === '1'
    || String(env.MEMDA_SUPERVISOR_DISABLED || '') === '1';
}

module.exports = {
  assertTestAgentLaunchAllowed,
  classifyTestAgentLaunch,
  isHermeticTestEnv,
  shouldDisableAutonomousServices,
  // The shim dir this guard trusts (trustedFixtureRoots()). Exported so the regression test can pin
  // it against `require('@memda/shared/sandbox-cli-env').SHIM_DIR`, the exact directory
  // buildSandboxCliEnv prepends to PATH.
  SHIM_DIR,
  // The same derivation, exposed so the regression test can exercise its failure path (a package
  // Node's lookup list does not hold) -- the one branch a present-day checkout never reaches.
  resolveShimDir,
};
