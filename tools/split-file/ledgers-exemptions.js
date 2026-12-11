'use strict';

// The two path-keyed exemption ledgers of the ledger pass, whose rows follow a split. Extracted from ledgers.js so that
// file stays inside its own headroom, exactly like ledgers-raf-site.js and ledgers-ownership.js;
// ledgers.js builds the two handlers through createExemptionHandlers() and registers them in its HANDLERS
// list, so their names, order and edits are unchanged.
//
// `CTM` is derived from a STATIC `__dirname` walk rather than spelled bare: the OSS export's path map
// rewrites `path.join|resolve(__dirname, ...)` literals alongside the trees they name, so a bare
// literal directory name would ship stale and the exported tool would look for a directory the
// destination does not carry.

const fs = require('node:fs');
const path = require('node:path');
const { camelAlias } = require('./rewrite-ops');
const { createHash } = require('node:crypto');
const acorn = require('acorn');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CTM = path.relative(REPO_ROOT, path.resolve(__dirname, '..', '..', 'packages', 'ctm'));

function posix(value) {
  return value.split(path.sep).join('/');
}

// `rel` relative to the project directory a ledger belongs to.
function entryRelInProject(context, projectDir) {
  return posix(path.posix.relative(projectDir, context.entry));
}

// Two lints keep an exemption ledger whose rows are keyed `<rel>\t<kind>\t<token|context>\t<text>`;
// both roll the entry's rows onto the files the split emitted, and both own the middle fields of the
// key. main-thread-lint derives the token from the scanned file's own child_process alias analysis and
// client-write-path-lint derives the context from its own function-stack pass, so neither key is
// reproducible from the line alone. Re-deriving their regexes here would drift the moment a lint learns
// a pattern (their own comments say as much), so the re-key asks the lint, in its own process, for
// `scan()`.
const EXEMPTION_SCAN_PROGRAM = [
  'const scanner = require(process.env.CTM_SPLIT_EXEMPTION_SCANNER);',
  'process.stdout.write(JSON.stringify(scanner.scan()));',
].join('\n');

// A tree under rewrite normally carries the lint it defers to; the fixture repositories of
// tests/split-file-ledgers.test.js (and the emitted-tree copies verify materialises) do not, so the
// real checkout's module is the fallback. Static specifiers, so `tools/dynamic-require-lint.js` and the
// require graph both see them.
const EXEMPTION_LEDGERS = [
  {
    label: 'L-2',
    noun: 'main-thread',
    // The key's third field: main-thread-lint calls it the child_process alias token, client-write-path-
    // lint calls it the enclosing-function context. Both are the lint's own scan() field, never re-derived.
    middle: 'token',
    ledger: `${CTM}/lib/main-thread-lint-exemptions.json`,
    lintRel: `${CTM}/bin/main-thread-lint.js`,
    script: 'main-thread-lint.js',
    rootEnv: 'CTM_MAIN_THREAD_LINT_ROOT',
    fallback: path.resolve(__dirname, '..', '..', CTM, 'bin', 'main-thread-lint.js'),
  },
  {
    label: 'L-2b',
    noun: 'client-write-path',
    middle: 'context',
    ledger: `${CTM}/lib/client-write-path-lint-exemptions.json`,
    lintRel: `${CTM}/bin/client-write-path-lint.js`,
    script: 'client-write-path-lint.js',
    rootEnv: 'CTM_CLIENT_WRITE_PATH_LINT_ROOT',
    fallback: path.resolve(__dirname, '..', '..', CTM, 'bin', 'client-write-path-lint.js'),
  },
];

function splitExemptionKey(key) {
  const parts = String(key).split('\t');
  if (parts.length < 4) return null;
  return { rel: parts[0], category: parts[1], token: parts[2], text: parts.slice(3).join('\t') };
}

// null means "no answer", never "no sites": a caller that cannot reach the scanner must leave the
// ledger alone (or fail the stage), because an empty site list would delete every exemption.
function canonicalSites(spec, projectRoot, spawnSync) {
  const local = path.join(projectRoot, 'bin', spec.script);
  const modulePath = fs.existsSync(local) ? local : spec.fallback;
  const result = spawnSync(process.execPath, ['-e', EXEMPTION_SCAN_PROGRAM], {
    cwd: projectRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, CTM_SPLIT_EXEMPTION_SCANNER: modulePath, [spec.rootEnv]: projectRoot },
  });
  if (result.error || result.status !== 0) return null;
  try {
    const parsed = JSON.parse(result.stdout);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null; /* expected: a scanner that printed nothing usable leaves the ledger untouched */
  }
}

