// @ts-check
//
// Standalone regression spec (no CTM server, no session): two WebGL xterm terminals with an equal
// config share ONE TextureAtlas via CharAtlasCache. When the atlas merges its pages, or one
// terminal calls clearTextureAtlas(), EVERY renderer sharing it must rebuild its model. With the
// stock 6.0.0 consume-once `_requestClearModel` flag only the first renderer to draw rebuilt, and
// every sibling kept vertex data pointing at pre-merge page indexes / texcoords (wrong glyphs,
// right layout and colours). The vendored bundle carries upstream's per-renderer
// `pageLayoutVersion` fix; this spec fails on a bundle without it.
//
// The check is exact: after the shared atlas changes, a sibling's vertex attributes after a
// NORMAL renderRows must equal its vertex attributes after a full `_clearModel(true)` rebuild.
// Any cell that differs is a stale cell.

const { test, expect } = require('@playwright/test');
const path = require('node:path');
const { installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

const VENDOR = path.join(__dirname, '../../../public');
const XTERM_JS = path.join(VENDOR, 'js/vendor/xterm-6.0.0-ctm.js');
const XTERM_CSS = path.join(VENDOR, 'css/vendor/xterm-6.0.0-ctm.css');
const WEBGL_JS = path.join(VENDOR, 'js/vendor/addon-webgl-0.19.0-ctm.js');

const COLS = 90;
const ROWS = 12;
const MAX_ITERATIONS = 400;
const WARMUP_SCREENS = 40;

/**
 * Runs in the page. Opens terminals A and B, drives them to a state where the shared atlas
 * changed, and returns the stale-cell evidence for B.
 * @param {{ scenario: 'merge' | 'clear', cols: number, rows: number, maxIterations: number, warmupScreens: number }} args
 */
async function runScenario({ scenario, cols, rows, maxIterations, warmupScreens }) {
  // @ts-ignore - globals installed by addScriptTag
  const { Terminal } = window;
  // @ts-ignore
  const { WebglAddon } = window.WebglAddon;
  const write = (term, data) => new Promise((resolve) => term.write(data, resolve));
  const mount = (id) => {
    const el = document.createElement('div');
    el.id = id;
    el.style.cssText = 'width:900px;height:260px;margin:4px;';
    document.body.appendChild(el);
    return el;
  };
  const opts = {
    cols, rows, allowProposedApi: true, fontFamily: 'monospace', fontSize: 14, scrollback: 0,
  };
  const make = async (id) => {
    const term = new Terminal(opts);
    term.open(mount(id));
    term.loadAddon(new WebglAddon());
    await write(term, '');
    return term;
  };
  const rendererOf = (term) => term._core._renderService._renderer.value;
  const A = await make('termA');
  const B = await make('termB');
  const rA = rendererOf(A);
  const rB = rendererOf(B);
  if (!rA || !rA._glyphRenderer || !rA._charAtlas || !rB || !rB._charAtlas) {
    return { unavailable: 'WebGL renderer did not attach (no WebGL2 context in this browser?)' };
  }
  const shared = rA._charAtlas === rB._charAtlas;
  const atlas = rA._charAtlas;

  let merges = 0;
  const origMerge = atlas._mergePages;
  atlas._mergePages = function (...a) { merges++; return origMerge.apply(this, a); };

  const renderAll = (term) => rendererOf(term).renderRows(0, rows - 1);
  const snapshot = (term) => {
    const attrs = rendererOf(term)._glyphRenderer.value._vertices.attributes;
    return Float32Array.from(attrs.subarray(0, 11 * cols * rows));
  };
  const staleCells = (before, after) => {
    const per = 11;
    let stale = 0;
    for (let c = 0; c < cols * rows; c++) {
      for (let k = 0; k < per; k++) {
        if (before[c * per + k] !== after[c * per + k]) { stale++; break; }
      }
    }
    return stale;
  };
  // Normal render snapshot vs full rebuild snapshot for one terminal.
  const compareToRebuild = (term) => {
    renderAll(term);
    const normal = snapshot(term);
    rendererOf(term)._clearModel(true);
    renderAll(term);
    const rebuilt = snapshot(term);
    return staleCells(normal, rebuilt);
  };

  // A fills the shared atlas with unique 24-bit-colour wide glyphs until the pages merge.
  let n = 0;
  const writeUniqueScreen = async () => {
    let s = '\x1b[H';
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < 44; x++, n++) {
        s += `\x1b[38;2;${(n * 37) % 256};${(n * 91 + 17) % 256};${(n * 53 + 101) % 256}m${String.fromCodePoint(0x4E00 + (n % 20900))}`;
      }
      if (y < rows - 1) s += '\r\n';
    }
    await write(A, s + '\x1b[0m');
    renderAll(A);
  };

  for (let i = 0; i < warmupScreens; i++) await writeUniqueScreen();

  // B: ten rows of coloured ASCII, rendered once so its model points into the current pages. B is
  // drawn only after A has warmed the atlas up with WARMUP_SCREENS screens: a merge only invalidates
  // glyphs on pages that are merged away or sit above a deleted page, so B's glyphs must live on a
  // later page than the ones that get merged (B's very first glyphs on page 0 happen to survive).
  let text = '\x1b[H';
  for (let y = 0; y < 10; y++) {
    let line = '';
    for (let x = 0; x < cols; x++) {
      line += `\x1b[38;2;${(x * 7 + y * 31) % 256};${(x * 13 + 90) % 256};${(y * 53 + 40) % 256}m${String.fromCharCode(33 + ((x + y) % 90))}`;
    }
    text += line + '\x1b[0m\r\n';
  }
  await write(B, text);
  renderAll(B);
  merges = 0;

  const result = { shared, scenario, merged: false, iterations: 0, staleCells: -1, cells: cols * rows };
  const versionOf = () => atlas.pageLayoutVersion;
  const startVersion = versionOf();
  const hasVersion = startVersion !== undefined;
  let prevPages = atlas.pages.length;
  for (let i = 0; i < maxIterations; i++) {
    await writeUniqueScreen();
    result.iterations = i + 1;
    const pagesNow = atlas.pages.length;
    const versionChanged = hasVersion && versionOf() !== startVersion;
    if (merges > 0 || pagesNow < prevPages || versionChanged) { result.merged = true; break; }
    prevPages = pagesNow;
  }
  if (!result.merged) return result;

  if (scenario === 'merge') {
    result.staleCells = compareToRebuild(B);
    return result;
  }

  // Case 2: with both terminals rendered, A clears the shared atlas and draws fresh glyphs.
  // Start B from a known-good full rebuild so any staleness below is attributable to the clear
  // alone, not to the earlier merge.
  rendererOf(B)._clearModel(true);
  renderAll(B);
  A.clearTextureAtlas();
  await write(A, '\x1b[2J\x1b[H' + Array.from({ length: rows }, (_, y) => (
    Array.from({ length: cols }, (_, x) => `\x1b[38;2;${(x * 29 + 3) % 256};${(y * 17 + 200) % 256};${(x + y * 5) % 256}m${String.fromCharCode(48 + ((x * 3 + y) % 74))}`).join('')
  )).join('\r\n') + '\x1b[0m');
  renderAll(A);
  result.staleCells = compareToRebuild(B);
  return result;
}

