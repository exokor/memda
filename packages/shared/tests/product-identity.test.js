'use strict';

// packages/shared/product-identity.js
// is the one oss-bound owner of the product's domain. These tests pin the constants' shape and the
// product-site links in content files that cannot require a module (package.json, README, docs site).
// The value the oss export produces from them is pinned in the export rename test (the rename lives there).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const identity = require('../product-identity');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

test('product identity: the site URL and the relay base domain derive from the one product domain', () => {
  assert.ok(Object.isFrozen(identity));
  assert.match(identity.PRODUCT_DOMAIN, /^[a-z0-9-]+(\.[a-z0-9-]+)+$/);
  assert.equal(identity.PRODUCT_SITE_URL, `https://${identity.PRODUCT_DOMAIN}`);
  assert.equal(identity.RELAY_BASE_DOMAIN, `r.${identity.PRODUCT_DOMAIN}`);
});

// The installer package the oss export ships is packages/installer/ (rule thin-installer; packages/installer/ in
// the destination, where the export's path pass rewrites these literals). packages/installer/ is routed
// personal (rule create-memda-not-exported), so its files exist in tools only: they are checked where
// they exist and never required (the destination's shared tests failed with ENOENT on
// create-<brand>/package.json). Each path is spelled as SEGMENTS so the export's path pass maps the
// directory itself (its rule for a literal segment run) rather than one whole token the destination's
// lint then reads as a layout spelling. That pass maps both spellings onto the shipped installer
// package, so `toolsOnly()` below checks a tools-only path only when it resolves to a file of its own
// (the destination failed the same-file re-check).
const SHIPPED_PACKAGE = path.join('packages', 'installer', 'package.json');
const SHIPPED_README = path.join('packages', 'installer', 'README.md');
const TOOLS_ONLY_PACKAGE = path.join('packages', 'installer', 'package.json');
const TOOLS_ONLY_README = path.join('packages', 'installer', 'README.md');
const resolve = (rel) => path.resolve(REPO_ROOT, rel);
const exists = (rel) => fs.existsSync(resolve(rel));
// A tools-only path is checked only where it names a file of its own: the destination's path pass maps
// the tools-only literal onto the shipped installer package, so both spellings can resolve to the one
// file the shipped checks already read, and re-checking it under the tools-only rule (whose content it
// does not carry) is a false failure. The list comes from what the tree carries.
const toolsOnly = (rel, shipped) => exists(rel) && resolve(rel) !== resolve(shipped);

test('product identity: content files that cannot require it link the same product site', () => {
  const { PRODUCT_SITE_URL, PRODUCT_DOMAIN } = identity;
  // The shipped installer package names no other site: a homepage, when it declares one, is the product site.
  const shipped = JSON.parse(read(SHIPPED_PACKAGE));
  if (shipped.homepage !== undefined) assert.equal(shipped.homepage, PRODUCT_SITE_URL, `${SHIPPED_PACKAGE} homepage`);
  if (toolsOnly(TOOLS_ONLY_PACKAGE, SHIPPED_PACKAGE)) assert.equal(JSON.parse(read(TOOLS_ONLY_PACKAGE)).homepage, PRODUCT_SITE_URL);
  assert.match(read('docs/site/astro.config.mjs'), new RegExp(`site: '${PRODUCT_SITE_URL.replace(/\./g, '\\.')}'`));
  // Every product-domain link in these files is a link into the product site, never a sibling host.
  const domain = PRODUCT_DOMAIN.replace(/\./g, '\\.');
  const linksIn = (rel) => read(rel).match(new RegExp(`https?://[a-z0-9.-]*${domain}(?![a-z0-9-])`, 'gi')) || [];
  const mustLink = ['docs/site/src/content/docs/index.mdx'];
  if (toolsOnly(TOOLS_ONLY_README, SHIPPED_README)) mustLink.unshift(TOOLS_ONLY_README);
  for (const rel of mustLink) {
    const links = linksIn(rel);
    assert.ok(links.length > 0, `${rel} links the product site`);
    for (const link of links) assert.equal(link, PRODUCT_SITE_URL, `${rel}: ${link}`);
  }
  // The shipped installer README need not link the site, but any product-domain link in it is the site.
  for (const link of linksIn(SHIPPED_README)) assert.equal(link, PRODUCT_SITE_URL, `${SHIPPED_README}: ${link}`);
});
