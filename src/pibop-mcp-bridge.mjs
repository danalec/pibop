// MCP stdio server that drives Mistral Vibe through its ACP stdio endpoint.
// Zero external dependencies: both sides speak newline-delimited JSON-RPC 2.0.
// pi spawns this file from ~/.pi/agent/mcp.json; vibe-acp is spawned lazily on first call.

import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import {
  VERSION,
  defaultUsageLog,
  recordUsage,
  resolveAcpExe,
} from './pibop-shared.mjs';

const ACP_EXE = resolveAcpExe();
const DEFAULT_CWD = process.env.VIBE_BRIDGE_CWD || process.cwd();
const USAGE_LOG = defaultUsageLog();
const CLIENT_INFO = { name: 'pibop-mcp-bridge', version: VERSION };

const log = (...a) => process.stderr.write('[pibop-mcp] ' + a.join(' ') + '\n');

// ---------------------------------------------------------------- ACP client

let acp = null;
let acpBuf = '';
let acpDecoder = new StringDecoder('utf8');
let acpId = 0;
let initialized = false;
let initPromise = null;
const pending = new Map();
const updateSubs = new Set();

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
}

function ensureAcp() {
  if (acp) return acp;
  log('spawning', ACP_EXE);
  const child = spawn(ACP_EXE, [], {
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

async function applyConfig(sessionId, { model, thinking, mode }) {
  const applied = [];
  for (const [configId, value] of [
    ['model', model],
    ['thinking', thinking],
    ['mode', mode],
  ]) {
    if (value === undefined || value === null || value === '') continue;
    await acpRequest('session/set_config_option', { sessionId, configId, value: String(value) });
    applied.push(`${configId}=${value}`);
  }
  return applied;
}

function configSummary(result) {
  const opts = result.configOptions || [];
  const pick = (id) => opts.find((o) => o.id === id)?.currentValue;
  return {
    mode: result.modes?.currentModeId || pick('mode'),
    model: pick('model'),
    thinking: pick('thinking'),
  };
}

// ---------------------------------------------------------------- MCP tools

const tools = [
  {
    name: 'pibop_new',
    description:
      'Open a new Mistral Vibe (ACP) session. Returns its sessionId for pibop_prompt. Set model/thinking/mode per session.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Working directory for the session (default: bridge cwd).' },
        model: {
          type: 'string',
          description: 'e.g. mistral-large-4, deepseek-v4.1-flash, mistral-medium-3.5, zai-glm-5-3, zai-glm-5-3-flash.',
        },
        thinking: { type: 'string', description: 'none | low | medium | high | xhigh | max (model dependent).' },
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
        model: { type: 'string', description: 'Switch model before this prompt.' },
        thinking: { type: 'string', description: 'Switch thinking level before this prompt.' },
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
      const cwd = a.cwd || DEFAULT_CWD;
      const r = await acpRequest('session/new', { cwd, mcpServers: [] }, 60000);
      const applied = await applyConfig(r.sessionId, a);
      const cfg = configSummary(r);
      return (
        `sessionId: ${r.sessionId}\ncwd: ${cwd}\nconfig: ${JSON.stringify(cfg)}` +
        (applied.length ? `\napplied: ${applied.join(', ')}` : '')
      );
    }
    case 'pibop_prompt': {
      if (!a.sessionId || !a.prompt) throw new Error('sessionId and prompt are required');
      const applied = await applyConfig(a.sessionId, a);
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
          cwd: a.cwd || DEFAULT_CWD,
          mcpServers: [],
        },
        60000,
      );
      const applied = await applyConfig(a.sessionId, a);
      return (
        `loaded: ${a.sessionId}\nconfig: ${JSON.stringify(configSummary(r))}` +
        (applied.length ? `\napplied: ${applied.join(', ')}` : '')
      );
    }
    case 'pibop_fork': {
      if (!a.sessionId) throw new Error('sessionId is required');
      const r = await acpRequest(
        'session/fork',
        {
          sessionId: a.sessionId,
          cwd: a.cwd || DEFAULT_CWD,
        },
        60000,
      );
      return `forked sessionId: ${r.sessionId}`;
    }
    case 'pibop_close': {
      if (!a.sessionId) throw new Error('sessionId is required');
      await acpRequest('session/close', { sessionId: a.sessionId }, 30000);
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

// ---------------------------------------------------------------- MCP stdio

let mcpBuf = '';
const stdinDecoder = new StringDecoder('utf8');

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}
function fail(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
}

async function handleMcpMessage(msg) {
  if (msg.id === undefined) return; // notifications (e.g. notifications/initialized)
  try {
    if (msg.method === 'initialize') {
      reply(msg.id, {
        protocolVersion: msg.params?.protocolVersion || '2024-11-05',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'PiBop', version: VERSION },
        instructions:
          'PiBop drives Mistral Vibe over ACP. See you, space piboy. Use pibop_new to open a session, pibop_prompt to spend Vibe-plan tokens, pibop_list/pibop_load/pibop_fork to reuse or branch sessions, and pibop_usage for plan balance.',
      });
    } else if (msg.method === 'ping') {
      reply(msg.id, {});
    } else if (msg.method === 'tools/list') {
      reply(msg.id, { tools });
    } else if (msg.method === 'tools/call') {
      const name = msg.params?.name;
      try {
        const text = await callTool(name, msg.params?.arguments);
        reply(msg.id, { content: [{ type: 'text', text }] });
      } catch (e) {
        reply(msg.id, { content: [{ type: 'text', text: 'pibop tool error: ' + e.message }], isError: true });
      }
    } else {
      fail(msg.id, -32601, 'method not found: ' + msg.method);
    }
  } catch (e) {
    fail(msg.id, -32603, e.message);
  }
}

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
    void handleMcpMessage(msg);
  }
});

function shutdown() {
  try {
    acp?.kill();
  } catch {}
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
log('ready; acp =', ACP_EXE, '| cwd =', DEFAULT_CWD, '| usage log =', USAGE_LOG);
