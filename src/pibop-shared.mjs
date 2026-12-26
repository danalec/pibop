// Shared cross-platform configuration, discovery, and telemetry helpers for PiBop.
// Zero external dependencies — Node.js built-ins only.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resolveMistralKey } from './pibop-secrets.mjs';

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

// Values vibe-acp accepts for each PiBop model id, best first. Vibe only knows the server
// ids (`mistral-5-0-flash`, `deepseek-v4-1-flash-1017`, ...); the friendlier names come from
// Vibe's own aliases or from a hand-written `[[models]]` alias in ~/.vibe/config.toml, so a
// personalised Vibe home and a fresh one (Docker) both resolve.
export const VIBE_MODEL_IDS = {
  'mistral-5-flash': ['mistral-5-flash', 'mistral-5-0-flash'],
  'mistral-large-4': ['mistral-large-4', 'mistral-large-4-0'],
  'deepseek-v4.1-flash': ['deepseek-v4.1-flash', 'deepseek-v4-1-flash-1017'],
  'mistral-medium-3.5': ['mistral-medium-3.5', 'mistral-medium-latest'],
  'zai-glm-5-3': ['zai-glm-5-3'],
  'zai-glm-5-3-flash': ['zai-glm-5-3-flash'],
};

// Other names a caller may use for a PiBop model.
export const MODEL_ALIASES = {
  'mistral-5': 'mistral-5-flash',
};

// Thinking levels the API accepts for each model. Vibe reports the "no reasoning" level as
// `off`; `none` is accepted as a synonym. DeepSeek also takes xhigh, which Vibe's catalog
// leaves out but Mistral's API and hand-written aliases offer.
export const MODEL_THINKING = {
  'mistral-5-flash': ['low', 'high', 'max'],
  'deepseek-v4.1-flash': ['off', 'low', 'high', 'xhigh', 'max'],
  'mistral-large-4': ['low', 'medium', 'high'],
  'mistral-medium-3.5': ['off', 'high'],
  'zai-glm-5-3': ['low', 'high', 'max'],
  'zai-glm-5-3-flash': ['low', 'high', 'max'],
};

const THINKING_ORDER = ['off', 'none', 'low', 'medium', 'high', 'xhigh', 'max'];

export function normalizeModelId(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/^vibe\//i, '');
}

// Every value vibe-acp may accept for a requested model, best first: the name as given,
// then its alias, then the Vibe ids behind it.
export function modelCandidates(raw) {
  const requested = normalizeModelId(raw);
  const fold = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const alias = MODEL_ALIASES[requested.toLowerCase()] || '';
  // Punctuation-insensitive, so deepseek-v4.1-flash ~ deepseek_v4_1_flash.
  const catalogId = Object.keys(VIBE_MODEL_IDS).find(
    (id) =>
      fold(id) === fold(requested) ||
      fold(id) === fold(alias) ||
      VIBE_MODEL_IDS[id].some((vibeId) => fold(vibeId) === fold(requested)),
  );
  return [...new Set([requested, alias, ...(VIBE_MODEL_IDS[catalogId] || [])].filter(Boolean))];
}

// The catalog model a name stands for: itself, an alias of it (mistral-5), or a Vibe id
// behind it; null when it matches nothing PiBop can run.
export function catalogModelId(raw) {
  const names = modelCandidates(raw);
  return (
    Object.keys(VIBE_MODEL_IDS).find(
      (candidate) => names.includes(candidate) || VIBE_MODEL_IDS[candidate].some((vibeId) => names.includes(vibeId)),
    ) || null
  );
}

function sameModel(a, b) {
  return Boolean(a && b) && (a === b || modelCandidates(a).includes(b) || modelCandidates(b).includes(a));
}

function staticThinkingLevels(model) {
  const id = normalizeModelId(model);
  if (MODEL_THINKING[id]) return MODEL_THINKING[id];
  // A Vibe id, or an alias of a catalog model.
  const pibopId = catalogModelId(id);
  return pibopId ? MODEL_THINKING[pibopId] : [];
}

