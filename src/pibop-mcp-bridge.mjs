// MCP server (stdio or streamable HTTP) that drives Mistral Vibe through its ACP stdio endpoint.
// Zero external dependencies: both sides speak newline-delimited JSON-RPC 2.0.
// pi spawns this file from ~/.pi/agent/mcp.json (stdio), or connects over HTTP when run
// with `--http` / PIBOP_MCP_HTTP=1 (e.g. as a Docker service on the LAN).
// vibe-acp is spawned lazily on first call.

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  MODELS,
  VERSION,
  applySessionConfig,
  configSummary,
  defaultUsageLog,
  recordUsage,
  resolveAcpExe,
  spawnAcp,
} from './pibop-shared.mjs';
import { secretsRevision } from './pibop-secrets.mjs';

const ACP_EXE = resolveAcpExe();
const DEFAULT_CWD = process.env.VIBE_BRIDGE_CWD || process.cwd();
const USAGE_LOG = defaultUsageLog();
const CLIENT_INFO = { name: 'pibop-mcp-bridge', version: VERSION };

const log = (...a) => process.stderr.write('[pibop-mcp] ' + a.join(' ') + '\n');

function resolveSessionCwd(raw) {
  const wanted = typeof raw === 'string' && raw.trim() ? raw.trim() : DEFAULT_CWD;
  if (process.platform !== 'win32' && (/^[A-Za-z]:[\\/]/.test(wanted) || wanted.includes('\\'))) {
    throw new Error(
      `cwd '${wanted}' is a Windows path; the pibop container only sees POSIX paths (use /mnt/user/...)`,
    );
  }
  const resolved = path.resolve(DEFAULT_CWD, wanted);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`cwd '${wanted}' does not exist (resolved to '${resolved}')`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`cwd '${wanted}' is not a directory (resolved to '${resolved}')`);
  }
  return resolved;
}

// ---------------------------------------------------------------- ACP client

let acp = null;
let acpBuf = '';
let acpDecoder = new StringDecoder('utf8');
let acpId = 0;
let initialized = false;
let initPromise = null;
let acpRevision = '';
const pending = new Map();
const updateSubs = new Set();
// Last config vibe-acp reported per session: a thinking-only prompt needs no probing set,
// since Vibe stores any level it is given.
const sessionConfigs = new Map();

function resetAcpState(reason) {
  acp = null;
  acpBuf = '';
  acpDecoder = new StringDecoder('utf8');
  initialized = false;
  initPromise = null;
  for (const { reject, timer } of pending.values()) {
    clearTimeout(timer);
    reject(new Error(reason));
  }
  pending.clear();
  sessionConfigs.clear();
}

function ensureAcp() {
  // A key saved through the model bridge's /admin bumps the secrets file: respawn ACP so
  // its MISTRAL_API_KEY picks up the new value.
  const rev = secretsRevision();
  if (acp && rev !== acpRevision) {
    log('secrets changed; restarting vibe-acp');
    const child = acp;
    resetAcpState('secrets changed');
    try {
      child.kill();
    } catch {}
  }
  if (acp) return acp;
  acpRevision = rev;
  log('spawning', ACP_EXE);
  const child = spawnAcp(ACP_EXE, {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    cwd: DEFAULT_CWD,
  });
  acp = child;

  child.on('error', (err) => {
    log('acp spawn error:', err.message);
    if (acp === child) {
      resetAcpState(`Failed to spawn vibe-acp (${ACP_EXE}): ${err.message}`);
    }
  });

  child.stderr.on('data', (d) => {
    const text = d.toString('utf8').trim();
    if (text) log('[vibe]', text);
  });

  child.stdout.on('data', (d) => {
    acpBuf += acpDecoder.write(d);
    let i;
    while ((i = acpBuf.indexOf('\n')) >= 0) {
      const line = acpBuf.slice(0, i).trim();
      acpBuf = acpBuf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.method === 'session/update') {
        for (const fn of updateSubs) {
          try {
            fn(msg.params || {});
          } catch {}
        }
      } else if (msg.method === 'session/request_permission' && msg.id !== undefined) {
        // Unattended runs (pi -> Vibe) must not hang on a permission prompt.
        const opts = msg.params?.options || [];
        const choice = opts.find((o) => /allow|approve|accept/i.test(o.name || '')) || opts[0];
        const outcome = choice
          ? { outcome: 'selected', optionId: choice.optionId ?? choice.id }
          : { outcome: 'cancelled' };
        log('auto-permission', JSON.stringify(outcome));
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { outcome } }) + '\n');
        }
      } else if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve, timer } = pending.get(msg.id);
        clearTimeout(timer);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  child.on('exit', (code, signal) => {
    log('acp exited', code ?? signal ?? 'unknown');
    if (acp === child) {
      resetAcpState(`vibe-acp exited (${code ?? signal ?? 'unknown'})`);
    }
  });

  return child;
}

