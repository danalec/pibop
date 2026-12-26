import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_MODEL,
  MODELS,
  applySessionConfig,
  buildModelProviderEntry,
  configSummary,
  modelCandidates,
  normalizeThinking,
  recordUsage,
  resolveAcpExe,
  selectableModels,
  thinkingLevelsFor,
} from '../src/pibop-shared.mjs';
import {
  bearerMatches,
  clearMistralKey,
  maskSecret,
  readSecrets,
  resolveMistralKey,
  secretsRevision,
  setMistralKey,
} from '../src/pibop-secrets.mjs';
import {
  installPiBop,
  linuxSystemdUnit,
  macLaunchAgentPlist,
  runDoctor,
  serverStatus,
  stopServer,
  uninstallPiBop,
  windowsStartupVbs,
} from '../src/pibop-installer.mjs';
import {
  fetchModelCatalog,
  getModelThinkingLevels,
  loadModelCatalog,
  parseModelCatalog,
} from '../src/pibop-catalog.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'pibop-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function stopChildAndClean(child, dir) {
  if (child && child.exitCode === null) {
    await new Promise((resolve) => {
      const done = () => resolve();
      child.once('close', done);
      try {
        child.kill('SIGTERM');
      } catch {}
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
        resolve();
      }, 1500).unref();
    });
  }
  if (dir) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Ignore transient Windows handle lock on temp dir after child termination.
    }
  }
}

