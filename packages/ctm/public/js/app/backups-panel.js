// public/js/app/backups-panel.js.
// MOVED verbatim out of index.html's inline <script>: the Backups panel (showBackupsPanel/loadBackupsData + backup table/notice/create/delete/restore helpers; also showSetupPanel/showWorktreesPanel nav entry points that sat in this run).
// Plain classic script, same globals, loads before the inline blob (every top-level statement here is a function
// declaration or a literal `var`). Deliberately NOT strict mode — the sloppy-mode blob it came from must keep its semantics.
function showBackupsPanel() {
  showSetupPanel({ tab: 'backups', focus: 'backups' });
}

function showSetupPanel(opts) {
  opts = opts || {};
  activateTab('setup');
  if (opts.tab && window.SETUP && typeof SETUP.showTab === 'function') {
    SETUP.showTab(opts.tab);
  }
  if (opts.focus === 'backups') {
    setTimeout(function() {
      var el = document.getElementById('setup-backups');
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 0);
  }
}

function showWorktreesPanel() {
  activateTab('worktrees');
}

function loadBackupsData() {
  var body = document.getElementById('backups-body');
  if (!body) return;
  var seq = ++_backupLoadSeq;
  body.innerHTML = '<div class="backup-empty">Loading backups...</div>';
  var token = window._ctmState ? window._ctmState.token : '';
  var qs = token ? '?token=' + encodeURIComponent(token) : '';
  var state = {
    ctm: null,
    brain: null,
    ctmRetention: null,
    brainRetention: null,
    ctmDone: false,
    brainDone: false,
    ctmError: '',
    brainError: '',
  };
  function render() {
    if (seq !== _backupLoadSeq) return;
    if (state.ctm || state.brain) _syncBackupFolderControls(state.ctm, state.brain);
    _renderBackupsBody(body, state.ctm, state.brain, {
      ctmLoading: !state.ctmDone,
      brainLoading: !state.brainDone,
      ctmError: state.ctmError,
      brainError: state.brainError,
    }, state.ctmRetention, state.brainRetention);
  }

  _fetchBackupJson('/api/backups' + qs, 8000)
    .then(function(data) { state.ctm = data || {}; })
    .catch(function(e) { state.ctmError = e.message || String(e); })
    .finally(function() { state.ctmDone = true; render(); });

  _fetchBackupJson('/api/memda/backups' + qs, 8000)
    .then(function(data) { state.brain = data && data.data ? data.data : (data || {}); })
    .catch(function(e) { state.brainError = e.message || String(e); })
    .finally(function() { state.brainDone = true; render(); });

  // Retention is a separate read per service; a failure just leaves that control
  // showing "Retention unavailable" — the tables above still render.
  _fetchBackupJson('/api/storage/backup-retention' + qs, 8000)
    .then(function(data) { state.ctmRetention = data || null; })
    .catch(function() { state.ctmRetention = null; })
    .finally(function() { render(); });

  _fetchBackupJson('/api/memda/storage/backup-retention' + qs, 8000)
    .then(function(data) { state.brainRetention = data && data.data ? data.data : (data || null); })
    .catch(function() { state.brainRetention = null; })
    .finally(function() { render(); });
}

function _storageSourceLabel(source) {
  return source === 'settings' ? 'Custom'
    : source === 'env' ? 'Env'
    : source === 'unavailable' ? 'Offline'
    : 'Default';
}

function _setInputIfIdle(id, value, placeholder) {
  var input = document.getElementById(id);
  if (!input) return;
  if (document.activeElement !== input) input.value = value || '';
  input.placeholder = placeholder || '';
}

function _syncStorageServiceControls(prefix, info, fallbackLabel) {
  var source = info && info.backup_dir_source ? info.backup_dir_source : (info ? 'default' : 'unavailable');
  var activeBackup = info && info.backup_dir ? info.backup_dir : '';
  var configuredBackup = info && info.configured_backup_dir ? info.configured_backup_dir : '';
  var defaultBackup = info && info.default_backup_dir ? info.default_backup_dir : activeBackup;
  var dataDir = info && info.data_dir ? info.data_dir : (info && info.db_path ? info.db_path.replace(/\/[^/]*$/, '') : '');
  _setInputIfIdle('setup-storage-' + prefix + '-data-dir', dataDir, dataDir || 'Data folder');
  _setInputIfIdle('setup-storage-' + prefix + '-backup-dir', configuredBackup || activeBackup, defaultBackup || 'Backup folder');
  if (typeof _storagePathUpdateValidation === 'function') {
    _storagePathUpdateValidation('setup-storage-' + prefix + '-data-dir');
    _storagePathUpdateValidation('setup-storage-' + prefix + '-backup-dir');
  }
  var pill = document.getElementById('setup-storage-' + prefix + '-source');
  if (pill) pill.textContent = _storageSourceLabel(source);
  var status = document.getElementById('setup-storage-' + prefix + '-status');
  if (status) {
    status.textContent = info
      ? 'Live DB: ' + (info.db_path || 'not configured') + ' · Backups: ' + (activeBackup || 'not configured')
      : (fallbackLabel || 'Service') + ' storage is unavailable right now.';
  }
}

function _syncBackupFolderControls(ctm, brain) {
  _syncStorageServiceControls('ctm', ctm, 'CTM');
  _syncStorageServiceControls('memda', brain, 'Memda');
}

function _renderBackupsBody(body, ctm, brain, status, ctmRetention, brainRetention) {
  status = status || {};
  while (body.firstChild) body.removeChild(body.firstChild);

  // DB info cards
  var grid = document.createElement('div');
  grid.className = 'backup-db-grid';
  if (ctm) grid.appendChild(_makeDbCard('CTM Database', ctm.db_path, ctm.db_size, ctm.backup_dir));
  if (brain) grid.appendChild(_makeDbCard('Memda Brain', brain.db_path, brain.db_size, brain.backup_dir));
  if (grid.children.length) body.appendChild(grid);

  // Buttons
  if (ctm || brain) {
    var btns = document.createElement('div');
    btns.className = 'backup-action-row';
    if (ctm) {
      var b1 = document.createElement('button'); b1.className = 'btn primary small'; b1.textContent = 'Backup CTM';
      b1.onclick = function() { _createBackup('ctm'); };
      btns.appendChild(b1);
    }
    if (brain) {
      var b2 = document.createElement('button'); b2.className = 'btn primary small'; b2.textContent = 'Backup Brain';
      b2.onclick = function() { _createBackup('brain'); };
      btns.appendChild(b2);
    }
    body.appendChild(btns);
  }

  // CTM backups table
  if (ctm) _appendBackupTable(body, 'CTM Backups', ctm.backups || [], 'ctm', true, ctmRetention);
  else if (status.ctmLoading) _appendBackupNotice(body, 'CTM Backups', 'Loading CTM backups...', 'loading');
  else _appendBackupNotice(body, 'CTM Backups', 'Failed to load CTM backups: ' + (status.ctmError || 'unknown error'), 'error');
  // Brain backups table
  if (brain) _appendBackupTable(body, 'Memda Brain Backups', brain.backups || [], 'brain', false, brainRetention);
  else if (status.brainLoading) _appendBackupNotice(body, 'Memda Brain Backups', 'Loading Memda brain backups...', 'loading');
  else _appendBackupNotice(body, 'Memda Brain Backups', 'Failed to load Memda brain backups: ' + (status.brainError || 'unknown error'), 'error');
}

function _makeDbCard(title, dbPath, dbSize, backupDir) {
  var card = document.createElement('div');
  card.className = 'backup-db-card';
  var h = document.createElement('div'); h.className = 'backup-db-card-title'; h.textContent = title;
  card.appendChild(h);
  card.appendChild(_copyablePath('DB', dbPath));
  card.appendChild(_copyablePath('Backups', backupDir));
  var sz = document.createElement('div'); sz.className = 'setup-backup-folder-status'; sz.textContent = 'Size: ' + _fmtSize(dbSize || 0);
  card.appendChild(sz);
  return card;
}

function _copyablePath(label, p) {
  var row = document.createElement('div');
  row.className = 'backup-copy-path';
  row.title = 'Click to copy';
  row.textContent = label + ': ';
  var span = document.createElement('span'); span.textContent = p || 'N/A';
  row.appendChild(span);
  row.onclick = function() { navigator.clipboard.writeText(p || ''); if (typeof showToast === 'function') showToast('Path copied'); };
  return row;
}

var _backupSelected = { ctm: new Set(), brain: new Set() };
var _backupLoadSeq = 0;

function _appendBackupTable(container, title, backups, type, showRestore, retention) {
  var selected = _backupSelected[type];
  // Header row with title and batch delete
  var header = document.createElement('div');
  header.className = 'backup-section-header';
  var h3 = document.createElement('h3');
  h3.textContent = title + ' (' + backups.length + ')';
  header.appendChild(h3);
  // Keep the controls' space reserved so selection never changes table geometry.
  var countLabel = document.createElement('span');
  countLabel.textContent = selected.size + ' selected';
  countLabel.style.visibility = selected.size ? 'visible' : 'hidden';
  header.appendChild(countLabel);
  var batchBtn = document.createElement('button');
  batchBtn.className = 'btn small';
  batchBtn.style.color = 'var(--red)';
  batchBtn.style.visibility = selected.size ? 'visible' : 'hidden';
  batchBtn.textContent = 'Delete selected ' + (type === 'ctm' ? 'CTM' : 'Brain') + ' backups';
  batchBtn.onclick = function() { _batchDeleteBackups(type); };
  header.appendChild(batchBtn);
  container.appendChild(header);
  _appendBackupRetentionRow(container, type, retention);
  if (backups.length === 0) {
    var p = document.createElement('p'); p.className = 'backup-empty'; p.textContent = 'No backups yet.';
    container.appendChild(p); return;
  }
  var table = document.createElement('table');
  table.className = 'backup-table';
  var thead = document.createElement('tr');
  // Select-all checkbox
  var thCb = document.createElement('th');
  var selectAll = document.createElement('input'); selectAll.type = 'checkbox';
  var visibleBackups = backups.slice(0, 20);
  var rows = [];
  function updateSelection() {
    countLabel.textContent = selected.size + ' selected';
    countLabel.style.visibility = selected.size ? 'visible' : 'hidden';
    batchBtn.style.visibility = selected.size ? 'visible' : 'hidden';
    var checkedCount = 0;
    rows.forEach(function(row) {
      var checked = selected.has(row.name);
      row.checkbox.checked = checked;
      row.element.classList.toggle('selected', checked);
      if (checked) checkedCount++;
    });
    selectAll.checked = checkedCount === visibleBackups.length;
    selectAll.indeterminate = checkedCount > 0 && checkedCount < visibleBackups.length;
  }
  selectAll.onchange = function() {
    visibleBackups.forEach(function(b) { if (selectAll.checked) selected.add(b.name); else selected.delete(b.name); });
    updateSelection();
  };
  thCb.appendChild(selectAll);
  thead.appendChild(thCb);
  ['Name','Size','Date',''].forEach(function(t) { var th = document.createElement('th'); th.textContent = t; thead.appendChild(th); });
  table.appendChild(thead);
  visibleBackups.forEach(function(b) {
    var isChecked = selected.has(b.name);
    var tr = document.createElement('tr');
    if (isChecked) tr.className = 'selected';
    // Checkbox
    var tdCb = document.createElement('td');
    var cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = isChecked;
    cb.onchange = (function(name) { return function() { if (cb.checked) selected.add(name); else selected.delete(name); updateSelection(); }; })(b.name);
    rows.push({ name: b.name, checkbox: cb, element: tr });
    tdCb.appendChild(cb);
    var td1 = document.createElement('td'); td1.textContent = b.name + (b.hasImages ? ' + images' : '');
    if (retention && retention.expiring && retention.expiring.indexOf(b.name) !== -1) {
      var expTag = document.createElement('span');
      expTag.className = 'backup-expiring-tag';
      expTag.textContent = 'removed after next backup';
      expTag.title = 'Past the retention window; removed after the next successful backup';
      td1.appendChild(expTag);
    }
    var td2 = document.createElement('td'); td2.textContent = _fmtSize(b.size);
    var td3 = document.createElement('td'); td3.textContent = _fmtDate(b.createdAt);
    var td4 = document.createElement('td');
    td4.className = 'backup-table-actions';
    if (showRestore) {
      var rb = document.createElement('button'); rb.className = 'btn small'; rb.textContent = 'Restore';
      rb.onclick = (function(n) { return function() { _restoreBackup(type, n); }; })(b.name);
      td4.appendChild(rb);
      td4.appendChild(document.createTextNode(' '));
    }
    var db = document.createElement('button'); db.className = 'btn small'; db.style.color = 'var(--red)'; db.textContent = 'Delete';
    db.onclick = (function(n) { return function() { _deleteBackup(type, n); }; })(b.name);
    td4.appendChild(db);
    tr.appendChild(tdCb); tr.appendChild(td1); tr.appendChild(td2); tr.appendChild(td3); tr.appendChild(td4);
    table.appendChild(tr);
  });
  updateSelection();
  container.appendChild(table);
}

function _backupRetentionUrl(type, qs) {
  return (type === 'ctm' ? '/api/storage/backup-retention' : '/api/memda/storage/backup-retention') + qs;
}

// The "Keep backups for N days" control under a backup table's heading. Built with
// createElement/textContent only — never innerHTML — so a retained value can never
// be interpreted as markup.
function _appendBackupRetentionRow(container, type, retention) {
  var row = document.createElement('div');
  row.className = 'backup-retention-row';

  var label = document.createElement('label');
  label.setAttribute('for', 'backup-retention-' + type);
  label.textContent = 'Keep backups for';
  row.appendChild(label);

  var input = document.createElement('input');
  input.type = 'number';
  input.id = 'backup-retention-' + type;
  input.min = '1';
  input.max = '365';
  input.step = '1';
  if (retention) input.value = retention.retention_days;
  else input.disabled = true;
  row.appendChild(input);

  row.appendChild(document.createTextNode(' days'));

  var status = document.createElement('span');
  status.className = 'backup-retention-status';
  status.setAttribute('aria-live', 'polite');

  var save = document.createElement('button');
  save.className = 'btn small';
  save.textContent = 'Save';
  if (retention) {
    save.onclick = function() { _saveBackupRetention(type, input, status); };
    input.onkeydown = function(e) {
      if (e.key === 'Enter') { e.preventDefault(); _saveBackupRetention(type, input, status); }
    };
  } else {
    save.disabled = true;
    status.textContent = 'Retention unavailable';
  }
  row.appendChild(save);

  var hint = document.createElement('span');
  hint.className = 'backup-retention-hint';
  if (retention) {
    hint.textContent = 'Keeps every backup from the ' + retention.retention_days +
      ' most recent days that have one. Older backups are removed after the next backup.';
  }
  row.appendChild(hint);
  row.appendChild(status);
  container.appendChild(row);
}

function _saveBackupRetention(type, input, statusEl) {
  if (!statusEl) return;
  var token = window._ctmState ? window._ctmState.token : '';
  var qs = token ? '?token=' + encodeURIComponent(token) : '';
  statusEl.textContent = 'Saving...';
  fetch(_backupRetentionUrl(type, qs), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ retention_days: Number(input.value) }),
  }).then(function(r) {
    return r.text().then(function(text) {
      var data = {};
      if (text) { try { data = JSON.parse(text); } catch (e) { data = {}; } }
      if (r.status === 400) { statusEl.textContent = 'Enter a whole number from 1 to 365'; return; }
      if (!r.ok || (data && data.error)) {
        statusEl.textContent = 'Save failed: ' + ((data && data.error) || ('HTTP ' + r.status));
        return;
      }
      statusEl.textContent = 'Saved';
      if (typeof showToast === 'function') showToast('Backup retention saved');
      loadBackupsData();
    });
  }).catch(function(e) {
    statusEl.textContent = 'Save failed: ' + (e && e.message ? e.message : String(e));
  });
}

