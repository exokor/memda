'use strict';
const S = require('../state');
const shutdownMlx = require('../parts/01-shutdown-mlx');
const normalizeTool = require('../parts/02-normalize-tool');
const path = require('path');
const os = require('os');
const GEMMA_E4B_QAT_REPO = 'mlx-community/gemma-4-E4B-it-qat-4bit';
const GEMMA_E4B_TOOLUSE_MODEL_ID = 'gemma4-e4b-it-qat-tooluse-v1';
const GEMMA_E4B_TOOLUSE_V2_MODEL_ID = 'gemma4-e4b-it-qat-tooluse-v2';
const GEMMA_E4B_TOOLUSE_V3_MODEL_ID = 'gemma4-e4b-it-qat-tooluse-v3';
const GEMMA_E4B_TOOLUSE_V4_MODEL_ID = 'gemma4-e4b-it-qat-tooluse-v4';
const GEMMA_E4B_TOOLUSE_V5_MODEL_ID = 'gemma4-e4b-it-qat-tooluse-v5';
const GEMMA_E4B_TOOLUSE_V6_MODEL_ID = 'gemma4-e4b-it-qat-tooluse-v6';



{ const __split_t = require('child_process'); S.execFile = __split_t.execFile; }



{ const __split_t = require('../../mlx-worker'); S.workerKey = __split_t.workerKey; S.sharedPool = __split_t.sharedPool; }
{ const __split_t = require('../../message-guard'); S.guardProviderFactory = __split_t.guardProviderFactory; }

S.MLX_VENV = path.join(os.homedir(), '.mlx-env');
S.MLX_PYTHON = path.join(S.MLX_VENV, 'bin', 'python3');
S.MEMDA_LOCAL_MODEL_ROOT = path.join(os.homedir(), '.memda', 'models');


S.GEMMA_E4B_TOOLUSE_MODEL_DIR = path.join(S.MEMDA_LOCAL_MODEL_ROOT, GEMMA_E4B_TOOLUSE_MODEL_ID);
S.GEMMA_E4B_TOOLUSE_ADAPTER_PATH = path.join(S.GEMMA_E4B_TOOLUSE_MODEL_DIR, 'adapter');
S.GEMMA_E4B_TOOLUSE_METADATA_PATH = path.join(S.GEMMA_E4B_TOOLUSE_MODEL_DIR, 'candidate.json');

S.GEMMA_E4B_TOOLUSE_V2_MODEL_DIR = path.join(S.MEMDA_LOCAL_MODEL_ROOT, GEMMA_E4B_TOOLUSE_V2_MODEL_ID);
S.GEMMA_E4B_TOOLUSE_V2_ADAPTER_PATH = path.join(S.GEMMA_E4B_TOOLUSE_V2_MODEL_DIR, 'adapter');
S.GEMMA_E4B_TOOLUSE_V2_METADATA_PATH = path.join(S.GEMMA_E4B_TOOLUSE_V2_MODEL_DIR, 'candidate.json');

S.GEMMA_E4B_TOOLUSE_V3_MODEL_DIR = path.join(S.MEMDA_LOCAL_MODEL_ROOT, GEMMA_E4B_TOOLUSE_V3_MODEL_ID);
S.GEMMA_E4B_TOOLUSE_V3_ADAPTER_PATH = path.join(S.GEMMA_E4B_TOOLUSE_V3_MODEL_DIR, 'adapter');
S.GEMMA_E4B_TOOLUSE_V3_METADATA_PATH = path.join(S.GEMMA_E4B_TOOLUSE_V3_MODEL_DIR, 'candidate.json');

S.GEMMA_E4B_TOOLUSE_V4_MODEL_DIR = path.join(S.MEMDA_LOCAL_MODEL_ROOT, GEMMA_E4B_TOOLUSE_V4_MODEL_ID);
S.GEMMA_E4B_TOOLUSE_V4_ADAPTER_PATH = path.join(S.GEMMA_E4B_TOOLUSE_V4_MODEL_DIR, 'adapter');
S.GEMMA_E4B_TOOLUSE_V4_METADATA_PATH = path.join(S.GEMMA_E4B_TOOLUSE_V4_MODEL_DIR, 'candidate.json');

