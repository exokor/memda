(function ownerPendingPage() {
  'use strict';

  const bounded = (value) => /^[A-Za-z0-9_-]{1,128}$/u.test(value || '') ? value : 'Not available';
  const params = new URLSearchParams(window.location.search);
  document.getElementById('owner-candidate-id').textContent = bounded(params.get('candidate'));
  document.getElementById('owner-enrollment-id').textContent = bounded(params.get('enrollment'));
  const signIn = document.getElementById('owner-pending-sign-in');
  const href = new URL('/owner-login.html', window.location.origin);
  href.searchParams.set('code', 'owner_pending');
  signIn.href = href.pathname + href.search;
})();
