// @ts-check
const { test, expect } = require('@playwright/test');
const { openCTM, createSession, sendInput, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

test('new native PTY bootstraps one authoritative base without legacy activation', async ({ page }) => {
  test.setTimeout(60000);
  await openCTM(page);
  await page.evaluate(() => {
    const sent = []; const received = [];
    const originalSend = WebSocket.prototype.send;
    WebSocket.prototype.send = function patchedSend(data) {
      try { sent.push(JSON.parse(String(data))); } catch {}
      return originalSend.call(this, data);
    };
    // Bootstrap for a newly created PTY runs on the socket that is already open.
    // Observe that concrete socket instead of patching addEventListener after CTM
    // installed its production `onmessage` property handler.
    window._ctmState.ws.addEventListener('message', (event) => {
      try { received.push(JSON.parse(String(event.data))); } catch {}
    });
    window.__nativeBootstrapWire = { sent, received };
  });
  const marker = 'NATIVE_BOOTSTRAP_MARKER_937';
  const id = await createSession(page, 'node', ['-e', `for(let i=0;i<200;i++) console.log('burst-'+i); console.log('${marker}'); process.stdin.on('data', d => console.log('echo:'+d.toString().trim())); setInterval(() => {}, 1000)`]);
  const readDiagnostic = () => page.evaluate(({ id, marker }) => {
    const wire = window.__nativeBootstrapWire || { sent: [], received: [] };
    const s = window._ctmState.sessions.get(id);
    const bootstrap = wire.sent.filter(x => x.type === 'terminal-bootstrap' && x.id === id);
    const result = wire.received.filter(x => x.type === 'terminal-bootstrap-result' && x.id === id);
    const ack = wire.sent.filter(x => x.type === 'terminal-bootstrap-ack' && x.id === id);
    const frames = wire.received.filter(x => (x.type === 'frame' || x.type === 'frame-v2') && x.id === id)
      .map(x => ({ type: x.type, seq: x.seq, baseSeq: x.baseSeq, requestToken: x.requestToken || '', ansiLength: String(x.ansiPatch || '').length }));
    const resultIndex = wire.received.findIndex(x => x.type === 'terminal-bootstrap-result' && x.id === id);
    const framesBeforeResult = resultIndex < 0 ? [] : wire.received.slice(0, resultIndex)
      .filter(x => (x.type === 'frame' || x.type === 'frame-v2') && x.id === id).map(x => Number(x.seq || 0));
    const text = Array.from({ length: s?.term?.buffer?.active?.length || 0 }, (_, i) => s.term.buffer.active.getLine(i)?.translateToString(true) || '').join('\n');
    return { bootstrap, result, ack, frames, framesBeforeResult, client: window._terminalBootstrapClient?.snapshot?.(id), pending: !!s?._terminalBootstrapPending, route: Number(s?._terminalRouteBootstrapSocketGeneration || 0), sequence: Number(s?._stateSyncSequenceSocketGeneration || 0), marker: text.includes(marker), legacy: wire.sent.filter(x => /terminal-activate-v[23]/.test(x.type || '') && x.id === id) };
  }, { id, marker });
  await expect.poll(async () => {
    const diagnostic = await readDiagnostic();
    return { marker: diagnostic.marker, pending: diagnostic.pending };
  }).toMatchObject({ marker: true, pending: false });
  const diagnostic = await readDiagnostic();
  expect(diagnostic.bootstrap.length).toBeLessThanOrEqual(1);
  if (diagnostic.bootstrap.length === 1) {
    expect(diagnostic.bootstrap[0].knownProcessGeneration).toBe(0);
    expect(diagnostic.result).toHaveLength(1);
    expect(diagnostic.result[0].mode).toBe('base');
    // The 200-line burst is emitted at spawn, before the client's bootstrap request is reserved, so the
    // base is the server's frame seq AT RESERVATION, not a literal 0 (observed baseSeq 2 with frames
    // 1..2 already published). The base must be exactly the last frame seq delivered before the result.
    expect(diagnostic.result[0].baseSeq, JSON.stringify({ result: { ...diagnostic.result[0], ansi: undefined }, framesBeforeResult: diagnostic.framesBeforeResult }))
      .toBe(Math.max(0, ...diagnostic.framesBeforeResult));
    expect(diagnostic.ack).toHaveLength(1);
  } else {
    expect(diagnostic.result).toHaveLength(0);
    expect(diagnostic.ack).toHaveLength(0);
    expect(diagnostic.frames.some(frame => Number(frame.seq || 0) > 0)).toBe(true);
  }
  if (diagnostic.result.length === 1 && !String(diagnostic.result[0].ansi || '').includes(marker)) {
    // Once route-ready arrives, normal StateSync owns coalescing, keyframes, and
    // supersession. A high-output PTY may therefore first publish seq > base+1.
    expect(diagnostic.frames.some(f => f.baseSeq === diagnostic.result[0].baseSeq && f.seq > diagnostic.result[0].baseSeq)).toBe(true);
  }
  expect(diagnostic.legacy).toEqual([]);
  expect(await sendInput(page, 'bootstrap-input\r')).toBe(true);
  await expect.poll(readDiagnostic).toMatchObject({ marker: true, pending: false });
  const readInputState = () => page.evaluate(({ id }) => {
    const s = window._ctmState.sessions.get(id);
    const wire = window.__nativeBootstrapWire || { sent: [], received: [] };
    const text = Array.from({ length: s?.term?.buffer?.active?.length || 0 }, (_, i) => s.term.buffer.active.getLine(i)?.translateToString(true) || '').join('\n');
    return {
      echo: text.includes('echo:bootstrap-input'), viewerRole: s?._viewerRole || '',
      ownership: s?._terminalInputOwnership || null,
      disableStdin: !!s?.term?.options?.disableStdin, exited: !!s?._exited,
      route: Number(s?._terminalRouteBootstrapSocketGeneration || 0),
      sequence: Number(s?._stateSyncSequenceSocketGeneration || 0),
      socket: Number(window._ctmState._socketGeneration || 0),
      input: wire.sent.filter(x => x.type === 'input' && x.id === id),
      refused: wire.received.filter(x => (
        x.id === id && ['input-dropped', 'request-error', 'error'].includes(x.type)
      )),
      roles: wire.received.filter(x => x.type === 'viewer-role' && x.id === id),
    };
  }, { id });
  // The retired loop sampled readInputState() every 100 ms under its own `Date.now()`-based 10 s
  // deadline and then asserted the last sample it happened to take. Waiving the same state
  // the assertion reads lets the condition itself end the wait, under the per-test hang guard
  // (config expect.timeout 60000), and the assertion below is the one that carried the verdict.
  await expect.poll(readInputState, { message: 'the typed byte echoed into the pane and stdin is not disabled' })
    .toMatchObject({ echo: true, disableStdin: false });
});