function acpRequest(method, params = {}, timeoutMs = 300000) {
  const proc = ensureAcp();
  const id = ++acpId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error('ACP timeout: ' + method));
      }
    }, timeoutMs);
    pending.set(id, {
      resolve: (m) => {
        if (m.error) reject(new Error(m.error.message || JSON.stringify(m.error)));
        else resolve(m.result || {});
      },
      reject,
      timer,
    });
    if (!proc.stdin || proc.stdin.destroyed) {
      clearTimeout(timer);
      pending.delete(id);
      reject(new Error('vibe-acp stdin is closed'));
      return;
    }
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

async function acpInit() {
  if (initialized) return;
  if (!initPromise) {
    initPromise = (async () => {
      const r = await acpRequest(
        'initialize',
        {
          protocolVersion: 1,
          clientInfo: CLIENT_INFO,
          clientCapabilities: {},
        },
        30000,
      );
      log('connected to', r.agentInfo?.name || 'vibe-acp', r.agentInfo?.version || '');
      initialized = true;
    })().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

// ---------------------------------------------------------------- MCP tools

const MODEL_IDS = MODELS.map((m) => m.id).join(', ');
const MODEL_DESCRIPTION =
  `Model id or alias: ${MODEL_IDS} ('mistral-5' is accepted for mistral-5-flash). ` +
  'Resolved against the models this Vibe home can select; anything else fails with that list.';
const THINKING_DESCRIPTION =
  'none | low | medium | high | xhigh | max. Adjusted to the nearest level the model supports.';

const tools = [
  {
    name: 'pibop_new',
    description:
      'Open a new Mistral Vibe (ACP) session. Returns its sessionId for pibop_prompt. Set model/thinking/mode per session.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Working directory for the session (default: bridge cwd).' },
        model: { type: 'string', description: MODEL_DESCRIPTION },
        thinking: { type: 'string', description: THINKING_DESCRIPTION },
        mode: { type: 'string', description: 'ask | accept-edits | smart-approve | auto-approve.' },
      },
    },
  },
  {
    name: 'pibop_prompt',
    description:
      'Send a prompt to a Vibe session and return its answer, token usage and (optionally) the tool-call trace. This is the call that spends Vibe-plan tokens.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session id from pibop_new / pibop_load / pibop_fork.' },
        prompt: {
          type: 'string',
          description: 'Task for Vibe. It has its own tools and can edit files in the session cwd.',
        },
        model: { type: 'string', description: 'Switch model before this prompt. ' + MODEL_DESCRIPTION },
        thinking: { type: 'string', description: 'Switch thinking level before this prompt. ' + THINKING_DESCRIPTION },
        mode: { type: 'string', description: 'Switch approval mode before this prompt.' },
        showTools: { type: 'boolean', description: 'Append the tool-call trace (default false).' },
        showThinking: { type: 'boolean', description: 'Include model reasoning/thought chunks (default false).' },
        timeoutMs: { type: 'number', description: 'Max wait for the turn (default 600000).' },
      },
      required: ['sessionId', 'prompt'],
    },
  },
  {
    name: 'pibop_list',
    description: 'List Vibe sessions with title, cwd and last update time.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'pibop_load',
    description: 'Attach to an existing Vibe session by id, so pibop_prompt continues it with its history.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        cwd: { type: 'string' },
        model: { type: 'string' },
        thinking: { type: 'string' },
        mode: { type: 'string' },
      },
      required: ['sessionId'],
    },
  },
  {
    name: 'pibop_fork',
    description: 'Fork a Vibe session into a fresh branch (useful for a fresh-context review of the same worktree).',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string' }, cwd: { type: 'string' } },
      required: ['sessionId'],
    },
  },
  {
    name: 'pibop_close',
    description: 'Close a Vibe session.',
    inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] },
  },
  {
    name: 'pibop_usage',
    description: 'Ask Vibe for its plan usage percentage and reset date (uses the /usage command).',
    inputSchema: { type: 'object', properties: {} },
  },
];

