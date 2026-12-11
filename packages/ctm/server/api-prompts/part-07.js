// @a4-section server/api-prompts/part-07 -- moved verbatim from ../../api-prompts.js (V lines 6175-7199) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
let _getPublishedAlwaysAskTools, _getPublishedPermRules, _getPublishedSetting, _getPublishedSettingsByPrefix,
  _readRequestControl, approvalAgent, approvalDecisionExecutor, callClaude, db, escalationReview,
  getAllSessionFilesAsync, jsonResponse, liveHookParkResolver, mapLimit, memdaClient, overlayQueueDraftStatuses,
  path, promptRouteError, queueDraftStore, queueEngine, queueRemoteRefusal, readBody, reportRouteError,
  resolveMemdaPermissionV2, selfAdapt, transcriptSource, validateLearnedPattern, validateRuleException;
srv.$mirrors({
  _getPublishedAlwaysAskTools: (v) => { _getPublishedAlwaysAskTools = v; },
  _getPublishedPermRules: (v) => { _getPublishedPermRules = v; },
  _getPublishedSetting: (v) => { _getPublishedSetting = v; },
  _getPublishedSettingsByPrefix: (v) => { _getPublishedSettingsByPrefix = v; },
  _readRequestControl: (v) => { _readRequestControl = v; }, approvalAgent: (v) => { approvalAgent = v; },
  approvalDecisionExecutor: (v) => { approvalDecisionExecutor = v; }, callClaude: (v) => { callClaude = v; },
  db: (v) => { db = v; }, escalationReview: (v) => { escalationReview = v; },
  getAllSessionFilesAsync: (v) => { getAllSessionFilesAsync = v; }, jsonResponse: (v) => { jsonResponse = v; },
  liveHookParkResolver: (v) => { liveHookParkResolver = v; }, mapLimit: (v) => { mapLimit = v; },
  memdaClient: (v) => { memdaClient = v; },
  overlayQueueDraftStatuses: (v) => { overlayQueueDraftStatuses = v; }, path: (v) => { path = v; },
  promptRouteError: (v) => { promptRouteError = v; }, queueDraftStore: (v) => { queueDraftStore = v; },
  queueEngine: (v) => { queueEngine = v; }, queueRemoteRefusal: (v) => { queueRemoteRefusal = v; },
  readBody: (v) => { readBody = v; }, reportRouteError: (v) => { reportRouteError = v; },
  resolveMemdaPermissionV2: (v) => { resolveMemdaPermissionV2 = v; }, selfAdapt: (v) => { selfAdapt = v; },
  transcriptSource: (v) => { transcriptSource = v; },
  validateLearnedPattern: (v) => { validateLearnedPattern = v; },
  validateRuleException: (v) => { validateRuleException = v; },
});
// @a4-prelude-end

async function classifyPermissionIntent(query) {
  const prompt = `You are a Claude Code permission rule generator. Given a user's natural language request, output a JSON object with:
- "listType": "allow" or "deny" (does the user want to ALLOW or BLOCK/DENY this action?)
- "rules": array of Claude Code permission rule strings
- "explanation": short explanation of what the rules do
- "exceptions" (optional, ONLY with listType "deny"): array of {"type":"path","value":"/dir"} or {"type":"rule","value":"Bash(cmd:*)"} entries that carve allowed holes out of the deny — e.g. "block rm except in /tmp" → {"listType":"deny","rules":["Bash(rm:*)"],"exceptions":[{"type":"path","value":"/tmp"}]}. Phrases like "except in <dir>", "but allow under <dir>", "other than <dir>" map to a path exception.

Claude Code permission rule syntax:
- Bash(command:*) - match any bash command starting with "command" (e.g. Bash(git:*) matches all git commands)
- Bash(git push:*) - match "git push" with any args
- Bash(git push) - match bare "git push" with no args
- Bash(*) - match ALL bash commands
- Read - allow reading files
- Edit - allow editing files
- Write - allow creating/writing files
- Grep - allow searching file contents
- Glob - allow finding files by name
- Agent - allow sub-agents
- WebSearch - allow web search
- WebFetch - allow fetching URLs
- mcp__<server>__* - allow all tools from an MCP server (e.g. mcp__example__*)

Deny intent indicators: "stop", "block", "deny", "prevent", "no", "never", "don't allow", "disable", "forbid", "ban"
Allow intent indicators: "allow", "enable", "approve", "let", "permit", "auto-approve"

DEFAULT TO ALLOW. This box is normally used to ADD commands to the allow list.
Only choose "deny" when the request contains an explicit negation/blocking word
from the deny indicators above. A bare command or rule pattern with NO negation —
even a dangerous-looking one like "rm", "kill", "sudo", or "git push" — is an
ALLOW request: the user is explicitly choosing to allow it. Do NOT infer "deny"
just because a command looks risky.

For deny rules, be SPECIFIC (e.g. "no push" -> Bash(git push:*), NOT Bash(git:*)).
For allow rules, match the scope the user requests.
Shell operations map to Bash(...) rules — e.g. removing/deleting files is Bash(rm:*),
not Write/Edit (those are the file-editing TOOLS, not shell commands).

IMPORTANT: Output ONLY the JSON object, no markdown fencing.

User request: (see below)`;

  try {
    // Pass query as a separate message to avoid prompt injection via string interpolation
    const result = await callClaude([{ role: 'user', content: prompt + '\n\n' + query }], 256, { task: 'permission-rule-gen' });
    const text = result.content?.[0]?.text || '';
    // Tolerate models that wrap the JSON in code fences or prose despite instructions.
    const jsonText = (text.match(/\{[\s\S]*\}/) || [text])[0];
    const parsed = JSON.parse(jsonText);
    return _finalizePermIntent(query, parsed);
  } catch (e) {
    // Fallback: treat as raw rule if it looks like one
    return { rules: [], explanation: `Failed to interpret: ${e.message}`, listType: 'allow' };
  }
}

