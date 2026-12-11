'use strict';

(function exposePePrivateBackupView(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.PEPrivateBackupView = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createApi() {
  // Backup-row rendering, extracted from pe-private-content-lifetime.js (file-size ratchet).
  // Row buttons carry ONLY static data-* attributes and are bound with addEventListener in a
  // closure that holds the original backup name -- a filename is never interpolated into inline
  // handler text, so a crafted name cannot execute script after the HTML parser decodes it.
  function createBackupView(options = {}) {
    const doc = options.doc;
    const win = options.win;
    const verifyActionContext = options.verifyActionContext;
    const claimPanePublication = options.claimPanePublication;

    function bindBackupRows(list, backups) {
      if (!list || typeof list.querySelectorAll !== 'function') return;
      const buttons = list.querySelectorAll('[data-pe-backup-index]');
      if (!buttons) return;
      for (const btn of buttons) {
        if (!btn || typeof btn.addEventListener !== 'function' || typeof btn.getAttribute !== 'function') continue;
        const index = Number(btn.getAttribute('data-pe-backup-index'));
        const action = btn.getAttribute('data-pe-backup-action');
        const record = Number.isSafeInteger(index) ? backups[index] : null;
        const name = record ? record.name : null;
        btn.addEventListener('click', () => {
          const pe = win && win.PE;
          const fn = action === 'delete' ? pe?.deleteBackupItem : pe?.restoreFromBackup;
          if (typeof name === 'string' && typeof fn === 'function') fn.call(pe, name);
        });
      }
    }

    async function publishBackups(context, data, formatters = {}) {
      if (!(await verifyActionContext(context))) return false;
      const list = context.targets['pe-backup-list'];
      const status = context.targets['pe-backup-status'];
      if (doc.getElementById('pe-backup-list') !== list) return false;
      const backups = data.backups || (Array.isArray(data) ? data : []);
      if (!backups.length) {
        const emptyHtml = '<div class="pe-empty-state"><h3>No Backups Yet</h3><p>Click "Backup Now" to create your first manual backup.</p></div>';
        if (!(await verifyActionContext(context)) || doc.getElementById('pe-backup-list') !== list
            || !claimPanePublication(context, 'pe-backup-list')) return false;
        list.innerHTML = emptyHtml;
        return true;
      }
      const escape = formatters.escape;
      const html = `<table class="perm-table">
    <thead><tr><th>Backup</th><th>Size</th><th>Images</th><th>Created</th><th></th></tr></thead>
    <tbody>${backups.map((b, i) => {
      const sizeStr = b.size > 1024 * 1024 ? `${(b.size / (1024 * 1024)).toFixed(1)} MB` : `${(b.size / 1024).toFixed(0)} KB`;
      const label = b.name.replace('task-manager-', '').replace('.db', '');
      const isDaily = b.name.includes('-daily'), isManual = b.name.includes('-manual'), isPreRestore = b.name.includes('-pre-restore');
      const tagColor = isDaily ? 'var(--accent)' : isManual ? 'var(--yellow)' : isPreRestore ? 'var(--red)' : 'var(--fg-dim)';
      const tagLabel = isDaily ? 'auto' : isManual ? 'manual' : isPreRestore ? 'pre-restore' : '';
      return `<tr>
        <td><div style="font-weight:500">${escape(label)}</div>${tagLabel ? `<span style="font-size:9px;padding:1px 6px;border-radius:3px;background:${tagColor}20;color:${tagColor}">${tagLabel}</span>` : ''}</td>
        <td>${sizeStr}</td>
        <td>${b.hasImages ? '<span style="color:var(--green)">Yes</span>' : '<span style="color:var(--fg-dim)">No</span>'}</td>
        <td>${new Date(b.createdAt).toLocaleString()}</td>
        <td style="white-space:nowrap;display:flex;gap:4px;">
          <button class="btn small primary" data-pe-backup-action="restore" data-pe-backup-index="${i}">Restore</button>
          <button class="btn small danger" data-pe-backup-action="delete" data-pe-backup-index="${i}">Delete</button>
        </td>
      </tr>`;
    }).join('')}</tbody></table>`;
      if (!(await verifyActionContext(context)) || doc.getElementById('pe-backup-list') !== list
          || !claimPanePublication(context, 'pe-backup-list')) return false;
      list.innerHTML = html;
      bindBackupRows(list, backups);
      if (!(await verifyActionContext(context)) || doc.getElementById('pe-backup-status') !== status
          || !claimPanePublication(context, 'pe-backup-status')) return false;
      status.textContent = `${backups.length} backup(s)`;
      return true;
    }

    return Object.freeze({ publishBackups });
  }

  return Object.freeze({ createBackupView });
});