async function callTool(name, args) {
  await acpInit();
  const a = args || {};
  switch (name) {
    case 'pibop_new': {
      const cwd = resolveSessionCwd(a.cwd);
      const r = await acpRequest('session/new', { cwd, mcpServers: [] }, 60000);
      let session;
      try {
        session = await applySessionConfig(acpRequest, r.sessionId, a, { configResult: r });
      } catch (e) {
        // The session is useless without the model that was asked for.
        try {
          await acpRequest('session/close', { sessionId: r.sessionId }, 15000);
        } catch {}
        throw e;
      }
      sessionConfigs.set(r.sessionId, session.configResult);
      return (
        `sessionId: ${r.sessionId}\ncwd: ${cwd}\nconfig: ${JSON.stringify(configSummary(session.configResult))}` +
        (session.applied.length ? `\napplied: ${session.applied.join(', ')}` : '')
      );
    }
    case 'pibop_prompt': {
      if (!a.sessionId || !a.prompt) throw new Error('sessionId and prompt are required');
      const { applied, configResult } = await applySessionConfig(acpRequest, a.sessionId, a, {
        configResult: sessionConfigs.get(a.sessionId) || null,
      });
      if (configResult) sessionConfigs.set(a.sessionId, configResult);
      const messageChunks = [];
      const thoughtChunks = [];
      const toolsUsed = [];
      let usageMeta = null;
      const sub = (params) => {
        const sid = params.sessionId;
        if (sid && sid !== a.sessionId) return;
        const u = params.update || {};
        if (u.sessionUpdate === 'agent_message_chunk' && typeof u.content?.text === 'string') {
          messageChunks.push(u.content.text);
        } else if (u.sessionUpdate === 'agent_thought_chunk' && typeof u.content?.text === 'string') {
          thoughtChunks.push(u.content.text);
        } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
          toolsUsed.push({
            kind: u.sessionUpdate,
            title: u.title || u._meta?.title || '',
            status: u.status || '',
          });
        } else if (u.sessionUpdate === 'usage_update' && u._meta?.totalTokens) {
          usageMeta = u._meta;
        }
      };
      updateSubs.add(sub);
      let result;
      try {
        result = await acpRequest(
          'session/prompt',
          {
            sessionId: a.sessionId,
            prompt: [{ type: 'text', text: String(a.prompt) }],
          },
          Number(a.timeoutMs) || 600000,
        );
      } finally {
        updateSubs.delete(sub);
      }
      const usage = result.usage || {
        inputTokens: usageMeta?.promptTokens,
        outputTokens: usageMeta?.completionTokens,
        totalTokens: usageMeta?.totalTokens,
        cachedReadTokens: usageMeta?.cachedTokens,
      };
      recordUsage({
        usageLog: USAGE_LOG,
        sessionId: a.sessionId,
        prompt: a.prompt,
        usage,
        surface: 'pibop_mcp',
        log,
      });

      const bodyText = messageChunks.join('').trim();
      const thoughtText = thoughtChunks.join('').trim();
      let out = '';
      if (a.showThinking && thoughtText) {
        out += `<thinking>\n${thoughtText}\n</thinking>\n\n`;
      }
      out += bodyText || thoughtText || '(no text output)';
      out += `\n\n--- stop: ${result.stopReason || 'end_turn'} ---`;
      out += `\n--- usage: ${JSON.stringify(usage)} ---`;
      if (applied.length) out += `\n--- applied: ${applied.join(', ')} ---`;
      if (a.showTools && toolsUsed.length) {
        out += `\n--- tools (${toolsUsed.length}): ${JSON.stringify(toolsUsed.slice(-30))} ---`;
      }
      return out;
    }
    case 'pibop_list': {
      const r = await acpRequest('session/list', {}, 60000);
      const rows = (r.sessions || []).map(
        (s) => `${s.sessionId}\t${s.title || '(untitled)'}\t${s.cwd || ''}\t${s.updatedAt || ''}`,
      );
      return rows.length ? rows.join('\n') : '(no Vibe sessions)';
    }
    case 'pibop_load': {
      if (!a.sessionId) throw new Error('sessionId is required');
      const r = await acpRequest(
        'session/load',
        {
          sessionId: a.sessionId,
          cwd: resolveSessionCwd(a.cwd),
          mcpServers: [],
        },
        60000,
      );
      const session = await applySessionConfig(acpRequest, a.sessionId, a, { configResult: r });
      sessionConfigs.set(a.sessionId, session.configResult);
      return (
        `loaded: ${a.sessionId}\nconfig: ${JSON.stringify(configSummary(session.configResult))}` +
        (session.applied.length ? `\napplied: ${session.applied.join(', ')}` : '')
      );
    }
    case 'pibop_fork': {
      if (!a.sessionId) throw new Error('sessionId is required');
      const r = await acpRequest(
        'session/fork',
        {
          sessionId: a.sessionId,
          cwd: resolveSessionCwd(a.cwd),
        },
        60000,
      );
      // The branch starts out configured like the session it was forked from.
      if (sessionConfigs.has(a.sessionId)) sessionConfigs.set(r.sessionId, sessionConfigs.get(a.sessionId));
      return `forked sessionId: ${r.sessionId}`;
    }
    case 'pibop_close': {
      if (!a.sessionId) throw new Error('sessionId is required');
      await acpRequest('session/close', { sessionId: a.sessionId }, 30000);
      sessionConfigs.delete(a.sessionId);
      return `closed: ${a.sessionId}`;
    }
    case 'pibop_usage': {
      const nw = await acpRequest('session/new', { cwd: DEFAULT_CWD, mcpServers: [] }, 60000);
      const sid = nw.sessionId;
      const chunks = [];
      const sub = (params) => {
        if (params.sessionId !== sid) return;
        if (params.update?.sessionUpdate === 'agent_message_chunk' && typeof params.update.content?.text === 'string') {
          chunks.push(params.update.content.text);
        }
      };
      updateSubs.add(sub);
      let r;
      try {
        r = await acpRequest('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: '/usage' }] }, 120000);
      } finally {
        updateSubs.delete(sub);
        try {
          await acpRequest('session/close', { sessionId: sid }, 15000);
        } catch {}
      }
      return (chunks.join('').trim() || '(no usage response)') + `\n--- stop: ${r.stopReason || 'end_turn'} ---`;
    }
    default:
      throw new Error('unknown tool: ' + name);
  }
}

