'use strict';

// New Session agent-availability — rules for a WSL/Firefox first run,
// extracted out of public/js/new-session-agent-grid.js
// so that grid's own factory returns inside its own-lines budget (lint/file-size.config.json +
// ../../tools/function-size-lint.js: 200 own-lines, measured without nested function bodies).
//
// The wrong default. On a box where none of the PATH-probed CLIs is installed, the New Session
// modal opened with `Claude Code` pre-selected (index.html showNewSessionModal's own `claude:`
// default) while its card was marked `not-detected`. The user's first Create could only fail. The
// DEFAULT selection now skips not-detected / not-available cards — the first card the box really
// detected, else Shell Terminal — while a card the operator clicked themselves is kept, and gets an
// inline reason naming the CLI BEFORE Create.
//
// The invisible failure. A create refused because the chosen agent CLI is missing
// (`launch_cli_unavailable`, lib/launch-plan-worker.js#cliUnavailableBlockReason) or turned off in
// Settings (`agent_disabled`, a sibling setting) reached the browser console only: the modal had
// already closed, and the pending-create toast still said "Starting …". `handleCreateRefusal()` turns
// that frame into a visible error naming the agent; index.html's websocket `error` case calls it.
//
// Two rules the trial itself established, kept next to the code that owes them:
//   * Unknown != Dead — an unreadable availability payload (null: the read failed) reports
//     nothing missing, so the modal's own default stands and no reason is invented. The same holds
//     for a card with no `detect` key (memda/dsh): it was never probed, so it is never "missing".
//   * One agent vocabulary — the card table is the grid's (AGENT_DEFS, exported as
//     `NewSessionAgentGrid._agentDefs`). This module READS it at call time rather than keeping a
//     second copy to drift, exactly the guarded cross-module read the grid itself does for
//     `root.state` / `root.CtmModelPicker`. Without the grid (or without this module) every name
//     falls back to the raw agent word — never a throw.
//
// Why the host primitives are not here: three shipped test files evaluate
// public/js/new-session-agent-grid.js ALONE in a vm realm
// (new-session-agent-grid-remote-dsh, dsh-delegate-tab, agent-cli-cache-preference), so that file
// must keep working with no second script loaded. It therefore keeps `agentAvailability` /
// `_agentDisabledInSettings` / `_dshMissingOnMachine` (the host facts and the per-machine dsh rule)
// and builds ONE `env` per render, handed to `bind(env)`:
//   env = { defs, agents, remote, availability(agents, detectKey), disabled(def, agents),
//           dshMissing(def), machineName() }
// Nothing in this module reads a global of its own; a realm without the grid's env keeps the pre-fix
// behaviour (the grid's guarded lookup returns null — no default move, no inline reason, no throw).
//
// Also fixed in public/index.html's createTerminal key handler: the copy
// arm compared `e.key === 'c'` while a browser reports the SHIFTED character (`'C'`) whenever Shift is
// held, so Ctrl+Shift+C never copied on Firefox/Windows. Both copy arms now compare case-insensitively
// — an in-place edit of the existing comparison lines, because index.html sits at its file-size freeze
// (39451) and may not grow so much as a comment. tests/terminal-copy-shift-key.test.js carries the
// full rationale and the regression pins.
//
//@provides: NewSessionAgentAvailability
//@needs: toast