// Rewrites a moved declaration's free identifiers to `S.<name>` (or to the part's alias), so an
// emitted line no longer reproduces an exemption's `text` byte-for-byte. Both sides are normalised
// the same way before the fallback comparison; verify.js normalises move-only declarations with the
// same prefix set.
function planNamespacePrefixes(plan) {
  const prefixes = ['S.'];
  for (const part of (plan && plan.parts) || []) {
    prefixes.push(`${part.alias || camelAlias(part.id)}.`);
  }
  return prefixes;
}

function stripNamespaces(text, prefixes) {
  let out = text;
  for (const prefix of prefixes) out = out.split(prefix).join('');
  return out;
}

// The legacy scanner intentionally sees raw text. Expanding ONE key into several permissions
// needs stronger evidence: actual call-target tokens in the bound original, not comments,
// literal template contents, method declarations or string-valued computed member names.
function executableTokenCount(source, wanted, token) {
  const tree = acorn.parse(source, { ecmaVersion: 'latest', allowHashBang: true,
    allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true });
  const starts = new Set();
  const target = (node) => {
    if (!node) return;
    if (node.type === 'Identifier') starts.add(node.start);
    else if (node.type === 'MemberExpression') {
      target(node.object);
      if (!node.computed) target(node.property);
    } else if (node.type === 'CallExpression' || node.type === 'NewExpression') target(node.callee);
    else if (node.type === 'ChainExpression') target(node.expression);
  };
  const nodes = [tree];
  while (nodes.length) {
    const node = nodes.pop();
    if (node.type === 'CallExpression' || node.type === 'NewExpression') target(node.callee);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) nodes.push(...value.filter((child) => child && typeof child.type === 'string'));
      else if (value && typeof value.type === 'string') nodes.push(value);
    }
  }
  let offset = 0;
  let count = 0;
  for (const line of source.split('\n')) {
    if (line.trim().replace(/\s+/g, ' ') === wanted && token) {
      for (let at = line.indexOf(token); at >= 0; at = line.indexOf(token, at + token.length)) {
        if (starts.has(offset + at)) count += 1;
      }
    }
    offset += line.length + 1;
  }
  return count;
}

// A changed literal is not the old token. Match only an executable original
// call and the same actual relative target, inside the plan-owned physical API
// member whose scanner proved the unchanged, unshadowed state/require binding.
function heavyImportMatch(context, item, site, prefixes) {
  if (item.fields.category !== 'heavy-import' || site.kind !== 'heavy-import'
    || typeof context.originalSource !== 'string'
    || executableTokenCount(context.originalSource, item.wanted, item.fields.token) !== 1) return false;
  const literal = token => {
    try {
      const body = acorn.parse(token, { ecmaVersion: 'latest' }).body;
      const call = body.length === 1 && body[0].expression;
      return call?.type === 'CallExpression' && call.callee.name === 'require' && call.arguments.length === 1
        && typeof call.arguments[0].value === 'string' && call.arguments[0].value.startsWith('.') ? call.arguments[0].value : null;
    } catch { return null; /* expected: legacy raw tokens need not be whole call expressions */ }
  };
  const oldPath = literal(item.fields.token), newPath = literal(site.token);
  if (!oldPath || !newPath) return false;
  const from = path.posix.normalize(path.posix.join(path.posix.dirname(item.fields.rel), oldPath));
  const to = path.posix.normalize(path.posix.join(path.posix.dirname(site.rel), newPath));
  if (from.replace(/\.js$/, '') !== to.replace(/\.js$/, '')) return false;
  return stripNamespaces(item.wanted.replace(item.fields.token, site.token), prefixes) === stripNamespaces(site.text, prefixes);
}

