/* Observational budget, export, and evidence-import UI. */
(function(factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else if (typeof window !== 'undefined') window.CTMUsageReporting = api;
})(function() {
  'use strict';
  var fmt = (typeof window !== 'undefined' && window.CTMUsageFormat) || (typeof require === 'function' ? require('./usage-format.js') : null);
  function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function(c) { return ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c]; }); }
  function parts(v) { var s=String(v == null ? '' : v).trim(); if(!/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s))return null; var n=s[0]==='-'; if(n)s=s.slice(1); var p=s.split('.');return {n:n,w:p[0],f:p[1]||''}; }
  function formatMoneyDecimal(v,currency) { return esc(fmt.formatMoney(v,{currency:currency||'USD',precision:'table'}).text); }
  function decimalPercent(v) { var p=parts(v);if(!p)return 'Unknown';var digits=p.w+p.f,at=p.w.length+2;while(digits.length<at)digits+='0';var w=digits.slice(0,at).replace(/^0+(?=\d)/,'')||'0',f=digits.slice(at).replace(/0+$/,'');return(p.n?'-':'')+w+(f?'.'+f:'')+'%'; }
  function val(r,names) { for(var i=0;i<names.length;i++)if(r&&r[names[i]]!=null)return r[names[i]];return null; }
  function knownLabel(r) { var a=[],u=val(r,['unpriced_attempts','partially_unpriced_calls']),active=val(r,['active_descendants','pending_work']);if(u)a.push(u+' unpriced calls');if(active)a.push(active+' active descendants');if(r&&r.pricing_complete===false)a.push('pricing is incomplete');if(r&&r.coverage_complete===false)a.push('coverage is incomplete');return a.length?a.join('; '):'Known evidence only'; }
  function renderBudgetReport(payload) {
    var t=payload&&payload.target||{},r=payload&&payload.report;if(!r)return '<article class="section budget-report"><h3>'+esc(t.name||'Budget target')+'</h3><button type="button" class="budget-edit" data-budget-id="'+esc(t.budget_id)+'">Update target</button><p class="note">'+(payload&&payload.status==='unsupported'?'This stored target is unsupported by the current ledger ('+esc(payload.reason||'incompatible evidence')+'). Update its scope and estimate basis.':'No budget report is available for this target.')+'</p></article>';
    var c=r.currency||t.currency,util=r.utilization_unknown||t.target_amount==='0'||r.utilization_on_known_spend==null?'Undefined (zero target or unknown evidence)':decimalPercent(r.utilization_on_known_spend),forecast=r.forecast&&(r.forecast.projected_spend||r.forecast.amount_decimal);
    return '<article class="section budget-report"><h3>'+esc(t.name||'Budget target')+'</h3><button type="button" class="budget-edit" data-budget-id="'+esc(t.budget_id)+'">Edit</button><div class="grid"><div class="card"><div class="label">Target</div><div class="value">'+formatMoneyDecimal(t.target_amount,t.currency)+'</div></div><div class="card"><div class="label">Known spend</div><div class="value">'+formatMoneyDecimal(val(r,['known_spend','known_spend_decimal']),c)+'</div></div><div class="card"><div class="label">Remaining</div><div class="value">'+formatMoneyDecimal(val(r,['remaining_on_known_spend','remaining']),c)+'</div></div><div class="card"><div class="label">Variance</div><div class="value">'+formatMoneyDecimal(val(r,['variance_on_known_spend','variance']),c)+'</div></div></div><p class="note">Utilization: '+util+' · Forecast: '+(forecast==null?'No forecast: '+esc((r.forecast&&r.forecast.reason)||r.forecast_reason||'insufficient evidence'):formatMoneyDecimal(forecast,c))+'</p><p class="note">'+esc(knownLabel(r))+'. Targets never affect execution.</p></article>';
  }
  function renderReportingForm(zone) {
    return '<details id="usage-reporting" class="section" aria-labelledby="budget-title"><summary id="budget-title">Budget tracking and evidence files</summary>'
      + '<p class="note">Observational targets and local evidence downloads. These never affect execution.</p><details><summary>Create or update a target</summary>'
      + '<form id="budget-form"><label>Target name <input required name="name" maxlength="120"></label><label>Amount (USD) <input required name="amount" inputmode="decimal"></label>'
      + '<label>Scope <select name="scope"><option value="session">Selected session</option><option value="model">Exact model</option></select></label><label>Exact model ID <input name="model"></label>'
      + '<label>Period <select name="period"><option value="lifetime">Lifetime</option><option value="month">Month</option></select></label>'
      + '<label>Timezone <input required name="timezone" value="'+esc(zone||'UTC')+'"></label><input type="hidden" name="budgetId"><input type="hidden" name="version"><input type="hidden" name="expectedVersion">'
      + '<button type="submit">Save target</button></form></details><div id="budget-status" class="note" aria-live="polite"></div><div id="budget-reports"></div>'
      + '<section><h3>Export current CLI usage</h3><p class="note">Downloads contain the selected session’s usage ledger, separately from Native Memda evidence. Nothing is sent to a third party.</p>'
      + '<label><input id="export-prompt-text" type="checkbox"> Include bounded prompt overview text (up to 2,048 characters per prompt; never full text)</label>'
      + '<button type="button" data-export="json">Download JSON</button> <button type="button" data-export="csv">Download CSV</button><div id="export-status" class="note" aria-live="polite"></div></section>'
      + '<section><h3>Legacy evidence import</h3><p class="note">Imports support legacy observation evidence only and do not populate the current usage ledger. Current ledger JSON exports cannot be imported here.</p>'
      + '<input id="usage-import" type="file" accept="application/json"><div id="import-status" class="note" aria-live="polite"></div></section></details>';
  }
  function prepareImport(manifest,sessionId) {
    if(manifest&&manifest.evidence_kind==='session_usage_ledger')return {error:'Current usage-ledger exports are read-only evidence; this legacy importer does not populate the current ledger.'};
    var bundle=manifest&&manifest.evidence_bundle||manifest,structured=bundle&&bundle.schema_version===2&&Array.isArray(bundle.observations)&&Array.isArray(bundle.calls)&&Array.isArray(bundle.tariff_snapshots)&&typeof bundle.bundle_hash==='string',rows=structured?bundle.observations:manifest&&manifest.rows;
    if(!Array.isArray(rows))return {error:'That file is not a supported usage-evidence export.'};var map={};
    for(var i=0;i<rows.length;i++){var o=structured?rows[i]:rows[i]&&(rows[i].observation||rows[i]);if(!o||!o.observation_type||o.session_id!==sessionId||!['ctm','memda'].includes(o.owner)||!o.source)return {error:'Evidence must contain recognized observations for the selected session.'};var k=JSON.stringify([o.owner,o.source,o.source_stream_id,o.content_generation]);(map[k]||(map[k]=[])).push(o);}
    return {groups:Object.keys(map).map(function(k){var groupRows=map[k],ids=new Set(groupRows.map(function(o){return o.id;}));return {owner:groupRows[0].owner,source:groupRows[0].source,sourceStreamId:groupRows[0].source_stream_id,contentGeneration:groupRows[0].content_generation,observations:groupRows,calls:structured?bundle.calls.filter(function(call){return ids.has(call.observation_id);}):[],evidenceBundle:structured?bundle:null};}),legacy:!structured};
  }
  function createReportingController(o) {
    var root=o.root,fetcher=o.fetcher,uuid=o.uuid||function(){return typeof crypto!=='undefined'&&crypto.randomUUID?crypto.randomUUID():'budget-'+Date.now();},hash=o.hash,revision=0,state={sessionId:'',targets:[],context:{owner:'ctm',priceView:'latest_recorded'}};
    function node(s){return root.querySelector(s);}
    async function read(owner,op,args){var q=new URLSearchParams({owner:owner,op:op,args:JSON.stringify(args)}),r=await fetcher('/api/usage/reporting?'+q.toString());if(!r.ok){var e=Error('unavailable');e.status=r.status;throw e;}return(await r.json()).result;}
    async function write(owner,op,args){var r=await fetcher('/api/usage/reporting',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({owner:owner,op:op,args:args})});if(!r.ok){var e=Error(r.status===409?'conflict':'unavailable');e.status=r.status;throw e;}return(await r.json()).result;}
    function bindEdits(){Array.prototype.forEach.call(root.querySelectorAll('.budget-edit'),function(b){b.addEventListener('click',function(){edit(b.dataset.budgetId);});});}
    async function load(input){var context=typeof input==='object'&&input?input:{sessionId:input};var sessionId=context.sessionId||'';state.context={...state.context,...context,owner:context.owner||state.context.owner||'ctm',priceView:context.priceView||state.context.priceView||'latest_recorded'};if(state.sessionId!==sessionId){var form=node('#budget-form');if(form&&form.reset)form.reset();node('#budget-reports').innerHTML='';node('#export-status').innerHTML='';node('#import-status').textContent='';var textChoice=node('#export-prompt-text');if(textChoice)textChoice.checked=false;}state.sessionId=sessionId;var mine=++revision,status=node('#budget-status'),reports=node('#budget-reports');if(!sessionId){state.targets=[];reports.innerHTML='';status.textContent='Select a session to view budget targets.';return;}status.textContent='Loading budget targets…';try{var result=await read(state.context.owner,'listUsageBudgetTargets',[{sessionId:sessionId}]);if(mine!==revision)return;state.targets=result.targets||[];var markup='';for(var i=0;i<state.targets.length;i++){var t=state.targets[i],q=new URLSearchParams({owner:state.context.owner,budget_id:t.budget_id,session_id:sessionId,price_view:state.context.priceView}),response=await fetcher('/api/usage/budget-report?'+q.toString());if(mine!==revision)return;markup+=response.ok?renderBudgetReport(await response.json()):'<p class="note">Could not load the report for '+esc(t.name)+'.</p>';}if(mine!==revision)return;reports.innerHTML=markup;bindEdits();status.textContent=state.targets.length?'':'No budget targets for this session.';}catch(e){if(mine===revision)status.textContent='Could not load budget tracking. Try again.';}}
    function edit(id){var t=state.targets.find(function(x){return x.budget_id===id;}),f=node('#budget-form');if(!t)return;f.elements.name.value=t.name;f.elements.amount.value=t.target_amount;f.elements.scope.value=t.scope_kind;f.elements.scope.value=['session','model'].includes(t.scope_kind)?t.scope_kind:'session';f.elements.model.value=t.scope_kind==='model'?t.scope_identity:'';f.elements.period.value=t.period_rule;f.elements.timezone.value=t.timezone;f.elements.budgetId.value=t.budget_id;f.elements.version.value=String(t.version+1);f.elements.expectedVersion.value=String(t.version);f.closest('details').open=true;}
    function target(f){var x=new FormData(f),scope=x.get('scope'),expected=Number(x.get('expectedVersion')||0);return {target:{budget_id:x.get('budgetId')||uuid(),version:Number(x.get('version')||expected+1),name:x.get('name'),target_amount:x.get('amount'),currency:'USD',scope_kind:scope,scope_identity:scope==='model'?x.get('model'):state.sessionId,session_id:state.sessionId,period_rule:x.get('period'),timezone:x.get('timezone'),price_view:'latest_recorded',cost_basis:'model_estimate'},expected:expected};}
    async function save(f){var s=node('#budget-status'),p=target(f),sessionId=state.sessionId,mine=revision;try{s.textContent='Saving target…';await write(state.context.owner,'saveUsageBudgetTarget',[p.target,{expectedVersion:p.expected}]);if(mine!==revision||sessionId!==state.sessionId)return;s.textContent='Target saved.';await load(state.context);}catch(e){if(mine!==revision||sessionId!==state.sessionId)return;s.textContent=e.status===409?'This target changed elsewhere. Your edits are still in the form; reload before saving again.':'Could not save target. Check the fields and try again.';}}
    async function exportEvidence(format) {
      var sessionId=state.sessionId,s=node('#export-status');
      if(!sessionId||!['json','csv'].includes(format)){s.textContent='Select a session and supported export format.';return;}
      var choice=node('#export-prompt-text'),include=!!(choice&&choice.checked);
      var url='/api/sessions/'+encodeURIComponent(sessionId)+'/usage/export?format='+encodeURIComponent(format)+'&include_prompt_text='+(include?'1':'0');
      s.innerHTML='<a download="session-usage.'+format+'" href="'+esc(url)+'">Download current CLI usage '+format.toUpperCase()+'</a>'
        + (include?' <span>Includes bounded prompt overviews, not full prompt text.</span>':' <span>Prompt text excluded.</span>');
    }
    async function fingerprint(text){if(hash)return hash(text);if(typeof crypto!=='undefined'&&crypto.subtle){var d=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));return Array.prototype.map.call(new Uint8Array(d),function(x){return x.toString(16).padStart(2,'0');}).join('');}throw Error('hash unavailable');}
    async function importFile(file) {
      var s = node('#import-status'), sessionId = state.sessionId, mine = revision;
      if (!file || file.size > 2 * 1024 * 1024) { s.textContent = 'Choose a JSON evidence file no larger than 2 MiB.'; return; }
      var text = await file.text(), parsed;
      if (mine !== revision || sessionId !== state.sessionId) return;
      try { parsed = JSON.parse(text); } catch (e) { s.textContent = 'That file is not valid JSON evidence.'; return; }
      var prepared = prepareImport(parsed.manifest || parsed, sessionId);
      if (prepared.error) { s.textContent = prepared.error; return; }
      try {
        var fingerprintValue = await fingerprint(text), inserted = 0, dupes = 0, rejected = 0, priorRows = 0, completedGroups = 0;
        var byteOffset = new TextEncoder().encode(text).length;
        for (var groupIndex = 0; groupIndex < prepared.groups.length; groupIndex++) {
          if (mine !== revision || sessionId !== state.sessionId) return;
          var group = prepared.groups[groupIndex];
          var job = 'backfill-' + fingerprintValue.slice(0, 24) + '-' + groupIndex;
          var incarnation = fingerprintValue + '-' + groupIndex;
          var begun = await write(group.owner, 'beginUsageBackfill', [{
            jobId: job, sessionId: sessionId, source: group.source,
            sourceStreamId: group.sourceStreamId, sourceFingerprint: fingerprintValue,
            parserVersion: group.evidenceBundle?'usage-export-v2':'usage-export-v1', contentGeneration: group.contentGeneration,
            sourceIncarnation: incarnation,
            evidenceBundle: group.evidenceBundle,
          }]);
          var cursor = begun.payload && begun.payload.cursor;
          var start = cursor ? cursor.record_index : 0;
          if (!Number.isSafeInteger(start) || start < 0 || start > group.observations.length ||
              (cursor && cursor.source_incarnation !== incarnation)) {
            s.textContent = 'Could not resume evidence: its saved cursor is invalid.';
            return;
          }
          priorRows += start;
          var status = begun.status;
          if (status === 'complete_with_gaps' || status === 'complete') { completedGroups++; continue; }
          if (status === 'paused') await write(group.owner, 'setUsageBackfillState', [job, 'running']);
          for (var batchSize=group.evidenceBundle?250:500; start < group.observations.length; start += batchSize) {
            if (mine !== revision || sessionId !== state.sessionId) return;
            var rows = group.observations.slice(start, start + batchSize), ids=new Set(rows.map(function(row){return row.id;})), calls=group.calls.filter(function(call){return ids.has(call.observation_id);});
            var receipt = await write(group.owner, 'appendUsageBackfill', [{
              jobId: job, observations: rows, calls: calls, bundleHash: group.evidenceBundle&&group.evidenceBundle.bundle_hash,
              cursor: { byte_offset: byteOffset, record_index: start + rows.length, source_incarnation: incarnation },
              sourceFingerprint: fingerprintValue,
            }]);
            inserted += receipt.inserted || 0;
            dupes += receipt.duplicates || 0;
            rejected += (receipt.conflicts || []).length;
            s.textContent = 'Importing evidence: ' + (start + rows.length) + ' of ' + group.observations.length + ' rows…';
          }
          await write(group.owner, 'setUsageBackfillState', [job, 'complete_with_gaps']);
        }
        if (mine !== revision || sessionId !== state.sessionId) return;
        s.textContent = inserted || dupes || rejected
          ? 'Import complete: ' + inserted + ' accepted, ' + dupes + ' duplicate, ' + rejected + ' rejected' + (priorRows ? '; resumed after ' + priorRows + ' saved rows.' : '.')
          : completedGroups === prepared.groups.length
            ? 'Import already complete: ' + priorRows + ' saved rows.'
            : 'Import complete: no new rows were needed.';
      } catch (e) { if (mine === revision && sessionId === state.sessionId) s.textContent = 'Could not import evidence. No unsupported format was written.'; }
    }
    function bind(){var f=node('#budget-form');f.addEventListener('submit',function(e){e.preventDefault();save(f);});Array.prototype.forEach.call(root.querySelectorAll('[data-export]'),function(b){b.addEventListener('click',function(){exportEvidence(b.dataset.export);});});node('#usage-import').addEventListener('change',function(){importFile(this.files&&this.files[0]);});}
    bind();return {load:load,save:save,edit:edit,exportEvidence:exportEvidence,importFile:importFile,read:read,write:write,state:state};
  }
  function boot(doc,options){options=options||{};var host=doc.getElementById('usage-reporting-host');if(!host)return null;host.innerHTML=renderReportingForm(options.timezone||(Intl.DateTimeFormat().resolvedOptions().timeZone||'UTC'));return createReportingController({root:host,fetcher:options.fetcher||window.fetch.bind(window),uuid:options.uuid,hash:options.hash});}
  return {esc:esc,formatMoneyDecimal:formatMoneyDecimal,decimalPercent:decimalPercent,renderBudgetReport:renderBudgetReport,renderReportingForm:renderReportingForm,prepareImport:prepareImport,createReportingController:createReportingController,boot:boot};
});
