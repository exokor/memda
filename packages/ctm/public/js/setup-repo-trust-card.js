'use strict';

// CTMSetupRepoTrustCard: the ONE-TIME card that asks
// the owner which repositories CTM may run repo-local configuration from, and the PERSISTENT "Trusted
// repos" section that stays in Setup afterwards.
//
// WHY IT EXISTS. A cloned repository can ship a `.ctm.json` (`cmd`, `args`, `env` — an `env` such as
// `LD_PRELOAD` is code execution), a `.ctm-hooks.json` (a shell command CTM runs on every state
// transition), a project hook and a project plugin. Nothing about `git clone` is consent to run that
// code, so lib/trusted-repos.js gates it on a trust list — but the list starts EMPTY and an empty list
// is only meaningful once enforcement is on. The card is how the owner answers the question ONCE, from
// the machine itself; the section is how the answer is reviewed and changed afterwards.
//
// THE RULES OF THE CARD.
//   1. It shows while the answer marker (`ui_repo_trust_card_answered`) is unset — the route's
//      `answered: false`. NOTHING is pre-selected except the entries already in the trust list, which
//      are shown ticked and labelled "already trusted".
//   2. CONFIRM turns repo trust ON, in this order: the ticked set as `trusted_repo_roots` through the
//      admin route (PUT /api/admin/settings/…, lib/api/admin-settings.js — the ONE write path for that
//      key), then `repo_trust_enforce: true` through the same route, then the marker. A failed write
//      stops the plan, so the marker is never written over an answer that was not stored.
//   3. NOT NOW sets the marker only; the list and the flag are untouched.
//
// THE RULES OF THE SECTION.
//   4. After the card is answered the section stays: enforcement ON/OFF as the route reports it, the
//      current list with Remove, the candidates not yet listed with Add, and an "Add a path" field that
//      accepts an absolute path (validated client-side with the admin validator's own rule). Each change
//      writes the WHOLE new list through PUT /api/admin/settings/trusted_repo_roots and then re-reads
//      the candidates route. The section NEVER writes the enforcement flag: turning repo trust on is the
//      card's Confirm alone, which is why the section does not carry a "turn on" button of its own.
//
// It is its own asset because public/js/setup.js is at its file-size ceiling (the split-file idiom this
// codebase already uses for the private-services cards). index.html loads it right after setup.js (on
// the same line, since index.html is at its size freeze) and it hooks SETUP.init itself: a classic script
// that publishes `window.CTMSetupRepoTrustCard`, requireable from Node for its logic tests.

