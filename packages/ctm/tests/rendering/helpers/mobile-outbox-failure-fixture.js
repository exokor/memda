'use strict';

async function installDurableOutboxFailureControls(page, { holdCommitAck = false, holdAbortAck = false, failLocalStorage = true } = {}) {
  await page.addInitScript(({ holdCommitAck: shouldHold, holdAbortAck: shouldHoldAbort, failLocalStorage: shouldFailLocalStorage }) => {
    const outboxKey = /^ctm\.private\.v1\.[a-f0-9]{64}\.remoteOutbox%2Ev1$/;
    const controls = {
      localFailures: 0,
      outboxPuts: 0,
      abortOutboxWrites: false,
      abortNextOutboxWrite: false,
      aborts: 0,
      outboxWriteTransactions: 0,
      failNextLocalStorageWrite: false,
      failLocalStorage: shouldFailLocalStorage,
      holdCommitAck: shouldHold,
      heldCommitAcks: [],
      holdAbortAck: shouldHoldAbort,
      heldAbortAcks: [],
    };
    window.__CTM_DURABLE_OUTBOX_TEST__ = controls;
    const storageSet = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (outboxKey.test(String(key)) && (controls.failLocalStorage || controls.failNextLocalStorageWrite)) {
        controls.failNextLocalStorageWrite = false;
        controls.localFailures += 1;
        throw new DOMException('controlled local queue quota', 'QuotaExceededError');
      }
      return storageSet.call(this, key, value);
    };
    const originalTransaction = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function(...args) {
      const tx = originalTransaction.apply(this, args);
      const stores = Array.isArray(args[0]) ? args[0] : [args[0]];
      if (tx.mode === 'readwrite' && stores.includes('remoteOutbox')) {
        controls.outboxWriteTransactions += 1;
        const objectStore = tx.objectStore.bind(tx);
        tx.objectStore = function(name) {
          const store = objectStore(name);
          if (name !== 'remoteOutbox') return store;
          const put = store.put.bind(store);
          store.put = function(row, ...putArgs) {
            if (row && typeof row.id === 'string') {
              controls.outboxPuts += 1;
              tx.__ctmOutboxPutSeen = true;
            }
            if (controls.abortOutboxWrites) {
              controls.aborts += 1;
              tx.abort();
              throw new Error('controlled IndexedDB transaction abort');
            }
            if (controls.abortNextOutboxWrite) {
              controls.abortNextOutboxWrite = false;
              controls.aborts += 1;
              tx.__ctmHoldAbortAck = controls.holdAbortAck;
              queueMicrotask(() => {
                try { tx.abort(); } catch { /* expected: controlled transaction may already be aborting */ }
              });
            }
            return put(row, ...putArgs);
          };
          return store;
        };
      }
      return tx;
    };
    const complete = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete');
    if (complete?.get && complete?.set) {
      Object.defineProperty(IDBTransaction.prototype, 'oncomplete', {
        configurable: true,
        enumerable: complete.enumerable,
        get() { return complete.get.call(this); },
        set(handler) {
          const tx = this;
          complete.set.call(tx, function(event) {
            if (controls.holdCommitAck && tx.mode === 'readwrite' && tx.objectStoreNames.contains('remoteOutbox') && tx.__ctmOutboxPutSeen) {
              controls.heldCommitAcks.push(() => handler.call(tx, event));
              return;
            }
            handler.call(tx, event);
          });
        },
      });
    }
    for (const eventName of ['onerror', 'onabort']) {
      const eventHandler = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, eventName);
      if (!eventHandler?.get || !eventHandler?.set) continue;
      Object.defineProperty(IDBTransaction.prototype, eventName, {
        configurable: true,
        enumerable: eventHandler.enumerable,
        get() { return eventHandler.get.call(this); },
        set(handler) {
          const tx = this;
          eventHandler.set.call(tx, function(event) {
            if (controls.holdAbortAck && tx.__ctmHoldAbortAck) {
              controls.heldAbortAcks.push(() => handler.call(tx, event));
              return;
            }
            handler.call(tx, event);
          });
        },
      });
    }
    controls.releaseCommitAcks = () => {
      controls.holdCommitAck = false;
      controls.heldCommitAcks.splice(0).forEach((release) => release());
    };
    controls.releaseAbortAcks = () => {
      controls.holdAbortAck = false;
      controls.heldAbortAcks.splice(0).forEach((release) => release());
    };
  }, { holdCommitAck, holdAbortAck, failLocalStorage });
}

async function installHeldPhoneChoicePersistenceReturn(page) {
  await page.addInitScript(() => {
    let release;
    const returnGate = new Promise((resolve) => { release = resolve; });
    const controls = { committedChoice: false, writeResult: null, returnedChoice: false, release: () => release() };
    window.__PHONE_CHOICE_PERSISTENCE_HOLD__ = controls;
    let assigned = null;
    Object.defineProperty(window, 'CTMMobileOutboxPersistence', {
      configurable: true,
      get() { return assigned; },
      set(realModule) {
        assigned = Object.freeze({
          ...realModule,
          createOutboxPersistence(options) {
            const real = realModule.createOutboxPersistence(options);
            return Object.freeze({
              read: (...args) => real.read(...args),
              write(entries) {
                const isChoiceA = Array.isArray(entries) && entries.some((entry) => (
                  entry?.type === 'session.select_choice' && entry?.body?.value === '1'
                ));
                const committed = real.write(entries);
                if (!isChoiceA) return committed;
                return Promise.resolve(committed).then(async (result) => {
                  controls.writeResult = result;
                  controls.committedChoice = result === true;
                  if (result === true) {
                    await returnGate;
                    controls.returnedChoice = true;
                  }
                  return result;
                });
              },
              dispose: () => real.dispose(),
            });
          },
        });
      },
    });
  });
}

module.exports = { installDurableOutboxFailureControls, installHeldPhoneChoicePersistenceReturn };
