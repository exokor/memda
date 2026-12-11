'use strict';

// Part B — completeness of packages/agent/security/credential-inventory.json.
//
// "The census is the test, not a document" ("Product coverage census"). This test AST-walks the product source with the repo's
// own acorn parser and fails if any credential-writing call is not accounted for:
//
//   * a writeFile/writeFileSync (or an atomic-write helper) whose PATH argument mentions
//     `token`, `key` or `secret` — identifier or string — and
//   * an INSERT/UPDATE SQL string that writes a `*_encrypted` or `*token*` column
//
// must be covered by an inventory entry (matched on `writer` = "<repo-relative path>:<function>")
// or, when it is a false positive, by the ALLOWED_CREDENTIAL_FALSE_POSITIVES list below — every
// row of which carries a written reason. The walk is deterministic (sorted files, stable order,
// no clock/env input).
//
// An inventory entry with `encryption: "none"` must carry a non-empty justification, and
// every entry needs a non-empty `recovery`.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');

const MEMDA_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(MEMDA_ROOT, '../..');
const INVENTORY = require('../security/credential-inventory.json');
// The repo's own reader of the splitter's manifest (`lint/split-manifests/<slug>.json`).
const { loadManifestIndex, repoRoot } = require('../../../tools/logical-source.js');
const { projectDirs, NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout');
const { resolveBinDir } = require('@memda/shared/repo-root');

// A product site the way the inventory spells it — `<project dir>/<rest>:<function>` — built from the
// layout table (`packages/ctm...` here, `packages/ctm/...` in the OSS export), never written
// down: tools/layout-literal-lint.js reads any `packages/ctm...` or `packages/agent...` literal in a
// test as a repository-layout spelling. Project ids come off NAME_TO_PROJECT by PACKAGE name — a key
// both trees carry — and the walk below spells its own `rel` the same way (REPO_ROOT-relative).
const DIRS = projectDirs();
const PROJECT_ID = Object.freeze({
  ctm: NAME_TO_PROJECT.get('@memda/ctm'),
  agent: NAME_TO_PROJECT.get('@memda/agent'),
  shared: NAME_TO_PROJECT.get('@memda/shared'),
});
const id = (project, rest) => `${DIRS[PROJECT_ID[project]]}/${rest}`;

// The inventory spells a site with this checkout's directory names. The OSS export moves each
// project directory (`packages/...`) and its brand rename re-spells the inventory text, so the
// two trees spell the leading project segment differently. Re-spell it through the layout table
// both trees carry (a name -> project id -> this tree's directory); a site already spelled with a
// directory of this tree is kept.
function treeSpelling(site) {
  const slash = site.indexOf('/');
  if (slash < 0) return site;
  if (Object.values(DIRS).some((dir) => site.startsWith(`${dir}/`))) return site;
  const project = NAME_TO_PROJECT.get(site.slice(0, slash));
  return project && DIRS[project] ? `${DIRS[project]}${site.slice(slash)}` : site;
}

// The OSS export ships a routed subset of this checkout (the private relay runtime stays behind).
// In this checkout -- the one that carries the routing table -- every row must hold; in a routed
// tree a row naming a file that tree does not ship does not apply (see appliesHere below).
//
// An earlier change removed the byte-identical `<agent dir>/shared/` mirror (and
// its tools/lint-shared-copy-parity pair): memda now requires the ONE canonical packages/shared/ copy, so the
// agent-copy allow-list rows and mirror expectations that named `<agent dir>/shared/...` had no file
// left to name and were deleted with it.
const FULL_CHECKOUT = fs.existsSync(path.join(resolveBinDir(REPO_ROOT, { root: REPO_ROOT }), 'export', 'routing.json'));
const writerFile = (writer) => writer.slice(0, writer.lastIndexOf(':'));
const appliesHere = (writer) => FULL_CHECKOUT || fs.existsSync(path.join(REPO_ROOT, writerFile(writer)));
const INVENTORY_ENTRIES = INVENTORY.entries
  .map((entry) => ({ ...entry, writer: treeSpelling(entry.writer) }))
  .filter((entry) => appliesHere(entry.writer));

// ---------------------------------------------------------------------------------------------
// Deterministic source walk.
// ---------------------------------------------------------------------------------------------

const SKIP_DIRS = new Set(['node_modules', '.git', 'public', 'docs', 'coverage', '.deflake', '.output']);
const SKIP_DIR_PREFIX = /^(tests?|tests-integration|tests-e2e|tests-slow)(-|$)/;

function collectJsFiles(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIR_PREFIX.test(entry.name)) continue;
      collectJsFiles(abs, out);
    } else if (entry.name.endsWith('.js') && !/\.test\.js$/.test(entry.name)) {
      out.push(abs);
    }
  }
  return out;
}