// `allowed` are the levels vibe-acp currently offers for the model; the static catalog is
// the fallback. A level the model does not have becomes the nearest one it does have:
// vibe-acp stores any value and the API only rejects it at prompt time.
export function normalizeThinking(model, raw, allowed) {
  if (raw === undefined || raw === null || raw === '') return null;
  const value = String(raw).trim().toLowerCase();
  const levels = (allowed && allowed.length ? allowed : staticThinkingLevels(model))
    .map((level) => String(level).trim().toLowerCase())
    .filter((level) => THINKING_ORDER.includes(level));
  if (!levels.length) return value;
  const has = (level) => levels.includes(level);
  const isOff = (level) => level === 'off' || level === 'none';
  const lowest = () => levels.find((level) => !isOff(level)) || levels[0];
  const rank = (level) => THINKING_ORDER.indexOf(level);
  const nearest = (level) =>
    levels.reduce((best, cur) => (Math.abs(rank(cur) - rank(level)) < Math.abs(rank(best) - rank(level)) ? cur : best));

  if (has(value)) return value;
  if (isOff(value)) return levels.find(isOff) || lowest();
  if (value === 'minimal' || value === 'low') return has('low') ? 'low' : lowest();
  if (value === 'medium') {
    if (has('medium')) return 'medium';
    if (has('low')) return 'low';
    return has('high') ? 'high' : lowest();
  }
  if (value === 'xhigh' || value === 'max') {
    if (has('max')) return 'max';
    if (has('xhigh')) return 'xhigh';
    return has('high') ? 'high' : levels[levels.length - 1];
  }
  return nearest(value);
}

// ---------------------------------------------------------------- ACP session config

function configOption(result, id) {
  return (result?.configOptions || []).find((o) => o.id === id);
}

// Mode / model / thinking as vibe-acp last reported them.
export function configSummary(result) {
  const pick = (id) => configOption(result, id)?.currentValue;
  return { mode: result?.modes?.currentModeId || pick('mode'), model: pick('model'), thinking: pick('thinking') };
}

// Models vibe-acp lets this Vibe home select right now.
export function selectableModels(configResult) {
  return (configOption(configResult, 'model')?.options || []).map((o) => o.value).filter(Boolean);
}

// Thinking levels for the model active in `configResult`.
export function thinkingLevelsFor(configResult, model) {
  const fromOption = (configOption(configResult, 'thinking')?.options || [])
    .map((o) => o.value)
    .filter(Boolean);
  if (fromOption.length) return fromOption;
  const entry = (configOption(configResult, 'model')?.options || []).find((o) => sameModel(o.value, model));
  return entry?._meta?.thinking_levels || null;
}

const UNKNOWN_MODEL = /unknown model/i;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// "Unknown model: x. Available: a, b" is vibe-acp's whole catalog, allowed or not.
function catalogFromError(message) {
  const match = /\bAvailable:\s*(.+)$/.exec(message);
  return match
    ? match[1]
        .replace(/""\s*$/, '')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean)
    : [];
}

async function setSessionModel(acpRequest, sessionId, requested, configResult) {
  const candidates = modelCandidates(requested);
  // A fresh Vibe home loads its model catalog in the background: only wait for one we know.
  const inCatalog = (value) =>
    Object.keys(VIBE_MODEL_IDS).some(
      (id) => id === value || VIBE_MODEL_IDS[id].includes(value) || MODEL_ALIASES[value] === id,
    );
  const attempts = candidates.some(inCatalog) ? 3 : 1;
  let lastConfig = configResult;
  let catalog = [];
  const rejected = [];
  const sideStepped = [];

  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt) await sleep(1000);
    rejected.length = 0;
    for (const value of candidates) {
      let result;
      try {
        result = await acpRequest('session/set_config_option', { sessionId, configId: 'model', value }, 30000);
      } catch (err) {
        if (!UNKNOWN_MODEL.test(err.message)) throw err;
        rejected.push(value);
        catalog = catalogFromError(err.message);
        continue;
      }
      if (result.configOptions) lastConfig = result;
      const active = configOption(result, 'model')?.currentValue;
      // An older agent may not report the active model: take the accepted value as is.
      if (active === undefined || sameModel(active, value)) return { model: active ?? value, lastConfig };
      // Accepted, but Vibe kept another model: this one is excluded by its allowed_models.
      sideStepped.push(`${value} (Vibe kept ${active})`);
    }
    if (sideStepped.length) break;
  }

  const selectable = selectableModels(lastConfig);
  const list = selectable.length ? selectable : catalog;
  throw new Error(
    `vibe-acp could not activate model '${normalizeModelId(requested)}': ` +
      [...rejected.map((value) => `${value} (unknown)`), ...sideStepped].join(', ') +
      (sideStepped.length
        ? '. Vibe only runs models listed in allowed_models of its config.toml'
        : '') +
      `. Selectable now: ${list.length ? list.join(', ') : 'unknown'}`,
  );
}

// Levels to trust for a model: what vibe-acp reports, narrowed to the ones the API accepts.
// Vibe widens its reported list to whatever level was last set on a model, even while the
// API keeps rejecting that level with a 400.
function effectiveLevels(model, configResult) {
  const known = staticThinkingLevels(model);
  const live = thinkingLevelsFor(configResult, model) || [];
  // Vibe's catalog spells the "no reasoning" level none, its ACP layer off.
  const isOff = (level) => level === 'off' || level === 'none';
  const accepted = (level) =>
    known.includes(level) || (isOff(level) && known.some((candidate) => isOff(candidate)));
  const both = live.map((level) => String(level).toLowerCase()).filter(accepted);
  if (both.length) return both;
  return known.length ? known : live;
}