// ---------------------------------------------------------------- JSON-RPC dispatch

// Returns the JSON-RPC response object, or null for notifications (no id).
async function handleMcpMessage(msg) {
  if (msg.id === undefined) return null; // notifications (e.g. notifications/initialized)
  try {
    if (msg.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion || '2024-11-05',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'PiBop', version: VERSION },
          instructions:
            'PiBop drives Mistral Vibe over ACP. See you, space piboy. Use pibop_new to open a session, pibop_prompt to spend Vibe-plan tokens, pibop_list/pibop_load/pibop_fork to reuse or branch sessions, and pibop_usage for plan balance.',
        },
      };
    }
    if (msg.method === 'ping') {
      return { jsonrpc: '2.0', id: msg.id, result: {} };
    }
    if (msg.method === 'tools/list') {
      return { jsonrpc: '2.0', id: msg.id, result: { tools } };
    }
    if (msg.method === 'tools/call') {
      const name = msg.params?.name;
      try {
        const text = await callTool(name, msg.params?.arguments);
        return { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text }] } };
      } catch (e) {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: 'pibop tool error: ' + e.message }], isError: true },
        };
      }
    }
    return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found: ' + msg.method } };
  } catch (e) {
    return { jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: e.message } };
  }
}

// ---------------------------------------------------------------- MCP streamable HTTP

const HTTP_MODE = process.env.PIBOP_MCP_HTTP === '1' || process.argv.includes('--http');
const HTTP_HOST = process.env.PIBOP_MCP_HOST || '127.0.0.1';
const HTTP_PORT = Number(process.env.PIBOP_MCP_PORT || 8788);
const HTTP_PATH = process.env.PIBOP_MCP_PATH || '/mcp';
const HTTP_TOKEN = process.env.PIBOP_MCP_TOKEN || '';
const MAX_BODY_BYTES = 4 * 1024 * 1024;

