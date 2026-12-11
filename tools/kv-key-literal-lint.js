#!/usr/bin/env node
'use strict';

/**
 * kv-key-literal-lint — every brand-spelled brain kv KEY literal is accounted for.
 *
 * The migrator rewrites a kv_store key's LEADING brand token only (`packages/installer/lib/migrate/maps.js`
 * `makeKvKeyMap`: a brand spelling at position 0 followed by `_`, `-` or `:`). A key that spells the
 * brand ANYWHERE ELSE has its brand spelling in DATA, so the migrator leaves it byte-for-byte: after
 * an owner's data moves from this build to the public one, such a key keeps the legacy spelling and
 * the reader (built from the same stored value) must keep matching it — exactly the session-id
 * decision packages/shared/session-id.js owns (the suffix of `coding:boundaries:<sid>`, `coding_session_*:<sid>`
 * and `coding_run_metrics:<runId>` IS a session/run id).
 *
 * This lint enumerates every `getKv(`/`setKv(`/`deleteKv(` FIRST argument — a quoted literal, a
 * template literal or a concatenation's leading literal — under `packages/ctm/`, `packages/agent/`
 * and `packages/shared/`, and asserts each brand-spelled key is EITHER
 *   (a) a position-0 brand token the migrator's own kv-key rule rewrites (proved by calling
 *       makeKvKeyMap from packages/installer/lib/migrate/maps.js with a NON-identity current spelling — the
 *       rule is reused, never re-implemented; in tools the real map is the identity, so the probe
 *       spelling is what makes the rule observable), OR
 *   (b) listed below in ALLOW with the reason its brand spelling is DATA tied to the session-id
 *       decision.
 * A new brand-spelled key literal outside both fails with one `path:line` row.
 *
 * Exit 0 clean, 1 with rows, 2 when the brand table / migrator maps cannot be loaded.
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const SCAN_ROOTS = [
  /^packages\/ctm\//,
  /^packages\/agent\//,
  /^packages\/shared\//,
];

const SKIP = [
  /(^|\/)(tests|tests-integration|tests-e2e|tests-slow|__tests__|__snapshots__)\//,
  /\.(?:test|spec)\.[cm]?[jt]sx?$/,
  /(^|\/)fixtures?\//,
  /\.(?:md|html|txt)$/,
];

/**
 * The three shapes a kv KEY literal arrives in (all three occur in this tree):
 *   1. a direct accessor call — `getKv('memda_provider')`, `brain.setKv('coding_session_plan:' + id)`;
 *   2. the brain-RPC form — `readBrain('getKv', ['memda_session_head:' + sid])`
 *      (packages/agent/http/chat-api.js:1062,1077);
 *   3. a module-level key/prefix constant — `const KEY_PREFIX = 'coding_session_workspaces:'`
 *      (packages/agent/coding/session-workspaces.js:8), whose name says it is a key.
 * Only the LITERAL part is examined (a trailing `+ expr` is data: an id the reader passes through).
 */
const KV_CALL_RE = /\b(?:get|set|delete)Kv\s*\(\s*(`[^`]*`|'[^']*'|"[^"]*")/g;
const KV_RPC_ARRAY_RE = /\b(?:read|write|call|invoke)[A-Za-z]*Brain\s*\(\s*['"](?:get|set|delete)Kv['"]\s*,\s*\[\s*(`[^`]*`|'[^']*'|"[^"]*")/g;
const KV_PREFIX_CONST_RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(`[^`]*`|'[^']*'|"[^"]*")/g;
const KV_CONST_NAME_RE = /kv|key|prefix/i;

/**
 * Brand-spelled keys whose brand token is NOT at position 0: the migrator's kv-key class leaves them
 * verbatim, and their brand spelling is DATA — a carried session/run id — read back from the stored
 * value, so the reader still matches (see packages/shared/session-id.js; the migrator MUST NOT fuzz them).
 */
const ALLOW = [
  { re: /^coding:boundaries:/, reason: 'suffix is a session id (packages/agent/coding/snapshot-service.js); carried ids are read as stored — packages/shared/session-id.js' },
  { re: /^coding_session_[a-z_]+:/, reason: 'suffix is a chat session id (packages/agent/coding/session-workspaces.js, session-plan.js); carried ids are read as stored — packages/shared/session-id.js' },
  { re: /^coding_run_metrics:/, reason: 'suffix is a run/session id (packages/agent/coding/run-metrics-persist.js); carried ids are read as stored — packages/shared/session-id.js' },
  { re: /^external_action_executed:/, reason: 'legacy family with no reader/writer left in this tree; the brand spelling in the tail is data — leave verbatim' },
  { re: /^source_privacy:/, reason: 'legacy family with no reader/writer in this tree; leave verbatim' },
];

function parseArgs(argv) {
  let root = process.cwd();
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--root') {
      root = argv[i + 1];
      i += 1;
    } else if (argv[i].startsWith('--root=')) {
      root = argv[i].slice('--root='.length);
    }
  }
  return { root: path.resolve(root) };
}

function listFiles(root) {
  const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return [...new Set(out.split('\0').filter(Boolean))];
}

function isSkipped(rel) {
  if (!SCAN_ROOTS.some((re) => re.test(rel))) return true;
  return SKIP.some((re) => re.test(rel));
}

/** The literal prefix of a template literal (text before the first `${`), or the quoted content. */
function literalKeyOf(quoted) {
  const opener = quoted[0];
  const body = quoted.slice(1, -1);
  if (opener === '`') {
    const cut = body.indexOf('${');
    return cut === -1 ? body : body.slice(0, cut);
  }
  return body;
}

