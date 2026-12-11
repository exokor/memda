'use strict';

// A4 css equivalence proof (used by tools/a4-browser-smoke.js when --css-orig <dir> or
// $A4_CSS_ORIG_DIR is set; docs/contributing/split-files.md, css mode): the split stylesheets must
// cascade exactly like the originals. <dir> holds the ORIGINAL (pre-split) stylesheet files at
// their public keys (`css/app.css`, `m/app.css`, ... e.g. `git show <ref>:<path>`).
//
// For each page (dashboard, /m/) the same throwaway instance is loaded three times:
//   A1, A2  as served (parts linked before the entry, generated <link> lines);
//   B       with every generated part request answered by an empty stylesheet and the entry
//           request answered by the original file -- i.e. the pre-split page.
// Then EVERY element's resolved computed style (all properties, plus a few ::before/::after
// properties) is compared A1 vs B; A1 vs A2 measures run-to-run noise (clock, animation, random
// ids), and only differences beyond that noise fail.

const fs = require('node:fs');
const path = require('node:path');

const PAGES = [
  { name: 'dashboard', path: '/', ctx: { viewport: { width: 1400, height: 900 } } },
  { name: 'mobile', path: '/m/', ctx: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
];

// evaluated in the page: Map-like object element-path -> resolved style string
function dumpStyles() {
  const PSEUDO = ['content', 'display', 'color', 'position', 'width', 'height', 'background-color', 'opacity', 'transform', 'border-top-width'];
  const keyOf = (el) => {
    const parts = [];
    for (let e = el; e && e !== document.documentElement; e = e.parentElement) {
      parts.push(`${e.tagName}${Array.prototype.indexOf.call(e.parentNode.children, e)}`);
    }
    return parts.reverse().join('/');
  };
  const out = {};
  for (const el of document.querySelectorAll('*')) {
    if (el.tagName === 'SCRIPT' || el.tagName === 'STYLE' || el.tagName === 'LINK') continue;
    const cs = getComputedStyle(el);
    const parts = [];
    for (let i = 0; i < cs.length; i += 1) parts.push(`${cs[i]}:${cs.getPropertyValue(cs[i])}`);
    parts.sort(); // custom properties enumerate in an unstable order
    for (const ps of ['::before', '::after']) {
      const p = getComputedStyle(el, ps);
      parts.push(`${ps}{${PSEUDO.map(n => `${n}:${p.getPropertyValue(n)}`).join(';')}}`);
    }
    out[keyOf(el)] = parts.join(';');
  }
  let rules = 0;
  for (const sh of document.styleSheets) { try { rules += sh.cssRules.length; } catch (error) { void error; /* cross-origin sheet */ } }
  return { styles: out, rules };
}

async function load(browser, base, page, { route }) {
  const context = await browser.newContext({ ...page.ctx, serviceWorkers: 'block' });
  const p = await context.newPage();
  const assets = []; // [{ href, key }] generated css <link> lines
  if (route) await p.route('**/*', (r) => route(r, assets));
  const res = await p.goto(`${base}${page.path}`, { waitUntil: 'load', timeout: 60000 });
  const html = res ? await res.text().catch(() => '') : '';
  for (const m of html.matchAll(/href="([^"?]+\.css)[^"]*">\s*<!-- @a4-asset (\S+) -->/g)) assets.push({ href: m[1], key: m[2] });
  await p.waitForTimeout(3000);
  // live data keeps adding DOM for a while: wait until the element count is stable for 3 s
  for (let i = 0, last = -1, same = 0; i < 60 && same < 6; i += 1) {
    const n = await p.evaluate(() => document.querySelectorAll('*').length);
    same = n === last ? same + 1 : 0; last = n;
    await p.waitForTimeout(500);
  }
  await p.addStyleTag({ content: '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}' });
  await p.waitForTimeout(300);
  const dump = await p.evaluate(dumpStyles);
  const shot = await p.screenshot({ fullPage: false });
  await context.close();
  return { dump, shot, assets, html };
}