// `serializeExemptionLike` is the caller's own formatter (ledgers.js's serializeLike +
// serializeExemptionLike pair): it is passed in rather than required back out of ledgers.js, which would
// be a cycle, and rather than copied, which would let the two spellings drift.
function applyExemptions(context, spec, serializeExemptionLike, spawnSync) {
  const parsed = context.readJson(spec.ledger);
  if (!parsed) return;
  const entryRel = entryRelInProject(context, CTM);
  const document = parsed.value;
  if (!document || !Array.isArray(document.entries)) return;
  const pending = [];
  for (const entry of document.entries) {
    const fields = splitExemptionKey(entry && entry.key);
    if (!fields || fields.rel !== entryRel) continue;
    pending.push({ entry, fields, wanted: fields.text.trim() });
  }
  if (!pending.length) return;

  const sites = canonicalSites(spec, path.join(context.writeRoot, CTM), spawnSync);
  if (!sites) {
    if (context.verifyMode) {
      context.failures.push({ path: spec.ledger, verdict: `MISSING-LINT ${spec.lintRel}` });
    } else {
      context.manual.push(`${spec.label} cannot reach ${spec.lintRel}: the exemption ledger was left untouched`);
    }
    return;
  }
  for (const site of sites) {
    site.rel = posix(site.rel);
    site.taken = false;
  }
  // Only the files this split produced are candidates. A site in a file the split did not touch
  // (db.js carries several lines identical to server.js's) belongs to that file's own exemption, and
  // claiming it here would re-key the entry's exemption onto a foreign file -- collapsing two ledger
  // entries onto one key, which main-thread-lint refuses outright.
  const destinations = new Set([entryRel]);
  for (const rel of context.files) {
    const prefixed = posix(rel);
    if (prefixed.startsWith(`${CTM}/`)) destinations.add(prefixed.slice(CTM.length + 1));
  }
  const prefixes = planNamespacePrefixes(context.plan);

  // Emitted keys remain canonical and exclusive to this proven cohort. One original key
  // can represent identical lines at several executable sites. Preserve those distinct emitted
  // keys only up to the count in the hash-bound original, with the same justification.
  // Namespace stripping is restricted to prefixes the plan actually emits.
  const original = context.originalSource;
  if (typeof original === 'string' && createHash('sha256').update(original).digest('hex') !== context.plan.sourceSha256) {
    throw new Error('exemption relocation original does not match plan.sourceSha256');
  }
  const claims = new Map();
  for (const item of pending) {
    const matches = sites.filter((site) => !site.taken
      && destinations.has(site.rel)
      && site.kind === item.fields.category
      && ((site[spec.middle] === item.fields.token
        && stripNamespaces(site.text, prefixes) === stripNamespaces(item.wanted, prefixes))
        || (spec.label === 'L-2' && heavyImportMatch(context, item, site, prefixes))));
    const keys = new Set(matches.map((site) => [site.rel, site.kind, site[spec.middle], site.text].join('\t')));
    if (item.fields.category === 'heavy-import' && matches.some(site => site.token !== item.fields.token) && matches.length > 1) {
      throw new Error('exemption relocation would cover more sites than the bound original key');
    }
    if (matches.some(site => site.relocatedAlias) && typeof original === 'string'
      && matches.length > executableTokenCount(original, item.wanted, item.fields.token)) {
      throw new Error('exemption relocation would cover more sites than the bound original key');
    }
    // Preserve the existing one-row identity, including legacy raw-scanner entries. Only a
    // new one-to-many expansion requires executable, category/token-identical original sites.
    const represented = keys.size > 1 && typeof original === 'string' && spec.middle === 'token'
      ? executableTokenCount(original, item.wanted, item.fields.token) : 1;
    if (keys.size > represented) {
      throw new Error('exemption relocation would cover more sites than the bound original key');
    }
    for (const site of matches) site.taken = true;
    if (matches.length) claims.set(item, matches);
  }

  let changed = 0;
  const stale = [];
  const expanded = new Map();
  for (const item of pending) {
    const matches = claims.get(item);
    if (!matches) {
      stale.push(item);
      continue;
    }
    const rows = [];
    const keys = new Set();
    for (const site of matches) {
      const key = [site.rel, site.kind, site[spec.middle], site.text].join('\t');
      if (keys.has(key)) continue;
      keys.add(key);
      rows.push({ ...item.entry, key });
    }
    if (rows.length !== 1 || rows[0].key !== item.entry.key) {
      expanded.set(item.entry, rows);
      changed += rows.length;
    }
  }
  document.entries = document.entries.flatMap((entry) => expanded.get(entry) || [entry]);

  if (stale.length) {
    const dropped = new Set(stale.map((item) => item.entry));
    document.entries = document.entries.filter((entry) => !dropped.has(entry));
    context.manual.push(`${spec.label} dropped ${stale.length} exemption(s) whose site the emitted tree `
      + `no longer presents: ${stale.map((item) => item.entry.key).join(' || ')}`);
  }
  if (changed || stale.length) {
    context.write(
      spec.ledger,
      serializeExemptionLike(document, parsed.raw),
      `${spec.label} re-key ${changed} ${spec.noun} exemption(s) onto the emitted file`
        + (stale.length ? `, drop ${stale.length} the emitted tree no longer presents` : ''),
    );
  }
}

// main-thread-lint exemptions (bin/main-thread-lint.js) -- the original ledger of the pair; the
// client-write-path-lint exemptions (packages/ctm/bin/client-write-path-lint.js), whose
// `<rel>\t<kind>\t<context>\t<text>` rows are re-keyed by exactly the same bijection.
function createExemptionHandlers({ serializeExemptionLike, spawnSync }) {
  function applyMainThreadExemptions(context) {
    return applyExemptions(context, EXEMPTION_LEDGERS[0], serializeExemptionLike, spawnSync);
  }

  function applyClientWritePathExemptions(context) {
    return applyExemptions(context, EXEMPTION_LEDGERS[1], serializeExemptionLike, spawnSync);
  }

  return { applyMainThreadExemptions, applyClientWritePathExemptions };
}

module.exports = { createExemptionHandlers, splitExemptionKey };
