'use strict';
// Memda Jobs view.
//
// One record — `jobs` — for every piece of owner-visible scheduled work. This is
// a NATIVE shell view (not a legacy view adapter): it takes its transport from
// `ctx.api`, aborts on `ctx.signal`, and drops every stale write on
// `ctx.isCurrent()`, exactly like views/inbox.js.
//
// The legacy Jobs surface (`MD.renderTasks` over `/api/memda/tasks` +
// `/api/memda/briefing-items`) is deleted in the same change; the seven routes
// this view speaks are the ones http/jobs-api.js owns.
//
// UMD wrapper mirrors public/js/memda/shell.js: browser global
// (`window.MemdaJobsView`) and Node `require` for unit tests.
(function(root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MemdaJobsView = api;
})(typeof window !== 'undefined' ? window : globalThis, function() {
  'use strict';

  var RUN_LIMIT = 20;
  var RESULT_PREVIEW_LINES = 3;
  var FAILED_RUN_STATUSES = ['failed', 'timed_out'];

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function absoluteTime(ms) {
    var n = Number(ms);
    if (!isFinite(n) || n <= 0) return '';
    return new Date(n).toLocaleString();
  }

  function relativeFrom(ms, nowMs) {
    var diff = Number(ms) - (nowMs == null ? Date.now() : nowMs);
    if (!isFinite(diff)) return '';
    var future = diff > 0;
    var abs = Math.abs(diff);
    var minutes = Math.floor(abs / 60000);
    var text;
    if (minutes < 1) text = 'less than a minute';
    else if (minutes < 60) text = minutes + 'm';
    else {
      var hours = Math.floor(minutes / 60);
      if (hours < 24) text = hours + 'h';
      else text = Math.floor(hours / 24) + 'd';
    }
    return future ? 'in ' + text : text + ' ago';
  }

  // The trigger_spec grammar is already words for interval/calendar jobs
  // ("daily at 07:00", "every 30m"); a `once` job stores an ISO instant, which
  // is shown as the local date-time the owner will recognize.
  function scheduleWords(job) {
    var spec = job && job.trigger_spec != null ? String(job.trigger_spec) : '';
    if (job && job.trigger_kind === 'once') {
      var local = absoluteTime(Date.parse(spec));
      return local ? local : spec;
    }
    return spec;
  }

  function formatDuration(ms) {
    var n = Number(ms);
    if (!isFinite(n) || n < 0) return '';
    var seconds = n / 1000;
    if (seconds < 1) return 'took ' + Math.round(n) + ' ms';
    if (seconds < 60) return 'took ' + Math.round(seconds * 10) / 10 + ' s';
    var minutes = Math.floor(seconds / 60);
    if (minutes < 60) return 'took ' + minutes + 'm ' + Math.round(seconds % 60) + 's';
    return 'took ' + Math.floor(minutes / 60) + 'h ' + (minutes % 60) + 'm';
  }

  function statusText(run) {
    var status = (run && run.status) || 'unknown';
    if (run && run.error_class) return status + ' · ' + run.error_class;
    return status;
  }

  function pausedBadgeText(job) {
    if (!job || job.enabled) return '';
    if (job.paused_reason === 'user') return 'Paused by you';
    if (job.paused_reason === 'auto_disabled') {
      var failures = Number(job.consecutive_failures) || 0;
      return 'Auto-paused after ' + failures + ' failure' + (failures === 1 ? '' : 's');
    }
    return job.paused_reason ? 'Paused (' + job.paused_reason + ')' : 'Paused';
  }

  function firstLines(text, count) {
    var value = text == null ? '' : String(text);
    var lines = value.split('\n');
    if (lines.length <= count) return { preview: value, truncated: false };
    return { preview: lines.slice(0, count).join('\n'), truncated: true };
  }

  function isTriggerRecurring(spec) {
    return String(spec || '').indexOf(' at ') !== -1;
  }

  function mount(container, ctx) {
    var api = ctx.api;
    var unmounted = false;
    var requestSeq = 0;
    var jobs = [];

    var root = el('div', 'md-jobs');
    var header = el('div', 'md-jobs-header');
    var title = el('h2', 'md-jobs-title', 'Jobs');
    var newBtn = el('button', 'md-jobs-new', 'New job');
    newBtn.type = 'button';
    newBtn.dataset.memdaJobsAction = 'new';
    header.appendChild(title);
    header.appendChild(newBtn);

    var viewError = el('div', 'md-jobs-error');
    viewError.hidden = true;

    var form = buildForm();
    form.root.hidden = true;

    var list = el('div', 'md-jobs-list');
    var empty = el('div', 'md-jobs-empty', 'No jobs yet.');
    empty.hidden = true;

    root.appendChild(header);
    root.appendChild(viewError);
    root.appendChild(form.root);
    root.appendChild(list);
    root.appendChild(empty);
    container.appendChild(root);

    function guard() {
      return !unmounted && ctx.isCurrent();
    }

    function showViewError(message) {
      viewError.textContent = message;
      viewError.hidden = false;
    }

    function clearViewError() {
      viewError.hidden = true;
      viewError.textContent = '';
    }

    function syncEmpty() {
      empty.hidden = list.children.length > 0;
    }

    // A per-row failure is never a silent no-op: the control was disabled for the
    // duration of the request, so the click must end with either the row changing
    // or a visible line saying why it did not.
    function rowError(row) {
      var existing = row.querySelectorAll ? row.querySelectorAll('.md-jobs-row-error') : [];
      if (existing.length) return existing[0];
      var note = el('div', 'md-jobs-row-error', 'Could not update this job — try again.');
      note.hidden = true;
      row.appendChild(note);
      return note;
    }

    function clearRowError(row) {
      var existing = row.querySelectorAll ? row.querySelectorAll('.md-jobs-row-error') : [];
      for (var i = 0; i < existing.length; i += 1) existing[i].hidden = true;
    }

    function renderRun(run) {
      var row = el('div', 'md-jobs-run');
      row.dataset.status = run.status || '';
      row.dataset.runId = run.id;

      var top = el('div', 'md-jobs-run-top');
      top.appendChild(el('span', 'md-jobs-run-status', statusText(run)));
      top.appendChild(el('span', 'md-jobs-run-trigger', run.trigger || ''));
      top.appendChild(el('span', 'md-jobs-run-started', absoluteTime(run.started_at_ms)));
      var duration = formatDuration(run.duration_ms);
      top.appendChild(el('span', 'md-jobs-run-duration', duration));
      row.appendChild(top);

      if (FAILED_RUN_STATUSES.indexOf(run.status) !== -1) {
        var showBtn = el('button', 'md-jobs-run-error-btn', 'Show error');
        showBtn.type = 'button';
        showBtn.dataset.memdaJobsAction = 'error';
        var artifact = el('pre', 'md-jobs-run-artifact');
        artifact.hidden = true;
        showBtn.onclick = function() {
          if (!artifact.hidden) {
            artifact.hidden = true;
            showBtn.textContent = 'Show error';
            return;
          }
          showBtn.disabled = true;
          api.get('/jobs/' + encodeURIComponent(run.job_id) + '/runs/' + encodeURIComponent(run.id) + '/artifact', { signal: ctx.signal })
            .then(function(result) {
              if (!guard()) return;
              showBtn.disabled = false;
              artifact.textContent = (result && result.text) || '';
              artifact.hidden = false;
              showBtn.textContent = 'Hide error';
            })
            .catch(function(error) {
              if (!guard()) return;
              showBtn.disabled = false;
              // A pruned artifact is a 404 from the route, not a failure of the
              // view: say what it means instead of a generic error.
              if (error && Number(error.status) === 404) {
                artifact.textContent = 'No artifact (pruned)';
                artifact.hidden = false;
                showBtn.textContent = 'Hide error';
                return;
              }
              showBtn.textContent = 'Show error';
              var note = row.querySelectorAll ? row.querySelectorAll('.md-jobs-run-error') : [];
              var line = note.length ? note[0] : el('div', 'md-jobs-run-error', 'Could not load the artifact.');
              if (!note.length) row.appendChild(line);
              line.hidden = false;
            });
        };
        row.appendChild(showBtn);
        row.appendChild(artifact);
      }

      if (run.status === 'succeeded' && run.result_text) {
        var collapsed = firstLines(run.result_text, RESULT_PREVIEW_LINES);
        var result = el('pre', 'md-jobs-run-result');
        result.textContent = collapsed.preview;
        row.appendChild(result);
        if (collapsed.truncated) {
          var more = el('button', 'md-jobs-run-more', 'Show all');
          more.type = 'button';
          more.dataset.memdaJobsAction = 'more';
          more.onclick = function() {
            var expanded = more.textContent === 'Show less';
            result.textContent = expanded ? collapsed.preview : String(run.result_text);
            more.textContent = expanded ? 'Show all' : 'Show less';
          };
          row.appendChild(more);
        }
      }

      return row;
    }

    function renderRuns(job, body) {
      while (body.firstChild) body.removeChild(body.firstChild);
      body.appendChild(el('div', 'md-jobs-runs-loading', 'Loading runs…'));
      api.get('/jobs/' + encodeURIComponent(job.id) + '/runs?limit=' + RUN_LIMIT, { signal: ctx.signal })
        .then(function(result) {
          if (!guard()) return;
          while (body.firstChild) body.removeChild(body.firstChild);
          var runs = (result && result.runs) || [];
          if (runs.length === 0) {
            body.appendChild(el('div', 'md-jobs-runs-empty', 'No runs yet.'));
            return;
          }
          for (var i = 0; i < runs.length; i += 1) body.appendChild(renderRun(runs[i]));
        })
        .catch(function() {
          if (!guard()) return;
          while (body.firstChild) body.removeChild(body.firstChild);
          body.appendChild(el('div', 'md-jobs-runs-error', 'Could not load runs.'));
        });
    }

    function replaceRow(job, nextRow) {
      var current = findRow(job.id);
      if (current && current.parentNode) {
        current.parentNode.insertBefore(nextRow, current);
        current.parentNode.removeChild(current);
      } else {
        list.appendChild(nextRow);
      }
      syncEmpty();
    }

    function findRow(jobId) {
      var rows = list.querySelectorAll ? list.querySelectorAll('.md-jobs-row') : [];
      for (var i = 0; i < rows.length; i += 1) {
        if (rows[i].dataset.memdaJobId === jobId) return rows[i];
      }
      return null;
    }

    function applyPatch(job, patch, row) {
      var toggle = row.querySelectorAll ? row.querySelectorAll('.md-jobs-toggle') : [];
      var buttons = toggle.length ? [toggle[0]] : [];
      if (buttons[0]) buttons[0].disabled = true;
      clearRowError(row);
      api.patch('/jobs/' + encodeURIComponent(job.id), patch, { signal: ctx.signal })
        .then(function(updated) {
          if (!guard()) return;
          applyJobFields(job, updated);
          replaceRow(job, renderRow(job));
        })
        .catch(function() {
          if (!guard()) return;
          if (buttons[0]) buttons[0].disabled = false;
          rowError(row).hidden = false;
        });
    }

    function applyJobFields(job, updated) {
      if (!updated || typeof updated !== 'object') return;
      var keys = Object.keys(updated);
      for (var i = 0; i < keys.length; i += 1) job[keys[i]] = updated[keys[i]];
    }

    function runNow(job, row, btn, note) {
      btn.disabled = true;
      note.hidden = true;
      api.post('/jobs/' + encodeURIComponent(job.id) + '/run', {}, { signal: ctx.signal })
        .then(function(result) {
          if (!guard()) return;
          btn.disabled = false;
          var deferred = result && result.deferred;
          if (deferred) {
            var seconds = Math.max(1, Math.round((Number(result.retry_after_ms) || 1000) / 1000));
            note.textContent = 'Deferred, retry in ' + seconds + 's';
          } else {
            note.textContent = 'Started';
          }
          note.hidden = false;
        })
        .catch(function() {
          if (!guard()) return;
          btn.disabled = false;
          note.textContent = 'Could not start this job — try again.';
          note.hidden = false;
        });
    }

    function confirmDelete(job, row) {
      var confirmRow = row.querySelectorAll ? row.querySelectorAll('.md-jobs-confirm') : [];
      if (!confirmRow.length) return null;
      confirmRow[0].hidden = false;
      return confirmRow[0];
    }

    function renderRow(job) {
      var row = el('div', 'md-jobs-row');
      row.dataset.memdaJobId = job.id;
      row.dataset.enabled = job.enabled ? '1' : '0';

      var top = el('div', 'md-jobs-row-top');
      top.appendChild(el('span', 'md-jobs-name', job.name));
      top.appendChild(el('span', 'md-jobs-schedule', scheduleWords(job)));

      // A disabled job keeps its stored next_run_at_ms (the store does not clear it),
      // so the cell must say `paused` rather than a stale relative time; only an
      // enabled job gets the absolute-time title.
      var next = el('span', 'md-jobs-next', job.enabled
        ? (job.next_run_at_ms ? relativeFrom(job.next_run_at_ms) : 'not scheduled')
        : 'paused');
      if (job.enabled) {
        var absoluteNext = absoluteTime(job.next_run_at_ms);
        if (absoluteNext) next.title = absoluteNext;
      }
      top.appendChild(next);

      var lastRun = job.last_run;
      var status = el('span', 'md-jobs-status', lastRun ? statusText(lastRun) : 'never run');
      status.dataset.status = (lastRun && lastRun.status) || '';
      top.appendChild(status);

      var badge = pausedBadgeText(job);
      if (badge) {
        var paused = el('span', 'md-jobs-paused', badge);
        paused.dataset.reason = job.paused_reason || '';
        top.appendChild(paused);
      }

      var actions = el('div', 'md-jobs-actions');
      var toggle = el('button', 'md-jobs-toggle', job.enabled ? 'Enabled' : 'Paused');
      toggle.type = 'button';
      toggle.dataset.memdaJobsAction = 'toggle';
      toggle.onclick = function() {
        if (toggle.disabled) return;
        applyPatch(job, { enabled: !job.enabled }, row);
      };

      var run = el('button', 'md-jobs-run', 'Run now');
      run.type = 'button';
      run.dataset.memdaJobsAction = 'run';
      var note = el('div', 'md-jobs-run-note');
      note.hidden = true;
      run.onclick = function() {
        if (run.disabled) return;
        runNow(job, row, run, note);
      };

      var expand = el('button', 'md-jobs-expand', 'Runs');
      expand.type = 'button';
      expand.dataset.memdaJobsAction = 'expand';
      var runs = el('div', 'md-jobs-runs');
      runs.hidden = true;
      expand.onclick = function() {
        runs.hidden = !runs.hidden;
        if (runs.hidden) return;
        renderRuns(job, runs);
      };

      var del = el('button', 'md-jobs-delete', 'Delete');
      del.type = 'button';
      del.dataset.memdaJobsAction = 'delete';
      var confirm = el('span', 'md-jobs-confirm');
      confirm.hidden = true;
      var confirmText = el('span', 'md-jobs-confirm-text', 'Delete this job?');
      var confirmYes = el('button', 'md-jobs-confirm-yes', 'Delete');
      confirmYes.type = 'button';
      var confirmNo = el('button', 'md-jobs-confirm-no', 'Cancel');
      confirmNo.type = 'button';
      confirm.appendChild(confirmText);
      confirm.appendChild(confirmYes);
      confirm.appendChild(confirmNo);
      del.onclick = function() { confirmDelete(job, row); };
      confirmNo.onclick = function() { confirm.hidden = true; };
      confirmYes.onclick = function() {
        confirmYes.disabled = true;
        clearRowError(row);
        api.del('/jobs/' + encodeURIComponent(job.id), { signal: ctx.signal })
          .then(function() {
            if (!guard()) return;
            if (row.parentNode) row.parentNode.removeChild(row);
            syncEmpty();
          })
          .catch(function() {
            if (!guard()) return;
            confirmYes.disabled = false;
            confirm.hidden = true;
            rowError(row).hidden = false;
          });
      };

      actions.appendChild(toggle);
      actions.appendChild(run);
      actions.appendChild(expand);
      actions.appendChild(del);
      actions.appendChild(confirm);
      top.appendChild(actions);
      row.appendChild(top);
      row.appendChild(note);
      row.appendChild(runs);
      // Appended up front (hidden) so its position is stable across re-renders; rowError() only reveals it.
      row.appendChild(el('div', 'md-jobs-row-error', 'Could not update this job — try again.')).hidden = true;
      return row;
    }

    function renderList() {
      while (list.firstChild) list.removeChild(list.firstChild);
      for (var i = 0; i < jobs.length; i += 1) list.appendChild(renderRow(jobs[i]));
      syncEmpty();
    }

    function load() {
      requestSeq += 1;
      var seq = requestSeq;
      api.get('/jobs', { signal: ctx.signal })
        .then(function(result) {
          if (!guard() || seq !== requestSeq) return;
          clearViewError();
          jobs = (result && result.jobs) || [];
          renderList();
        })
        .catch(function(error) {
          if (!guard() || seq !== requestSeq) return;
          while (list.firstChild) list.removeChild(list.firstChild);
          empty.hidden = true;
          showViewError('Could not load jobs: ' + ((error && error.message) || 'unknown error'));
        });
    }

    // ── Create form ──

    function buildForm() {
      var formRoot = el('div', 'md-jobs-form');
      var name = el('input', 'md-jobs-form-name');
      name.type = 'text';
      name.value = '';
      name.placeholder = 'Job name';
      name.autocomplete = 'off';

      var kind = el('select', 'md-jobs-form-kind');
      var optPrompt = el('option', null, 'Prompt');
      optPrompt.value = 'prompt';
      var optSkill = el('option', null, 'Skill');
      optSkill.value = 'skill';
      kind.appendChild(optPrompt);
      kind.appendChild(optSkill);
      // Pin the defaults explicitly: a <select> without a `selected` attribute
      // reports whatever the renderer picked, and the create body must be
      // deterministic (prompt/inbox/recurring) before the owner touches it.
      kind.value = 'prompt';

      var prompt = el('textarea', 'md-jobs-form-prompt');
      prompt.rows = 3;
      prompt.value = '';
      prompt.placeholder = 'What should MEMDA do?';
      prompt.autocomplete = 'off';

      var skill = el('input', 'md-jobs-form-skill');
      skill.type = 'text';
      skill.value = '';
      skill.placeholder = 'Skill name';
      skill.autocomplete = 'off';
      skill.hidden = true;

      var schedule = el('input', 'md-jobs-form-schedule');
      schedule.type = 'text';
      schedule.value = '';
      schedule.placeholder = 'daily at 07:00 · every 30m · weekly on monday at 08:00';
      schedule.autocomplete = 'off';

      var once = el('input', 'md-jobs-form-once');
      once.type = 'datetime-local';
      once.value = '';
      once.hidden = true;

      var trigger = el('select', 'md-jobs-form-trigger');
      var optRecurring = el('option', null, 'Recurring');
      optRecurring.value = 'recurring';
      var optOnce = el('option', null, 'One-time');
      optOnce.value = 'once';
      trigger.appendChild(optRecurring);
      trigger.appendChild(optOnce);
      trigger.value = 'recurring';

      var delivery = el('select', 'md-jobs-form-delivery');
      var optInbox = el('option', null, 'Inbox');
      optInbox.value = 'inbox';
      var optSilent = el('option', null, 'Silent');
      optSilent.value = 'silent';
      delivery.appendChild(optInbox);
      delivery.appendChild(optSilent);
      delivery.value = 'inbox';

      var connection = el('input', 'md-jobs-form-connection');
      connection.type = 'text';
      connection.value = '';
      connection.placeholder = 'Required connection (optional)';
      connection.autocomplete = 'off';

      var submit = el('button', 'md-jobs-form-submit', 'Create job');
      submit.type = 'button';
      var cancel = el('button', 'md-jobs-form-cancel', 'Cancel');
      cancel.type = 'button';

      var formError = el('div', 'md-jobs-form-error');
      formError.hidden = true;

      kind.onchange = function() {
        var isPrompt = kind.value === 'prompt';
        prompt.hidden = !isPrompt;
        skill.hidden = isPrompt;
      };
      trigger.onchange = function() {
        var onceSelected = trigger.value === 'once';
        schedule.hidden = onceSelected;
        once.hidden = !onceSelected;
      };

      var fields = el('div', 'md-jobs-form-fields');
      fields.appendChild(name);
      fields.appendChild(kind);
      fields.appendChild(prompt);
      fields.appendChild(skill);
      fields.appendChild(trigger);
      fields.appendChild(schedule);
      fields.appendChild(once);
      fields.appendChild(delivery);
      fields.appendChild(connection);
      formRoot.appendChild(fields);
      formRoot.appendChild(formError);
      var actions = el('div', 'md-jobs-form-actions');
      actions.appendChild(submit);
      actions.appendChild(cancel);
      formRoot.appendChild(actions);

      function showFormError(message) {
        formError.textContent = message;
        formError.hidden = false;
      }

      function buildBody() {
        var kindValue = kind.value === 'skill' ? 'skill' : 'prompt';
        var body = {
          name: name.value.trim(),
          action_kind: kindValue,
          delivery: delivery.value,
        };
        if (kindValue === 'prompt') body.prompt = prompt.value;
        else body.action_ref = skill.value.trim();
        if (trigger.value === 'once') {
          body.trigger_kind = 'once';
          body.trigger_spec = once.value ? new Date(once.value).toISOString() : '';
        } else {
          var spec = schedule.value.trim();
          // Removes the client-side inference: the server keeps owning the
          // trigger_kind/trigger_spec pair the store validates.
          body.trigger_kind = isTriggerRecurring(spec) ? 'calendar' : 'interval';
          body.trigger_spec = spec;
        }
        var connectionValue = connection.value.trim();
        if (connectionValue) body.requires_connection = connectionValue;
        return body;
      }

      submit.onclick = function() {
        if (submit.disabled) return;
        formError.hidden = true;
        formError.textContent = '';
        submit.disabled = true;
        api.post('/jobs', buildBody(), { signal: ctx.signal })
          .then(function(job) {
            if (!guard()) return;
            submit.disabled = false;
            jobs = [job].concat(jobs);
            formRoot.hidden = true;
            renderList();
          })
          .catch(function(error) {
            if (!guard()) return;
            submit.disabled = false;
            // 400 invalid_job carries the store's own message; show it, not a generic line.
            showFormError(((error && error.message) || 'Could not create this job.').toString());
          });
      };

      cancel.onclick = function() {
        formRoot.hidden = true;
        formError.hidden = true;
      };

      return {
        root: formRoot,
        name: name,
        kind: kind,
        prompt: prompt,
        skill: skill,
        schedule: schedule,
        once: once,
        trigger: trigger,
        delivery: delivery,
        connection: connection,
        submit: submit,
        showFormError: showFormError,
      };
    }

    newBtn.onclick = function() {
      form.root.hidden = !form.root.hidden;
    };

    load();

    return {
      unmount: function() {
        unmounted = true;
        requestSeq += 1;
      },
    };
  }

  return {
    id: 'jobs',
    title: 'Jobs',
    mount: mount,
  };
});
