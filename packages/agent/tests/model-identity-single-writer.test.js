'use strict';

// model_identity/model_identity_map/
// model_identity_corrections/model_identity_route_pref are written ONLY by
// packages/agent/llm/model-identity.js (through packages/agent/brain/model-identity-store.js)
// and, for the DDL, packages/agent/brain/migrations.js (and its required
// model-identity-migration.js). A second writer -- or a client file
// containing a model-id regex of its own -- fails this test by name.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const MEMDA_ROOT = path.join(__dirname, '..');

const WRITE_TABLES = ['model_identity', 'model_identity_map', 'model_identity_corrections', 'model_identity_route_pref', 'model_route_group_members'];
const WRITE_VERB_SOURCE = 'INSERT\\s+(OR\\s+\\w+\\s+)?INTO|UPDATE|DELETE\\s+FROM|ALTER\\s+TABLE';
const WRITE_VERBS = new RegExp(`\\b(${WRITE_VERB_SOURCE})\\b`, 'i');

const ALLOWED_WRITERS = new Set([
  'packages/agent/brain/model-identity-store.js',
  'packages/agent/brain/model-identity-migration.js',
]);
// model_route_group_members is written by the route-group generator (llm/route-groups.js,
// the sanctioned writer since migration 74) as well as the migration's re-key.
const EXTRA_WRITERS = { model_route_group_members: new Set(['packages/agent/llm/route-groups.js']) };

const EXCLUDE_DIRS = new Set(['node_modules', 'tests', 'tests-integration', 'tests-e2e', '.git']);

function walk(dir, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (EXCLUDE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, files);
    else if (entry.isFile() && entry.name.endsWith('.js')) files.push(full);
  }
  return files;
}

// Returns "<rel path> writes <table>" for every non-sanctioned file under `root`.
function findWriteOffenders(root, repoRoot = REPO_ROOT) {
  const offenders = [];
  for (const file of walk(root)) {
    const rel = path.relative(repoRoot, file).replace(/\\/g, '/');
    if (ALLOWED_WRITERS.has(rel)) continue;
    const text = fs.readFileSync(file, 'utf8');
    for (const table of WRITE_TABLES) {
      if ((EXTRA_WRITERS[table] || new Set()).has(rel)) continue;
      // A write verb followed (within ~10 chars) by the table name.
      const re = new RegExp(`(${WRITE_VERB_SOURCE})[^;]{0,10}${table}\\b`, 'i');
      if (re.test(text)) offenders.push(`${rel} writes ${table}`);
    }
  }
  return offenders;
}

test('only model-identity-store.js/model-identity-migration.js write model_identity* (route-groups.js also writes the members table)', () => {
  const offenders = findWriteOffenders(MEMDA_ROOT);
  assert.deepEqual(offenders, [], `unexpected model_identity* writer(s):\n${offenders.join('\n')}`);
});

test('the scanner reports a planted INSERT OR REPLACE / INSERT OR IGNORE outside the store', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-single-writer-'));
  try {
    fs.writeFileSync(path.join(tmp, 'rogue.js'), "db.prepare('INSERT OR REPLACE INTO model_identity_map (registry_id) VALUES (?)');\n");
    fs.writeFileSync(path.join(tmp, 'rogue2.js'), "db.prepare('INSERT OR IGNORE INTO model_route_group_members (model_id) VALUES (?)');\n");
    assert.deepEqual(
      findWriteOffenders(tmp, tmp).sort(),
      ['rogue.js writes model_identity_map', 'rogue2.js writes model_route_group_members'],
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('migrations.js only creates model_identity* tables, never a bare write verb against them', () => {
  const migrationsPath = path.join(MEMDA_ROOT, 'brain', 'migrations.js');
  const text = fs.readFileSync(migrationsPath, 'utf8');
  assert.ok(!WRITE_VERBS.test(text.match(/model_identity[a-z_]*/gi)?.join(' ') || ''), 'sanity: table names alone should not match a write verb regex');
  for (const table of WRITE_TABLES) {
    const insertRe = new RegExp(`INSERT\\s+INTO\\s+${table}\\b`, 'i');
    assert.ok(!insertRe.test(text), `migrations.js must not INSERT into ${table} directly (route through model-identity.js)`);
  }
});

// The CTM client (packages/ctm/public/js)
// is the surface that actually shipped the three deleted normalisers
// (models-providers.js's prefix-candidate canonicaliser, memda-session.js's
// route-model-identity/provider-inference pair) -- memda's OWN public/
// (its admin UI) never had them, which is why the original version of this
// test (scoping only to MEMDA_ROOT/public) passed even with every
// normaliser still in place. It now scans BOTH: memda's own public/ (in
// case it ever grows one) and the CTM client tree, and it fails on either
// (a) a literal vendor-id-shaped substring in source (a hard-coded example
// id, or a regex fragment built directly against one, e.g. `glm-5`,
// `claude-sonnet-4`, a Fireworks `accounts/<x>/models/` path), or (b) the
// exact identifier of a deleted normaliser reappearing (regression guard --
// matched only as a whole word, never inside a comment's prose describing
// the history, so this stays tighten-once rather than flapping on the
// changelog note above).
// Literal source fragments -- not a substring any legitimate display-label
// text would ever contain -- lifted verbatim from the actual regex bodies
// of the deleted normalisers (accounts/[^/]+/models/ already covers Fireworks-shaped ids;
// the rest are the anthropic/zai family-forcing rewrites). A plain UI
// string like "claude-sonnet-5" or "GLM 5.2" never matches any of these --
// only a hand-rolled parsing regex over an id would.
const CLIENT_MODEL_ID_SUSPECTS = [
  /accounts\/[^/]+\/models\//i,
  /claude-\(\\d\+\)\\\.\(\\d\+\)/,
  /claude-\(haiku\|sonnet\|opus\)-\(\\d\+\)-\(\\d\+\)/,
  /id\.indexOf\('glm-'\)/,
  /glm-\\d\+\)p\(\\d\+/,
];
const DELETED_NORMALISER_NAMES = [
  '_modelsProviderPrefixCandidates',
  '_modelsCanonicalProviderModelId',
  'normalizeRouteModelIdentity',
  'inferMemdaProviderType',
];

function findClientModelIdRegexOffenders(dir) {
  if (!fs.existsSync(dir)) return [];
  const offenders = [];
  for (const file of walk(dir)) {
    const text = fs.readFileSync(file, 'utf8');
    if (CLIENT_MODEL_ID_SUSPECTS.some((re) => re.test(text))) {
      offenders.push(`${path.relative(REPO_ROOT, file)} (hand-rolled model-id regex fragment)`);
      continue;
    }
    for (const name of DELETED_NORMALISER_NAMES) {
      if (new RegExp(`\\b${name}\\b`).test(text)) {
        offenders.push(`${path.relative(REPO_ROOT, file)} (reintroduces ${name})`);
        break;
      }
    }
  }
  return offenders;
}

test('no client-side (public/js) file contains a model-id parsing regex of its own', () => {
  const offenders = [
    ...findClientModelIdRegexOffenders(path.join(MEMDA_ROOT, 'public')),
    ...findClientModelIdRegexOffenders(path.join(REPO_ROOT, 'packages', 'ctm', 'public', 'js')),
  ];
  assert.deepEqual(offenders, [], `client file(s) appear to hand-roll model-id parsing: ${offenders.join(', ')}`);
});
