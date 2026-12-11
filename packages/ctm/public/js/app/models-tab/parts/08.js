// @split-classic-member v3 packages/ctm/public/js/app/models-tab.js 8
// @split-classic-source-sha256 6921029f98e5476adfa16ded327fd015b0e4b422a477b1fbffeb6378cd7a59b0
function _buildSparklineSVG(data) {
  if (!data || !data.length) return '';
  var w = 80, ht = 24, pad = 2;
  var vals = data.map(function(d) { return d.avg_quality || 0; });
  var min = Math.min.apply(null, vals), max = Math.max.apply(null, vals);
  var range = max - min || 0.1;
  var points = vals.map(function(v, i) {
    var x = pad + (i / Math.max(vals.length - 1, 1)) * (w - 2 * pad);
    var y = ht - pad - ((v - min) / range) * (ht - 2 * pad);
    return x.toFixed(1) + ',' + y.toFixed(1);
  }).join(' ');
  return '<svg width="' + w + '" height="' + ht + '" viewBox="0 0 ' + w + ' ' + ht + '" style="vertical-align:middle;"><polyline points="' + points + '" fill="none" stroke="#7aa2f7" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
}

function _benchScoreValue(b) {
  var v = b && b.trusted_avg_score != null ? b.trusted_avg_score : b && b.avg_score;
  v = Number(v);
  return isFinite(v) ? v : null;
}
function _benchTrustStatus(b) {
  if (b && b.trust_status) return String(b.trust_status);
  var trusted = Number((b && b.trusted_evals) || 0);
  var minTrusted = Number((b && b.min_trusted_evals) || 10);
  if (trusted >= minTrusted) return 'trusted';
  return trusted > 0 ? 'provisional' : 'legacy';
}
function _benchTrustColor(status) {
  if (status === 'trusted') return '#9ece6a';
  if (status === 'provisional') return '#e0af68';
  return '#f7768e';
}
function _benchCiLabel(b) {
  var low = b && b.trusted_score_confidence_low != null ? b.trusted_score_confidence_low : b && b.score_confidence_low;
  var high = b && b.trusted_score_confidence_high != null ? b.trusted_score_confidence_high : b && b.score_confidence_high;
  low = Number(low);
  high = Number(high);
  if (!isFinite(low) || !isFinite(high)) return '-';
  return low.toFixed(2) + '-' + high.toFixed(2);
}
function _benchMetaValue(v) {
  if (Array.isArray(v)) return v.length ? v.join(', ') : '-';
  if (v == null || v === '') return '-';
  return String(v);
}

