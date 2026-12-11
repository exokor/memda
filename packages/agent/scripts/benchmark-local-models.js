#!/usr/bin/env node
'use strict';

/**
 * Local LLM Benchmark — compares Ollama vs MLX inference performance.
 *
 * Tests: time-to-first-token (TTFT), tokens/sec, total latency
 * for each locally installed model.
 *
 * Usage: node scripts/benchmark-local-models.js
 */

const { execFileSync, execSync } = require('child_process');
const path = require('path');
const { homeDir } = require('@memda/shared/platform/fs-path.js');
const MLX_PYTHON = process.env.MLX_PYTHON || path.join(homeDir(), '.mlx-env', 'bin', 'python3');

const PROMPT = 'Explain the concept of recursion in programming in 3 sentences.';
const MAX_TOKENS = 150;

// Map Ollama model names to their MLX Hub equivalents (4-bit quantized)
const MLX_MODEL_MAP = {
  'llama3.1:8b-instruct-q4_K_M': 'mlx-community/Meta-Llama-3.1-8B-Instruct-4bit',
  'qwen2.5:7b-instruct-q4_K_M': 'mlx-community/Qwen2.5-7B-Instruct-4bit',
  'phi4:latest': 'mlx-community/phi-4-4bit',
  'gemma4:e4b': null,  // no MLX equivalent yet (too new)
  'gemma4:26b': null,
};

async function benchmarkOllama(model) {
  const body = JSON.stringify({
    model,
    prompt: PROMPT,
    stream: false,
    options: { num_predict: MAX_TOKENS, temperature: 0 },
  });

  const start = Date.now();
  try {
    const resp = execFileSync('curl', [
      '-s', 'http://localhost:11434/api/generate',
      '-d', body,
      '-H', 'Content-Type: application/json',
    ], { encoding: 'utf8', timeout: 120000 });

    const elapsed = Date.now() - start;
    const data = JSON.parse(resp);
    const tokens = data.eval_count || 0;
    const promptTokens = data.prompt_eval_count || 0;
    const evalDurationMs = (data.eval_duration || 0) / 1e6;
    const promptDurationMs = (data.prompt_eval_duration || 0) / 1e6;
    const tokPerSec = evalDurationMs > 0 ? (tokens / evalDurationMs * 1000) : 0;
    const promptTokPerSec = promptDurationMs > 0 ? (promptTokens / promptDurationMs * 1000) : 0;

    return {
      engine: 'Ollama',
      model,
      promptTokens,
      outputTokens: tokens,
      ttftMs: Math.round(promptDurationMs),
      genMs: Math.round(evalDurationMs),
      totalMs: elapsed,
      tokPerSec: tokPerSec.toFixed(1),
      promptTokPerSec: promptTokPerSec.toFixed(1),
      output: (data.response || '').slice(0, 100),
    };
  } catch (err) {
    return { engine: 'Ollama', model, error: err.message.slice(0, 80) };
  }
}

function benchmarkMLX(model, mlxModel) {
  const script = `
import time, json, sys
from mlx_lm import load, generate

model, tokenizer = load("${mlxModel}")
prompt = tokenizer.apply_chat_template(
    [{"role": "user", "content": "${PROMPT}"}],
    tokenize=False, add_generation_prompt=True
)

# Warmup
generate(model, tokenizer, prompt="Hi", max_tokens=5, verbose=False)

# Benchmark
t0 = time.time()
tokens_list = []
def token_cb(token):
    tokens_list.append((time.time(), token))

result = generate(model, tokenizer, prompt=prompt, max_tokens=${MAX_TOKENS}, verbose=False, temp=0.0)
t1 = time.time()

total_ms = (t1 - t0) * 1000
output_tokens = len(tokenizer.encode(result))
tok_per_sec = output_tokens / (t1 - t0) if (t1 - t0) > 0 else 0

print(json.dumps({
    "output_tokens": output_tokens,
    "total_ms": round(total_ms),
    "tok_per_sec": round(tok_per_sec, 1),
    "output": result[:100],
}))
`;

  const start = Date.now();
  try {
    const resp = execFileSync(MLX_PYTHON, ['-c', script], {
      encoding: 'utf8',
      timeout: 300000,
      env: { ...process.env, TOKENIZERS_PARALLELISM: 'false' },
    });
    const elapsed = Date.now() - start;
    // Find the JSON line in output
    const lines = resp.trim().split('\n');
    const jsonLine = lines.find(l => l.startsWith('{'));
    if (!jsonLine) return { engine: 'MLX', model: mlxModel, error: 'no JSON output' };
    const data = JSON.parse(jsonLine);
    return {
      engine: 'MLX',
      model: mlxModel.split('/').pop(),
      outputTokens: data.output_tokens,
      totalMs: data.total_ms,
      tokPerSec: data.tok_per_sec,
      downloadMs: elapsed - data.total_ms, // time spent loading model
      output: data.output,
    };
  } catch (err) {
    return { engine: 'MLX', model: mlxModel, error: err.message.slice(0, 120) };
  }
}