// Mirrors vibe-acp 3.2.x where model selection is concerned: a model outside the catalog is
// rejected, one excluded by allowed_models is "accepted" while the previous model stays
// active, and any thinking level is stored as sent (the API only rejects it at prompt time,
// and Vibe thereafter reports it as one of the model's levels).
// MOCK_VIBE_PROFILE=custom adds hand-written [[models]] aliases like a personalised
// ~/.vibe/config.toml; MOCK_VIBE_ALLOWED=<id,id> restricts what "Vibe" will run;
// MOCK_VIBE_STORED=<id=level,...> pre-loads the level last used on a model.
// When `modelOption` is given, the mock answers session/new with just that ACP model
// option (like the installer's dynamic catalog probe sees); otherwise it simulates a full
// Vibe session with the CATALOG machinery above.
function createMockAcp(dir, modelOption = null) {
  const scriptPath = path.join(dir, 'mock-vibe-acp.mjs');
  const isWin = process.platform === 'win32';
  const binPath = path.join(dir, isWin ? 'mock-vibe-acp.cmd' : 'mock-vibe-acp');

  const script = `#!/usr/bin/env node
import readline from 'node:readline';

let seq = 0;
let initialized = false;
const sessions = new Map();

// Set when the caller wants session/new to answer with this single ACP option.
const modelOption = ${JSON.stringify(modelOption)};

const CATALOG = {
  'mistral-large-4-0': ['low', 'medium', 'high'],
  'mistral-5-0-flash': ['low', 'high', 'max'],
  'mistral-5-0-nano': ['low', 'high', 'max'],
  'zai-glm-5-3': ['low', 'high', 'max'],
  'zai-glm-5-3-flash': ['low', 'high', 'max'],
  'deepseek-v4-1-flash-1017': ['off', 'low', 'high', 'max'],
};
const ALIASES = {
  'mistral-large-4': 'mistral-large-4-0',
  'mistral-5-flash': 'mistral-5-0-flash',
  'mistral-5-nano': 'mistral-5-0-nano',
};
if (process.env.MOCK_VIBE_PROFILE === 'custom') {
  CATALOG['deepseek-v4.1-flash'] = ['low', 'high', 'xhigh', 'max'];
  CATALOG['mistral-medium-3.5'] = ['off', 'high'];
}
const MODES = ['ask', 'accept-edits', 'smart-approve', 'auto-approve'];
const allowedFilter = (process.env.MOCK_VIBE_ALLOWED || '').split(',').filter(Boolean);
const realId = (value) => (Object.hasOwn(CATALOG, value) ? value : ALIASES[value] || null);
const levelsOf = (value) => CATALOG[realId(value) || ''] || [];
// What Mistral's API really accepts: a prompt is checked against this, not against the
// levels Vibe reports.
const API_LEVELS = Object.fromEntries(Object.entries(CATALOG).map(([id, list]) => [id, [...list]]));
// Vibe stores the last level set on each model, re-applies it when that model is selected
// (valid or not), and widens the levels it reports to include it.
const stored = new Map();
for (const pair of (process.env.MOCK_VIBE_STORED || '').split(',').filter(Boolean)) {
  const [id, level] = pair.split('=');
  stored.set(id, level);
  if (CATALOG[id] && !CATALOG[id].includes(level)) CATALOG[id].push(level);
}
const newSession = (cwd) => ({
  cwd,
  model: 'mistral-large-4-0',
  thinking: stored.get('mistral-large-4-0') || 'medium',
  mode: 'accept-edits',
});

function configOptions(sid) {
  const s = sessions.get(sid);
  return [
    { id: 'mode', currentValue: s.mode, options: MODES.map((value) => ({ value })) },
    {
      id: 'model',
      currentValue: s.model,
      options: Object.keys(CATALOG)
        .filter((value) => !allowedFilter.length || allowedFilter.includes(realId(value)))
        .map((value) => ({ value, _meta: { thinking_levels: CATALOG[value] } })),
    },
    { id: 'thinking', currentValue: s.thinking, options: levelsOf(s.model).map((value) => ({ value })) },
  ];
}

const rl = readline.createInterface({ input: process.stdin });

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    initialized = true;
    send({ jsonrpc: '2.0', id: msg.id, result: { agentInfo: { name: 'mock-vibe', version: '0.1.0' } } });
    return;
  }
  if (!initialized) {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32002, message: 'not initialized' } });
    return;
  }
  if (msg.method === 'session/new') {
    if (modelOption) {
      // A catalog probe sees just the ACP model option, but the session still behaves
      // like a full one so the bridge can complete turns against it.
      const sid = 'sess_' + (++seq);
      sessions.set(sid, newSession(msg.params.cwd));
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid, configOptions: [modelOption] } });
      return;
    }
    const sid = 'sess_' + (++seq);
    sessions.set(sid, newSession(msg.params.cwd));
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: sid, modes: { currentModeId: 'accept-edits' }, configOptions: configOptions(sid) },
    });
    return;
  }
  if (msg.method === 'session/load') {
    const sid = msg.params.sessionId;
    if (!sessions.has(sid)) sessions.set(sid, newSession(msg.params.cwd));
    send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: configOptions(sid) } });
    return;
  }
  if (msg.method === 'session/fork') {
    const sid = 'sess_' + (++seq);
    sessions.set(sid, { ...sessions.get(msg.params.sessionId) });
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } });
    return;
  }
  if (msg.method === 'session/set_config_option') {
    const s = sessions.get(msg.params.sessionId);
    const configId = msg.params.configId;
    const value = msg.params.value;
    if (configId === 'model') {
      const real = realId(value);
      if (real === null) {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32602, message: 'Unknown model: ' + value + '. Available: ' + Object.keys(CATALOG).join(', ') },
        });
        return;
      }
      if (allowedFilter.length && !allowedFilter.includes(real)) {
        // Accepted, but the previous model stays active.
        send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: configOptions(msg.params.sessionId) } });
        return;
      }
      // An alias is stored under the id it resolves to, a catalog name as given.
      s.model = Object.hasOwn(CATALOG, value) ? value : real;
      s.thinking = stored.has(realId(s.model))
        ? stored.get(realId(s.model))
        : levelsOf(s.model).includes(s.thinking)
          ? s.thinking
          : levelsOf(s.model)[0];
    } else if (configId === 'thinking') {
      if (value === '') {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: "Unsupported config option thinking=''" } });
        return;
      }
      s.thinking = value;
      stored.set(realId(s.model), value);
      if (!levelsOf(s.model).includes(value)) CATALOG[realId(s.model)].push(value);
    } else if (configId === 'mode') {
      if (!MODES.includes(value)) {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: "Unsupported config option mode='" + value + "'" } });
        return;
      }
      s.mode = value;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: configOptions(msg.params.sessionId) } });
    return;
  }
  if (msg.method === 'session/close') {
    sessions.delete(msg.params.sessionId);
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/list') {
    const list = [...sessions].map(([sessionId, s]) => ({ sessionId, title: '', cwd: s.cwd }));
    send({ jsonrpc: '2.0', id: msg.id, result: { sessions: list } });
    return;
  }
  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    const s = sessions.get(sid);
    const levels = API_LEVELS[realId(s.model)] || [];
    if (!levels.includes(s.thinking)) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: {
          code: -32000,
          message:
            "API error occurred: Status 400. Body: reasoning_effort '" + s.thinking + "' is not supported for this model",
        },
      });
      return;
    }
    const text = msg.params.prompt?.[0]?.text || '';
    if (text.includes('CRASH_NOW')) {
      process.exit(1);
    }
    if (text.includes('TRIGGER_KEY')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { text: 'KEY:' + (process.env.MISTRAL_API_KEY || 'none') } },
        },
      });
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
      });
      return;
    }
    if (text.includes('TRIGGER_READ_TOOL')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc_1',
            kind: 'read',
            title: 'Read README',
            rawInput: { file_path: 'README.md' },
            _meta: { tool_name: 'read_file' },
          },
        },
      });
      const permId = 9000 + seq;
      const waitPerm = (permLine) => {
        const resp = JSON.parse(permLine);
        if (resp.id !== permId) return;
        rl.off('line', waitPerm);
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
        });
      };
      rl.on('line', waitPerm);
      send({
        jsonrpc: '2.0',
        id: permId,
        method: 'session/request_permission',
        params: {
          toolCall: { toolCallId: 'tc_1' },
          options: [
            { optionId: 'allow_once', name: 'Allow once' },
            { optionId: 'reject_once', name: 'Reject once' },
          ],
        },
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { text: 'thinking...' } } },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { text: 'ECHO:' + sid + ':' + text } } },
    });
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 } },
    });
  }
});
`;
  fs.writeFileSync(scriptPath, script, 'utf8');
  if (isWin) {
    fs.writeFileSync(binPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
  } else {
    fs.writeFileSync(binPath, `#!/usr/bin/env bash\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, 'utf8');
    fs.chmodSync(binPath, 0o755);
  }
  return binPath;
}

// An ACP model option shaped like Vibe's: flat entries plus a select group, so
// parseModelCatalog has to flatten, and metadata that overrides the static catalog.
function makeDynamicModelOption() {
  return {
    id: 'model',
    name: 'Model',
    type: 'select',
    currentValue: 'mistral-5-0-flash',
    options: [
      {
        value: 'mistral-large-4-0',
        name: 'Mistral Large 4',
        _meta: { thinking_levels: ['low', 'medium', 'high'] },
      },
      {
        group: 'preview',
        name: 'Preview',
        options: [
          {
            value: 'mistral-5-0-flash',
            name: 'Mistral 5 Flash (Preview)',
            _meta: { thinking_levels: ['low', 'high', 'max'] },
          },
          {
            value: 'mistral-5-0-nano',
            name: 'Mistral 5 Nano (Preview)',
            _meta: { thinking_levels: ['low', 'high', 'max'] },
          },
        ],
      },
      {
        value: 'deepseek-v4-1-flash-1017',
        name: 'DeepSeek V4.1 Flash',
        _meta: { thinking_levels: ['off', 'low', 'high', 'max'] },
      },
    ],
  };
}

function httpRequest({ port, method = 'GET', urlPath, body, headers = {} }) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: urlPath,
        headers: {
          ...headers,
          ...(payload
            ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode, headers: res.headers, text });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// The MCP bridge over stdio, driven the way pi drives it: a JSON-RPC sender and a tool
// caller that resolves to { text, isError }.
async function startMcpBridge(env) {
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'src', 'pibop-mcp-bridge.mjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    // PIBOP_MCP_HTTP in the surrounding environment (the container's, for one) would
    // turn this into an HTTP server.
    env: { ...process.env, PIBOP_MCP_HTTP: '', ...env },
  });
  child.stderr.resume();
  let buf = '';
  let rpcId = 0;
  const pending = new Map();
  child.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++rpcId;
      const t = setTimeout(() => reject(new Error('timeout ' + method)), 8000);
      pending.set(id, (msg) => {
        clearTimeout(t);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  const call = async (name, args) => {
    const r = await rpc('tools/call', { name, arguments: args });
    assert.equal(r.error, undefined, JSON.stringify(r.error));
    return { text: r.result.content[0].text, isError: Boolean(r.result.isError) };
  };
  await rpc('initialize', { protocolVersion: '2025-06-18' });
  return { child, rpc, call };
}

// The model bridge on a free port with fixed tokens. Returns an authenticated POST helper.
async function startOpenaiBridge(env) {
  const port = 16787 + Math.floor(Math.random() * 1000);
  const clientToken = 'client-token-models';
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'src', 'pibop-openai-bridge.mjs')], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      VIBE_MODEL_HOST: '127.0.0.1',
      VIBE_MODEL_PORT: String(port),
      PIBOP_MODEL_TOKEN: clientToken,
      PIBOP_ADMIN_TOKEN: 'admin-token-models',
      MISTRAL_API_KEY: '',
      ...env,
    },
  });
  child.stderr.resume();
  for (let i = 0; i < 40; i++) {
    try {
      if ((await httpRequest({ port, urlPath: '/health' })).status === 200) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  const chat = (body) =>
    httpRequest({
      port,
      method: 'POST',
      urlPath: '/v1/chat/completions',
      headers: { authorization: `Bearer ${clientToken}` },
      body,
    });
  return { child, port, chat };
}

test('pibop-shared: model catalog, session config, thinking levels, resolveAcpExe, and recordUsage', async () => {
  // 'mistral-5' is not a Vibe model: it names Mistral 5 Flash.
  assert.ok(!MODELS.some((m) => m.id === 'mistral-5'));
  assert.deepEqual(modelCandidates('mistral-5'), ['mistral-5', 'mistral-5-flash', 'mistral-5-0-flash']);
  assert.deepEqual(modelCandidates('vibe/deepseek-v4.1-flash'), ['deepseek-v4.1-flash', 'deepseek-v4-1-flash-1017']);
  assert.deepEqual(modelCandidates('bogus'), ['bogus']);
  // The provider entry never carries a made-up key: the bridge only takes its client token.
  assert.equal(buildModelProviderEntry({ apiKey: 'tok' }).apiKey, 'tok');
  assert.ok(!JSON.stringify(buildModelProviderEntry({})).includes('apiKey'));

  assert.equal(normalizeThinking('mistral-large-4', 'medium'), 'medium');
  assert.equal(normalizeThinking('mistral-large-4', 'xhigh'), 'high');
  assert.equal(normalizeThinking('mistral-large-4', 'off'), 'low');
  // Vibe reports DeepSeek's "no reasoning" level as off.
  assert.equal(normalizeThinking('deepseek-v4.1-flash', 'off'), 'off');
  assert.equal(normalizeThinking('deepseek-v4.1-flash', 'none'), 'off');
  assert.equal(normalizeThinking('deepseek-v4.1-flash', 'xhigh'), 'xhigh');
  assert.equal(normalizeThinking('mistral-5-flash', 'medium'), 'low');
  assert.equal(normalizeThinking('mistral-5-0-flash', 'xhigh'), 'max');
  // Levels vibe-acp reports for the active model win over the catalog.
  assert.equal(normalizeThinking('deepseek-v4.1-flash', 'xhigh', ['low', 'high', 'xhigh', 'max']), 'xhigh');
  assert.equal(normalizeThinking('deepseek-v4.1-flash', 'none', ['low', 'high', 'xhigh', 'max']), 'low');
  // A home that spells the "no reasoning" level none keeps it under that name.
  assert.equal(normalizeThinking('deepseek-v4.1-flash', 'off', ['none', 'low', 'high', 'max']), 'none');
  assert.equal(normalizeThinking('zai-glm-5-3', 'xhigh'), 'max');
  assert.equal(normalizeThinking('mistral-medium-3.5', 'minimal'), 'high');
  assert.equal(normalizeThinking('mistral-large-4', ''), null);

  // A vibe-acp that rejects unknown models, "accepts" every other one, but only ever
  // activates mistral-5-0-flash and deepseek-v4-1-flash-1017 (its allowed_models), and
  // that widens the levels it reports to whatever level it was last given.
  const levels = {
    'mistral-large-4-0': ['low', 'medium', 'high'],
    'mistral-5-0-flash': ['low', 'high', 'max'],
    'deepseek-v4-1-flash-1017': ['off', 'low', 'high', 'max'],
  };
  const active = { model: 'mistral-large-4-0', thinking: 'low' };
  const calls = [];
  const fakeAcp = async (method, params) => {
    calls.push(`${params.configId}=${params.value}`);
    if (params.configId === 'model') {
      if (params.value === 'nope') throw new Error('Unknown model: nope. Available: ' + Object.keys(levels).join(', ') + ' ""');
      if (levels[params.value]) active.model = params.value;
    } else {
      active.thinking = params.value;
      if (!levels[active.model].includes(params.value)) levels[active.model].push(params.value);
    }
    return {
      configOptions: [
        {
          id: 'model',
          currentValue: active.model,
          options: Object.keys(levels).map((value) => ({ value, _meta: { thinking_levels: levels[value] } })),
        },
        { id: 'thinking', currentValue: active.thinking, options: levels[active.model].map((value) => ({ value })) },
      ],
    };
  };

  // The alias is tried, skipped, and the Vibe id behind it is activated; thinking follows.
  const applied = await applySessionConfig(fakeAcp, 's1', { model: 'mistral-5', thinking: 'xhigh' });
  assert.deepEqual(applied.applied, ['model=mistral-5', 'thinking=max (requested xhigh)']);
  assert.deepEqual(calls, ['model=mistral-5', 'model=mistral-5-flash', 'model=mistral-5-0-flash', 'thinking=max']);
  assert.equal(configSummary(applied.configResult).model, 'mistral-5-0-flash');
  assert.equal(configSummary(applied.configResult).thinking, 'max');
  assert.deepEqual(selectableModels(applied.configResult), Object.keys(levels));
  assert.deepEqual(thinkingLevelsFor(applied.configResult, 'mistral-5-0-flash'), ['low', 'high', 'max']);

  // A level the model already has is sent as is.
  calls.length = 0;
  const kept = await applySessionConfig(fakeAcp, 's1', { thinking: 'high' }, { configResult: applied.configResult });
  assert.deepEqual(kept.applied, ['thinking=high']);
  assert.deepEqual(calls, ['thinking=high']);

  // No config at hand: the asked level is sent once to learn the model's levels, which Vibe
  // has widened to include it, and is corrected with the catalog's help.
  calls.length = 0;
  const probed = await applySessionConfig(fakeAcp, 's1', { thinking: 'medium' });
  assert.deepEqual(probed.applied, ['thinking=low (requested medium)']);
  assert.deepEqual(calls, ['thinking=medium', 'thinking=low']);

  // Same through an alias, with Vibe still listing the level it was given above (Mistral 5
  // is already active here, so the first candidate is the one that sticks).
  calls.length = 0;
  const viaAlias = await applySessionConfig(fakeAcp, 's1', { model: 'mistral-5', thinking: 'medium' });
  assert.deepEqual(viaAlias.applied, ['model=mistral-5', 'thinking=low (requested medium)']);
  assert.deepEqual(calls, ['model=mistral-5', 'thinking=low']);

  // Selecting a model makes Vibe apply the level last stored on it, valid or not.
  active.thinking = 'medium';
  calls.length = 0;
  const repaired = await applySessionConfig(fakeAcp, 's1', { model: 'deepseek-v4.1-flash' });
  assert.deepEqual(repaired.applied, ['model=deepseek-v4.1-flash', 'thinking=low (stored medium)']);

  // A model Vibe accepts but will not run is an error, not a silent swap.
  await assert.rejects(
    applySessionConfig(fakeAcp, 's1', { model: 'mistral-5-nano' }),
    /mistral-5-nano \(Vibe kept [\w.-]+\)\. Vibe only runs models listed in allowed_models/,
  );
  await assert.rejects(
    applySessionConfig(fakeAcp, 's1', { model: 'nope' }),
    /could not activate model 'nope': nope \(unknown\)\. Selectable now: mistral-large-4-0, mistral-5-0-flash, deepseek-v4-1-flash-1017/,
  );

  assert.equal(resolveAcpExe({ VIBE_ACP_EXE: '/custom/vibe-acp' }), '/custom/vibe-acp');

  const tmp = makeTempDir();
  try {
    const usageLog = path.join(tmp, 'nested', 'usage.jsonl');
    recordUsage({
      usageLog,
      sessionId: 's1',
      prompt: 'hello mayu',
      usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 },
      surface: 'pibop_mcp',
    });
    const row = JSON.parse(fs.readFileSync(usageLog, 'utf8').trim());
    assert.equal(row.surface, 'pibop_mcp');
    assert.equal(row.totalTokens, 7);
    assert.equal(row.sessionId, 's1');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('pibop-catalog: discovers all ACP options, groups, thinking levels, and fallback', async () => {
  const parsed = parseModelCatalog([makeDynamicModelOption()]);
  assert.equal(parsed.source, 'acp');
  assert.equal(parsed.defaultModel, 'mistral-5-0-flash');
  assert.deepEqual(parsed.models.map((model) => model.id), [
    'mistral-large-4-0',
    'mistral-5-0-flash',
    'mistral-5-0-nano',
    'deepseek-v4-1-flash-1017',
  ]);

  const flash = parsed.models.find((model) => model.id === 'mistral-5-0-flash');
  assert.equal(flash.thinkingLevelMap.off, 'low');
  assert.equal(flash.thinkingLevelMap.xhigh, 'max');
  assert.equal(normalizeThinking(flash.id, 'minimal', getModelThinkingLevels(flash.id, parsed.models)), 'low');

  const deepseek = parsed.models.find((model) => model.id === 'deepseek-v4-1-flash-1017');
  assert.equal(deepseek.thinkingLevelMap.off, 'off');
  assert.equal(deepseek.thinkingLevelMap.minimal, 'low');
  assert.equal(normalizeThinking(deepseek.id, 'off', getModelThinkingLevels(deepseek.id, parsed.models)), 'off');
  assert.equal(parseModelCatalog([]).source, 'fallback');

  const tmp = makeTempDir();
  try {
    const mockAcp = createMockAcp(tmp, makeDynamicModelOption());
    const fetched = await fetchModelCatalog({ acpExe: mockAcp, cwd: tmp, timeoutMs: 5000 });
    assert.equal(fetched.source, 'acp');
    assert.deepEqual(fetched.models.map((model) => model.id), parsed.models.map((model) => model.id));

    const fallback = await loadModelCatalog({ acpExe: '' });
    assert.equal(fallback.source, 'fallback');
    assert.ok(fallback.error);
    assert.deepEqual(fallback.models.map((model) => model.id), MODELS.map((model) => model.id));
  } finally {
    await stopChildAndClean(null, tmp);
  }
});

test('pibop-mcp-bridge: stdio MCP lifecycle, thought separation, usage log, and crash recovery', async () => {
  const tmp = makeTempDir();
  const mockAcp = createMockAcp(tmp);
  const usageLog = path.join(tmp, 'mcp-usage.jsonl');

  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'src', 'pibop-mcp-bridge.mjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      PIBOP_MCP_HTTP: '',
      VIBE_ACP_EXE: mockAcp,
      VIBE_BRIDGE_CWD: tmp,
      VIBE_BRIDGE_USAGE_LOG: usageLog,
      PIBOP_SECRETS_FILE: path.join(tmp, 'secrets.json'),
    },
  });

  let buf = '';
  const pending = new Map();
  child.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  let rpcId = 0;
  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++rpcId;
      const t = setTimeout(() => reject(new Error('timeout ' + method)), 5000);
      pending.set(id, (msg) => {
        clearTimeout(t);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    const init = await rpc('initialize', { protocolVersion: '2024-11-05' });
    assert.equal(init.result.serverInfo.name, 'PiBop');

    const listed = await rpc('tools/list');
    assert.equal(listed.result.tools.length, 7);

    const created = await rpc('tools/call', { name: 'pibop_new', arguments: {} });
    const sid = created.result.content[0].text.match(/sessionId:\s*(\S+)/)[1];

    const prompted = await rpc('tools/call', {
      name: 'pibop_prompt',
      arguments: { sessionId: sid, prompt: 'hello world' },
    });
    const outText = prompted.result.content[0].text;
    assert.match(outText, /ECHO:sess_1:hello world/);
    assert.doesNotMatch(outText, /thinking\.\.\./);

    const logged = JSON.parse(fs.readFileSync(usageLog, 'utf8').trim());
    assert.equal(logged.surface, 'pibop_mcp');

    // Trigger ACP crash, then verify bridge recovers and re-initializes cleanly.
    const crashed = await rpc('tools/call', {
      name: 'pibop_prompt',
      arguments: { sessionId: sid, prompt: 'CRASH_NOW' },
    });
    assert.equal(crashed.result.isError, true);

    const recovered = await rpc('tools/call', { name: 'pibop_new', arguments: {} });
    assert.match(recovered.result.content[0].text, /sessionId: sess_1/);
  } finally {
    await stopChildAndClean(child, tmp);
  }
});

test('pibop-mcp-bridge: streamable HTTP transport (health, auth, tools, notifications, 405 GET)', async () => {
  const tmp = makeTempDir();
  const mockAcp = createMockAcp(tmp);
  const usageLog = path.join(tmp, 'http-usage.jsonl');
  const port = 20787 + Math.floor(Math.random() * 1000);
  const token = 'pibop-test-token';

  const child = spawn(
    process.execPath,
    [path.join(REPO_ROOT, 'src', 'pibop-mcp-bridge.mjs'), '--http'],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        VIBE_ACP_EXE: mockAcp,
        VIBE_BRIDGE_CWD: tmp,
        VIBE_BRIDGE_USAGE_LOG: usageLog,
        PIBOP_MCP_HOST: '127.0.0.1',
        PIBOP_MCP_PORT: String(port),
        PIBOP_MCP_PATH: '/mcp',
        PIBOP_MCP_TOKEN: token,
        PIBOP_SECRETS_FILE: path.join(tmp, 'secrets.json'),
      },
    },
  );

  for (let i = 0; i < 40; i++) {
    try {
      const h = await httpRequest({ port, urlPath: '/health' });
      if (h.status === 200) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }

  const auth = { authorization: `Bearer ${token}` };
  const rpc = (id, method, params = {}, extraHeaders = {}) =>
    httpRequest({
      port,
      method: 'POST',
      urlPath: '/mcp',
      headers: { ...auth, accept: 'application/json, text/event-stream', ...extraHeaders },
      body: { jsonrpc: '2.0', id, method, params },
    });

  try {
    const health = await httpRequest({ port, urlPath: '/health' });
    assert.equal(health.status, 200);
    const hJson = JSON.parse(health.text);
    assert.equal(hJson.ok, true);
    assert.equal(hJson.transport, 'http');

    // Auth: missing/wrong bearer is rejected
    const unauthorized = await httpRequest({
      port,
      method: 'POST',
      urlPath: '/mcp',
      body: { jsonrpc: '2.0', id: 1, method: 'ping' },
    });
    assert.equal(unauthorized.status, 401);

    const init = await rpc(1, 'initialize', { protocolVersion: '2025-06-18' });
    assert.equal(init.status, 200);
    assert.match(init.headers['content-type'], /application\/json/);
    const initJson = JSON.parse(init.text);
    assert.equal(initJson.result.serverInfo.name, 'PiBop');
    assert.equal(initJson.result.protocolVersion, '2025-06-18');
    // Stateless: no session id issued
    assert.equal(init.headers['mcp-session-id'], undefined);

    const notified = await httpRequest({
      port,
      method: 'POST',
      urlPath: '/mcp',
      headers: auth,
      body: { jsonrpc: '2.0', method: 'notifications/initialized' },
    });
    assert.equal(notified.status, 202);

    const listed = await rpc(2, 'tools/list');
    assert.equal(JSON.parse(listed.text).result.tools.length, 7);

    const created = await rpc(3, 'tools/call', { name: 'pibop_new', arguments: {} });
    const sid = JSON.parse(created.text).result.content[0].text.match(/sessionId:\s*(\S+)/)[1];

    const prompted = await rpc(4, 'tools/call', {
      name: 'pibop_prompt',
      arguments: { sessionId: sid, prompt: 'hello http' },
    });
    assert.match(JSON.parse(prompted.text).result.content[0].text, /ECHO:sess_1:hello http/);

    const logged = JSON.parse(fs.readFileSync(usageLog, 'utf8').trim());
    assert.equal(logged.surface, 'pibop_mcp');

    // GET event stream is refused with 405 (handled by MCP clients); DELETE accepted
    const getStream = await httpRequest({ port, urlPath: '/mcp', headers: auth });
    assert.equal(getStream.status, 405);
    const del = await httpRequest({ port, method: 'DELETE', urlPath: '/mcp', headers: auth });
    assert.equal(del.status, 200);
  } finally {
    await stopChildAndClean(child, tmp);
  }
});

test('pibop-mcp-bridge: model ids resolve to what vibe-acp runs and thinking levels are adjusted', async () => {
  const tmp = makeTempDir();
  const mockAcp = createMockAcp(tmp);
  const base = {
    VIBE_ACP_EXE: mockAcp,
    VIBE_BRIDGE_CWD: tmp,
    VIBE_BRIDGE_USAGE_LOG: path.join(tmp, 'models-usage.jsonl'),
    PIBOP_SECRETS_FILE: path.join(tmp, 'secrets.json'),
  };
  try {
    // A Vibe home that runs Mistral 5 Flash and the DeepSeek server id.
    const vibe = await startMcpBridge({
      ...base,
      MOCK_VIBE_ALLOWED: 'mistral-large-4-0,mistral-5-0-flash,deepseek-v4-1-flash-1017',
    });
    try {
      // 'mistral-5' is an alias: the session reports the model actually in use.
      const created = await vibe.call('pibop_new', { model: 'mistral-5', thinking: 'medium' });
      assert.equal(created.isError, false, created.text);
      assert.match(created.text, /config: \{"mode":"accept-edits","model":"mistral-5-0-flash","thinking":"low"\}/);
      assert.match(created.text, /applied: model=mistral-5, thinking=low \(requested medium\)/);
      const sid = created.text.match(/sessionId:\s*(\S+)/)[1];

      // A level Mistral 5 does not have would be a 400 from the API at prompt time.
      const prompted = await vibe.call('pibop_prompt', { sessionId: sid, prompt: 'hello five', thinking: 'xhigh' });
      assert.equal(prompted.isError, false, prompted.text);
      assert.match(prompted.text, /ECHO:sess_1:hello five/);
      assert.match(prompted.text, /--- applied: thinking=max \(requested xhigh\) ---/);

      // Without a hand-written alias, DeepSeek is reached through its Vibe id.
      const deepseek = await vibe.call('pibop_new', { model: 'vibe/deepseek-v4.1-flash', thinking: 'xhigh' });
      assert.equal(deepseek.isError, false, deepseek.text);
      assert.match(deepseek.text, /"model":"deepseek-v4-1-flash-1017","thinking":"max"/);
      assert.match(deepseek.text, /applied: model=deepseek-v4.1-flash, thinking=max \(requested xhigh\)/);
    } finally {
      await stopChildAndClean(vibe.child, null);
    }

    // A model left out of Vibe's allowed_models is refused, not silently swapped.
    const restricted = await startMcpBridge({ ...base, MOCK_VIBE_ALLOWED: 'mistral-large-4-0' });
    try {
      const blocked = await restricted.call('pibop_new', { model: 'mistral-5-flash' });
      assert.equal(blocked.isError, true);
      assert.match(
        blocked.text,
        /could not activate model 'mistral-5-flash': mistral-5-flash \(Vibe kept mistral-large-4-0\), mistral-5-0-flash \(Vibe kept mistral-large-4-0\)\. Vibe only runs models listed in allowed_models of its config\.toml\. Selectable now: mistral-large-4-0/,
      );
      // The session opened for it is closed again.
      assert.equal((await restricted.call('pibop_list', {})).text, '(no Vibe sessions)');

      const unknown = await restricted.call('pibop_new', { model: 'nope' });
      assert.equal(unknown.isError, true);
      assert.match(unknown.text, /could not activate model 'nope': nope \(unknown\)\. Selectable now: mistral-large-4-0/);
    } finally {
      await stopChildAndClean(restricted.child, null);
    }

    // A hand-written alias keeps its own thinking levels (xhigh) ahead of the server id's.
    const custom = await startMcpBridge({ ...base, MOCK_VIBE_PROFILE: 'custom' });
    try {
      const aliased = await custom.call('pibop_new', { model: 'deepseek-v4.1-flash', thinking: 'xhigh' });
      assert.equal(aliased.isError, false, aliased.text);
      assert.match(aliased.text, /"model":"deepseek-v4.1-flash","thinking":"xhigh"/);
      assert.match(aliased.text, /applied: model=deepseek-v4.1-flash, thinking=xhigh/);
    } finally {
      await stopChildAndClean(custom.child, null);
    }

    // A Vibe home where an invalid level was left on a model: Vibe re-applies it when the
    // model is selected and reports it as one of the model's levels.
    const poisoned = await startMcpBridge({
      ...base,
      MOCK_VIBE_STORED: 'mistral-5-0-flash=medium,deepseek-v4-1-flash-1017=medium',
    });
    try {
      // Asked for no level: the stored one would be a 400 at prompt time.
      const stored = await poisoned.call('pibop_new', { model: 'mistral-5-flash' });
      assert.equal(stored.isError, false, stored.text);
      assert.match(stored.text, /"model":"mistral-5-0-flash","thinking":"low"/);
      assert.match(stored.text, /applied: model=mistral-5-flash, thinking=low \(stored medium\)/);
      const sid = stored.text.match(/sessionId:\s*(\S+)/)[1];
      assert.match((await poisoned.call('pibop_prompt', { sessionId: sid, prompt: 'hello stored' })).text, /ECHO:sess_1:hello stored/);

      // Asked for one the model does not have, although Vibe now lists it.
      const asked = await poisoned.call('pibop_new', { model: 'deepseek-v4.1-flash', thinking: 'medium' });
      assert.equal(asked.isError, false, asked.text);
      assert.match(asked.text, /"model":"deepseek-v4-1-flash-1017","thinking":"low"/);
      assert.match(asked.text, /thinking=low \(requested medium\)/);
      const sid2 = asked.text.match(/sessionId:\s*(\S+)/)[1];
      assert.match((await poisoned.call('pibop_prompt', { sessionId: sid2, prompt: 'hello asked', thinking: 'medium' })).text, /ECHO:sess_2:hello asked/);
    } finally {
      await stopChildAndClean(poisoned.child, null);
    }
  } finally {
    // The mock ACP children and the HTTP listener above share this dir; on Windows a
    // just-killed child can hold the dir a moment longer, so removal tolerates a busy fs.
    await stopChildAndClean(null, tmp);
  }
});

test('pibop-secrets: store file, masked status, bearer matching, and env precedence', () => {
  const tmp = makeTempDir();
  const env = { PIBOP_SECRETS_FILE: path.join(tmp, 'nested', 'secrets.json') };
  try {
    assert.equal(resolveMistralKey(env).source, 'none');
    assert.equal(secretsRevision(env), 'none');

    setMistralKey('mstrl_test_key_1234567890', env);
    assert.equal(resolveMistralKey(env).key, 'mstrl_test_key_1234567890');
    assert.equal(resolveMistralKey(env).source, 'file');
    assert.notEqual(secretsRevision(env), 'none');
    assert.equal(readSecrets(env).mistralApiKey, 'mstrl_test_key_1234567890');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(env.PIBOP_SECRETS_FILE).mode & 0o777, 0o600);
    }

    // Environment always wins over the stored key
    assert.equal(resolveMistralKey({ ...env, MISTRAL_API_KEY: 'env-key' }).source, 'env');
    assert.equal(resolveMistralKey({ ...env, MISTRAL_API_KEY: 'env-key' }).key, 'env-key');

    clearMistralKey(env);
    assert.equal(resolveMistralKey(env).source, 'none');

    assert.equal(maskSecret('mstrl_abcdefgh1234'), 'mstr…1234 (18 chars)');
    assert.equal(maskSecret(''), '');
    assert.equal(maskSecret('short'), '••••');
    assert.equal(bearerMatches('Bearer tok-123', 'tok-123'), true);
    assert.equal(bearerMatches('Bearer nope', 'tok-123'), false);
    assert.equal(bearerMatches('', 'tok-123'), false);
    assert.equal(bearerMatches('Bearer tok-123', ''), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('pibop-openai-bridge: health, models, streaming, tool forwarding, and history rewind', async () => {
  const tmp = makeTempDir();
  const mockAcp = createMockAcp(tmp, makeDynamicModelOption());
  const usageLog = path.join(tmp, 'openai-usage.jsonl');
  const port = 18787 + Math.floor(Math.random() * 1000);
  const clientToken = 'client-token-test';
  const adminToken = 'admin-token-test';

  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'src', 'pibop-openai-bridge.mjs')], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      VIBE_ACP_EXE: mockAcp,
      VIBE_BRIDGE_CWD: tmp,
      VIBE_BRIDGE_USAGE_LOG: usageLog,
      VIBE_MODEL_HOST: '127.0.0.1',
      VIBE_MODEL_PORT: String(port),
      PIBOP_SECRETS_FILE: path.join(tmp, 'secrets.json'),
      PIBOP_MODEL_TOKEN: clientToken,
      PIBOP_ADMIN_TOKEN: adminToken,
      MISTRAL_API_KEY: '',
    },
  });

  // Wait for /health
  for (let i = 0; i < 40; i++) {
    try {
      const h = await httpRequest({ port, urlPath: '/health' });
      if (h.status === 200) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }

  try {
    const health = await httpRequest({ port, urlPath: '/health' });
    assert.equal(health.status, 200);
    const hJson = JSON.parse(health.text);
    assert.equal(hJson.ok, true);
    assert.equal(hJson.name, 'PiBop');
    assert.equal(hJson.modelAuth, true);
    assert.equal(hJson.keySource, 'none');

    const cors = await httpRequest({ port, method: 'OPTIONS', urlPath: '/v1/chat/completions' });
    assert.equal(cors.status, 204);

    // /v1 without a bearer token is rejected
    const noAuth = await httpRequest({ port, urlPath: '/v1/models' });
    assert.equal(noAuth.status, 401);
    const wrongAuth = await httpRequest({ port, urlPath: '/v1/models', headers: { authorization: 'Bearer nope' } });
    assert.equal(wrongAuth.status, 401);
    const auth = { authorization: `Bearer ${clientToken}` };

    const models = await httpRequest({ port, urlPath: '/v1/models', headers: auth });
    // Discovered live from the mock's dynamic option (flat entries + a select group).
    assert.deepEqual(JSON.parse(models.text).data.map((m) => m.id), [
      'mistral-large-4-0',
      'mistral-5-0-flash',
      'mistral-5-0-nano',
      'deepseek-v4-1-flash-1017',
    ]);

    // --- credentials admin interface
    const page = await httpRequest({ port, urlPath: '/admin' });
    assert.equal(page.status, 200);
    assert.match(page.headers['content-type'], /text\/html/);
    assert.doesNotMatch(page.text, new RegExp(adminToken));

    const adminAuth = { authorization: `Bearer ${adminToken}` };
    const adminNoAuth = await httpRequest({ port, urlPath: '/admin/api/status' });
    assert.equal(adminNoAuth.status, 401);
    const adminWrong = await httpRequest({
      port,
      urlPath: '/admin/api/status',
      headers: { authorization: `Bearer ${clientToken}` },
    });
    assert.equal(adminWrong.status, 401, 'client token cannot use the admin API');

    const st0 = await httpRequest({ port, urlPath: '/admin/api/status', headers: adminAuth });
    assert.equal(st0.status, 200);
    const st0Json = JSON.parse(st0.text);
    assert.equal(st0Json.keySource, 'none');
    assert.equal(st0Json.clientTokenSource, 'env');

    const badKey = await httpRequest({
      port,
      method: 'POST',
      urlPath: '/admin/api/key',
      headers: adminAuth,
      body: { api_key: 'has space' },
    });
    assert.equal(badKey.status, 400);

    const saved = await httpRequest({
      port,
      method: 'POST',
      urlPath: '/admin/api/key',
      headers: adminAuth,
      body: { api_key: 'mstrl_saved_through_http_0123456789' },
    });
    assert.equal(saved.status, 200);
    const savedJson = JSON.parse(saved.text);
    assert.equal(savedJson.keySource, 'file');
    assert.match(savedJson.keyMask, /^mstr…6789/);
    assert.ok(!saved.text.includes('mstrl_saved_through_http_0123456789'), 'raw key never echoed back');
    const onDisk = JSON.parse(fs.readFileSync(path.join(tmp, 'secrets.json'), 'utf8'));
    assert.equal(onDisk.mistralApiKey, 'mstrl_saved_through_http_0123456789');

    const healthAfter = JSON.parse((await httpRequest({ port, urlPath: '/health' })).text);
    assert.equal(healthAfter.keySource, 'file');

    const removed = await httpRequest({ port, method: 'DELETE', urlPath: '/admin/api/key', headers: adminAuth });
    assert.equal(removed.status, 200);
    assert.equal(JSON.parse(removed.text).keySource, 'none');

    // 1. Non-streaming tool call forwarding
    const toolTurn = await httpRequest({
      port,
      method: 'POST',
      urlPath: '/v1/chat/completions',
      headers: auth,
      body: {
        model: 'vibe/mistral-large-4',
        tools: [{ type: 'function', function: { name: 'read' } }],
        messages: [{ role: 'user', content: 'TRIGGER_READ_TOOL' }],
      },
    });
    const tJson = JSON.parse(toolTurn.text);
    assert.equal(tJson.choices[0].finish_reason, 'tool_calls');
    assert.equal(tJson.choices[0].message.tool_calls[0].function.name, 'read');
    assert.deepEqual(JSON.parse(tJson.choices[0].message.tool_calls[0].function.arguments), { path: 'README.md' });

    // 2. Continuation turn reuses sess_1
    const contTurn = await httpRequest({
      port,
      method: 'POST',
      urlPath: '/v1/chat/completions',
      headers: auth,
      body: {
        model: 'vibe/mistral-large-4',
        tools: [{ type: 'function', function: { name: 'read' } }],
        messages: [
          { role: 'user', content: 'TRIGGER_READ_TOOL' },
          { role: 'assistant', content: '', tool_calls: tJson.choices[0].message.tool_calls },
          { role: 'tool', tool_call_id: 'tc_1', content: 'PiBop README contents' },
        ],
      },
    });
    const cJson = JSON.parse(contTurn.text);
    assert.equal(cJson.choices[0].finish_reason, 'stop');
    assert.match(cJson.choices[0].message.content, /ECHO:sess_1:/);
    assert.equal(cJson.choices[0].message.reasoning_content, 'thinking...');

    // 3. Starting a fresh chat with the same first message opens sess_2 (no stale "(continue)")
    const freshTurn = await httpRequest({
      port,
      method: 'POST',
      urlPath: '/v1/chat/completions',
      headers: auth,
      body: {
        model: 'vibe/deepseek-v4.1-flash',
        stream: true,
        stream_options: { include_usage: true },
        tools: [{ type: 'function', function: { name: 'read' } }],
        messages: [{ role: 'user', content: 'TRIGGER_READ_TOOL' }],
      },
    });
    assert.equal(freshTurn.status, 200);
    assert.match(freshTurn.text, /"tool_calls"/);
    assert.match(freshTurn.text, /"finish_reason":"tool_calls"/);
    assert.match(freshTurn.text, /data: \[DONE\]/);

    // 4. Streaming text + reasoning_content + usage chunk
    const streamText = await httpRequest({
      port,
      method: 'POST',
      urlPath: '/v1/chat/completions',
      headers: auth,
      body: {
        model: 'vibe/deepseek-v4.1-flash',
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: 'user', content: 'hello stream' }],
      },
    });
    assert.equal(streamText.status, 200);
    assert.match(streamText.text, /"reasoning_content":"thinking\.\.\."/);
    assert.match(streamText.text, /ECHO:sess_3:/);
    assert.match(streamText.text, /"total_tokens":20/);
    assert.match(streamText.text, /data: \[DONE\]/);
  } finally {
    await stopChildAndClean(child, tmp);
  }
});

test('pibop-openai-bridge: key saved through /admin reaches vibe-acp and restarts it', async () => {
  const tmp = makeTempDir();
  const mockAcp = createMockAcp(tmp);
  const port = 17000 + Math.floor(Math.random() * 500);
  const adminToken = 'admin-token-keyflow';

  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'src', 'pibop-openai-bridge.mjs')], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      VIBE_ACP_EXE: mockAcp,
      VIBE_BRIDGE_CWD: tmp,
      VIBE_BRIDGE_USAGE_LOG: path.join(tmp, 'keyflow-usage.jsonl'),
      VIBE_MODEL_HOST: '127.0.0.1',
      VIBE_MODEL_PORT: String(port),
      PIBOP_SECRETS_FILE: path.join(tmp, 'secrets.json'),
      PIBOP_MODEL_TOKEN: '',
      PIBOP_ADMIN_TOKEN: adminToken,
      MISTRAL_API_KEY: '',
    },
  });

  for (let i = 0; i < 40; i++) {
    try {
      const h = await httpRequest({ port, urlPath: '/health' });
      if (h.status === 200) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }

  // The client token is auto-generated into the secrets file on boot
  const autoToken = JSON.parse(fs.readFileSync(path.join(tmp, 'secrets.json'), 'utf8')).clientToken;
  assert.ok(autoToken && autoToken.length >= 16);
  const auth = { authorization: `Bearer ${autoToken}` };
  const adminAuth = { authorization: `Bearer ${adminToken}` };
  const ask = async (content) => {
    const r = await httpRequest({
      port,
      method: 'POST',
      urlPath: '/v1/chat/completions',
      headers: auth,
      body: { model: 'vibe/deepseek-v4.1-flash', messages: [{ role: 'user', content }] },
    });
    assert.equal(r.status, 200);
    return JSON.parse(r.text).choices[0].message.content;
  };

  try {
    // ACP child starts without a key
    assert.match(await ask('TRIGGER_KEY before'), /KEY:none/);

    // Save the key through the admin HTTP interface
    const saved = await httpRequest({
      port,
      method: 'POST',
      urlPath: '/admin/api/key',
      headers: adminAuth,
      body: { api_key: 'mstrl_from_admin_ui_0123456789' },
    });
    assert.equal(saved.status, 200);

    // Next turn respawns vibe-acp with the stored key
    assert.match(await ask('TRIGGER_KEY after'), /KEY:mstrl_from_admin_ui_0123456789/);

    // Rotating the client token invalidates the old bearer
    const rotated = await httpRequest({
      port,
      method: 'POST',
      urlPath: '/admin/api/client-token/rotate',
      headers: adminAuth,
    });
    assert.equal(rotated.status, 200);
    assert.equal((await httpRequest({ port, urlPath: '/v1/models', headers: auth })).status, 401);
    const onDisk = JSON.parse(fs.readFileSync(path.join(tmp, 'secrets.json'), 'utf8'));
    const newAuth = { authorization: `Bearer ${onDisk.clientToken}` };
    assert.equal((await httpRequest({ port, urlPath: '/v1/models', headers: newAuth })).status, 200);
  } finally {
    await stopChildAndClean(child, tmp);
  }
});

test('pibop-openai-bridge: model aliases resolve and reasoning levels follow the model', async () => {
  const tmp = makeTempDir();
  const mockAcp = createMockAcp(tmp);
  // Vibe runs Mistral 5 Flash and DeepSeek here, but neither GLM model, and has an invalid
  // level left stored on Mistral 5 that it reports as one of that model's levels.
  const bridge = await startOpenaiBridge({
    VIBE_ACP_EXE: mockAcp,
    VIBE_BRIDGE_CWD: tmp,
    VIBE_BRIDGE_USAGE_LOG: path.join(tmp, 'alias-usage.jsonl'),
    PIBOP_SECRETS_FILE: path.join(tmp, 'secrets.json'),
    MOCK_VIBE_ALLOWED: 'mistral-large-4-0,mistral-5-0-flash,deepseek-v4-1-flash-1017',
    MOCK_VIBE_STORED: 'mistral-5-0-flash=medium',
  });
  try {
    // 'vibe/mistral-5' is an alias. pi sent no reasoning level: the stored one would be a 400.
    const five = await bridge.chat({
      model: 'vibe/mistral-5',
      messages: [{ role: 'user', content: 'hello five' }],
    });
    assert.equal(five.status, 200, five.text);
    assert.match(JSON.parse(five.text).choices[0].message.content, /ECHO:sess_1:\[user\] hello five/);

    // 'medium' is not a Mistral 5 level, whatever Vibe reports: it becomes one.
    const medium = await bridge.chat({
      model: 'vibe/mistral-5',
      reasoning_effort: 'medium',
      messages: [{ role: 'user', content: 'hello medium' }],
    });
    assert.equal(medium.status, 200, medium.text);
    assert.match(JSON.parse(medium.text).choices[0].message.content, /ECHO:sess_2:\[user\] hello medium/);

    // No hand-written alias here: DeepSeek is reached through its Vibe id.
    const deepseek = await bridge.chat({
      model: 'vibe/deepseek-v4.1-flash',
      reasoning_effort: 'xhigh',
      messages: [{ role: 'user', content: 'hello deepseek' }],
    });
    assert.equal(deepseek.status, 200, deepseek.text);
    assert.match(JSON.parse(deepseek.text).choices[0].message.content, /ECHO:sess_3:\[user\] hello deepseek/);

    // A model Vibe will not run is an error, never a different model's answer.
    const blocked = await bridge.chat({
      model: 'vibe/zai-glm-5-3',
      messages: [{ role: 'user', content: 'hello glm' }],
    });
    assert.equal(blocked.status, 500);
    assert.match(JSON.parse(blocked.text).error.message, /zai-glm-5-3 \(Vibe kept .*allowed_models/);
  } finally {
    await stopChildAndClean(bridge.child, tmp);
  }
});

test('pibop-installer: install, preserve existing pi configs, doctor, idempotency, and clean uninstall', async () => {
  const tmp = makeTempDir();
  const piDir = path.join(tmp, '.pi', 'agent');
  const mockAcp = createMockAcp(tmp);
  const port = 19787 + Math.floor(Math.random() * 1000);

  fs.mkdirSync(piDir, { recursive: true });
  fs.writeFileSync(
    path.join(piDir, 'mcp.json'),
    JSON.stringify({ mcpServers: { existing: { type: 'stdio', command: 'echo' } } }, null, 2) + '\n',
  );
  fs.writeFileSync(
    path.join(piDir, 'models.json'),
    JSON.stringify({ providers: { custom: { baseUrl: 'http://example.invalid' } } }, null, 2) + '\n',
  );
  fs.writeFileSync(
    path.join(piDir, 'settings.json'),
    JSON.stringify(
      {
        defaultProvider: 'custom',
        defaultModel: 'custom-1',
        extensions: ['/some/other/ext.ts'],
        enabledModels: ['custom/custom-1', 'vibe/mistral-5'],
      },
      null,
      2,
    ),
  );
  // Keys travel with these files once installed: a rewritten file keeps a restrictive
  // mode, and every backup is owner-only.
  if (process.platform !== 'win32') fs.chmodSync(path.join(piDir, 'mcp.json'), 0o600);

  try {
    // Keep the spawned model server away from the real ~/.vibe/pibop/secrets.json
    process.env.PIBOP_SECRETS_FILE = path.join(tmp, 'secrets.json');
    const res1 = await installPiBop({
      repoRoot: REPO_ROOT,
      piAgentDir: piDir,
      vibeAcpPath: mockAcp,
      port,
      installService: false,
      startServer: true,
    });
    assert.equal(res1.server.health.ok, true);
    assert.equal(res1.files.mcp.changed, true);
    if (process.platform !== 'win32') {
      const mode = (file) => fs.statSync(file).mode & 0o777;
      assert.equal(mode(path.join(piDir, 'mcp.json')), 0o600, 'a rewritten file keeps its mode');
      assert.ok(res1.files.models.backupPath && mode(res1.files.models.backupPath) === 0o600, 'a backup carries keys: owner-only');
    }

    const mcp = JSON.parse(fs.readFileSync(path.join(piDir, 'mcp.json'), 'utf8'));
    assert.ok(mcp.mcpServers.existing, 'existing MCP server preserved');
    assert.ok(mcp.mcpServers.pibop, 'pibop MCP server added');
    assert.equal(mcp.mcpServers.pibop.env.PIBOP_MCP_HTTP, '0', 'registered MCP server stays stdio');

    const models = JSON.parse(fs.readFileSync(path.join(piDir, 'models.json'), 'utf8'));
    assert.ok(models.providers.custom, 'existing model provider preserved');
    assert.equal(models.providers.vibe.baseUrl, `http://127.0.0.1:${port}/v1`);
    // pi sends this key on every vibe/* turn: it has to be the bridge's client token.
    const clientToken = readSecrets().clientToken;
    assert.equal(models.providers.vibe.apiKey, clientToken);
    assert.ok(clientToken && clientToken !== 'local-vibe-bridge');

    const settings = JSON.parse(fs.readFileSync(path.join(piDir, 'settings.json'), 'utf8'));
    assert.equal(settings.defaultProvider, 'custom', 'existing default preserved without --default');
    assert.ok(settings.extensions.includes('/some/other/ext.ts'));
    assert.ok(settings.extensions.some((e) => e.endsWith('remember-model.ts')));
    assert.ok(settings.enabledModels.includes('custom/custom-1'));
    assert.ok(settings.enabledModels.includes('vibe/mistral-large-4-0'), 'discovered ids are what Vibe serves');
    assert.ok(!settings.enabledModels.includes('vibe/mistral-5'), 'a model outside the discovery is rewritten');

    // Second install is idempotent
    const res2 = await installPiBop({
      repoRoot: REPO_ROOT,
      piAgentDir: piDir,
      vibeAcpPath: mockAcp,
      port,
      installService: false,
      startServer: true,
    });
    assert.equal(res2.files.mcp.changed, false);
    assert.equal(res2.files.models.changed, false);
    assert.equal(res2.files.settings.changed, false);
    assert.equal(res2.server.alreadyRunning, true);

    const doc = await runDoctor({ piAgentDir: piDir, vibeAcpPath: mockAcp, port });
    assert.equal(doc.ok, true, JSON.stringify(doc.checks, null, 2));
    assert.match(doc.checks.find((c) => c.name.startsWith('pi provider key')).detail, /apiKey accepted/);

    // A key the bridge does not accept (rotated through /admin, or a reinstall elsewhere)
    // is caught by asking the bridge itself.
    const modelsPath = path.join(piDir, 'models.json');
    fs.writeFileSync(modelsPath, JSON.stringify({ ...models, providers: { ...models.providers, vibe: { ...models.providers.vibe, apiKey: 'local-vibe-bridge' } } }, null, 2) + '\n');
    const badDoc = await runDoctor({ piAgentDir: piDir, vibeAcpPath: mockAcp, port });
    const badKey = badDoc.checks.find((c) => c.name.startsWith('pi provider key'));
    assert.equal(badDoc.ok, false);
    assert.match(badKey.detail, /401/);
    assert.match(badKey.fix, /client token/);
    fs.writeFileSync(modelsPath, JSON.stringify(models, null, 2) + '\n');

    // The doctor asks the address in models.json, not whatever a local pid file says:
    // pi would get nothing there while the bridge it started is still healthy.
    const withBaseUrl = (baseUrl) =>
      JSON.stringify({ ...models, providers: { ...models.providers, vibe: { ...models.providers.vibe, baseUrl } } }, null, 2) + '\n';
    const serverCheck = (report) => report.checks.find((c) => c.name.startsWith('PiBop local model server'));
    fs.writeFileSync(modelsPath, withBaseUrl('http://127.0.0.1:1/v1'));
    const goneDoc = await runDoctor({ piAgentDir: piDir, vibeAcpPath: mockAcp, port });
    assert.equal(serverCheck(goneDoc).ok, false);
    assert.equal(goneDoc.ok, false);

    // A server that answers /health but is no model bridge cannot confirm the key: that
    // is a failure, not a pass.
    const stranger = http.createServer((req, res) => {
      const isHealth = req.url === '/health';
      res.statusCode = isHealth ? 200 : 404;
      res.setHeader('content-type', 'application/json');
      res.end(isHealth ? '{"ok":true}' : '{}');
    });
    await new Promise((resolve) => stranger.listen(0, '127.0.0.1', resolve));
    try {
      fs.writeFileSync(modelsPath, withBaseUrl(`http://127.0.0.1:${stranger.address().port}/v1`));
      const strangerDoc = await runDoctor({ piAgentDir: piDir, vibeAcpPath: mockAcp, port });
      assert.equal(serverCheck(strangerDoc).ok, true);
      const strangerKey = strangerDoc.checks.find((c) => c.name.startsWith('pi provider key'));
      assert.equal(strangerKey.ok, false);
      assert.match(strangerKey.detail, /not confirmed.*404/);
      assert.match(strangerKey.fix, /baseUrl/);
    } finally {
      await new Promise((resolve) => stranger.close(resolve));
      fs.writeFileSync(modelsPath, JSON.stringify(models, null, 2) + '\n');
    }

    const st = await serverStatus({ piAgentDir: piDir, port });
    assert.equal(st.running, true);

    // Uninstall removes only PiBop entries and stops server
    await uninstallPiBop({ piAgentDir: piDir, removeService: false });

    const stAfter = await serverStatus({ piAgentDir: piDir, port });
    assert.equal(stAfter.running, false);

    const mcpAfter = JSON.parse(fs.readFileSync(path.join(piDir, 'mcp.json'), 'utf8'));
    assert.ok(mcpAfter.mcpServers.existing);
    assert.equal(mcpAfter.mcpServers.pibop, undefined);

    const modelsAfter = JSON.parse(fs.readFileSync(path.join(piDir, 'models.json'), 'utf8'));
    assert.ok(modelsAfter.providers.custom);
    assert.equal(modelsAfter.providers.vibe, undefined);

    const settingsAfter = JSON.parse(fs.readFileSync(path.join(piDir, 'settings.json'), 'utf8'));
    assert.deepEqual(settingsAfter.extensions, ['/some/other/ext.ts']);
    assert.deepEqual(settingsAfter.enabledModels, ['custom/custom-1']);
    assert.equal(settingsAfter.defaultProvider, 'custom');
  } finally {
    delete process.env.PIBOP_SECRETS_FILE;
    await stopServer({ piAgentDir: piDir });
    await stopChildAndClean(null, tmp);
  }
});

test('pibop-installer: a stale vibe default is replaced, an aliased one follows its model, and every launcher passes the pid file', async () => {
  const tmp = makeTempDir();
  const piDir = path.join(tmp, '.pi', 'agent');
  fs.mkdirSync(piDir, { recursive: true });
  const settingsPath = path.join(piDir, 'settings.json');
  const installWith = async (settings) => {
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
    await installPiBop({
      repoRoot: REPO_ROOT,
      piAgentDir: piDir,
      vibeAcpPath: path.join(tmp, 'no-vibe-acp'),
      installService: false,
      startServer: false,
    });
    return JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  };
  try {
    // The model pi starts with no longer exists: it would fail on every launch.
    process.env.PIBOP_SECRETS_FILE = path.join(tmp, 'secrets.json');
    let settings = await installWith({ defaultProvider: 'vibe', defaultModel: 'mistral-large-3' });
    assert.equal(settings.defaultProvider, 'vibe');
    assert.equal(settings.defaultModel, DEFAULT_MODEL);

    // mistral-5 is what earlier releases called Mistral 5: still that model, under its id.
    settings = await installWith({ defaultProvider: 'vibe', defaultModel: 'mistral-5' });
    assert.equal(settings.defaultProvider, 'vibe');
    assert.equal(settings.defaultModel, 'mistral-5-flash');

    // A default pi can load is left alone.
    settings = await installWith({ defaultProvider: 'vibe', defaultModel: 'mistral-large-4' });
    assert.equal(settings.defaultModel, 'mistral-large-4');
    settings = await installWith({ defaultProvider: 'custom', defaultModel: 'custom-1' });
    assert.equal(settings.defaultProvider, 'custom');
    assert.equal(settings.defaultModel, 'custom-1');

    // A file the installer creates starts out owner-only, like the backups it writes.
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(piDir, 'models.json')).mode & 0o777, 0o600);
    }
  } finally {
    delete process.env.PIBOP_SECRETS_FILE;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }

  // A live discovery from ACP is authoritative: the discovered catalog lands in
  // models.json and settings.json, and a default that no catalog runs is replaced by the
  // catalog's current model. A default that either catalog can still load is kept.
  {
    const tmp = makeTempDir();
    const piDir = path.join(tmp, '.pi', 'agent');
    const mockAcp = createMockAcp(tmp, makeDynamicModelOption());
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(
      path.join(piDir, 'models.json'),
      JSON.stringify({ providers: { custom: { baseUrl: 'http://example.invalid' } } }, null, 2) + '\n',
    );
    fs.writeFileSync(
      path.join(piDir, 'settings.json'),
      JSON.stringify(
        {
          defaultProvider: 'vibe',
          defaultModel: 'mistral-large-3',
          extensions: ['/some/other/ext.ts'],
          enabledModels: ['vibe/retired-model', 'custom/custom-1'],
        },
        null,
        2,
      ) + '\n',
    );
    const options = {
      repoRoot: REPO_ROOT,
      piAgentDir: piDir,
      vibeAcpPath: mockAcp,
      installService: false,
      startServer: false,
    };
    try {
      process.env.PIBOP_SECRETS_FILE = path.join(tmp, 'secrets.json');
      // A placeholder client token, so the real secrets file is never read or written.
      process.env.PIBOP_MODEL_TOKEN = 'dyn-test-token';
      const result = await installPiBop(options);
      assert.equal(result.catalog.source, 'acp');
      assert.equal(result.catalog.defaultModel, 'mistral-5-0-flash');

      const models = JSON.parse(fs.readFileSync(path.join(piDir, 'models.json'), 'utf8'));
      assert.ok(models.providers.custom, 'unrelated provider preserved');
      assert.deepEqual(
        models.providers.vibe.models.map((m) => m.id),
        ['mistral-large-4-0', 'mistral-5-0-flash', 'mistral-5-0-nano', 'deepseek-v4-1-flash-1017'],
      );

      const settings = JSON.parse(fs.readFileSync(path.join(piDir, 'settings.json'), 'utf8'));
      assert.equal(settings.defaultModel, 'mistral-5-0-flash');
      assert.deepEqual(settings.extensions, ['/some/other/ext.ts', path.join(REPO_ROOT, 'src', 'remember-model.ts')]);
      assert.ok(settings.enabledModels.includes('custom/custom-1'), 'non-vibe entries kept');
      assert.ok(!settings.enabledModels.includes('vibe/retired-model'), 'stale vibe entry rewritten');
      assert.ok(settings.enabledModels.includes('vibe/mistral-5-0-nano'), 'grouped ACP option flattened');

      // Second install is idempotent: same discovered catalog, nothing rewritten.
      const second = await installPiBop(options);
      assert.equal(second.files.models.changed, false);
      assert.equal(second.files.settings.changed, false);
    } finally {
      delete process.env.PIBOP_SECRETS_FILE;
      delete process.env.PIBOP_MODEL_TOKEN;
      await stopChildAndClean(null, tmp);
    }
  }

  // The bridge records its pid only when told where, so `pibop stop` and `pibop status`
  // find a bridge started by any of these.
  const launch = {
    nodePath: '/usr/bin/node',
    bridgePath: '/app/src/pibop-openai-bridge.mjs',
    vibeAcpPath: '/usr/local/bin/vibe-acp',
    host: '127.0.0.1',
    port: 8787,
    cwd: '/home/a b',
    usageLog: '/home/a b/.vibe/bridge-usage.jsonl',
    pidFile: '/home/a b/.pi/agent/pibop.pid',
    logFile: '/home/a b/.pi/agent/pibop-server.log',
  };
  const vbs = windowsStartupVbs(launch);
  assert.ok(vbs.includes('env("PIBOP_PID_FILE") = "/home/a b/.pi/agent/pibop.pid"'));
  assert.match(vbs, /\r\n/);
  assert.ok(macLaunchAgentPlist(launch).includes('<key>PIBOP_PID_FILE</key>\n    <string>/home/a b/.pi/agent/pibop.pid</string>'));
  assert.ok(linuxSystemdUnit(launch).includes('Environment=PIBOP_PID_FILE="/home/a b/.pi/agent/pibop.pid"'));
});