(function exposeSetupRepoTrustCard(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMSetupRepoTrustCard = api;
  // index.html loads this asset right after /js/setup.js, so SETUP exists here and its first init (a
  // requestAnimationFrame callback, or the Setup tab) has not run yet.
  if (root && root.SETUP) api.hookSetupInit(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function createApi() {
  const CANDIDATES_PATH = '/api/admin/repo-trust/candidates';
  // The admin route's key. Split so no path literal in this file reads as a settings query.
  const TRUSTED_ROOTS_PATH = '/api/admin/settings/trusted_repo_roots';
  // The enforcement flag, on the SAME admin route, one path segment over. Written by the card's Confirm
  // and by nothing else in this file.
  const ENFORCE_PATH = '/api/admin/settings/repo_trust_enforce';
  const SETTINGS_PATH = '/api/settings';
  const MARKER_KEY = 'ui_repo_trust_card_answered';
  const CARD_ID = 'setup-repo-trust-card';
  const SECTION_ID = 'setup-repo-trust-section';
  // The "Needs your answer" badge
  // on the card, driven by the route's `needsAnswer` flag (a migrated/upgraded home where the owner has
  // never made a repo-trust choice). The badge reuses the Setup panel's OWN attention pill
  // (`setup-method-badge warn`, public/css/setup.css) — no new framework.
  const NEEDS_ANSWER_ID = 'setup-repo-trust-needs-answer';

  // A posix absolute path or a Windows drive path — the only shapes the admin route stores
  // (lib/api/admin-settings.js ABSOLUTE_PATH_RE, the same rule mirrored on the client so a typo is
  // refused before a request is made).
  const ABSOLUTE_PATH_RE = /^(?:[A-Za-z]:[\\/]|\/)/;
  const PATH_REFUSAL = 'Enter an absolute path, for example /srv/checkouts/repo.';

  // The label a source renders as: each row says where the candidate came from.
  const SOURCE_LABELS = Object.freeze({
    ctm: "CTM's own checkout",
    project: 'registered project',
    listed: 'already trusted',
  });

  function sourceLabel(source) {
    return SOURCE_LABELS[source] || String(source || '');
  }

  // The card's decision as DATA — no DOM, no network — so the focused test can pin the pre-selection
  // rule directly. NOTHING is ticked except what the list already holds.
  function buildRows(payload) {
    const candidates = payload && Array.isArray(payload.candidates) ? payload.candidates : [];
    return candidates.map(function (candidate) {
      const sources = candidate && Array.isArray(candidate.sources) ? candidate.sources.slice() : [];
      const listed = Boolean(candidate && candidate.listed === true);
      return {
        root: String((candidate && candidate.root) || ''),
        sources: sources,
        labels: sources.map(sourceLabel),
        listed: listed,
        checked: listed,
      };
    });
  }

  function isVisible(payload) {
    return !(payload && payload.answered === true);
  }

  // The route's attention flag as the card reads it. A migrated/upgraded home whose owner has never
  // answered is flagged; a home with an explicit prior choice (`repo_trust_enforce` true OR false, or the
  // answered marker) is not. Reads `payload`; writes nothing.
  function needsAnswer(payload) {
    return Boolean(payload && payload.needsAnswer === true);
  }

  function isAbsolutePath(value) {
    return typeof value === 'string' && ABSOLUTE_PATH_RE.test(value.trim());
  }

  // The list as this file writes it: trimmed strings, empties dropped, order preserved, de-duplicated.
  // The server normalises a stored entry to its repo root on read (`_normalizeList`), so this file never
  // needs a filesystem to write a list.
  function normaliseList(raw) {
    const seen = new Set();
    const out = [];
    for (const entry of Array.isArray(raw) ? raw : []) {
      const value = typeof entry === 'string' ? entry.trim() : '';
      if (!value || seen.has(value)) continue;
      seen.add(value);
      out.push(value);
    }
    return out;
  }

  // The ticked roots, in row order. Every row comes from the candidates route, which has already
  // canonicalised each one to its repo root, so this is exactly the list the server stores.
  function selectedRoots(rows) {
    return (Array.isArray(rows) ? rows : [])
      .filter(function (row) { return row && row.checked === true; })
      .map(function (row) { return String(row.root || ''); })
      .filter(Boolean);
  }

  // The payload as it will read after a write of `listed` — used to show the section truthfully the
  // moment a write succeeds, without waiting for another route read.
  function payloadWithList(payload, listed) {
    const roots = normaliseList(listed);
    const candidates = payload && Array.isArray(payload.candidates) ? payload.candidates : [];
    return {
      ...payload,
      listed: roots,
      candidates: candidates.map(function (row) {
        return { ...row, listed: roots.includes(String(row.root || '')) };
      }),
    };
  }

  // CONFIRM, in order: the ticked set through the admin route, the enforcement flag through the same
  // route, then the marker. A failed write stops the plan, so the card comes back rather than being
  // marked answered over a lost answer.
  function confirmRequests(rows) {
    const selected = selectedRoots(rows);
    return [
      { method: 'PUT', path: TRUSTED_ROOTS_PATH, body: { value: selected } },
      { method: 'PUT', path: ENFORCE_PATH, body: { value: true } },
      { method: 'PUT', path: SETTINGS_PATH, body: markerBody() },
    ];
  }

  // NOT NOW: the marker only. The trust list is not written at all (it stays ABSENT, which is not the
  // same thing as `[]`), and repo trust stays OFF.
  function dismissRequests() {
    return [{ method: 'PUT', path: SETTINGS_PATH, body: markerBody() }];
  }

  function markerBody() {
    const body = {};
    body[MARKER_KEY] = true;
    return body;
  }

  // Every request the CARD can make. Asserted (in the test) to name the enforcement flag in the confirm
  // plan and nowhere else.
  function planFor(action, rows) {
    return action === 'confirm' ? confirmRequests(rows) : dismissRequests();
  }

  // The SECTION's write, as DATA: one request — the WHOLE new list through the admin route — then a
  // re-read of the same candidates route the card uses. An unusable path is refused HERE, before any
  // request is made (`ok: false`, `requests: []`). It never names the enforcement flag: turning repo
  // trust on is the card's Confirm alone.
  function sectionPlan(payload, action) {
    const listed = normaliseList(payload && payload.listed);
    const type = action && action.type;
    if (type === 'add') {
      const root = String((action && action.root) || '').trim();
      if (!isAbsolutePath(root)) return { ok: false, error: 'absolute_path_required', requests: [] };
      return { ok: true, requests: writeRequests(listed.concat([root])) };
    }
    if (type === 'remove') {
      const root = String((action && action.root) || '');
      return { ok: true, requests: writeRequests(listed.filter(function (entry) { return entry !== root; })) };
    }
    if (type === 'addPath') {
      const path = String((action && action.path) || '').trim();
      if (!isAbsolutePath(path)) return { ok: false, error: 'absolute_path_required', requests: [] };
      return { ok: true, requests: writeRequests(listed.concat([path])) };
    }
    return { ok: false, error: 'unknown_action', requests: [] };
  }

  function writeRequests(list) {
    return [
      { method: 'PUT', path: TRUSTED_ROOTS_PATH, body: { value: normaliseList(list) } },
      { method: 'GET', path: CANDIDATES_PATH },
    ];
  }

  // --- DOM -----------------------------------------------------------------------------------------
  //
  // The card and the section own the elements they create: public/index.html is a boot snapshot at its
  // own file-size ceiling, so they mount themselves into the Setup panel rather than depending on new
  // markup there. Both are built once per page and re-rendered from the route's payload.

  // `create` builds the card AND the section; `mount` is the page's entry point — it builds them once
  // and loads the candidate list. A second call (a second SETUP.init) reuses the mounted pair instead of
  // stacking two.
  let mounted = null;
  function mount(deps) {
    if (!mounted) mounted = create(deps);
    if (mounted) mounted.load();
    return mounted;
  }

  function create(deps) {
    const document = deps.document;
    const fetchImpl = deps.fetch || (typeof fetch === 'function' ? fetch : null);
    const host = deps.host || document.getElementById('setup-section-advanced')
      || document.getElementById('setup-section-integrations')
      || document.getElementById('setup-panel');
    if (!host || typeof document.createElement !== 'function') return null;

    const card = document.createElement('div');
    card.className = 'card';
    card.id = CARD_ID;
    card.style.marginBottom = '12px';
    const message = document.createElement('div');
    message.className = 'error-msg';
    card.appendChild(message);

    const section = document.createElement('div');
    section.className = 'card';
    section.id = SECTION_ID;
    section.style.marginBottom = '12px';
    const sectionMessage = document.createElement('div');
    sectionMessage.className = 'error-msg';
    section.appendChild(sectionMessage);

    // The section first, then the card: each insert lands at the top of the panel, so the card ends up
    // above the section it belongs to.
    host.insertBefore(section, host.firstChild);
    host.insertBefore(card, host.firstChild);

    const state = { rows: [], payload: null, busy: false };

    function element(tag, className, text) {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    }

    function renderCard() {
      while (card.firstChild) card.removeChild(card.firstChild);
      card.appendChild(message);
      const heading = element('h2', null, 'Repository trust');
      if (needsAnswer(state.payload)) {
        // The Setup panel's own attention pill, beside the card title. `setup-method-badge warn` is the
        // class every other Setup card uses for "this wants the owner" (public/css/setup.css).
        const badge = element('span', 'setup-method-badge warn', 'Needs your answer');
        badge.id = NEEDS_ANSWER_ID;
        badge.style.marginLeft = '8px';
        heading.appendChild(badge);
      }
      card.appendChild(heading);
      if (needsAnswer(state.payload)) {
        // The copy names WHY repo trust is not on, so a migrated/upgraded home is not mistaken for a
        // fresh install that just has not been reached yet.
        card.appendChild(element('p', 'setup-repo-trust-migrated',
          'This home was migrated or upgraded, so repository trust is not ON yet — nothing is gated until '
          + 'you answer below.'));
      }
      card.appendChild(element('p', null,
        'CTM runs a repository\'s own configuration only from repositories you trust: a .ctm.json command '
        + 'and its landing gates, project hooks, project plugins. Tick the repositories this machine may run.'));
      card.appendChild(element('p', null,
        'Confirm turns repo trust ON: an unchecked repository stops running its .ctm.json commands and '
        + 'landing gates, its project hooks and its project plugins until you trust it here.'));
      card.appendChild(element('p', null,
        'To trust another repository later, use Trusted repos below: one click on Add, or paste its path.'));
      if (state.payload && state.payload.enforce === true) {
        card.appendChild(element('p', null,
          'Repo trust is already ON for this install — Confirm still records the list.'));
      }
      for (const row of state.rows) {
        const label = document.createElement('label');
        label.style.display = 'block';
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = row.checked === true;
        box.setAttribute('data-root', row.root);
        box.addEventListener('change', function () { row.checked = box.checked === true; });
        label.appendChild(box);
        label.appendChild(element('span', null, ' ' + row.root + ' (' + row.labels.join(', ') + ')'));
        card.appendChild(label);
      }
      const confirm = element('button', 'setup-btn', 'Confirm');
      confirm.addEventListener('click', function () { submit('confirm'); });
      card.appendChild(confirm);
      const dismiss = element('button', 'setup-btn setup-btn-secondary', 'Not now');
      dismiss.addEventListener('click', function () { submit('dismiss'); });
      card.appendChild(dismiss);
    }

    function detachCard() {
      if (card.parentNode) card.parentNode.removeChild(card);
    }

    // The section is a function of the payload alone (the card's rows carry tick state the section does
    // not show), so a write that updates the payload re-renders the section from the new list.
    function candidatesToAdd() {
      return buildRows(state.payload).filter(function (row) { return row.listed !== true; });
    }

    function renderSection() {
      while (section.firstChild) section.removeChild(section.firstChild);
      section.appendChild(sectionMessage);
      section.appendChild(element('h2', null, 'Trusted repos'));
      const enforceOn = Boolean(state.payload && state.payload.enforce === true);
      section.appendChild(element('p', null, enforceOn
        ? 'Repo trust is ON: only the repositories listed here may run their .ctm.json commands and '
          + 'landing gates, their project hooks and their project plugins.'
        : 'Repo trust is OFF — nothing is gated yet. Confirm on the Repository trust card turns it on.'));

      const listed = normaliseList(state.payload && state.payload.listed);
      section.appendChild(element('p', null, listed.length
        ? 'Trusted repositories'
        : 'No repositories are trusted yet.'));
      for (const root of listed) {
        const row = element('div', 'repo-trust-row');
        row.appendChild(element('span', null, root));
        const remove = element('button', 'setup-btn setup-btn-secondary', 'Remove');
        remove.setAttribute('data-root', root);
        remove.addEventListener('click', function () { submitSection({ type: 'remove', root: root }); });
        row.appendChild(remove);
        section.appendChild(row);
      }

      const addable = candidatesToAdd();
      if (addable.length) {
        section.appendChild(element('p', null, 'Known repositories that are not trusted yet'));
        for (const row of addable) {
          const line = element('div', 'repo-trust-row');
          line.appendChild(element('span', null, row.root + ' (' + row.labels.join(', ') + ')'));
          const add = element('button', 'setup-btn setup-btn-secondary', 'Add');
          add.setAttribute('data-root', row.root);
          add.addEventListener('click', function () { submitSection({ type: 'add', root: row.root }); });
          line.appendChild(add);
          section.appendChild(line);
        }
      }

      const field = element('label', 'repo-trust-add-path', 'Add a path');
      const input = document.createElement('input');
      input.type = 'text';
      input.value = '';
      input.setAttribute('placeholder', '/srv/checkouts/repo');
      field.appendChild(input);
      section.appendChild(field);
      const addPath = element('button', 'setup-btn setup-btn-secondary', 'Add path');
      addPath.addEventListener('click', function () { submitSection({ type: 'addPath', path: input.value }); });
      section.appendChild(addPath);
    }

    async function send(request) {
      if (request.method === 'GET') {
        return fetchImpl(request.path, { headers: { Accept: 'application/json' } });
      }
      return fetchImpl(request.path, {
        method: request.method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request.body),
      });
    }

    async function submit(action) {
      if (state.busy) return;
      state.busy = true;
      message.textContent = '';
      try {
        for (const request of planFor(action, state.rows)) {
          const res = await send(request);
          if (!res || res.ok !== true) throw new Error('request failed');
        }
        // The list, the flag and the marker were all just written, so the local copy can say so without
        // another route read — and the section below shows exactly the repositories the owner ticked.
        const selected = selectedRoots(state.rows);
        state.payload = { ...payloadWithList(state.payload, selected), answered: true, enforce: true };
        state.rows = buildRows(state.payload);
        detachCard();
        renderSection();
        if (typeof deps.onDone === 'function') deps.onDone();
      } catch (error) {
        void error; /* REPORT: the owner is told the answer was not stored; the card stays up */
        message.textContent = 'Could not store your answer. Nothing was trusted.';
      } finally {
        state.busy = false;
      }
    }

    // One section change: the whole new list through the admin route, then the candidates route again, so
    // what the section shows is what the server stored (never a locally-guessed list).
    async function submitSection(action) {
      if (state.busy) return null;
      const plan = sectionPlan(state.payload, action);
      sectionMessage.textContent = '';
      if (!plan.ok) {
        sectionMessage.textContent = PATH_REFUSAL;
        return plan;
      }
      state.busy = true;
      try {
        let payload = state.payload;
        for (const request of plan.requests) {
          const res = await send(request);
          if (!res || res.ok !== true) throw new Error('request failed');
          if (request.method === 'GET') payload = await res.json();
        }
        state.payload = payload;
        state.rows = buildRows(payload);
        renderSection();
        if (isVisible(payload)) renderCard();
      } catch (error) {
        void error; /* REPORT: the owner is told the list was not stored; the section keeps the old list */
        sectionMessage.textContent = 'Could not store the list. Nothing was changed.';
      } finally {
        state.busy = false;
      }
      return plan;
    }

    async function load() {
      try {
        const res = await fetchImpl(CANDIDATES_PATH, { headers: { Accept: 'application/json' } });
        const payload = res && res.ok === true ? await res.json() : null;
        state.payload = payload;
        if (!payload) {
          detachCard();
          if (section.parentNode) section.parentNode.removeChild(section);
          return;
        }
        state.rows = buildRows(payload);
        renderSection();
        if (isVisible(payload)) renderCard();
        else detachCard();
      } catch (error) {
        void error; /* REPORT: an unreadable candidate list shows nothing rather than something wrong */
        detachCard();
        if (section.parentNode) section.parentNode.removeChild(section);
      }
    }

    return {
      load: load,
      submit: submit,
      submitSection: submitSection,
      state: state,
      element: card,
      sectionElement: section,
      message: message,
      sectionMessage: sectionMessage,
    };
  }

  // Mount the card and the section after every SETUP.init (setup.js is size-frozen, so it has no call of
  // its own). Wrapping once is idempotent: a second hook leaves the first wrapper in place.
  function hookSetupInit(root) {
    const setup = root && root.SETUP;
    if (!setup || typeof setup.init !== 'function' || setup.init.repoTrustCardHooked) return false;
    const setupInit = setup.init;
    const initWithRepoTrustCard = function initWithRepoTrustCard() {
      const result = setupInit.apply(this, arguments);
      try {
        mount({ document: root.document, fetch: typeof root.fetch === 'function' ? root.fetch.bind(root) : null });
      } catch (error) {
        /* REPORT: the card and section are optional; a failure to mount them must never break Setup */
        if (root.console && typeof root.console.warn === 'function') root.console.warn('[setup] repo trust card did not mount', error);
      }
      return result;
    };
    initWithRepoTrustCard.repoTrustCardHooked = true;
    setup.init = initWithRepoTrustCard;
    return true;
  }

  return {
    CARD_ID: CARD_ID,
    SECTION_ID: SECTION_ID,
    NEEDS_ANSWER_ID: NEEDS_ANSWER_ID,
    CANDIDATES_PATH: CANDIDATES_PATH,
    MARKER_KEY: MARKER_KEY,
    TRUSTED_ROOTS_PATH: TRUSTED_ROOTS_PATH,
    ENFORCE_PATH: ENFORCE_PATH,
    needsAnswer: needsAnswer,
    isAbsolutePath: isAbsolutePath,
    normaliseList: normaliseList,
    selectedRoots: selectedRoots,
    payloadWithList: payloadWithList,
    buildRows: buildRows,
    isVisible: isVisible,
    confirmRequests: confirmRequests,
    dismissRequests: dismissRequests,
    planFor: planFor,
    sectionPlan: sectionPlan,
    sourceLabel: sourceLabel,
    create: create,
    mount: mount,
    hookSetupInit: hookSetupInit,
  };
});
