// @ts-check
'use strict';

// The Memda live-panel case
// tests/rendering/scenarios/memda-session-real-message.spec.js:2364 fails under load (4x in 14 days,
// macOS and Linux) in two shapes:
//
//   A. `.memda-turn-response-meta` is "element(s) not found" for ~58 s although milliseconds earlier
//      the trace showed the `.memda-live-activity` panel mounted as a DIRECT child of `.memda-messages`
//      (i.e. no `.memda-turn` was in the area);
//   B. `.memda-live-activity` counts 0.
//
// The only producer of `.memda-turn-response-meta` is renderMemdaTurn() (public/js/memda-session.js
// :6991/:7052). Which statement REMOVES it is unknown: candidates are the rerenderMemdaMessages() area
// wipe (`while (messagesArea.firstChild) messagesArea.removeChild(...)`), the zero-turn early return
// (~:7380), the empty-live-panel deletion (~:2030-2033) and the `|| messagesArea` fallback mount
// (~:12094). Nothing in the product changed here: this module only RECORDS what the page did, so the
// next failure names the removing statement instead of just "not found".
//
// Two readers:
//   installMemdaDomWitness(page) — page-side MutationObserver on document.body (subtree/childList)
//     plus wrappers around Element.prototype.remove and Node.prototype.removeChild. Idempotent per
//     page. Removal records also mirror over the page console (WITNESS_MIRROR_PREFIX) so the last
//     evidence survives a page close (the failure can be a test-level timeout, which closes the page
//     before a post-failure page.evaluate can run).
//   memdaDomState(page, id) — the DOM under #memda-session-<id>, the Memda state
//     (window._ctmState.sessions.get(id).memdaState) and the witness rings. Never throws: a closed
//     page degrades to the console mirror.
//
// Instrumentation only: no wait, timeout, retry or expected value lives here, and every wrapper
// preserves `this`, the arguments, the return value and the rejection of the function it wraps.

const WITNESS_GLOBAL = '__ctmMemdaDomWitness';
const WITNESS_MIRROR_PREFIX = '__WSRM_WITNESS__';
const WITNESS_MARKER_SELECTOR = '.memda-turn, .memda-live-activity, .memda-turn-response-meta';

const MUTATION_CAP = 200;
const REMOVAL_CAP = 50;
const STACK_CAP = 50;
const MIRROR_BUDGET = 200;
const REPORTED_MUTATIONS = 30;
const REPORTED_REMOVALS = 10;

/** @type {WeakMap<object, { removals: any[] }>} */
const witnessMirror = new WeakMap();
/** @type {WeakSet<object>} */
const mirrorAttached = new WeakSet();

/**
 * @param {any} page
 * @returns {{ removals: any[] }}
 */
function mirrorFor(page) {
  let entry = witnessMirror.get(page);
  if (!entry) {
    entry = { removals: [] };
    witnessMirror.set(page, entry);
  }
  return entry;
}

/**
 * @param {any} page
 */
async function attachMirror(page) {
  if (mirrorAttached.has(page)) return;
  mirrorAttached.add(page);
  mirrorFor(page);
  page.on('console', (/** @type {any} */ msg) => {
    const text = msg.text();
    if (!text.startsWith(WITNESS_MIRROR_PREFIX)) return;
    try {
      const record = JSON.parse(text.slice(WITNESS_MIRROR_PREFIX.length));
      const entry = mirrorFor(page);
      entry.removals.push(record);
      while (entry.removals.length > REMOVAL_CAP) entry.removals.shift();
    } catch (_) {
      /* expected: a mirrored line can be cut off by page teardown; keep the previous sample */
    }
  });
}

/**
 * Install the page-side DOM witness. Idempotent: a second call only bumps `installs`.
 * @param {any} page
 */
