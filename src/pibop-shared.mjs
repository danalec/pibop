// Shared cross-platform configuration, discovery, and telemetry helpers for PiBop.
// Zero external dependencies — Node.js built-ins only.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const VERSION = '1.0.0';
export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 8787;
export const DEFAULT_MCP_PORT = 8788;
export const DEFAULT_MODEL = 'deepseek-v4.1-flash';

export const MODELS = [
  {
    id: 'mistral-5-flash',
    name: 'Mistral 5 Flash (Vibe)',
    reasoning: true,
    contextWindow: 1048576,
    maxTokens: 64000,
    input: ['text', 'image'],
    thinkingLevelMap: {
      off: 'low',
      minimal: 'low',
      low: 'low',
      medium: 'high',
      high: 'high',
      xhigh: 'max',
      max: 'max',
    },
  },
  {
    id: 'mistral-5',
    name: 'Mistral 5 (Vibe)',
    reasoning: true,
    contextWindow: 1048576,
    maxTokens: 64000,
    input: ['text', 'image'],
    thinkingLevelMap: {
      off: 'low',
      minimal: 'low',
      low: 'low',
      medium: 'high',
      high: 'high',
      xhigh: 'max',
      max: 'max',
    },
  },
  {
    id: 'mistral-large-4',
    name: 'Mistral Large 4 (Vibe)',
    reasoning: true,
    contextWindow: 1048576,
    maxTokens: 64000,
    input: ['text', 'image'],
    thinkingLevelMap: {
      off: 'none',
      minimal: 'low',
      low: 'low',
      medium: 'medium',
      high: 'high',
      xhigh: 'high',
      max: 'high',
    },
  },
  {
    id: 'deepseek-v4.1-flash',
    name: 'DeepSeek V4.1 Flash (Vibe)',
    reasoning: true,
    contextWindow: 1048576,
    maxTokens: 64000,
    input: ['text'],
    thinkingLevelMap: {
      off: 'none',
      minimal: 'low',
      low: 'low',
      medium: 'low',
      high: 'high',
      xhigh: 'xhigh',
      max: 'max',
    },
  },
  {
    id: 'mistral-medium-3.5',
    name: 'Mistral Medium 3.5 (Vibe)',
    reasoning: true,
    contextWindow: 262144,
    maxTokens: 64000,
    input: ['text', 'image'],
    thinkingLevelMap: {
      off: 'none',
      minimal: 'high',
      low: 'high',
      medium: 'high',
      high: 'high',
      xhigh: 'high',
      max: 'high',
    },
  },
  {
    id: 'zai-glm-5-3',
    name: 'GLM 5.3 (Vibe)',
    reasoning: true,
    contextWindow: 1048576,
    maxTokens: 64000,
    input: ['text'],
    thinkingLevelMap: {
      off: 'low',
      minimal: 'low',
      low: 'low',
      medium: 'high',
      high: 'high',
      xhigh: 'max',
      max: 'max',
    },
  },
  {
    id: 'zai-glm-5-3-flash',
    name: 'GLM 5.3 Flash (Vibe)',
    reasoning: true,
    contextWindow: 1048576,
    maxTokens: 64000,
    input: ['text', 'image'],
    thinkingLevelMap: {
      off: 'low',
      minimal: 'low',
      low: 'low',
      medium: 'high',
      high: 'high',
      xhigh: 'max',
      max: 'max',
    },
  },
];

// Thinking levels each ACP model accepts in Mistral Vibe's catalog.
export const MODEL_THINKING = {
  'mistral-5-flash': ['low', 'high', 'max'],
  'mistral-5': ['low', 'high', 'max'],
  'deepseek-v4.1-flash': ['none', 'low', 'high', 'xhigh', 'max'],
  'mistral-large-4': ['low', 'medium', 'high'],
  'mistral-medium-3.5': ['none', 'high'],
  'zai-glm-5-3': ['low', 'high', 'max'],
  'zai-glm-5-3-flash': ['low', 'high', 'max'],
};

export function normalizeThinking(model, raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const value = String(raw).toLowerCase();
  const allowed = MODEL_THINKING[model] || ['low', 'high', 'max'];
  if (allowed.includes(value)) return value;
  const lowestEnabled = allowed.find((level) => level !== 'none') || allowed[0];
  if (value === 'off' || value === 'none') {
    return allowed.includes('none') ? 'none' : lowestEnabled;
  }
  if (value === 'minimal' || value === 'low') {
    return lowestEnabled;
  }
  if (value === 'medium') {
    if (allowed.includes('low')) return 'low';
    if (allowed.includes('high')) return 'high';
    return lowestEnabled;
  }
  if (value === 'xhigh' || value === 'max') {
    if (allowed.includes('max')) return 'max';
    if (allowed.includes('high')) return 'high';
    return allowed[allowed.length - 1];
  }
  return lowestEnabled;
}

