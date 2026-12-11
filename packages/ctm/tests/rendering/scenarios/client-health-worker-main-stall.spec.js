'use strict';

// This is deliberately a real-browser test: a dedicated Worker has to keep
// ticking and POST while the renderer's main thread is synchronously wedged.
// A unit-level classifier test cannot prove that cross-thread delivery path.

const { test, expect } = require('@playwright/test');
const { getServerInfo } = require('../helpers/dev-server');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { waitFor } = require('../../../../../tools/wait-for');
installRenderIsolation(test);

test.describe('client health worker foreground sentinel', () => {
  test('posts a nested renderer-main incident during a five-second main-thread block and server retains its evidence', async ({ page, context }) => {
    const workerReports = [];
    context.on('request', request => {
      // Match the ingest route by PATHNAME, not by a query-string substring: the shipped
      // transport no longer (and must never) append `?token=`, and the other
      // transport posts the same path with no query at all (public/js/desktop-auth-bootstrap.js
      // getDiagnosticTransport). A query-shape pin would silently match nothing.
      if (request.method() !== 'POST') return;
      let pathname = '';
      try { pathname = new URL(request.url()).pathname; } catch { pathname = ''; }
      if (pathname !== '/api/diagnostics/client-health') return;
      try {
        workerReports.push({ receivedAt: Date.now(), body: JSON.parse(request.postData() || '{}') });
      } catch {
        // A malformed diagnostics body is asserted by the absence of a matching report below.
      }
    });

    await openCTM(page);
    await page.waitForFunction(() => Boolean(window.__ctmClientHealth?.identity));

    // Establish a foreground heartbeat immediately before the fault; the worker's
    // stale-main-heartbeat decision must therefore be about this controlled block.
    //
    // The wedge must start on the NEXT macrotask, not synchronously inside this
    // evaluate() call: the CDP response carrying this function's return value is
    // flushed as the current script/microtasks drain, strictly before any queued
    // macrotask runs. setTimeout(fn, 0) is the standard "yield to next tick" idiom
    // for that ordering guarantee -- it is not a wait for any condition (there is
    // no earlier point at which the wedge could safely start), so there is nothing
    // to convert to a condition wait. Sending the heartbeat in this same evaluate()
    // makes "the heartbeat is posted strictly before the wedge starts" a
    // program-order fact rather than a fixed 150 ms hope.
    const { blockStartedAt, blockDurationMs } = await page.evaluate(() => {
      window.__ctmClientHealth.sendHeartbeat();
      const blockStartedAt = Date.now();
      setTimeout(() => {
        const until = performance.now() + 5_000;
        /* timing-keep: the synthetic renderer-main long task IS the fault this spec injects (the scenario's offered load, the same class as a typing cadence or a load generator's period); its verdict reads the incident the worker classified, and nothing awaits this duration as synchronization */
        while (performance.now() < until) { /* synthetic foreground main-thread wedge */ }
      }, 0);
      return {
        blockStartedAt,
        blockDurationMs: 5_000,
      };
    });

    const report = await waitFor(async () => workerReports.find(row => (
      row.receivedAt >= blockStartedAt
      && row.receivedAt < blockStartedAt + blockDurationMs
      && row.body?.phase === 'detected'
      && row.body?.incident?.kind === 'renderer_main_stall'
      && Number(row.body?.incident?.mainGapMs || 0) >= 3_000
    )), { label: 'the client-health worker POSTs a renderer_main_stall during the wedge' });
    expect(report.receivedAt).toBeLessThan(blockStartedAt + blockDurationMs);
    expect(report.body.incident.confidence).toBe('high');
    expect(report.body.clientBuild).toEqual(expect.objectContaining({ terminalProtocol: expect.any(Number) }));
    expect(report.body.performance).toEqual(expect.any(Object));
    expect(report.body.incidentId).toEqual(expect.any(String));

    const baseUrl = `http://127.0.0.1:${getServerInfo().port}`;
    const recent = await waitFor(async () => {
      const response = await fetch(`${baseUrl}/api/diagnostics/client-health/recent`);
      expect(response.status).toBe(200);
      const body = await response.json();
      const retained = body.incidents?.some(row => (
        row.incidentId === report.body.incidentId
        && Number(row.mainGapMs || 0) >= 3_000
      ));
      return retained ? body : null;
    }, { label: 'the server retains the reported incident in /api/diagnostics/client-health/recent' });
    const retained = recent.incidents.find(row => (
      row.incidentId === report.body.incidentId
    ));
    expect(retained.clientBuild).toEqual(expect.objectContaining({ terminalProtocol: expect.any(Number) }));
    expect(retained.performance).toEqual(expect.any(Object));
    expect(['renderer_main_stall', 'server_event_loop_block']).toContain(retained.classification);
    if (retained.classification === 'server_event_loop_block') {
      expect(retained.serverIncidentId).not.toBe('');
    }
  });
});
