'use strict';

// Adapter-routing gate for conversation history ingestion.
//
// `lib/conversation-source-registry.js`'s PROVIDER_ADAPTERS is the single source
// of truth for which adapterKind each provider's history ingest uses:
//   claude: compound-log · codex: append-log · memda: structured-projection ·
//   claude-desktop: snapshot · cursor/opencode: database-snapshot
//
// Five call sites used to independently derive adapterKind with a two-way
// ternary that only special-cased 'claude' and defaulted everything else to
// 'append-log' — correct for codex, wrong for every other non-claude provider:
//   lib/transcript-store.js:1653, :1878 (propagated to :2165, :2796 via the
//   `adapterKind` variable computed at :1878), and
//   lib/migrations/v14-conversation-source-kernel.js:60-63 (`_adapter()`).
//
// Replaced all five with the single arbiter
// `providerAdapterKind()` exported from conversation-source-registry.js. This
// test now evaluates THAT function (not a copy of the old ternary) against
// every provider in PROVIDER_ADAPTERS through the real historySourceSupport()
// gate, per site, so a future divergent site (one that starts deriving
// adapterKind differently, e.g. a fresh hardcoded ternary) fails independently
// of the others.
//

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { historySourceSupport, providerAdapterKind } = require('../lib/conversation-source-registry');

const TRANSCRIPT_STORE_PATH = path.join(__dirname, '..', 'lib', 'transcript-store.js');
const V14_KERNEL_PATH = path.join(__dirname, '..', 'lib', 'migrations', 'v14-conversation-source-kernel.js');

// All five sites now call the single arbiter. Kept as separate named
// functions — rather than one shared reference — so that if a future edit
// makes one site diverge (e.g. reintroduces a local ternary), updating only
// that function (and its source-guard string below) is what's required, and
// every other site's assertions keep testing the untouched call.
const deriveAdapterKindAt1653 = (provider) => providerAdapterKind(provider);
const deriveAdapterKindAt1878 = (provider) => providerAdapterKind(provider);
const deriveAdapterKindAt2165 = deriveAdapterKindAt1878; // propagated: :2165 reuses the `adapterKind` var set at :1878
const deriveAdapterKindAt2796 = deriveAdapterKindAt1878; // propagated: :2796 reuses the `adapterKind` var set at :1878
const deriveAdapterKindAtV14 = (provider) => providerAdapterKind(provider); // v14 `_enrollBatch` (formerly `_adapter()`)

const SITES = [
  { id: 'transcript-store.js:1653', derive: deriveAdapterKindAt1653, sourcePath: TRANSCRIPT_STORE_PATH, sourceGuard: /const requestedAdapterKindV2 = providerAdapterKind\(provider\);/ },
  { id: 'transcript-store.js:1878', derive: deriveAdapterKindAt1878, sourcePath: TRANSCRIPT_STORE_PATH, sourceGuard: /const adapterKind = providerAdapterKind\(provider\);/ },
  { id: 'transcript-store.js:2165', derive: deriveAdapterKindAt2165, sourcePath: TRANSCRIPT_STORE_PATH, sourceGuard: /adapterKind,/ },
  { id: 'transcript-store.js:2796', derive: deriveAdapterKindAt2796, sourcePath: TRANSCRIPT_STORE_PATH, sourceGuard: /adapterKind,/ },
  { id: 'v14-conversation-source-kernel.js:60-63', derive: deriveAdapterKindAtV14, sourcePath: V14_KERNEL_PATH, sourceGuard: /const adapterKind = providerAdapterKind\(provider\);/ },
];

// lib/conversation-source-registry.js's PROVIDER_ADAPTERS keys, as of this
// writing. Not exported for direct iteration, so this list is a deliberate,
// visible copy — the source guard below (parsing PROVIDER_ADAPTERS out of the
// module source) keeps it honest if a provider is ever added or removed.
const PROVIDERS = ['claude', 'codex', 'memda', 'claude-desktop', 'cursor', 'opencode', 'dsh'];

