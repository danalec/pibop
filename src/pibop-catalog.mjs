// Dynamic Mistral Vibe model catalog discovery over ACP.
// The HTTP bridge and the installer share this module so they expose the same IDs.

import readline from 'node:readline';
import {
  DEFAULT_MODEL,
  MODEL_THINKING,
  MODELS,
  VERSION,
  normalizeThinking,
  spawnAcp,
} from './pibop-shared.mjs';

export const CATALOG_TIMEOUT_MS = 15000;
const CATALOG_CLOSE_TIMEOUT_MS = 1000;
const PI_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const OFF_LEVELS = new Set(['off', 'none']);

export function fallbackModelCatalog(fallbackModels = MODELS) {
  return {
    models: fallbackModels,
    defaultModel: fallbackModels.some((model) => model.id === DEFAULT_MODEL)
      ? DEFAULT_MODEL
      : fallbackModels[0]?.id || DEFAULT_MODEL,
    source: 'fallback',
  };
}

function flattenOptions(options) {
  const flattened = [];
  for (const option of Array.isArray(options) ? options : []) {
    if (!option || typeof option !== 'object') continue;
    if (typeof option.value === 'string') {
      flattened.push(option);
    } else if (Array.isArray(option.options)) {
      // ACP also permits select groups: { group, name, options: [...] }.
      flattened.push(...flattenOptions(option.options));
    }
  }
  return flattened;
}

function positiveNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : undefined;
}

function rawThinkingLevels(raw, base) {
  const meta = raw?._meta && typeof raw._meta === 'object' ? raw._meta : {};
  const values = meta.thinking_levels ?? meta.thinkingLevels ?? raw?.thinking_levels ?? raw?.thinkingLevels;
  if (Array.isArray(values)) {
    return [...new Set(values.filter((value) => typeof value === 'string').map((value) => value.toLowerCase()).filter(Boolean))];
  }
  if (base?.thinkingLevelMap) {
    return [...new Set(Object.values(base.thinkingLevelMap).filter((value) => typeof value === 'string'))];
  }
  return MODEL_THINKING[raw?.value] || [];
}

function thinkingLevelMap(modelId, levels, base) {
  if (!levels.length) return base?.thinkingLevelMap;
  return Object.fromEntries(
    PI_THINKING_LEVELS.map((level) => [level, normalizeThinking(modelId, level, levels)]),
  );
}

// Convert ACP's session config options into Pi's model definitions. Unknown
// context/token metadata is deliberately omitted; Pi supplies safe defaults.
export function parseModelCatalog(configOptions, fallbackModels = MODELS) {
  const fallback = fallbackModelCatalog(fallbackModels);
  const modelOption = (Array.isArray(configOptions) ? configOptions : []).find(
    (option) => option?.id === 'model' && Array.isArray(option.options),
  );
  if (!modelOption) return fallback;

  const baseById = new Map(fallbackModels.map((model) => [model.id, model]));
  const models = [];
  const seen = new Set();

  for (const raw of flattenOptions(modelOption.options)) {
    const id = raw.value.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const base = baseById.get(id) || {};
    const meta = raw._meta && typeof raw._meta === 'object' ? raw._meta : {};
    const levels = rawThinkingLevels(raw, base);
    const contextWindow = positiveNumber(meta.contextWindow ?? meta.context_window) ?? base.contextWindow;
    const maxTokens = positiveNumber(meta.maxTokens ?? meta.max_tokens) ?? base.maxTokens;
    const metaInput = Array.isArray(meta.input)
      ? meta.input.filter((value) => value === 'text' || value === 'image')
      : undefined;

    models.push({
      ...base,
      id,
      name: typeof raw.name === 'string' && raw.name.trim() ? raw.name : base.name || id,
      reasoning: levels.length
        ? levels.some((level) => !OFF_LEVELS.has(level))
        : base.reasoning ?? false,
      input: metaInput?.length ? [...new Set(metaInput)] : base.input || ['text'],
      ...(contextWindow ? { contextWindow } : {}),
      ...(maxTokens ? { maxTokens } : {}),
      ...(levels.length || base.thinkingLevelMap
        ? { thinkingLevelMap: thinkingLevelMap(id, levels, base) }
        : {}),
    });
  }

  if (!models.length) return fallback;
  const currentValue = typeof modelOption.currentValue === 'string' ? modelOption.currentValue : '';
  return {
    models,
    defaultModel: seen.has(currentValue) ? currentValue : models[0].id,
    source: 'acp',
  };
}

export function getModelThinkingLevels(modelId, models = MODELS) {
  const model = models.find((candidate) => candidate.id === modelId);
  if (model?.thinkingLevelMap) {
    const levels = [...new Set(Object.values(model.thinkingLevelMap).filter((value) => typeof value === 'string'))];
    if (levels.length) return levels;
  }
  return MODEL_THINKING[modelId] || ['low', 'high', 'max'];
}

// Fetch a catalog in a short-lived ACP process. This keeps catalog probes out
// of the bridge's completion sessions and makes installer discovery independent
// of whether the long-running bridge is already active.
export function fetchModelCatalog({
  acpExe,
  cwd = process.cwd(),
  timeoutMs = CATALOG_TIMEOUT_MS,
  clientInfo = { name: 'pibop-catalog', version: VERSION },
} = {}) {
  if (!acpExe) return Promise.reject(new Error('vibe-acp executable is required for catalog discovery'));

  return new Promise((resolve, reject) => {
    let child;
    let rl;
    let settled = false;
    let timer;
    let closeTimer;
    let catalog;

    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(closeTimer);
      try { rl?.close(); } catch {}
      if (child && child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGTERM'); } catch {}
      }
    };
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(value);
    };
    const send = (id, method, params = {}) => {
      if (!child?.stdin || child.stdin.destroyed) {
        finish(new Error(`vibe-acp stdin is closed during ${method}`));
        return;
      }
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    };

    try {
      child = spawnAcp(acpExe, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        cwd,
      });
    } catch (error) {
      finish(error);
      return;
    }

    child.stderr.resume();
    rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      let message;
      try { message = JSON.parse(line); } catch { return; }

      if (message.id === 1) {
        if (message.error) {
          finish(new Error(message.error.message || 'ACP initialize failed'));
          return;
        }
        send(2, 'session/new', { cwd, mcpServers: [] });
        return;
      }

      if (message.id === 2) {
        if (message.error) {
          finish(new Error(message.error.message || 'ACP session/new failed'));
          return;
        }
        catalog = parseModelCatalog(message.result?.configOptions);
        const sessionId = message.result?.sessionId;
        if (!sessionId) {
          finish(null, catalog);
          return;
        }
        send(3, 'session/close', { sessionId });
        // A catalog is useful even if an older ACP agent does not answer close.
        closeTimer = setTimeout(() => finish(null, catalog), CATALOG_CLOSE_TIMEOUT_MS);
        return;
      }

      if (message.id === 3) finish(null, catalog);
    });

    child.once('error', (error) => finish(error));
    child.once('exit', (code, signal) => {
      if (!settled) finish(new Error(`vibe-acp exited during catalog discovery (${code ?? signal ?? 'unknown'})`));
    });

    timer = setTimeout(() => finish(new Error(`ACP catalog discovery timed out after ${timeoutMs}ms`)), timeoutMs);
    send(1, 'initialize', {
      protocolVersion: 1,
      clientInfo,
      clientCapabilities: {},
    });
  });
}

export async function loadModelCatalog(options = {}) {
  try {
    return await fetchModelCatalog(options);
  } catch (error) {
    return {
      ...fallbackModelCatalog(),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
