import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  MODELS,
  normalizeThinking,
  recordUsage,
  resolveAcpExe,
} from '../src/pibop-shared.mjs';
import {
  installPiBop,
  runDoctor,
  serverStatus,
  stopServer,
  uninstallPiBop,
} from '../src/pibop-installer.mjs';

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
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // Ignore transient Windows handle lock on temp dir after child termination.
  }
}

function createMockAcp(dir) {
  const scriptPath = path.join(dir, 'mock-vibe-acp.mjs');
  const isWin = process.platform === 'win32';
  const binPath = path.join(dir, isWin ? 'mock-vibe-acp.cmd' : 'mock-vibe-acp');

  const script = `#!/usr/bin/env node
import readline from 'node:readline';

let seq = 0;
let initialized = false;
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
    const sid = 'sess_' + (++seq);
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid, configOptions: [{ id: 'model', currentValue: 'mistral-large-4' }] } });
    return;
  }
  if (msg.method === 'session/set_config_option') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/close') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessions: [{ sessionId: 'sess_1', title: 'Demo', cwd: '/tmp' }] } });
    return;
  }
  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    const text = msg.params.prompt?.[0]?.text || '';
    if (text.includes('CRASH_NOW')) {
      process.exit(1);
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

test('pibop-shared: normalizeThinking, resolveAcpExe, and recordUsage', () => {
  assert.equal(normalizeThinking('mistral-large-4', 'medium'), 'medium');
  assert.equal(normalizeThinking('mistral-large-4', 'xhigh'), 'high');
  assert.equal(normalizeThinking('mistral-large-4', 'off'), 'low');
  assert.equal(normalizeThinking('deepseek-v4.1-flash', 'off'), 'none');
  assert.equal(normalizeThinking('deepseek-v4.1-flash', 'xhigh'), 'xhigh');
  assert.equal(normalizeThinking('zai-glm-5-3', 'xhigh'), 'max');
  assert.equal(normalizeThinking('mistral-medium-3.5', 'minimal'), 'high');
  assert.equal(normalizeThinking('mistral-large-4', ''), null);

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

test('pibop-mcp-bridge: stdio MCP lifecycle, thought separation, usage log, and crash recovery', async () => {
  const tmp = makeTempDir();
  const mockAcp = createMockAcp(tmp);
  const usageLog = path.join(tmp, 'mcp-usage.jsonl');

  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'src', 'pibop-mcp-bridge.mjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      VIBE_ACP_EXE: mockAcp,
      VIBE_BRIDGE_CWD: tmp,
      VIBE_BRIDGE_USAGE_LOG: usageLog,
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

test('pibop-openai-bridge: health, models, streaming, tool forwarding, and history rewind', async () => {
  const tmp = makeTempDir();
  const mockAcp = createMockAcp(tmp);
  const usageLog = path.join(tmp, 'openai-usage.jsonl');
  const port = 18787 + Math.floor(Math.random() * 1000);

  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'src', 'pibop-openai-bridge.mjs')], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      VIBE_ACP_EXE: mockAcp,
      VIBE_BRIDGE_CWD: tmp,
      VIBE_BRIDGE_USAGE_LOG: usageLog,
      VIBE_MODEL_HOST: '127.0.0.1',
      VIBE_MODEL_PORT: String(port),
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

    const cors = await httpRequest({ port, method: 'OPTIONS', urlPath: '/v1/chat/completions' });
    assert.equal(cors.status, 204);

    const models = await httpRequest({ port, urlPath: '/v1/models' });
    assert.equal(JSON.parse(models.text).data.length, MODELS.length);

    // 1. Non-streaming tool call forwarding
    const toolTurn = await httpRequest({
      port,
      method: 'POST',
      urlPath: '/v1/chat/completions',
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
        enabledModels: ['custom/custom-1'],
      },
      null,
      2,
    ) + '\n',
  );

  try {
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

    const mcp = JSON.parse(fs.readFileSync(path.join(piDir, 'mcp.json'), 'utf8'));
    assert.ok(mcp.mcpServers.existing, 'existing MCP server preserved');
    assert.ok(mcp.mcpServers.pibop, 'pibop MCP server added');

    const models = JSON.parse(fs.readFileSync(path.join(piDir, 'models.json'), 'utf8'));
    assert.ok(models.providers.custom, 'existing model provider preserved');
    assert.equal(models.providers.vibe.baseUrl, `http://127.0.0.1:${port}/v1`);

    const settings = JSON.parse(fs.readFileSync(path.join(piDir, 'settings.json'), 'utf8'));
    assert.equal(settings.defaultProvider, 'custom', 'existing default preserved without --default');
    assert.ok(settings.extensions.includes('/some/other/ext.ts'));
    assert.ok(settings.extensions.some((e) => e.endsWith('remember-model.ts')));
    assert.ok(settings.enabledModels.includes('custom/custom-1'));
    assert.ok(settings.enabledModels.includes('vibe/mistral-large-4'));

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
    await stopServer({ piAgentDir: piDir });
    await stopChildAndClean(null, tmp);
  }
});
