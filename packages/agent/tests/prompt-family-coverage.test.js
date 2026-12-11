'use strict';

// Enforcement: every provider in the shipped provider catalog
// (llm/*.plugin.json manifests, each declaring an `id` and a `defaultModel`
// — the same manifests llm/registry.js loads to build the live provider
// registry) must resolve, via coding/prompt-bundle.js#providerPromptFamily,
// to EITHER no family (unmapped provider, accepted) OR a family whose
// prompts/coding/<family>.txt file actually exists on disk. This fails if a
// new family branch is added to providerPromptFamily without shipping its
// .txt (or a typo in the returned family name), and it fails for the
// anthropic branch specifically if anthropic.txt is ever deleted or
// unshipped — the exact class of defect this guards against (Claude, the
// default/most-used family, silently got no adaptation file).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { providerPromptFamily } = require('../coding/prompt-bundle');

const LLM_DIR = path.join(__dirname, '..', 'llm');
const PROMPT_DIR = path.join(__dirname, '..', 'prompts', 'coding');

function loadShippedProviderCatalog() {
  return fs.readdirSync(LLM_DIR)
    .filter((name) => name.endsWith('.plugin.json'))
    .map((name) => {
      const manifest = JSON.parse(fs.readFileSync(path.join(LLM_DIR, name), 'utf8'));
      return { id: manifest.id, defaultModel: manifest.defaultModel, source: name };
    })
    .filter((entry) => entry.id && entry.defaultModel);
}

test('shipped provider catalog is non-empty (sanity check on the manifest scan itself)', () => {
  const catalog = loadShippedProviderCatalog();
  assert.ok(catalog.length > 0, 'expected at least one llm/*.plugin.json manifest');
});

test('every provider in the shipped catalog resolves to a family file that exists on disk, or to no family', () => {
  const catalog = loadShippedProviderCatalog();
  const failures = [];
  for (const { id, defaultModel, source } of catalog) {
    const family = providerPromptFamily({ provider: id, model: defaultModel });
    if (!family) continue; // no adaptation for this provider — not this defect's scope
    const filePath = path.join(PROMPT_DIR, `${family}.txt`);
    if (!fs.existsSync(filePath)) {
      failures.push(`${source} (provider=${id}, model=${defaultModel}) -> family '${family}' but prompts/coding/${family}.txt is missing`);
    }
  }
  assert.deepEqual(failures, []);
});

test('the anthropic provider (Claude, the default/most-used family) resolves to an existing family file', () => {
  const catalog = loadShippedProviderCatalog();
  const anthropic = catalog.find((entry) => entry.id === 'anthropic');
  assert.ok(anthropic, 'expected an anthropic provider manifest in llm/*.plugin.json');
  const family = providerPromptFamily({ provider: anthropic.id, model: anthropic.defaultModel });
  assert.equal(family, 'anthropic');
  assert.ok(
    fs.existsSync(path.join(PROMPT_DIR, `${family}.txt`)),
    `prompts/coding/${family}.txt must exist for the default model of the anthropic provider`
  );
});

test('provider-neutral base prompt owns the structural final-answer contract', () => {
  const base = fs.readFileSync(path.join(PROMPT_DIR, 'base.txt'), 'utf8');
  assert.match(base, /A tool result never ends the turn/i);
  assert.match(base, /After the last tool call.*final answer/is);
  assert.match(base, /Never claim an external action succeeded.*blocked.*denied.*unverified/is);
});