function productFiles() {
  const out = [];
  for (const dir of [DIRS[PROJECT_ID.agent], DIRS[PROJECT_ID.shared], DIRS[PROJECT_ID.ctm]]) {
    const abs = path.join(REPO_ROOT, dir);
    if (fs.existsSync(abs)) collectJsFiles(abs, out);
  }
  return out.sort();
}

const WRITE_METHOD = /^(writeFileSync|writeFile)$/;
const WRITE_OBJECTS = new Set(['fs', 'fsp', 'fse', 'fsPromises', 'promises']);
const ATOMIC_NAME = /atomic/i;
// A shared credential-FILE writer: a call whose name says "write a token/key/secret file", e.g.
// packages/agent/lib/oauth-token-file.js's writeTokenFile0600. The path is that helper's
// own parameter at the call site, so the credential is named by the helper rather than by the
// call's path text — the Slack token file and the per-server MCP token files are written ONLY
// through it, and without this rule the walk would report no writer for either store.
const CREDENTIAL_FILE_WRITER = /^write(Token|Key|Secret)[A-Za-z]*File\w*$/;
const CREDENTIAL_TOKEN = /token|key|secret/i;
const SQL_LEAD = /^\s*(INSERT|UPDATE)\b/i;
const SQL_CREDENTIAL_COLUMN = /(_encrypted\b|\btoken\b|token_|_token)/i;

function parse(source, file) {
  try {
    return acorn.parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      allowHashBang: true,
      allowReturnOutsideFunction: true,
    });
  } catch (err) {
    throw new Error(`acorn failed to parse ${file}: ${err.message}`);
  }
}

// Nearest enclosing named function (walks past anonymous arrow/function callbacks so a helper
// write inside an inline callback is attributed to the named function that owns it).
function functionName(node, parent) {
  if (node.type === 'FunctionDeclaration' && node.id) return node.id.name;
  if (node.type === 'FunctionExpression' && node.id) return node.id.name;
  if (parent) {
    if (parent.type === 'VariableDeclarator' && parent.id && parent.id.name) return parent.id.name;
    if (parent.type === 'Property' && parent.key) return parent.key.name || String(parent.key.value);
    if (parent.type === 'MethodDefinition' && parent.key) return parent.key.name;
    if (parent.type === 'AssignmentExpression' && parent.left) {
      return parent.left.name || (parent.left.property && parent.left.property.name) || '<assign>';
    }
  }
  return '<anonymous>';
}

