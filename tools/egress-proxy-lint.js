#!/usr/bin/env node
'use strict';

// egress-proxy-lint. A ratchet
// over the mesh/provider transport sites: it flags the three shapes the global env-proxy switch
// (NODE_USE_ENV_PROXY) can NOT reach, so a new one has to be declared rather than
// discovered in the field.
//
// Rules (all over `packages/ctm/lib`, `memda` and `shared`; every scan root's tests/public/
// node_modules are excluded — a test fixture may legitimately pin its own socket):
//
//   agent-false        `agent: false` in an http(s) request options object. An explicit `false` agent
//                      is the per-request opt-OUT of the switch: the dial is pinned direct even
//                      while a proxy is active. The fix replaces it with a `proxyEnv`-carrying Agent.
//   agent-no-proxy-env `new http.Agent({...})` / `new https.Agent({...})` whose options carry no
//                      `proxyEnv` key. The fix adds `proxyEnv: process.env` (or `{}` for a mesh dial);
//                      the primitive itself (packages/shared/network/egress-proxy.js `directAgent`) is exempt.
//   fetch-mesh         a BARE global `fetch(` (not a `<name>.fetch(` / `xFetch(` call) to a
//                      NON-LITERAL url, in a file that already requires a mesh/peer module. The
//                      heuristic: mesh files dial peers, so a raw global fetch there is a leak;
//                      the fix is to default the site's fetchImpl to `meshFetch`. A literal url is
//                      a fixed, well-known origin the author named on purpose — never flagged. The
//                      egress VERIFIER (lib/api/egress.js) is exempt: it must ride the proxy to
//                      observe it (FETCH_MESH_EXEMPT).
//
// It is a MASKED SCANNER, not a parser (the repo's other ratchets use
// `tools/lib/lint-mask.js`): `stripComments` blanks comments while keeping string literals visible, so a
// string-vs-non-string url argument can still be judged, and commented-out code is never flagged.
//
// Baseline `lint/egress-proxy-baseline.json` (ratchet — counts may only FALL). A row is
// `{ file, rule, count, keep }`; `keep` is the one-line reason the site is allowed to stay (a
// "no change" row — or a site a later change owns). `--write` records
// today's tree once; `--update-baseline` only LOWERS a count (raising one is a deliberate, isolated
// commit editing the json itself, never this tool).
//
// Usage:
//   node tools/egress-proxy-lint.js [--root <repo>] [--baseline <json>] [--write|--update-baseline|--report] [-- <files...>]

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { stripComments } = require('./lib/lint-mask');

// The three rule ids, in report order.
const RULES = Object.freeze(['agent-false', 'agent-no-proxy-env', 'fetch-mesh']);

// Scan roots, repo-root-relative. `packages/ctm/lib` is the CTM library (the server entry and
// public/ are not this lint's surface); `packages/agent` and `packages/shared` are the agent
// project and the shared workspace.
const SCAN_ROOTS = Object.freeze(['packages/ctm/lib', 'packages/agent', 'packages/shared']);
// Never scanned, whatever root they sit under: vendored/test/asset trees (a fixture pins its own
// socket on purpose) and the runtimes' own generated data.
const EXCLUDE = Object.freeze([
  /(^|\/)node_modules\//,
  /(^|\/)(tests|tests-integration|tests-e2e|tests-slow|__tests__|fixtures)\//,
  /(^|\/)public\//,
  /(^|\/)docs\//,
  /(^|\/)data\//,
  /\.min\.js$/,
  /\.test\.[cm]?js$/,
]);
const EXTENSIONS = /\.(?:js|cjs|mjs)$/;

// The one file the Agent rule exempts: the primitive's `directAgent()` builds `new Agent({ proxyEnv })`
// by design, and it IS the escape hatch the rule exists to force callers through.
const PRIMITIVE = 'packages/shared/network/egress-proxy.js';

// The fetch-mesh rule's file-level exemption, mirroring PRIMITIVE. The egress VERIFIER must dial
// THROUGH the ambient proxy to observe it — pinning its fetch direct would defeat the very check it
// exists to make (`_checkFetch()` hands `verifyEgress` the global fetch, and a test seam rewrites the
// dial to a local trace url). It is the same class as the "no change" rows, stated in the tool
// because the rule keys off a `require` path rather than a code shape. The `agent` rules still apply.
const FETCH_MESH_EXEMPT = Object.freeze({
  'packages/ctm/lib/api/egress.js': 'the egress VERIFIER dials through the proxy on purpose (_checkFetch)',
});

