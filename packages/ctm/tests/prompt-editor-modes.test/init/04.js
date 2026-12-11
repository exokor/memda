'use strict';
const S = require('../state');
const createPrompt = require('../parts/01-create-prompt');
const assert = require('node:assert');



S.describe('Prompt Editor import and backup continuations retain the Root owner', () => {
  S.it('clears a direct A backup mutation status on Root retirement and publishes fresh B status', async t => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('pe-direct-backup-status-A', 900);
    const state = createPrompt.createPreferenceTestState();
    let owner = 'A';
    const backupNames = { A: 'task-manager-A-private-backup.db', B: 'task-manager-B-private-backup.db' };
    const harness = createPrompt.createPromptImportBackupHarness(fixture, state, ['createManualBackup'], {
      currentView: 'backups',
      promptAnswers: ['A label', 'B label'],
      respond: request => {
        const expectedLabel = owner === 'A' ? 'A label' : 'B label';
        assert.deepEqual(request, {
          path: '/backups', method: 'POST', body: JSON.stringify({ label: expectedLabel }),
        });
        return createPrompt.jsonResponse({ backupName: backupNames[owner] });
      },
    });
    const status = harness.nodes['pe-backup-status'];
    const unrelatedNode = harness.nodes['pe-conv-list'];
    unrelatedNode.innerHTML = 'unrelated pane remains intact';
    t.after(() => {
      fixture.runtime.invalidate();
      harness.timerQueue.clearAll();
    });

    const ownerA = await createPrompt.preparePromptImportBackupOwner(fixture, harness.context,
      'pe-direct-backup-status-A', 900, createPrompt.promptImportBackupStateTargets('backups'));
    assert.equal(await harness.context.createManualBackup(), true);
    assert.deepEqual(harness.requests, [{
      path: '/backups', method: 'POST', body: JSON.stringify({ label: 'A label' }),
    }], 'A uses the actual manual-backup POST with its captured prompt answer');
    assert.equal(harness.effects.backupReloads, 1,
      'the existing external loadBackups spy records exactly one reload without publishing pane data');
    assert.match(status.textContent, /task-manager-A-private-backup\.db/);
    assert.equal(fixture.window.CTMRootPrivateAccess.isCurrent(ownerA.lease), true);

    fixture.runtime.invalidate();
    assert.equal(status.textContent, '', 'Root retirement clears the direct A-owned mutation status');
    assert.equal(fixture.window.CTMRootPrivateAccess.capture(), null);
    assert.equal(unrelatedNode.innerHTML, 'unrelated pane remains intact');

    owner = 'B';
    const ownerB = await createPrompt.preparePromptImportBackupOwner(fixture, harness.context,
      'pe-direct-backup-status-B', 901, createPrompt.promptImportBackupStateTargets('backups'));
    assert.equal(await harness.context.createManualBackup(), true);
    assert.deepEqual(harness.requests, [
      { path: '/backups', method: 'POST', body: JSON.stringify({ label: 'A label' }) },
      { path: '/backups', method: 'POST', body: JSON.stringify({ label: 'B label' }) },
    ]);
    assert.equal(harness.effects.backupReloads, 2,
      'the external reload spy sees the B completion without becoming an actual backup-list publisher');
    assert.match(status.textContent, /task-manager-B-private-backup\.db/);
    assert.doesNotMatch(status.textContent, /task-manager-A-private-backup\.db/);
    assert.equal(fixture.window.CTMRootPrivateAccess.isCurrent(ownerB.lease), true);
  });

  S.it('retires only A-owned backup nodes and publishes B into replacement nodes', async t => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('pe-pane-boundary-A', 910);
    const state = createPrompt.createPreferenceTestState();
    let owner = 'A';
    const harness = createPrompt.createPromptImportBackupHarness(fixture, state, ['loadBackups'], {
      currentView: 'backups',
      respond: request => {
        assert.deepEqual(request, { path: '/backups', method: 'GET', body: null });
        const backups = owner === 'A'
          ? [{ name: 'task-manager-A boundary.db', size: 2048, hasImages: false, createdAt: '2026-10-01T00:00:00Z' }]
          : [
            { name: 'task-manager-B current-one.db', size: 2048, hasImages: false, createdAt: '2026-10-01T00:00:00Z' },
            { name: 'task-manager-B current-two.db', size: 4096, hasImages: true, createdAt: '2026-10-02T00:00:00Z' },
          ];
        return createPrompt.jsonResponse({ backups });
      },
    });
    t.after(() => {
      fixture.runtime.invalidate();
      harness.timerQueue.clearAll();
    });

    const ownerA = await createPrompt.preparePromptImportBackupOwner(fixture, harness.context,
      'pe-pane-boundary-A', 910, createPrompt.promptImportBackupStateTargets('backups'));
    assert.equal(await harness.context.loadBackups(), true);
    const originalList = harness.nodes['pe-backup-list'];
    const originalStatus = harness.nodes['pe-backup-status'];
    assert.match(originalList.innerHTML, /A boundary/);
    assert.equal(originalStatus.textContent, '1 backup(s)');
    const replacementList = { innerHTML: 'replacement list sentinel', style: {} };
    const replacementStatus = { textContent: 'replacement status sentinel', style: {} };
    harness.nodes['pe-backup-list'] = replacementList;
    harness.nodes['pe-backup-status'] = replacementStatus;

    fixture.runtime.invalidate();
    assert.equal(replacementList.innerHTML, 'replacement list sentinel',
      'retiring A cannot clear the same pane IDs after their nodes have been replaced');
    assert.equal(replacementStatus.textContent, 'replacement status sentinel');
    assert.equal(harness.context._peContentLifetime.actionContextCurrent(ownerA.actionContext), false);

    owner = 'B';
    const ownerB = await createPrompt.preparePromptImportBackupOwner(fixture, harness.context,
      'pe-pane-boundary-B', 911, createPrompt.promptImportBackupStateTargets('backups'));
    assert.equal(await harness.context.loadBackups(), true);
    assert.match(replacementList.innerHTML, /B current-one/);
    assert.match(replacementList.innerHTML, /B current-two/);
    assert.equal(replacementStatus.textContent, '2 backup(s)');
    assert.equal(harness.context._peContentLifetime.actionContextCurrent(ownerB.actionContext), true);
    assert.equal(harness.context._peContentLifetime.actionContextCurrent(ownerA.actionContext), false,
      'the old captured A action remains retired after B publishes');
  });

  S.it('reports a failed A pane clear once, clears its other node, and permits B publication', async t => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('pe-pane-clear-A', 920);
    const state = createPrompt.createPreferenceTestState();
    let owner = 'A';
    let failEmptyListClear = true;
    const cleanupPhases = [];
    const harness = createPrompt.createPromptImportBackupHarness(fixture, state, ['loadBackups'], {
      currentView: 'backups',
      reportCleanupFailure: phase => cleanupPhases.push(phase),
      respond: request => {
        assert.deepEqual(request, { path: '/backups', method: 'GET', body: null });
        const backups = owner === 'A'
          ? [{ name: 'task-manager-A cleanup.db', size: 2048, hasImages: false, createdAt: '2026-10-01T00:00:00Z' }]
          : [{ name: 'task-manager-B restored.db', size: 3072, hasImages: false, createdAt: '2026-10-02T00:00:00Z' }];
        return createPrompt.jsonResponse({ backups });
      },
    });
    const originalList = harness.nodes['pe-backup-list'];
    const originalListDescriptor = Object.getOwnPropertyDescriptor(originalList, 'innerHTML');
    const unrelatedNode = harness.nodes['pe-conv-list'];
    unrelatedNode.innerHTML = 'unrelated pane remains intact';
    t.after(() => {
      fixture.runtime.invalidate();
      harness.timerQueue.clearAll();
      Object.defineProperty(originalList, 'innerHTML', originalListDescriptor);
    });

    const ownerA = await createPrompt.preparePromptImportBackupOwner(fixture, harness.context,
      'pe-pane-clear-A', 920, createPrompt.promptImportBackupStateTargets('backups'));
    assert.equal(await harness.context.loadBackups(), true);
    const publishedA = originalList.innerHTML;
    assert.match(publishedA, /A cleanup/);
    const status = harness.nodes['pe-backup-status'];
    let listHtml = publishedA;
    Object.defineProperty(originalList, 'innerHTML', {
      configurable: true,
      enumerable: true,
      get() { return listHtml; },
      set(value) {
        if (failEmptyListClear && value === '') throw new Error('controlled empty-list clear failure');
        listHtml = String(value);
      },
    });

    fixture.runtime.invalidate();
    assert.equal(fixture.window.CTMRootPrivateAccess.capture(), null, 'A Root lease is retired');
    assert.equal(originalList.innerHTML, publishedA, 'the controlled throwing clear leaves the A node unchanged');
    assert.equal(status.textContent, '', 'retirement still clears the captured status node');
    assert.deepEqual(cleanupPhases, ['pane_clear_failed'], 'the existing cleanup reporter emits one bounded phase');
    assert.equal(unrelatedNode.innerHTML, 'unrelated pane remains intact');
    assert.equal(harness.context._peContentLifetime.actionContextCurrent(ownerA.actionContext), false);

    failEmptyListClear = false;
    owner = 'B';
    const ownerB = await createPrompt.preparePromptImportBackupOwner(fixture, harness.context,
      'pe-pane-clear-B', 921, createPrompt.promptImportBackupStateTargets('backups'));
    assert.equal(await harness.context.loadBackups(), true);
    assert.match(originalList.innerHTML, /B restored/);
    assert.equal(status.textContent, '1 backup(s)');
    assert.equal(harness.context._peContentLifetime.actionContextCurrent(ownerB.actionContext), true);
    assert.equal(harness.context._peContentLifetime.actionContextCurrent(ownerA.actionContext), false);
    assert.deepEqual(cleanupPhases, ['pane_clear_failed'], 'B publication does not duplicate A cleanup reporting');
  });

  S.it('does not let a held A conversation import toast or reload B', async t => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('pe-import-A', 901);
    const state = createPrompt.createPreferenceTestState();
    const held = createPrompt.makeHeldNativeJson({ imported: 3 });
    const harness = createPrompt.createPromptImportBackupHarness(fixture, state, ['importConversations'], {
      currentView: 'conversations',
      respond: request => {
        assert.deepEqual(request, { path: '/conversations/import', method: 'POST', body: null });
        return held.response;
      },
    });
    let pendingA;
    let observedA;
    t.after(async () => {
      fixture.runtime.invalidate();
      held.release();
      if (pendingA) await pendingA.catch(() => {});
      harness.timerQueue.clearAll();
    });

    const ownerA = await createPrompt.preparePromptImportBackupOwner(fixture, harness.context,
      'pe-import-A', 901, createPrompt.promptImportBackupStateTargets('import'));
    pendingA = harness.context.importConversations();
    observedA = createPrompt.observePromptImportBackupAction(pendingA);
    await held.bodyStarted;
    assert.deepEqual(harness.requests, [{ path: '/conversations/import', method: 'POST', body: null }],
      'the already-dispatched A import remains an independent server request');

    fixture.setIdentity('pe-import-B', 902);
    assert.equal(await fixture.window.CTMRootPrivateAccess.verifyCurrent(ownerA.actionContext.owner.lease), false,
      'the original A lease observes the raw B identity before B is prepared');
    const ownerB = await createPrompt.preparePromptImportBackupOwner(fixture, harness.context,
      'pe-import-B', 902, createPrompt.promptImportBackupStateTargets('import'));
    const bSentinels = createPrompt.setPromptImportBackupOwnerSentinels(harness, 'import');
    const toastCount = harness.effects.toasts.length;
    const reloadCount = harness.effects.conversationReloads;
    assert.equal(ownerA.preferenceOwner.isCurrent(), false);
    assert.equal(harness.context._peContentLifetime.actionContextCurrent(ownerA.actionContext), false);
    assert.equal(harness.context._peContentLifetime.actionContextCurrent(ownerB.actionContext), true);

    held.release();
    const completion = await observedA;
    await pendingA;
    assert.equal(completion.status, 'fulfilled');
    createPrompt.assertPromptImportBackupOwnerSentinels(harness, 'import', bSentinels);
    assert.equal(harness.effects.toasts.length, toastCount, 'A import completion cannot toast into B');
    assert.equal(harness.effects.conversationReloads, reloadCount, 'A import completion cannot reload B conversations');
    assert.deepEqual(harness.requests, [{ path: '/conversations/import', method: 'POST', body: null }]);
  });

  S.it('does not let a held A backup-list read replace B list/status or report a stale error', async t => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('pe-backup-list-A', 911);
    const state = createPrompt.createPreferenceTestState();
    const held = createPrompt.makeHeldNativeJson({ backups: [{ name: 'task-manager-A-stale.db', size: 2048, hasImages: false, createdAt: '2026-10-01T00:00:00Z' }] });
    const harness = createPrompt.createPromptImportBackupHarness(fixture, state, ['loadBackups'], {
      currentView: 'backups',
      respond: request => {
        assert.deepEqual(request, { path: '/backups', method: 'GET', body: null });
        return held.response;
      },
    });
    let pendingA;
    let observedA;
    t.after(async () => {
      fixture.runtime.invalidate();
      held.release();
      if (pendingA) await pendingA.catch(() => {});
      harness.timerQueue.clearAll();
    });

    const ownerA = await createPrompt.preparePromptImportBackupOwner(fixture, harness.context,
      'pe-backup-list-A', 911, createPrompt.promptImportBackupStateTargets('backups'));
    pendingA = harness.context.loadBackups();
    observedA = createPrompt.observePromptImportBackupAction(pendingA);
    await held.bodyStarted;
    assert.deepEqual(harness.requests, [{ path: '/backups', method: 'GET', body: null }]);

    fixture.setIdentity('pe-backup-list-B', 912);
    assert.equal(await fixture.window.CTMRootPrivateAccess.verifyCurrent(ownerA.actionContext.owner.lease), false,
      'the original A lease observes the raw B identity before B is prepared');
    const ownerB = await createPrompt.preparePromptImportBackupOwner(fixture, harness.context,
      'pe-backup-list-B', 912, createPrompt.promptImportBackupStateTargets('backups'));
    const bSentinels = createPrompt.setPromptImportBackupOwnerSentinels(harness, 'backups');
    const toastCount = harness.effects.toasts.length;
    const errorCount = harness.effects.errors.length + harness.effects.paneErrors.length;
    assert.equal(ownerA.preferenceOwner.isCurrent(), false);
    assert.equal(harness.context._peContentLifetime.actionContextCurrent(ownerA.actionContext), false);
    assert.equal(harness.context._peContentLifetime.actionContextCurrent(ownerB.actionContext), true);

    held.release();
    const completion = await observedA;
    await pendingA;
    assert.equal(completion.status, 'fulfilled');
    createPrompt.assertPromptImportBackupOwnerSentinels(harness, 'backups', bSentinels);
    assert.equal(harness.effects.toasts.length, toastCount, 'a successful stale GET does not report an error');
    assert.equal(harness.effects.errors.length + harness.effects.paneErrors.length, errorCount,
      'A cannot report a stale backup-load error into B');
    assert.deepEqual(harness.requests, [{ path: '/backups', method: 'GET', body: null }]);
  });

  S.it('does not let a held A manual backup completion change B status, toast, or reload backups', async t => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('pe-manual-backup-A', 921);
    const state = createPrompt.createPreferenceTestState();
    const held = createPrompt.makeHeldNativeJson({ backupName: 'task-manager-A-manual.db' });
    const harness = createPrompt.createPromptImportBackupHarness(fixture, state, ['createManualBackup', 'loadBackups'], {
      currentView: 'backups',
      promptAnswers: ['A manual label'],
      respond: request => {
        if (request.path === '/backups' && request.method === 'POST') {
          assert.deepEqual(request, {
            path: '/backups', method: 'POST', body: JSON.stringify({ label: 'A manual label' }),
          });
          return held.response;
        }
        if (request.path === '/backups' && request.method === 'GET') {
          return createPrompt.jsonResponse({ backups: [{ name: 'task-manager-A-stale-reload.db', size: 1024, hasImages: false, createdAt: '2026-10-01T00:00:00Z' }] });
        }
        throw new Error(`unexpected manual-backup fixture route: ${request.method} ${request.path}`);
      },
    });
    let pendingA;
    let observedA;
    t.after(async () => {
      fixture.runtime.invalidate();
      held.release();
      if (pendingA) await pendingA.catch(() => {});
      harness.timerQueue.clearAll();
    });

    const ownerA = await createPrompt.preparePromptImportBackupOwner(fixture, harness.context,
      'pe-manual-backup-A', 921, createPrompt.promptImportBackupStateTargets('backups'));
    pendingA = harness.context.createManualBackup();
    observedA = createPrompt.observePromptImportBackupAction(pendingA);
    await held.bodyStarted;
    assert.deepEqual(harness.requests, [{
      path: '/backups', method: 'POST', body: JSON.stringify({ label: 'A manual label' }),
    }]);

    fixture.setIdentity('pe-manual-backup-B', 922);
    assert.equal(await fixture.window.CTMRootPrivateAccess.verifyCurrent(ownerA.actionContext.owner.lease), false,
      'the original A lease observes the raw B identity before B is prepared');
    const ownerB = await createPrompt.preparePromptImportBackupOwner(fixture, harness.context,
      'pe-manual-backup-B', 922, createPrompt.promptImportBackupStateTargets('backups'));
    const bSentinels = createPrompt.setPromptImportBackupOwnerSentinels(harness, 'backups');
    const toastCount = harness.effects.toasts.length;
    const reloadCount = harness.backupLoadPromises.length;
    assert.equal(ownerA.preferenceOwner.isCurrent(), false);
    assert.equal(harness.context._peContentLifetime.actionContextCurrent(ownerA.actionContext), false);
    assert.equal(harness.context._peContentLifetime.actionContextCurrent(ownerB.actionContext), true);

    held.release();
    const completion = await observedA;
    await pendingA;
    await Promise.all(harness.backupLoadPromises.slice(reloadCount));
    assert.equal(completion.status, 'fulfilled');
    createPrompt.assertPromptImportBackupOwnerSentinels(harness, 'backups', bSentinels);
    assert.equal(harness.effects.toasts.length, toastCount, 'A cannot toast a backup completion into B');
    assert.equal(harness.backupLoadPromises.length, reloadCount, 'A cannot start the B backup loader');
    assert.deepEqual(harness.requests, [{
      path: '/backups', method: 'POST', body: JSON.stringify({ label: 'A manual label' }),
    }], 'the already-dispatched A mutation may finish independently, but its caller cannot start more work');
  });

  S.it('does not let a held A restore toast or schedule/reload B after retirement', async t => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('pe-restore-A', 931);
    const state = createPrompt.createPreferenceTestState();
    const held = createPrompt.makeHeldNativeJson({ ok: true });
    const backupName = 'task-manager-A-weekly.db';
    const harness = createPrompt.createPromptImportBackupHarness(fixture, state, ['restoreFromBackup'], {
      currentView: 'backups',
      confirmAnswers: [true],
      respond: request => {
        assert.deepEqual(request, {
          path: '/backups/restore', method: 'POST', body: JSON.stringify({ name: backupName }),
        });
        return held.response;
      },
    });
    let pendingA;
    let observedA;
    t.after(async () => {
      fixture.runtime.invalidate();
      held.release();
      if (pendingA) await pendingA.catch(() => {});
      harness.timerQueue.clearAll();
    });

    const ownerA = await createPrompt.preparePromptImportBackupOwner(fixture, harness.context,
      'pe-restore-A', 931, createPrompt.promptImportBackupStateTargets('backups'));
    pendingA = harness.context.restoreFromBackup(backupName);
    observedA = createPrompt.observePromptImportBackupAction(pendingA);
    await held.bodyStarted;
    assert.deepEqual(harness.requests, [{
      path: '/backups/restore', method: 'POST', body: JSON.stringify({ name: backupName }),
    }]);

    fixture.setIdentity('pe-restore-B', 932);
    assert.equal(await fixture.window.CTMRootPrivateAccess.verifyCurrent(ownerA.actionContext.owner.lease), false,
      'the original A lease observes the raw B identity before B is prepared');
    const ownerB = await createPrompt.preparePromptImportBackupOwner(fixture, harness.context,
      'pe-restore-B', 932, createPrompt.promptImportBackupStateTargets('backups'));
    const bSentinels = createPrompt.setPromptImportBackupOwnerSentinels(harness, 'backups');
    const toastCount = harness.effects.toasts.length;
    const scheduledCount = harness.effects.timersScheduled.length;
    assert.equal(ownerA.preferenceOwner.isCurrent(), false);
    assert.equal(harness.context._peContentLifetime.actionContextCurrent(ownerA.actionContext), false);
    assert.equal(harness.context._peContentLifetime.actionContextCurrent(ownerB.actionContext), true);

    held.release();
    const completion = await observedA;
    await pendingA;
    assert.equal(completion.status, 'fulfilled');
    await harness.timerQueue.advanceAll();
    createPrompt.assertPromptImportBackupOwnerSentinels(harness, 'backups', bSentinels);
    assert.equal(harness.effects.toasts.length, toastCount, 'A cannot toast restore success into B');
    assert.equal(harness.effects.timersScheduled.length, scheduledCount, 'A cannot schedule an unowned reload');
    assert.equal(harness.effects.timersExecuted.length, 0);
    assert.equal(harness.effects.reloads, 0, 'advancing all fake timers after A settles cannot reload B');
    assert.deepEqual(harness.requests, [{
      path: '/backups/restore', method: 'POST', body: JSON.stringify({ name: backupName }),
    }]);
  });

  S.it('does not let a held A delete completion reload or report an error into B', async t => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('pe-delete-backup-A', 941);
    const state = createPrompt.createPreferenceTestState();
    const held = createPrompt.makeHeldNativeJson({ ok: true });
    const backupName = 'task-manager-A group/primary.db';
    const encodedPath = '/backups/task-manager-A%20group%2Fprimary.db';
    const harness = createPrompt.createPromptImportBackupHarness(fixture, state, ['deleteBackupItem', 'loadBackups'], {
      currentView: 'backups',
      confirmAnswers: [true],
      respond: request => {
        if (request.path === encodedPath && request.method === 'DELETE') {
          assert.deepEqual(request, { path: encodedPath, method: 'DELETE', body: null });
          return held.response;
        }
        if (request.path === '/backups' && request.method === 'GET') {
          return createPrompt.jsonResponse({ backups: [{ name: 'task-manager-A-stale-reload.db', size: 1024, hasImages: false, createdAt: '2026-10-01T00:00:00Z' }] });
        }
        throw new Error(`unexpected delete-backup fixture route: ${request.method} ${request.path}`);
      },
    });
    let pendingA;
    let observedA;
    t.after(async () => {
      fixture.runtime.invalidate();
      held.release();
      if (pendingA) await pendingA.catch(() => {});
      harness.timerQueue.clearAll();
    });

    const ownerA = await createPrompt.preparePromptImportBackupOwner(fixture, harness.context,
      'pe-delete-backup-A', 941, createPrompt.promptImportBackupStateTargets('backups'));
    pendingA = harness.context.deleteBackupItem(backupName);
    observedA = createPrompt.observePromptImportBackupAction(pendingA);
    await held.bodyStarted;
    assert.deepEqual(harness.requests, [{ path: encodedPath, method: 'DELETE', body: null }],
      'the server mutation is already dispatched and may finish independently');

    fixture.setIdentity('pe-delete-backup-B', 942);
    assert.equal(await fixture.window.CTMRootPrivateAccess.verifyCurrent(ownerA.actionContext.owner.lease), false,
      'the original A lease observes the raw B identity before B is prepared');
    const ownerB = await createPrompt.preparePromptImportBackupOwner(fixture, harness.context,
      'pe-delete-backup-B', 942, createPrompt.promptImportBackupStateTargets('backups'));
    const bSentinels = createPrompt.setPromptImportBackupOwnerSentinels(harness, 'backups');
    const reloadCount = harness.backupLoadPromises.length;
    const errorCount = harness.effects.errors.length;
    assert.equal(ownerA.preferenceOwner.isCurrent(), false);
    assert.equal(harness.context._peContentLifetime.actionContextCurrent(ownerA.actionContext), false);
    assert.equal(harness.context._peContentLifetime.actionContextCurrent(ownerB.actionContext), true);

    held.release();
    const completion = await observedA;
    await pendingA;
    await Promise.all(harness.backupLoadPromises.slice(reloadCount));
    assert.equal(completion.status, 'fulfilled');
    createPrompt.assertPromptImportBackupOwnerSentinels(harness, 'backups', bSentinels);
    assert.equal(harness.backupLoadPromises.length, reloadCount, 'A cannot start the B backup loader');
    assert.equal(harness.effects.errors.length, errorCount, 'A cannot show a stale delete error');
    assert.deepEqual(harness.requests, [{ path: encodedPath, method: 'DELETE', body: null }]);
  });

  S.it('does not let an A import child conversation read publish into B', async t => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('pe-import-child-A', 971);
    const state = createPrompt.createPreferenceTestState();
    const heldChild = createPrompt.makeHeldNativeJson([]);
    const harness = createPrompt.createPromptImportBackupHarness(fixture, state, ['importConversations', 'loadConversations'], {
      currentView: 'conversations',
      respond: request => {
        if (request.path === '/conversations/import' && request.method === 'POST') return createPrompt.jsonResponse({ imported: 2 });
        if (request.path === '/conversations?limit=100&scope=fleet' && request.method === 'GET') return heldChild.response;
        throw new Error(`unexpected import-child fixture route: ${request.method} ${request.path}`);
      },
    });
    let pendingParent;
    let observedParent;
    t.after(async () => {
      fixture.runtime.invalidate();
      heldChild.release();
      if (pendingParent) await pendingParent.catch(() => {});
      await Promise.all((harness.childPromises.loadConversations || []).map(promise => promise.catch(() => {})));
      harness.timerQueue.clearAll();
    });

    const ownerA = await createPrompt.preparePromptImportBackupOwner(fixture, harness.context,
      'pe-import-child-A', 971, ['pe-conv-list']);
    pendingParent = harness.context.importConversations();
    observedParent = createPrompt.observePromptImportBackupAction(pendingParent);
    await heldChild.bodyStarted;
    assert.deepEqual(harness.requests, [
      { path: '/conversations/import', method: 'POST', body: null },
      { path: '/conversations?limit=100&scope=fleet', method: 'GET', body: null },
    ], 'the successful import starts the actual source loadConversations child');
    assert.equal(harness.childPromises.loadConversations.length, 1);

    fixture.setIdentity('pe-import-child-B', 972);
    assert.equal(await fixture.window.CTMRootPrivateAccess.verifyCurrent(ownerA.actionContext.owner.lease), false,
      'the A lease observes raw B identity before B is prepared');
    const ownerB = await createPrompt.preparePromptImportBackupOwner(fixture, harness.context,
      'pe-import-child-B', 972, ['pe-conv-list']);
    const bSentinels = createPrompt.setPromptImportBackupOwnerSentinels(harness, 'import');
    const toastCount = harness.effects.toasts.length;
    const requestCount = harness.requests.length;
    assert.equal(ownerA.preferenceOwner.isCurrent(), false);
    assert.equal(harness.context._peContentLifetime.actionContextCurrent(ownerA.actionContext), false);
    assert.equal(harness.context._peContentLifetime.actionContextCurrent(ownerB.actionContext), true);

    heldChild.release();
    await Promise.all(harness.childPromises.loadConversations);
    await pendingParent;
    assert.equal((await observedParent).status, 'fulfilled');
    createPrompt.assertPromptImportBackupOwnerSentinels(harness, 'import', bSentinels);
    assert.equal(harness.effects.toasts.length, toastCount, 'the completed A child read cannot toast after B owns the pane');
    assert.equal(harness.requests.length, requestCount, 'the child performs no request after its held GET');
    assert.equal(harness.requests[1].path, '/conversations?limit=100&scope=fleet', 'empty response exercises the actual empty-list render path');
  });

  S.it('does not let a successful A manual backup start a child reload that replaces B', async t => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('pe-manual-child-A', 981);
    const state = createPrompt.createPreferenceTestState();
    const heldChild = createPrompt.makeHeldNativeJson({ backups: [{ name: 'task-manager-A-child.db', size: 1024, hasImages: false, createdAt: '2026-10-03T00:00:00Z' }] });
    const harness = createPrompt.createPromptImportBackupHarness(fixture, state, ['createManualBackup', 'loadBackups'], {
      currentView: 'backups',
      promptAnswers: ['A manual label'],
      respond: request => {
        if (request.path === '/backups' && request.method === 'POST') {
          assert.equal(request.body, JSON.stringify({ label: 'A manual label' }));
          return createPrompt.jsonResponse({ backupName: 'task-manager-A-manual.db' });
        }
        if (request.path === '/backups' && request.method === 'GET') return heldChild.response;
        throw new Error(`unexpected manual-child fixture route: ${request.method} ${request.path}`);
      },
    });
    let pendingParent;
    let observedParent;
    t.after(async () => {
      fixture.runtime.invalidate();
      heldChild.release();
      if (pendingParent) await pendingParent.catch(() => {});
      await Promise.all(harness.childPromises.loadBackups.map(promise => promise.catch(() => {})));
      harness.timerQueue.clearAll();
    });

    const ownerA = await createPrompt.preparePromptImportBackupOwner(fixture, harness.context,
      'pe-manual-child-A', 981, ['pe-backup-list', 'pe-backup-status']);
    pendingParent = harness.context.createManualBackup();
    observedParent = createPrompt.observePromptImportBackupAction(pendingParent);
    await heldChild.bodyStarted;
    assert.deepEqual(harness.requests, [
      { path: '/backups', method: 'POST', body: JSON.stringify({ label: 'A manual label' }) },
      { path: '/backups', method: 'GET', body: null },
    ], 'the successful mutation starts the actual source loadBackups child');
    assert.equal(harness.childPromises.loadBackups.length, 1);
    await pendingParent;
    assert.equal((await observedParent).status, 'fulfilled');

    fixture.setIdentity('pe-manual-child-B', 982);
    assert.equal(await fixture.window.CTMRootPrivateAccess.verifyCurrent(ownerA.actionContext.owner.lease), false,
      'the A lease observes raw B identity before B is prepared');
    const ownerB = await createPrompt.preparePromptImportBackupOwner(fixture, harness.context,
      'pe-manual-child-B', 982, ['pe-backup-list', 'pe-backup-status']);
    const bSentinels = createPrompt.setPromptImportBackupOwnerSentinels(harness, 'backups');
    const toastCount = harness.effects.toasts.length;
    assert.equal(ownerA.preferenceOwner.isCurrent(), false);
    assert.equal(harness.context._peContentLifetime.actionContextCurrent(ownerA.actionContext), false);
    assert.equal(harness.context._peContentLifetime.actionContextCurrent(ownerB.actionContext), true);

    heldChild.release();
    await Promise.all(harness.childPromises.loadBackups);
    createPrompt.assertPromptImportBackupOwnerSentinels(harness, 'backups', bSentinels);
    assert.equal(harness.effects.toasts.length, toastCount, 'the A child list completion cannot toast into B');
    assert.deepEqual(harness.requests, [
      { path: '/backups', method: 'POST', body: JSON.stringify({ label: 'A manual label' }) },
      { path: '/backups', method: 'GET', body: null },
    ]);
  });

  S.it('does not execute A restore timer after the original lease retires', async t => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('pe-restore-timer-A', 991);
    const state = createPrompt.createPreferenceTestState();
    const backupName = 'task-manager-A-timer.db';
    const harness = createPrompt.createPromptImportBackupHarness(fixture, state, ['restoreFromBackup'], {
      currentView: 'backups',
      confirmAnswers: [true],
      respond: request => {
        assert.deepEqual(request, {
          path: '/backups/restore', method: 'POST', body: JSON.stringify({ name: backupName }),
        });
        return createPrompt.jsonResponse({ ok: true });
      },
    });
    t.after(() => { fixture.runtime.invalidate(); harness.timerQueue.clearAll(); });

    const ownerA = await createPrompt.preparePromptImportBackupOwner(fixture, harness.context,
      'pe-restore-timer-A', 991, ['pe-backup-list', 'pe-backup-status']);
    await harness.context.restoreFromBackup(backupName);
    assert.deepEqual(harness.requests, [{
      path: '/backups/restore', method: 'POST', body: JSON.stringify({ name: backupName }),
    }]);
    assert.deepEqual(harness.effects.timersScheduled.map(timer => timer.delay), [1500],
      'the actual current restore schedules its native reload delay');
    assert.ok(harness.effects.toasts.some(([message, options]) => message === 'Restore successful! Reloading...'
      && options?.type === 'success'));

    fixture.setIdentity('pe-restore-timer-B', 992);
    assert.equal(await fixture.window.CTMRootPrivateAccess.verifyCurrent(ownerA.actionContext.owner.lease), false,
      'the A lease observes raw B identity after the timer has been scheduled');
    const ownerB = await createPrompt.preparePromptImportBackupOwner(fixture, harness.context,
      'pe-restore-timer-B', 992, ['pe-backup-list', 'pe-backup-status']);
    const bSentinels = createPrompt.setPromptImportBackupOwnerSentinels(harness, 'backups');
    const toastCount = harness.effects.toasts.length;
    const requestCount = harness.requests.length;
    assert.equal(ownerA.preferenceOwner.isCurrent(), false);
    assert.equal(harness.context._peContentLifetime.actionContextCurrent(ownerA.actionContext), false);
    assert.equal(harness.context._peContentLifetime.actionContextCurrent(ownerB.actionContext), true);

    await harness.timerQueue.advanceAll();
    createPrompt.assertPromptImportBackupOwnerSentinels(harness, 'backups', bSentinels);
    assert.equal(harness.effects.reloads, 0, 'A timer cannot reload B after the original lease retires');
    assert.equal(harness.effects.toasts.length, toastCount, 'A timer continuation cannot toast after retirement');
    assert.equal(harness.requests.length, requestCount, 'A timer continuation performs no followup API request');
  });

  S.it('clears a published private conversation list when its Root owner retires', async t => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('pe-conversation-retire-A', 1001);
    const state = createPrompt.createPreferenceTestState();
    const conversations = [
      [{ session_id: 'private-conversation-A', title: 'Private conversation A', project_path: '/fixture/project-a',
        user_msg_count: 2, assistant_msg_count: 3, git_branch: 'main', imported_at: '2026-10-12T10:00:00Z' }],
      [{ session_id: 'private-conversation-B', title: 'Private conversation B', project_path: '/fixture/project-b',
        user_msg_count: 4, assistant_msg_count: 5, git_branch: 'feature', imported_at: '2026-10-12T11:00:00Z' }],
    ];
    let responseIndex = 0;
    const harness = createPrompt.createPromptImportBackupHarness(fixture, state, ['loadConversations'], {
      currentView: 'conversations',
      respond: request => {
        assert.deepEqual(request, { path: '/conversations?limit=100&scope=fleet', method: 'GET', body: null });
        return createPrompt.jsonResponse(conversations[responseIndex++]);
      },
    });
    const unrelatedNode = { innerHTML: 'unrelated pane survives', textContent: 'unchanged' };
    harness.nodes['unrelated-private-pane'] = unrelatedNode;
    t.after(() => { fixture.runtime.invalidate(); harness.timerQueue.clearAll(); });

    const ownerA = await createPrompt.preparePromptImportBackupOwner(fixture, harness.context,
      'pe-conversation-retire-A', 1001, createPrompt.promptImportBackupStateTargets('import'));
    assert.equal(await harness.context.loadConversations(), true);
    assert.deepEqual(harness.requests, [{ path: '/conversations?limit=100&scope=fleet', method: 'GET', body: null }]);
    assert.equal(await fixture.window.CTMRootPrivateAccess.verifyCurrent(ownerA.lease), true,
      'the actual Root lease remains current while A publishes');
    assert.match(harness.nodes['pe-conv-list'].innerHTML, /Private conversation A/);

    fixture.runtime.invalidate();
    assert.equal(harness.nodes['pe-conv-list'].innerHTML, '',
      'Root retirement clears the already-published private conversation list');
    assert.deepEqual(unrelatedNode, { innerHTML: 'unrelated pane survives', textContent: 'unchanged' },
      'Root retirement leaves unrelated pane content untouched');

    const ownerB = await createPrompt.preparePromptImportBackupOwner(fixture, harness.context,
      'pe-conversation-retire-B', 1002, createPrompt.promptImportBackupStateTargets('import'));
    assert.equal(await harness.context.loadConversations(), true,
      'a freshly prepared current owner can publish its own conversation list');
    assert.equal(await fixture.window.CTMRootPrivateAccess.verifyCurrent(ownerB.lease), true);
    assert.deepEqual(harness.requests, [
      { path: '/conversations?limit=100&scope=fleet', method: 'GET', body: null },
      { path: '/conversations?limit=100&scope=fleet', method: 'GET', body: null },
    ]);
    assert.match(harness.nodes['pe-conv-list'].innerHTML, /Private conversation B/);
    assert.doesNotMatch(harness.nodes['pe-conv-list'].innerHTML, /Private conversation A/);
  });

  S.it('clears a published private backup list and status when their Root owner retires', async t => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('pe-backup-retire-A', 1011);
    const state = createPrompt.createPreferenceTestState();
    const backups = [
      [{ name: 'task-manager-private-A-manual.db', size: 2048, hasImages: false, createdAt: '2026-10-12T10:00:00Z' }],
      [{ name: 'task-manager-private-B-daily.db', size: 4096, hasImages: true, createdAt: '2026-10-12T11:00:00Z' }],
    ];
    let responseIndex = 0;
    const harness = createPrompt.createPromptImportBackupHarness(fixture, state, ['loadBackups'], {
      currentView: 'backups',
      respond: request => {
        assert.deepEqual(request, { path: '/backups', method: 'GET', body: null });
        return createPrompt.jsonResponse({ backups: backups[responseIndex++] });
      },
    });
    const unrelatedNode = { innerHTML: 'unrelated pane survives', textContent: 'unchanged' };
    harness.nodes['unrelated-private-pane'] = unrelatedNode;
    t.after(() => { fixture.runtime.invalidate(); harness.timerQueue.clearAll(); });

    const ownerA = await createPrompt.preparePromptImportBackupOwner(fixture, harness.context,
      'pe-backup-retire-A', 1011, createPrompt.promptImportBackupStateTargets('backups'));
    assert.equal(await harness.context.loadBackups(), true);
    assert.deepEqual(harness.requests, [{ path: '/backups', method: 'GET', body: null }]);
    assert.equal(await fixture.window.CTMRootPrivateAccess.verifyCurrent(ownerA.lease), true,
      'the actual Root lease remains current while A publishes');
    assert.match(harness.nodes['pe-backup-list'].innerHTML, /private-A-manual/);
    assert.equal(harness.nodes['pe-backup-status'].textContent, '1 backup(s)');

    fixture.runtime.invalidate();
    assert.equal(harness.nodes['pe-backup-list'].innerHTML, '',
      'Root retirement clears the already-published private backup list');
    assert.equal(harness.nodes['pe-backup-status'].textContent, '',
      'Root retirement clears the already-published private backup status');
    assert.deepEqual(unrelatedNode, { innerHTML: 'unrelated pane survives', textContent: 'unchanged' },
      'Root retirement leaves unrelated pane content untouched');

    const ownerB = await createPrompt.preparePromptImportBackupOwner(fixture, harness.context,
      'pe-backup-retire-B', 1012, createPrompt.promptImportBackupStateTargets('backups'));
    assert.equal(await harness.context.loadBackups(), true,
      'a freshly prepared current owner can publish its own backup list');
    assert.equal(await fixture.window.CTMRootPrivateAccess.verifyCurrent(ownerB.lease), true);
    assert.deepEqual(harness.requests, [
      { path: '/backups', method: 'GET', body: null },
      { path: '/backups', method: 'GET', body: null },
    ]);
    assert.match(harness.nodes['pe-backup-list'].innerHTML, /private-B-daily/);
    assert.equal(harness.nodes['pe-backup-status'].textContent, '1 backup(s)');
  });

  S.it('loads backups for the unchanged current owner', async t => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('pe-backup-current', 951);
    const state = createPrompt.createPreferenceTestState();
    const currentBackups = [{ name: 'task-manager-current-daily.db', size: 4096, hasImages: false, createdAt: '2026-10-01T00:00:00Z' }];
    const harness = createPrompt.createPromptImportBackupHarness(fixture, state, ['loadBackups'], {
      currentView: 'backups',
      respond: request => {
        assert.deepEqual(request, { path: '/backups', method: 'GET', body: null });
        return createPrompt.jsonResponse({ backups: currentBackups });
      },
    });
    t.after(() => fixture.runtime.invalidate());
    await createPrompt.preparePromptImportBackupOwner(fixture, harness.context,
      'pe-backup-current', 951, createPrompt.promptImportBackupStateTargets('backups'));

    await harness.context.loadBackups();
    assert.deepEqual(harness.requests, [{ path: '/backups', method: 'GET', body: null }]);
    assert.match(harness.nodes['pe-backup-list'].innerHTML, /current-daily/);
    assert.equal(harness.nodes['pe-backup-status'].textContent, '1 backup(s)');
  });

  S.it('keeps current import and backup actions, exact payloads, confirmations, and reloads working', async t => {
    const fixture = createPrompt.createPreferenceRuntimeFixture('pe-import-backup-current', 961);
    const state = createPrompt.createPreferenceTestState();
    const backupName = 'task-manager-weekly group/one.db';
    const encodedDeletePath = '/backups/task-manager-weekly%20group%2Fone.db';
    const currentBackups = [{ name: backupName, size: 4096, hasImages: true, createdAt: '2026-10-02T00:00:00Z' }];
    const harness = createPrompt.createPromptImportBackupHarness(fixture, state, [
      'importConversations', 'loadBackups', 'createManualBackup', 'restoreFromBackup', 'deleteBackupItem',
    ], {
      currentView: 'conversations',
      promptAnswers: [null, 'weekly label'],
      confirmAnswers: [false, true, false, true],
      respond: request => {
        if (request.path === '/conversations/import' && request.method === 'POST') return createPrompt.jsonResponse({ imported: 2 });
        if (request.path === '/backups' && request.method === 'GET') return createPrompt.jsonResponse({ backups: currentBackups });
        if (request.path === '/backups' && request.method === 'POST') return createPrompt.jsonResponse({ backupName: 'task-manager-weekly-manual.db' });
        if (request.path === '/backups/restore' && request.method === 'POST') return createPrompt.jsonResponse({ ok: true });
        if (request.path === encodedDeletePath && request.method === 'DELETE') return createPrompt.jsonResponse({ ok: true });
        throw new Error(`unexpected current-owner import/backup route: ${request.method} ${request.path}`);
      },
    });
    t.after(() => { fixture.runtime.invalidate(); harness.timerQueue.clearAll(); });
    await createPrompt.preparePromptImportBackupOwner(fixture, harness.context,
      'pe-import-backup-current', 961, ['pe-conv-list', 'pe-backup-list', 'pe-backup-status']);

    await harness.context.importConversations();
    assert.equal(harness.effects.conversationReloads, 1);
    assert.deepEqual(harness.effects.toasts[0], ['Imported 2 sessions.', { type: 'success' }]);

    state.currentView = 'backups';
    await harness.context.loadBackups();
    assert.match(harness.nodes['pe-backup-list'].innerHTML, /weekly group\/one/);
    assert.equal(harness.nodes['pe-backup-status'].textContent, '1 backup(s)');

    const requestsBeforeCanceledPrompt = harness.requests.length;
    await harness.context.createManualBackup();
    assert.equal(harness.requests.length, requestsBeforeCanceledPrompt, 'canceling the label prompt sends no request');
    const backupLoadsBeforeCreate = harness.backupLoadPromises.length;
    await harness.context.createManualBackup();
    await Promise.all(harness.backupLoadPromises.slice(backupLoadsBeforeCreate));
    assert.equal(harness.nodes['pe-backup-status'].textContent, '1 backup(s)');
    assert.ok(harness.requests.some(request => request.path === '/backups' && request.method === 'POST'
      && request.body === JSON.stringify({ label: 'weekly label' })), 'the original manual label payload is preserved');
    assert.ok(harness.backupLoadPromises.length > backupLoadsBeforeCreate,
      'a current manual backup continues to reload the current list');
    assert.ok(harness.effects.statusWrites.includes('Backup created: task-manager-weekly-manual.db'),
      'a current manual backup publishes its source result status before the refresh');

    const requestsBeforeCanceledRestore = harness.requests.length;
    await harness.context.restoreFromBackup(backupName);
    assert.equal(harness.requests.length, requestsBeforeCanceledRestore, 'canceling restore sends no request');
    await harness.context.restoreFromBackup(backupName);
    assert.ok(harness.requests.some(request => request.path === '/backups/restore' && request.method === 'POST'
      && request.body === JSON.stringify({ name: backupName })), 'restore sends the original selected backup name');
    assert.ok(harness.effects.toasts.some(([message, options]) => message === 'Restore successful! Reloading...'
      && options?.type === 'success'));
    assert.ok(harness.effects.statusWrites.includes('Restoring...'));
    assert.deepEqual(harness.effects.timersScheduled.map(timer => timer.delay), [1500]);
    assert.equal(harness.effects.reloads, 0, 'the fake reload timer has not been advanced yet');
    await harness.timerQueue.advanceAll();
    await S.waitFor(() => harness.effects.reloads === 1, {
      intervalMs: 10, label: 'current-owner fake restore reload executes',
    });
    assert.equal(harness.effects.reloads, 1, 'a current restore executes its scheduled reload');

    const requestsBeforeCanceledDelete = harness.requests.length;
    await harness.context.deleteBackupItem(backupName);
    assert.equal(harness.requests.length, requestsBeforeCanceledDelete, 'canceling delete sends no request');
    await harness.context.deleteBackupItem(backupName);
    assert.ok(harness.requests.some(request => request.path === encodedDeletePath && request.method === 'DELETE'),
      'delete preserves encodeURIComponent path encoding');
    assert.match(harness.nodes['pe-backup-list'].innerHTML, /weekly group\/one/,
      'the current delete completion reloads the current list');
    assert.equal(harness.nodes['pe-backup-status'].textContent, '1 backup(s)');
    assert.equal(harness.effects.errors.length, 0);
  });
});