// Applies model / thinking / mode to a session and reports what Vibe actually activated.
// `configResult` is the latest ACP result carrying configOptions (e.g. from session/new).
export async function applySessionConfig(
  acpRequest,
  sessionId,
  { model, thinking, mode } = {},
  { configResult = null } = {},
) {
  const present = (value) => value !== undefined && value !== null && value !== '';
  const applied = [];
  let lastConfig = configResult;
  const activeModel = () => configOption(lastConfig, 'model')?.currentValue;
  const activeThinking = () => configOption(lastConfig, 'thinking')?.currentValue;
  const setThinking = async (value) => {
    const result = await acpRequest(
      'session/set_config_option',
      { sessionId, configId: 'thinking', value },
      30000,
    );
    if (result.configOptions) lastConfig = result;
  };

  if (present(model)) {
    const switched = await setSessionModel(acpRequest, sessionId, model, lastConfig);
    lastConfig = switched.lastConfig;
    applied.push(`model=${normalizeModelId(model)}`);
  }

  if (present(thinking)) {
    const raw = String(thinking).trim().toLowerCase();
    let levels = effectiveLevels(model || activeModel(), lastConfig);
    let probed = false;
    if (!levels.length) {
      // No config at hand (thinking-only switch on a session this process never saw).
      // Setting the raw value makes vibe-acp report the model's levels; corrected below.
      probed = true;
      await setThinking(raw);
      levels = effectiveLevels(activeModel(), lastConfig);
    }
    const value = normalizeThinking(model || activeModel(), raw, levels);
    if (!probed || value !== raw) await setThinking(value);
    applied.push(`thinking=${value}` + (raw === value ? '' : ` (requested ${thinking})`));
  } else {
    // With no level asked for, Vibe applies the one last stored for the model, valid or not.
    const stored = activeThinking();
    const levels = effectiveLevels(model || activeModel(), lastConfig);
    if (stored && levels.length && !levels.includes(String(stored).toLowerCase())) {
      const value = normalizeThinking(activeModel(), stored, levels);
      await setThinking(value);
      applied.push(`thinking=${value} (stored ${stored})`);
    }
  }

  if (present(mode)) {
    const result = await acpRequest(
      'session/set_config_option',
      { sessionId, configId: 'mode', value: String(mode) },
      30000,
    );
    if (result.configOptions) lastConfig = result;
    applied.push(`mode=${mode}`);
  }

  return { applied, configResult: lastConfig };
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
  // The Mistral key can come from the secrets store (~/.vibe/pibop/secrets.json) when
  // MISTRAL_API_KEY is not present in the environment. Read it at spawn time so a key
  // added through the /admin HTTP interface is picked up on the next ACP start.
  const env = { ...process.env, ...(options.env || {}) };
  if (!env.MISTRAL_API_KEY || !env.MISTRAL_API_KEY.trim()) {
    const { key } = resolveMistralKey(env);
    if (key) env.MISTRAL_API_KEY = key;
  }
  const spawnOptions = { ...options, env };
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(acpExe)) {
    const comspec = process.env.ComSpec || 'cmd.exe';
    return spawn(comspec, ['/d', '/s', '/c', acpExe], spawnOptions);
  }
  return spawn(acpExe, [], spawnOptions);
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
  const env = { PIBOP_MCP_HTTP: '0' }; // stays stdio whatever the surrounding environment says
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

// `apiKey` must be the model bridge's client token (resolveClientToken): the bridge
// answers 401 on /v1/* without it.
export function buildModelProviderEntry({ host = DEFAULT_HOST, port = DEFAULT_PORT, apiKey } = {}) {
  return {
    name: 'Mistral Vibe (ACP)',
    baseUrl: `http://${host}:${port}/v1`,
    api: 'openai-completions',
    apiKey,
    models: MODELS,
  };
}

export function buildEnabledModels() {
  return MODELS.map((m) => `vibe/${m.id}`);
}

// A model bridge launched with PIBOP_PID_FILE records itself there, so `pibop stop` and
// `pibop status` find it however it was started: login launcher, service manager or `serve`.
export function writePidFile(file, { host, port } = {}) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({ pid: process.pid, host, port, startedAt: new Date().toISOString() }, null, 2) + '\n',
      'utf8',
    );
  } catch {
    // Never let bookkeeping keep the bridge from serving.
  }
}

export function clearPidFile(file) {
  if (!file) return;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed?.pid === process.pid) fs.unlinkSync(file);
  } catch {}
}