// A "mesh/peer module" for the fetch rule: a require path naming the peer transport, a machine/box
// dial helper, the fleet/pool wiring, or the egress primitive itself. Kept as a list of substrings so
// the rule reads the same in every project layout.
const MESH_REQUIRE = /require\(\s*['"][^'"]*(egress-proxy|peer-transport|peer-stream-forward|remote-machine|remote-session-forward|loopback-dial|reach-dialer|reach-links|hub-bridge|machine-registry|fleet-|pool-uplink)[^'"]*['"]\s*\)/;

function parseArgs(argv) {
  const opts = { root: path.resolve(__dirname, '..'), baseline: null, mode: 'check', files: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--root') opts.root = path.resolve(argv[++i]);
    else if (a === '--baseline') opts.baseline = argv[++i];
    else if (a === '--write' || a === '--init-baseline') opts.mode = 'write';
    else if (a === '--update-baseline') opts.mode = 'update';
    else if (a === '--report') opts.mode = 'report';
    else if (a === '--') { opts.files = argv.slice(i + 1); break; }
    else throw new Error(`egress-proxy-lint: unknown argument ${a}`);
  }
  return opts;
}

// Every *.js/*.cjs/*.mjs path git knows under `root`, restricted to the scan roots. The cached AND the
// untracked, non-ignored files are listed, so a run before `git add` sees the commit's tree.
function listFiles(root) {
  const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '*.js', '*.cjs', '*.mjs'], {
    cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  return [...new Set(out.split('\0').filter(Boolean))].filter((rel) => {
    if (!EXTENSIONS.test(rel)) return false;
    if (EXCLUDE.some((re) => re.test(rel))) return false;
    return SCAN_ROOTS.some((scan) => rel === scan || rel.startsWith(`${scan}/`));
  });
}

function lineOf(src, offset) {
  let n = 1;
  for (let i = 0; i < offset; i += 1) if (src.charCodeAt(i) === 10) n += 1;
  return n;
}

// End offset of the parenthesised argument list whose `(` is at `open`, or -1. Used to read an Agent
// constructor's options object without a full expression parser.
function matchingParen(masked, open) {
  let depth = 0;
  for (let i = open; i < masked.length; i += 1) {
    const c = masked[i];
    if (c === '(') depth += 1;
    else if (c === ')') { depth -= 1; if (depth === 0) return i; }
  }
  return -1;
}

// Rule (a): `agent: false` (also `agent :false`) in a masked source.
function scanAgentFalse(src, masked) {
  const re = /\bagent\s*:\s*false\b/g;
  const sites = [];
  let m;
  while ((m = re.exec(masked))) {
    sites.push({ line: lineOf(src, m.index), snippet: 'agent: false' });
  }
  return sites;
}

// Rule (b): `new http.Agent(…)` / `new https.Agent(…)` whose argument list carries no `proxyEnv` key.
function scanAgentNoProxyEnv(src, masked) {
  const re = /\bnew\s+(?:https?|node:https?)\s*\.\s*Agent\s*\(/g;
  const sites = [];
  let m;
  while ((m = re.exec(masked))) {
    const open = m.index + m[0].length - 1;
    const close = matchingParen(masked, open);
    const args = masked.slice(open + 1, close === -1 ? masked.length : close);
    if (/\bproxyEnv\b/.test(args)) continue;
    sites.push({ line: lineOf(src, m.index), snippet: 'new Agent(...) without proxyEnv' });
  }
  return sites;
}

// True when the call's first argument is a plain (non-template, non-interpolated) string literal.
function firstArgIsLiteral(src, masked, open) {
  const close = matchingParen(masked, open);
  const args = masked.slice(open + 1, close === -1 ? masked.length : close).trim();
  if (!args) return true; // `fetch()` with no url — never a leak this rule is about
  return /^`[^`$]*`/.test(args) || /^(?:'[^']*'|"[^"]*")/.test(args);
}

// Rule (c): the bare global `fetch(` — never `x.fetch(` / `someFetch(` — to a non-literal url.
function scanBareFetch(src, masked) {
  const re = /(?<![\w$.])fetch\s*\(/g;
  const sites = [];
  let m;
  while ((m = re.exec(masked))) {
    const open = m.index + m[0].length - 1;
    if (firstArgIsLiteral(src, masked, open)) continue;
    sites.push({ line: lineOf(src, m.index), snippet: 'fetch(<non-literal url>)' });
  }
  return sites;
}

function scanFile(rel, src) {
  // The primitive dials for everyone; its own Agent/fetch shapes are the escape hatches, not leaks.
  if (rel === PRIMITIVE) return [];
  const masked = stripComments(src);
  const sites = [];
  for (const site of scanAgentFalse(src, masked)) sites.push({ file: rel, rule: 'agent-false', ...site });
  for (const site of scanAgentNoProxyEnv(src, masked)) sites.push({ file: rel, rule: 'agent-no-proxy-env', ...site });
  // The fetch rule is scoped to files that already reach a mesh/peer module — a bare fetch in a file
  // that touches no peer lane is not this lint's business (those provider sites are `agent`-ruled).
  if (MESH_REQUIRE.test(masked) && !Object.hasOwn(FETCH_MESH_EXEMPT, rel)) {
    for (const site of scanBareFetch(src, masked)) sites.push({ file: rel, rule: 'fetch-mesh', ...site });
  }
  return sites;
}

function countByFileRule(sites) {
  const map = new Map();
  for (const site of sites) {
    const key = `${site.file}\0${site.rule}`;
    if (!map.has(key)) map.set(key, { file: site.file, rule: site.rule, count: 0, lines: [] });
    const row = map.get(key);
    row.count += 1;
    row.lines.push(site.line);
  }
  return map;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

// `--baseline` is resolved against the PROCESS cwd, exactly like the sibling ratchets
// (tools/repo-root-join-lint.js, tools/fixture-tree-copy-lint.js): the lint chain runs from a project
// dir with `--root ..`, so `--baseline ../lint/egress-proxy-baseline.json` names the repo-root
// `lint/`. Omitted, it falls back to `<root>/lint/egress-proxy-baseline.json`.
function resolveBaselinePath(opts) {
  if (opts.baseline) return path.resolve(opts.baseline);
  return path.join(opts.root, 'lint', 'egress-proxy-baseline.json');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const files = opts.files && opts.files.length ? opts.files : listFiles(opts.root);
  const observed = new Map();
  let scanned = 0;
  for (const rel of files) {
    const full = path.join(opts.root, rel);
    if (!fs.existsSync(full)) continue;
    scanned += 1;
    for (const [key, row] of countByFileRule(scanFile(rel, fs.readFileSync(full, 'utf8')))) {
      observed.set(key, row);
    }
  }

  const baselinePath = resolveBaselinePath(opts);
  const existing = readJson(baselinePath);
  const baseline = new Map();
  for (const row of (existing && existing.sites) || []) baseline.set(`${row.file}\0${row.rule}`, row);

  if (opts.mode === 'report') {
    console.log(`[egress-proxy] ${scanned} file(s) scanned; ${observed.size} site group(s):`);
    for (const row of [...observed.values()].sort((a, b) => a.file.localeCompare(b.file) || a.rule.localeCompare(b.rule))) {
      console.log(`  ${row.file}  ${row.rule}  x${row.count}  lines ${row.lines.join(',')}`);
    }
    return 0;
  }

  if (opts.mode === 'write' || opts.mode === 'update') {
    const sites = [];
    for (const row of [...observed.values()].sort((a, b) => a.file.localeCompare(b.file) || a.rule.localeCompare(b.rule))) {
      const previous = baseline.get(`${row.file}\0${row.rule}`);
      if (opts.mode === 'update' && previous && row.count > previous.count) {
        console.error(`[egress-proxy] ${row.file} (${row.rule}): ${row.count} > baseline ${previous.count}; --update-baseline only lowers a count`);
        return 1;
      }
      sites.push({ file: row.file, rule: row.rule, count: row.count, lines: row.lines, keep: (previous && previous.keep) || '' });
    }
    writeJson(baselinePath, {
      version: 1,
      note: 'egress-proxy-lint ratchet. One row per file+rule: the count of sites that may stay. Counts may only FALL; `keep` is the one-line reason a row is allowed (a no-change row, or a site a later change owns). Raising a count is a deliberate, isolated commit editing this file alone.',
      sites,
    });
    console.log(`[egress-proxy] wrote ${path.relative(opts.root, baselinePath)}: ${sites.length} row(s)`);
    return 0;
  }

  const failures = [];
  let grandfathered = 0;
  for (const [key, row] of observed) {
    const allowed = baseline.get(key);
    if (allowed && row.count <= allowed.count) { grandfathered += row.count; continue; }
    failures.push(row);
  }
  if (!failures.length) {
    console.log(`[egress-proxy] ok (${scanned} files, ${observed.size} site group(s), ${grandfathered} baselined)`);
    return 0;
  }
  for (const row of failures.sort((a, b) => a.file.localeCompare(b.file) || a.rule.localeCompare(b.rule))) {
    const allowed = baseline.get(`${row.file}\0${row.rule}`);
    console.error(`${row.file}: ${row.count} x ${row.rule} at line(s) ${row.lines.join(',')}`
      + `${allowed ? ` (baseline allows ${allowed.count})` : ''}`
      + ' -- pin the dial direct (agent: directAgent(...) / fetchImpl = meshFetch) or record it in lint/egress-proxy-baseline.json with a keep reason');
  }
  console.error(`[egress-proxy] ${failures.length} undeclared site group(s); the env-proxy switch cannot reach these dials`);
  return 1;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (err) {
    console.error(err && err.message ? err.message : err);
    process.exitCode = 2;
  }
}

module.exports = { scanFile, listFiles, SCAN_ROOTS, RULES };