S.describe('pe-private-backup-view', () => {
  S.it('renders hostile backup names without inline handlers or unescaped quotes', async () => {
    const { win, doc, list, status } = createPrompt.createFakeDom();
    const view = createPrompt.createView(win, doc);
    const name = "task-manager-');window.__x=1;//-manual.db";
    await view.publishBackups(createPrompt.createContext(list, status),
      { backups: [{ name, size: 1024, hasImages: false, createdAt: '2026-10-12T12:00:00.000Z' }] },
      { escape: S.escapeHtml });

    assert.doesNotMatch(list.innerHTML, /onclick/i, 'no inline onclick remains in backup rows');
    assert.doesNotMatch(list.innerHTML, /\son\w+\s*=/i, 'no inline event handler attribute remains');
    assert.equal(list.innerHTML.includes("');window.__x=1;//-manual"), false,
      'the raw name (with its leading quote) never reaches the markup decoded');
    assert.match(list.innerHTML, /&#39;\);window\.__x=1;\/\/-manual/,
      'the name is present only as escaped visible text');
    assert.equal(status.textContent, '1 backup(s)');
  });

  S.it('binds Restore/Delete buttons to the exact original name', async () => {
    const { win, doc, list, status, buttons, calls } = createPrompt.createFakeDom();
    const view = createPrompt.createView(win, doc);
    const name = "task-manager-');window.__peRowInjection=1;//-manual.db";
    await view.publishBackups(createPrompt.createContext(list, status),
      { backups: [{ name, size: 1024, hasImages: false, createdAt: '2026-10-12T12:00:00.000Z' }] },
      { escape: S.escapeHtml });

    const restore = buttons.find(b => b.getAttribute('data-pe-backup-action') === 'restore');
    const del = buttons.find(b => b.getAttribute('data-pe-backup-action') === 'delete');
    assert.ok(restore && del, 'both action buttons are bound by index');
    assert.equal(restore.getAttribute('data-pe-backup-index'), '0');

    restore.click();
    assert.deepEqual(calls.restore, [name], 'Restore calls restoreFromBackup once with the exact name');
    del.click();
    assert.deepEqual(calls.delete, [name], 'Delete calls deleteBackupItem once with the exact name');
    assert.deepEqual(calls.restore, [name], 'the Restore call is not repeated by the Delete click');
  });

  S.it('still renders the empty state when there are no backups', async () => {
    const { win, doc, list, status } = createPrompt.createFakeDom();
    const view = createPrompt.createView(win, doc);
    await view.publishBackups(createPrompt.createContext(list, status), { backups: [] }, { escape: S.escapeHtml });
    assert.match(list.innerHTML, /No Backups Yet/);
    assert.doesNotMatch(list.innerHTML, /onclick/i);
  });
});
// ---- followup: bounded physical reader declaration qualification
require('node:test').test('input ownership: physical product reads retain their declarations', () => {
  const assert = require('node:assert/strict');
  const acorn = require('acorn');
  const crypto = require('node:crypto');
  const fs = require('node:fs');
  const path = require('node:path');
  const digestLib = require('../../../../../tools/test-input-digest.js');
  const graphLib = require('../../../../../tools/test-impact-graph.js');
  const FRAGMENT = 'prompt-editor-modes.test';
  const READER_RELS = ["prompt-editor-modes.test.js", "prompt-editor-modes.test/init/01.js", "prompt-editor-modes.test/init/02.js", "prompt-editor-modes.test/init/03.js", "prompt-editor-modes.test/init/04.js", "prompt-editor-modes.test/parts/01-create-prompt.js", "prompt-editor-modes.test/state.js"];
  const BINDING_OWNERS = {};
  const INHERITED = {"prompt-editor-modes.test.js": [], "prompt-editor-modes.test/init/01.js": [], "prompt-editor-modes.test/init/02.js": [], "prompt-editor-modes.test/init/03.js": [], "prompt-editor-modes.test/init/04.js": [], "prompt-editor-modes.test/parts/01-create-prompt.js": [], "prompt-editor-modes.test/state.js": []};
  const EXPECTED_READ_SITES = 32;
  // The LOGICAL entry directory: what `S.__dirname` stands for at runtime.
  const testsDir = S.__dirname;
  const repoRoot = require('@memda/shared/repo-root').resolveRepoRoot(testsDir);
  const entryAbs = path.join(testsDir, `${FRAGMENT}.js`);
  const readSource = (relPath) => fs.readFileSync(path.join(testsDir, relPath), 'utf8');

  const walk = (node, visit, parent = null) => {
    if (!node || typeof node.type !== 'string') return;
    visit(node, parent);
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
      const value = node[key];
      for (const child of Array.isArray(value) ? value : [value]) walk(child, visit, node);
    }
  };
  // `const fs = require('node:fs')` / `const fs = require('fs')`: the whole builtin object, never a
  // destructured lookalike. `path` is matched the same way.
  const moduleAlias = (node, spec) => (node.type === 'VariableDeclarator' && node.id.type === 'Identifier'
    && node.init && node.init.type === 'CallExpression' && node.init.callee.type === 'Identifier'
    && node.init.callee.name === 'require' && node.init.arguments.length === 1
    && node.init.arguments[0].type === 'Literal' && node.init.arguments[0].value === spec
    ? node.id.name : null);

  const asts = new Map();
  const parents = new WeakMap();
  const nodeOwners = new WeakMap();
  for (const relPath of READER_RELS) {
    const ast = acorn.parse(readSource(relPath).split('// ---- followup: bounded physical reader')[0],
      { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true });
    walk(ast, (node, parent) => { parents.set(node, parent); nodeOwners.set(node, ast); });
    asts.set(relPath, ast);
  }

  // The bounded execution corpus is the actual loader's resolved dependency set.
  const entryRelPath = `packages/ctm/tests/${FRAGMENT}.js`;
  const loader = graphLib.parseFile(entryRelPath, readSource(`${FRAGMENT}.js`));
  assert.equal(loader.scanError, null);
  const resolvedMembers = [...new Set(loader.edges.map((specifier) => graphLib.resolveSpecifier(
    entryAbs, specifier, repoRoot, graphLib.DEFAULT_ROOTS)).filter(Boolean)
    .map((absolute) => path.relative(repoRoot, absolute).split(path.sep).join('/')))].sort();
  assert.deepEqual(resolvedMembers, READER_RELS.filter((rel) => rel !== `${FRAGMENT}.js`)
    .map((rel) => `packages/ctm/tests/${rel}`).sort(), 'the corpus matches the actual entry imports');
  assert.equal(path.resolve(__dirname, '..', '..'), testsDir, 'the forwarded base is the logical tests directory');
  const expectedState = path.join(testsDir, FRAGMENT, 'state.js');
  const dirnameWrites = [];
  const forwardedRequireWrites = [];
  for (const [relPath, ast] of asts) {
    if (relPath !== `${FRAGMENT}/state.js`) {
      const states = ast.body.flatMap((stmt) => stmt.type === 'VariableDeclaration' ? stmt.declarations : [])
        .filter((decl) => decl.id.type === 'Identifier' && decl.id.name === 'S');
      assert.equal(states.length, 1, `${relPath} has one Program state import`);
      const state = states[0].init;
      assert.ok(state && state.type === 'CallExpression' && state.callee.name === 'require'
        && state.arguments.length === 1 && typeof state.arguments[0].value === 'string');
      assert.equal(graphLib.resolveSpecifier(path.join(testsDir, relPath), state.arguments[0].value,
        repoRoot, graphLib.DEFAULT_ROOTS), expectedState, `${relPath} loads the same physical state`);
    }
    walk(ast, (node) => {
      const target = node.type === 'AssignmentExpression' ? node.left
        : node.type === 'UpdateExpression' || node.type === 'UnaryExpression' && node.operator === 'delete' ? node.argument : null;
      const chain = [];
      let base = target;
      while (base && base.type === 'MemberExpression') {
        chain.unshift(base.computed ? base.property.value : base.property.name);
        base = base.object;
      }
      if (base && base.type === 'Identifier' && base.name === 'S' && chain[0] === '__require') {
        assert.ok(chain.length === 1 && node.type === 'AssignmentExpression' && node.operator === '='
          && ast.body.some((statement) => statement.type === 'ExpressionStatement' && statement.expression === node),
        'the forwarded require and its resolve method cannot be overwritten');
        forwardedRequireWrites.push({ relPath, rhs: node.right.type === 'Identifier' ? node.right.name : null });
      }
      if (node.type === 'CallExpression') assert.ok(!node.arguments.some((argument) => argument.type === 'Identifier' && argument.name === 'S'),
        'the state object does not escape to an opaque mutator');
      if (node.type !== 'AssignmentExpression' || node.left.type !== 'MemberExpression'
        || node.left.object.type !== 'Identifier' || node.left.object.name !== 'S') return;
      if ((node.left.computed ? node.left.property.value : node.left.property.name) === '__dirname') {
        dirnameWrites.push({ relPath, operator: node.operator, rhs: node.right.type === 'Identifier' ? node.right.name : null });
      }
    });
  }
  assert.deepEqual(forwardedRequireWrites, [{ relPath: `${FRAGMENT}.js`, rhs: 'require' }],
    'only the entry captures its own lexical require');
  assert.deepEqual(dirnameWrites, [{ relPath: `${FRAGMENT}.js`, operator: '=', rhs: '__dirname' }],
    'only the loader assigns its lexical dirname; no nested writer changes the base');

  // --- Program-level `S.<name>` writes: exactly one `S.__dirname` capture, and in the logical entry ---
  const dirnameCaptures = [];
  const programBindings = new Map();
  const duplicateBindings = [];
  let fsAliasCount = 0;
  let pathAliasCount = 0;
  for (const [relPath, ast] of asts) {
    for (const statement of ast.body) {
      if (statement.type !== 'ExpressionStatement' || statement.expression.type !== 'AssignmentExpression') continue;
      const { left, right } = statement.expression;
      if (left.type !== 'MemberExpression' || left.computed) continue;
      if (left.object.type !== 'Identifier' || left.object.name !== 'S' || left.property.type !== 'Identifier') continue;
      if (left.property.name === '__dirname') {
        dirnameCaptures.push({ relPath, value: right.type === 'Identifier' ? right.name : '<non-identifier>' });
        continue;
      }
      if (right.type !== 'CallExpression' || right.callee.type !== 'MemberExpression' || right.callee.computed) continue;
      if (right.callee.property.name !== 'join' || right.callee.object.type !== 'Identifier') continue;
      if (programBindings.has(left.property.name)) { duplicateBindings.push(left.property.name); continue; }
      programBindings.set(left.property.name, { relPath, expr: right, operator: statement.expression.operator });
    }
    const fsAliases = new Set();
    const pathAliases = new Set();
    walk(ast, (node) => {
      const fsAlias = moduleAlias(node, 'node:fs') || moduleAlias(node, 'fs');
      if (fsAlias) fsAliases.add(fsAlias);
      const pathAlias = moduleAlias(node, 'node:path') || moduleAlias(node, 'path');
      if (pathAlias) pathAliases.add(pathAlias);
    });
    // This extractor supports only this family's unique immutable Program/suite aliases. Reject a
    // nested/hoisted shadow instead of treating an identically spelled name as a binding.
    const bindingNames = (pattern) => {
      if (!pattern) return [];
      if (pattern.type === 'Identifier') return [pattern.name];
      if (pattern.type === 'RestElement') return bindingNames(pattern.argument);
      if (pattern.type === 'AssignmentPattern') return bindingNames(pattern.left);
      if (pattern.type === 'ArrayPattern') return pattern.elements.flatMap(bindingNames);
      if (pattern.type === 'ObjectPattern') return pattern.properties.flatMap((property) =>
        bindingNames(property.type === 'RestElement' ? property.argument : property.value));
      return [];
    };
    const aliases = new Set(['S', ...fsAliases, ...pathAliases]);
    const definitions = new Map([...aliases].map((name) => [name, []]));
    walk(ast, (node) => {
      const names = node.type === 'VariableDeclarator' ? bindingNames(node.id)
        : /Function/.test(node.type) || node.type === 'ArrowFunctionExpression'
          ? [...bindingNames(node.id), ...node.params.flatMap(bindingNames)]
          : node.type === 'CatchClause' ? bindingNames(node.param)
            : /Class/.test(node.type) ? bindingNames(node.id) : [];
      for (const name of names) {
        assert.ok(name !== 'require' && name !== '__dirname', `${relPath} cannot shadow a lexical CJS anchor`);
        if (definitions.has(name)) definitions.get(name).push(node);
      }
      const target = node.type === 'AssignmentExpression' ? node.left
        : node.type === 'UpdateExpression' || node.type === 'UnaryExpression' && node.operator === 'delete'
          ? node.argument : null;
      if (target && target.type === 'Identifier') {
        assert.ok(!aliases.has(target.name) && target.name !== 'require' && target.name !== '__dirname', `${relPath} cannot rebind a reader alias`);
      }
      if (target && target.type === 'MemberExpression' && target.object.type === 'Identifier') {
        const property = target.computed ? target.property.value : target.property.name;
        if (fsAliases.has(target.object.name) || pathAliases.has(target.object.name)) {
          assert.ok(!target.computed || typeof property === 'string', `${relPath} cannot write an unknown builtin property`);
          assert.ok(!(fsAliases.has(target.object.name) && property === 'readFileSync')
            && !(pathAliases.has(target.object.name) && ['join', 'resolve'].includes(property)),
          `${relPath} cannot overwrite a builtin reader method`);
        }
        if (target.object.name === 'S' && (property === '__dirname' || Object.hasOwn(BINDING_OWNERS, property))) {
          assert.ok(node.type === 'AssignmentExpression' && node.operator === '='
            && ast.body.some((statement) => statement.type === 'ExpressionStatement' && statement.expression === node),
          `${relPath} changes a path anchor outside its Program assignment`);
        }
        if (target.object.name === 'S' && target.computed) {
          assert.ok(target.property.type === 'Literal' && typeof target.property.value === 'string',
            `${relPath} cannot write an unknown state property`);
        }
      }
    });
    const aliasScopes = new Map();
    for (const name of aliases) {
      if (relPath === `${FRAGMENT}/state.js` && name === 'S') continue;
      const declarations = definitions.get(name);
      assert.ok(declarations.length > 0, `${relPath} binds ${name}`);
      if (name === 'S') assert.equal(declarations.length, 1, `${relPath} has one unshadowed state import`);
      const owners = [];
      for (const binding of declarations) {
        const declaration = parents.get(binding);
        const scope = declaration && parents.get(declaration);
        assert.ok(binding.type === 'VariableDeclarator' && declaration && declaration.type === 'VariableDeclaration'
          && declaration.kind === 'const' && scope && ['Program', 'BlockStatement'].includes(scope.type)
          && scope.body.includes(declaration), `${relPath} binds ${name} as a const in its actual scope`);
        if (name === 'S') assert.equal(scope.type, 'Program');
        else assert.ok(moduleAlias(binding, fsAliases.has(name) ? 'node:fs' : 'node:path')
          || moduleAlias(binding, fsAliases.has(name) ? 'fs' : 'path'), `${relPath} binds the whole builtin, never a shadow value`);
        owners.push({ declaration, scope });
      }
      aliasScopes.set(name, owners);
    }
    fsAliasCount += fsAliases.size;
    pathAliasCount += pathAliases.size;
    ast.info = { fsAliases, pathAliases, aliasScopes };
  }
  assert.deepEqual(dirnameCaptures, [{ relPath: `${FRAGMENT}.js`, value: '__dirname' }],
    'the family has exactly one Program-level S.__dirname capture, in the logical entry');
  assert.deepEqual(duplicateBindings, [], 'no Program-level `S.<name> = path.join(...)` binding is written twice');
  assert.ok(fsAliasCount > 0 && pathAliasCount > 0, 'the audited family contains builtin reader imports');

  const assertAliasUse = (name, node) => {
    const owners = nodeOwners.get(node).info.aliasScopes.get(name) || [];
    let scope = node;
    while (scope) {
      const bindings = owners.filter((owner) => owner.scope === scope);
      if (bindings.length) {
        assert.equal(bindings.length, 1, `${name} has one nearest lexical binding`);
        assert.ok(bindings[0].declaration.end <= node.start, `${name} is initialized before this read site`);
        return;
      }
      scope = parents.get(scope);
    }
    assert.fail(`${name} is not visible at this actual reader`);
  };

  // --- the product inputs, derived from the emitted readers' own bindings (never their spellings) ---
  const bindingReadCounts = new Map();
  const joinSegments = (node, pathNames) => {
    if (!node || node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return null;
    if (!['join', 'resolve'].includes(node.callee.property.name) || node.callee.object.type !== 'Identifier') return null;
    if (!pathNames.has(node.callee.object.name)) return null;
    assertAliasUse(node.callee.object.name, node);
    const [base, ...rest] = node.arguments;
    let baseSegments;
    if (base && base.type === 'MemberExpression' && !base.computed && base.object.type === 'Identifier' && base.object.name === 'S'
      && base.property.type === 'Identifier') {
      if (base.property.name === '__dirname') {
        baseSegments = [];
      } else {
        const binding = programBindings.get(base.property.name);
        if (!binding) return null;
        bindingReadCounts.set(base.property.name, (bindingReadCounts.get(base.property.name) || 0) + 1);
        const inner = joinSegments(binding.expr, asts.get(binding.relPath).info.pathAliases);
        if (!inner) return null;
        baseSegments = inner.segments;
      }
    } else {
      return null; // a temp-dir / fixture read: not anchored at the logical entry, never a product input
    }
    const segments = [...baseSegments];
    const dynamicArgs = [];
    for (const argument of rest) {
      if (argument.type === 'Literal' && typeof argument.value === 'string') segments.push(argument.value);
      else if (argument.type === 'Identifier') dynamicArgs.push(argument.name);
      else dynamicArgs.push(null);
    }
    return { segments, dynamicArgs };
  };
  // An anchored read argument is either an inline `path.join(S.__dirname | S.<binding>, ...)` or a bare
  // `S.<binding>` naming one (`S.setupPath`). Both are resolved through the binding the reader really
  // declared -- never through an independent lookalike table of paths.
  const anchoredFrom = (node, pathNames) => {
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && !node.callee.computed
      && node.callee.property.name === 'resolve' && node.callee.object.type === 'MemberExpression'
      && !node.callee.object.computed && node.callee.object.property.name === '__require'
      && node.callee.object.object.type === 'Identifier' && node.callee.object.object.name === 'S') {
      assert.ok(node.arguments.length === 1 && node.arguments[0].type === 'Literal' && typeof node.arguments[0].value === 'string');
      const resolved = require('node:module').createRequire(entryAbs).resolve(node.arguments[0].value);
      return { segments: [path.relative(testsDir, resolved)], dynamicArgs: [] };
    }

    if (node.type === 'MemberExpression' && !node.computed && node.object.type === 'Identifier' && node.object.name === 'S'
      && node.property.type === 'Identifier') {
      const binding = programBindings.get(node.property.name);
      if (!binding) return null;
      bindingReadCounts.set(node.property.name, (bindingReadCounts.get(node.property.name) || 0) + 1);
      return joinSegments(binding.expr, asts.get(binding.relPath).info.pathAliases);
    }
    return joinSegments(node, pathNames);
  };

  const perFileDerived = new Map();
  const unresolvedDynamic = [];
  let readSites = 0;
  let concreteReadSites = 0;
  for (const [relPath, ast] of asts) {
    const { fsAliases, pathAliases } = ast.info;
    const inputs = new Set();
    walk(ast, (node) => {
      if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return;
      if (node.callee.property.name !== 'readFileSync') return;
      const object = node.callee.object;
      const inlineFs = object.type === 'CallExpression' && object.callee.type === 'Identifier'
        && object.callee.name === 'require' && object.arguments.length === 1
        && object.arguments[0].type === 'Literal' && ['fs', 'node:fs'].includes(object.arguments[0].value);
      if (!inlineFs && (object.type !== 'Identifier' || !fsAliases.has(object.name))) return;
      if (!inlineFs) assertAliasUse(object.name, node);
      const join = anchoredFrom(node.arguments[0], pathAliases);
      if (!join) return;
      readSites += 1;
      if (join.dynamicArgs.length === 0) { inputs.add(path.posix.join(...join.segments)); concreteReadSites += 1; return; }
      assert.fail('an anchored product read must use only literal path segments');
    });
    perFileDerived.set(relPath, [...inputs].sort());
  }
  const derived = [...new Set([...perFileDerived.values()].flat())].sort();

  assert.ok(derived.length > 0, 'the emitted readers must read product files through the logical entry directory');
  assert.deepEqual(unresolvedDynamic, [], 'every anchored product read must be a literal path');
  assert.equal(readSites, EXPECTED_READ_SITES, 'the family still reads its product files through exactly the recorded anchored sites');
  assert.equal(concreteReadSites, 32, 'every recorded product read is a concrete literal');
  assert.equal(derived.length, 2);
  for (const input of derived) assert.ok(fs.existsSync(path.join(testsDir, input)), `${input} exists`);
  for (const [name, owner] of Object.entries(BINDING_OWNERS)) {
    const binding = programBindings.get(name);
    assert.ok(binding, `S.${name} must be a Program-level path.join(...) binding`);
    assert.equal(binding.relPath, owner, `S.${name} must be bound in ${owner}`);
    assert.equal(binding.operator, '=', `S.${name} uses an ordinary assignment`);
    assert.ok((bindingReadCounts.get(name) || 0) > 0, `S.${name} must feed at least one real readFileSync call`);
  }

  const declaredOf = (relPath) => digestLib.parseDeclaredInputs(path.join(testsDir, relPath))
    .map((abs) => path.relative(testsDir, abs)).sort();
  const entryDeclared = declaredOf(`${FRAGMENT}.js`);
  const expectedEntry = [...new Set([...derived, ...INHERITED[`${FRAGMENT}.js`]])].sort();
  assert.deepEqual(entryDeclared, expectedEntry,
    `the logical entry must declare exactly the product files its readers read (missing: ${derived.filter((input) => !entryDeclared.includes(input)).join(' ') || 'none'}; extra: ${entryDeclared.filter((input) => !derived.includes(input)).join(' ') || 'none'})`);
  for (const relPath of READER_RELS) {
    const own = declaredOf(relPath);
    const ownDerived = perFileDerived.get(relPath) || [];
    for (const input of ownDerived) assert.ok(own.includes(input), `${relPath} must declare ${input}, which its own AST reads`);
    for (const input of own) assert.ok(expectedEntry.includes(input), `${relPath} declares ${input}, which no emitted reader reads`);
    assert.deepEqual(own, relPath === `${FRAGMENT}.js` ? expectedEntry
      : [...new Set([...ownDerived, ...INHERITED[relPath]])].sort(),
      `${relPath} preserves inherited pins and adds exactly its actual product reads`);
  }

  // --- bounded declaration sensitivity, separate from the full execution graph proof ---
  const entryRel = `packages/ctm/tests/${FRAGMENT}.js`;
  const toRepoRel = (testsRel) => path.posix.normalize(path.relative(repoRoot, path.resolve(testsDir, testsRel)));
  const controlRel = 'packages/ctm/api-prompts.js'; // tracked, and outside the real entry's closure
  const assetRels = expectedEntry.map(toRepoRel);
  const world = new Map();
  for (const name of READER_RELS) world.set(`packages/ctm/tests/${name}`, readSource(name));
  // A digest probe needs input identities, not another read of the product files: only the actual reader
  // bytes go in as text, the asset/control identities are synthetic.
  for (const relPath of [...assetRels, controlRel]) world.set(relPath, `synthetic-input:${relPath}`);
  const gitBlob = (text) => crypto.createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex');
  const identities = (map) => new Map([...map].map(([relPath, text]) => [relPath, gitBlob(text)]));
  const FIXED_ASSET = crypto.createHash('sha256').update('declaration-only-assets').digest('hex');
  const memberSet = new Set([entryRelPath, ...resolvedMembers]);
  const digestOf = (map) => digestLib.digestForTest(entryRel, {
    graph: { edges: new Map([[entryRel, new Set(READER_RELS.map((name) => `packages/ctm/tests/${name}`))]]), readEdges: new Map() },
    rootDir: repoRoot,
    tier: 'unit',
    fileTimeoutMs: 60000,
    component: 'ctm',
    resourceClass: ['pure'],
    blobShaOf: identities(map),
    readText: (relPath) => {
      const text = map.get(relPath);
      if (text === undefined) throw new Error(`unexpected digest read: ${relPath}`);
      return text;
    },
    assetDigestFor: () => FIXED_ASSET, // held fixed within each world
  }).digest;
  const base = digestOf(world);
  assert.match(base, /^[0-9a-f]{64}$/, 'the bounded probe must produce a valid digest');
  for (const assetRel of assetRels) {
    const mutated = new Map(world);
    mutated.set(assetRel, `${world.get(assetRel)}\n// ownership mutation\n`);
    assert.notEqual(digestOf(mutated), base, `${assetRel} must move the logical entry's input digest`);
  }
  const controlMutated = new Map(world);
  controlMutated.set(controlRel, `${world.get(controlRel)}\n// control mutation\n`);
  assert.equal(digestOf(controlMutated), base, 'an unrelated tracked file must not move the digest');
  assert.ok([...identities(world).values()].every((sha) => /^[0-9a-f]{40}$/.test(sha)));
  assert.match(FIXED_ASSET, /^[0-9a-f]{64}$/);
  for (const assetRel of assetRels) {
    const deleted = new Map(world);
    deleted.delete(assetRel);
    assert.throws(() => digestOf(deleted), (error) => error.code === 'DECLARED_INPUT_NOT_FOUND',
      `${assetRel} cannot silently disappear`);
  }
  const stripped = new Map(world);
  for (const member of memberSet) stripped.set(member, stripped.get(member).split('\n')
    .filter((line) => !/^\s*\/\/\s*@test-inputs:/.test(line)).join('\n'));
  const strippedBase = digestOf(stripped);
  for (const assetRel of assetRels) {
    const changed = new Map(stripped);
    changed.set(assetRel, `${stripped.get(assetRel)}\n// stripped-world mutation\n`);
    assert.equal(digestOf(changed), strippedBase, 'without the declarations no target moves this bounded world');
  }
  // Selection uses the same canonical header expansion and actual loader members. These are
  // terminal READ edges only; real executable closure is checked by the separate full-graph proof.
  const targets = new Set(digestLib.declaredTestInputShas(repoRoot, memberSet, {
    blobShaOf: identities(world), readText: (relPath) => {
      assert.ok(world.has(relPath), `unexpected selection read ${relPath}`);
      return world.get(relPath);
    },
  }).map(([relPath]) => relPath));
  const selectedGraph = {
    edges: new Map([[entryRel, new Set(resolvedMembers)]]),
    reverse: new Map(resolvedMembers.map((member) => [member, new Set([entryRel])])),
    readEdges: new Map([[entryRel, targets]]),
    readReverse: new Map([...targets].map((target) => [target, new Set([entryRel])])),
    execEdges: new Map(), execReverse: new Map(), dynamicCounts: new Map(),
  };
  for (const target of assetRels) {
    const selected = graphLib.selectTests(selectedGraph, [target], { tests: [entryRel] });
    assert.ok(selected.selected.has(entryRel), `${target} selects its logical entry`);
    assert.deepEqual(selected.unmapped, []);
  }
  assert.equal(graphLib.selectTests(selectedGraph, [controlRel], { tests: [entryRel] }).selected.has(entryRel), false);
});
