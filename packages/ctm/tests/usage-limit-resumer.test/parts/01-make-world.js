'use strict';
const S = require('../state');



// ---------------------------------------------------------------------------------------------
// A fake provider world shared by the meta-test and the batching test.
// ---------------------------------------------------------------------------------------------

function makeWorld(specsById) {
  // Each session owns a queue of LimitUi values; the last one repeats once the queue drains.
  const queues = new Map();
  for (const [id, spec] of Object.entries(specsById)) queues.set(id, spec.uis.slice());
  const writes = [];
  const readScreens = [];
  let clock = 0;
  const delayCalls = [];

  const world = {
    writes,
    readScreens,
    delayCalls,
    get clock() { return clock; },
    setClock(value) { clock = value; },
    readScreen(id) {
      readScreens.push({ id, at: clock });
      return id;
    },
    writeKey(id, key) { writes.push({ id, kind: 'key', value: key }); },
    submitPrompt(id, text) { writes.push({ id, kind: 'submit', value: text }); },
    ownerHoldOf(id) { const spec = specsById[id]; return spec && spec.hold !== undefined ? spec.hold : null; },
    now() { return clock; },
    delay(ms) { delayCalls.push({ ms, at: clock }); clock += ms; return Promise.resolve(); },
    waitRepaint() { return Promise.resolve(); },
    observeTurn() { return Promise.resolve(true); },
    restoreSession() { return Promise.resolve(); },
    kindOf(id) { return specsById[id] ? specsById[id].kind : 'other'; },
    providerOf(id) { return specsById[id] ? specsById[id].provider : null; },
    adapterFor(providerId) {
      if (providerId === 'self') return S.SELF;
      if (providerId === 'plain') return S.PLAIN;
      return null;
    },
  };
  // readUi resolves the session id from the screen text the world handed back.
  const readUiFor = (screen) => {
    const queue = queues.get(screen);
    if (!queue || queue.length === 0) return { ui: 'unknown', cancelKey: null, draft: null };
    return queue.length > 1 ? queue.shift() : queue[0];
  };
  S.PLAIN.readUi = readUiFor;
  S.SELF.readUi = readUiFor;
  return world;
}

function makeResumer(world, sessionsForEpisode) {
  return S.createUsageLimitResumer({
    readScreen: world.readScreen,
    writeKey: world.writeKey,
    submitPrompt: world.submitPrompt,
    ownerHoldOf: world.ownerHoldOf,
    restoreSession: world.restoreSession,
    waitRepaint: world.waitRepaint,
    observeTurn: world.observeTurn,
    delay: world.delay,
    now: world.now,
    adapterFor: world.adapterFor,
    providerOf: world.providerOf,
    kindOf: world.kindOf,
    sessionsOfEpisode: sessionsForEpisode,
  });
}
exports.makeWorld = makeWorld;
exports.makeResumer = makeResumer;