S.GEMMA_E4B_TOOLUSE_V5_MODEL_DIR = path.join(S.MEMDA_LOCAL_MODEL_ROOT, GEMMA_E4B_TOOLUSE_V5_MODEL_ID);
S.GEMMA_E4B_TOOLUSE_V5_ADAPTER_PATH = path.join(S.GEMMA_E4B_TOOLUSE_V5_MODEL_DIR, 'adapter');
S.GEMMA_E4B_TOOLUSE_V5_METADATA_PATH = path.join(S.GEMMA_E4B_TOOLUSE_V5_MODEL_DIR, 'candidate.json');

S.GEMMA_E4B_TOOLUSE_V6_MODEL_DIR = path.join(S.MEMDA_LOCAL_MODEL_ROOT, GEMMA_E4B_TOOLUSE_V6_MODEL_ID);
S.GEMMA_E4B_TOOLUSE_V6_ADAPTER_PATH = path.join(S.GEMMA_E4B_TOOLUSE_V6_MODEL_DIR, 'adapter');
S.GEMMA_E4B_TOOLUSE_V6_METADATA_PATH = path.join(S.GEMMA_E4B_TOOLUSE_V6_MODEL_DIR, 'candidate.json');
S.MLX_AVAILABILITY_TTL_MS = shutdownMlx.parsePositiveInt(process.env.MEMDA_MLX_AVAILABILITY_TTL_MS, 5 * 60_000);
S._availabilityCache = null;
S._availabilityInFlight = null;

// Map of known model aliases to HuggingFace MLX repos
S.MLX_MODEL_REGISTRY = {
  'llama3.1:8b':    'mlx-community/Meta-Llama-3.1-8B-Instruct-4bit',
  'llama3.1:8b-instruct-q4_K_M': 'mlx-community/Meta-Llama-3.1-8B-Instruct-4bit',
  'qwen2.5:7b':     'mlx-community/Qwen2.5-7B-Instruct-4bit',
  'qwen2.5:7b-instruct-q4_K_M': 'mlx-community/Qwen2.5-7B-Instruct-4bit',
  'phi4':            'mlx-community/phi-4-4bit',
  'phi4:latest':     'mlx-community/phi-4-4bit',
  'gemma3:4b':       'mlx-community/gemma-3-4b-it-4bit',
  'gemma4:e4b':       GEMMA_E4B_QAT_REPO,
  'gemma4:e4b-it-qat': GEMMA_E4B_QAT_REPO,
  'gemma4:e4b-it-qat-tooluse-v1': {
    repo: GEMMA_E4B_QAT_REPO,
    adapterPath: S.GEMMA_E4B_TOOLUSE_ADAPTER_PATH,
    metadataPath: S.GEMMA_E4B_TOOLUSE_METADATA_PATH,
  },
  'gemma4:e4b-it-qat-tooluse-v2': {
    repo: GEMMA_E4B_QAT_REPO,
    adapterPath: S.GEMMA_E4B_TOOLUSE_V2_ADAPTER_PATH,
    metadataPath: S.GEMMA_E4B_TOOLUSE_V2_METADATA_PATH,
  },
  'gemma4:e4b-it-qat-tooluse-v3': {
    repo: GEMMA_E4B_QAT_REPO,
    adapterPath: S.GEMMA_E4B_TOOLUSE_V3_ADAPTER_PATH,
    metadataPath: S.GEMMA_E4B_TOOLUSE_V3_METADATA_PATH,
  },
  'gemma4:e4b-it-qat-tooluse-v4': {
    repo: GEMMA_E4B_QAT_REPO,
    adapterPath: S.GEMMA_E4B_TOOLUSE_V4_ADAPTER_PATH,
    metadataPath: S.GEMMA_E4B_TOOLUSE_V4_METADATA_PATH,
  },
  'gemma4:e4b-it-qat-tooluse-v5': {
    repo: GEMMA_E4B_QAT_REPO,
    adapterPath: S.GEMMA_E4B_TOOLUSE_V5_ADAPTER_PATH,
    metadataPath: S.GEMMA_E4B_TOOLUSE_V5_METADATA_PATH,
  },
  'gemma4:e4b-it-qat-tooluse-v6': {
    repo: GEMMA_E4B_QAT_REPO,
    adapterPath: S.GEMMA_E4B_TOOLUSE_V6_ADAPTER_PATH,
    metadataPath: S.GEMMA_E4B_TOOLUSE_V6_METADATA_PATH,
  },
  'llama3.2:3b':     'mlx-community/Llama-3.2-3B-Instruct-4bit',
  'mistral:7b':      'mlx-community/Mistral-7B-Instruct-v0.3-4bit',
};