// True only when the request carries an explicit negation/blocking WORD (as a
// standalone token, not a flag like `--no-verify`). Used to keep the add-rule
// box allow-first: a deny rule should require the user to actually ask to block.
function _denyHinted(query) {
  return /(?<![\w-])(no|not|never|don'?t|do not|cannot|stop|block|deny|prevent|disable|forbid|ban|refuse|reject|disallow|blacklist|avoid)(?![\w-])/i
    .test(String(query || ''));
}

// Apply the allow-first correction to the LLM's raw classification. The model
// over-DENIES scary-looking bare commands (rm, kill) that the user is actually
// choosing to ALLOW; unless the query carries an explicit negation word, force
// allow (and drop the now-irrelevant deny exceptions + the "blocks…" wording).
// Pure + exported so it can be unit-tested without the LLM in the loop.
function _finalizePermIntent(query, parsed) {
  const rules = Array.isArray(parsed && parsed.rules) ? parsed.rules : [];
  let listType = (parsed && parsed.listType) === 'deny' ? 'deny' : 'allow';
  let explanation = (parsed && parsed.explanation) || '';
  if (listType === 'deny' && !_denyHinted(query)) {
    listType = 'allow';
    explanation = rules.length ? `Allow ${rules.join(', ')}.` : `Allow ${String(query || '').trim()}.`;
  }
  // Deny-rule exceptions: validate each entry; drop anything malformed (and all
  // of them when we flipped to allow — exceptions only carve holes out of deny).
  const exceptions = (listType === 'deny' && Array.isArray(parsed && parsed.exceptions))
    ? parsed.exceptions.map((e) => validateRuleException(e)).filter((v) => v.ok).map((v) => v.exception)
    : [];
  return { rules, explanation, listType, exceptions };
}

function handlePermAIException(res, query, parentRule, body) {
  const rules = [];
  let explanation = '';

  // Extract the binary from the parent rule (e.g., "git" from "Bash(git:*)")
  const parentMatch = parentRule.match(/^Bash\(([a-zA-Z0-9_./-]+)/);
  const parentBin = parentMatch ? parentMatch[1] : null;

  // Deny-side editor: suggest ALLOW exceptions for a DENY rule ("deny rm except
  // under /tmp"). A path-looking query becomes a path exception; otherwise a
  // rule-syntax exception scoped to the parent verb.
  if (body.exceptionFor === 'deny') {
    const raw = String(body.query || '').trim();
    if (/^[~/]/.test(raw)) {
      const v = validateRuleException({ type: 'path', value: raw });
      if (!v.ok) return jsonResponse(res, 200, { exceptions: [], explanation: v.error });
      return jsonResponse(res, 200, {
        exceptions: [v.exception],
        explanation: `Allow ${parentBin || 'this command'} when every target is under ${v.exception.value}.`,
      });
    }
    if (/^[A-Za-z]+\(/.test(raw)) {
      const v = validateRuleException({ type: 'rule', value: raw });
      if (!v.ok) return jsonResponse(res, 200, { exceptions: [], explanation: v.error });
      return jsonResponse(res, 200, { exceptions: [v.exception], explanation: `Allow commands matching ${v.exception.value}.` });
    }
    const cleaned = raw.replace(/\b(allow|except|in|under|the|dir|directory|folder)\b/gi, ' ').trim();
    if (parentBin && cleaned) {
      const v = validateRuleException({ type: 'rule', value: `Bash(${parentBin} ${cleaned}:*)` });
      if (v.ok) {
        return jsonResponse(res, 200, { exceptions: [v.exception], explanation: `Allow "${parentBin} ${cleaned}" commands.` });
      }
    }
    return jsonResponse(res, 200, { exceptions: [], explanation: 'Type a directory (e.g. /tmp) or a rule like Bash(rm -i:*).' });
  }

  // Check if it looks like a direct rule pattern already
  if (/^Bash\(/.test(body.query || '')) {
    rules.push(body.query.trim());
    explanation = `Add deny rule: ${body.query.trim()}`;
    return jsonResponse(res, 200, { rules, explanation });
  }

  if (parentBin) {
    // Common dangerous subcommand patterns
    const dangerousPatterns = {
      'git': {
        'force push': [`Bash(git push --force:*)`, `Bash(git push -f:*)`],
        'force': [`Bash(git push --force:*)`, `Bash(git push -f:*)`],
        'reset hard': [`Bash(git reset --hard:*)`],
        'clean': [`Bash(git clean -f:*)`, `Bash(git clean -fd:*)`],
        'delete branch': [`Bash(git branch -D:*)`, `Bash(git branch -d:*)`],
        'push': [`Bash(git push:*)`],
        'checkout discard': [`Bash(git checkout -- :*)`],
        'rebase': [`Bash(git rebase:*)`],
      },
      'rm': {
        'recursive': [`Bash(rm -rf:*)`, `Bash(rm -r:*)`],
        'force': [`Bash(rm -f:*)`, `Bash(rm -rf:*)`],
      },
      'docker': {
        'prune': [`Bash(docker system prune:*)`, `Bash(docker image prune:*)`],
        'remove': [`Bash(docker rm:*)`, `Bash(docker rmi:*)`],
      },
      'kubectl': {
        'delete': [`Bash(kubectl delete:*)`],
        'exec': [`Bash(kubectl exec:*)`],
      },
      'npm': {
        'publish': [`Bash(npm publish:*)`],
      },
    };

    // Try to match known dangerous patterns (longest match first to avoid duplicates)
    const binPatterns = dangerousPatterns[parentBin] || {};
    const sortedKeys = Object.keys(binPatterns).sort((a, b) => b.length - a.length);
    let matched = false;
    for (const key of sortedKeys) {
      if (query.includes(key)) {
        for (const r of binPatterns[key]) {
          if (!rules.includes(r)) rules.push(r);
        }
        if (!matched) explanation = `Deny ${key} operations for ${parentBin}.`;
        matched = true;
      }
    }

    // If no pattern matched, try to extract subcommand from the query
    if (rules.length === 0) {
      // Remove common filler words
      const cleaned = query.replace(/\b(don't|dont|do not|no|never|block|deny|prevent|forbid|disallow|except|exclude|ban)\b/g, '').trim();
      const subWords = cleaned.split(/\s+/).filter(w => w.length > 1 && !/^(the|and|or|a|an|for|to|of|in|with|that|this|from|all|any)$/.test(w));

      if (subWords.length > 0) {
        const subCmd = subWords.join(' ');
        rules.push(`Bash(${parentBin} ${subCmd}:*)`);
        explanation = `Deny "${parentBin} ${subCmd}" commands.`;
      } else {
        explanation = `Couldn't parse an exception from "${body.query}". Try specifying a subcommand like "push --force" or "reset --hard".`;
      }
    }
  } else {
    // Non-Bash rule — just use the raw query as a deny pattern
    const cleaned = query.replace(/\b(don't|dont|do not|no|never|block|deny|prevent|forbid|disallow|except|exclude|ban)\b/g, '').trim();
    if (cleaned) {
      rules.push(cleaned);
      explanation = `Deny: ${cleaned}`;
    } else {
      explanation = `Couldn't parse an exception. Try a specific pattern.`;
    }
  }

  jsonResponse(res, 200, { rules, explanation });
}

function handleGetAlwaysAsk(req, res) {
  const tools = _getPublishedAlwaysAskTools();
  jsonResponse(res, 200, { tools });
}

async function handleSetAlwaysAsk(req, res) {
  try {
    const body = await readBody(req);
    const { tool, alwaysAsk } = body;
    if (!tool) { jsonResponse(res, 400, { error: 'Missing tool' }); return; }
    await db.setAlwaysAsk(tool, !!alwaysAsk);
    jsonResponse(res, 200, { ok: true });
  } catch (e) {
    promptRouteError(res, e);
  }
}

function handleGetPermCache(req, res) {
  // Return perm_rules as cache (unified table)
  const allRules = _getPublishedPermRules({ listType: 'allow' });
  const cache = allRules.map(r => ({
    id: r.id,
    tool_name: r.rule,
    project_path: r.project,
    always_ask: r.always_ask || 0,
    synced_at: r.created_at,
  }));
  const alwaysAsk = _getPublishedAlwaysAskTools();
  jsonResponse(res, 200, { cache, alwaysAsk });
}

function handleGetScanCache(req, res) {
  const cached = _getPublishedSetting('perm_scan_cache', null);
  if (cached) {
    jsonResponse(res, 200, cached);
  } else {
    jsonResponse(res, 200, { tools: [], scannedFiles: 0 });
  }
}

async function handleScanToolUsage(req, res) {
  // Scan session JSONL files and extract tool usage, then generalize into rules.
  // No codex rollout metadata needed here -- filename-derived ids are fine for this scan.
  const allFiles = await getAllSessionFilesAsync();
  const toolUsage = {}; // tool_name -> { count, commands: Map<binary, Set<subcmds>>, projects: Set }

  const recentFiles = (await mapLimit(allFiles, 16, async (f) => {
    try { return { ...f, mtime: (await transcriptSource.statTranscriptOrThrow(f.filePath)).mtime }; } catch { return null; }
  })).filter(Boolean).sort((a, b) => b.mtime - a.mtime).slice(0, 50);

  for (const { filePath, projectPath } of recentFiles) {
    try {
      const content = await transcriptSource.readTranscriptText(filePath, { maxBytes: 256 * 1024 * 1024 }); // JSON.parse below stays sync: user-triggered admin scan, bounded
      for (const line of content.split('\n')) {
        if (!line.includes('tool_use')) continue;
        try {
          const obj = JSON.parse(line);
          const msg = obj.message;
          if (!msg || !Array.isArray(msg.content)) continue;
          for (const block of msg.content) {
            if (block.type !== 'tool_use') continue;
            const name = block.name;
            if (!name) continue;
            if (!toolUsage[name]) toolUsage[name] = { count: 0, commands: new Map(), projects: new Set() };
            toolUsage[name].count++;
            toolUsage[name].projects.add(projectPath);
            const inp = block.input || {};
            if (inp.command) {
              // Extract the first pipeline segment, get binary + subcommand
              const firstCmd = inp.command.trim().split(/[|;&\n]/)[0].trim();
              const parts = firstCmd.split(/\s+/);
              let binary = parts[0] || '';
              // Skip noise: comments, env vars, cd, shell builtins
              if (/^[#$]/.test(binary) || ['cd', 'echo', 'export', 'source', 'true', 'false', 'set', 'unset', 'if', 'then', 'else', 'fi', 'for', 'do', 'done', 'while', 'test', '[', '[['].includes(binary)) binary = '';
              // Handle env-prefixed commands: VAR=val command -> command
              if (binary && /^[A-Z_]+=/.test(binary)) {
                const envIdx = parts.findIndex(p => !/^[A-Z_]+=/.test(p));
                if (envIdx > 0) binary = parts[envIdx] || '';
                else binary = ''; // pure env assignment, skip
              }
              // Skip strings that look like tokens, hashes, or paths with = signs
              if (/[0-9a-f]{16,}/.test(binary) || binary.includes('=')) binary = '';
              const binIdx = parts.indexOf(binary);
              const subcmd = binIdx >= 0 ? parts.slice(binIdx + 1, binIdx + 3).join(' ') : '';
              if (binary && /^[a-zA-Z]/.test(binary)) {
                if (!toolUsage[name].commands.has(binary)) {
                  toolUsage[name].commands.set(binary, new Set());
                }
                if (subcmd) toolUsage[name].commands.get(binary).add(subcmd);
              }
            }
          }
        } catch {}
      }
    } catch {}
  }

  // Read existing rules from SQLite (source of truth)
  const existingRules = new Set();
  for (const r of _getPublishedPermRules({ listType: 'allow' })) {
    existingRules.add(r.rule);
  }

  // Build generalized suggestions
  const result = Object.entries(toolUsage)
    .map(([name, data]) => {
      const suggestions = [];

      if (name === 'Bash' && data.commands.size > 0) {
        // Group Bash commands by binary and suggest generalized rules
        for (const [binary, subcmds] of data.commands) {
          const broadRule = `Bash(${binary}:*)`;
          const altBroadRule = `Bash(${binary} *)`;
          // Check if any existing rule already covers this binary
          const coveredBy = Array.from(existingRules).find(r => {
            if (r === 'Bash' || r === 'Bash(*)') return true;
            if (r === broadRule || r === altBroadRule) return true;
            // Check patterns like Bash(git:*) or Bash(git *)
            const m = r.match(/^Bash\((.+?)[\s:]\*\)$/);
            if (m && m[1] === binary) return true;
            return false;
          });
          suggestions.push({
            rule: broadRule,
            label: binary,
            subcmds: Array.from(subcmds).slice(0, 8),
            count: subcmds.size + 1,
            covered: !!coveredBy,
            coveredBy: coveredBy || null,
          });
        }
        // Sort: uncovered first, then by subcommand count
        suggestions.sort((a, b) => (a.covered - b.covered) || (b.count - a.count));
      } else {
        // Non-Bash tools: just check if the tool name is already approved
        const covered = existingRules.has(name);
        suggestions.push({
          rule: name,
          label: name,
          subcmds: [],
          count: data.count,
          covered,
          coveredBy: covered ? name : null,
        });
      }

      return {
        name,
        count: data.count,
        suggestions,
        projects: Array.from(data.projects),
      };
    })
    .sort((a, b) => b.count - a.count);

  // Cache scan results in DB
  const scanData = { tools: result, scannedFiles: recentFiles.length, scannedAt: new Date().toISOString() };
  await db.setSetting('perm_scan_cache', scanData);

  jsonResponse(res, 200, scanData);
}

// --- Auto Approvals ---
async function handleListAutoApprovals(req, res) {
  const { rows } = await _readRequestControl('autoApprovals');
  jsonResponse(res, 200, { rules: rows });
}

async function handleUpsertAutoApproval(req, res) {
  try {
    const body = await readBody(req);
    await db.upsertAutoApproval(body);
    jsonResponse(res, 200, { ok: true });
  } catch (e) { promptRouteError(res, e, { status: 400 }); }
}

async function handleToggleAutoApproval(req, res) {
  try {
    const { id, enabled } = await readBody(req);
    await db.toggleAutoApproval(id, enabled);
    jsonResponse(res, 200, { ok: true });
  } catch (e) { promptRouteError(res, e, { status: 400 }); }
}

async function handleDeleteAutoApproval(req, res, id) {
  await db.deleteAutoApproval(id);
  jsonResponse(res, 200, { ok: true });
}

async function handleScanAutoApprovals(req, res) {
  // Scan session JSONL files and find approval patterns:
  // assistant asks a question -> user responds with short affirmative
  // No codex rollout metadata needed here -- filename-derived ids are fine for this scan.
  const allFiles = await getAllSessionFilesAsync();
  const recentFiles = (await mapLimit(allFiles, 16, async (f) => {
    try { return { ...f, mtime: (await transcriptSource.statTranscriptOrThrow(f.filePath)).mtime }; } catch { return null; }
  })).filter(Boolean).sort((a, b) => b.mtime - a.mtime).slice(0, 200);

  const AFFIRMATIVES = new Set([
    'y', 'yes', 'yes please', 'yes, please', 'go ahead', 'proceed',
    'ok', 'sure', 'do it', 'yep', 'yeah', 'confirm', 'approved',
    'continue', 'looks good', 'lgtm', 'go for it',
  ]);

  const approvalPairs = []; // { question, response, file }

  for (const { filePath } of recentFiles) {
    try {
      const content = await transcriptSource.readTranscriptText(filePath, { maxBytes: 256 * 1024 * 1024 }); // JSON.parse below stays sync: user-triggered admin scan, bounded
      const entries = [];
      for (const line of content.split('\n')) {
        if (!line) continue;
        try { entries.push(JSON.parse(line)); } catch {}
      }

      for (let i = 0; i < entries.length; i++) {
        const obj = entries[i];
        if (obj.type !== 'user') continue;
        const msg = obj.message;
        if (!msg) continue;
        const ct = msg.content;
        let text = '';
        if (typeof ct === 'string') text = ct.trim();
        else if (Array.isArray(ct)) {
          text = ct.filter(c => c.type === 'text').map(c => c.text).join(' ').trim();
        }
        if (!text || text.length > 40) continue;
        if (!AFFIRMATIVES.has(text.toLowerCase().replace(/[!.,?]+$/, '').trim())) continue;

        // Find preceding assistant message
        for (let j = i - 1; j >= Math.max(i - 5, 0); j--) {
          if (entries[j].type !== 'assistant') continue;
          const amsg = entries[j].message;
          if (!amsg) break;
          const act = amsg.content;
          let atext = '';
          if (typeof act === 'string') atext = act;
          else if (Array.isArray(act)) {
            atext = act.filter(c => c.type === 'text').map(c => c.text).join(' ');
          }
          if (!atext) break;
          // Get the last portion that likely contains the question
          const lastPart = atext.slice(-500).trim();
          if (lastPart) {
            approvalPairs.push({
              question: lastPart,
              response: text,
              file: path.basename(filePath, '.jsonl').slice(0, 12),
            });
          }
          break;
        }
      }
    } catch {}
  }

  if (approvalPairs.length === 0) {
    jsonResponse(res, 200, { suggestions: [], scannedFiles: recentFiles.length });
    return;
  }

  // Use Claude to categorize and propose auto-approval rules
  try {
    const samplePairs = approvalPairs.slice(0, 30);
    const prompt = `Analyze these approval interactions from Claude Code sessions. Each pair shows what Claude asked and the user's approval response.

${samplePairs.map((p, i) => `${i + 1}. Claude asked (last part): "${p.question.slice(-300)}"
   User responded: "${p.response}"`).join('\n\n')}

Categorize these into distinct auto-approval SCENARIOS. For each scenario:
1. Give it a short label (e.g. "Commit changes", "Create file", "Run tests")
2. Give it a category (one of: "git", "file-ops", "code-changes", "testing", "deployment", "other")
3. Create a regex pattern that would match the assistant's question text (match the last line or key phrase). Use simple patterns.
4. Count how many of the ${samplePairs.length} examples match this scenario

Return ONLY a JSON array (no markdown fences) of objects:
[{"label": "...", "category": "...", "pattern": "...", "count": N, "example": "short example of what Claude asks"}]

Merge similar scenarios. Aim for 3-10 distinct scenarios. Only include scenarios with count >= 1.`;

    const result = await callClaude([{ role: 'user', content: prompt }], 2048, { task: 'approval-scenario-classify' });
    const text = result.content?.[0]?.text || result;
    const match = (typeof text === 'string' ? text : '').match(/\[[\s\S]*\]/);
    if (!match) {
      jsonResponse(res, 200, { suggestions: [], scannedFiles: recentFiles.length, rawPairs: approvalPairs.length });
      return;
    }
    const suggestions = JSON.parse(match[0]);
    // Add default response
    for (const s of suggestions) {
      s.response = 'yes';
      s.occurrences = s.count || 0;
    }
    jsonResponse(res, 200, { suggestions, scannedFiles: recentFiles.length, rawPairs: approvalPairs.length });
  } catch (e) {
    // Fallback: generate basic suggestions from raw pairs without AI
    const suggestions = generateFallbackSuggestions(approvalPairs);
    reportRouteError('POST /api/auto-approvals/scan', e);
    jsonResponse(res, 200, {
      suggestions,
      scannedFiles: recentFiles.length,
      rawPairs: approvalPairs.length,
      degraded: true,
      fallback: 'heuristic',
      warning: 'AI categorization unavailable, using pattern matching: ' + e.message,
    });
  }
}

function generateFallbackSuggestions(pairs) {
  // Categorize pairs by simple keyword matching on the question
  const categories = [
    { label: 'Commit changes', category: 'git', keywords: ['commit', 'shall i commit', 'go ahead and commit'], pattern: 'Shall I (go ahead and )?commit' },
    { label: 'Proceed with changes', category: 'code-changes', keywords: ['proceed', 'shall i proceed', 'should i proceed'], pattern: 'Shall I proceed' },
    { label: 'Create files', category: 'file-ops', keywords: ['create', 'shall i create', 'create the file', 'create these files'], pattern: 'Shall I create' },
    { label: 'Run tests', category: 'testing', keywords: ['run the test', 'run tests', 'execute test'], pattern: 'run (the )?tests?' },
    { label: 'Push changes', category: 'git', keywords: ['push', 'shall i push', 'go ahead and push'], pattern: 'Shall I (go ahead and )?push' },
    { label: 'Delete/remove', category: 'file-ops', keywords: ['delete', 'remove', 'shall i delete', 'shall i remove'], pattern: 'Shall I (delete|remove)' },
    { label: 'Install dependencies', category: 'deployment', keywords: ['install', 'npm install', 'pip install'], pattern: '(npm|pip|yarn) install' },
    { label: 'Continue task', category: 'other', keywords: ['continue', 'shall i continue', 'should i continue'], pattern: 'Shall I continue' },
  ];

  const results = [];
  const unmatched = [];

  for (const pair of pairs) {
    const q = pair.question.toLowerCase();
    let matched = false;
    for (const cat of categories) {
      if (cat.keywords.some(k => q.includes(k))) {
        cat._count = (cat._count || 0) + 1;
        cat._example = pair.question.slice(-100);
        matched = true;
        break;
      }
    }
    if (!matched) unmatched.push(pair);
  }

  for (const cat of categories) {
    if (cat._count > 0) {
      results.push({
        label: cat.label,
        category: cat.category,
        pattern: cat.pattern,
        count: cat._count,
        occurrences: cat._count,
        response: 'yes',
        example: cat._example,
      });
    }
  }

  // Group remaining unmatched by last sentence pattern
  if (unmatched.length > 0) {
    results.push({
      label: 'Other confirmations',
      category: 'other',
      pattern: '(Shall|Should) I',
      count: unmatched.length,
      occurrences: unmatched.length,
      response: 'yes',
      example: unmatched[0].question.slice(-100),
    });
  }

  return results;
}

// --- Prompt Queue ---
function handleListQueues(req, res) {
  jsonResponse(res, 200, queueEngine.getAllStates());
}

async function handleCreateQueue(req, res) {
  try {
    const body = await readBody(req);
    const { sessionId, mode, items, idleTimeoutMs, autoStart, append, strategy, resend } = body;
    if (!sessionId || !Array.isArray(items) || items.length === 0) {
      return jsonResponse(res, 400, { error: 'sessionId and non-empty items[] required' });
    }
    // A session that runs on another machine has no send function in this
    // instance's queue engine, so a hub-local queue would mark its items sent with nothing
    // delivered. Refuse before appendItems/createQueue: no mirror queue state is ever created.
    const remoteRefusal = queueRemoteRefusal(sessionId);
    if (remoteRefusal) return jsonResponse(res, remoteRefusal.status, remoteRefusal.body);
    const appendMode = append === true || strategy === 'append';
    // `resend` (request- or per-item-level) is the explicit "Re-send this item"
    // intent — the ONLY thing that re-runs an already-finished queue item. A bare
    // re-post without it never re-dispatches a delivered item (a queue guard).
    let state = appendMode
      ? queueEngine.appendItems(sessionId, { mode, items, idleTimeoutMs, autoStart, resend })
      : queueEngine.createQueue(sessionId, { mode, items, idleTimeoutMs });
    if (!appendMode && autoStart) state = queueEngine.start(sessionId) || state;
    jsonResponse(res, 201, state);
  } catch (e) { promptRouteError(res, e, { status: 400 }); }
}

async function handleGetQueue(req, res, sessionId) {
  let state = queueEngine.getState(sessionId);
  if (!state) {
    const { queue } = await _readRequestControl('queueSaved', { sessionId });
    state = queueEngine.stateFromSavedQueue(queue);
  }
  if (!state) {
    res.writeHead(204);
    res.end();
    return;
  }
  jsonResponse(res, 200, state);
}

function handleDeleteQueue(req, res, sessionId) {
  queueEngine.deleteQueue(sessionId);
  jsonResponse(res, 200, { ok: true });
}

// Dispatch verbs on a hub-held queue for a mirror id would mark items sent with no delivery.
const QUEUE_DISPATCH_ACTIONS = new Set(['start', 'resume', 'next']);
async function handleQueueAction(req, res, sessionId, action) {
  if (QUEUE_DISPATCH_ACTIONS.has(action) && (queueEngine.getState(sessionId) || queueEngine.getPersistedState(sessionId))) { const refusal = queueRemoteRefusal(sessionId); if (refusal) return jsonResponse(res, refusal.status, refusal.body); } let state;
  switch (action) {
    case 'start': state = queueEngine.start(sessionId); break;
    case 'pause': state = queueEngine.pause(sessionId); break;
    case 'resume': state = queueEngine.resume(sessionId); break;
    case 'next': state = queueEngine.wake(sessionId, 'manual-next'); break;
    case 'skip': state = queueEngine.skip(sessionId); break;
    case 'remove': {
      try {
        const body = await readBody(req);
        state = queueEngine.removeItem(sessionId, String(body.itemId || body.id || ''));
      } catch (e) { return promptRouteError(res, e, { status: 400 }); }
      break;
    }
    case 'reorder': {
      try {
        const body = await readBody(req);
        const ids = Array.isArray(body.order) ? body.order : (Array.isArray(body.ids) ? body.ids : []);
        state = queueEngine.reorderItems(sessionId, ids.map(String));
      } catch (e) { return promptRouteError(res, e, { status: 400 }); }
      break;
    }
    case 'stop': state = queueEngine.stop(sessionId); break;
    case 'mode': {
      try {
        const body = await readBody(req);
        state = queueEngine.setMode(sessionId, body.mode);
      } catch (e) { return promptRouteError(res, e, { status: 400 }); }
      break;
    }
  }
  if (!state) {
    const persisted = queueEngine.getPersistedState(sessionId);
    if (action === 'next' && persisted && persisted.status === 'done') {
      return jsonResponse(res, 200, persisted);
    }
    return jsonResponse(res, 404, { error: 'No queue for this session' });
  }
  jsonResponse(res, 200, state);
}

// --- Queue-Prompt Linked Items (cross-session search) ---

function handleGetQueueLinkedItems(req, res, promptId) {
  const drafts = _getPublishedSettingsByPrefix('queue_draft_');
  const linked = [];
  for (const { key, value } of drafts) {
    const sessionId = key.replace('queue_draft_', '');
    const items = value.items || [];
    // Use == for loose comparison (promptId may be string or number in stored JSON)
    const matches = items.filter(i => i.type === 'prompt' && i.promptId == promptId);
    if (matches.length > 0) {
      linked.push({ sessionId, count: matches.length });
    }
  }
  jsonResponse(res, 200, { promptId, linked, totalCount: linked.reduce((s, l) => s + l.count, 0) });
}

async function handleDeleteQueueLinkedItems(req, res, promptId) {
  const drafts = _getPublishedSettingsByPrefix('queue_draft_');
  let totalRemoved = 0;
  for (const { key, value } of drafts) {
    const items = value.items || [];
    const filtered = items.filter(i => !(i.type === 'prompt' && i.promptId == promptId));
    if (filtered.length !== items.length) {
      totalRemoved += items.length - filtered.length;
      value.items = filtered;
      await db.setSetting(key, value);
    }
  }
  jsonResponse(res, 200, { ok: true, removed: totalRemoved });
}

// --- Queue Draft (per-session builder state persisted to DB) ---

function queueDraftStatusTimestamp(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function mergeQueueDraftItemsByStatusTimestamp(existingItems, incomingItems) {
  const incoming = Array.isArray(incomingItems) ? incomingItems : [];
  const existing = Array.isArray(existingItems) ? existingItems : [];
  const existingById = new Map();
  for (const item of existing) {
    if (item && item.id) existingById.set(item.id, item);
  }
  return incoming.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const previous = item.id ? existingById.get(item.id) : null;
    if (!previous) return item;
    const previousStatusAt = queueDraftStatusTimestamp(previous.statusUpdatedAt);
    const incomingStatusAt = queueDraftStatusTimestamp(item.statusUpdatedAt);
    if (previousStatusAt > incomingStatusAt && previous.status) {
      return {
        ...item,
        status: previous.status,
        statusUpdatedAt: previous.statusUpdatedAt,
      };
    }
    return item;
  });
}

function handleGetQueueDraft(req, res, sessionId) {
  const draft = _getPublishedSetting('queue_draft_' + sessionId, { items: [], mode: 'manual' });
  // Read-only projection. The engine is the authority for an item's
  // durable status; the stored snapshot is never rewritten on this route.
  jsonResponse(res, 200, overlayQueueDraftStatuses(draft, queueEngine.getItemStatusMap(sessionId)));
}

async function handleSaveQueueDraft(req, res, sessionId) {
  try {
    const body = await readBody(req);
    const key = 'queue_draft_' + sessionId;
    const existing = _getPublishedSetting(key, { items: [], mode: 'manual' });
    if (body.items !== undefined) {
      existing.items = mergeQueueDraftItemsByStatusTimestamp(existing.items, body.items);
      if (body.savedAt !== undefined) existing.savedAt = body.savedAt;
    }
    if (body.mode !== undefined) existing.mode = body.mode;
    await queueDraftStore.writeQueueDraft(db, sessionId, existing);
    jsonResponse(res, 200, { ok: true });
  } catch (e) { promptRouteError(res, e, { status: 400 }); }
}

async function handleDeleteQueueDraft(req, res, sessionId) {
  await queueDraftStore.deleteQueueDraft(db, sessionId);
  jsonResponse(res, 200, { ok: true });
}

// --- Memda composer draft (per-session unsent-message text persisted to DB) ---
//
// Root cause this exists to fix: the Memda composer textarea used to get
// torn down and rebuilt many times a minute by renderSession (websocket
// events), which blurred focus AND meant an in-progress draft only lived in
// DOM/memory — a page reload silently discarded whatever the user had typed.
// This route gives the client (memda-session.js) somewhere durable to stash
// the draft; public/js/memda-draft-policy.js holds the paired pure
// adoption/save decision logic used on both ends.

const MEMDA_DRAFT_MAX_CHARS = 262144;

function memdaDraftSettingKey(sessionId) {
  return 'memda_draft_' + sessionId;
}

// Pure validation of the PUT body: text must be a string, capped in length.
// Kept separate from the route handler so it (and the stale-write guard
// below) can be unit-tested without spinning up an HTTP harness or a real DB.
function validateMemdaDraftBody(body) {
  if (!body || typeof body !== 'object') return { ok: false, error: 'Invalid body' };
  if (typeof body.text !== 'string') return { ok: false, error: 'text must be a string' };
  if (body.text.length > MEMDA_DRAFT_MAX_CHARS) {
    return { ok: false, error: 'text exceeds ' + MEMDA_DRAFT_MAX_CHARS + ' character limit' };
  }
  const updatedAt = Number(body.updatedAt);
  if (!Number.isFinite(updatedAt)) return { ok: false, error: 'updatedAt must be a number' };
  return { ok: true, text: body.text, updatedAt };
}

// Last-write-wins guard: if the stored draft is newer than the incoming
// write, the incoming write is stale (e.g. an out-of-order save from a
// second tab landing after a fresher one already saved) and should be
// ignored rather than clobbering the newer text.
function isStaleMemdaDraftWrite(storedUpdatedAt, incomingUpdatedAt) {
  return typeof storedUpdatedAt === 'number' && storedUpdatedAt > incomingUpdatedAt;
}

function handleGetMemdaDraft(req, res, sessionId) {
  const key = memdaDraftSettingKey(sessionId);
  const draft = _getPublishedSetting(key, { text: '', updatedAt: 0 });
  jsonResponse(res, 200, draft);
}

async function handleSaveMemdaDraft(req, res, sessionId) {
  try {
    const body = await readBody(req);
    const validated = validateMemdaDraftBody(body);
    if (!validated.ok) return jsonResponse(res, 400, { error: validated.error });
    const key = memdaDraftSettingKey(sessionId);
    const existing = _getPublishedSetting(key, { text: '', updatedAt: 0 });
    if (isStaleMemdaDraftWrite(existing.updatedAt, validated.updatedAt)) {
      return jsonResponse(res, 200, { ok: true, stale: true });
    }
    await queueDraftStore.writeMemdaDraft(db, sessionId, { text: validated.text, updatedAt: validated.updatedAt });
    jsonResponse(res, 200, { ok: true });
  } catch (e) { promptRouteError(res, e, { status: 400 }); }
}

async function handleDeleteMemdaDraft(req, res, sessionId) {
  await queueDraftStore.deleteMemdaDraft(db, sessionId);
  jsonResponse(res, 200, { ok: true });
}

// --- Approval Rules (AI Agent) handlers ---
async function handleListApprovalRules(req, res) {
  const dashboard = await _readRequestControl('approvalDashboard');
  jsonResponse(res, 200, dashboard);
}

// Grouping key for an escalation row: prefer the recorded signature; for legacy
// rows (recorded before signatures were stored, OR whose summary is a reason
// label like "Blocklist: …" — those often carry contaminated signatures that
// split identical commands into duplicate groups) derive it from the captured
// context via the same helper the approver uses, so old + new rows group together.
function _escalationKeyFn(row) {
  const labelRow = escalationReview.isLabelSummary(row && row.command_summary);
  if (row && row.command_signature && !labelRow) return row.command_signature;
  try {
    return approvalAgent.escalationCommandParts({
      toolName: row && row.tool_name,
      command: '',
      fullContext: row && row.full_context,
    }).signature || (row && row.command_signature) || '';
  } catch { return (row && row.command_signature) || ''; }
}

function escalationGroupKeyForRow(row) { return escalationReview.groupKeyForRow(row, _escalationKeyFn); }

// GET /api/approval-escalations — escalated commands grouped by TYPE for the
// Permission "Needs Review" surface (collapses a huge pile into a few reviewable
// types, secrets masked).
async function handleListEscalations(req, res) {
  try {
    const { rows = [] } = await _readRequestControl('pendingEscalations');
    const groups = escalationReview.groupEscalations(rows, _escalationKeyFn);
    jsonResponse(res, 200, { groups, total: rows.length, typeCount: groups.length });
  } catch (e) {
    promptRouteError(res, e);
  }
}

// A Memda coding turn registers its park as an escalated row carrying the
// Memda request id. When that row is resolved here, the live turn is still
// blocked on its own Promise — so call the Memda reply endpoint to unpark it
// (the same endpoint the chat card uses). On a newly-created allow rule, also
// ask Memda to re-check its OTHER parks so a now-covered one self-heals (the
// no-poller cascade). Best-effort: CTM's row is already resolved regardless.
async function _notifyMemdaParkResolution(rowsById, resolvedIds, reply, { ruleAdded = false } = {}) {
  const sessions = new Set();
  for (const id of resolvedIds) {
    const row = rowsById.get(Number(id));
    const reqId = row && (row.memda_request_id || row.memdaRequestId);
    if (!reqId) continue;
    if (Number(row.permission_schema_version || 1) >= 2) continue;
    if (row.memda_session_id) sessions.add(row.memda_session_id);
    try {
      await memdaClient.requestJson(`/api/memda/permissions/${encodeURIComponent(reqId)}/reply`, {
        method: 'POST', body: { reply },
      });
    } catch (e) { /* the turn may be gone — the CTM row state is already updated */ }
  }
  if (ruleAdded) {
    for (const sid of sessions) {
      try {
        await memdaClient.requestJson('/api/memda/permissions/reevaluate', { method: 'POST', body: { session_id: sid } });
      } catch (e) { /* best-effort cascade */ }
    }
  }
}

function _storedPermissionExpected(row) {
  return {
    intentHash: String(row.intent_hash || ''), revision: Number(row.intent_revision) || 0,
    permissionContextId: String(row.permission_context_id || ''),
    ctmSessionId: String(row.session_id || ''), memdaSessionId: String(row.memda_session_id || ''),
    turnId: String(row.turn_id || ''), toolCallId: String(row.tool_call_id || ''),
    actionHash: String(row.action_hash || ''), planHash: String(row.plan_hash || ''),
  };
}

async function _resolveApprovalDecisionRow(row, id, terminalDecision, reply) {
  if (!row || Number(row.permission_schema_version || 1) < 2 || !row.memda_request_id) {
    await db.resolveApprovalDecision(id, terminalDecision);
    return true;
  }
  const decision = reply === 'reject' ? 'deny' : 'allow_once';
  const outcome = await resolveMemdaPermissionV2({
    db, memdaClient, requestId: row.memda_request_id, expected: _storedPermissionExpected(row),
    resolutionId: `ctm-queue-${id}-${terminalDecision}`, decision,
  });
  return outcome.status === 200;
}

function _isStructuredMemdaApproval(row) {
  return !!(row && Number(row.permission_schema_version || 1) >= 2 && row.memda_request_id);
}

async function _executeAndResolveApprovalDecisionRow(row, id, terminalDecision, reply, requestedSessionId = '') {
  if (_isStructuredMemdaApproval(row) || terminalDecision === 'dismissed') {
    return { ok: await _resolveApprovalDecisionRow(row, id, terminalDecision, reply) };
  }
  const expire = async (reasonCode = 'approval_prompt_expired') => {
    await _resolveApprovalDecisionRow(row, id, 'expired', 'reject');
    return { ok: false, expired: true, reasonCode: String(reasonCode) };
  };
  const authoritativeSessionId = String(row?.session_id || '');
  if (!authoritativeSessionId || (requestedSessionId && String(requestedSessionId) !== authoritativeSessionId)) {
    return expire();
  }
  const hookOutcome = liveHookParkResolver && await liveHookParkResolver({ id: Number(id), sessionId: authoritativeSessionId, decision: terminalDecision });
  if (hookOutcome) {
    return hookOutcome.verified === true
      ? { ok: await _resolveApprovalDecisionRow(row, id, terminalDecision, reply) }
      : expire(hookOutcome.reasonCode);
  }
  const expectedPromptId = String(row?.permission_context_id || '');
  if (!approvalDecisionExecutor || !expectedPromptId) return expire();
  const execution = await approvalDecisionExecutor({
    id: Number(id), row, sessionId: authoritativeSessionId, expectedPromptId,
    decision: terminalDecision,
    optionScope: terminalDecision === 'approved' ? 'once' : 'deny',
  });
  if (!execution || execution.verified !== true) {
    return expire(execution?.reasonCode || execution?.status || 'revalidation_failed');
  }
  return { ok: await _resolveApprovalDecisionRow(row, id, terminalDecision, reply) };
}

// Mint durable low-risk learned allow rules from a set of normalized command
// signatures. These are matched tier-1 by signature in decideApproval (BEFORE the
// verifier), so the same command SHAPE auto-approves next time regardless of the
// varying parts the signature collapses (ports/SIDs/paths → <num>/<id>/<path>).
// This is what makes "Approve" actually stick — the prefix perm-rule the button
// also creates can't express a parameterized command. Explicit user approval (the
// Pending-tab buttons) vouches for the command, so we promote regardless of the
// escalation's risk level; the dangerous-command blocklist still runs first in the
// cascade and is never overridden. Idempotent (upsert keys on the escaped pattern).
// riskLevel: override for the learned rule's risk (a
// network escalation's ORIGINAL risk, 'medium', must survive into the learned
// rule instead of being silently downgraded to the blanket 'low' every other
// approve_all/approve_row promotion gets). Defaults to 'low', preserving
// existing behavior for every non-network caller.
async function _learnSignatureRules(signatures, { label, category, source, riskLevel, skipped } = {}, dbi = db) {
  let created = 0;
  for (const sig of (Array.isArray(signatures) ? signatures : [])) {
    const s = String(sig || '').trim();
    if (!s) continue;
    try {
      // A signature escaping to a rule that names no object is refused, never written.
      const pattern = selfAdapt._escapeRegex(s);
      const verdict = validateLearnedPattern(pattern, { isSafeRegex: approvalAgent.isSafeRegex });
      if (!verdict.ok) {
        if (Array.isArray(skipped)) skipped.push({ signature: s, code: verdict.code });
        continue;
      }
      await dbi.upsertApprovalRule({
        pattern,
        commandSignature: s,
        label: label || 'Approved from queue',
        description: 'Auto-learned: you approved this command from the Pending queue.',
        category: category || 'bash-command',
        riskLevel: riskLevel || 'low',
        enabled: true,
        autoLearnedSource: source || 'approve_queue',
      });
      created += 1;
    } catch { /* rule may already exist — ON CONFLICT just bumps times_matched */ }
  }
  return created;
}

// Default ON, '0' = the exact prior behavior (every
// approve-all group — network or not — mints a GLOBAL rule + 'low'-risk
// learned rule).
function _networkScopedLearnEnabled() {
  return process.env.CTM_APPROVAL_NETWORK_SCOPED_LEARN !== '0';
}

// A group is "network" when escalation-review minted it a Network(<host>)
// suggestedRule (lib/escalation-review.js suggestAllowRule) — the same signal
// the client would use to render a distinct row. Keyed on suggestedRule shape,
// not a separate category field (groups don't carry one).
function _isNetworkEscalationGroup(group) {
  return /^Network\([^)]*\)$/.test(String((group && group.suggestedRule) || ''));
}

// The perm-rule scope to mint for one approve-all group. Network groups
// get SESSION scope (keyed to the escalation's own ctm_session_id, via the
// project column — the same scope/project pairing CTM already uses for
// scope:'project') instead of the current global scope, so
// one "Approve all" click can no longer silently open egress for every future
// session). Everything else — non-network
// groups, or the flag off — keeps today's global/__global__ pair unchanged.
// persistGlobal (plumbed from the caller) opts a network group BACK into
// today's global scope for one explicitly-confirmed group.
function _approveAllGroupRuleScope(group, ctmSessionId, { persistGlobal = false } = {}) {
  if (_networkScopedLearnEnabled() && _isNetworkEscalationGroup(group) && !persistGlobal && ctmSessionId) {
    return { scope: 'session', project: String(ctmSessionId) };
  }
  return { scope: 'global', project: '__global__' };
}

// The learned approval_rules riskLevel for one approve-all group. Network
// escalations carry the escalation's real risk ('medium' — approval-agent.js's
// network heuristic, reviewWithHeuristics) in group.riskLevel; thread it
// through instead of letting _learnSignatureRules default every promotion to
// 'low' (the hardcoded constant that could let a Network rule silently
// blanket-auto-approve at 'low' risk). Non-network groups: undefined, so
// _learnSignatureRules' own 'low' default applies exactly as before.
function _approveAllGroupRiskOverride(group) {
  if (_networkScopedLearnEnabled() && _isNetworkEscalationGroup(group)) return group.riskLevel || 'medium';
  return undefined;
}
// @a4-epilogue-begin
srv.$provide({
  get classifyPermissionIntent() { return classifyPermissionIntent; },
  get _denyHinted() { return _denyHinted; }, get _finalizePermIntent() { return _finalizePermIntent; },
  get handlePermAIException() { return handlePermAIException; },
  get handleGetAlwaysAsk() { return handleGetAlwaysAsk; },
  get handleSetAlwaysAsk() { return handleSetAlwaysAsk; },
  get handleGetPermCache() { return handleGetPermCache; },
  get handleGetScanCache() { return handleGetScanCache; },
  get handleScanToolUsage() { return handleScanToolUsage; },
  get handleListAutoApprovals() { return handleListAutoApprovals; },
  get handleUpsertAutoApproval() { return handleUpsertAutoApproval; },
  get handleToggleAutoApproval() { return handleToggleAutoApproval; },
  get handleDeleteAutoApproval() { return handleDeleteAutoApproval; },
  get handleScanAutoApprovals() { return handleScanAutoApprovals; },
  get handleListQueues() { return handleListQueues; }, get handleCreateQueue() { return handleCreateQueue; },
  get handleGetQueue() { return handleGetQueue; }, get handleDeleteQueue() { return handleDeleteQueue; },
  get handleQueueAction() { return handleQueueAction; },
  get handleGetQueueLinkedItems() { return handleGetQueueLinkedItems; },
  get handleDeleteQueueLinkedItems() { return handleDeleteQueueLinkedItems; },
  get handleGetQueueDraft() { return handleGetQueueDraft; },
  get handleSaveQueueDraft() { return handleSaveQueueDraft; },
  get handleDeleteQueueDraft() { return handleDeleteQueueDraft; },
  get validateMemdaDraftBody() { return validateMemdaDraftBody; },
  get isStaleMemdaDraftWrite() { return isStaleMemdaDraftWrite; },
  get handleGetMemdaDraft() { return handleGetMemdaDraft; },
  get handleSaveMemdaDraft() { return handleSaveMemdaDraft; },
  get handleDeleteMemdaDraft() { return handleDeleteMemdaDraft; },
  get handleListApprovalRules() { return handleListApprovalRules; },
  get _escalationKeyFn() { return _escalationKeyFn; },
  get escalationGroupKeyForRow() { return escalationGroupKeyForRow; },
  get handleListEscalations() { return handleListEscalations; },
  get _notifyMemdaParkResolution() { return _notifyMemdaParkResolution; },
  get _executeAndResolveApprovalDecisionRow() { return _executeAndResolveApprovalDecisionRow; },
  get _learnSignatureRules() { return _learnSignatureRules; },
  get _isNetworkEscalationGroup() { return _isNetworkEscalationGroup; },
  get _approveAllGroupRuleScope() { return _approveAllGroupRuleScope; },
  get _approveAllGroupRiskOverride() { return _approveAllGroupRiskOverride; },
}, 'fffffffffffffffffffffffffffffffffffffff');
}; // @a4-epilogue-end
