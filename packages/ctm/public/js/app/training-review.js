// public/js/app/training-review.js
// MOVED verbatim out of index.html's inline <script>: the '--- Training Review Modal ---' section (showTrainingReviewModal + its refresh/save helpers).
// Plain classic script, same globals, loads before the inline blob (every top-level statement here is a function
// declaration or a literal `var`). Deliberately NOT strict mode — the sloppy-mode blob it came from must keep its semantics.
// --- Training Review Modal (full-screen, side-by-side comparison) ---

var _currentReviewModalIdx = -1;

async function showTrainingReviewModal(resultId, idx) {
  _currentReviewModalIdx = typeof idx === 'number' ? idx : -1;

  // Remove existing modal
  var existing = document.querySelector('.training-review-overlay');
  if (existing) existing.remove();

  // Create overlay
  var overlay = document.createElement('div');
  overlay.className = 'training-review-overlay';

  var modal = document.createElement('div');
  modal.className = 'training-review-modal';

  // Header
  var header = document.createElement('div');
  header.className = 'training-review-modal-header';
  var headerTitle = document.createElement('span');
  headerTitle.style.cssText = 'font-size:14px;font-weight:600;color:var(--fg,#c0caf5);';
  headerTitle.textContent = 'Training Review';
  header.appendChild(headerTitle);
  var headerMeta = document.createElement('span');
  headerMeta.style.cssText = 'font-size:11px;color:var(--fg-dim,#565f89);';
  headerMeta.textContent = 'Loading...';
  header.appendChild(headerMeta);
  var closeBtn = document.createElement('button');
  closeBtn.textContent = '\u2715 Close';
  closeBtn.style.cssText = 'padding:4px 12px;border-radius:4px;border:1px solid var(--border,#414868);background:transparent;color:var(--fg,#c0caf5);cursor:pointer;font-size:12px;';
  closeBtn.addEventListener('click', function() { overlay.remove(); });
  header.appendChild(closeBtn);
  modal.appendChild(header);

  // Body (loading)
  var body = document.createElement('div');
  body.className = 'training-review-modal-body';
  var loading = document.createElement('div');
  loading.style.cssText = 'text-align:center;padding:40px;color:var(--fg-dim,#565f89);';
  loading.textContent = 'Loading...';
  body.appendChild(loading);
  modal.appendChild(body);

  overlay.appendChild(modal);
  overlay.addEventListener('click', function(e) { if (e.target === overlay) overlay.remove(); });
  document.body.appendChild(overlay);

  // Keyboard navigation
  function handleKeydown(e) {
    if (!document.querySelector('.training-review-overlay')) {
      document.removeEventListener('keydown', handleKeydown);
      return;
    }
    if (e.key === 'Escape') { overlay.remove(); return; }
    if (e.key === 'ArrowLeft' && _currentReviewModalIdx > 0) {
      var prev = _trainingReviewResults[_currentReviewModalIdx - 1];
      if (prev) showTrainingReviewModal(prev.id, _currentReviewModalIdx - 1);
    }
    if (e.key === 'ArrowRight' && _currentReviewModalIdx < _trainingReviewResults.length - 1) {
      var next = _trainingReviewResults[_currentReviewModalIdx + 1];
      if (next) showTrainingReviewModal(next.id, _currentReviewModalIdx + 1);
    }
  }
  document.addEventListener('keydown', handleKeydown);

  // Fetch full result
  try {
    var res = await fetch('/api/models/shadow-results/' + encodeURIComponent(resultId) + '?token=' + state.token).then(function(r) { return r.json(); });
    var r = res.result;
    if (!r) { body.textContent = 'Result not found.'; return; }

    // Update header meta
    headerMeta.textContent = (r.task_type || '') + ' \u00B7 ' + (r.shadow_model || '') + ' vs ' + (r.primary_model || 'Claude') + ' \u00B7 ' + _timeAgo(r.created_at);

    body.replaceChildren(); // clear loading

    // PROMPT section
    var promptSection = document.createElement('div');
    promptSection.style.cssText = 'margin-bottom:16px;';
    var promptHeader = document.createElement('div');
    promptHeader.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;';
    var promptLabel = document.createElement('span');
    promptLabel.style.cssText = 'font-size:12px;font-weight:600;color:var(--fg-dim,#565f89);text-transform:uppercase;letter-spacing:0.5px;';
    promptLabel.textContent = 'Prompt';
    promptHeader.appendChild(promptLabel);
    // Open in Sessions button
    if (r.session_id) {
      var sessBtn = document.createElement('button');
      sessBtn.textContent = 'Open in Sessions';
      sessBtn.style.cssText = 'font-size:11px;padding:3px 10px;border-radius:4px;border:1px solid var(--accent,#7aa2f7);color:var(--accent,#7aa2f7);background:transparent;cursor:pointer;';
      sessBtn.addEventListener('click', function() {
        overlay.remove();
        window.location.hash = '#review=' + r.session_id;
      });
      promptHeader.appendChild(sessBtn);
    }
    promptSection.appendChild(promptHeader);
    var promptBox = document.createElement('div');
    promptBox.style.cssText = 'background:var(--bg-card,#24283b);border:1px solid var(--border,#414868);border-radius:8px;padding:14px;max-height:200px;overflow-y:auto;';
    var promptText = document.createElement('div');
    promptText.style.cssText = 'font-size:12px;line-height:1.6;color:var(--fg,#c0caf5);white-space:pre-wrap;word-break:break-word;';
    promptText.textContent = r.prompt || '(no prompt)';
    promptBox.appendChild(promptText);
    promptSection.appendChild(promptBox);
    body.appendChild(promptSection);

    // SIDE-BY-SIDE comparison
    var comparison = document.createElement('div');
    comparison.className = 'review-comparison';

    // Claude (Primary) column
    var primaryCol = document.createElement('div');
    primaryCol.className = 'review-comparison-col';
    var primaryLabel = document.createElement('div');
    primaryLabel.className = 'review-comparison-label';
    var primaryName = document.createElement('span');
    primaryName.style.color = '#7aa2f7';
    primaryName.textContent = (r.primary_model || 'Claude') + ' (Primary)';
    primaryLabel.appendChild(primaryName);
    var primaryScoreVal = r.primary_score;
    if (primaryScoreVal != null) {
      var primaryScoreBadge = document.createElement('span');
      primaryScoreBadge.className = 'review-score-badge';
      var psColor = primaryScoreVal >= 0.7 ? '#9ece6a' : primaryScoreVal >= 0.5 ? '#e0af68' : '#f7768e';
      primaryScoreBadge.style.cssText = 'background:' + psColor + '22;color:' + psColor + ';';
      primaryScoreBadge.textContent = primaryScoreVal.toFixed(2);
      primaryLabel.appendChild(primaryScoreBadge);
    }
    primaryCol.appendChild(primaryLabel);
    var primaryText = document.createElement('div');
    primaryText.className = 'review-comparison-text';
    primaryText.textContent = r.primary_response || '(no primary response)';
    primaryCol.appendChild(primaryText);
    comparison.appendChild(primaryCol);

    // Shadow column
    var shadowCol = document.createElement('div');
    shadowCol.className = 'review-comparison-col';
    var shadowLabel = document.createElement('div');
    shadowLabel.className = 'review-comparison-label';
    var shadowName = document.createElement('span');
    var shadowWon = r.shadow_score != null && r.primary_score != null && r.shadow_score > r.primary_score;
    shadowName.style.color = shadowWon ? '#9ece6a' : '#bb9af7';
    shadowName.textContent = (r.shadow_model || 'Shadow') + (shadowWon ? ' \u2B06' : '');
    shadowLabel.appendChild(shadowName);
    var shadowScoreVal = r.shadow_score;
    if (shadowScoreVal != null) {
      var shadowScoreBadge = document.createElement('span');
      shadowScoreBadge.className = 'review-score-badge';
      var ssColor = shadowScoreVal >= 0.7 ? '#9ece6a' : shadowScoreVal >= 0.5 ? '#e0af68' : '#f7768e';
      shadowScoreBadge.style.cssText = 'background:' + ssColor + '22;color:' + ssColor + ';';
      shadowScoreBadge.textContent = shadowScoreVal.toFixed(2);
      shadowLabel.appendChild(shadowScoreBadge);
    }
    shadowCol.appendChild(shadowLabel);
    var shadowText = document.createElement('div');
    shadowText.className = 'review-comparison-text';
    shadowText.textContent = r.shadow_response || '(no shadow response)';
    shadowCol.appendChild(shadowText);
    comparison.appendChild(shadowCol);

    body.appendChild(comparison);

    // EVALUATION section
    var evalSection = document.createElement('div');
    evalSection.style.cssText = 'margin-top:16px;';
    var evalHeader = document.createElement('div');
    evalHeader.style.cssText = 'font-size:12px;font-weight:600;color:var(--fg-dim,#565f89);text-transform:uppercase;letter-spacing:0.5px;margin-bottom:6px;';
    var evalMetaText = 'Evaluation';
    if (r.eval_method) evalMetaText += '  \u00B7  Method: ' + r.eval_method;
    if (r.judge_model) evalMetaText += '  \u00B7  Judge: ' + r.judge_model;
    evalHeader.textContent = evalMetaText;
    evalSection.appendChild(evalHeader);
    var evalBox = document.createElement('div');
    evalBox.style.cssText = 'background:var(--bg-card,#24283b);border:1px solid var(--border,#414868);border-radius:8px;padding:14px;';
    var evalText = document.createElement('div');
    evalText.style.cssText = 'font-size:12px;line-height:1.6;color:var(--fg,#c0caf5);white-space:pre-wrap;word-break:break-word;';
    evalText.textContent = r.judge_reasoning || '(no judge reasoning available)';
    evalBox.appendChild(evalText);
    evalSection.appendChild(evalBox);
    body.appendChild(evalSection);

    // Footer actions
    var footer = document.createElement('div');
    footer.className = 'training-review-modal-footer';

    var approveBtn = document.createElement('button');
    approveBtn.textContent = 'Approve \u2014 Include in training';
    approveBtn.style.cssText = 'padding:8px 20px;border-radius:6px;border:1px solid #9ece6a;color:#9ece6a;background:transparent;cursor:pointer;font-size:12px;font-weight:600;';
    approveBtn.addEventListener('click', function() {
      approveBtn.textContent = 'Approved!';
      approveBtn.disabled = true;
      approveBtn.style.opacity = '0.5';
    });
    footer.appendChild(approveBtn);

    var excludeBtn = document.createElement('button');
    excludeBtn.textContent = 'Exclude';
    excludeBtn.style.cssText = 'padding:8px 20px;border-radius:6px;border:1px solid #f7768e;color:#f7768e;background:transparent;cursor:pointer;font-size:12px;';
    excludeBtn.addEventListener('click', function() {
      excludeBtn.textContent = 'Excluded';
      excludeBtn.disabled = true;
      excludeBtn.style.opacity = '0.5';
    });
    footer.appendChild(excludeBtn);

    var reevalBtn = document.createElement('button');
    reevalBtn.textContent = 'Re-evaluate';
    reevalBtn.style.cssText = 'padding:8px 20px;border-radius:6px;border:1px solid var(--accent,#7aa2f7);color:var(--accent,#7aa2f7);background:transparent;cursor:pointer;font-size:12px;';
    reevalBtn.addEventListener('click', async function() {
      reevalBtn.textContent = 'Re-evaluating...';
      reevalBtn.disabled = true;
      try {
        var reRes = await fetch('/api/models/shadow-results/' + encodeURIComponent(resultId) + '/reevaluate?token=' + state.token, { method: 'PUT' }).then(function(r2) { return r2.json(); });
        if (reRes.ok && reRes.result) {
          showTrainingReviewModal(resultId, _currentReviewModalIdx);
        } else {
          reevalBtn.textContent = 'Failed';
          reevalBtn.style.color = '#f7768e';
        }
      } catch (e) {
        reevalBtn.textContent = 'Error';
        reevalBtn.style.color = '#f7768e';
      }
    });
    footer.appendChild(reevalBtn);

    modal.appendChild(footer);

    // Navigation hint
    if (_trainingReviewResults.length > 1) {
      var hint = document.createElement('div');
      hint.className = 'review-modal-nav-hint';
      hint.innerHTML = '<kbd>\u2190</kbd> <kbd>\u2192</kbd> navigate &nbsp; <kbd>Esc</kbd> close';
      modal.appendChild(hint);
    }

  } catch (e) {
    body.textContent = 'Failed to load result: ' + e.message;
  }
}

async function _refreshTrainingReview() {
  try {
    var params = 'page=' + _trainingReviewPage + '&token=' + state.token;
    if (_trainingReviewFilters.verdict) params += '&verdict=' + _trainingReviewFilters.verdict;
    if (_trainingReviewFilters.taskType) params += '&task_type=' + _trainingReviewFilters.taskType;
    if (_trainingReviewFilters.model) params += '&model=' + encodeURIComponent(_trainingReviewFilters.model);
    var res = await fetch('/api/models/training-reviews?' + params).then(function(r) { return r.json(); });
    renderTrainingReview(res);
  } catch (e) {
    console.error('Failed to refresh training review:', e);
  }
}