(function (root) {
  function _doc() {
    return root && root.document ? root.document : null;
  }

  function _el(id) {
    var doc = _doc();
    return doc ? doc.getElementById(id) : null;
  }

  // The card table, at CALL time: the caller's own list when it passes one (the grid's render), else
  // the grid's public table. An empty list is not an error — it just names nothing.
  function _cardDefs(defs) {
    if (Array.isArray(defs)) return defs;
    var grid = root && root.NewSessionAgentGrid;
    return grid && Array.isArray(grid._agentDefs) ? grid._agentDefs : [];
  }

  function defForId(defs, id) {
    var list = _cardDefs(defs);
    for (var i = 0; i < list.length; i += 1) {
      if (list[i] && list[i].id === id) return list[i];
    }
    return null;
  }

  // The `hostMissing` rule, as a predicate: the CLI answered the PATH probe and was absent.
  // A card the owner turned off is NOT missing (it was found — the switch is what blocks it), and a
  // card with no `detect` key was never probed at all, so neither counts as missing here.
  function hostMissing(env, def) {
    if (!def || !def.detect) return false;
    if (env.disabled(def, env.agents)) return false;
    return env.availability(env.agents, def.detect).available === false;
  }

  // The first card the box positively DETECTED (its CLI answered the PATH probe), else Shell
  // Terminal — the one surface that is always on the box. A never-probed card (memda/dsh: no `detect`
  // key) is NOT a detected agent, so a box that has none of the probed CLIs starts on the shell rather
  // than on another CLI that may also be absent (the grid never invents a "present").
  function defaultAgentId(env) {
    var list = _cardDefs(env.defs);
    for (var i = 0; i < list.length; i += 1) {
      var def = list[i];
      if (!def || !def.detect) continue;
      if (env.remote && env.dshMissing(def)) continue;
      if (env.disabled(def, env.agents)) continue;
      if (env.availability(env.agents, def.detect).available === false) continue;
      return def.id;
    }
    return 'shell:';
  }

  // Replace the current selection with the default when it names no card at all, or names a card
  // this box does not have. An unknown availability payload (agents === null: the read failed) reports
  // nothing missing, so the modal's own default stands (Unknown != Dead).
  function defaultReplacesSelection(env, selected) {
    var def = defForId(env.defs, selected);
    return !def || hostMissing(env, def);
  }

  // "this card will not run here", in one line, visible BEFORE Create. The WSL first-run user
  // only ever saw the server's refusal in the browser console, after the modal had closed.
  function missingAgentReason(env, def) {
    if (env.disabled(def, env.agents)) {
      return def.name + ' is turned off in Settings on this machine, so a ' + def.name
        + ' session cannot start. Re-enable it in Settings, or pick another agent.';
    }
    var availability = env.availability(env.agents, def.detect);
    return def.name + ' is not detected on this machine — the `' + def.detect + '` command was not found on PATH'
      + (availability.path ? ' (' + availability.path + ')' : '')
      + '. Creating a ' + def.name + ' session will fail; pick another agent, or install it and reopen this dialog.';
  }

  // The inline reason lives next to the grid. index.html does NOT ship the element (it is at its
  // file-size freeze), so it is built here on first use — the same shape _ensureDshModelRow uses in
  // the grid. No element to hang it on, no DOM write — never throws.
  function _agentHintEl() {
    var hint = _el('ns-agent-hint');
    if (hint) return hint;
    var hidden = _el('ns-agent');
    var doc = _doc();
    if (!hidden || !hidden.parentNode || !doc) return null;
    hint = doc.createElement('div');
    hint.id = 'ns-agent-hint';
    hint.className = 'ns-agent-hint';
    hint.setAttribute('role', 'status');
    // The page ships no stylesheet rule for this element (the markup it replaced carried the same
    // inline style), so the warning block matches the worktree warnings' own shape (index.html's worktree-warning block).
    hint.style.cssText = 'display:none;margin:8px 0 0;padding:8px 12px;background:rgba(224,175,104,0.08);'
      + 'border-left:3px solid var(--yellow,#e0af68);border-radius:0 4px 4px 0;font-size:12px;'
      + 'color:var(--fg-dim,#a9b1d6);line-height:1.5;';
    hidden.parentNode.insertBefore(hint, hidden.nextSibling);
    return hint;
  }

  function renderHint(env, value) {
    var hint = _agentHintEl();
    if (!hint) return null;
    var def = defForId(env.defs, value);
    var text = '';
    if (def && env.remote && env.dshMissing(def)) {
      text = def.name + ' is not installed on ' + env.machineName()
        + '. Pick another agent, or run this session on this machine.';
    } else if (hostMissing(env, def)) {
      text = missingAgentReason(env, def);
    }
    hint.textContent = text;
    hint.style.display = text ? '' : 'none';
    return hint;
  }

  // The display name of an agent id or card value ('claude:' / 'claude' / 'dsh'). Falls back to the
  // raw word so a message never reads "the  session".
  function agentDisplayName(value, defs) {
    var id = String(value || '').replace(/:$/, '');
    var def = defForId(defs, id) || defForId(defs, id + ':');
    return def ? def.name : (id || 'agent');
  }

  // The create refusals that mean "this box cannot run the agent you picked". The server's frame
  // carries a code and ONE generic line — no agent, no id — so the surface that owns the agent
  // vocabulary names the agent here.
  var CREATE_AGENT_BLOCK_CODES = { launch_cli_unavailable: true, agent_disabled: true };

  function createRefusalMessage(msg, value, defs) {
    var id = String(value || '').replace(/:$/, '');
    var def = defForId(defs, id) || defForId(defs, id + ':');
    var label = def ? def.name : (id || 'agent');
    var cli = (def && def.detect) ? def.detect : id;
    if (String((msg && msg.code) || '') === 'agent_disabled') {
      return label + ' is turned off in Settings on this machine, so the session could not start. '
        + 'Re-enable ' + label + ' in Settings, or pick another agent in New Session.';
    }
    return 'The ' + label + ' session could not start — the `' + cli + '` command is not installed on '
      + 'this machine (or not on PATH). Pick another agent in New Session, or install ' + label + ' and retry.';
  }

  /** public/index.html's websocket `error` case calls this for every error frame; true when the frame
   *  was a create refusal this surface displayed (the caller then skips its console-only path). */
  function handleCreateRefusal(msg) {
    var code = String((msg && msg.code) || '');
    if (!CREATE_AGENT_BLOCK_CODES[code]) return false;
    if (typeof root.toast !== 'function') return false;
    var hidden = _el('ns-agent');
    root.toast(createRefusalMessage(msg, (hidden && hidden.value) || '', null), {
      type: 'error',
      title: 'Agent unavailable',
      key: 'create-agent-unavailable:' + code,
    });
    return true;
  }

  // The seam the grid calls once per render (`_availability(agents, remote)` in
  // public/js/new-session-agent-grid.js): the same rules with its card table and host primitives
  // already applied. The grid passes them because it must stay runnable with no second script loaded.
  //
  // `nextSelection` is the ONE call a render makes: `null` = leave the selection alone, else the agent
  // the modal should start on. `opts.retired` is the grid's own per-machine dsh / enable-switch rule
  // (it owns those primitives); `opts.userPicked` is the operator's own click.
  function nextSelection(env, selected, opts) {
    var picked = opts || {};
    if (picked.retired) return defaultAgentId(env);
    if (!picked.userPicked && defaultReplacesSelection(env, selected)) return defaultAgentId(env);
    return null;
  }

  function bind(env) {
    var bound = env || {};
    return {
      nextSelection: function(selected, opts) { return nextSelection(bound, selected, opts); },
      defaultAgentId: function() { return defaultAgentId(bound); },
      defaultReplacesSelection: function(selected) { return defaultReplacesSelection(bound, selected); },
      missingAgentReason: function(def) { return missingAgentReason(bound, def); },
      renderHint: function(value) { return renderHint(bound, value); },
    };
  }

  // Moved VERBATIM out of public/index.html (which is at its file-size freeze): the agents whose
  // sessions run in a code workspace. index.html keeps a one-line delegator under the old name
  // `_nsAgentUsesCodeWorkspace`, so its own call site is unchanged.
  function agentUsesCodeWorkspace() {
    var hidden = _el('ns-agent');
    var val = (hidden && hidden.value) || 'claude:';
    var agent = String(val).replace(/:$/, '');
    return ['claude', 'codex', 'gemini', 'memda', 'dsh'].indexOf(agent) !== -1;
  }

  root.NewSessionAgentAvailability = {
    bind: bind,
    agentUsesCodeWorkspace: agentUsesCodeWorkspace,
    // The visible half of an agent-availability create refusal, and the name lookup it uses.
    handleCreateRefusal: handleCreateRefusal,
    createRefusalMessage: createRefusalMessage,
    agentDisplayName: agentDisplayName,
    // The default-selection rules and the inline reason, for tests that own the env the grid
    // builds (`bind` above is the production seam; these are the same functions unbound).
    nextSelection: nextSelection,
    defaultAgentId: defaultAgentId,
    defaultReplacesSelection: defaultReplacesSelection,
    missingAgentReason: missingAgentReason,
    renderHint: renderHint,
    hostMissing: hostMissing,
    defForId: defForId,
    _createAgentBlockCodes: CREATE_AGENT_BLOCK_CODES,
  };
})(typeof window !== 'undefined' ? window : globalThis);