function loadRule() {
  // Both files carry `export: keep-begin` brand data; in the export they are path-mapped to
  // packages/installer/, and a layout that cannot reach them is a hard error (never a silent pass).
  //
  // BOTH brands count. In tools LEGACY === CURRENT (one list); in the export the code spells
  // CURRENT (renamed with it) while LEGACY keeps the carried spelling, so a key literal of either
  // brand must be classified. The position-0 proof uses the migrator's own makeKvKeyMap fed with
  // the MERGED list (the real map is the identity in tools, so a probe spelling is what makes the
  // rule observable) — the rule itself is never re-implemented.
  const brand = require('../packages/installer/lib/brand.js');
  const maps = require('../packages/installer/lib/migrate/maps.js');
  const spellings = [...new Set([...brand.CURRENT.spellings, ...brand.LEGACY.spellings])];
  const probe = maps.makeKvKeyMap({ spellings }, { spellings: spellings.map((s) => `§${s}§`) });
  const brandRe = new RegExp(spellings.join('|'));
  return { probe, brandRe };
}

// The three literal shapes, as { form, re, nameGroup }. `call`/`rpc` are the accessor forms (a real
// getKv/setKv/deleteKv, or its brain-RPC spelling); `const` is the module-level key/prefix constant,
// a deliberately loose heuristic that also catches non-kv prefix constants (see the comment inside).
const KV_FORMS = Object.freeze([
  { form: 'call', re: KV_CALL_RE, nameGroup: 0 },
  { form: 'rpc', re: KV_RPC_ARRAY_RE, nameGroup: 0 },
  { form: 'const', re: KV_PREFIX_CONST_RE, nameGroup: 1 },
]);

/**
 * Every kv-key literal this lint can see, with its first `file:line`. Pure apart from reading files.
 *   forms: which of 'call' | 'rpc' | 'const' to collect (default: all three). The lint itself always
 *   scans all three; tools/config-scope-lint.js asks for ['call','rpc'] because the `const` heuristic's
 *   false positives (a `const X_PREFIX = 'access:'` looks key-shaped) are unusable as a key census.
 * Returns [{ key, file, line, form }] in file/line order, one entry per occurrence.
 */
function collectKvLiterals({ root }, { forms = ['call', 'rpc', 'const'] } = {}) {
  const wanted = new Set(forms);
  const files = listFiles(root);
  const out = [];
  for (const rel of files) {
    if (isSkipped(rel)) continue;
    let text;
    try {
      text = fs.readFileSync(path.join(root, rel), 'utf8');
    } catch {
      continue; // HANDLE: a tracked path that is unreadable here (broken symlink) has no text to scan
    }
    if (text.includes('\0')) continue; // binary
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const literals = [];
      for (const { form, re, nameGroup } of KV_FORMS) {
        if (!wanted.has(form)) continue;
        re.lastIndex = 0;
        let match;
        while ((match = re.exec(lines[i])) !== null) {
          if (nameGroup) {
            // The constant form must look like a kv KEY: a key-ish name AND a key-shaped value
            // (`memda_provider`, `coding_session_plan:<sid>`). It deliberately skips the many
            // NON-kv brand literals that also sit in consts (localStorage keys, `/api/memda/...`
            // paths, MCP tool-name prefixes, model/profile names), which are other value classes.
            const literal = literalKeyOf(match[match.length - 1]);
            const keyShaped = /^[A-Za-z][A-Za-z0-9_:-]*$/.test(literal) && !literal.includes('.');
            if (!KV_CONST_NAME_RE.test(match[1]) || !keyShaped) continue;
            if (!/kv/i.test(match[1]) && !literal.includes(':')) continue;
          }
          literals.push(match[match.length - 1]);
        }
      }
      for (const literal of literals) {
        const key = literalKeyOf(literal);
        if (!key) continue;
        out.push({ key, file: rel, line: i + 1 });
      }
    }
  }
  return out;
}

function scan({ root }, { probe, brandRe }, { forms } = {}) {
  const hits = [];
  let keys = 0;
  for (const { key, file, line } of collectKvLiterals({ root }, forms ? { forms } : {})) {
    if (!brandRe.test(key)) continue;
    keys += 1;
    if (probe(key) !== key) continue; // position 0: the migrator's kv-key rule rewrites it
    if (ALLOW.some((entry) => entry.re.test(key))) continue;
    hits.push(`${file}:${line}  (${key})`);
  }
  return { hits, keys };
}

function main() {
  const { root } = parseArgs(process.argv.slice(2));
  let rule;
  try {
    rule = loadRule();
  } catch (err) {
    process.stderr.write(`[kv-key-literal-lint] cannot load the brand table/migrator maps (${err.message})\n`);
    process.exit(2);
  }
  let result;
  try {
    result = scan({ root }, rule);
  } catch (err) {
    process.stderr.write(`[kv-key-literal-lint] ${err.message}\n`);
    process.exit(2);
  }
  if (result.hits.length) {
    process.stderr.write(
      `[kv-key-literal-lint] ${result.hits.length} brand-spelled kv key literal(s) neither rewritten at position 0 ` +
      'nor allow-listed (see tools/kv-key-literal-lint.js for the suffix families):\n',
    );
    for (const hit of result.hits) process.stderr.write(`  ${hit}\n`);
    process.exit(1);
  }
  process.stdout.write(`[kv-key-literal-lint] ok (${result.keys} brand-spelled kv key literal(s))\n`);
}

// Exported for tools/config-scope-lint.js: `collectKvLiterals` is the ONE kv-key scanner, reused
// there as the kv enumeration source. Loading this module no longer runs the lint (the CLI behaviour
// below is unchanged).
module.exports = { collectKvLiterals, scan, loadRule, parseArgs, listFiles, isSkipped, literalKeyOf, KV_FORMS };

if (require.main === module) main();
