// @ts-check
const { test, expect } = require("@playwright/test");
const { openCTM, createSession, waitForTerminalOutput, getTerminalText, installRenderIsolation } = require("../helpers/terminal-helpers");
installRenderIsolation(test);

test("forced geometry reassert has one ACK claim/resize roundtrip and preserves input", async ({ page }) => {
  test.setTimeout(60000);
  await openCTM(page);
  const sid = await createSession(page, "node", ["-e", "process.stdout.write(\"READY\\n\"); process.stdin.on(\"data\", d => process.stdout.write(\"ECHO:\" + d)); setInterval(()=>{},60000)"]);
  await waitForTerminalOutput(page, "READY", { sessionId: sid });
  await page.evaluate((id) => {
    const s = window._ctmState.sessions.get(id);
    if (!s?.term || typeof window._sendTerminalResizeIfChanged !== "function" || typeof window._voidGeometryLeaseBelief !== "function") throw new Error("missing geometry runtime");
    const messages = [];
    const ws = window._ctmState.ws;
    const original = ws.send.bind(ws);
    ws.send = function(data) { try { messages.push(JSON.parse(data)); } catch (_) {} return original(data); };
    window.__forcedGeometryMessages = messages;
    window._voidGeometryLeaseBelief(s, "browser-forced-ack-regression");
    window._sendTerminalResizeIfChanged(s, id, "forced-geometry-loop-regression", { force: true, cols: s.term.cols, rows: s.term.rows });
  }, sid);
  // No inner deadline: page.waitForFunction falls back to the test's own guard (actionTimeout is
  // unset, so 0 = the 60 s test lifetime from test.setTimeout above), no shorter than the 15 s
  // literal it replaces.
  await page.waitForFunction((id) => (window.__forcedGeometryMessages || []).filter(m => m.type === "resize" && m.id === id).length >= 1, sid);
  const first = await page.evaluate((id) => ({ claims: (window.__forcedGeometryMessages || []).filter(m => m.type === "terminal-geometry-claim-v2" && m.id === id).length, resizes: (window.__forcedGeometryMessages || []).filter(m => m.type === "resize" && m.id === id).length }), sid);
  expect(first.claims).toBe(1);
  expect(first.resizes).toBe(1);
  await page.locator(".terminal").last().click();
  await page.keyboard.type("geometry-echo");
  await page.keyboard.press("Enter");
  await waitForTerminalOutput(page, "ECHO:geometry-echo", { sessionId: sid });
  // Causal barrier, not a real delay. The one resize this force produced is only ever sent
  // from the claim's ACK path (public/js/terminal/runtime-02.js: the pending-resize re-entry at
  // the `acceptedCurrentMeasurement` branch), so a re-assert that kept re-entering would have put
  // its extra claim/resize on this same ordered socket BEFORE the echo round-trip below resolves.
  // Reading the counts only after the echo is what proves "one roundtrip, no loop"; the 1 s sleep
  // it replaces proved nothing under load.
  const settled = await page.evaluate((id) => ({ claims: (window.__forcedGeometryMessages || []).filter(m => m.type === "terminal-geometry-claim-v2" && m.id === id).length, resizes: (window.__forcedGeometryMessages || []).filter(m => m.type === "resize" && m.id === id).length }), sid);
  expect(settled).toEqual(first);
  expect(await getTerminalText(page, sid)).toContain("ECHO:geometry-echo");
});
