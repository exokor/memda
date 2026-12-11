'use strict';

// Browser-v2 provenance only. Shared full-module scanners classify sites; the shared
// registry writer alone interprets policies and retires keys after this bijection.
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { sha256, safePath } = require('./browser-common');
const { analyze } = require('./analyze');
const { buildBrowserCode, parse } = require('./browser-provenance');
const { entryText } = require('./browser-delivery');
const { readBrowserLogicalSource } = require('../logical-browser-source');
const { occurrences, regularPhysicalPath } = require('./ownership-relocation');
const { lineStartsOf, lineOfOffset } = require('./rewrite-ops');
const refuse = detail => { throw new Error(`L-9 browser ownership: ${detail}`); };
const need = (condition, detail) => { if (!condition) refuse(detail); };

function physicalReader(root) {
  need(path.isAbsolute(root) && fs.lstatSync(root).isDirectory()
    && !fs.lstatSync(root).isSymbolicLink(), 'explicit regular physical repository root required');
  return file => {
    safePath(file);
    const full = regularPhysicalPath(root, file);
    need(!(fs.lstatSync(full).mode & 0o111), `executable browser artifact ${file}`);
    const bytes = fs.readFileSync(full), text = bytes.toString('utf8');
    need(Buffer.from(text).equals(bytes), `invalid UTF-8 ${file}`);
    return text;
  };
}

function authenticatedFamily(context) {
  const { plan, manifest, originalSource: source, entry } = context;
  need(plan?.version === 2 && plan.kind === 'browser-iife' && plan.entry === entry
    && manifest?.version === 2 && manifest.kind === 'browser-iife' && manifest.entry === entry,
  'typed owner identity differs');
  need(sha256(source) === plan.sourceSha256, 'original source is not bound to the plan');
  need(context.layoutDir === plan.layout.dir && path.isAbsolute(context.root), 'source/layout roots differ');
  const read = physicalReader(context.writeRoot);
  const planPath = `lint/split-plans/${entry.replaceAll('/', '-').replace(/\.[^.]*$/, '')}.json`;
  const raw = read(planPath);
  need(sha256(raw) === manifest.planSha256 && isDeepStrictEqual(JSON.parse(raw), plan), 'stale actual plan');
  const model = analyze(source, { entry, kind: 'browser-iife' });
  const built = buildBrowserCode({ source, model, plan, planPath, planSha256: sha256(raw) });
  const expected = new Map([[entry, entryText(plan, built.browserFiles)], ...built.files]);
  need(isDeepStrictEqual(context.files, [...expected.keys()])
    && isDeepStrictEqual(manifest.files, [...expected.keys()])
    && isDeepStrictEqual(manifest.browserFiles, built.browserFiles), 'incomplete or duplicated physical family');
  const actual = new Map();
  for (const [file, text] of expected) {
    need(read(file) === text, `edited canonical physical bytes ${file}`);
    actual.set(file, text);
  }
  const record = JSON.parse(read(manifest.logical.recordPath));
  need(isDeepStrictEqual(record, built.logicalRecord), 'stale or forged canonical statement origins');
  need(readBrowserLogicalSource(entry, { manifest, read }) === source, 'logical source does not reconstruct original');
  // parts/init are exclusive owned namespaces. Ordinary siblings (e.g. views) are not owned.
  const checkDirectory = dir => {
    const full = regularPhysicalPath(context.writeRoot, dir, true);
    for (const item of fs.readdirSync(full, { withFileTypes: true })) {
      const file = `${dir}/${item.name}`;
      need(!item.isSymbolicLink(), `symlink in owned namespace ${file}`);
      if (item.isDirectory()) checkDirectory(file);
      else need(item.isFile() && expected.has(file), `unexpected owned member ${file}`);
    }
  };
  for (const dir of new Set(built.browserFiles.filter(file => file !== built.coreRel).map(file => path.posix.dirname(file)))) {
    checkDirectory(dir);
  }
  return { model, built, actual };
}

function siteOwner(site, intervals, file) {
  const matches = intervals.filter(row => row.from <= site.line && site.endLine <= row.to);
  need(matches.length === 1, `ambiguous or missing authored statement ${file}:${site.line}`);
  return matches[0].id;
}

