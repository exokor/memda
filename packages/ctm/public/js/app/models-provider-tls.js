// public/js/app/models-provider-tls.js — identity-followups.
// Makes two server answers visible in the provider dialogs, from the call
// sites that already hold the parsed response (models-providers.js add/edit
// save and test handlers, models-tab.js per-instance Test button):
//   showCaNotice(ca_cert)      subject, issuer, expiry, fingerprint, warnings
//   showTestHint(hint, anchor) the server's TLS hint as visible text beside anchor
// Pure DOM rendering; it never touches fetch and never sees a PEM (the server
// does not send one).

(function modelsProviderTls() {
  if (typeof window === 'undefined') return;

  var NOTICE_ID = 'models-provider-tls-notice';
  var HINT_CLASS = 'models-provider-tls-hint';

  // Pure: the lines the notice shows for one ca_cert answer.
  function noticeLines(caCert) {
    if (!caCert || typeof caCert !== 'object') return [];
    var lines = [];
    lines.push('Certificate: ' + String(caCert.subject || 'unknown subject'));
    lines.push('Issuer: ' + String(caCert.issuer || 'unknown issuer'));
    lines.push('Expires: ' + String(caCert.valid_to || 'unknown'));
    lines.push('Fingerprint: ' + String(caCert.fingerprint256 || '').slice(0, 16));
    var warnings = Array.isArray(caCert.warnings) ? caCert.warnings : [];
    for (var i = 0; i < warnings.length; i++) lines.push('Warning: ' + String(warnings[i]));
    return lines;
  }

  function buildBox(id, lines, warn) {
    var box = document.createElement('div');
    box.id = id;
    box.style.cssText = 'margin-top:6px;padding:7px 9px;border-radius:6px;border:1px solid ' + (warn ? '#e0af68' : '#414868') + ';background:#1f2335;color:' + (warn ? '#e0af68' : '#c0caf5') + ';font-size:11px;line-height:1.45;';
    for (var i = 0; i < lines.length; i++) {
      var row = document.createElement('div');
      row.textContent = lines[i];
      box.appendChild(row);
    }
    return box;
  }

  // floating: the dialog is about to close, so use the dismissible corner notice.
  function showCaNotice(caCert, floating) {
    var lines = noticeLines(caCert);
    if (!lines.length || typeof document === 'undefined') return;
    var old = document.getElementById(NOTICE_ID);
    if (old) old.remove();
    var warn = Array.isArray(caCert.warnings) && caCert.warnings.length > 0;
    var box = buildBox(NOTICE_ID, lines, warn);
    var field = floating ? null : (document.getElementById('edit-provider-ca-cert') || document.getElementById('new-provider-ca-cert'));
    if (field && field.parentNode) {
      field.parentNode.appendChild(box); // under the certificate field
      return;
    }
    var close = document.createElement('button');
    close.type = 'button';
    close.textContent = 'Dismiss';
    close.style.cssText = 'margin-top:6px;padding:3px 9px;border-radius:5px;border:1px solid #414868;background:#1a1b26;color:#c0caf5;cursor:pointer;font-size:11px;';
    close.addEventListener('click', function() { box.remove(); });
    box.style.cssText += 'position:fixed;right:18px;bottom:18px;z-index:10001;max-width:420px;';
    box.appendChild(close);
    document.body.appendChild(box);
  }

  function showTestHint(hint, anchor) {
    if (!hint || !anchor || typeof document === 'undefined') return;
    var host = anchor.parentNode;
    if (!host) return;
    var old = host.querySelector('.' + HINT_CLASS);
    if (old) old.remove();
    var span = document.createElement('div');
    span.className = HINT_CLASS;
    span.style.cssText = 'margin-top:4px;font-size:11px;line-height:1.4;color:#e0af68;';
    span.textContent = String(hint);
    if (anchor.nextSibling) host.insertBefore(span, anchor.nextSibling); else host.appendChild(span);
  }

  window.ModelsProviderTls = { noticeLines: noticeLines, showCaNotice: showCaNotice, showTestHint: showTestHint };
})();