S.__module.exports = {
  createMLXProvider: S.guardProviderFactory(normalizeTool.createMLXProvider),
  _resetMlxAvailabilityCacheForTests() {
    S._availabilityCache = null;
    S._availabilityInFlight = null;
  },
  resolveModel: normalizeTool.resolveModel,
  resolveModelSpec: normalizeTool.resolveModelSpec,
  resolveMlxPython: normalizeTool.resolveMlxPython,
  resolveInferenceTimeoutMs: shutdownMlx.resolveInferenceTimeoutMs,
  resolveUsePersistentWorker: shutdownMlx.resolveUsePersistentWorker,
  shutdownMlxWorkers: shutdownMlx.shutdownMlxWorkers,
  buildInferenceExecOptions: shutdownMlx.buildInferenceExecOptions,
  normalizeToolCallFormat: normalizeTool.normalizeToolCallFormat,
  normalizeToolSpec: normalizeTool.normalizeToolSpec,
  buildToolContext: normalizeTool.buildToolContext,
  toolCallInput: normalizeTool.toolCallInput,
  renderToolCallJsonBlock: normalizeTool.renderToolCallJsonBlock,
  renderMlxProviderMessages: normalizeTool.renderMlxProviderMessages,
  prepareMessagesForMlxProvider: normalizeTool.prepareMessagesForMlxProvider,
  compactDuplicateToolResults: normalizeTool.compactDuplicateToolResults,
  duplicateToolResultSignature: normalizeTool.duplicateToolResultSignature,
  extractJsonObject: normalizeTool.extractJsonObject,
  parseToolCallText: normalizeTool.parseToolCallText,
  MLX_MODEL_REGISTRY: S.MLX_MODEL_REGISTRY,
  MLX_PYTHON: S.MLX_PYTHON,
  MLX_VENV: S.MLX_VENV,
  GEMMA_E4B_TOOLUSE_ADAPTER_PATH: S.GEMMA_E4B_TOOLUSE_ADAPTER_PATH,
  GEMMA_E4B_TOOLUSE_METADATA_PATH: S.GEMMA_E4B_TOOLUSE_METADATA_PATH,
  GEMMA_E4B_TOOLUSE_V2_ADAPTER_PATH: S.GEMMA_E4B_TOOLUSE_V2_ADAPTER_PATH,
  GEMMA_E4B_TOOLUSE_V2_METADATA_PATH: S.GEMMA_E4B_TOOLUSE_V2_METADATA_PATH,
  GEMMA_E4B_TOOLUSE_V3_ADAPTER_PATH: S.GEMMA_E4B_TOOLUSE_V3_ADAPTER_PATH,
  GEMMA_E4B_TOOLUSE_V3_METADATA_PATH: S.GEMMA_E4B_TOOLUSE_V3_METADATA_PATH,
  GEMMA_E4B_TOOLUSE_V4_ADAPTER_PATH: S.GEMMA_E4B_TOOLUSE_V4_ADAPTER_PATH,
  GEMMA_E4B_TOOLUSE_V4_METADATA_PATH: S.GEMMA_E4B_TOOLUSE_V4_METADATA_PATH,
  GEMMA_E4B_TOOLUSE_V5_ADAPTER_PATH: S.GEMMA_E4B_TOOLUSE_V5_ADAPTER_PATH,
  GEMMA_E4B_TOOLUSE_V5_METADATA_PATH: S.GEMMA_E4B_TOOLUSE_V5_METADATA_PATH,
  GEMMA_E4B_TOOLUSE_V6_ADAPTER_PATH: S.GEMMA_E4B_TOOLUSE_V6_ADAPTER_PATH,
  GEMMA_E4B_TOOLUSE_V6_METADATA_PATH: S.GEMMA_E4B_TOOLUSE_V6_METADATA_PATH,
};