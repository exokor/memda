'use strict';
const { test, expect } = require('@playwright/test');
const path = require('path');
const {
  openCTM, createSession, waitForTerminalOutput, collectConsoleErrors, installRenderIsolation,
} = require('../helpers/terminal-helpers');
const MOCK_DIR = path.join(__dirname, '..', 'helpers', 'mock-programs');
installRenderIsolation(test);

test.describe('DPI change handling', () => {
  test('active terminal preserves rendering through a DPR change', async ({ page }) => {
    const errors = collectConsoleErrors(page);
    const marker = '===COLOR_CHART_COMPLETE===';
    await openCTM(page);
    const sid = await createSession(page, 'node', [path.join(MOCK_DIR, 'color-chart.js')]);
    await waitForTerminalOutput(page, marker, { sessionId: sid });
    const read = id => page.evaluate(sessionId => {
      const term = window._ctmState.sessions.get(sessionId)?.term;
      const buffer = term?.buffer?.active;
      const canvas = document.querySelector(`#term-${sessionId} canvas`);
      const screen = document.querySelector(`#term-${sessionId} .xterm-screen`);
      const domRows = document.querySelectorAll(`#term-${sessionId} .xterm-rows > div`);
      const box = (canvas || screen)?.getBoundingClientRect();
      const normalize = text => text.replace(/\u00a0/g, ' ').split('\n').map(line => line.trimEnd()).join('\n').trimEnd();
      const text = Array.from({ length: buffer?.length || 0 }, (_, row) => buffer.getLine(row)?.translateToString(true) || '').join('\n');
      const visibleText = Array.from({ length: term?.rows || 0 }, (_, row) => buffer?.getLine((buffer.viewportY || 0) + row)?.translateToString(true) || '').join('\n');
      return {
        hasTerm: !!term,
        sameTerm: term === window.__dpiOriginalTerm,
        dpr: window.devicePixelRatio,
        renderer: canvas ? 'canvas' : (domRows.length ? 'dom' : 'unknown'),
        domRowCount: domRows.length,
        domText: normalize(Array.from(domRows, row => row.textContent || '').join('\n')),
        visibleText: normalize(visibleText),
        text, cols: term?.cols || 0, rows: term?.rows || 0,
        width: canvas?.width || 0, height: canvas?.height || 0,
        cssWidth: box?.width || 0, cssHeight: box?.height || 0,
      };
    }, id);
    const rendererReady = (value, dpr) => {
      const geometryReady = value.cssWidth > 0 && value.cssHeight > 0 && value.cols > 0 && value.rows > 0;
      const canvasReady = value.renderer === 'canvas' && value.width > 0 && value.height > 0
        && Math.abs(value.width - value.cssWidth * dpr) < 2
        && Math.abs(value.height - value.cssHeight * dpr) < 2;
      const domReady = value.renderer === 'dom' && value.domRowCount >= value.rows
        && value.visibleText.trim().length > 0 && value.domText === value.visibleText;
      return value.dpr === dpr && value.text.includes(marker) && geometryReady && (canvasReady || domReady);
    };
    // The DOM renderer's cell width is a whole number of device pixels, and the grid
    // matches what the fit addon proposes for the pane.
    const cellFit = id => page.evaluate(sessionId => {
      const s = window._ctmState.sessions.get(sessionId);
      const cell = s?.term?._core?._renderService?.dimensions?.css?.cell;
      const proposal = s?.fitAddon?.proposeDimensions?.();
      const device = (cell?.width || 0) * window.devicePixelRatio;
      return {
        dpr: window.devicePixelRatio,
        integral: !!cell && cell.width > 0 && Math.abs(device - Math.round(device)) < 1e-9,
        cols: s?.term?.cols || 0,
        proposedCols: proposal?.cols || 0,
      };
    }, id);
    const cellFitted = async dpr => {
      const v = await cellFit(sid);
      return v.dpr === dpr && v.integral && v.cols > 0 && v.cols === v.proposedCols;
    };
    // Parsing can finish before paint. Compare the rendered rows with the actual
    // viewport; the completion marker can legitimately be in scrollback.
    await expect.poll(async () => rendererReady(await read(sid), 1)).toBe(true);
    await expect.poll(() => cellFitted(1)).toBe(true);
    await page.evaluate(id => { window.__dpiOriginalTerm = window._ctmState.sessions.get(id).term; }, sid);
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });
      await expect.poll(async () => rendererReady(await read(sid), 2)).toBe(true);
      await expect.poll(() => cellFitted(2)).toBe(true);
      const after = await read(sid);
      expect(after.sameTerm).toBe(true);
      expect(after.text).toContain(marker);
      expect(errors.filter(error => /webgl|gl_/i.test(error.text))).toHaveLength(0);
    } finally {
      await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
      await page.evaluate(() => { delete window.__dpiOriginalTerm; }).catch(() => {});
      await cdp.detach().catch(() => {});
    }
  });
});