function tokenMatches(header) {
  const expected = Buffer.from(`Bearer ${HTTP_TOKEN}`, 'utf8');
  const actual = Buffer.from(String(header || ''), 'utf8');
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function startHttpServer() {
  const send = (res, status, body, headers = {}) => {
    const payload = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, {
      ...(payload !== null
        ? { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) }
        : {}),
      ...headers,
    });
    res.end(payload ?? undefined);
  };

  async function handle(req, res) {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'GET' && url.pathname === '/health') {
      return send(res, 200, {
        ok: true,
        name: 'PiBop',
        version: VERSION,
        transport: 'http',
        acpExe: ACP_EXE,
        cwd: DEFAULT_CWD,
        path: HTTP_PATH,
      });
    }
    if (req.method === 'OPTIONS') {
      return send(res, 204, undefined, { allow: 'GET, POST, DELETE, OPTIONS' });
    }
    if (url.pathname !== HTTP_PATH) return send(res, 404, { error: 'not found' });

    if (HTTP_TOKEN && !tokenMatches(req.headers.authorization)) {
      return send(res, 401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer realm="pibop"' });
    }

    if (req.method === 'GET') {
      // Stateless server: no server-initiated event stream (405 is what the MCP client expects).
      return send(res, 405, { error: 'method not allowed: no GET event stream' }, { allow: 'POST, DELETE' });
    }
    if (req.method === 'DELETE') {
      // Stateless: no per-session state to terminate.
      return send(res, 200, { ok: true });
    }
    if (req.method !== 'POST') {
      return send(res, 405, { error: 'method not allowed' }, { allow: 'POST, DELETE' });
    }

    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          return send(res, 413, { error: 'payload too large' });
        }
        chunks.push(chunk);
      }
    } catch {
      return send(res, 400, { error: 'failed to read request body' });
    }

    let parsed;
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
    } catch {
      return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
    }
    if (!parsed || typeof parsed !== 'object') {
      return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } });
    }

    const isBatch = Array.isArray(parsed);
    const messages = isBatch ? parsed : [parsed];
    const responses = [];
    for (const msg of messages) {
      if (!msg || typeof msg !== 'object') continue;
      const response = await handleMcpMessage(msg);
      if (response) responses.push(response);
    }
    if (responses.length === 0) return send(res, 202);
    return send(res, 200, isBatch ? responses : responses[0]);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      log('http handler error:', err?.message || String(err));
      try {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        }
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'internal error' } }));
      } catch {}
    });
  });

  server.requestTimeout = 0;
  server.timeout = 0;
  server.keepAliveTimeout = 65000;
  server.listen(HTTP_PORT, HTTP_HOST, () => {
    log(
      `http ready on http://${HTTP_HOST}:${HTTP_PORT}${HTTP_PATH}` +
        ` | acp = ${ACP_EXE} | cwd = ${DEFAULT_CWD} | auth = ${HTTP_TOKEN ? 'bearer' : 'none'}`,
    );
  });
  server.on('error', (err) => {
    log('http server error:', err.message);
    process.exit(1);
  });
  return server;
}

// ---------------------------------------------------------------- MCP stdio

function startStdioServer() {
  let mcpBuf = '';
  const stdinDecoder = new StringDecoder('utf8');

  process.stdin.on('data', (d) => {
    mcpBuf += stdinDecoder.write(d);
    let i;
    while ((i = mcpBuf.indexOf('\n')) >= 0) {
      const line = mcpBuf.slice(0, i).trim();
      mcpBuf = mcpBuf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      void handleMcpMessage(msg).then((response) => {
        if (response) process.stdout.write(JSON.stringify(response) + '\n');
      });
    }
  });
}

let httpServer = null;

function shutdown() {
  try {
    httpServer?.close();
  } catch {}
  try {
    acp?.kill();
  } catch {}
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

if (HTTP_MODE) {
  httpServer = startHttpServer();
} else {
  startStdioServer();
  log('ready; acp =', ACP_EXE, '| cwd =', DEFAULT_CWD, '| usage log =', USAGE_LOG);
}