function renderScorecardDashboard(scorecard, models, benchmarks, benchmarkCoverage) {
  var el = document.getElementById('models-scorecard-dashboard');
  var filtered = scorecard.filter(function(m) { return m.stats && m.stats.total_evals > 0; });
  var hasProd = filtered.length > 0;
  var hasBench = benchmarks && benchmarks.length > 0;

  var h = '<div class="shadow-config-panel model-scorecard-panel">' +
    '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">' +
    '<span style="font-size:13px;font-weight:600;color:var(--fg,#c0caf5);">Scorecard</span>' +
    '<div class="scorecard-toggle" style="display:flex;gap:2px;">';
  [7, 30, 90, 'all'].forEach(function(d) {
    var active = String(d) === String(_scorecardDays);
    h += '<button data-sc-days="' + d + '" style="padding:3px 10px;border-radius:4px;font-size:11px;cursor:pointer;border:1px solid ' + (active ? 'var(--accent,#7aa2f7)' : 'var(--border,#414868)') + ';background:' + (active ? 'var(--accent,#7aa2f7)' : 'transparent') + ';color:' + (active ? '#1a1b26' : 'var(--fg-dim,#565f89)') + ';font-weight:' + (active ? '600' : '400') + ';">' + _scorecardRangeLabel(d) + '</button>';
  });
  h += '</div></div>';

  if (!hasProd && !hasBench) {
    h += '<div style="color:var(--fg-dim,#565f89);font-size:12px;padding:8px 0;">No evaluation data yet. Run benchmarks from the Eval tab or enable shadow evaluation.</div></div>';
    el.innerHTML = DOMPurify.sanitize(h, { ADD_ATTR: ['style', 'data-sc-days'] });
    el.querySelectorAll('[data-sc-days]').forEach(function(btn) {
      btn.addEventListener('click', function() { _setScorecardRange(btn.dataset.scDays); });
    });
    return;
  }

  // -- Benchmark Eval Cards (from eval_benchmark_runs) --
  if (hasBench) {
    var catNames = { codeGen: 'Code Gen', toolUse: 'Tool Use', planning: 'Planning', efficiency: 'Efficiency' };
    var catColors = { codeGen: '#7dcfff', toolUse: '#9ece6a', planning: '#bb9af7', efficiency: '#ff9e64' };
    var pColors = { anthropic: '#ff9e64', openai: '#9ece6a', google: '#7aa2f7', ollama: '#bb9af7', deepseek: '#5b8def', moonshot: '#a78bfa', zai: '#7dcfff' };

    h += '<div style="margin-bottom:6px;display:flex;align-items:center;gap:8px;">' +
      '<span style="font-size:12px;font-weight:500;color:var(--fg-dim,#565f89);">Benchmark Evaluations</span>' +
      '<span style="font-size:9px;padding:1px 6px;border-radius:3px;background:#7aa2f722;color:#7aa2f7;">eval_benchmark_runs</span>' +
    '</div>';

    var cov = benchmarkCoverage || {};
    var omitted = cov.omitted || {};
    var coverageBits = [];
    if (omitted.older_groups) {
      coverageBits.push(omitted.older_groups + ' older model group' + (omitted.older_groups === 1 ? '' : 's') + ' outside ' + _scorecardRangeLabel(_scorecardDays));
    }
    if (omitted.legacy_unknown_rows) {
      coverageBits.push(omitted.legacy_unknown_rows + ' legacy row' + (omitted.legacy_unknown_rows === 1 ? '' : 's') + ' with unknown model/provider omitted');
    }
    if (coverageBits.length) {
      h += '<div style="margin:-2px 0 8px 0;color:var(--fg-dim,#565f89);font-size:11px;">' + escHtml(coverageBits.join(' | ')) + '</div>';
    }
    var trustedGroups = 0, provisionalGroups = 0, legacyGroups = 0;
    benchmarks.forEach(function(b) {
      var status = _benchTrustStatus(b);
      if (status === 'trusted') trustedGroups++;
      else if (status === 'provisional') provisionalGroups++;
      else legacyGroups++;
    });
    h += '<div style="margin:-2px 0 8px 0;color:var(--fg-dim,#565f89);font-size:11px;">Trust coverage: ' +
      '<span style="color:#9ece6a;">' + trustedGroups + ' trusted</span>, ' +
      '<span style="color:#e0af68;">' + provisionalGroups + ' provisional</span>, ' +
      '<span style="color:#f7768e;">' + legacyGroups + ' legacy</span> model groups</div>';

    // Comparison table
    h += '<div style="overflow-x:auto;margin-bottom:14px;"><table style="width:100%;border-collapse:collapse;font-size:12px;">' +
      '<thead><tr style="background:var(--bg-card,#24283b);color:var(--fg-dim,#565f89);text-align:left;">' +
      '<th style="padding:8px 14px;font-weight:500;">Model</th>' +
      '<th style="padding:8px;font-weight:500;">Composite</th>' +
      '<th style="padding:8px;font-weight:500;">Trust</th>' +
      '<th style="padding:8px;font-weight:500;">CI</th>' +
      '<th style="padding:8px;font-weight:500;">Code Gen</th>' +
      '<th style="padding:8px;font-weight:500;">Tool Use</th>' +
      '<th style="padding:8px;font-weight:500;">Planning</th>' +
      '<th style="padding:8px;font-weight:500;">Efficiency</th>' +
      '<th style="padding:8px;font-weight:500;">Evals</th>' +
      '<th style="padding:8px;font-weight:500;">Throughput</th>' +
      '<th style="padding:8px;font-weight:500;">Avg Latency</th>' +
      '</tr></thead><tbody>';

    benchmarks.forEach(function(b, idx) {
      var q = _benchScoreValue(b);
      var qColor = _qualityZoneColor(q || 0);
      var provBadge = '<span style="font-size:9px;padding:1px 5px;border-radius:3px;background:' + (pColors[b.provider] || '#565f89') + '22;color:' + (pColors[b.provider] || '#565f89') + ';margin-left:6px;">' + escHtml(b.provider) + '</span>';
      var rankBadge = idx === 0 ? '<span style="font-size:9px;padding:1px 5px;border-radius:3px;background:#9ece6a22;color:#9ece6a;margin-left:4px;">#1</span>' : '';
      var trustStatus = _benchTrustStatus(b);
      var trustColor = _benchTrustColor(trustStatus);
      var trustedEvals = Number(b.trusted_evals || 0);
      var minTrusted = Number(b.min_trusted_evals || 10);
      var trustBadge = '<span style="font-size:9px;padding:1px 5px;border-radius:3px;background:' + trustColor + '22;color:' + trustColor + ';font-weight:600;">' + escHtml(trustStatus.toUpperCase()) + '</span>';
      var trustDetail = trustedEvals + '/' + minTrusted + ' trusted';
      var ciLabel = _benchCiLabel(b);

      var successfulEvals = b.successful_evals != null ? b.successful_evals : b.total_evals;
      var errorCount = b.errors || 0;
      var evalText = errorCount ? (successfulEvals + '/' + b.total_evals + ' ok') : String(b.total_evals);
      var errorBadge = errorCount ? '<span style="font-size:9px;padding:1px 5px;border-radius:3px;background:#f7768e22;color:#f7768e;margin-left:5px;">' + errorCount + ' fail</span>' : '';

      h += '<tr data-bench-idx="' + idx + '" style="border-top:1px solid var(--border,#292e42);cursor:pointer;">' +
        '<td style="padding:6px 14px;color:var(--fg,#c0caf5);font-weight:500;">' + escHtml(b.model) + provBadge + rankBadge + '</td>' +
        '<td style="padding:6px 8px;color:' + qColor + ';font-weight:600;">' + (successfulEvals && q != null ? q.toFixed(3) : '-') + '</td>' +
        '<td style="padding:6px 8px;">' + trustBadge + '<div style="font-size:9px;color:var(--fg-dim,#565f89);margin-top:2px;">' + escHtml(trustDetail) + '</div></td>' +
        '<td style="padding:6px 8px;color:var(--fg-dim,#565f89);font-variant-numeric:tabular-nums;">' + escHtml(ciLabel) + '</td>';

      // Category scores with inline bars
      ['codeGen', 'toolUse', 'planning', 'efficiency'].forEach(function(cat) {
        var v = b.categories ? (b.categories[cat] || 0) : 0;
        var pct = Math.round(v * 100);
        var c = catColors[cat];
        h += '<td style="padding:6px 8px;">' +
          '<div style="display:flex;align-items:center;gap:6px;">' +
          '<div style="width:48px;height:6px;border-radius:3px;background:#292e42;overflow:hidden;">' +
          '<div style="width:' + pct + '%;height:100%;background:' + c + ';border-radius:3px;"></div></div>' +
          '<span style="color:' + c + ';font-size:11px;font-weight:500;">' + (v ? v.toFixed(2) : '-') + '</span>' +
          '</div></td>';
      });

      var tokSec = b.avg_tok_per_sec != null ? Math.round(b.avg_tok_per_sec) + ' tok/s' : '—';
      h += '<td style="padding:6px 8px;color:#7dcfff;">' + escHtml(evalText) + errorBadge + '</td>' +
        '<td style="padding:6px 8px;color:' + (b.avg_tok_per_sec != null ? '#9ece6a' : 'var(--fg-dim,#565f89)') + ';font-weight:500;">' + tokSec + '</td>' +
        '<td style="padding:6px 8px;color:var(--fg-dim,#565f89);">' + (b.avg_latency_ms ? Math.round(b.avg_latency_ms / 1000) + 's' : '-') + '</td>' +
      '</tr>';

      // Expandable detail row with radar + all 11 dimensions
      h += '<tr data-bench-detail="' + idx + '" style="display:none;"><td colspan="11" style="padding:0;background:var(--bg,#1a1b26);"></td></tr>';
    });
    h += '</tbody></table></div>';

    // Category comparison mini-bars (best model per category)
    h += '<div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:14px;">';
    ['codeGen', 'toolUse', 'planning', 'efficiency'].forEach(function(cat) {
      var best = null, bestVal = -1;
      benchmarks.forEach(function(b) {
        var v = b.categories ? (b.categories[cat] || 0) : 0;
        if (v > bestVal) { bestVal = v; best = b; }
      });
      if (best) {
        h += '<div style="flex:1;min-width:120px;padding:8px 12px;border-radius:6px;background:var(--bg-card,#24283b);border:1px solid var(--border,#292e42);">' +
          '<div style="font-size:10px;color:' + catColors[cat] + ';font-weight:600;margin-bottom:4px;">' + catNames[cat] + '</div>' +
          '<div style="font-size:12px;color:var(--fg,#c0caf5);font-weight:500;">' + escHtml(best.model) + '</div>' +
          '<div style="font-size:14px;color:' + catColors[cat] + ';font-weight:700;">' + bestVal.toFixed(2) + '</div>' +
        '</div>';
      }
    });
    h += '</div>';
  }

  // -- Production Data Table (from model_evaluations) --
  if (hasProd) {
    h += '<div style="margin-bottom:6px;display:flex;align-items:center;gap:8px;">' +
      '<span style="font-size:12px;font-weight:500;color:var(--fg-dim,#565f89);">Production Router</span>' +
      '<span style="font-size:9px;padding:1px 6px;border-radius:3px;background:#9ece6a22;color:#9ece6a;">model_evaluations</span>' +
    '</div>';

    h += '<div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;font-size:12px;">' +
      '<thead><tr style="background:var(--bg-card,#24283b);color:var(--fg-dim,#565f89);text-align:left;">' +
      '<th style="padding:8px 14px;font-weight:500;">Model</th>' +
      '<th style="padding:8px;font-weight:500;">Task Scores</th>' +
      '<th style="padding:8px;font-weight:500;">Win Rate</th>' +
      '<th style="padding:8px;font-weight:500;">Evals</th>' +
      '<th style="padding:8px;font-weight:500;">Avg Quality</th>' +
      '<th style="padding:8px;font-weight:500;">Trend</th>' +
      '</tr></thead><tbody>';
    filtered.forEach(function(m) {
      var q = m.stats.avg_quality || 0;
      var qColor = _qualityZoneColor(q);
      var zone = _qualityZoneClass(q);
      var pType = (m.provider_id || '').split('-')[0];
      var pColors2 = { anthropic: '#ff9e64', openai: '#9ece6a', google: '#7aa2f7', ollama: '#bb9af7', deepseek: '#5b8def', moonshot: '#a78bfa', zai: '#7dcfff' };
      var providerBadge = pType ? '<span style="font-size:9px;padding:1px 5px;border-radius:3px;background:' + (pColors2[pType] || '#565f89') + '22;color:' + (pColors2[pType] || '#565f89') + ';margin-left:6px;">' + escHtml(pType) + '</span>' : '';
      h += '<tr data-sc-model="' + escHtml(m.id) + '" style="border-top:1px solid var(--border,#292e42);cursor:pointer;" class="quality-zone ' + zone + '">' +
        '<td style="padding:6px 14px;color:var(--fg,#c0caf5);font-weight:500;">' + escHtml(m.display_name) + providerBadge + '</td>' +
        '<td style="padding:6px 8px;" data-sc-task-bars="' + escHtml(m.display_name) + '"><span style="color:var(--fg-dim,#565f89);font-size:10px;">...</span></td>' +
        '<td style="padding:6px 8px;" data-sc-win-model="' + escHtml(m.display_name) + '"><span style="color:var(--fg-dim,#565f89);font-size:10px;">...</span></td>' +
        '<td style="padding:6px 8px;color:#7dcfff;">' + m.stats.total_evals + '</td>' +
        '<td style="padding:6px 8px;color:' + qColor + ';font-weight:600;">' + (q ? q.toFixed(2) : '-') + '</td>' +
        '<td style="padding:6px 8px;" class="sparkline-cell" data-sparkline-model="' + escHtml(m.id) + '"><span style="color:var(--fg-dim,#565f89);font-size:10px;">loading...</span></td>' +
      '</tr>' +
      '<tr data-sc-detail="' + escHtml(m.id) + '" style="display:none;"><td colspan="6" style="padding:0;background:var(--bg,#1a1b26);"></td></tr>';
    });
    h += '</tbody></table></div>';
  }

  h += '</div>';

  var svgTags = ['svg', 'polyline', 'line', 'text', 'circle', 'polygon', 'rect'];
  var svgAttrs = ['style', 'data-sc-days', 'data-sc-model', 'data-sc-detail', 'data-sparkline-model', 'data-sc-task-bars', 'data-sc-win-model', 'data-bench-idx', 'data-bench-detail', 'viewBox', 'points', 'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'cx', 'cy', 'r', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'width', 'height', 'font-size', 'text-anchor', 'colspan', 'href', 'data-drill-example', 'data-drill-model', 'data-drill-task', 'dominant-baseline'];
  el.innerHTML = DOMPurify.sanitize(h, { ADD_TAGS: svgTags, ADD_ATTR: svgAttrs });

  // Time toggle
  el.querySelectorAll('[data-sc-days]').forEach(function(btn) {
    btn.addEventListener('click', function() { _setScorecardRange(btn.dataset.scDays); });
  });

  // Benchmark row expand — show radar chart + 11 dimensions
  if (hasBench) {
    el.querySelectorAll('[data-bench-idx]').forEach(function(row) {
      row.addEventListener('click', function() {
        var idx = parseInt(row.dataset.benchIdx);
        var detailRow = el.querySelector('[data-bench-detail="' + idx + '"]');
        if (!detailRow) return;
        if (detailRow.style.display !== 'none') { detailRow.style.display = 'none'; return; }
        detailRow.style.display = '';
        var td = detailRow.querySelector('td');
        var b = benchmarks[idx];
        if (!b) { td.textContent = 'No benchmark data.'; return; }

        var detailScore = _benchScoreValue(b);
        var detailTrust = _benchTrustStatus(b);
        var detailTrustColor = _benchTrustColor(detailTrust);
        var metaItems = [
          ['Score Source', b.trusted_avg_score != null ? 'trusted mean' : 'successful mean'],
          ['Composite', detailScore != null ? detailScore.toFixed(3) : '-'],
          ['Trust', detailTrust + ' (' + Number(b.trusted_evals || 0) + '/' + Number(b.min_trusted_evals || 10) + ')'],
          ['95% CI', _benchCiLabel(b)],
          ['Samples', Number(b.sample_count || 0) + ' unique / ' + Number(b.total_evals || 0) + ' rows'],
          ['Datasets', _benchMetaValue(b.dataset_versions)],
          ['Scorers', _benchMetaValue(b.scorer_versions)],
          ['Methods', _benchMetaValue(b.scoring_methods)],
          ['Evaluators', _benchMetaValue(b.evaluator_versions)],
          ['Artifacts', String(b.artifact_count || 0)],
          ['Last Eval', _benchMetaValue(b.last_eval_at)]
        ];
        var metaHtml = '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px;margin-bottom:14px;">';
        metaItems.forEach(function(item) {
          var color = item[0] === 'Trust' ? detailTrustColor : 'var(--fg,#c0caf5)';
          metaHtml += '<div style="min-width:0;border-top:1px solid var(--border,#292e42);padding-top:6px;">' +
            '<div style="font-size:9px;color:var(--fg-dim,#565f89);text-transform:uppercase;">' + escHtml(item[0]) + '</div>' +
            '<div style="font-size:11px;color:' + color + ';overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="' + escHtml(item[1]) + '">' + escHtml(item[1]) + '</div>' +
          '</div>';
        });
        metaHtml += '</div>';

        if (!b.dimensions) {
          var noDimsHtml = '<div style="padding:14px;">' + metaHtml +
            '<div style="font-size:11px;color:var(--fg-dim,#565f89);">No dimension data for this benchmark group.</div>' +
          '</div>';
          td.innerHTML = DOMPurify.sanitize(noDimsHtml, { ADD_TAGS: svgTags, ADD_ATTR: svgAttrs });
          return;
        }

        var dimNames = ['correctness', 'codeQuality', 'diffAccuracy', 'partialProgress', 'toolEfficiency', 'contextManagement', 'errorHandling', 'planQuality', 'turnEconomy', 'iterativeRefinement', 'costEfficiency'];
        var dimLabels = ['Correct', 'Code Qual', 'Diff Acc', 'Partial', 'Tool Eff', 'Ctx Mgmt', 'Err Hand', 'Plan Qual', 'Turn Econ', 'Iter Refine', 'Cost Eff'];
        var catColorMap = { codeGen: '#7dcfff', toolUse: '#9ece6a', planning: '#bb9af7', efficiency: '#ff9e64' };
        var dimCatMap = { correctness: 'codeGen', codeQuality: 'codeGen', diffAccuracy: 'codeGen', partialProgress: 'codeGen', toolEfficiency: 'toolUse', contextManagement: 'toolUse', errorHandling: 'toolUse', planQuality: 'planning', turnEconomy: 'planning', iterativeRefinement: 'planning', costEfficiency: 'efficiency' };

        // Build radar SVG
        var rSize = 130, rCx = rSize, rCy = rSize, rR = rSize - 30;
        var n = dimNames.length;
        var radarSvg = '<svg width="' + (rSize * 2) + '" height="' + (rSize * 2 + 20) + '" viewBox="0 0 ' + (rSize * 2) + ' ' + (rSize * 2 + 20) + '" style="display:block;">';
        // Grid rings
        [0.25, 0.5, 0.75, 1.0].forEach(function(ring) {
          var pts = [];
          for (var i = 0; i < n; i++) {
            var angle = (Math.PI * 2 * i / n) - Math.PI / 2;
            pts.push((rCx + Math.cos(angle) * rR * ring).toFixed(1) + ',' + (rCy + Math.sin(angle) * rR * ring).toFixed(1));
          }
          radarSvg += '<polygon points="' + pts.join(' ') + '" fill="none" stroke="#292e42" stroke-width="0.5"/>';
        });
        // Axes + labels
        for (var i = 0; i < n; i++) {
          var angle = (Math.PI * 2 * i / n) - Math.PI / 2;
          var ex = rCx + Math.cos(angle) * rR;
          var ey = rCy + Math.sin(angle) * rR;
          radarSvg += '<line x1="' + rCx + '" y1="' + rCy + '" x2="' + ex.toFixed(1) + '" y2="' + ey.toFixed(1) + '" stroke="#292e42" stroke-width="0.5"/>';
          var lx = rCx + Math.cos(angle) * (rR + 14);
          var ly = rCy + Math.sin(angle) * (rR + 14);
          var anchor = Math.abs(Math.cos(angle)) < 0.1 ? 'middle' : Math.cos(angle) > 0 ? 'start' : 'end';
          radarSvg += '<text x="' + lx.toFixed(1) + '" y="' + ly.toFixed(1) + '" fill="' + (catColorMap[dimCatMap[dimNames[i]]] || '#565f89') + '" font-size="8" text-anchor="' + anchor + '" dominant-baseline="middle">' + dimLabels[i] + '</text>';
        }
        // Data polygon
        var dataPts = [];
        for (var i = 0; i < n; i++) {
          var angle = (Math.PI * 2 * i / n) - Math.PI / 2;
          var v = b.dimensions[dimNames[i]] || 0;
          dataPts.push((rCx + Math.cos(angle) * rR * v).toFixed(1) + ',' + (rCy + Math.sin(angle) * rR * v).toFixed(1));
        }
        radarSvg += '<polygon points="' + dataPts.join(' ') + '" fill="#7aa2f722" stroke="#7aa2f7" stroke-width="1.5"/>';
        // Data dots
        for (var i = 0; i < n; i++) {
          var angle = (Math.PI * 2 * i / n) - Math.PI / 2;
          var v = b.dimensions[dimNames[i]] || 0;
          radarSvg += '<circle cx="' + (rCx + Math.cos(angle) * rR * v).toFixed(1) + '" cy="' + (rCy + Math.sin(angle) * rR * v).toFixed(1) + '" r="2.5" fill="' + (catColorMap[dimCatMap[dimNames[i]]] || '#7aa2f7') + '"/>';
        }
        radarSvg += '</svg>';

        // Dimension bars
        var barsHtml = '<div style="display:flex;flex-direction:column;gap:3px;">';
        dimNames.forEach(function(d, i) {
          var v = b.dimensions[d] || 0;
          var pct = Math.round(v * 100);
          var c = catColorMap[dimCatMap[d]] || '#7aa2f7';
          barsHtml += '<div style="display:flex;align-items:center;gap:8px;">' +
            '<span style="width:80px;font-size:10px;color:' + c + ';text-align:right;">' + dimLabels[i] + '</span>' +
            '<div style="flex:1;height:5px;border-radius:3px;background:#292e42;overflow:hidden;">' +
            '<div style="width:' + pct + '%;height:100%;background:' + c + ';border-radius:3px;"></div></div>' +
            '<span style="width:32px;font-size:10px;color:var(--fg-dim,#565f89);text-align:right;">' + v.toFixed(2) + '</span>' +
          '</div>';
        });
        barsHtml += '</div>';

        var detailHtml = '<div style="padding:14px;">' +
          metaHtml +
          '<div style="display:flex;gap:20px;align-items:flex-start;flex-wrap:wrap;">' +
          '<div>' + radarSvg + '</div>' +
          '<div style="flex:1;min-width:200px;">' + barsHtml + '</div>' +
          '</div>' +
        '</div>';

        td.innerHTML = DOMPurify.sanitize(detailHtml, { ADD_TAGS: svgTags, ADD_ATTR: svgAttrs });
      });
    });
  }

  // -- Production data interactions (same as before) --
  if (hasProd) {
    // Fetch win rates and populate task bars + win rate cells
    fetch('/api/models/scorecard/wins?token=' + state.token).then(function(r) { return r.json(); }).then(function(winData) {
      var wins = winData.wins || [];
      var byModel = {};
      wins.forEach(function(w) {
        if (!byModel[w.shadow_model]) byModel[w.shadow_model] = [];
        byModel[w.shadow_model].push(w);
      });
      filtered.forEach(function(m) {
        var modelWins = byModel[m.display_name] || [];
        var barsCell = el.querySelector('[data-sc-task-bars="' + m.display_name + '"]');
        if (barsCell) {
          if (modelWins.length) {
            var barsEl = document.createElement('div');
            barsEl.className = 'scorecard-task-bars';
            modelWins.forEach(function(w) {
              var pct = w.total > 0 ? (w.wins / w.total) : 0;
              var barColor = pct >= 0.5 ? '#9ece6a' : pct >= 0.3 ? '#e0af68' : '#f7768e';
              var bar = document.createElement('div');
              bar.className = 'scorecard-task-bar';
              bar.style.cssText = 'background:' + barColor + '33;';
              bar.title = w.task_type + ': ' + w.wins + '/' + w.total + ' wins';
              var fill = document.createElement('div');
              fill.style.cssText = 'position:absolute;bottom:0;left:0;right:0;height:' + Math.round(pct * 100) + '%;background:' + barColor + ';border-radius:2px;';
              bar.appendChild(fill);
              barsEl.appendChild(bar);
            });
            barsCell.replaceChildren(barsEl);
          } else {
            barsCell.textContent = '-';
            barsCell.style.color = 'var(--fg-dim,#565f89)';
            barsCell.style.fontSize = '10px';
          }
        }
        var winCell = el.querySelector('[data-sc-win-model="' + m.display_name + '"]');
        if (winCell) {
          var totalWins = 0, totalAll = 0;
          modelWins.forEach(function(w) { totalWins += w.wins; totalAll += w.total; });
          if (totalAll > 0) {
            var winPct = Math.round(totalWins / totalAll * 100);
            var winColor = winPct >= 50 ? '#9ece6a' : winPct >= 30 ? '#e0af68' : '#f7768e';
            var span = document.createElement('span');
            span.className = 'scorecard-win-rate';
            span.style.color = winColor;
            span.textContent = 'Won ' + totalWins + '/' + totalAll + ' (' + winPct + '%)';
            winCell.replaceChildren(span);
          } else {
            winCell.textContent = '-';
            winCell.style.color = 'var(--fg-dim,#565f89)';
            winCell.style.fontSize = '10px';
          }
        }
      });
    }).catch(function() {});

    // Row click to expand drill-down with task breakdown + chart
    el.querySelectorAll('[data-sc-model]').forEach(function(row) {
      row.addEventListener('click', async function() {
        var modelId = row.dataset.scModel;
        var detailRow = el.querySelector('[data-sc-detail="' + modelId + '"]');
        if (!detailRow) return;
        if (detailRow.style.display !== 'none') { detailRow.style.display = 'none'; return; }
        detailRow.style.display = '';
        var td = detailRow.querySelector('td');
        var loadingDiv = document.createElement('div');
        loadingDiv.style.cssText = 'padding:16px;';
        var loadingSpan = document.createElement('span');
        loadingSpan.style.cssText = 'color:var(--fg-dim,#565f89);font-size:11px;';
        loadingSpan.textContent = 'Loading...';
        loadingDiv.appendChild(loadingSpan);
        td.replaceChildren(loadingDiv);
        try {
          var m = filtered.find(function(f) { return f.id === modelId; });
          var modelName = m ? m.display_name : modelId;
          var timeRes = await fetch('/api/models/scorecard/timeline?model_id=' + encodeURIComponent(modelId) + '&days=' + encodeURIComponent(_scorecardDaysParam()) + '&token=' + state.token).then(function(r) { return r.json(); });
          var winRes = await fetch('/api/models/scorecard/wins?model=' + encodeURIComponent(modelName) + '&token=' + state.token).then(function(r) { return r.json(); });
          var timeline = timeRes.timeline || [];
          var wins = winRes.wins || [];
          var drillHtml = '<div class="scorecard-drill-down">';

          // Quality trend chart
          if (timeline.length) {
            var chartW = 500, chartH = 120, pad = 30;
            var vals = timeline.map(function(d) { return d.avg_quality || 0; });
            var minV = Math.min.apply(null, vals), maxV = Math.max.apply(null, vals);
            var range = maxV - minV || 0.1;
            var points = vals.map(function(v, i) {
              var x = pad + (i / Math.max(vals.length - 1, 1)) * (chartW - 2 * pad);
              var y = chartH - pad - ((v - minV) / range) * (chartH - 2 * pad);
              return x.toFixed(1) + ',' + y.toFixed(1);
            }).join(' ');
            drillHtml += '<svg class="quality-chart" width="' + chartW + '" height="' + chartH + '" viewBox="0 0 ' + chartW + ' ' + chartH + '" style="display:block;margin-bottom:12px;">' +
              '<line x1="' + pad + '" y1="' + (chartH - pad - (0.8 - minV) / range * (chartH - 2 * pad)).toFixed(1) + '" x2="' + (chartW - pad) + '" y2="' + (chartH - pad - (0.8 - minV) / range * (chartH - 2 * pad)).toFixed(1) + '" stroke="#9ece6a" stroke-width="0.5" stroke-dasharray="4"/>' +
              '<line x1="' + pad + '" y1="' + (chartH - pad - (0.5 - minV) / range * (chartH - 2 * pad)).toFixed(1) + '" x2="' + (chartW - pad) + '" y2="' + (chartH - pad - (0.5 - minV) / range * (chartH - 2 * pad)).toFixed(1) + '" stroke="#f7768e" stroke-width="0.5" stroke-dasharray="4"/>' +
              '<polyline points="' + points + '" fill="none" stroke="#7aa2f7" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>' +
              '<text x="' + pad + '" y="' + (chartH - 5) + '" fill="#565f89" font-size="9">' + escHtml(timeline[0].day) + '</text>' +
              '<text x="' + (chartW - pad) + '" y="' + (chartH - 5) + '" fill="#565f89" font-size="9" text-anchor="end">' + escHtml(timeline[timeline.length - 1].day) + '</text>' +
              '<text x="' + (pad - 4) + '" y="' + (chartH - pad - (0.8 - minV) / range * (chartH - 2 * pad) + 3).toFixed(1) + '" fill="#9ece6a" font-size="8" text-anchor="end">0.8</text>' +
              '<text x="' + (pad - 4) + '" y="' + (chartH - pad - (0.5 - minV) / range * (chartH - 2 * pad) + 3).toFixed(1) + '" fill="#f7768e" font-size="8" text-anchor="end">0.5</text>' +
            '</svg>';
          }

          // Task type breakdown table
          if (wins.length) {
            drillHtml += '<table class="scorecard-drill-table"><thead><tr>' +
              '<th>Task Type</th><th>Avg Score</th><th>Win Rate</th><th>Evals</th><th>Best</th><th>Worst</th>' +
              '</tr></thead><tbody>';
            wins.forEach(function(w) {
              var winPct = w.total > 0 ? Math.round(w.wins / w.total * 100) : 0;
              var winColor = winPct >= 50 ? '#9ece6a' : winPct >= 30 ? '#e0af68' : '#f7768e';
              var avgS = w.avg_shadow_score != null ? w.avg_shadow_score.toFixed(2) : '-';
              drillHtml += '<tr>' +
                '<td style="font-weight:500;">' + escHtml(w.task_type) + '</td>' +
                '<td style="color:' + _qualityZoneColor(w.avg_shadow_score || 0) + ';font-weight:600;">' + avgS + '</td>' +
                '<td style="color:' + winColor + ';">' + w.wins + '/' + w.total + ' (' + winPct + '%)</td>' +
                '<td>' + w.total + '</td>' +
                '<td><a href="#" data-drill-example="best" data-drill-model="' + escHtml(w.shadow_model) + '" data-drill-task="' + escHtml(w.task_type) + '" style="color:var(--accent,#7aa2f7);font-size:11px;text-decoration:none;">view</a></td>' +
                '<td><a href="#" data-drill-example="worst" data-drill-model="' + escHtml(w.shadow_model) + '" data-drill-task="' + escHtml(w.task_type) + '" style="color:#f7768e;font-size:11px;text-decoration:none;">view</a></td>' +
              '</tr>';
            });
            drillHtml += '</tbody></table>';
          } else {
            drillHtml += '<div style="font-size:11px;color:var(--fg-dim,#565f89);">No win/loss data available.</div>';
          }
          drillHtml += '</div>';

          td.innerHTML = DOMPurify.sanitize(drillHtml, { ADD_TAGS: ['svg', 'polyline', 'line', 'text', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'a', 'div'], ADD_ATTR: ['style', 'class', 'viewBox', 'points', 'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'width', 'height', 'font-size', 'text-anchor', 'href', 'data-drill-example', 'data-drill-model', 'data-drill-task', 'colspan'] });

          // Bind best/worst example links
          td.querySelectorAll('[data-drill-example]').forEach(function(link) {
            link.addEventListener('click', function(e) {
              e.preventDefault();
              e.stopPropagation();
              var which = link.dataset.drillExample;
              var drillModel = link.dataset.drillModel;
              var drillTask = link.dataset.drillTask;
              fetch('/api/models/scorecard/examples?model=' + encodeURIComponent(drillModel) + '&task_type=' + encodeURIComponent(drillTask) + '&token=' + state.token)
                .then(function(r) { return r.json(); })
                .then(function(exData) {
                  var ex = which === 'best' ? exData.best : exData.worst;
                  if (ex && ex.id) showTrainingReviewModal(ex.id);
                });
            });
          });
        } catch (e) {
          var errDiv = document.createElement('div');
          errDiv.style.cssText = 'padding:16px;';
          var errSpan = document.createElement('span');
          errSpan.style.cssText = 'color:#f7768e;font-size:11px;';
          errSpan.textContent = 'Failed to load details';
          errDiv.appendChild(errSpan);
          td.replaceChildren(errDiv);
        }
      });
    });

    // Lazy-load sparklines
    filtered.forEach(function(m) {
      var cell = el.querySelector('[data-sparkline-model="' + m.id + '"]');
      if (!cell) return;
      fetch('/api/models/scorecard/timeline?model_id=' + encodeURIComponent(m.id) + '&days=' + encodeURIComponent(_scorecardDaysParam()) + '&token=' + state.token)
        .then(function(r) { return r.json(); })
        .then(function(res) {
          var svg = _buildSparklineSVG(res.timeline || []);
          cell.innerHTML = DOMPurify.sanitize(svg || '<span style="color:var(--fg-dim,#565f89);font-size:10px;">-</span>', { ADD_TAGS: ['svg', 'polyline'], ADD_ATTR: ['style', 'viewBox', 'points', 'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'width', 'height'] });
        })
        .catch(function() { cell.textContent = '-'; });
    });
  }
}

function renderPromotionLog(log) {
  var el = document.getElementById('models-promotion-log');
  if (!log || !log.length) {
    el.innerHTML = DOMPurify.sanitize('<div class="shadow-config-panel model-promotion-panel"><div style="font-size:13px;font-weight:600;color:var(--fg,#c0caf5);margin-bottom:6px;">Promotion Activity</div><div style="color:var(--fg-dim,#565f89);font-size:12px;padding:8px 0;">No promotion activity yet.</div></div>');
    return;
  }
  var statusIcons = { promote: '<span style="color:#9ece6a;">&#9650;</span>', demote: '<span style="color:#f7768e;">&#9660;</span>', warning: '<span style="color:#e0af68;">&#9888;</span>', stable: '<span style="color:var(--fg-dim,#565f89);">&#8226;</span>' };
  var statusColors = { promote: '#9ece6a', demote: '#f7768e', warning: '#e0af68', stable: 'var(--fg-dim,#565f89)' };
  var h = '<div class="shadow-config-panel model-promotion-panel"><details open><summary style="font-size:13px;font-weight:600;color:var(--fg,#c0caf5);margin-bottom:8px;cursor:pointer;list-style:none;display:flex;align-items:center;gap:6px;">' +
    '<span style="font-size:10px;color:var(--fg-dim,#565f89);">&#9660;</span> Promotion Activity <span style="font-size:11px;font-weight:400;color:var(--fg-dim,#565f89);">(' + log.length + ')</span></summary>';
  h += '<div style="display:flex;flex-direction:column;gap:4px;">';
  var showCount = Math.min(log.length, 10);
  log.slice(0, showCount).forEach(function(entry) {
    var entryStatus = entry.computed_status || entry.status || 'stable';
    var icon = statusIcons[entryStatus] || statusIcons.stable;
    var color = statusColors[entryStatus] || statusColors.stable;
    var ago = entry.updated_at ? _timeAgo(entry.updated_at) : '';
    h += '<div class="promo-entry" style="display:flex;align-items:center;gap:8px;padding:6px 10px;background:var(--bg-card,#24283b);border-radius:6px;border:1px solid var(--border,#414868);">' +
      '<span class="promo-icon" style="font-size:14px;">' + icon + '</span>' +
      '<span style="font-size:12px;font-weight:500;color:var(--fg,#c0caf5);min-width:120px;">' + escHtml(entry.model || '') + '</span>' +
      '<span style="font-size:11px;color:var(--fg-dim,#565f89);">' + escHtml(entry.task_type || '') + '</span>' +
      '<span style="font-size:11px;color:' + color + ';font-weight:600;">' + (entry.avg_score ? entry.avg_score.toFixed(2) : '-') + '</span>' +
      '<span style="font-size:10px;color:var(--fg-dim,#565f89);">evals: ' + (entry.total_evals || 0) + '</span>' +
      (entry.rollout_pct != null ? '<span style="font-size:10px;color:#7dcfff;">rollout: ' + Math.round((entry.rollout_pct || 0) * 100) + '%</span>' : '') +
      '<span style="margin-left:auto;font-size:10px;color:var(--fg-dim,#565f89);">' + escHtml(ago) + '</span>' +
    '</div>';
  });
  h += '</div></details></div>';
  el.innerHTML = DOMPurify.sanitize(h, { ADD_TAGS: ['details', 'summary'], ADD_ATTR: ['style', 'open'] });
}

function _timeAgo(dateStr) {
  var diff = Date.now() - new Date(dateStr).getTime();
  if (diff < 60000) return 'just now';
  if (diff < 3600000) return Math.floor(diff / 60000) + 'm ago';
  if (diff < 86400000) return Math.floor(diff / 3600000) + 'h ago';
  return Math.floor(diff / 86400000) + 'd ago';
}

// Store current review results for modal navigation
var _trainingReviewResults = [];

function renderTrainingReview(reviewData) {
  var el = document.getElementById('models-training-review');
  var results = reviewData.results || [];
  var total = reviewData.total || 0;
  _trainingReviewResults = results;

  var container = document.createElement('div');
  container.className = 'shadow-config-panel model-training-review-panel';
  var details = document.createElement('details');
  var summary = document.createElement('summary');
  summary.style.cssText = 'font-size:13px;font-weight:600;color:var(--fg,#c0caf5);margin-bottom:8px;cursor:pointer;list-style:none;display:flex;align-items:center;gap:6px;';
  var arrow = document.createElement('span');
  arrow.style.cssText = 'font-size:10px;color:var(--fg-dim,#565f89);';
  arrow.innerHTML = '&#9654;';
  summary.appendChild(arrow);
  summary.appendChild(document.createTextNode(' Training Review '));
  var countSpan = document.createElement('span');
  countSpan.style.cssText = 'font-size:11px;font-weight:400;color:var(--fg-dim,#565f89);';
  countSpan.textContent = '(' + total + ' evaluated)';
  summary.appendChild(countSpan);
  details.appendChild(summary);

  // Filter bar
  var filters = document.createElement('div');
  filters.className = 'review-filters';
  filters.style.cssText = 'display:flex;gap:8px;margin-bottom:10px;flex-wrap:wrap;align-items:center;';

  var verdictSelect = document.createElement('select');
  verdictSelect.id = 'review-filter-verdict';
  verdictSelect.style.cssText = 'background:var(--bg,#1a1b26);color:var(--fg,#c0caf5);border:1px solid var(--border,#414868);border-radius:4px;padding:4px 8px;font-size:11px;';
  [{ value: '', label: 'All verdicts' }, { value: 'accept', label: 'Accept (\u22650.7)' }, { value: 'refine', label: 'Refine (<0.7)' }].forEach(function(opt) {
    var o = document.createElement('option');
    o.value = opt.value; o.textContent = opt.label;
    if (_trainingReviewFilters.verdict === opt.value) o.selected = true;
    verdictSelect.appendChild(o);
  });
  filters.appendChild(verdictSelect);

  var taskSelect = document.createElement('select');
  taskSelect.id = 'review-filter-task';
  taskSelect.style.cssText = 'background:var(--bg,#1a1b26);color:var(--fg,#c0caf5);border:1px solid var(--border,#414868);border-radius:4px;padding:4px 8px;font-size:11px;';
  var taskOpt = document.createElement('option');
  taskOpt.value = ''; taskOpt.textContent = 'All tasks';
  taskSelect.appendChild(taskOpt);
  ['chat', 'coding', 'extraction', 'reflection', 'initiative', 'skill', 'qa', 'slack-reply'].forEach(function(tt) {
    var o = document.createElement('option');
    o.value = tt; o.textContent = tt;
    if (_trainingReviewFilters.taskType === tt) o.selected = true;
    taskSelect.appendChild(o);
  });
  filters.appendChild(taskSelect);

  var filterBtn = document.createElement('button');
  filterBtn.textContent = 'Filter';
  filterBtn.style.cssText = 'padding:3px 10px;border-radius:4px;font-size:11px;cursor:pointer;border:1px solid var(--accent,#7aa2f7);background:var(--accent,#7aa2f7);color:#1a1b26;font-weight:600;';
  filterBtn.addEventListener('click', function() {
    _trainingReviewFilters.verdict = verdictSelect.value;
    _trainingReviewFilters.taskType = taskSelect.value;
    _trainingReviewPage = 1;
    _refreshTrainingReview();
  });
  filters.appendChild(filterBtn);
  details.appendChild(filters);

  if (!results.length) {
    var emptyDiv = document.createElement('div');
    emptyDiv.style.cssText = 'color:var(--fg-dim,#565f89);font-size:12px;padding:8px;';
    emptyDiv.textContent = 'No evaluated shadow results yet.';
    details.appendChild(emptyDiv);
  } else {
    var grid = document.createElement('div');
    grid.style.cssText = 'display:grid;grid-template-columns:repeat(auto-fill,minmax(500px,1fr));gap:10px;';

    results.forEach(function(r, idx) {
      var isAccept = (r.shadow_score || 0) >= 0.7;
      var verdictColor = isAccept ? '#9ece6a' : '#f7768e';
      var verdictLabel = isAccept ? 'Accept' : 'Refine';
      var promptLines = (r.prompt || '').split('\n').slice(0, 2).join('\n');
      if (promptLines.length > 120) promptLines = promptLines.slice(0, 120) + '...';

      var card = document.createElement('div');
      card.className = 'review-card';
      card.style.cssText = 'background:var(--bg-card,#24283b);border:1px solid var(--border,#414868);border-radius:8px;overflow:hidden;cursor:pointer;';

      // Header
      var header = document.createElement('div');
      header.className = 'review-card-header';
      header.style.cssText = 'display:flex;justify-content:space-between;align-items:center;padding:8px 12px;border-bottom:1px solid var(--border,#292e42);background:var(--bg,#1a1b26);';
      var headerLeft = document.createElement('div');
      headerLeft.style.cssText = 'display:flex;align-items:center;gap:8px;';
      // Task type badge
      var taskBadge = document.createElement('span');
      taskBadge.style.cssText = 'font-size:10px;padding:2px 6px;border-radius:3px;background:#292e42;color:#7dcfff;font-weight:500;';
      taskBadge.textContent = r.task_type || '';
      headerLeft.appendChild(taskBadge);
      // Verdict badge
      var verdictBadge = document.createElement('span');
      verdictBadge.style.cssText = 'font-size:10px;padding:2px 6px;border-radius:3px;background:' + (isAccept ? 'rgba(158,206,106,0.15)' : 'rgba(247,118,142,0.15)') + ';color:' + verdictColor + ';font-weight:600;';
      verdictBadge.textContent = verdictLabel;
      headerLeft.appendChild(verdictBadge);
      // Shadow model name
      var modelSpan = document.createElement('span');
      modelSpan.style.cssText = 'font-size:10px;color:var(--fg-dim,#565f89);';
      modelSpan.textContent = r.shadow_model || '';
      headerLeft.appendChild(modelSpan);
      header.appendChild(headerLeft);

      var headerRight = document.createElement('div');
      headerRight.style.cssText = 'display:flex;align-items:center;gap:6px;';
      var scoreSpan = document.createElement('span');
      scoreSpan.style.cssText = 'font-size:12px;font-weight:600;color:' + verdictColor + ';';
      scoreSpan.textContent = r.shadow_score ? r.shadow_score.toFixed(2) : '-';
      headerRight.appendChild(scoreSpan);
      var timeSpan = document.createElement('span');
      timeSpan.style.cssText = 'font-size:10px;color:var(--fg-dim,#565f89);';
      timeSpan.textContent = _timeAgo(r.created_at);
      headerRight.appendChild(timeSpan);
      header.appendChild(headerRight);
      card.appendChild(header);

      // Body: prompt preview + "click to review"
      var body = document.createElement('div');
      body.style.cssText = 'padding:10px 12px;display:flex;justify-content:space-between;align-items:flex-start;gap:8px;';
      var promptDiv = document.createElement('div');
      promptDiv.style.cssText = 'font-size:11px;color:var(--fg,#c0caf5);line-height:1.4;word-break:break-word;flex:1;white-space:pre-wrap;';
      promptDiv.textContent = promptLines;
      body.appendChild(promptDiv);
      var reviewLink = document.createElement('span');
      reviewLink.style.cssText = 'font-size:11px;color:var(--accent,#7aa2f7);white-space:nowrap;flex-shrink:0;';
      reviewLink.textContent = 'review \u2192';
      body.appendChild(reviewLink);
      card.appendChild(body);

      // Footer: quick actions
      var footer = document.createElement('div');
      footer.className = 'review-card-footer';
      footer.style.cssText = 'display:flex;justify-content:flex-end;align-items:center;padding:6px 12px;border-top:1px solid var(--border,#292e42);background:var(--bg,#1a1b26);gap:4px;';
      var approveBtn = document.createElement('button');
      approveBtn.textContent = 'Approve';
      approveBtn.style.cssText = 'font-size:10px;padding:2px 8px;border-radius:3px;border:1px solid #9ece6a;color:#9ece6a;background:transparent;cursor:pointer;';
      approveBtn.addEventListener('click', function(e) {
        e.stopPropagation();
        approveBtn.textContent = 'Done';
        approveBtn.disabled = true;
        approveBtn.style.opacity = '0.5';
      });
      footer.appendChild(approveBtn);
      var excludeBtn = document.createElement('button');
      excludeBtn.textContent = 'Exclude';
      excludeBtn.style.cssText = 'font-size:10px;padding:2px 8px;border-radius:3px;border:1px solid #f7768e;color:#f7768e;background:transparent;cursor:pointer;';
      excludeBtn.addEventListener('click', function(e) {
        e.stopPropagation();
        card.style.opacity = '0.4';
        excludeBtn.textContent = 'Excluded';
        excludeBtn.disabled = true;
      });
      footer.appendChild(excludeBtn);
      card.appendChild(footer);

      // Click card to open modal
      card.addEventListener('click', function(e) {
        if (e.target.tagName === 'BUTTON') return;
        showTrainingReviewModal(r.id, idx);
      });

      grid.appendChild(card);
    });
    details.appendChild(grid);

    // Pagination
    if (total > results.length || _trainingReviewPage > 1) {
      var pagDiv = document.createElement('div');
      pagDiv.style.cssText = 'display:flex;justify-content:center;gap:8px;margin-top:12px;';
      if (_trainingReviewPage > 1) {
        var prevBtn = document.createElement('button');
        prevBtn.textContent = 'Previous';
        prevBtn.style.cssText = 'padding:4px 12px;border-radius:4px;font-size:11px;cursor:pointer;border:1px solid var(--border,#414868);background:transparent;color:var(--fg,#c0caf5);';
        prevBtn.addEventListener('click', function() { _trainingReviewPage--; _refreshTrainingReview(); });
        pagDiv.appendChild(prevBtn);
      }
      var pageSpan = document.createElement('span');
      pageSpan.style.cssText = 'font-size:11px;color:var(--fg-dim,#565f89);padding:4px 8px;';
      pageSpan.textContent = 'Page ' + _trainingReviewPage + ' of ' + Math.ceil(total / 20);
      pagDiv.appendChild(pageSpan);
      if (total > _trainingReviewPage * 20) {
        var nextBtn = document.createElement('button');
        nextBtn.textContent = 'Next';
        nextBtn.style.cssText = 'padding:4px 12px;border-radius:4px;font-size:11px;cursor:pointer;border:1px solid var(--border,#414868);background:transparent;color:var(--fg,#c0caf5);';
        nextBtn.addEventListener('click', function() { _trainingReviewPage++; _refreshTrainingReview(); });
        pagDiv.appendChild(nextBtn);
      }
      details.appendChild(pagDiv);
    }
  }

  container.appendChild(details);
  el.replaceChildren(container);
}

// ── AI Providers limits panel ────
// The AI Providers limits panel, and the ONLY reading it does of the fleet's open episodes: the SAME
// normalized rows the hub chip polled (public/js/app/usage-limit-chip.js `window.CTMUsageLimit.state`).
// A card renders an episode only when THIS box owns it — a box runs its own sessions, so another
// box's episode is read and resumed from that box's own page, never from here.

// The server clamps a stored label to LABEL_MAX_CHARS (lib/usage-limit/service.js); the client clamps
// to the same bound so the PUT body never carries a label the server would silently shorten.
var _MODELS_USAGE_LIMIT_LABEL_MAX_CHARS = 120;

/** The normalized episode store; [] before the chip's first poll, or on a page with no chip. */
function _modelsUsageLimitEpisodes() {
  var store = window.CTMUsageLimit;
  var episodes = store && store.state ? store.state.episodes : null;
  return Array.isArray(episodes) ? episodes : [];
}

/** The open episodes ONE provider has on THIS box. `machineId === ''` is this box. */
function _modelsUsageLimitEpisodesForProvider(providerId, episodes) {
  var id = String(providerId || '');
  var list = Array.isArray(episodes) ? episodes : _modelsUsageLimitEpisodes();
  return list.filter(function(episode) { return !!episode && episode.providerId === id && !episode.machineId; });
}

/** One episode by its served key, or null — how a bound control finds its row. */
function _modelsUsageLimitEpisodeByKey(key, episodes) {
  var wanted = String(key || '');
  var list = Array.isArray(episodes) ? episodes : _modelsUsageLimitEpisodes();
  for (var i = 0; i < list.length; i++) if (list[i] && String(list[i].key || '') === wanted) return list[i];
  return null;
}

/** The display label a reader sees: the owner's own, else "Account N" / "Unknown account" — the
 *  served row carries a LABEL only (no raw identity ever reaches this layer). */
function _modelsUsageLimitAccountLabel(episode) {
  var label = String((episode && episode.accountLabel) || '').trim();
  return label || 'Unknown account';
}

/** "1 session" / "3 sessions". */
function _modelsUsageLimitSessionCountText(count) {
  var n = Math.max(0, Number(count) || 0);
  return n + ' session' + (n === 1 ? '' : 's');
}

/** The session counts: the total, then the tallies by state and by kind. */
function _modelsUsageLimitSessionBreakdown(episode) {
  var sessions = (episode && Array.isArray(episode.sessions)) ? episode.sessions : [];
  var byState = {};
  var byKind = {};
  sessions.forEach(function(row) {
    var state = String((row && row.state) || 'not read');
    var kind = String((row && row.kind) || 'unknown');
    byState[state] = (byState[state] || 0) + 1;
    byKind[kind] = (byKind[kind] || 0) + 1;
  });
  var tally = function(map) {
    return Object.keys(map).sort().map(function(k) { return k + ' ' + map[k]; }).join(', ');
  };
  var parts = [_modelsUsageLimitSessionCountText(sessions.length)];
  if (Object.keys(byState).length) parts.push('by state: ' + tally(byState));
  if (Object.keys(byKind).length) parts.push('by kind: ' + tally(byKind));
  return parts.join(' · ');
}

/** The reset time in the VIEWER's zone with its abbreviation, else the server's own text, else ''. */
function _modelsUsageLimitResetText(episode) {
  var ms = Number(episode && episode.resetsAtMs);
  if (Number.isFinite(ms) && ms > 0) {
    var at = new Date(ms);
    try {
      return at.toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'shortGeneric' });
    } catch (error) {
      /* HANDLE: an engine without 'shortGeneric' still names a local day and time. */
      return at.toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
    }
  }
  return String((episode && episode.resetText) || '');
}

/** The label PUT's path. The address is the served `accountKey` (the ordinal the reader already
 *  sees as "Account N"), NOT an identity hash — no raw identity is round-tripped through the DOM or the
 *  wire. The route resolves it on the box that owns the episode (404 `account_not_found` if unknown). */
function _modelsUsageLimitLabelPutUrl(accountKey) {
  return _modelsApiUrl('/api/usage-limit/accounts/' + encodeURIComponent(String(accountKey || '')) + '/label');
}

/** The label PUT's body: the whitespace collapsed and the length clamped exactly as the server does. */
function _modelsUsageLimitLabelPutBody(label) {
  return { label: String(label == null ? '' : label).replace(/\s+/g, ' ').trim().slice(0, _MODELS_USAGE_LIMIT_LABEL_MAX_CHARS) };
}

/** Save one episode's display label through the PUT. Display-only: no credential is read or
 *  written, and the address comes from the served episode row, never from a DOM attribute. */
function _modelsUsageLimitSaveLabel(episode, label, btn) {
  var accountKey = String((episode && episode.accountKey) || '');
  if (!accountKey) return Promise.resolve(null);
  var prior = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = 'Saving...'; }
  return fetch(_modelsUsageLimitLabelPutUrl(accountKey), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(_modelsUsageLimitLabelPutBody(label)),
  }).then(function(res) {
    return res.json().then(
      function(data) { return { ok: !!res.ok, status: res.status, data: data }; },
      function() { return { ok: !!res.ok, status: res.status, data: null }; /* HANDLE: the status alone still drives the message */ },
    );
  }, function() {
    /* HANDLE: an unreachable server is a plain message, never a thrown click. */
    return { ok: false, status: 0, data: null };
  }).then(function(result) {
    if (btn) { btn.disabled = false; btn.textContent = prior || 'Save label'; }
    var message = result.ok
      ? 'Account label saved'
      : (result.status === 400 ? 'That label was refused.' : 'Could not save the account label.');
    if (typeof toast === 'function') toast(message, { type: result.ok ? 'success' : 'error', duration: 4000, key: 'usage-limit-label' });
    _modelsUsageLimitRefreshCard();
    return result;
  });
}

/** One episode's block inside a provider card. `data-usage-limit-*` hooks only — the account address
 *  (`accountKey`) rides its own attribute, never an identity hash. */
function _modelsUsageLimitEpisodeHtml(preset, episode) {
  var key = String(episode.key || '');
  var label = _modelsUsageLimitAccountLabel(episode);
  var reset = _modelsUsageLimitResetText(episode);
  var accountKey = String(episode.accountKey || '');
  return '<div data-usage-limit-episode="' + escHtml(key) + '" style="display:grid;gap:5px;min-width:0;">' +
    '<div style="font-size:11px;font-weight:700;color:#f7768e;">' + escHtml(String(episode.limitKind || 'unknown')) + ' limit · ' + escHtml(_modelsUsageLimitSessionBreakdown(episode)) + '</div>' +
    (reset ? '<div style="font-size:11px;color:var(--fg-dim,#565f89);">Resets ' + escHtml(reset) + '</div>' : '') +
    '<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;font-size:11px;color:var(--fg,#c0caf5);">' +
      '<span>Account: <strong>' + escHtml(label) + '</strong></span>' +
      (accountKey
        // The input starts EMPTY (never echoing the current value as its placeholder) and its aria-label
        // names the account it renames, so a screen reader hears one unique field per account.
        ? '<input data-usage-limit-label-input="' + escHtml(key) + '" type="text" value="" maxlength="' + _MODELS_USAGE_LIMIT_LABEL_MAX_CHARS + '" aria-label="Rename account ' + escHtml(label) + '" style="padding:3px 6px;border-radius:4px;border:1px solid var(--border,#414868);background:var(--bg,#1a1b26);color:var(--fg,#c0caf5);font-size:11px;min-width:0;flex:1 1 110px;">' +
          '<button type="button" data-usage-limit-label-save="' + escHtml(key) + '" style="' + _modelsProviderLoginButtonStyle(false) + '">Save label</button>'
        : '') +
    '</div>' +
    '<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">' +
      '<button type="button" data-usage-limit-switch="' + escHtml(String(preset.id)) + '" style="' + _modelsProviderLoginButtonStyle(true) + '">Switch account on this box</button>' +
      '<span style="font-size:10px;color:var(--fg-dim,#565f89);">Opens ' + escHtml(String(preset.name || 'the provider')) + '’s own login to switch accounts.</span>' +
    '</div>' +
  '</div>';
}

/** The panel a card renders UNDER its Account row, and only while this provider has an open episode on
 *  this box. '' otherwise, so an unaffected card is byte-identical to before. */
function _modelsUsageLimitPanelHtml(preset, episodes) {
  var providerId = _modelsProviderIdForPreset(preset);
  if (!providerId) return '';
  var rows = _modelsUsageLimitEpisodesForProvider(providerId, episodes);
  if (!rows.length) return '';
  return '<div data-usage-limit-panel="' + escHtml(String(preset.id)) + '" style="display:grid;gap:7px;padding:8px 9px;border:1px solid rgba(247,118,142,0.45);border-radius:7px;background:rgba(247,118,142,0.08);">' +
    rows.map(function(episode) { return _modelsUsageLimitEpisodeHtml(preset, episode); }).join('') +
  '</div>';
}
