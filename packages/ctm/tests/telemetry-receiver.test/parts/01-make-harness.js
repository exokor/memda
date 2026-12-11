const S = require('../state');



// --- Test harness --------------------------------------------------------

function makeHarness(opts = {}) {
  const frames = [];
  const sessions = new Map();
  const tokenCaptures = [];
  const hookActivities = [];
  const modelObservations = [];
  S.receiver.init(
    (msg) => frames.push(msg),
    () => sessions,
    opts.onSessionToken || ((capture) => tokenCaptures.push(capture)),
    opts.onHookActivity || ((session, timestamp) => hookActivities.push({ session, timestamp })),
    opts.onModelObservation || ((id, obs) => modelObservations.push({ id, obs })),
    undefined, undefined, opts.onNativeModelHook,
  );
  return {
    frames,
    sessions,
    tokenCaptures,
    hookActivities,
    modelObservations,
    // Simulate session spawn (what server.js session:created does)
    add(id, extra = {}) { sessions.set(id, { id, sessionToken: null, ...extra }); },
    // Lightweight req/res for handleLogs
    post(resourceAttrs, logRecords) {
      const body = {
        resourceLogs: [{
          resource: { attributes: Object.entries(resourceAttrs).map(([k, v]) => ({ key: k, value: { stringValue: v } })) },
          scopeLogs: [{ logRecords: logRecords.map((r) => ({
            attributes: Object.entries(r).map(([k, v]) => ({ key: k, value: { stringValue: v } })),
          })) }],
        }],
      };
      const req = { body };
      let status = 0;
      const res = { writeHead(s) { status = s; return this; }, end() { return this; } };
      S.receiver.handleLogs(req, res);
      return status;
    },
  };
}

function addNativeHarness(session) {
  const frames = [];
  const sessions = new Map([[session.id, session]]);
  const native = [];
  S.receiver.init(
    (msg) => frames.push(msg), () => sessions,
    () => {}, () => {}, () => {},
    undefined, undefined,
    (...args) => { native.push(args); return Promise.resolve(); },
  );
  return { frames, sessions, native };
}
exports.makeHarness = makeHarness;
exports.addNativeHarness = addNativeHarness;