function _appendBackupNotice(container, title, message, tone) {
  var header = document.createElement('div');
  header.className = 'backup-section-header';
  var h3 = document.createElement('h3');
  h3.textContent = title;
  header.appendChild(h3);
  container.appendChild(header);
  var box = document.createElement('div');
  box.className = 'backup-empty';
  if (tone === 'error') box.style.color = 'var(--red)';
  box.textContent = message;
  container.appendChild(box);
}

function _fetchBackupJson(url, timeoutMs) {
  var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  var timer = null;
  if (controller) {
    timer = setTimeout(function() { controller.abort(); }, timeoutMs || 8000);
  }
  return fetch(url, {
    cache: 'no-store',
    headers: { 'Cache-Control': 'no-cache' },
    signal: controller ? controller.signal : undefined,
  }).then(function(r) {
    return r.text().then(function(text) {
      var data = {};
      if (text) {
        try { data = JSON.parse(text); }
        catch (e) { throw new Error('Invalid JSON from ' + url); }
      }
      if (!r.ok || data.error) {
        throw new Error(data.error || ('HTTP ' + r.status + ' from ' + url));
      }
      return data;
    });
  }).catch(function(e) {
    if (e && e.name === 'AbortError') throw new Error('Timed out loading ' + url);
    throw e;
  }).finally(function() {
    if (timer) clearTimeout(timer);
  });
}