function isExecutableFile(candidate) {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findExecutableOnPath(baseName, env = process.env) {
  const pathVal = env.PATH || env.Path || '';
  const dirs = pathVal.split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32'
    ? (env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : [''];

  for (const dir of dirs) {
    for (const ext of exts) {
      const names = ext && !baseName.toLowerCase().endsWith(ext.toLowerCase())
        ? [baseName + ext, baseName + ext.toLowerCase()]
        : [baseName];
      for (const name of names) {
        const full = path.join(dir, name);
        if (isExecutableFile(full)) return full;
      }
    }
  }
  return null;
}

export function resolveAcpExe(env = process.env) {
  if (env.VIBE_ACP_EXE && env.VIBE_ACP_EXE.trim()) {
    return env.VIBE_ACP_EXE.trim();
  }

  const fromPath = findExecutableOnPath('vibe-acp', env);
  if (fromPath) return fromPath;

  const home = os.homedir();
  const candidates = process.platform === 'win32'
    ? [
        env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'vibe-acp.exe'),
        path.join(home, 'AppData', 'Local', 'Microsoft', 'WinGet', 'Links', 'vibe-acp.exe'),
        path.join(home, 'scoop', 'shims', 'vibe-acp.exe'),
        path.join(home, '.local', 'bin', 'vibe-acp.exe'),
        env.APPDATA && path.join(env.APPDATA, 'npm', 'vibe-acp.cmd'),
        path.join(home, '.cargo', 'bin', 'vibe-acp.exe'),
      ]
    : [
        path.join(home, '.local', 'bin', 'vibe-acp'),
        '/opt/homebrew/bin/vibe-acp',
        '/usr/local/bin/vibe-acp',
        path.join(home, '.cargo', 'bin', 'vibe-acp'),
      ];

  for (const candidate of candidates) {
    if (candidate && isExecutableFile(candidate)) return candidate;
  }

  return process.platform === 'win32' ? 'vibe-acp.exe' : 'vibe-acp';
}

export function spawnAcp(acpExe, options = {}) {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(acpExe)) {
    const comspec = process.env.ComSpec || 'cmd.exe';
    return spawn(comspec, ['/d', '/s', '/c', acpExe], options);
  }
  return spawn(acpExe, [], options);
}

export function resolvePiAgentDir(env = process.env) {
  const override = env.PI_CODING_AGENT_DIR || env.PI_AGENT_DIR;
  if (override && override.trim()) return path.resolve(override.trim());
  return path.join(os.homedir(), '.pi', 'agent');
}

export function defaultUsageLog(env = process.env) {
  if (env.VIBE_BRIDGE_USAGE_LOG && env.VIBE_BRIDGE_USAGE_LOG.trim()) {
    return env.VIBE_BRIDGE_USAGE_LOG.trim();
  }
  return path.join(os.homedir(), '.vibe', 'bridge-usage.jsonl');
}

export function recordUsage({ usageLog, sessionId, prompt, usage = {}, surface, log }) {
  try {
    const dir = path.dirname(usageLog);
    if (dir && dir !== '.') fs.mkdirSync(dir, { recursive: true });
    const row = {
      at: new Date().toISOString(),
      source: 'vibe',
      pool: 'chat.mistral.ai',
      surface,
      sessionId,
      prompt: String(prompt || '').slice(0, 200),
      inputTokens: usage.inputTokens ?? 0,
      outputTokens: usage.outputTokens ?? 0,
      totalTokens: usage.totalTokens ?? 0,
      cachedReadTokens: usage.cachedReadTokens ?? 0,
    };
    fs.appendFileSync(usageLog, JSON.stringify(row) + '\n', 'utf8');
  } catch (e) {
    if (log) log('usage log failed:', e.message);
  }
}

export function buildMcpServerEntry({ nodePath, mcpBridgePath, vibeAcpPath, cwd, usageLog }) {
  const env = {};
  if (vibeAcpPath) env.VIBE_ACP_EXE = vibeAcpPath;
  if (cwd) env.VIBE_BRIDGE_CWD = cwd;
  if (usageLog) env.VIBE_BRIDGE_USAGE_LOG = usageLog;

  return {
    type: 'stdio',
    command: nodePath || process.execPath,
    args: [mcpBridgePath],
    env,
    timeout: 600,
    enabled: true,
    exposure: 'direct',
    description:
      'PiBop — Cowboy Bebop-style MCP to ACP bridge for Mistral Vibe. See you, space piboy. Delegate work with pibop_new/pibop_prompt/pibop_fork.',
  };
}

export function buildMcpHttpServerEntry({ url, token, exposure = 'direct' } = {}) {
  return {
    type: 'http',
    url,
    ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
    timeout: 600,
    enabled: true,
    exposure,
    description:
      'PiBop — Cowboy Bebop-style MCP to ACP bridge for Mistral Vibe (streamable HTTP). See you, space piboy. Delegate work with pibop_new/pibop_prompt/pibop_fork.',
  };
}

export function buildModelProviderEntry({ host = DEFAULT_HOST, port = DEFAULT_PORT } = {}) {
  return {
    name: 'Mistral Vibe (ACP)',
    baseUrl: `http://${host}:${port}/v1`,
    api: 'openai-completions',
    apiKey: 'local-vibe-bridge',
    models: MODELS,
  };
}

export function buildEnabledModels() {
  return MODELS.map((m) => `vibe/${m.id}`);
}
