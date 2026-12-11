(function ownerLoginPage() {
  'use strict';

  const statusNode = document.getElementById('owner-login-status');
  const signInButton = document.getElementById('owner-sign-in');
  const retryButton = document.getElementById('owner-retry');
  const params = new URLSearchParams(window.location.search);
  const requestedReturn = params.get('return_to') || params.get('returnTo');
  const returnTo = requestedReturn === '/setup.html' ? '/setup.html' : '/';
  const loginCode = params.get('code') || params.get('error');
  const messageForCode = (code) => {
    const messages = {
      owner_not_configured: 'Microsoft owner sign-in is not configured on this CTM host yet.',
      owner_login_cancelled: 'Sign-in was cancelled. You can try again when ready.',
      owner_auth_cancelled: 'Sign-in was cancelled. You can try again when ready.',
      owner_wrong_account: 'This Microsoft account is not bound as the CTM owner.',
      owner_auth_wrong_account: 'This Microsoft account is not bound as the CTM owner.',
      owner_session_expired: 'Your CTM owner session expired. Sign in again to continue.',
      owner_denied: 'This Microsoft account is not authorized for this CTM host.',
      owner_unavailable: 'Owner sign-in is temporarily unavailable. Try again shortly.',
      owner_auth_unavailable: 'Owner sign-in is temporarily unavailable. Try again shortly.',
      signed_out: 'You signed out of CTM.',
    };
    return messages[/^[a-z0-9_]{1,64}$/u.test(code || '') ? code : ''] || '';
  };

  function setStatus(message, { available = false, retry = false } = {}) {
    statusNode.textContent = message;
    signInButton.disabled = !available;
    retryButton.hidden = !retry;
  }

  async function checkAvailability() {
    setStatus(messageForCode(loginCode) || 'Checking owner sign-in availability…');
    try {
      const response = await fetch('/api/auth/owner/status', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        setStatus(response.status >= 500 ? 'Owner sign-in is temporarily unavailable. Try again shortly.' : 'Owner sign-in is not available on this CTM host.', { retry: response.status >= 500 });
        return;
      }
      const configured = body.configured === true || body.enabled === true || body.status === 'configured' || body.availability === 'configured';
      const available = body.loginAvailable === undefined ? configured : body.loginAvailable === true;
      if (available) setStatus(messageForCode(loginCode) || 'Continue with the Microsoft account approved for this CTM host.', { available: true });
      else if (configured) setStatus('Owner access is not bound yet. Ask the local operator to approve an account in Setup → Access.');
      else setStatus('Microsoft owner sign-in is not set up on this computer.');
    } catch {
      setStatus('Owner sign-in is temporarily unavailable. Try again shortly.', { retry: true });
    }
  }

  signInButton.addEventListener('click', () => {
    if (signInButton.disabled) return;
    const target = new URL('/api/auth/microsoft/start', window.location.origin);
    target.searchParams.set('return_to', returnTo);
    target.searchParams.set('surface', 'desktop');
    window.location.assign(target.pathname + target.search);
  });
  retryButton.addEventListener('click', () => { void checkAvailability(); });
  void checkAvailability();
})();