function _batchDeleteBackups(type) {
  var selected = _backupSelected[type];
  if (selected.size === 0) return;
  if (!confirm('Delete ' + selected.size + ' ' + (type === 'ctm' ? 'CTM' : 'Brain') + ' backup(s)?')) return;
  var token = window._ctmState ? window._ctmState.token : '';
  var promises = [];
  selected.forEach(function(name) {
    var url = type === 'ctm' ? '/api/backups/' + encodeURIComponent(name) + '?token=' + token : '/api/memda/backups/' + encodeURIComponent(name) + '?token=' + token;
    promises.push(fetch(url, { method: 'DELETE' }));
  });
  Promise.all(promises).then(function() {
    selected.clear();
    if (typeof showToast === 'function') showToast('Deleted ' + promises.length + ' backup(s)');
    loadBackupsData();
  });
}


function _createBackup(type) {
  var token = window._ctmState ? window._ctmState.token : '';
  var url = type === 'ctm' ? '/api/backups?token=' + token : '/api/memda/backups?token=' + token;
  fetch(url, { method: 'POST', headers: {'Content-Type':'application/json'}, body: '{}' })
    .then(function() { if (typeof showToast === 'function') showToast((type === 'ctm' ? 'CTM' : 'Brain') + ' backup created'); loadBackupsData(); })
    // A user-action failure: the toast is keyed so a repeat is collapsed onto the
    // live one, and rateLimitMs 0 (the keyed error default is 30 s) so a second
    // failed click after the first toast closed still shows.
    .catch(function(e) { if (typeof showToast === 'function') showToast('Backup failed', 'var(--red)', 6000, null, { key: 'backups-create-failed', rateLimitMs: 0 }); });
}
function _deleteBackup(type, name) {
  if (!confirm('Delete backup ' + name + '?')) return;
  var token = window._ctmState ? window._ctmState.token : '';
  var url = type === 'ctm' ? '/api/backups/' + encodeURIComponent(name) + '?token=' + token : '/api/memda/backups/' + encodeURIComponent(name) + '?token=' + token;
  fetch(url, { method: 'DELETE' }).then(function() { loadBackupsData(); });
}
function _restoreBackup(type, name) {
  if (!confirm('Restore from ' + name + '? Current data will be backed up first.')) return;
  var token = window._ctmState ? window._ctmState.token : '';
  fetch('/api/backups/restore?token=' + token, { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ name: name }) })
    .then(function() { if (typeof showToast === 'function') showToast('Restored from ' + name); loadBackupsData(); })
    .catch(function(e) { if (typeof showToast === 'function') showToast('Restore failed', 'var(--red)', 6000, null, { key: 'backups-restore-failed', rateLimitMs: 0 }); });
}

// ═══════════ Worktrees Panel ═══════════

// Rolling cache of the last fetched worktree list so modals (merge/delete)
// can look up metadata by branch name without re-querying the server.
