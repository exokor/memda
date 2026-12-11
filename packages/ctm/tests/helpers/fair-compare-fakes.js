'use strict';

// The FAKES shared by the two fair-compare focused test files —
// tests/fair-compare-driver.test.js (the driver + cost reader) and
// tests/fair-compare-dev-instance.test.js (dev-instance / preflight / staffing-route /
// owner-words / boot-timeout). A pure move out of the driver test file: no behaviour change.
// FAKES ONLY — no dev instance, no network, no CTM, no model, no clock dependence.
//
// No model id, session id, machine name or home path is a literal here.

/* ------------------------------------------------------------------ *
 * fakes
 * ------------------------------------------------------------------ */

/** A fake fetch response (only the fields httpJson reads). */
function resp(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body === undefined ? {} : body),
  };
}

/**
 * A fake WebSocket that speaks just enough of CTM's create handshake: on construction it emits
 * `hello`, and `onFrame` decides how to answer each frame the driver sends. Every socket is recorded.
 */
function makeFakeWebSocket({ onFrame } = {}) {
  const created = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.sent = [];
      this._handlers = { message: [], error: [] };
      created.push(this);
      const self = this;
      queueMicrotask(() => {
        self._emit('message', JSON.stringify({ type: 'hello', terminalProtocol: 1, appVersion: { assetEpoch: 'epoch-test' } }));
      });
    }

    on(event, cb) { (this._handlers[event] || (this._handlers[event] = [])).push(cb); }

    _emit(event, ...args) { for (const cb of this._handlers[event] || []) cb(...args); }

    send(raw) {
      const frame = JSON.parse(raw);
      this.sent.push(frame);
      if (typeof onFrame === 'function') onFrame(frame, this);
    }

    terminate() { this.readyState = 3; }
    close() { this.readyState = 3; }
  }
  return { FakeWebSocket, created };
}

/** The default create-handshake answer: accept anything, echo `created` for the create frame. */
function answerCreate(frame, ws) {
  if (frame && frame.type === 'create') {
    queueMicrotask(() => ws._emit('message', JSON.stringify({ type: 'created', id: frame.id })));
  }
}
/* ------------------------------------------------------------------ *
 * The LANE driver's fetch stub + its EM session constants
 * ------------------------------------------------------------------ */

const EM_TOKEN = 'em-token-1';
const EM_SESSION = 'em-session-1';

/** A fake fetch that records every call and dispatches on a URL substring. */
function laneFetch(routes) {
  const calls = [];
  const impl = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body ? JSON.parse(opts.body) : null });
    for (const [needle, handler] of routes) {
      if (url.includes(needle)) return handler({ url, opts });
    }
    return resp(200, {});
  };
  return { impl, calls };
}

/* ------------------------------------------------------------------ *
 * The `dialog` lane script
 * ------------------------------------------------------------------ */

const { createFakeDriver } = require('../../bin/lib/fair-compare/fake-driver');

/**
 * A `dialog` lane script for one arm —
 * `{ [arm]: { kind:'dialog', dialogId, dialogKind, excerpt } }`. The scripted fake driver runs no model,
 * so a `dialog` action (`actionFor`'s unknown-kind branch) adds NO `ready` report: the lane just sits
 * there, exactly a lane parked on a vendor dialog — the runner, not the fake, must notice and exit it.
 */
function dialogLaneScript(arm, over = {}) {
  return { [arm]: { kind: 'dialog', dialogId: 'dlg-1', dialogKind: 'choice', excerpt: 'Allow this folder?', ...over } };
}

/**
 * Wrap a scripted lane driver so its snapshots carry the board `stage` the runner reads
 * (`dev-driver.js#snapshotFromBoard`). The board stage is a PRODUCTION field the shared scripted fake
 * (`bin/lib/fair-compare/fake-driver.js`) predates, so the harness test decorates its snapshots HERE
 * rather than teaching production code a test-only field: while the dialog is up a snapshot reads
 * `stage:{stage:'blocked', block_code:'dialog', dialog_id, dialog:{dialog_kind, excerpt}}`
 * (lib/program/stage.js).
 *
 * @param {object} opts the `createFakeDriver` opts, plus:
 *   - the arm's own `{kind:'dialog', dialogId, dialogKind, excerpt}` script action describes the dialog
 *     (the immediate-park case: the lane never reports ready); or
 *   - an explicit `dialog:{dialogId, dialogKind, excerpt}` describes it for a lane that FIRST reports
 *     ready and only later parks (the continuation case), narrowed by `dialogWhen(snap) -> boolean`.
 *   With neither, snapshots pass through untouched.
 *
 * The reset/clear path is driven directly through `runner.js#trackDialogBlock` and
 * `runner.js#waitForLaneReady` in `fair-compare-runner.test.js`, where the snapshot sequence is explicit.
 */
function createDialogDriver(opts = {}) {
  const script = opts.script || {};
  const explicit = opts.dialog || null;
  const when = typeof opts.dialogWhen === 'function' ? opts.dialogWhen : null;
  const driver = createFakeDriver(opts);
  const baseSnapshot = driver.laneSnapshot.bind(driver);
  driver.laneSnapshot = async (args = {}) => {
    const snap = await baseSnapshot(args);
    if (!snap) return null;
    const arm = Object.keys(script).find((name) => driver.ticketForArm(name) === args.ticketId);
    const action = arm ? script[arm] : null;
    const spec = explicit || (action && action.kind === 'dialog'
      ? { dialogId: action.dialogId, dialogKind: action.dialogKind, excerpt: action.excerpt }
      : null);
    if (!spec) return snap;
    if (when && !when(snap)) return snap;
    return {
      ...snap,
      stage: {
        stage: 'blocked',
        block_code: 'dialog',
        dialog_id: spec.dialogId,
        dialog: { dialog_kind: spec.dialogKind, excerpt: spec.excerpt },
      },
    };
  };
  return driver;
}
module.exports = { resp, makeFakeWebSocket, answerCreate, EM_TOKEN, EM_SESSION, laneFetch, dialogLaneScript, createDialogDriver };
