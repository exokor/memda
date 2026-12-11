// Phone box SELF identity: what THIS machine is called.
//
// "This machine" is the box the phone is paired with. Its name has ONE source of truth — the standup
// snapshot's own `self.displayName` — and ONE fallback order: the snapshot, then the dial-cache row for
// this origin, then the machine-generic `SELF_LABEL` ("This computer"). Nothing here branches on an OS
// or on `location.host`, so a Linux box, a Mac and an alias all read the same way, and no phone-visible
// string can say "Mac" about a machine that is not really called that. The Status chip, the box picker,
// the wake-target lines and the More tab's Controls sentence all resolve the name through THIS module,
// so they can never disagree.
//
// Classic script: public/m/index.html loads it BEFORE /m/box-filter.js, which re-exports these helpers
// as `CTMBoxFilter.*`; public/m/sw.js precaches it and server/init/12.js carries its bytes in the
// MOBILE asset epoch. It needs no DOM and no state: every function here is PURE. The ONE exception is
// the label ladder, which is NOT re-implemented here — see `labelLib` below.
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMBoxSelf = api;
})(typeof window !== 'undefined' ? window : globalThis, function createBoxSelfModule(root) {
  'use strict';

  // The ONE owner-label ladder, the
  // browser copy the page loads before this script (public/js/core/machine-owner-label.js). It is
  // resolved at CALL time, so load order can never matter: the page global first, then the same bytes
  // through a relative Node `require` (a test, or the box-filter sibling). A realm that has neither
  // yields null, and callers degrade to the caller's own plain word — never to an id.
  let labelNode = null;
  function labelLib() {
    if (labelNode) return labelNode;
    if (root && root.CTMMachineLabel) { labelNode = root.CTMMachineLabel; return labelNode; }
    if (typeof module === 'object' && module.exports && typeof require === 'function') {
      try {
        labelNode = require('../js/core/machine-owner-label.js');
      } catch (e) {
        labelNode = null; /* expected: a harness that ships neither the page global nor the module — labels degrade to a plain name, never an id */
      }
    }
    return labelNode;
  }

  // The fixed word the ladder itself ends at, kept here only for the no-helper degradation above.
  const UNNAMED = 'Unnamed machine';

  /**
   * The ONE owner-label ladder, resolved at
   * call time (page global first, then the same bytes through a relative Node `require`), so a caller
   * never re-derives it. `fallback` is the caller's own last-resort word — an id can never be one — and an
   * absent ladder degrades straight to that word.
   */
  function ownerLabelOf(row, fallback) {
    const lib = labelLib();
    const miss = fallback == null ? UNNAMED : String(fallback);
    return lib ? lib.nameOf(row || {}, miss) : miss;
  }

  /**
   * PURE. Is this a row the server marked as a stale duplicate? The server ships `labelRole`
   * ('primary'|'old'|'twin') with the label; a status list HIDES the `old` ones and the Machines page is
   * where the owner removes them. Only the server may decide this (a browser cannot see the other rows),
   * so the reader is a one-word test, never a re-derivation.
   */
  function isOldRow(machine) {
    return String((machine && machine.labelRole) || '').trim().toLowerCase() === 'old';
  }

  /**
   * The label a registered box (a `{instanceId, ownerLabel, displayName, health}` entry)
   * offers: the server's `ownerLabel` first, then the label ladder (base name, hostname, the host parsed
   * from the id) and only then the fixed "Unnamed machine" — never the id, never a short id.
   */
  function machineEntryLabel(machine, id) {
    const row = machine && typeof machine === 'object' ? machine : {};
    return ownerLabelOf(Object.assign({}, row, { instanceId: id }), UNNAMED);
  }

  // The machine-generic last resort. The CTM host is named by the snapshot's own
  // `self.displayName`, so no code path may render an OS word for it: the phone says
  // "This computer" and names the real host whenever it knows one.
  const SELF_LABEL = 'This computer';

  // The card's box facts, field for field app.js's phoneMachineFacts (meta first, then the row).
  function machineFacts(card) {
    const meta = (card && (card.meta || card)) || {};
    return {
      machine: String(meta.machine || '').trim(),
      name: String(meta.machineName || meta.machine_name || '').trim(),
      self: !!(meta.machineSelf || meta.machine_self),
    };
  }

  /**
   * The box's owner-facing name, never its id. The server already stamps the label on the
   * row's `machineName`; when that is blank the ladder falls to the box's own host — parsed from
   * the id, which is a name the box publishes — and only then to the fixed "Unnamed machine". The old
   * `|| facts.machine` (the raw instance id) is gone: an id is never a label.
   */
  function machineLabel(card) {
    const facts = machineFacts(card);
    const lib = labelLib();
    if (lib) return lib.nameOf({ machineName: facts.name, instanceId: facts.machine }, lib.UNNAMED);
    return facts.name || UNNAMED; // no ladder at all: the server's own name, else the fallback word — never the id
  }

  /**
   * PURE. THIS machine's own name, '' when nothing knows it: `standup.self.displayName`
   * first, then the dial-cache row for this origin. The caller picks the last resort — `selfLabel`'s
   * "This computer" for a chip, a sentence's own "your computer" — so both read from ONE chain.
   * Never the first self card's `machineName` (an unstamped startup-task placeholder would then
   * mislabel the chip) and never an OS word — nothing here branches on `self.os` or on
   * `location.host`, so a Linux box, a Mac and an alias all read the same way.
   */
  function selfName(self, originRow) {
    const fromSnapshot = String((self && self.displayName) || '').trim();
    if (fromSnapshot) return fromSnapshot;
    return String((originRow && originRow.displayName) || '').trim();
  }

  /** PURE. `selfName` with this module's machine-generic last resort: "This computer". */
  function selfLabel(self, originRow) {
    return selfName(self, originRow) || SELF_LABEL;
  }

  /** The caller's options bag, always an object, so every reader below is total. */
  function optsOf(opts) {
    return opts && typeof opts === 'object' ? opts : {};
  }

  /** PURE: the label a chip draws for THIS machine — `opts.selfLabel`, else the generic label. */
  function chipSelfName(opts) {
    return String(optsOf(opts).selfLabel || '').trim() || SELF_LABEL;
  }

  /** PURE: the predicate a chip's count counts — `opts.countCard`, else "count every card". */
  function countCardOf(opts) {
    const bag = optsOf(opts);
    return typeof bag.countCard === 'function' ? bag.countCard : () => true;
  }

  // ── Two boxes can carry the same display name ────────────────────────────────────────────
  // Two CTM instances on one host, two machines with the same hostname, an alias, or a rename all
  // leave the chip row drawing two chips with the SAME visible label — the owner cannot tell them
  // apart. Nothing below special-cases a machine or a person: the distinguishing word comes from the
  // box's OWN data (its dial URL's port, then its URL host), and never from its id.

  /** The word THIS machine's chip appends on a collision (the self chip never names an OS). */
  const SELF_CHIP_SUFFIX = 'this computer';

  /**
   * PURE. `{host, port}` read from a dial URL, `{host:'', port:''}` for anything else. Regex-only on
   * purpose: it reads the same in the browser, a Node `require` and a bare `vm` realm (no `URL` global
   * needed), and a malformed or relative value is just an empty answer, never a throw.
   */
  function urlParts(url) {
    const raw = String(url == null ? '' : url).trim();
    const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(raw);
    if (!match) return { host: '', port: '' };
    let authority = match[1];
    const at = authority.lastIndexOf('@');
    if (at >= 0) authority = authority.slice(at + 1); // drop any userinfo
    if (authority.charAt(0) === '[') { // an IPv6 literal keeps its brackets
      const close = authority.indexOf(']');
      if (close < 0) return { host: authority, port: '' };
      const pm = /^:(\d+)$/.exec(authority.slice(close + 1));
      return { host: authority.slice(0, close + 1), port: pm ? pm[1] : '' };
    }
    const colon = authority.lastIndexOf(':');
    if (colon >= 0 && /^\d+$/.test(authority.slice(colon + 1))) {
      return { host: authority.slice(0, colon), port: authority.slice(colon + 1) };
    }
    return { host: authority, port: '' };
  }

  /** PURE. The key two chips collide on — a label trimmed and lower-cased. '' groups nothing. */
  function labelKey(label) {
    return String(label == null ? '' : label).trim().toLowerCase();
  }

  /**
   * PURE. The unique distinguishing word for every chip in ONE colliding group. THIS machine's chip is
   * always `this computer`; each peer's is taken from its OWN box data, first tier that is not already
   * taken: the URL's port when the group shares a host (`port 4830`), then the URL host. The server
   * already makes every label unique, so a repeat here is only a phone-side collision of one
   * name: when neither word is free the chip is numbered `(2)`, `(3)`… — an id is never a word.
   */
  function groupWords(group, opts) {
    const selfId = opts.selfId;
    const urlById = opts.urlById;
    const used = new Set([SELF_CHIP_SUFFIX]);
    const words = new Map();
    // The group's shared host decides the FIRST tier: when every box sits on one host, the port is the
    // word that tells them apart; when the hosts differ, the host is.
    const hosts = new Set(group
      .filter((other) => other && other.id !== selfId)
      .map((other) => urlParts(urlById.get(other.id)).host)
      .filter(Boolean));
    for (const entry of group) {
      if (!entry) continue;
      if (entry.id === selfId) { words.set(entry, SELF_CHIP_SUFFIX); continue; }
      const mine = urlParts(urlById.get(entry.id));
      const tiers = [];
      if (hosts.size <= 1 && mine.port) tiers.push(`port ${mine.port}`);
      if (mine.host) tiers.push(mine.host);
      let word = tiers.find((candidate) => candidate && !used.has(candidate));
      if (!word) {
        let n = 2;
        while (used.has(`(${n})`)) n += 1;
        word = `(${n})`;
      }
      used.add(word);
      words.set(entry, word);
    }
    return words;
  }

  /**
   * PURE. The option entries with every visible label made unique. A label no other entry shares
   * is returned unchanged (the SAME object); every member of a group of two or more gets a NEW object
   * labelled `<name> · <word>` (`groupWords`), the self chip reading `<name> · this computer`. Order is
   * preserved. `options`: `{selfId, urlById: Map}` — a word is never taken from an id (`groupWords`).
   */
  function uniqueChipLabels(entries, options) {
    const opts = optsOf(options);
    const list = Array.isArray(entries) ? entries : [];
    const urlById = opts.urlById && typeof opts.urlById.get === 'function' ? opts.urlById : new Map();
    const groups = new Map();
    for (const entry of list) {
      const key = labelKey(entry && entry.label);
      if (!key) continue; // a blank label is not a colliding one
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(entry);
    }
    const wordsByGroup = new Map();
    for (const [key, group] of groups) {
      if (group.length > 1) wordsByGroup.set(key, groupWords(group, { selfId: opts.selfId, urlById }));
    }
    return list.map((entry) => {
      const group = wordsByGroup.get(labelKey(entry && entry.label));
      if (!group) return entry;
      const name = String((entry && entry.label) || '').trim();
      return Object.assign({}, entry, { label: `${name} · ${group.get(entry)}` });
    });
  }

  return {
    SELF_LABEL, SELF_CHIP_SUFFIX, UNNAMED,
    machineFacts, machineLabel, labelLib, ownerLabelOf, isOldRow, machineEntryLabel,
    selfName, selfLabel, optsOf, chipSelfName, countCardOf,
    urlParts, labelKey, uniqueChipLabels,
  };
});