function physicalIntervals(text, records) {
  const starts = lineStartsOf(text);
  return records.map(record => {
    const begin = `/* @split-statement ${record.id} */`, end = `/* @split-end ${record.id} */`;
    const start = text.indexOf(begin), finish = text.indexOf(end);
    need(start >= 0 && finish >= start + begin.length && text.indexOf(begin, start + 1) < 0
      && text.indexOf(end, finish + 1) < 0, `ambiguous statement frame ${record.id}`);
    return { id: record.id, from: lineOfOffset(starts, start + begin.length, text.length),
      to: lineOfOffset(starts, finish, text.length) };
  });
}

function groups(sites) {
  const result = new Map();
  for (const site of sites) {
    const key = `${site.surface.kind}\0${site.label}`, rows = result.get(key) || [];
    rows.push(site);
    result.set(key, rows);
  }
  return result;
}

function pairOccurrences(original, physical) {
  const pairs = new Map();
  let beforeCount = 0, afterCount = 0, matched = 0;
  for (const id of new Set([...original.keys(), ...physical.keys()])) {
    const before = groups(original.get(id) || []), after = groups(physical.get(id) || []);
    need(before.size === after.size, `occurrence kinds changed in ${id}`);
    for (const [key, rows] of before) {
      const moved = after.get(key);
      need(moved?.length === rows.length, `occurrence multiplicity changed in ${id}`);
      rows.forEach((row, index) => {
        const target = moved[index].surface, prior = pairs.get(target.fingerprint);
        need(!prior || prior.fingerprint === row.surface.fingerprint, `ambiguous prior policy ${target.locator}`);
        pairs.set(target.fingerprint, row.surface);
        matched += 1;
      });
    }
    beforeCount += (original.get(id) || []).length;
    afterCount += (physical.get(id) || []).length;
  }
  need(matched === beforeCount && matched === afterCount, 'nonbijective full-module occurrence coverage');
  return pairs;
}

function browserOwnershipOrigins(context, stabilization, originals, discovered) {
  const { model, built, actual } = authenticatedFamily(context);
  const { originalSource: source, entry } = context;
  const scanned = stabilization.scanSourceFile(source, entry, { repoRoot: context.root });
  need(isDeepStrictEqual(scanned, originals), 'incomplete original full-module classification');
  const offset = source.slice(0, model.block.contentStart).split('\n').length - 1;
  const nodes = new Map(parse(model.body).body.map(node => [node.end, node]));
  const originalIntervals = built.logicalRecord.statements.map(record => {
    const statement = model.statements.find(row => row.index === record.index), node = nodes.get(statement?.end);
    need(node, `missing original statement ${record.id}`);
    return { id: record.id, from: node.loc.start.line + offset, to: node.loc.end.line + offset };
  });
  const original = new Map(), physical = new Map(), targets = new Map();
  const append = (map, id, site) => { const rows = map.get(id) || []; rows.push(site); map.set(id, rows); };
  for (const site of occurrences(source, entry, context.root, originals, parse(source), stabilization)) {
    append(original, siteOwner(site, originalIntervals, entry), site);
  }
  for (const [file, text] of actual) {
    const surfaces = stabilization.scanSourceFile(text, file, { repoRoot: context.writeRoot });
    for (const row of surfaces) targets.set(`${file}\0${row.fingerprint}`, row);
    const intervals = physicalIntervals(text, built.logicalRecord.statements.filter(record => record.file === file));
    for (const site of occurrences(text, file, context.writeRoot, surfaces, parse(text), stabilization)) {
      append(physical, siteOwner(site, intervals, file), site);
    }
  }
  const claimed = new Map();
  for (const row of discovered) {
    const exclusive = [`${context.layoutDir}/parts/`, `${context.layoutDir}/init/`];
    if (!actual.has(row.source) && !exclusive.some(prefix => row.source.startsWith(prefix))) continue;
    const key = `${row.source}\0${row.fingerprint}`, proven = targets.get(key);
    need(proven && proven.kind === row.kind && proven.locator === row.locator && !claimed.has(key),
      `unproved or duplicate physical surface ${row.locator}`);
    claimed.set(key, row);
  }
  need(claimed.size === targets.size, 'incomplete actual full-module classification');
  return pairOccurrences(original, physical);
}

module.exports = { browserOwnershipOrigins };