// Known-defect ledger: EMPTY as of this change. The old
// shared two-way ternary was correct only for 'claude' (explicit) and 'codex'
// (the 'append-log' default happened to match codex's real adapter); every
// OTHER provider's real adapter ('structured-projection' for memda, 'snapshot'
// for claude-desktop, 'database-snapshot' for cursor/opencode) was not
// 'append-log', so historySourceSupport rejected it at all five sites — not
// just memda, which was the background defect's headline symptom (memda jsonl
// ingest throwing CTM_HISTORY_SOURCE_UNSUPPORTED) but not its full blast
// radius. The registry replaced every site with the single `providerAdapterKind`
// arbiter, so every (site, provider) pair now resolves to a supported
// adapter — every site now resolves through the single arbiter.
const KNOWN_DEFECT_PROVIDERS = [];
const KNOWN_DEFECTS = new Set(
  SITES.flatMap((site) => KNOWN_DEFECT_PROVIDERS.map((provider) => `${site.id}:${provider}`)),
);

// The split leaves lib/transcript-store.js a thin loader, so the four transcript-store guards
// are asserted against the reconstructed pre-split program through the canonical source reader
// (the same reader the PROVIDER_ADAPTERS guard below uses). The v14 migration kernel is not split
// and keeps its plain physical read.
function readGuardSource(sourcePath) {
  return sourcePath === TRANSCRIPT_STORE_PATH
    ? require('./helpers/source-slice').readLogicalSource(sourcePath)
    : fs.readFileSync(sourcePath, 'utf8');
}

test('each adapter-routing site still contains the ternary this test evaluates (source guard)', () => {
  const sourceBySites = new Map();
  for (const site of SITES) {
    if (!sourceBySites.has(site.sourcePath)) sourceBySites.set(site.sourcePath, readGuardSource(site.sourcePath));
    const source = sourceBySites.get(site.sourcePath);
    assert.match(source, site.sourceGuard, `${site.id}: source no longer matches the ternary this test was written against — update deriveAdapterKindAt* and KNOWN_DEFECTS`);
  }
});

test('PROVIDERS mirrors the live PROVIDER_ADAPTERS keys (source guard)', () => {
  const registrySource = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'conversation-source-registry.js')));
  const block = registrySource.match(/const PROVIDER_ADAPTERS = Object\.freeze\(\{([\s\S]*?)\}\);/);
  assert.ok(block, 'could not locate PROVIDER_ADAPTERS in conversation-source-registry.js — update this test');
  const liveProviders = [...block[1].matchAll(/^\s*'?([A-Za-z][A-Za-z-]*)'?:/gm)].map((m) => m[1]);
  assert.deepEqual(
    [...liveProviders].sort(),
    [...PROVIDERS].sort(),
    'PROVIDERS in this test drifted from PROVIDER_ADAPTERS — update the PROVIDERS list above',
  );
});

test('adapter-routing ternary: every site vs. every provider in PROVIDER_ADAPTERS', () => {
  const unexpectedFailures = [];
  const unexpectedPasses = [];
  const seenDefects = new Set();

  for (const site of SITES) {
    for (const provider of PROVIDERS) {
      const adapterKind = site.derive(provider);
      const support = historySourceSupport(provider, adapterKind);
      const key = `${site.id}:${provider}`;
      const isLedgered = KNOWN_DEFECTS.has(key);
      if (isLedgered) {
        seenDefects.add(key);
        if (support.supported) unexpectedPasses.push({ key, adapterKind });
      } else if (!support.supported) {
        unexpectedFailures.push({ key, adapterKind, status: support.status });
      }
    }
  }

  assert.deepEqual(
    unexpectedFailures,
    [],
    `non-ledgered (site, provider) pair(s) are unsupported: ${JSON.stringify(unexpectedFailures, null, 2)}`,
  );
  assert.deepEqual(
    unexpectedPasses,
    [],
    `ledgered defect(s) now resolve to a supported adapter — remove from KNOWN_DEFECTS: ${JSON.stringify(unexpectedPasses, null, 2)}`,
  );
  assert.deepEqual(
    [...seenDefects].sort(),
    [...KNOWN_DEFECTS].sort(),
    'every KNOWN_DEFECTS entry must correspond to an evaluated (site, provider) pair, and vice versa',
  );
});