test.describe('shared WebGL texture atlas invalidation', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1000, height: 700 });
    await page.setContent('<!doctype html><html><body style="margin:0;background:#111"></body></html>', { waitUntil: 'load' });
    await page.addStyleTag({ path: XTERM_CSS });
    await page.addScriptTag({ path: XTERM_JS });
    await page.addScriptTag({ path: WEBGL_JS });
  });

  for (const scenario of /** @type {const} */ (['merge', 'clear'])) {
    const title = scenario === 'merge'
      ? 'a page merge triggered by terminal A leaves terminal B with zero stale cells'
      : 'clearTextureAtlas() on terminal A leaves sibling terminal B with zero stale cells';
    test(title, async ({ page }) => {
      const result = await page.evaluate(runScenario, {
        scenario, cols: COLS, rows: ROWS, maxIterations: MAX_ITERATIONS, warmupScreens: WARMUP_SCREENS,
      });
      expect(result.unavailable, `WebGL is required for this spec: ${result.unavailable}`).toBeUndefined();
      expect(result.shared, 'terminals A and B must share one TextureAtlas').toBe(true);
      expect(result.merged, `atlas never merged pages in ${MAX_ITERATIONS} iterations`).toBe(true);
      // eslint-disable-next-line no-console
      console.log(`[webgl-atlas] ${scenario}: iterations=${result.iterations} stale=${result.staleCells}/${result.cells}`);
      expect(result.staleCells, `stale cells in terminal B (${scenario})`).toBe(0);
    });
  }
});
