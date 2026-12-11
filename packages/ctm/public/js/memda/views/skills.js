'use strict';
// Memda Skills view.
//
// A skill is a SKILL.md folder with an enabled state and an execution history —
// and nothing else. Schedules live in `jobs`, so this view has no
// interval field, no schedule field and no "run at" control: a scheduled skill is
// a `jobs` row with `action_kind='skill'` and shows up here as "used by jobs".
//
// This is a NATIVE shell view (not a legacy view adapter): it takes its transport
// from `ctx.api`, aborts on `ctx.signal`, and drops every stale write on
// `ctx.isCurrent()`, exactly like views/jobs.js and views/inbox.js.
//
// Two sections, and only two:
//   1. Memda skills   — enabled toggle, description, used-by jobs, last 20
//                        executions (status + error_class); a failed execution
//                        expands to the artifact text fetched on demand from
//                        GET /skills/:id/executions/:eid/artifact.
//   2. Claude Code skills (~/.claude/skills) — READ-ONLY list, names and
//                        descriptions only.
//
// The legacy Skills surface (MD.renderSkills / renderSkillsContent /
// _categorizeClaudeSkill, the facets/analytics/ownership panels, the Logs/Error
// tab, the skill editor and the bulk import) is deleted in the same change.
//
// UMD wrapper mirrors public/js/memda/shell.js: browser global
// (`window.MemdaSkillsView`) and Node `require` for unit tests.
(function(root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MemdaSkillsView = api;
})(typeof window !== 'undefined' ? window : globalThis, function() {
  'use strict';

  var EXECUTION_LIMIT = 20;
  // A status that can carry a captured failure body. `succeeded` rows render
  // nothing extra: the row's own result text is not part of the frozen contract
  // and skill_executions keeps only status/duration/error_class/path.
  var FAILED_STATUSES = ['failed', 'error', 'timed_out'];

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

  function executionStatusText(execution) {
    var status = (execution && execution.status) || 'unknown';
    if (execution && execution.error_class) return status + ' · ' + execution.error_class;
    return status;
  }

  // A filesystem-only catalog entry (`filesystem:<source>:<name>`) has no `skills`
  // row, so there is nothing to toggle and no execution history to show.
  function isFilesystemOnly(skill) {
    return String((skill && skill.id) || '').indexOf('filesystem:') === 0;
  }

  function mount(container, ctx) {
    var api = ctx.api;
    var unmounted = false;
    var requestSeq = 0;
    var skills = [];
    var claudeCodeSkills = [];

    var root = el('div', 'md-skills');

    var header = el('div', 'md-skills-header');
    header.appendChild(el('h2', 'md-skills-title', 'Skills'));
    root.appendChild(header);

    var viewError = el('div', 'md-skills-error');
    viewError.hidden = true;
    root.appendChild(viewError);

    // ── Section 1: Memda skills ──
    var memdaSection = el('section', 'md-skills-section');
    memdaSection.appendChild(el('h3', 'md-skills-section-title', 'Memda skills'));
    var memdaList = el('div', 'md-skills-list');
    var memdaEmpty = el('div', 'md-skills-empty', 'No skills installed.');
    memdaEmpty.hidden = true;
    memdaSection.appendChild(memdaList);
    memdaSection.appendChild(memdaEmpty);
    root.appendChild(memdaSection);

    // ── Section 2: Claude Code skills (read-only) ──
    var ccSection = el('section', 'md-skills-section md-skills-claude-code');
    ccSection.appendChild(el('h3', 'md-skills-section-title', 'Claude Code skills'));
    var ccNote = el('div', 'md-skills-cc-note', 'Read-only — these live in ~/.claude/skills.');
    ccSection.appendChild(ccNote);
    var ccList = el('div', 'md-skills-cc-list');
    var ccEmpty = el('div', 'md-skills-cc-empty', 'No Claude Code skills found.');
    ccEmpty.hidden = true;
    ccSection.appendChild(ccList);
    ccSection.appendChild(ccEmpty);
    root.appendChild(ccSection);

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
      memdaEmpty.hidden = memdaList.children.length > 0;
    }

    // A per-row failure is never a silent no-op: the control was disabled for the
    // duration of the request, so the click must end with either the row changing
    // or a visible line saying why it did not.
    function rowError(row) {
      var existing = row.querySelectorAll ? row.querySelectorAll('.md-skills-row-error') : [];
      if (existing.length) return existing[0];
      var note = el('div', 'md-skills-row-error', 'Could not update this skill — try again.');
      note.hidden = true;
      row.appendChild(note);
      return note;
    }

    function clearRowError(row) {
      var existing = row.querySelectorAll ? row.querySelectorAll('.md-skills-row-error') : [];
      for (var i = 0; i < existing.length; i += 1) existing[i].hidden = true;
    }

    function renderExecution(skill, execution) {
      var row = el('div', 'md-skills-execution');
      row.dataset.status = execution.status || '';
      row.dataset.executionId = execution.id;

      var top = el('div', 'md-skills-execution-top');
      top.appendChild(el('span', 'md-skills-execution-status', executionStatusText(execution)));
      top.appendChild(el('span', 'md-skills-execution-started', absoluteTime(execution.started_at_ms)));
      top.appendChild(el('span', 'md-skills-execution-duration', formatDuration(execution.duration_ms)));
      row.appendChild(top);

      if (FAILED_STATUSES.indexOf(execution.status) !== -1) {
        var showBtn = el('button', 'md-skills-execution-error-btn', 'Show output');
        showBtn.type = 'button';
        showBtn.dataset.memdaSkillsAction = 'artifact';
        var artifact = el('pre', 'md-skills-execution-artifact');
        artifact.hidden = true;
        showBtn.onclick = function() {
          if (!artifact.hidden) {
            artifact.hidden = true;
            showBtn.textContent = 'Show output';
            return;
          }
          showBtn.disabled = true;
          api.get('/skills/' + encodeURIComponent(skill.id) + '/executions/'
            + encodeURIComponent(execution.id) + '/artifact', { signal: ctx.signal })
            .then(function(result) {
              if (!guard()) return;
              showBtn.disabled = false;
              // textContent, never innerHTML: artifact text is captured program
              // output and must render as text, escaped by the DOM.
              artifact.textContent = (result && result.text) || '';
              artifact.hidden = false;
              showBtn.textContent = 'Hide output';
            })
            .catch(function(error) {
              if (!guard()) return;
              showBtn.disabled = false;
              // A pruned artifact is a 404 from the route, not a failure of the
              // view: say what it means instead of a generic error.
              if (error && Number(error.status) === 404) {
                artifact.textContent = 'No output stored (pruned)';
                artifact.hidden = false;
                showBtn.textContent = 'Hide output';
                return;
              }
              showBtn.textContent = 'Show output';
              var note = row.querySelectorAll ? row.querySelectorAll('.md-skills-execution-error') : [];
              var line = note.length ? note[0] : el('div', 'md-skills-execution-error', 'Could not load the output.');
              if (!note.length) row.appendChild(line);
              line.hidden = false;
            });
        };
        row.appendChild(showBtn);
        row.appendChild(artifact);
      }

      return row;
    }

    function renderExecutions(skill, body) {
      while (body.firstChild) body.removeChild(body.firstChild);
      var executions = (skill && skill.executions) || [];
      if (executions.length === 0) {
        body.appendChild(el('div', 'md-skills-executions-empty', 'No executions yet.'));
        return;
      }
      var table = el('div', 'md-skills-executions-table');
      for (var i = 0; i < executions.length && i < EXECUTION_LIMIT; i += 1) {
        table.appendChild(renderExecution(skill, executions[i]));
      }
      body.appendChild(table);
    }

    function applyPatch(skill, patch, row) {
      var toggles = row.querySelectorAll ? row.querySelectorAll('.md-skills-toggle') : [];
      var toggle = toggles.length ? toggles[0] : null;
      if (toggle) toggle.disabled = true;
      clearRowError(row);
      api.patch('/skills/' + encodeURIComponent(skill.id), patch, { signal: ctx.signal })
        .then(function(result) {
          if (!guard()) return;
          // The route answers `{data: {ok, id, enabled}}` (the skills family's
          // envelope); fall back to the requested value if it is absent.
          var payload = result && result.data ? result.data : result;
          var enabled = payload && payload.enabled !== undefined ? payload.enabled : patch.enabled;
          skill.enabled = enabled ? 1 : 0;
          row.dataset.enabled = skill.enabled ? '1' : '0';
          if (toggle) {
            toggle.disabled = false;
            toggle.textContent = skill.enabled ? 'Enabled' : 'Paused';
            toggle.dataset.enabled = row.dataset.enabled;
          }
        })
        .catch(function() {
          if (!guard()) return;
          if (toggle) toggle.disabled = false;
          rowError(row).hidden = false;
        });
    }

    function renderSkill(skill) {
      var row = el('div', 'md-skills-row');
      row.dataset.memdaSkillId = skill.id;
      row.dataset.enabled = skill.enabled ? '1' : '0';

      var top = el('div', 'md-skills-row-top');
      top.appendChild(el('span', 'md-skills-name', skill.name));

      var toggle = el('button', 'md-skills-toggle', skill.enabled ? 'Enabled' : 'Paused');
      toggle.type = 'button';
      toggle.dataset.memdaSkillsAction = 'toggle';
      toggle.dataset.enabled = skill.enabled ? '1' : '0';
      if (isFilesystemOnly(skill)) {
        // No `skills` row: PATCH would 404. Say so instead of offering a dead
        // control.
        toggle.disabled = true;
        toggle.textContent = 'Not managed';
        toggle.title = 'This skill exists on disk only.';
      } else {
        toggle.onclick = function() {
          if (toggle.disabled) return;
          applyPatch(skill, { enabled: skill.enabled ? 0 : 1 }, row);
        };
      }
      top.appendChild(toggle);
      row.appendChild(top);

      var description = el('div', 'md-skills-description', skill.description || '');
      description.hidden = !skill.description;
      row.appendChild(description);

      // No schedule field, ever: what a skill is scheduled by is the jobs
      // that name it, and nothing else.
      var jobs = (skill && skill.used_by_jobs) || [];
      var usedBy = el('div', 'md-skills-used-by');
      if (jobs.length === 0) {
        usedBy.textContent = 'Used by jobs: none';
      } else {
        var names = [];
        for (var i = 0; i < jobs.length; i += 1) names.push(jobs[i] && jobs[i].name ? jobs[i].name : jobs[i] && jobs[i].id);
        usedBy.textContent = 'Used by jobs: ' + names.join(', ');
      }
      row.appendChild(usedBy);

      var expand = el('button', 'md-skills-expand', 'Executions');
      expand.type = 'button';
      expand.dataset.memdaSkillsAction = 'executions';
      var executions = el('div', 'md-skills-executions');
      executions.hidden = true;
      expand.onclick = function() {
        executions.hidden = !executions.hidden;
        if (executions.hidden) return;
        renderExecutions(skill, executions);
      };
      row.appendChild(expand);
      row.appendChild(executions);
      // Appended up front (hidden) so its position is stable across re-renders;
      // rowError() only reveals it.
      var sticky = el('div', 'md-skills-row-error', 'Could not update this skill — try again.');
      sticky.hidden = true;
      row.appendChild(sticky);
      return row;
    }

    function renderSkillList() {
      while (memdaList.firstChild) memdaList.removeChild(memdaList.firstChild);
      for (var i = 0; i < skills.length; i += 1) memdaList.appendChild(renderSkill(skills[i]));
      syncEmpty();
    }

    function renderClaudeCodeList() {
      while (ccList.firstChild) ccList.removeChild(ccList.firstChild);
      for (var i = 0; i < claudeCodeSkills.length; i += 1) {
        var skill = claudeCodeSkills[i];
        var row = el('div', 'md-skills-cc-row');
        row.dataset.memdaCcSkill = skill.name;
        row.appendChild(el('span', 'md-skills-cc-name', skill.name));
        if (skill.description) row.appendChild(el('span', 'md-skills-cc-description', skill.description));
        ccList.appendChild(row);
      }
      ccEmpty.hidden = ccList.children.length > 0;
    }

    function load() {
      requestSeq += 1;
      var seq = requestSeq;
      api.get('/skills', { signal: ctx.signal })
        .then(function(result) {
          if (!guard() || seq !== requestSeq) return;
          clearViewError();
          var data = (result && result.data) || [];
          // Archived rows are junk the redesign deletes (migration 96); never
          // list one as a live skill.
          skills = [];
          for (var i = 0; i < data.length; i += 1) {
            if (data[i] && data[i].ownership === 'archived') continue;
            skills.push(data[i]);
          }
          renderSkillList();
        })
        .catch(function(error) {
          if (!guard() || seq !== requestSeq) return;
          while (memdaList.firstChild) memdaList.removeChild(memdaList.firstChild);
          memdaEmpty.hidden = true;
          showViewError('Could not load skills: ' + ((error && error.message) || 'unknown error'));
        });
    }

    function loadClaudeCode() {
      api.get('/skills/claude-code', { signal: ctx.signal })
        .then(function(result) {
          if (!guard()) return;
          claudeCodeSkills = (result && result.data) || [];
          renderClaudeCodeList();
        })
        .catch(function() {
          if (!guard()) return;
          // A missing server route is not a skill error: the read-only list is
          // simply empty (Claude Code may not be installed on this machine).
          claudeCodeSkills = [];
          renderClaudeCodeList();
        });
    }

    load();
    loadClaudeCode();

    return {
      unmount: function() {
        unmounted = true;
        requestSeq += 1;
      },
    };
  }

  return {
    id: 'skills',
    title: 'Skills',
    mount: mount,
  };
});