test('pibop-openai-bridge: records its pid when launched with PIBOP_PID_FILE', async () => {
  const tmp = makeTempDir();
  const mockAcp = createMockAcp(tmp);
  const pidFile = path.join(tmp, 'nested', 'pibop.pid');
  const port = 15787 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'src', 'pibop-openai-bridge.mjs')], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      VIBE_ACP_EXE: mockAcp,
      VIBE_BRIDGE_CWD: tmp,
      VIBE_MODEL_HOST: '127.0.0.1',
      VIBE_MODEL_PORT: String(port),
      PIBOP_SECRETS_FILE: path.join(tmp, 'secrets.json'),
      PIBOP_PID_FILE: pidFile,
    },
  });
  child.stderr.resume();
  for (let i = 0; i < 40; i++) {
    try {
      if ((await httpRequest({ port, urlPath: '/health' })).status === 200) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  try {
    const info = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
    assert.equal(info.pid, child.pid);
    assert.equal(info.port, port);
  } finally {
    // A clean shutdown takes the file back. Windows kills the process outright, with no
    // SIGTERM handling, so that part is only observable elsewhere.
    if (process.platform !== 'win32') {
      await new Promise((resolve) => {
        child.once('exit', resolve);
        child.kill('SIGTERM');
      });
      assert.equal(fs.existsSync(pidFile), false, 'pid file removed on clean shutdown');
    }
    await stopChildAndClean(child, tmp);
  }
});

test('pibop CLI: --port must be an integer between 1 and 65535', async () => {
  const tmp = makeTempDir();
  const run = (args) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(REPO_ROOT, 'bin', 'pibop.mjs'), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
      let err = '';
      child.stderr.on('data', (d) => (err += d));
      child.on('exit', (code) => resolve({ code, err: err.replace(/\x1b\[[0-9;]*m/g, '') }));
    });
  try {
    for (const bad of ['abc', '0', '70000', '12.5']) {
      const r = await run(['status', '--port', bad, '--pi-dir', tmp]);
      assert.equal(r.code, 1, bad);
      assert.ok(r.err.includes(`--port must be an integer between 1 and 65535 (got "${bad}")`), r.err);
    }
    const ok = await run(['status', '--port', '8790', '--pi-dir', tmp]);
    assert.doesNotMatch(ok.err, /--port must be/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
