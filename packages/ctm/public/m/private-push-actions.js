'use strict';

(function exposePrivatePushActions(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMMobilePrivatePushActions = api;
})(typeof globalThis === 'object' ? globalThis : this, function createPrivatePushActionsModule() {
  function createPrivatePushActions(dependencies = {}) {
    const scopeError = () => dependencies.privateScopeChangedError?.()
      || Object.assign(new Error('Private phone data is paused.'), { code: 'private_scope_changed' });
    const isCurrent = (lease) => Boolean(lease && dependencies.isLeaseCurrent?.(lease) === true);

    function begin(feature, explicitLease) {
      dependencies.assertPhoneFeatureAvailable(feature);
      const lease = explicitLease === undefined ? dependencies.captureLease?.() : explicitLease;
      if (!isCurrent(lease)) throw scopeError();
      return lease;
    }

    function assertCurrent(lease) {
      if (!isCurrent(lease)) throw scopeError();
    }

    async function enableNotifications(originalLease) {
      const lease = begin('Push notifications', originalLease);
      const eligibility = dependencies.pushEligibilitySummary({
        isDevice: dependencies.isDevice(),
        pushActive: dependencies.pushActive(),
        pushError: dependencies.pushError(),
      });
      if (eligibility.state === 'needs_install' || eligibility.state === 'needs_pairing') throw new Error(eligibility.message);
      if (!dependencies.pushSupported()) throw new Error(dependencies.pushUnsupportedHelp());
      const notification = dependencies.getNotification();
      if (notification && notification.permission === 'denied') {
        throw new Error('Notifications are blocked for CTM. Re-enable them in iOS Settings, then return here.');
      }

      let registration;
      try { registration = await dependencies.ensureMobileServiceWorker(); }
      catch (error) { assertCurrent(lease); throw error; }
      assertCurrent(lease);

      let permission;
      try { permission = await dependencies.requestNotificationPermission(); }
      catch (error) { assertCurrent(lease); throw error; }
      assertCurrent(lease);
      if (permission !== 'granted') throw new Error('Notification permission was not granted.');

      let vapid = dependencies.getPushPublicKey();
      if (!vapid) {
        try { await dependencies.loadPushState(); }
        catch (error) { assertCurrent(lease); throw error; }
        assertCurrent(lease);
        vapid = dependencies.getPushPublicKey();
      }
      if (!vapid) throw new Error('CTM push public key is unavailable.');

      let subscription;
      try { subscription = await registration.pushManager.getSubscription(); }
      catch (error) { assertCurrent(lease); throw error; }
      assertCurrent(lease);
      if (!subscription) {
        try {
          subscription = await registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: dependencies.b64urlToUint8Array(vapid),
          });
        } catch (error) { assertCurrent(lease); throw error; }
        assertCurrent(lease);
      }

      const body = Object.freeze({ subscription: typeof subscription.toJSON === 'function' ? subscription.toJSON() : subscription });
      try { await dependencies.api('/api/push/subscribe', { method: 'POST', body }); }
      catch (error) { assertCurrent(lease); throw error; }
      assertCurrent(lease);
      try { await dependencies.loadPushState(); }
      catch (error) { assertCurrent(lease); throw error; }
      assertCurrent(lease);
      try { await dependencies.refreshPhoneHealth(); }
      catch (error) { assertCurrent(lease); throw error; }
      assertCurrent(lease);
      dependencies.render();
    }

    async function disableNotifications(originalLease) {
      const lease = begin('Push notifications', originalLease);
      let endpoint = '';
      const serviceWorker = dependencies.getServiceWorker();
      if (serviceWorker) {
        let registration;
        try { registration = await serviceWorker.getRegistration('/m/'); }
        catch (error) { assertCurrent(lease); throw error; }
        assertCurrent(lease);
        let subscription;
        try { subscription = await registration?.pushManager?.getSubscription(); }
        catch (error) { assertCurrent(lease); throw error; }
        assertCurrent(lease);
        endpoint = subscription?.endpoint || '';
        if (subscription) {
          try { await subscription.unsubscribe(); }
          catch (error) { assertCurrent(lease); throw error; }
          assertCurrent(lease);
        }
      }
      const body = Object.freeze({ endpoint });
      try { await dependencies.api('/api/push/subscribe', { method: 'DELETE', body }); }
      catch (error) { assertCurrent(lease); throw error; }
      assertCurrent(lease);
      try { await dependencies.loadPushState(); }
      catch (error) { assertCurrent(lease); throw error; }
      assertCurrent(lease);
      try { await dependencies.refreshPhoneHealth(); }
      catch (error) { assertCurrent(lease); throw error; }
      assertCurrent(lease);
      dependencies.render();
    }

    async function savePushSettings(originalLease) {
      const lease = begin('Push notifications', originalLease);
      const body = Object.freeze({ ...dependencies.readSettings() });
      try { await dependencies.api('/api/push/settings', { method: 'PUT', body }); }
      catch (error) { assertCurrent(lease); throw error; }
      assertCurrent(lease);
      try { await dependencies.loadPushState(); }
      catch (error) { assertCurrent(lease); throw error; }
      assertCurrent(lease);
      try { await dependencies.refreshPhoneHealth(); }
      catch (error) { assertCurrent(lease); throw error; }
      assertCurrent(lease);
      dependencies.render();
    }

    async function sendTestNotification(originalLease) {
      dependencies.assertPhoneFeatureAvailable('Push notifications');
      const lease = originalLease === undefined ? dependencies.captureLease?.() : originalLease;
      assertCurrent(lease);
      try { await dependencies.api('/api/push/test', { method: 'POST', body: {} }); }
      catch (error) { assertCurrent(lease); throw error; }
      assertCurrent(lease);
      dependencies.toast('Test notification sent');
      assertCurrent(lease);
      try { await dependencies.refreshPhoneHealth(); }
      catch (error) { assertCurrent(lease); throw error; }
      assertCurrent(lease);
      dependencies.renderMore();
    }

    return Object.freeze({ enableNotifications, disableNotifications, savePushSettings, sendTestNotification });
  }

  return Object.freeze({ createPrivatePushActions });
});
