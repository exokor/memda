(function(root, factory) {
  var contract = root && root.MemdaMessageContract;
  if (!contract && typeof module === 'object' && module.exports) contract = require('./memda-message-contract');
  var api = factory(contract);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MemdaHistoryIntegrity = api;
})(typeof window !== 'undefined' ? window : globalThis, function(contract) {
  'use strict';

  var ROOT = ' root';
  var PAGE_BOUNDARY = ' older-history';
  var MEMDA_RUNTIME_PREFIX = contract.MEMDA_RUNTIME_PREFIX;

  function pageBoundaryFor(parentUuid) {
    return PAGE_BOUNDARY + ':' + String(parentUuid || '');
  }

  function clone(value) {
    try { return JSON.parse(JSON.stringify(value)); } catch (_) { return value; }
  }

  function idOf(message) {
    return String(message && (message.uuid || message.id || message.message_id || message.messageId) || '');
  }

  function parentOf(message) {
    if (!message) return '';
    if (message.displayParentUuid !== undefined) return String(message.displayParentUuid || '');
    return String(message.parentUuid || message.parent_uuid || '');
  }

  function timeOf(message) {
    var value = message && (message.timestamp || message.created_at || message.createdAt);
    if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
    var parsed = Date.parse(String(value || ''));
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function isConversation(message) {
    return !!message && (message.role === 'user' || message.role === 'assistant');
  }

  function isOrphanDiagnostic(message) {
    if (!message || message.role !== 'system' || timeOf(message) > 0) return false;
    var text = String(message.content || message.text || '');
    return !!message.runtimeDiagnostic
      || String(text).trimStart().startsWith(MEMDA_RUNTIME_PREFIX)
      || /^\s*\[Memda (?:error|aborted)\]/i.test(text);
  }

  function isContextDiagnostic(message) {
    var metadata = message && message.metadata;
    return !!(metadata && (metadata.contextSnapshot || metadata.contextGeneration));
  }

  function contextProjection(message, fallbackSnapshot) {
    if (message && isContextDiagnostic(message)) return clone(message);
    if (!fallbackSnapshot) return null;
    return {
      role: 'system',
      content: 'Provider context snapshot',
      timestamp: fallbackSnapshot.created_at || fallbackSnapshot.createdAt || '',
      metadata: { contextSnapshot: clone(fallbackSnapshot) },
    };
  }

  function ownerIdOf(message) {
    var metadata = message && message.metadata;
    return String(metadata && (
      metadata.ownerMessageUuid
      || metadata.owner_message_uuid
      || metadata.promptUuid
      || metadata.prompt_uuid
      || metadata.turnOwnerUuid
    ) || '');
  }

  function countCycles(parentOfNode) {
    var done = Object.create(null);
    var cycles = 0;
    Object.keys(parentOfNode).forEach(function(start) {
      if (done[start]) return;
      var path = [];
      var at = Object.create(null);
      var cursor = start;
      while (cursor && parentOfNode[cursor] && parentOfNode[cursor] !== ROOT
          && parentOfNode[cursor] !== PAGE_BOUNDARY && !done[cursor]) {
        if (Object.prototype.hasOwnProperty.call(at, cursor)) {
          cycles += 1;
          break;
        }
        at[cursor] = path.length;
        path.push(cursor);
        cursor = parentOfNode[cursor];
      }
      path.forEach(function(id) { done[id] = true; });
    });
    return cycles;
  }

  function buildConversationTree(messages, options) {
    options = options || {};
    var nodes = Object.create(null);
    var order = Object.create(null);
    var childrenOf = Object.create(null);
    var parentOfNode = Object.create(null);
    var roots = [];
    var conversations = [];
    var danglingParentCount = 0;
    var pageBoundaryCount = 0;

    messages.forEach(function(message, index) {
      if (!isConversation(message)) return;
      var id = idOf(message);
      if (!id || nodes[id]) return;
      nodes[id] = message;
      order[id] = index;
      conversations.push(message);
    });

    var previousId = '';
    conversations.forEach(function(message) {
      var id = idOf(message);
      var parent = parentOf(message);
      var hasDisplayParent = Object.prototype.hasOwnProperty.call(message, 'displayParentUuid');
      var hasResolvedRoot = hasDisplayParent
        && (message.displayParentUuid === '' || message.displayParentUuid === null);
      var effective;
      if (parent && nodes[parent]) effective = parent;
      else if (hasResolvedRoot) effective = ROOT;
      else if (hasDisplayParent && parent) {
        if (options.allowPageBoundary === true) {
          effective = pageBoundaryFor(parent);
          pageBoundaryCount += 1;
        } else {
          effective = ROOT;
          danglingParentCount += 1;
        }
      } else {
        effective = previousId || ROOT;
      }
      parentOfNode[id] = effective;
      if (!childrenOf[effective]) childrenOf[effective] = [];
      childrenOf[effective].push(id);
      if (effective === ROOT) roots.push(id);
      previousId = id;
    });

    Object.keys(childrenOf).forEach(function(parent) {
      childrenOf[parent].sort(function(left, right) {
        var timeDelta = timeOf(nodes[left]) - timeOf(nodes[right]);
        return timeDelta || order[left] - order[right];
      });
    });

    var cycleCount = countCycles(parentOfNode);
    var valid = danglingParentCount === 0 && cycleCount === 0;
    return {
      nodes: nodes,
      order: order,
      childrenOf: childrenOf,
      parentOf: parentOfNode,
      roots: roots,
      integrity: {
        valid: valid,
        reason: danglingParentCount > 0 ? 'dangling_display_parent'
          : (cycleCount > 0 ? 'projection_cycle' : ''),
        danglingParentCount: danglingParentCount,
        pageBoundaryCount: pageBoundaryCount,
        cycleCount: cycleCount,
      },
    };
  }

  function newestLeaf(tree, requestedHead) {
    if (!tree || !tree.nodes) return '';
    if (requestedHead && tree.nodes[requestedHead]) return String(requestedHead);
    var best = '';
    Object.keys(tree.nodes).forEach(function(id) {
      var children = tree.childrenOf[id] || [];
      if (children.length) return;
      if (!best || timeOf(tree.nodes[id]) > timeOf(tree.nodes[best])
          || (timeOf(tree.nodes[id]) === timeOf(tree.nodes[best]) && tree.order[id] > tree.order[best])) {
        best = id;
      }
    });
    return best;
  }

  function pathFromHead(tree, head) {
    var result = [];
    var seen = Object.create(null);
    var cursor = head;
    while (cursor && tree.nodes[cursor] && !seen[cursor]) {
      seen[cursor] = true;
      result.push(tree.nodes[cursor]);
      cursor = tree.parentOf[cursor];
      if (cursor === ROOT) cursor = '';
    }
    return result.reverse();
  }

  function attachOwnedActivity(path, auditEvents) {
    var onPath = Object.create(null);
    path.forEach(function(message) { onPath[idOf(message)] = true; });
    var activities = Object.create(null);
    auditEvents.forEach(function(message) {
      if (isConversation(message)) return;
      var owner = ownerIdOf(message);
      if (!owner || !onPath[owner]) return;
      if (!activities[owner]) activities[owner] = [];
      activities[owner].push(message);
    });
    var result = [];
    path.forEach(function(message) {
      result.push(message);
      var owned = activities[idOf(message)] || [];
      owned.sort(function(left, right) { return timeOf(left) - timeOf(right); });
      Array.prototype.push.apply(result, owned);
    });
    return result;
  }

  function buildMemdaHistoryState(messages, options) {
    options = options || {};
    var source = Array.isArray(messages) ? messages : [];
    var cloned = source.map(clone);
    var diagnosticEvents = cloned.filter(function(message) {
      return isOrphanDiagnostic(message) || isContextDiagnostic(message);
    });
    var auditEvents = cloned.filter(function(message) {
      return !isOrphanDiagnostic(message) && !isContextDiagnostic(message);
    });
    var tree = buildConversationTree(auditEvents, {
      allowPageBoundary: options.hasOlder === true,
    });
    var head = newestLeaf(tree, options.headUuid);
    var activePath = pathFromHead(tree, head);
    var activeBranchMessages = tree.integrity.valid
      ? attachOwnedActivity(activePath, auditEvents)
      : auditEvents.slice();
    var contextSnapshot = options.contextSnapshot && typeof options.contextSnapshot === 'object'
      ? clone(options.contextSnapshot)
      : null;
    var contextMessages = cloned.filter(isContextDiagnostic).map(function(message) {
      return contextProjection(message, null);
    });
    if (!contextMessages.length && contextSnapshot) {
      contextMessages.push(contextProjection(null, contextSnapshot));
    }
    if (!contextMessages.length) contextMessages = activeBranchMessages;

    return {
      auditEvents: auditEvents,
      diagnosticEvents: diagnosticEvents,
      branchGraph: tree,
      activeHeadUuid: head,
      activeBranchMessages: activeBranchMessages,
      contextSnapshot: contextSnapshot,
      contextMessages: contextMessages,
      integrity: tree.integrity,
      counts: {
        events: cloned.length,
        auditEvents: auditEvents.length,
        diagnostics: diagnosticEvents.length,
        prompts: auditEvents.filter(function(message) { return message.role === 'user'; }).length,
        rootBranches: tree.roots.length,
        activeBranchMessages: activeBranchMessages.filter(isConversation).length,
        contextMessages: contextMessages.length,
      },
    };
  }

  function projectHistoryView(state, view) {
    if (!state) return [];
    if (view === 'branch') return state.activeBranchMessages || [];
    if (view === 'context') return state.contextMessages || [];
    return state.auditEvents || [];
  }

  function contextPolicyForEdit(options) {
    options = options || {};
    if (options.freshContext === true) return 'fresh_context';
    return options.parentUuid ? 'inherit_parent_context' : 'inherit_session_checkpoint';
  }

  return {
    ROOT: ROOT,
    PAGE_BOUNDARY: PAGE_BOUNDARY,
    MEMDA_RUNTIME_PREFIX: MEMDA_RUNTIME_PREFIX,
    buildMemdaHistoryState: buildMemdaHistoryState,
    contextPolicyForEdit: contextPolicyForEdit,
    projectHistoryView: projectHistoryView,
  };
});