async function installMemdaDomWitness(page) {
  await attachMirror(page);
  await page.evaluate((/** @type {any} */ config) => {
    const global = window[config.global];
    if (global && global.installed) {
      global.installs += 1;
      return;
    }

    const clsOf = (node) => {
      if (!node || node.nodeType !== 1) return null;
      const raw = typeof node.className === 'string' ? node.className : node.getAttribute('class');
      return raw ? String(raw).trim() : '';
    };
    const markerIn = (node) => {
      if (!node || node.nodeType !== 1) return null;
      if (typeof node.matches === 'function') {
        try {
          if (node.matches(config.selector)) return clsOf(node);
        } catch (_) {
          /* expected: a detached node can still be matched; a malformed selector is not */
        }
      }
      if (typeof node.querySelector === 'function') {
        try {
          const hit = node.querySelector(config.selector);
          return hit ? clsOf(hit) : null;
        } catch (_) {
          /* expected: only a malformed selector throws here */
        }
      }
      return null;
    };
    const push = (ring, entry, cap) => {
      ring.push(entry);
      while (ring.length > cap) ring.shift();
    };
    const stackLines = () => {
      const raw = String((new Error()).stack || '').split('\n').slice(1).map((line) => line.trim());
      return {
        stack: raw.filter((line) => line.indexOf('memda-session.js') !== -1).slice(0, config.stackCap),
        stackRaw: raw.slice(0, 6),
      };
    };

    const witness = {
      installed: true,
      installs: 1,
      installedAt: performance.now(),
      mutations: /** @type {any[]} */ ([]),
      removals: /** @type {any[]} */ ([]),
    };
    window[config.global] = witness;

    let mirrored = 0;
    const mirrorRecord = (entry) => {
      // The mirror exists only so a page that closes mid-failure still leaves the last removal
      // readable (see memdaDomState's fallback). Bounded: a rerender storm must not turn into a
      // console/CDP flood.
      if (mirrored >= config.mirrorBudget) return;
      mirrored += 1;
      try {
        console.log(config.mirrorPrefix + JSON.stringify(entry));
      } catch (_) {
        /* expected: page teardown can take the console away mid-record */
      }
    };

    const recordRemoval = (via, node, parent) => {
      const entry = {
        t: performance.now(),
        at: Date.now(),
        op: 'remove',
        via,
        cls: clsOf(node),
        parentCls: clsOf(parent),
        matched: markerIn(node),
        ...stackLines(),
      };
      push(witness.removals, entry, config.removalCap);
      mirrorRecord(entry);
    };

    const elementProto = window.Element && window.Element.prototype;
    if (elementProto && typeof elementProto.remove === 'function' && !elementProto.remove.__ctmWitness) {
      const originalRemove = elementProto.remove;
      const witnessedRemove = function witnessedRemove() {
        if (markerIn(this)) recordRemoval('Element.prototype.remove', this, this.parentNode);
        return originalRemove.apply(this, arguments);
      };
      witnessedRemove.__ctmWitness = true;
      elementProto.remove = witnessedRemove;
    }

    const nodeProto = window.Node && window.Node.prototype;
    if (nodeProto && typeof nodeProto.removeChild === 'function' && !nodeProto.removeChild.__ctmWitness) {
      const originalRemoveChild = nodeProto.removeChild;
      const witnessedRemoveChild = function witnessedRemoveChild(child) {
        if (markerIn(child)) recordRemoval('Node.prototype.removeChild', child, this);
        return originalRemoveChild.apply(this, arguments);
      };
      witnessedRemoveChild.__ctmWitness = true;
      nodeProto.removeChild = witnessedRemoveChild;
    }

    const target = document.body || document.documentElement;
    if (target && typeof MutationObserver === 'function') {
      const observer = new MutationObserver((records) => {
        for (const record of records) {
          const t = performance.now();
          Array.prototype.forEach.call(record.addedNodes || [], (node) => {
            const matched = markerIn(node);
            if (!matched) return;
            push(witness.mutations, {
              t, op: 'add', via: 'MutationObserver', cls: clsOf(node), parentCls: clsOf(record.target), matched,
            }, config.mutationCap);
          });
          Array.prototype.forEach.call(record.removedNodes || [], (node) => {
            const matched = markerIn(node);
            if (!matched) return;
            const entry = {
              t, op: 'remove', via: 'MutationObserver', cls: clsOf(node), parentCls: clsOf(record.target), matched,
            };
            push(witness.mutations, entry, config.mutationCap);
            push(witness.removals, entry, config.removalCap);
            mirrorRecord(entry);
          });
        }
      });
      observer.observe(target, { childList: true, subtree: true });
      witness.observer = observer;
    }
  }, {
    global: WITNESS_GLOBAL,
    selector: WITNESS_MARKER_SELECTOR,
    mirrorPrefix: WITNESS_MIRROR_PREFIX,
    mutationCap: MUTATION_CAP,
    removalCap: REMOVAL_CAP,
    stackCap: STACK_CAP,
    mirrorBudget: MIRROR_BUDGET,
  });
}