async function main() {
  console.log('=== Local LLM Benchmark ===');
  console.log(`Prompt: "${PROMPT}"`);
  console.log(`Max tokens: ${MAX_TOKENS}\n`);

  // Get Ollama models
  let ollamaModels;
  try {
    const list = execFileSync('curl', ['-s', 'http://localhost:11434/api/tags'], { encoding: 'utf8' });
    ollamaModels = JSON.parse(list).models.map(m => m.name);
  } catch {
    console.log('Ollama not running. Skipping Ollama benchmarks.');
    ollamaModels = [];
  }

  const results = [];

  // Benchmark each Ollama model
  for (const model of ollamaModels) {
    process.stdout.write(`Benchmarking Ollama/${model}...`);
    const r = await benchmarkOllama(model);
    results.push(r);
    if (r.error) {
      console.log(` ERROR: ${r.error}`);
    } else {
      console.log(` ${r.tokPerSec} tok/s (${r.outputTokens} tokens in ${r.totalMs}ms)`);
    }
  }

  // Benchmark MLX equivalents
  for (const [ollamaName, mlxModel] of Object.entries(MLX_MODEL_MAP)) {
    if (!mlxModel) continue;
    process.stdout.write(`Benchmarking MLX/${mlxModel.split('/').pop()}...`);
    const r = benchmarkMLX(ollamaName, mlxModel);
    results.push(r);
    if (r.error) {
      console.log(` ERROR: ${r.error}`);
    } else {
      console.log(` ${r.tokPerSec} tok/s (${r.outputTokens} tokens in ${r.totalMs}ms)`);
    }
  }

  // Summary table
  console.log('\n=== Results ===\n');
  console.log('| Engine | Model | Tokens | tok/s | Total ms |');
  console.log('|--------|-------|--------|-------|----------|');
  for (const r of results) {
    if (r.error) {
      console.log(`| ${r.engine} | ${r.model} | - | ERROR | ${r.error} |`);
    } else {
      console.log(`| ${r.engine} | ${r.model} | ${r.outputTokens} | ${r.tokPerSec} | ${r.totalMs} |`);
    }
  }

  // Head-to-head comparison
  console.log('\n=== Head-to-Head (Ollama vs MLX) ===\n');
  for (const [ollamaName, mlxModel] of Object.entries(MLX_MODEL_MAP)) {
    if (!mlxModel) continue;
    const ollamaResult = results.find(r => r.engine === 'Ollama' && r.model === ollamaName);
    const mlxResult = results.find(r => r.engine === 'MLX' && r.model === mlxModel.split('/').pop());
    if (!ollamaResult || !mlxResult || ollamaResult.error || mlxResult.error) continue;
    const ollamaTps = parseFloat(ollamaResult.tokPerSec);
    const mlxTps = parseFloat(mlxResult.tokPerSec);
    const winner = mlxTps > ollamaTps ? 'MLX' : 'Ollama';
    const diff = Math.abs(mlxTps - ollamaTps) / Math.min(mlxTps, ollamaTps) * 100;
    console.log(`${ollamaName}:`);
    console.log(`  Ollama: ${ollamaResult.tokPerSec} tok/s | MLX: ${mlxResult.tokPerSec} tok/s | Winner: ${winner} (+${diff.toFixed(0)}%)`);
  }
}

main().catch(console.error);