function walkFindings() {
  const findings = [];
  for (const file of productFiles()) {
    const rel = path.relative(REPO_ROOT, file);
    const source = fs.readFileSync(file, 'utf8');
    const ast = parse(source, rel);
    const fnStack = [];
    const sqlSites = [];

    const sqlRe = /`(?:\\.|[^`\\])*`|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/g;
    let sm;
    while ((sm = sqlRe.exec(source))) {
      const body = sm[0].slice(1, -1);
      if (SQL_LEAD.test(body) && SQL_CREDENTIAL_COLUMN.test(body)) sqlSites.push(sm.index);
    }

    (function visit(node, parent) {
      if (!node || typeof node !== 'object') return;
      const isFn = /FunctionDeclaration|FunctionExpression|ArrowFunction/.test(node.type);
      if (isFn) fnStack.push({ start: node.start, end: node.end, name: functionName(node, parent) });

      if (node.type === 'CallExpression') {
        const callee = node.callee;
        let name = null;
        let object = null;
        if (callee.type === 'MemberExpression' && callee.property && callee.property.name) {
          name = callee.property.name;
          object = callee.object && callee.object.name;
        } else if (callee.type === 'Identifier') {
          name = callee.name;
        }
        const isWrite = name && WRITE_METHOD.test(name) && WRITE_OBJECTS.has(object);
        const isAtomic = name && ATOMIC_NAME.test(name);
        const isCredentialFileWriter = Boolean(name && CREDENTIAL_FILE_WRITER.test(name));
        if (isWrite || isAtomic || isCredentialFileWriter) {
          const firstArg = (node.arguments || [])[0];
          const pathText = firstArg ? source.slice(firstArg.start, firstArg.end) : '';
          if (isCredentialFileWriter || CREDENTIAL_TOKEN.test(pathText)) {
            let owner = null;
            for (let i = fnStack.length - 1; i >= 0; i -= 1) {
              if (fnStack[i].name && fnStack[i].name !== '<anonymous>') { owner = fnStack[i]; break; }
            }
            findings.push({ kind: 'write', writer: `${rel}:${owner ? owner.name : '<module>'}` });
          }
        }
      }

      for (const key in node) {
        const value = node[key];
        if (value && typeof value === 'object') {
          if (Array.isArray(value)) {
            for (const child of value) if (child && typeof child === 'object') visit(child, node);
          } else if (value.type) {
            visit(value, node);
          }
        }
      }
      if (isFn) fnStack.pop();
    })(ast, null);

    // Attribute each SQL site to its nearest enclosing named function.
    if (sqlSites.length) {
      const fns = [];
      (function collect(n, p) {
        if (!n || typeof n !== 'object') return;
        if (/FunctionDeclaration|FunctionExpression|ArrowFunction/.test(n.type)) {
          fns.push({ start: n.start, end: n.end, name: functionName(n, p) });
        }
        for (const key in n) {
          const value = n[key];
          if (value && typeof value === 'object') {
            if (Array.isArray(value)) { for (const child of value) if (child && typeof child === 'object') collect(child, n); }
            else if (value.type) collect(value, n);
          }
        }
      })(ast, null);
      for (const idx of sqlSites) {
        const enclosing = fns
          .filter((fn) => fn.start <= idx && idx < fn.end)
          .sort((a, b) => (a.end - a.start) - (b.end - b.start));
        let owner = null;
        for (const fn of enclosing) if (fn.name && fn.name !== '<anonymous>') { owner = fn; break; }
        findings.push({ kind: 'sql', writer: `${rel}:${owner ? owner.name : '<module>'}` });
      }
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------------------------
// ALLOWED_CREDENTIAL_FALSE_POSITIVES — writers the walker flags but which store no credential.
// Every row is deliberate and carries the reason it is not a credential store. Keyed by writer.
// ---------------------------------------------------------------------------------------------
const ALLOWED_CREDENTIAL_FALSE_POSITIVES = [
  { writer: id('ctm', 'bin/pool-sandbox-proof.js:plantFakeGoogleAccount'), reason: 'dev pool-sandbox proof plants a FAKE Google account (random tokens, @example.invalid) into a throwaway sandbox instance gws dir; no real credential is ever written' },
  { writer: id('ctm', 'api-prompts.js:_writeHotkeyPlist'), reason: 'macOS hotkey daemon plist / build-marker file: "HOTKEY" contains /key/ but the file holds no credential' },
  { writer: id('ctm', 'api-prompts.js:buildAndLoadHotkeyDaemon'), reason: 'macOS hotkey daemon plist / build-marker file: "HOTKEY" contains /key/ but the file holds no credential' },
  { writer: id('ctm', 'db/parts/04-runtime-kernel.js:_rebuildRuntimeEventPayloadTableV2'), reason: 'ctm_runtime_events.idempotency_key is a dedupe key, not a credential' },
  { writer: id('ctm', 'db/parts/09-parse-runtime.js:_appendRuntimeEventOnHandle'), reason: 'ctm_runtime_events.idempotency_key is a dedupe key, not a credential' },
  { writer: id('ctm', 'lib/feedback-store/parts/01-functions.js:refreshContextItems'), reason: 'feedback_context_items row: no credential column; matched only via a content token substring' },
  { writer: id('ctm', 'lib/mobile-auth-device-tokens.js:insertAudit'), reason: 'ctm_auth_audit audit row carries device_token_id as a FK only; the token value is never written' },
  { writer: id('ctm', 'lib/mobile-push-store.js:updatePushSettings'), reason: 'ctm_push_settings row carries device_token_id as a FK only; no credential value' },
  { writer: id('ctm', 'lib/runtime-goal-store-postgres-sql/goal-queries.js:<module>'), reason: 'lease_token is a distributed-lock lease holder value, not a credential' },
  { writer: id('ctm', 'lib/runtime-goal-store-sql/goal-queries.js:<module>'), reason: 'lease_token is a distributed-lock lease holder value, not a credential' },
  { writer: id('ctm', 'lib/transcript-store/parts/04-ingest-jsonl.js:_ingestJsonlFile'), reason: 'transcript_events.token_count is an LLM usage metric column' },
  { writer: id('shared', 'storage/pg-backend.js:appendConversationContextGeneration'), reason: 'pg-backend token-count/context_window columns are LLM metrics' },
  { writer: id('shared', 'storage/pg-backend.js:appendRunAttempt'), reason: 'pg-backend token-count/context_window columns are LLM metrics' },
  { writer: id('shared', 'storage/pg-backend.js:createConversationSession'), reason: 'pg-backend token-count/context_window columns are LLM metrics' },
  { writer: id('shared', 'storage/pg-backend.js:eraseConversationItem'), reason: 'pg-backend token-count/context_window columns are LLM metrics' },
  { writer: id('shared', 'storage/pg-backend.js:insertBenchmarkResult'), reason: 'pg-backend token-count/context_window columns are LLM metrics' },
  { writer: id('shared', 'storage/pg-backend.js:insertModelEvaluation'), reason: 'pg-backend token-count/context_window columns are LLM metrics' },
  { writer: id('shared', 'storage/pg-backend.js:insertShadowResult'), reason: 'pg-backend token-count/context_window columns are LLM metrics' },
  { writer: id('shared', 'storage/pg-backend.js:recordModelUsage'), reason: 'pg-backend token-count/context_window columns are LLM metrics' },
  { writer: id('shared', 'storage/pg-backend.js:upsertModelFacts'), reason: 'pg-backend token-count/context_window columns are LLM metrics' },
  { writer: id('shared', 'storage/pg-backend.js:upsertModelRegistryEntry'), reason: 'pg-backend token-count/context_window columns are LLM metrics' },
  { writer: id('shared', 'storage/pg-backend.js:upsertSessionAnalysis'), reason: 'pg-backend token-count/context_window columns are LLM metrics' },
  { writer: id('agent', 'brain.js:upsertSession'), reason: 'sessions.token_estimate is a metric column' },
  { writer: id('agent', 'brain/benchmarks.js:insertBenchmarkResult'), reason: 'eval_benchmark_runs token counts are metrics' },
  { writer: id('agent', 'brain/coding.js:write'), reason: 'shadow_results token counts are metrics' },
  { writer: id('agent', 'brain/conversation.js:_appendConversationEvent'), reason: 'conversation_context_* token_count/token_source are LLM metric columns' },
  { writer: id('agent', 'brain/conversation.js:_appendRunAttempt'), reason: 'conversation_context_* token_count/token_source are LLM metric columns' },
  { writer: id('agent', 'brain/conversation.js:_createConversationSession'), reason: 'conversation_context_* token_count/token_source are LLM metric columns' },
  { writer: id('agent', 'brain/conversation.js:appendConversationContextGeneration'), reason: 'conversation_context_* token_count/token_source are LLM metric columns' },
  { writer: id('agent', 'brain/conversation.js:eraseConversationItem'), reason: 'conversation_context_* token_count/token_source are LLM metric columns' },
  { writer: id('agent', 'brain/migrations.js:40'), reason: 'conversation_context_generations.token_count is an LLM metric column' },
  { writer: id('agent', 'brain/migrations.js:66'), reason: 'model_registry.max_output_tokens is an LLM capability metric column' },
  { writer: id('agent', 'brain/migrations.js:backfillModelFactsFromRegistry'), reason: 'model_facts max_output_tokens/context_window are capability metrics' },
  { writer: id('agent', 'brain/migrations.js:ensureModelFactsSeeded'), reason: 'model_facts max_output_tokens/context_window are capability metrics' },
  { writer: id('agent', 'brain/model-identity-store.js:putExecProfile'), reason: 'model_identity_exec_profile max_output_tokens/max_turns are capability metrics' },
  { writer: id('agent', 'brain/models.js:insertModelEvaluation'), reason: 'model_usage_ledger/model_evaluations/model_facts/model_registry token counts are metrics' },
  { writer: id('agent', 'brain/models.js:recordModelUsage'), reason: 'model_usage_ledger/model_evaluations/model_facts/model_registry token counts are metrics' },
  { writer: id('agent', 'brain/models.js:upsertModelFacts'), reason: 'model_usage_ledger/model_evaluations/model_facts/model_registry token counts are metrics' },
  { writer: id('agent', 'brain/models.js:upsertModelRegistryEntry'), reason: 'model_usage_ledger/model_evaluations/model_facts/model_registry token counts are metrics' },
  { writer: id('agent', 'coding/turn-result-store.js:put'), reason: 'atomicWrite(key, ...) writes a turn-result journal filename key (journalKey(codingRunId)); a cache key, not a credential' },
  { writer: id('agent', 'lib/model-facts.js:loadModelFactsSeed'), reason: 'model_facts seed token counts are metrics' },
  { writer: id('agent', 'routing/workflow-service.js:_commitRecordNodeRun'), reason: 'routing_workflow_runs.total_tokens is a metric' },
].filter((row) => appliesHere(row.writer));

// ---------------------------------------------------------------------------------------------

function inventoryWriters() {
  return new Set(INVENTORY_ENTRIES.map((entry) => entry.writer));
}

// A mechanically split file (tools/split-file.js) is a generated loader over its emitted files; the
// walk reaches a credential writer only if its physical file is in the walk. This fails naming any
// loader INSIDE the walk whose manifest names a file the walk never reads (i.e. moved into a
// skipped directory), so a future split cannot take a writer out of the census silently.
test('split coverage: every split loader inside the walk has all of its emitted files walked', () => {
  const manifests = loadManifestIndex(repoRoot());
  const walked = new Set(productFiles().map((file) => path.relative(REPO_ROOT, file)));
  const missing = [];
  for (const [entry, manifest] of manifests) {
    if (!walked.has(entry)) continue; // the loader itself is outside the walk
    for (const file of manifest.files) {
      if (!walked.has(file)) missing.push(`${entry} -> ${file}`);
    }
  }
  assert.deepEqual(missing, [], `split entry loader(s) whose emitted files are not walked: ${missing.join(' | ')}`);
});

test('the walk actually finds credential writers (sanity)', () => {
  const findings = walkFindings();
  assert.ok(findings.length > 40, `expected the AST walk to find many credential writes, got ${findings.length}`);
  assert.ok(findings.some((f) => f.kind === 'write'), 'no file-write credential sites found');
  assert.ok(findings.some((f) => f.kind === 'sql'), 'no SQL credential-column sites found');
  assert.ok(findings.some((f) => f.writer === id('agent', 'tools/slack-mcp.js:saveToken')), 'the Slack token writer was not found');
});

test('every credential-writing site is covered by the inventory or a reasoned allow-list row', () => {
  const covered = inventoryWriters();
  const allowed = new Set(ALLOWED_CREDENTIAL_FALSE_POSITIVES.map((row) => row.writer));
  const uncovered = [...new Set(walkFindings().map((f) => f.writer))]
    .filter((w) => !covered.has(w) && !allowed.has(w))
    .sort();
  assert.deepEqual(uncovered, [],
    `credential writers missing from security/credential-inventory.json (add an entry, or a reasoned allow-list row): ${uncovered.join(' | ')}`);
});

test('every allow-list row carries a reason and still matches a live finding', () => {
  const live = new Set(walkFindings().map((f) => f.writer));
  for (const row of ALLOWED_CREDENTIAL_FALSE_POSITIVES) {
    assert.ok(row.reason && row.reason.trim().length > 10, `allow-list row ${row.writer} needs a reason`);
    assert.ok(live.has(row.writer), `allow-list row ${row.writer} no longer matches a walk finding — delete it`);
  }
});

test('every inventory entry is still live (no stale writers) and has the required fields', () => {
  const live = new Set(walkFindings().map((f) => f.writer));
  const covered = inventoryWriters();
  const stale = [...covered].filter((w) => !live.has(w)).sort();
  assert.deepEqual(stale, [], `security/credential-inventory.json entries with no live credential writer: ${stale.join(' | ')}`);

  for (const entry of INVENTORY_ENTRIES) {
    assert.ok(entry.store && entry.store.trim(), `entry ${entry.writer} needs a store name`);
    assert.ok(entry.writer && entry.writer.includes(':'), `entry ${JSON.stringify(entry)} needs writer "file:function"`);
    assert.ok(entry.path || entry.table, `entry ${entry.writer} needs path or table`);
    assert.ok(['none', 'aes-256-gcm', 'sha256', 'os-keychain'].includes(entry.encryption),
      `entry ${entry.writer} has an unknown encryption class: ${entry.encryption}`);
    assert.ok(entry.mode && String(entry.mode).trim(), `entry ${entry.writer} needs a mode`);
    assert.ok(['re-auth', 'reverse-migration', 'backup', 'regenerate'].includes(entry.recovery),
      `entry ${entry.writer} has an unknown recovery class: ${entry.recovery}`);
    assert.ok(entry.rotation && entry.rotation.trim(), `entry ${entry.writer} needs a rotation story`);
  }
});

// An unencrypted store must say why.
test('every encryption:"none" entry has a non-empty justification', () => {
  const none = INVENTORY_ENTRIES.filter((e) => e.encryption === 'none');
  assert.ok(none.length > 0, 'no encryption:"none" entries — the inventory no longer records the pre-seal truth');
  for (const entry of none) {
    assert.equal(typeof entry.justification, 'string', `entry ${entry.writer} (encryption:none) needs a justification string`);
    assert.ok(entry.justification.trim().length > 20, `entry ${entry.writer} (encryption:none) has an empty/too-short justification`);
  }
});

// The provider-key column is the anchor this census was written against. The seal has landed,
// so the census now pins the SEALED truth: every writer that seals records
// `aes-256-gcm`, and the one deliberate downgrade writer (`bin/provider-keys.js decrypt-in-place`)
// records `none` with the justification that says why.
test('model_providers.api_key_encrypted records the sealed truth (aes-256-gcm seal + reverse migration)', () => {
  const providerKeyEntries = INVENTORY_ENTRIES.filter((e) => String(e.table || '').includes('api_key_encrypted'));
  assert.ok(providerKeyEntries.length >= 5, 'the api_key_encrypted provider-key store is missing from the inventory');
  for (const entry of providerKeyEntries) {
    assert.ok(['aes-256-gcm', 'none'].includes(entry.encryption),
      `${entry.writer}: the seal writes the column — record "aes-256-gcm" (or "none" for the reverse migration)`);
    assert.match(entry.justification, /seal/i, `${entry.writer}: the justification must explain the seal`);
  }
  // The seal and the reverse migration write the same column; memda requires the
  // ONE canonical packages/shared/ copy (a cleanup commit removed the byte-identical memda/shared mirror),
  // so only that copy is censused.
  const writers = new Set(providerKeyEntries.map((e) => e.writer));
  for (const writer of [
    id('shared', 'provider-key-at-rest.js:sealPlaintextProviderKeys'),
    id('shared', 'provider-key-at-rest.js:decryptProviderKeysInPlace'),
  ].filter(appliesHere)) {
    assert.ok(writers.has(writer), `${writer}: the seal / reverse-migration writer is missing from the inventory`);
  }
  // The seal writers encrypt; only the reverse migration writes plaintext.
  for (const entry of providerKeyEntries.filter((e) => /seal/i.test(e.writer))) {
    assert.equal(entry.encryption, 'aes-256-gcm', `${entry.writer}: the seal writer must be recorded as aes-256-gcm`);
  }
});