/**
 * @param {any} page
 * @param {string} sessionId
 */
async function memdaDomState(page, sessionId) {
  const mirror = witnessMirror.get(page) || { removals: [] };
  try {
    return await page.evaluate((/** @type {any} */ args) => {
      const { id, global, mutationReport, removalReport } = args;
      const witness = window[global] || null;
      const area = document.getElementById('memda-messages-' + id);
      const root = document.getElementById('memda-session-' + id) || null;
      const scope = root || document;
      const session = window._ctmState && window._ctmState.sessions && window._ctmState.sessions.get
        ? window._ctmState.sessions.get(id)
        : null;
      const ws = session && session.memdaState ? session.memdaState : null;
      const parentClsOf = (node) => {
        const parent = node && node.parentNode;
        if (!parent || parent.nodeType !== 1) return null;
        const raw = typeof parent.className === 'string' ? parent.className : parent.getAttribute('class');
        return raw ? String(raw).trim() : '';
      };
      const panels = Array.prototype.map.call(
        scope.querySelectorAll('.memda-live-activity'),
        (panel) => parentClsOf(panel),
      );
      const metas = scope.querySelectorAll('.memda-turn-response-meta');
      const lastMeta = metas.length ? metas[metas.length - 1] : null;
      return {
        msgs: area ? area.children.length : null,
        epoch: ws ? Number(ws.messageRenderEpoch || 0) : null,
        renderPending: ws ? ws.renderPending === true : null,
        turns: scope.querySelectorAll('.memda-turn').length,
        metas: metas.length,
        panelsCount: panels.length,
        panels,
        lastMetaText: lastMeta
          ? String(lastMeta.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200)
          : null,
        renderState: ws ? {
          isGenerating: ws.isGenerating === true,
          renderPending: ws.renderPending === true,
          renderingMessages: ws.renderingMessages === true,
          messageRenderEpoch: Number(ws.messageRenderEpoch || 0),
          messages: Array.isArray(ws.messages) ? ws.messages.length : null,
          memdaTurns: Array.isArray(ws.memdaTurns) ? ws.memdaTurns.length : null,
          memdaTurnMessageCount: Number(ws.memdaTurnMessageCount || 0),
          paneConnected: !!(area && area.isConnected),
        } : null,
        witness: witness ? witness.mutations.slice(-mutationReport) : null,
        removals: witness ? witness.removals.slice(-removalReport) : null,
      };
    }, { id: sessionId, global: WITNESS_GLOBAL, mutationReport: REPORTED_MUTATIONS, removalReport: REPORTED_REMOVALS });
  } catch (err) {
    // The failure this witness exists for can be a test-level timeout, which closes the page before
    // the reader runs: fall back to the console mirror rather than throwing inside a poll condition.
    return {
      msgs: null,
      epoch: null,
      renderPending: null,
      turns: null,
      metas: null,
      panelsCount: null,
      panels: null,
      lastMetaText: null,
      renderState: null,
      witness: null,
      removals: mirror.removals.slice(-REPORTED_REMOVALS),
      readerError: err && /** @type {any} */ (err).message ? /** @type {any} */ (err).message : String(err),
      readerSource: 'console-mirror',
    };
  }
}

module.exports = { installMemdaDomWitness, memdaDomState, WITNESS_MIRROR_PREFIX, WITNESS_MARKER_SELECTOR };