function diff(a, b) {
  const out = [];
  for (const k of Object.keys(a)) {
    if (!(k in b)) continue;
    if (a[k] !== b[k]) out.push(k);
  }
  return out;
}

async function cssEquivalence(browser, base, origDir, { shots } = {}) {
  const fatal = []; const notes = [];
  for (const page of PAGES) {
    // pass 1: discover the generated css assets of this page (need them to build the B routes)
    const a1 = await load(browser, base, page, {});
    const entries = new Map(); // entry key -> original text
    const partHrefs = new Set(a1.assets.map(a => a.href));
    for (const { key } of a1.assets) {
      if (entries.has(key)) continue;
      const f = path.join(origDir, ...key.split('/'));
      if (!fs.existsSync(f)) { fatal.push(`${page.name}: no original ${key} in ${origDir}`); continue; }
      entries.set(key, fs.readFileSync(f, 'utf8'));
    }
    if (!a1.assets.length) { notes.push(`${page.name}: no generated css <link> lines on the page (nothing split here)`); continue; }
    const route = (r) => {
      const u = new URL(r.request().url());
      if (partHrefs.has(u.pathname)) return r.fulfill({ status: 200, contentType: 'text/css', body: '' });
      const hit = entries.get(u.pathname.slice(1));
      if (hit !== undefined && r.request().resourceType() === 'stylesheet') return r.fulfill({ status: 200, contentType: 'text/css', body: hit });
      return r.continue();
    };
    const a2 = await load(browser, base, page, {});
    const b = await load(browser, base, page, { route });
    const noise = new Set(diff(a1.dump.styles, a2.dump.styles));
    const real = diff(a1.dump.styles, b.dump.styles).filter(k => !noise.has(k));
    const n = Object.keys(a1.dump.styles).length;
    const onlyA = Object.keys(a1.dump.styles).filter(k => !(k in b.dump.styles)).length;
    const onlyB = Object.keys(b.dump.styles).filter(k => !(k in a1.dump.styles)).length;
    const shotEq = a1.shot.equals(b.shot);
    if (noise.size && process.env.A4_CSS_DEBUG) {
      for (const k of [...noise].slice(0, 3)) {
        const x = a1.dump.styles[k].split(';'); const y = a2.dump.styles[k].split(';');
        process.stdout.write(`  noise ${k}: ${x.map((v, i) => (v !== y[i] ? `${v} <> ${y[i]}` : null)).filter(Boolean).slice(0, 4).join(' | ')}\n`);
      }
    }
    if (shots) { fs.writeFileSync(path.join(shots, `css-${page.name}-split.png`), a1.shot); fs.writeFileSync(path.join(shots, `css-${page.name}-original.png`), b.shot); }
    process.stdout.write(`[a4-css] ${page.name}: ${n} elements compared (all computed properties + ::before/::after), ${a1.assets.length} generated link(s) for ${entries.size} stylesheet(s) [${[...entries.keys()].join(', ')}]; `
      + `rule count split=${a1.dump.rules} original=${b.dump.rules}; run-to-run noise ${noise.size} element(s); `
      + `differences split-vs-original beyond noise: ${real.length}; elements only in one load: ${onlyA}/${onlyB}; screenshots ${shotEq ? 'pixel-identical' : 'differ'}\n`);
    if (real.length) {
      fatal.push(`${page.name}: ${real.length} element(s) compute differently split vs original`);
      for (const k of real.slice(0, 5)) {
        const x = a1.dump.styles[k].split(';'); const y = b.dump.styles[k].split(';');
        const d = x.map((v, i) => (v !== y[i] ? `${v} (split) vs ${y[i]} (original)` : null)).filter(Boolean).slice(0, 4);
        fatal.push(`  ${k}: ${d.join(' | ')}`);
      }
    }
    if (!shotEq && !real.length) notes.push(`${page.name}: screenshots differ although every computed style matches (live data / clock)`);
  }
  return { fatal, notes };
}

module.exports = { cssEquivalence };
