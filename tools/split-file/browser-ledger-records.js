'use strict';

// Which lint/split-manifests/*.json rows are REAL owner-linked metadata records (not entry manifests),
// for tools/split-ledger-lint.js. A row is a record only because a unique canonical owner claims it and
// the owner's catalog proof (raw plan sha256, owner/record path linkage, record version/owner/source/
// plan identity) passes -- never because of its filename suffix. Every accepted browser v2 record is
// then read back through the canonical reader (tools/logical-browser-source.js), which re-checks the
// plan bytes, member list, record envelope and statement provenance against the files of record.
//
const { metadataCatalog } = require('./relocate-test-family');
const { readBrowserLogicalSource } = require('../logical-browser-source');

// The canonical envelope re-read for a browser v2 owner's record. Returns '' or the refusal text.
function browserEnvelopeProblem(owner, read) {
  const manifest = owner.value;
  if (manifest.version !== 2 || manifest.kind !== 'browser-iife') return 'unsupported browser metadata record owner';
  try {
    readBrowserLogicalSource(manifest.entry, { manifest, read });
    return '';
  } catch (error) {
    return `canonical logical read refused: ${error.message}`;
  }
}

// names: the sorted lint/split-manifests/*.json rels; read: rel -> string|null.
// Returns { records: Map<recordRel, ownerManifestRel>, errors: string[] }.
function browserLedgerRecords(names, read) {
  const inventory = names.map((file) => {
    const text = read(file);
    return typeof text === 'string' ? { file, text } : { file, error: `unreadable metadata: ${file}` };
  });
  const readText = (file) => {
    const text = read(file);
    if (typeof text !== 'string') throw new Error(`missing metadata input: ${file}`);
    return text;
  };
  const result = metadataCatalog(inventory, readText);
  const errors = [...result.errors];
  const records = new Map();
  for (const [file, owner] of result.records) {
    const problem = browserEnvelopeProblem(owner, read);
    if (problem) {
      errors.push(`${file}: ${problem}`);
      continue;
    }
    records.set(file, owner.file);
  }
  return { records, errors: [...new Set(errors)] };
}

module.exports = { browserLedgerRecords, browserEnvelopeProblem };
